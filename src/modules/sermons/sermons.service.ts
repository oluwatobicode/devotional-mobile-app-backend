import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ERROR } from '../../common/constants/messages.config';
import { AppException } from '../../common/errors/app.exception';
import { localToday, type LocalDate } from '../../common/utils/dates';
import { env } from '../../config/env.validation';
import type { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import type { Sermon, SermonList } from '../../types/sermon.types';
import { SERMON_SELECT, toSermon } from './sermon.mapper';
import { todaysSermonIndex } from './todays-sermon';

/** `AppSetting` key holding the sermon id staff picked for today. */
export const TODAY_SERMON_SETTING = 'today_sermon';

/** What the app may see: in the playlist, not hidden, playable in the app. */
export const VISIBLE_SERMON: Prisma.SermonWhereInput = {
  orgId: null,
  removedAt: null,
  hidden: false,
  embeddable: true,
};

const NEWEST_FIRST: Prisma.SermonOrderByWithRelationInput[] = [
  { publishedAt: 'desc' },
  { id: 'asc' },
];

@Injectable()
export class SermonsService {
  private readonly logger = new Logger(SermonsService.name);

  constructor(private readonly prisma: PrismaService) {}

  get playlistId(): string {
    return env.YOUTUBE_PLAYLIST_ID ?? '';
  }

  async list(): Promise<SermonList> {
    const rows = await this.prisma.sermon.findMany({
      where: VISIBLE_SERMON,
      orderBy: NEWEST_FIRST,
      select: SERMON_SELECT,
    });
    return { playlistId: this.playlistId, sermons: rows.map(toSermon) };
  }

  async etag(): Promise<string> {
    const agg = await this.prisma.sermon.aggregate({
      where: VISIBLE_SERMON,
      _count: { _all: true },
      _max: { updatedAt: true },
    });
    const seed = `${this.playlistId}:${agg._count._all}:${agg._max.updatedAt?.getTime() ?? 0}`;
    return `"${createHash('sha256').update(seed).digest('base64url').slice(0, 27)}"`;
  }

  /**
   * `GET /v1/sermons/today?date=YYYY-MM-DD`: the sermon staff picked
   * (`AppSetting` `today_sermon`) if it is still visible; otherwise the app's
   * daily cycle through the newest-first list (see todays-sermon.ts), so the
   * server and the app agree. `date` is the phone's local day; without it,
   * today in Lagos.
   */
  async today(date: LocalDate = localToday()): Promise<Sermon> {
    const pickedId = await this.pickedTodayId(date);
    if (pickedId) {
      const picked = await this.prisma.sermon.findFirst({
        where: { ...VISIBLE_SERMON, id: pickedId },
        select: SERMON_SELECT,
      });
      if (picked) return toSermon(picked);
      this.logger.warn(
        `today_sermon ${pickedId} is missing or hidden; using the daily cycle`,
      );
    }

    const count = await this.prisma.sermon.count({ where: VISIBLE_SERMON });
    const index = todaysSermonIndex(date, count);
    const sermon =
      index >= 0
        ? await this.prisma.sermon.findFirst({
            where: VISIBLE_SERMON,
            orderBy: NEWEST_FIRST,
            skip: index,
            select: SERMON_SELECT,
          })
        : null;
    if (!sermon) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.SERMON_NOT_FOUND);
    }
    return toSermon(sermon);
  }

  /**
   * The setting's value is the sermon id, or `{ "id": "…", "date"?: "YYYY-MM-DD" }` (what the
   * admin panel writes, block 5.3). With a `date`, the pick holds only on that local day;
   * without one, until staff clear it.
   */
  private async pickedTodayId(date: LocalDate): Promise<string | undefined> {
    const setting = await this.prisma.appSetting.findUnique({
      where: { key: TODAY_SERMON_SETTING },
    });
    return pickedSermonId(setting?.value, date);
  }
}

/** See `pickedTodayId`. Anything unexpected in the setting counts as no pick. */
export function pickedSermonId(
  value: unknown,
  date: LocalDate,
): string | undefined {
  if (typeof value === 'string' && value) return value;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const { id, date: onDay } = value as Record<string, unknown>;
    if (typeof id !== 'string' || !id) return undefined;
    if (onDay != null && onDay !== date) return undefined;
    return id;
  }
  return undefined;
}
