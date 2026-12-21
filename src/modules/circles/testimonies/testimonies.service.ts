import { HttpStatus, Injectable } from '@nestjs/common';
import { ERROR } from '../../../common/constants/messages.config';
import { CryptoService } from '../../../common/crypto/crypto.service';
import { AppException } from '../../../common/errors/app.exception';
import type { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { Testimony, TestimonyPage } from '../../../types/circle.types';
import { ReportTarget } from '../../../generated/prisma/enums';
import { NotificationsService } from '../../notifications/notifications.service';
import { deleteReportsAbout } from '../../reports/report-cleanup';
import { lockReportTarget, openReporters } from '../../reports/report-rules';
import type { CircleMembership } from '../guards/circle-member.guard';
import { assertCanRemove, memberInTx, otherMembers } from '../shared-access';
import {
  olderThan,
  openByAuthor,
  openShared,
  pageOf,
  sealShared,
  SHARED_TEXT_CONTEXT,
  type SharedPageQuery,
  UUID_PATTERN,
} from '../shared-text';
import type { CreateTestimonyInput } from './testimony.dto';

const testimonySelect = (viewerId: string) =>
  ({
    id: true,
    userId: true,
    pointId: true,
    answeredEnc: true,
    textEnc: true,
    createdAt: true,
    _count: { select: { amens: true } },
    amens: { where: { userId: viewerId }, select: { userId: true } },
  }) as const satisfies Prisma.TestimonySelect;

type TestimonyRow = Prisma.TestimonyGetPayload<{
  select: ReturnType<typeof testimonySelect>;
}>;

const notFound = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.TESTIMONY_NOT_FOUND);

