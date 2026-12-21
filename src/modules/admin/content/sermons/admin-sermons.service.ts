import { InjectQueue } from '@nestjs/bullmq';
import { invalidateSermonListCache } from '../../../sermons/sermons.service';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { ERROR } from '../../../../common/constants/messages.config';
import { AppException } from '../../../../common/errors/app.exception';
import type { AppRequest } from '../../../../common/types/request.types';
import type {
  Prisma,
  Sermon as SermonRow,
  SermonSyncRun,
} from '../../../../generated/prisma/client';
import { SermonTopic, TopicSource } from '../../../../generated/prisma/enums';
import {
  SERMON_SYNC_JOB,
  SERMON_SYNC_QUEUE,
} from '../../../../jobs/sermon-sync.queue';
import { PrismaService } from '../../../../prisma/prisma.service';
import type {
  AdminPage,
  AdminSermon,
  AdminSermonSyncRun,
  AdminTodaySermon,
  QueuedJob,
} from '../../../../types/admin-content.types';
import type { TopicId } from '../../../../types/sermon.types';
import {
  TODAY_SERMON_SETTING,
  VISIBLE_SERMON,
} from '../../../sermons/sermons.service';
import { AuditService } from '../../audit/audit.service';
import { toPage } from '../admin-page';
import { queueRunNow } from '../run-now';
import type {
  AdminSermonListQuery,
  AdminSermonPatch,
  AdminSyncRunListQuery,
  TodaySermonPut,
} from './admin-sermons.dto';

// Fixed id of the staff "run now" sync job (one at a time).
export const SERMON_SYNC_RUN_NOW_JOB_ID = 'sermon-sync-run-now';

