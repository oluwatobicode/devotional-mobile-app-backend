import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ERROR } from '../../../../common/constants/messages.config';
import { AppException } from '../../../../common/errors/app.exception';
import type { AppRequest } from '../../../../common/types/request.types';
import type { Prisma, Verse } from '../../../../generated/prisma/client';
import { VerseStatus } from '../../../../generated/prisma/enums';
import { PrismaService } from '../../../../prisma/prisma.service';
import { invalidateApprovedVerseCache } from '../../../word-of-the-day/word-of-the-day.service';
import type {
  AdminPage,
  AdminVerse,
  AdminVerseStats,
  VerseFeedbackCounts,
} from '../../../../types/admin-content.types';
import { ADMIN_CLOCK, type AdminClock } from '../../admin.clock';
import { AuditService } from '../../audit/audit.service';
import { toPage } from '../admin-page';
import { isUniqueViolation } from '../prisma-errors';
import type {
  AdminVerseApprove,
  AdminVerseCreate,
  AdminVerseListQuery,
  AdminVersePatch,
} from './admin-verses.dto';

const emptyFeedback = (): VerseFeedbackCounts => ({
  SPOKE_TO_ME: 0,
  SAVED: 0,
  SHARED: 0,
  SKIPPED: 0,
});

// verse library: only APPROVED verses are picked; edits send back to DRAFT
@Injectable()
export class AdminVersesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  async list(query: AdminVerseListQuery): Promise<AdminPage<AdminVerse>> {
    const { status, theme, book, q, cursor, limit } = query;
    const and: Prisma.VerseWhereInput[] = [];
    if (status) and.push({ status });
    if (theme) and.push({ themes: { has: theme } });
    if (book) and.push({ book });
    if (q) {
      and.push({
        OR: [
          { id: { contains: q, mode: 'insensitive' } },
          { text: { contains: q, mode: 'insensitive' } },
          { thought: { contains: q, mode: 'insensitive' } },
        ],
      });
    }
    if (cursor) and.push({ id: { gt: cursor[0] } });
    const rows = await this.prisma.verse.findMany({
      where: { AND: and },
      orderBy: { id: 'asc' },
      take: limit + 1,
    });
    const counts = await this.countsFor(rows.slice(0, limit).map((r) => r.id));
    return toPage(
      rows,
      limit,
      (r) => toAdminVerse(r, counts),
      (r) => [r.id],
    );
  }

  async get(id: string): Promise<AdminVerse> {
    const row = await this.find(id);
    return toAdminVerse(row, await this.countsFor([id]));
  }

  async create(body: AdminVerseCreate, req: AppRequest): Promise<AdminVerse> {
    const { ref } = body;
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.verse.create({
          data: {
            ...ref,
            text: body.text,
            thought: body.thought,
            themes: body.themes,
            seasons: body.seasons,
            status: VerseStatus.DRAFT,
          },
        });
        await this.audit.recordForRequest(
          req,
          {
            action: 'verse.create',
            targetType: 'verse',
            targetId: ref.id,
            meta: { themes: body.themes, seasons: body.seasons },
          },
          tx,
        );
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppException(HttpStatus.CONFLICT, ERROR.VERSE_EXISTS);
      }
      throw err;
    }
    invalidateApprovedVerseCache();
    return this.get(ref.id);
  }

  async update(
    id: string,
    patch: AdminVersePatch,
    req: AppRequest,
  ): Promise<AdminVerse> {
    const current = await this.find(id);
    const data: Prisma.VerseUpdateInput = { ...patch };
    const reviewedTextChanged =
      (patch.text !== undefined && patch.text !== current.text) ||
      (patch.thought !== undefined && patch.thought !== current.thought);
    const status =
      patch.status ??
      (current.status === VerseStatus.APPROVED && reviewedTextChanged
        ? VerseStatus.DRAFT
        : current.status);
    data.status = status;
    if (status === VerseStatus.DRAFT && current.status !== VerseStatus.DRAFT) {
      // Back to draft: it needs review again.
      data.reviewedBy = null;
      data.reviewedAt = null;
    }
    await this.prisma.verse.update({ where: { id }, data });
    invalidateApprovedVerseCache();
    this.audit.summarize(req, {
      changed: Object.keys(patch).sort(),
      ...(status !== current.status && {
        status: { from: current.status, to: status },
      }),
    });
    return this.get(id);
  }

  // Ready for the word of the day: needs text, a thought and at least one theme.
  async approve(
    id: string,
    body: AdminVerseApprove,
    req: AppRequest,
  ): Promise<AdminVerse> {
    const current = await this.find(id);
    // refuse if the reviewer saw an older version (an import or another editor)
    if (current.updatedAt.getTime() !== body.expectedUpdatedAt.getTime()) {
      throw new AppException(HttpStatus.CONFLICT, ERROR.VERSE_CHANGED);
    }
    if (
      !current.text.trim() ||
      !current.thought.trim() ||
      !current.themes.length
    ) {
      throw new AppException(HttpStatus.BAD_REQUEST, ERROR.VERSE_INCOMPLETE);
    }
    let reviewedBy = body.reviewedBy;
    if (!reviewedBy) {
      const staff = await this.prisma.user.findUnique({
        where: { id: req.staff!.userId },
        select: { name: true },
      });
      reviewedBy = staff?.name ?? 'Staff';
    }
    // only the row as checked: a change since then is refused, not approved
    const { count } = await this.prisma.verse.updateMany({
      where: { id, updatedAt: current.updatedAt },
      data: {
        status: VerseStatus.APPROVED,
        reviewedBy,
        reviewedAt: this.clock(),
      },
    });
    if (count !== 1) {
      await this.find(id);
      throw new AppException(HttpStatus.CONFLICT, ERROR.VERSE_CHANGED);
    }
    this.audit.summarize(req, {
      status: { from: current.status, to: VerseStatus.APPROVED },
    });
    invalidateApprovedVerseCache();
    return this.get(id);
  }

  async stats(): Promise<AdminVerseStats> {
    const since = new Date(this.clock().getTime() - 30 * 86_400_000);
    const [byStatus, feedback, picks, recentPicks] = await Promise.all([
      this.prisma.verse.groupBy({ by: ['status'], _count: { _all: true } }),
      this.prisma.verseFeedback.groupBy({
        by: ['kind'],
        _count: { _all: true },
      }),
      this.prisma.wordOfTheDay.count(),
      this.prisma.wordOfTheDay.count({ where: { createdAt: { gte: since } } }),
    ]);
    const statusCounts: AdminVerseStats['byStatus'] = {
      DRAFT: 0,
      APPROVED: 0,
      RETIRED: 0,
    };
    for (const g of byStatus) statusCounts[g.status] = g._count._all;
    const feedbackCounts = emptyFeedback();
    for (const g of feedback) feedbackCounts[g.kind] = g._count._all;
    return {
      total: Object.values(statusCounts).reduce((a, b) => a + b, 0),
      byStatus: statusCounts,
      picks: { total: picks, last30Days: recentPicks },
      feedback: feedbackCounts,
      spokeToMeRate:
        picks > 0
          ? Math.round((feedbackCounts.SPOKE_TO_ME / picks) * 1000) / 1000
          : null,
    };
  }

  private async find(id: string): Promise<Verse> {
    const row = await this.prisma.verse.findUnique({ where: { id } });
    if (!row) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.VERSE_NOT_FOUND);
    }
    return row;
  }

  // Picks and feedback per verse, for a page of verses.
  private async countsFor(ids: string[]): Promise<VerseCounts> {
    const counts: VerseCounts = new Map();
    if (ids.length === 0) return counts;
    const [picks, feedback] = await Promise.all([
      this.prisma.wordOfTheDay.groupBy({
        by: ['verseId'],
        where: { verseId: { in: ids } },
        _count: { _all: true },
      }),
      this.prisma.verseFeedback.groupBy({
        by: ['verseId', 'kind'],
        where: { verseId: { in: ids } },
        _count: { _all: true },
      }),
    ]);
    const entry = (id: string) => {
      let c = counts.get(id);
      if (!c) {
        c = { picks: 0, feedback: emptyFeedback() };
        counts.set(id, c);
      }
      return c;
    };
    for (const g of picks) entry(g.verseId).picks = g._count._all;
    for (const g of feedback) {
      entry(g.verseId).feedback[g.kind] = g._count._all;
    }
    return counts;
  }
}

type VerseCounts = Map<
  string,
  { picks: number; feedback: VerseFeedbackCounts }
>;

function toAdminVerse(row: Verse, counts: VerseCounts): AdminVerse {
  const c = counts.get(row.id);
  return {
    id: row.id,
    book: row.book,
    chapter: row.chapter,
    verse: row.verse,
    verseEnd: row.verseEnd,
    text: row.text,
    thought: row.thought,
    themes: row.themes,
    seasons: row.seasons,
    status: row.status,
    reviewedBy: row.reviewedBy,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
    picks: c?.picks ?? 0,
    feedback: c?.feedback ?? emptyFeedback(),
  };
}
