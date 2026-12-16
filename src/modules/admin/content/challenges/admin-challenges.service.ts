import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ERROR } from '../../../../common/constants/messages.config';
import { AppException } from '../../../../common/errors/app.exception';
import type { AppRequest } from '../../../../common/types/request.types';
import { localToday } from '../../../../common/utils/dates';
import { Prisma } from '../../../../generated/prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import type { AdminChallenge } from '../../../../types/admin-content.types';
import { ADMIN_CLOCK, type AdminClock } from '../../admin.clock';
import { AuditService } from '../../audit/audit.service';
import { isUniqueViolation } from '../prisma-errors';
import {
  challengeColumns,
  CHALLENGE_SELECT,
  toChallenge,
  trackForKind,
} from '../../../challenges/challenge.mapper';
import { CHALLENGE_KIND } from '../../../../types/challenge.types';
import type {
  AdminChallengeCreate,
  AdminChallengeFeature,
  AdminChallengePatch,
} from './admin-challenges.dto';

const ADMIN_CHALLENGE_SELECT = {
  ...CHALLENGE_SELECT,
  track: true,
  sortOrder: true,
  featuredFrom: true,
  featuredTo: true,
  editedAt: true,
  updatedAt: true,
  _count: { select: { circles: true } },
} as const satisfies Prisma.ChallengeSelect;

type Row = Prisma.ChallengeGetPayload<{
  select: typeof ADMIN_CHALLENGE_SELECT;
}>;

/**
 * Challenges in the admin panel (block 5.3). Creating or editing one stamps `editedAt`, so
 * `prisma db seed` leaves it as staff left it (featuring doesn't: the seed never touches the
 * featured dates). Never deleted: circles point at challenges.
 */
@Injectable()
export class AdminChallengesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  async list(): Promise<AdminChallenge[]> {
    const rows = await this.prisma.challenge.findMany({
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      select: ADMIN_CHALLENGE_SELECT,
    });
    const today = localToday(undefined, this.clock());
    return rows.map((r) => toAdminChallenge(r, today));
  }

  async get(id: string): Promise<AdminChallenge> {
    return toAdminChallenge(
      await this.find(id),
      localToday(undefined, this.clock()),
    );
  }

  async create(
    body: AdminChallengeCreate,
    req: AppRequest,
  ): Promise<AdminChallenge> {
    const now = this.clock();
    try {
      await this.prisma.$transaction(async (tx) => {
        const last = await tx.challenge.aggregate({
          _max: { sortOrder: true },
        });
        const sortOrder = (last._max.sortOrder ?? -1) + 1;
        await tx.challenge.create({
          data: {
            id: body.id,
            ...challengeColumns(body, sortOrder),
            editedAt: now,
          },
        });
        await this.audit.recordForRequest(
          req,
          {
            action: 'challenge.create',
            targetType: 'challenge',
            targetId: body.id,
            meta: { kind: body.kind, days: body.days, sortOrder },
          },
          tx,
        );
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppException(HttpStatus.CONFLICT, ERROR.CHALLENGE_EXISTS);
      }
      throw err;
    }
    return this.get(body.id);
  }

  async update(
    id: string,
    patch: AdminChallengePatch,
    req: AppRequest,
  ): Promise<AdminChallenge> {
    const current = await this.find(id);
    const { kind, ...fields } = patch;
    const data: Prisma.ChallengeUpdateInput = {
      ...fields,
      editedAt: this.clock(),
    };
    if (kind !== undefined) {
      const dbKind = kind === CHALLENGE_KIND.READING ? 'READING' : 'PRAYER';
      if (dbKind !== current.kind && current._count.circles > 0) {
        throw new AppException(HttpStatus.CONFLICT, ERROR.CHALLENGE_IN_USE);
      }
      data.kind = dbKind;
      data.track = trackForKind(kind);
    }
    await this.prisma.challenge.update({ where: { id }, data });
    this.audit.summarize(req, {
      changed: Object.keys(patch).sort(),
      circles: current._count.circles,
    });
    return this.get(id);
  }

  /** "This week" in the app, once it shows featured challenges (not served yet). */
  async feature(
    id: string,
    body: AdminChallengeFeature | null,
    req: AppRequest,
  ): Promise<AdminChallenge> {
    await this.find(id);
    await this.prisma.challenge.update({
      where: { id },
      data: {
        featuredFrom: body ? new Date(`${body.from}T00:00:00Z`) : null,
        featuredTo: body ? new Date(`${body.to}T00:00:00Z`) : null,
      },
    });
    this.audit.summarize(
      req,
      body ? { from: body.from, to: body.to } : { cleared: true },
    );
    return this.get(id);
  }

  private async find(id: string): Promise<Row> {
    const row = await this.prisma.challenge.findUnique({
      where: { id },
      select: ADMIN_CHALLENGE_SELECT,
    });
    if (!row) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.CHALLENGE_NOT_FOUND);
    }
    return row;
  }
}

const isoDay = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;

function toAdminChallenge(row: Row, today: string): AdminChallenge {
  const from = isoDay(row.featuredFrom);
  const to = isoDay(row.featuredTo);
  return {
    ...toChallenge(row),
    track: row.track,
    sortOrder: row.sortOrder,
    featuredFrom: from,
    featuredTo: to,
    featured: !!from && !!to && from <= today && today <= to,
    circleCount: row._count.circles,
    editedAt: row.editedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}