@Injectable()
export class AdminSermonsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @InjectQueue(SERMON_SYNC_QUEUE) private readonly queue: Queue,
  ) {}

  async list(query: AdminSermonListQuery): Promise<AdminPage<AdminSermon>> {
    const { q, topic, hidden, removed, embeddable, cursor, limit } = query;
    const and: Prisma.SermonWhereInput[] = [{ orgId: null }];
    if (q) {
      and.push({
        OR: (['title', 'rawTitle', 'preacher', 'series'] as const).map(
          (field) => ({ [field]: { contains: q, mode: 'insensitive' } }),
        ),
      });
    }
    if (topic) {
      and.push({ topic: topic === 'none' ? null : toDbTopic(topic) });
    }
    if (hidden !== undefined) and.push({ hidden });
    if (removed !== undefined) {
      and.push({ removedAt: removed ? { not: null } : null });
    }
    if (embeddable !== undefined) and.push({ embeddable });
    if (cursor) {
      const [at, id] = cursor;
      and.push({
        OR: [
          { publishedAt: { lt: new Date(at) } },
          { publishedAt: new Date(at), id: { gt: id } },
        ],
      });
    }
    const rows = await this.prisma.sermon.findMany({
      where: { AND: and },
      orderBy: [{ publishedAt: 'desc' }, { id: 'asc' }],
      take: limit + 1,
    });
    return toPage(rows, limit, toAdminSermon, (r) => [
      r.publishedAt.toISOString(),
      r.id,
    ]);
  }

  async get(id: string): Promise<AdminSermon> {
    return toAdminSermon(await this.find(id));
  }

  // staff edits are marked ADMIN so the sync keeps them; auto hands back
  async update(
    id: string,
    patch: AdminSermonPatch,
    req: AppRequest,
  ): Promise<AdminSermon> {
    const current = await this.find(id);
    const data: Prisma.SermonUpdateInput = {};
    const auto = new Set(patch.auto ?? []);

    if (patch.topic !== undefined) {
      data.topic = patch.topic ? toDbTopic(patch.topic) : null;
      data.topicSource = TopicSource.ADMIN;
    } else if (auto.has('topic')) {
      data.topicSource = TopicSource.AUTO;
    }

    if (patch.preacher !== undefined) {
      data.preacher = patch.preacher;
      data.preacherSource = TopicSource.ADMIN;
    } else if (auto.has('preacher')) {
      data.preacherSource = TopicSource.AUTO;
    }

    if (patch.series !== undefined || patch.part !== undefined) {
      if (patch.series !== undefined) data.series = patch.series;
      // No series, no part.
      if (patch.series === null) data.part = null;
      else if (patch.part !== undefined) data.part = patch.part;
      data.seriesSource = TopicSource.ADMIN;
    } else if (auto.has('series')) {
      data.seriesSource = TopicSource.AUTO;
    }

    if (patch.hidden !== undefined) data.hidden = patch.hidden;

    const row = await this.prisma.sermon.update({ where: { id }, data });
    invalidateSermonListCache();
    this.audit.summarize(req, {
      changed: Object.keys(data).sort(),
      ...(patch.hidden !== undefined &&
        patch.hidden !== current.hidden && { hidden: patch.hidden }),
      ...(patch.topic !== undefined && {
        topic: { from: fromDbTopic(current.topic), to: patch.topic },
      }),
      ...(auto.size > 0 && { auto: [...auto].sort() }),
    });
    return toAdminSermon(row);
  }

  async syncRuns(
    query: AdminSyncRunListQuery,
  ): Promise<AdminPage<AdminSermonSyncRun>> {
    const { cursor, limit } = query;
    const rows = await this.prisma.sermonSyncRun.findMany({
      where: {
        orgId: null,
        ...(cursor && {
          OR: [
            { startedAt: { lt: new Date(cursor[0]) } },
            { startedAt: new Date(cursor[0]), id: { lt: cursor[1] } },
          ],
        }),
      },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    return toPage(rows, limit, toAdminSyncRun, (r) => [
      r.startedAt.toISOString(),
      r.id,
    ]);
  }

  // "Run now": adds a `run-now` job to the worker's sermon-sync queue.
  runNow(): Promise<QueuedJob> {
    return queueRunNow(
      this.queue,
      SERMON_SYNC_JOB.RUN_NOW,
      SERMON_SYNC_RUN_NOW_JOB_ID,
      { attempts: 1 },
    );
  }

  async todaySermon(): Promise<AdminTodaySermon> {
    const setting = await this.prisma.appSetting.findUnique({
      where: { key: TODAY_SERMON_SETTING },
    });
    const pick = readPick(setting?.value);
    if (!pick) {
      return {
        pick: null,
        updatedAt: setting?.updatedAt.toISOString() ?? null,
      };
    }
    const sermon = await this.prisma.sermon.findUnique({
      where: { id: pick.sermonId },
    });
    return {
      pick: { ...pick, sermon: sermon ? toAdminSermon(sermon) : null },
      updatedAt: setting!.updatedAt.toISOString(),
    };
  }

  // Sets today's sermon: one in the app's list, on one day or until cleared.
  async setTodaySermon(
    body: TodaySermonPut,
    req: AppRequest,
  ): Promise<AdminTodaySermon> {
    const sermon = await this.prisma.sermon.findUnique({
      where: { id: body.sermonId },
    });
    if (!sermon || sermon.orgId !== null) {
      throw new AppException(
        HttpStatus.NOT_FOUND,
        ERROR.ADMIN_SERMON_NOT_FOUND,
      );
    }
    if (!isVisible(sermon)) {
      throw new AppException(HttpStatus.CONFLICT, ERROR.SERMON_NOT_VISIBLE);
    }
    const value = { id: sermon.id, date: body.date ?? null };
    const updatedById = req.staff?.userId ?? null;
    await this.prisma.$transaction(async (tx) => {
      await tx.appSetting.upsert({
        where: { key: TODAY_SERMON_SETTING },
        create: { key: TODAY_SERMON_SETTING, value, updatedById },
        update: { value, updatedById },
      });
      await this.audit.recordForRequest(
        req,
        {
          action: 'today-sermon.set',
          targetType: 'sermon',
          targetId: sermon.id,
          meta: { date: value.date },
        },
        tx,
      );
    });
    return this.todaySermon();
  }

  // Back to the app's daily cycle.
  async clearTodaySermon(req: AppRequest): Promise<void> {
    const { count } = await this.prisma.appSetting.deleteMany({
      where: { key: TODAY_SERMON_SETTING },
    });
    this.audit.summarize(req, { cleared: count > 0 });
  }

  private async find(id: string): Promise<SermonRow> {
    const row = await this.prisma.sermon.findUnique({ where: { id } });
    if (!row || row.orgId !== null) {
      throw new AppException(
        HttpStatus.NOT_FOUND,
        ERROR.ADMIN_SERMON_NOT_FOUND,
      );
    }
    return row;
  }
}

function isVisible(row: SermonRow): boolean {
  return (
    row.orgId === VISIBLE_SERMON.orgId &&
    row.removedAt === null &&
    !row.hidden &&
    row.embeddable
  );
}

// The stored pick (a bare id from before 5.3, or `{ id, date }`).
function readPick(
  value: unknown,
): { sermonId: string; date: string | null } | null {
  if (typeof value === 'string' && value)
    return { sermonId: value, date: null };
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const { id, date } = value as Record<string, unknown>;
    if (typeof id === 'string' && id) {
      return { sermonId: id, date: typeof date === 'string' ? date : null };
    }
  }
  return null;
}

const toDbTopic = (topic: TopicId): SermonTopic =>
  topic.toUpperCase() as SermonTopic;
const fromDbTopic = (topic: SermonTopic | null): TopicId | null =>
  topic ? (topic.toLowerCase() as TopicId) : null;
const source = (s: TopicSource) => (s === TopicSource.ADMIN ? 'admin' : 'auto');

export function toAdminSermon(row: SermonRow): AdminSermon {
  return {
    id: row.id,
    title: row.title,
    rawTitle: row.rawTitle,
    duration: row.durationSec,
    preacher: row.preacher,
    series: row.series,
    part: row.part,
    topic: fromDbTopic(row.topic),
    sources: {
      topic: source(row.topicSource),
      preacher: source(row.preacherSource),
      series: source(row.seriesSource),
    },
    publishedAt: row.publishedAt.toISOString(),
    hidden: row.hidden,
    embeddable: row.embeddable,
    removedAt: row.removedAt?.toISOString() ?? null,
    visible: isVisible(row),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toAdminSyncRun(row: SermonSyncRun): AdminSermonSyncRun {
  return {
    id: row.id,
    startedAt: row.startedAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    added: row.added,
    updated: row.updated,
    removed: row.removed,
    error: row.error,
    status: row.error ? 'failed' : row.finishedAt ? 'ok' : 'running',
  };
}
