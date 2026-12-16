import { HttpStatus, Injectable } from '@nestjs/common';
import { ERROR } from '../../../common/constants/messages.config';
import { CryptoService } from '../../../common/crypto/crypto.service';
import { AppException } from '../../../common/errors/app.exception';
import {
  localDateFromDb,
  localDateToDb,
  localToday,
} from '../../../common/utils/dates';
import type { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type {
  CircleRequest,
  CircleRequestPage,
} from '../../../types/circle.types';
import { ReportTarget } from '../../../generated/prisma/enums';
import { NotificationsService } from '../../notifications/notifications.service';
import { deleteReportsAbout } from '../../reports/report-cleanup';
import { lockReportTarget } from '../../reports/report-rules';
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
import type { CreateRequestInput } from './request.dto';

const requestSelect = (viewerId: string) =>
  ({
    id: true,
    userId: true,
    pointId: true,
    textEnc: true,
    createdAt: true,
    answeredAt: true,
    _count: { select: { prayers: true } },
    /** The viewer's last "I prayed for this" day. */
    prayers: {
      where: { userId: viewerId },
      orderBy: { localDate: 'desc' },
      take: 1,
      select: { localDate: true },
    },
  }) as const satisfies Prisma.CircleRequestSelect;

type RequestRow = Prisma.CircleRequestGetPayload<{
  select: ReturnType<typeof requestSelect>;
}>;

const notFound = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.REQUEST_NOT_FOUND);

/**
 * Circle prayer requests (block 4.8). Members only (CircleMemberGuard on every route). The text
 * is encrypted with the asker's key (`circleRequest.text`), a copy separate from their private
 * prayer point, and decrypted only to show it to members of the circle. A hidden request
 * (moderation, 5.5) is left out of every list and can't be prayed for or answered.
 *
 * "I prayed for this" adds a `RequestPrayer` row, once per member per day (their local day,
 * `User.timezone`). It **never** ticks Prayer (backend.md §5): only a finished prayer session
 * does.
 */
