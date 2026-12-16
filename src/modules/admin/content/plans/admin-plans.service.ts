import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { ERROR } from '../../../../common/constants/messages.config';
import { AppException } from '../../../../common/errors/app.exception';
import type { AppRequest } from '../../../../common/types/request.types';
import { Prisma } from '../../../../generated/prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import type { AdminPlan } from '../../../../types/admin-content.types';
import {
  PLAN_SELECT,
  planColumns,
  toReadingPlan,
} from '../../../plans/plan.mapper';
import { ADMIN_CLOCK, type AdminClock } from '../../admin.clock';
import { AuditService } from '../../audit/audit.service';
import { isForeignKeyViolation, isUniqueViolation } from '../prisma-errors';
import type {
  AdminPlanCreate,
  AdminPlanOrder,
  AdminPlanPatch,
} from './admin-plans.dto';

const ADMIN_PLAN_SELECT = {
  ...PLAN_SELECT,
  sortOrder: true,
  hidden: true,
  editedAt: true,
  updatedAt: true,
  _count: { select: { progress: true } },
} as const satisfies Prisma.ReadingPlanSelect;

type Row = Prisma.ReadingPlanGetPayload<{ select: typeof ADMIN_PLAN_SELECT }>;

const ORDER: Prisma.ReadingPlanOrderByWithRelationInput[] = [
  { sortOrder: 'asc' },
  { id: 'asc' },
];

/**
 * Reading plans in the admin panel (block 5.3). Creating, editing and reordering stamp
 * `editedAt`, so `prisma db seed` leaves the plan as staff left it; hiding doesn't (the seed
 * never touches `hidden`). `GET /v1/plans` hashes its body for the ETag, so any change here
 * that the app sees changes the ETag. A plan with progress is never deleted (hide it).
 */