// testimony wall; texts encrypted with author's key, shown to members only
@Injectable()
export class TestimoniesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly notifications: NotificationsService,
  ) {}

  // Newest first (`createdAt`, then id). Rows that don't decrypt are left out.
  async page(
    circleId: string,
    viewerId: string,
    { cursor, limit }: SharedPageQuery,
  ): Promise<TestimonyPage> {
    const rows = await this.prisma.testimony.findMany({
      where: { circleId, hiddenAt: null, ...olderThan(cursor) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: testimonySelect(viewerId),
    });
    const page = pageOf(rows, limit);
    return {
      items: await this.views(page.rows, viewerId),
      nextCursor: page.nextCursor,
    };
  }

  // Testimonies on the wall (not hidden): the app's "12 answered prayers".
  count(circleId: string): Promise<number> {
    return this.prisma.testimony.count({ where: { circleId, hiddenAt: null } });
  }

  // share a testimony, or rewrite the caller's own for the same point
  async create(
    m: CircleMembership,
    input: CreateTestimonyInput,
  ): Promise<{ testimony: Testimony; created: boolean }> {
    const { circleId, userId } = m;
    const key = await this.crypto.forUser(userId);
    const answeredEnc = sealShared(
      key,
      input.answered,
      SHARED_TEXT_CONTEXT.testimonyAnswered,
    );
    const textEnc = sealShared(
      key,
      input.text,
      SHARED_TEXT_CONTEXT.testimonyText,
    );

    const { id, created } = await this.prisma.$transaction(async (tx) => {
      const pointKey = input.pointId
        ? { circleId, userId, pointId: input.pointId }
        : null;
      // a rewrite takes the item's report lock first (report → circle order)
      const seen = pointKey
        ? await tx.testimony.findUnique({
            where: { circleId_userId_pointId: pointKey },
            select: { id: true },
          })
        : null;
      if (seen) await lockReportTarget(tx, ReportTarget.TESTIMONY, seen.id);
      const me = await memberInTx(tx, circleId, userId);
      if (pointKey) {
        // One testimony per (author, point): two requests at once queue here.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`testimony:${circleId}:${userId}:${pointKey.pointId}`}))`;
        const existing = await tx.testimony.findUnique({
          where: { circleId_userId_pointId: pointKey },
          select: { id: true, hiddenAt: true },
        });
        // made by a parallel request after the first read: too new to be reported yet
        if (existing) {
          // hidden or reported: the moderator must judge the words that were reported
          if (
            existing.hiddenAt ||
            (await openReporters(tx, ReportTarget.TESTIMONY, existing.id)) > 0
          ) {
            throw new AppException(HttpStatus.CONFLICT, ERROR.TESTIMONY_LOCKED);
          }
          await tx.testimony.update({
            where: { id: existing.id },
            data: { answeredEnc, textEnc },
          });
          return { id: existing.id, created: false };
        }
      }
      const row = await tx.testimony.create({
        data: {
          circleId,
          userId,
          pointId: input.pointId ?? null,
          answeredEnc,
          textEnc,
        },
        select: { id: true },
      });
      const to = await otherMembers(tx, circleId, userId);
      if (to.length) {
        await this.notifications.notify(tx, {
          kind: 'answered',
          to,
          params: {
            circleId,
            circleName: me.circleName,
            from: { id: userId, name: me.userName },
          },
        });
      }
      return { id: row.id, created: true };
    });
    return { testimony: await this.one(circleId, id, userId), created };
  }

  // Author, or the circle's owner or an admin. Hard delete: the words are the author's.
  async remove(m: CircleMembership, testimonyId: string): Promise<void> {
    const { circleId, userId } = m;
    if (!UUID_PATTERN.test(testimonyId)) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      // the item's report lock before the circle's (report-rules.ts order)
      await lockReportTarget(tx, ReportTarget.TESTIMONY, testimonyId);
      const me = await memberInTx(tx, circleId, userId);
      const row = await tx.testimony.findFirst({
        where: { id: testimonyId, circleId },
        select: { userId: true },
      });
      if (!row) throw notFound();
      assertCanRemove(me, row.userId, userId);
      await tx.testimony.delete({ where: { id: testimonyId } });
      // reports about it go with it
      await deleteReportsAbout(tx, ReportTarget.TESTIMONY, [testimonyId]);
    });
  }

  // amen or take it back; idempotent
  async amen(
    m: CircleMembership,
    testimonyId: string,
    say: boolean,
  ): Promise<Testimony> {
    const { circleId, userId } = m;
    if (!UUID_PATTERN.test(testimonyId)) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      await memberInTx(tx, circleId, userId);
      const row = await tx.testimony.findFirst({
        where: { id: testimonyId, circleId, hiddenAt: null },
        select: { id: true },
      });
      if (!row) throw notFound();
      if (say) {
        await tx.testimonyAmen.createMany({
          data: [{ testimonyId, userId }],
          skipDuplicates: true,
        });
      } else {
        await tx.testimonyAmen.deleteMany({ where: { testimonyId, userId } });
      }
    });
    return this.one(circleId, testimonyId, userId);
  }

  // One testimony as the viewer sees it.
  private async one(
    circleId: string,
    id: string,
    viewerId: string,
  ): Promise<Testimony> {
    const row = await this.prisma.testimony.findFirst({
      where: { id, circleId },
      select: testimonySelect(viewerId),
    });
    const [view] = row ? await this.views([row], viewerId) : [];
    if (!view) throw notFound();
    return view;
  }

  private views(
    rows: readonly TestimonyRow[],
    viewerId: string,
  ): Promise<Testimony[]> {
    return openByAuthor('testimony', rows, this.crypto, (row, key) => ({
      id: row.id,
      memberId: row.userId,
      date: row.createdAt.toISOString(),
      answered: openShared(
        key,
        row.answeredEnc,
        SHARED_TEXT_CONTEXT.testimonyAnswered,
      ),
      text: openShared(key, row.textEnc, SHARED_TEXT_CONTEXT.testimonyText),
      amens: row._count.amens,
      saidAmen: row.amens.length > 0,
      // Point ids are made on each phone: only the author's own mean anything to them.
      ...(row.pointId && row.userId === viewerId && { pointId: row.pointId }),
    }));
  }
}