@Injectable()
export class RequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Newest first (`createdAt`, then id); the app sorts waiting before answered itself. */
  async page(
    circleId: string,
    viewerId: string,
    { cursor, limit }: SharedPageQuery,
  ): Promise<CircleRequestPage> {
    const rows = await this.prisma.circleRequest.findMany({
      where: { circleId, hiddenAt: null, ...olderThan(cursor) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: requestSelect(viewerId),
    });
    const page = pageOf(rows, limit);
    return {
      items: await this.views(page.rows, viewerId),
      nextCursor: page.nextCursor,
    };
  }

  /** Asks the circle to pray; tells everyone else (`requestNew`, no text). */
  async create(
    m: CircleMembership,
    input: CreateRequestInput,
  ): Promise<CircleRequest> {
    const { circleId, userId } = m;
    const textEnc = sealShared(
      await this.crypto.forUser(userId),
      input.text,
      SHARED_TEXT_CONTEXT.requestText,
    );
    const id = await this.prisma.$transaction(async (tx) => {
      const me = await memberInTx(tx, circleId, userId);
      const row = await tx.circleRequest.create({
        data: { circleId, userId, pointId: input.pointId ?? null, textEnc },
        select: { id: true },
      });
      const to = await otherMembers(tx, circleId, userId);
      if (to.length) {
        await this.notifications.notify(tx, {
          kind: 'requestNew',
          to,
          params: {
            circleId,
            circleName: me.circleName,
            from: { id: userId, name: me.userName },
          },
        });
      }
      return row.id;
    });
    return this.one(circleId, id, userId);
  }

  /** The asker marks it answered (once; again changes nothing). */
  async answer(m: CircleMembership, requestId: string): Promise<CircleRequest> {
    const { circleId, userId } = m;
    if (!UUID_PATTERN.test(requestId)) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      await memberInTx(tx, circleId, userId);
      const row = await tx.circleRequest.findFirst({
        where: { id: requestId, circleId, hiddenAt: null },
        select: { userId: true, answeredAt: true },
      });
      if (!row) throw notFound();
      if (row.userId !== userId) {
        throw new AppException(HttpStatus.FORBIDDEN, ERROR.REQUEST_AUTHOR_ONLY);
      }
      if (!row.answeredAt) {
        await tx.circleRequest.update({
          where: { id: requestId },
          data: { answeredAt: new Date() },
        });
      }
    });
    return this.one(circleId, requestId, userId);
  }

  /** The asker, or the circle's owner or an admin. Hard delete: the words are the asker's. */
  async remove(m: CircleMembership, requestId: string): Promise<void> {
    const { circleId, userId } = m;
    if (!UUID_PATTERN.test(requestId)) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      // the item's report lock before the circle's (report-rules.ts order)
      await lockReportTarget(tx, ReportTarget.CIRCLE_REQUEST, requestId);
      const me = await memberInTx(tx, circleId, userId);
      const row = await tx.circleRequest.findFirst({
        where: { id: requestId, circleId },
        select: { userId: true },
      });
      if (!row) throw notFound();
      assertCanRemove(me, row.userId, userId);
      await tx.circleRequest.delete({ where: { id: requestId } });
      // reports about it go with it
      await deleteReportsAbout(tx, ReportTarget.CIRCLE_REQUEST, [requestId]);
    });
  }

  /**
   * "I prayed for this": once per member per day, on the member's own calendar
   * (`User.timezone`). A second tap the same day changes nothing and notifies nobody. The
   * asker hears about it (`requestPrayed`, batched for 15 minutes per request: "Mummy and 2
   * others prayed for your request"), unless it is their own request or they have left the
   * circle. Never ticks Prayer.
   */
  async pray(
    m: CircleMembership,
    requestId: string,
    now = new Date(),
  ): Promise<CircleRequest> {
    const { circleId, userId } = m;
    if (!UUID_PATTERN.test(requestId)) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      const me = await memberInTx(tx, circleId, userId);
      const row = await tx.circleRequest.findFirst({
        where: { id: requestId, circleId, hiddenAt: null },
        select: { userId: true },
      });
      if (!row) throw notFound();
      const localDate = localDateToDb(
        localToday(me.timeZone ?? undefined, now),
      );
      const { count } = await tx.requestPrayer.createMany({
        data: [{ requestId, userId, localDate }],
        skipDuplicates: true,
      });
      if (!count || row.userId === userId) return;
      const askerIn = await tx.circleMember.count({
        where: { circleId, userId: row.userId, leftAt: null },
      });
      if (!askerIn) return;
      await this.notifications.notify(tx, {
        kind: 'requestPrayed',
        to: row.userId,
        params: {
          circleId,
          circleName: me.circleName,
          requestId,
          from: { id: userId, name: me.userName },
        },
        now,
      });
    });
    return this.one(circleId, requestId, userId);
  }

  /** One request as the viewer sees it. */
  private async one(
    circleId: string,
    id: string,
    viewerId: string,
  ): Promise<CircleRequest> {
    const row = await this.prisma.circleRequest.findFirst({
      where: { id, circleId },
      select: requestSelect(viewerId),
    });
    const [view] = row ? await this.views([row], viewerId) : [];
    if (!view) throw notFound();
    return view;
  }

  private views(
    rows: readonly RequestRow[],
    viewerId: string,
  ): Promise<CircleRequest[]> {
    return openByAuthor('circleRequest', rows, this.crypto, (row, key) => {
      const lastPrayed = row.prayers[0]?.localDate;
      return {
        id: row.id,
        memberId: row.userId,
        text: openShared(key, row.textEnc, SHARED_TEXT_CONTEXT.requestText),
        createdAt: row.createdAt.toISOString(),
        prayedCount: row._count.prayers,
        ...(lastPrayed && { prayedByMe: localDateFromDb(lastPrayed) }),
        ...(row.answeredAt && { answeredAt: row.answeredAt.toISOString() }),
        // Point ids are made on each phone: only the asker's own mean anything to them.
        ...(row.pointId && row.userId === viewerId && { pointId: row.pointId }),
      };
    });
  }
}