@Injectable()
export class AdminPlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(ADMIN_CLOCK) private readonly clock: AdminClock,
  ) {}

  async list(): Promise<AdminPlan[]> {
    const rows = await this.prisma.readingPlan.findMany({
      orderBy: ORDER,
      select: ADMIN_PLAN_SELECT,
    });
    const active = await this.activeCounts(rows.map((r) => r.id));
    return rows.map((r) => toAdminPlan(r, active.get(r.id) ?? 0));
  }

  async get(id: string): Promise<AdminPlan> {
    const row = await this.find(id);
    const active = await this.activeCounts([id]);
    return toAdminPlan(row, active.get(id) ?? 0);
  }

  async create(body: AdminPlanCreate, req: AppRequest): Promise<AdminPlan> {
    const { hidden, ...plan } = body;
    try {
      await this.prisma.$transaction(async (tx) => {
        const last = await tx.readingPlan.aggregate({
          _max: { sortOrder: true },
        });
        const sortOrder = (last._max.sortOrder ?? -1) + 1;
        await tx.readingPlan.create({
          data: {
            id: plan.id,
            ...planColumns(plan, sortOrder),
            hidden: hidden ?? false,
            editedAt: this.clock(),
          },
        });
        await this.audit.recordForRequest(
          req,
          {
            action: 'plan.create',
            targetType: 'plan',
            targetId: plan.id,
            meta: { days: plan.days.length, sortOrder, hidden: !!hidden },
          },
          tx,
        );
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new AppException(HttpStatus.CONFLICT, ERROR.PLAN_EXISTS);
      }
      throw err;
    }
    return this.get(plan.id);
  }

  async update(
    id: string,
    patch: AdminPlanPatch,
    req: AppRequest,
  ): Promise<AdminPlan> {
    const current = await this.find(id);
    const { days, ...fields } = patch;
    await this.prisma.$transaction(async (tx) => {
      // The plan's row, so a start (its foreign key) waits until this commits and the
      // count below can't miss one that committed first.
      const [row] = await tx.$queryRaw<{ days: Prisma.JsonValue }[]>`
        SELECT days FROM "ReadingPlan" WHERE id = ${id} FOR UPDATE`;
      if (!row) {
        throw new AppException(HttpStatus.NOT_FOUND, ERROR.PLAN_NOT_FOUND);
      }
      // Shorter while people are on it (progress not left) → 409: their done days past the
      // new end would be lost from view. Longer is fine.
      if (days && days.length < dayCount(row.days)) {
        // a restart revives a tombstone by UPDATE (no foreign key check), so lock them too
        await tx.$executeRaw`
          SELECT 1 FROM "PlanProgress"
          WHERE "planId" = ${id} AND "deletedAt" IS NOT NULL FOR SHARE`;
        const onIt = await tx.planProgress.count({
          where: { planId: id, deletedAt: null },
        });
        if (onIt > 0) {
          throw new AppException(HttpStatus.CONFLICT, ERROR.PLAN_DAYS_IN_USE);
        }
      }
      await tx.readingPlan.update({
        where: { id },
        data: {
          ...fields,
          ...(days && { days: days }),
          editedAt: this.clock(),
        },
      });
    });
    this.audit.summarize(req, {
      changed: Object.keys(patch).sort(),
      ...(days && { days: { from: dayCount(current.days), to: days.length } }),
      progress: current._count.progress,
    });
    return this.get(id);
  }

  /**
   * The new order of every plan (hidden ones too): `sortOrder` = position. Only plans that move
   * are written (and stamped `editedAt`).
   */
  async reorder(body: AdminPlanOrder, req: AppRequest): Promise<AdminPlan[]> {
    await this.prisma.$transaction(async (tx) => {
      const rows = await tx.readingPlan.findMany({
        select: { id: true, sortOrder: true },
      });
      const known = new Set(rows.map((r) => r.id));
      if (
        rows.length !== body.ids.length ||
        body.ids.some((id) => !known.has(id))
      ) {
        throw new AppException(
          HttpStatus.BAD_REQUEST,
          ERROR.PLAN_ORDER_INVALID,
        );
      }
      const before = new Map(rows.map((r) => [r.id, r.sortOrder]));
      const now = this.clock();
      const moved = body.ids.filter((id, i) => before.get(id) !== i);
      for (const id of moved) {
        await tx.readingPlan.update({
          where: { id },
          data: { sortOrder: body.ids.indexOf(id), editedAt: now },
        });
      }
      await this.audit.recordForRequest(
        req,
        {
          action: 'plan.reorder',
          targetType: 'plan',
          meta: { plans: body.ids.length, moved },
        },
        tx,
      );
    });
    return this.list();
  }

  async setHidden(
    id: string,
    hidden: boolean,
    req: AppRequest,
  ): Promise<AdminPlan> {
    const current = await this.find(id);
    if (current.hidden !== hidden) {
      await this.prisma.readingPlan.update({ where: { id }, data: { hidden } });
    }
    this.audit.summarize(req, {
      changed: current.hidden !== hidden,
      progress: current._count.progress,
    });
    return this.get(id);
  }

  /**
   * Deletes a plan nobody ever started. Any progress row (people on it, or who left it and
   * whose tombstone is still kept) → 409 PLAN_HAS_PROGRESS: hide it instead. The foreign key
   * from PlanProgress backs this up if someone starts the plan in between.
   */
  async remove(id: string, req: AppRequest): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        const plan = await tx.readingPlan.findUnique({
          where: { id },
          select: { id: true, _count: { select: { progress: true } } },
        });
        if (!plan) {
          throw new AppException(HttpStatus.NOT_FOUND, ERROR.PLAN_NOT_FOUND);
        }
        if (plan._count.progress > 0) {
          throw new AppException(HttpStatus.CONFLICT, ERROR.PLAN_HAS_PROGRESS);
        }
        await tx.readingPlan.delete({ where: { id } });
        await this.audit.recordForRequest(
          req,
          { action: 'plan.delete', targetType: 'plan', targetId: id },
          tx,
        );
      });
    } catch (err) {
      if (isForeignKeyViolation(err)) {
        throw new AppException(HttpStatus.CONFLICT, ERROR.PLAN_HAS_PROGRESS);
      }
      throw err;
    }
  }

  private async find(id: string): Promise<Row> {
    const row = await this.prisma.readingPlan.findUnique({
      where: { id },
      select: ADMIN_PLAN_SELECT,
    });
    if (!row) {
      throw new AppException(HttpStatus.NOT_FOUND, ERROR.PLAN_NOT_FOUND);
    }
    return row;
  }

  /** People on each plan now (progress not left). */
  private async activeCounts(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const groups = await this.prisma.planProgress.groupBy({
      by: ['planId'],
      where: { planId: { in: ids }, deletedAt: null },
      _count: { _all: true },
    });
    return new Map(groups.map((g) => [g.planId, g._count._all]));
  }
}

const dayCount = (days: Prisma.JsonValue) =>
  Array.isArray(days) ? days.length : 0;

function toAdminPlan(row: Row, activeCount: number): AdminPlan {
  return {
    ...toReadingPlan(row),
    sortOrder: row.sortOrder,
    hidden: row.hidden,
    activeCount,
    progressCount: row._count.progress,
    editedAt: row.editedAt?.toISOString() ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}
