import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ERROR } from '../../../common/constants/messages.config';
import { AppException } from '../../../common/errors/app.exception';
import type { AppRequest } from '../../../common/types/request.types';
import { localDateFromDb } from '../../../common/utils/dates';
import type { Prisma } from '../../../generated/prisma/client';
import {
  AuthProvider,
  CircleBadge,
  StaffRole,
} from '../../../generated/prisma/enums';
import { PrismaService } from '../../../prisma/prisma.service';
import type { AdminPage } from '../../../types/admin-content.types';
import type {
  AdminActor,
  AdminStaffRoleResult,
  AdminSignOutAllResult,
  AdminSuspensionResult,
  AdminUserDetail,
  AdminUserListItem,
} from '../../../types/admin-users.types';
import type { SignInMethod } from '../../../types/auth.types';
import { redisOr503 } from '../../auth/auth.service';
import { SessionService } from '../../auth/session.service';
import {
  BADGE_FROM_DB,
  ROLE_FROM_DB,
  TYPE_FROM_DB,
} from '../../circles/circle.mapper';
import { AccountDeletionService } from '../../users/account-deletion.service';
import { AuditService } from '../audit/audit.service';
import { newStaffSetupCode } from '../auth/setup-code';
import { toPage } from '../content/admin-page';
import {
  isUuid,
  type AdminUserListQuery,
  type OptionalReasonInput,
  type ReasonInput,
  type StaffRoleInput,
} from './admin-users.dto';
import {
  actorRoleInTx,
  assertMayActOnAccount,
  assertNotLastSuperAdmin,
  lockStaffRoles,
  staffSelfAction,
} from './staff-rules';

/** Audit actions written by this service (`AuditLog.action`). */
export const USER_AUDIT = {
  signOutAll: 'user.sign-out-all',
  suspend: 'user.suspend',
  unsuspend: 'user.unsuspend',
  delete: 'user.delete',
  staffRole: 'user.staff-role',
} as const;

const userNotFound = () =>
  new AppException(HttpStatus.NOT_FOUND, ERROR.USER_NOT_FOUND);

const LIST_SELECT = {
  id: true,
  name: true,
  email: true,
  emailVerifiedAt: true,
  createdAt: true,
  suspendedAt: true,
  staffRole: true,
} as const satisfies Prisma.UserSelect;

type ListRow = Prisma.UserGetPayload<{ select: typeof LIST_SELECT }>;

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function toListItem(row: ListRow): AdminUserListItem {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailVerified: row.emailVerifiedAt !== null,
    createdAt: row.createdAt.toISOString(),
    suspendedAt: iso(row.suspendedAt),
    staffRole: row.staffRole,
  };
}

const PROVIDER: Record<AuthProvider, 'google' | 'apple'> = {
  [AuthProvider.GOOGLE]: 'google',
  [AuthProvider.APPLE]: 'apple',
};

/**
 * Staff panel users (block 5.4, docs/backend.md §19 "Users"): search, detail (no private
 * content), sign out everywhere, suspend / unsuspend, delete (the 2.7 path), staff roles.
 * Rules for acting on staff accounts are in `staff-rules.ts`. Every write is audited; the
 * ones that change the database write their row in the same transaction.
 */
@Injectable()
export class AdminUsersService {
  private readonly logger = new Logger(AdminUsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly deletion: AccountDeletionService,
  ) {}

  /** Email or name containing `q` (any case), or the user with id `q`; newest first. */
  async list(query: AdminUserListQuery): Promise<AdminPage<AdminUserListItem>> {
    const and: Prisma.UserWhereInput[] = [];
    if (query.q) {
      const or: Prisma.UserWhereInput[] = [
        { email: { contains: query.q, mode: 'insensitive' } },
        { name: { contains: query.q, mode: 'insensitive' } },
      ];
      if (isUuid(query.q)) or.push({ id: query.q.toLowerCase() });
      and.push({ OR: or });
    }
    if (query.suspended !== undefined) {
      and.push({ suspendedAt: query.suspended ? { not: null } : null });
    }
    if (query.staff !== undefined) {
      and.push({ staffRole: query.staff ? { not: null } : null });
    }
    if (query.cursor) {
      const [at, id] = query.cursor;
      const createdAt = new Date(at);
      and.push({
        OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }],
      });
    }
    const rows = await this.prisma.user.findMany({
      where: { AND: and },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: LIST_SELECT,
    });
    return toPage(rows, query.limit, toListItem, (r) => [
      r.createdAt.toISOString(),
      r.id,
    ]);
  }

  /**
   * Everything staff need to help someone, and nothing private: no prayer, notes,
   * journal, testimony or request text (only counts), never the password hash, TOTP
   * secret, Apple token or session tokens. Audited as `user.view` (`@AuditView`).
   */
  async detail(id: string): Promise<AdminUserDetail> {
    if (!isUuid(id)) throw userNotFound();
    const userId = id.toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        ...LIST_SELECT,
        campus: true,
        timezone: true,
        updatedAt: true,
        localImportAt: true,
        totpEnabledAt: true,
        // Only whether there is one; the hash itself never leaves this query.
        passwordHash: true,
        identities: {
          orderBy: { createdAt: 'asc' },
          select: { provider: true, email: true, createdAt: true },
        },
        engagement: {
          select: {
            lastActiveOn: true,
            segment: true,
            streak: true,
            activeDays30: true,
            tracksUsed: true,
            updatedAt: true,
          },
        },
        memberships: {
          where: { leftAt: null },
          orderBy: { joinedAt: 'asc' },
          select: {
            role: true,
            badge: true,
            joinedAt: true,
            circle: {
              select: {
                id: true,
                name: true,
                type: true,
                deletedAt: true,
                _count: { select: { members: { where: { leftAt: null } } } },
              },
            },
          },
        },
        _count: {
          select: {
            pushTokens: true,
            dayTracks: true,
            prayerSessions: true,
            testimonies: true,
            circleRequests: true,
            reportsMade: true,
          },
        },
      },
    });
    if (!user) throw userNotFound();

    const [sessions, suspension] = await Promise.all([
      redisOr503(this.sessions.countByKind(userId)),
      user.suspendedAt ? this.suspensionOf(userId, user.suspendedAt) : null,
    ]);

    const methods: SignInMethod[] = [];
    if (user.passwordHash) methods.push('password');
    for (const p of ['google', 'apple'] as const) {
      if (user.identities.some((i) => PROVIDER[i.provider] === p)) {
        methods.push(p);
      }
    }
    const open = user.memberships.filter((m) => !m.circle.deletedAt);

    return {
      user: {
        ...toListItem(user),
        emailVerifiedAt: iso(user.emailVerifiedAt),
        campus: user.campus,
        timezone: user.timezone,
        updatedAt: user.updatedAt.toISOString(),
        localImportAt: iso(user.localImportAt),
        totpEnabled: user.totpEnabledAt !== null,
      },
      signInMethods: methods,
      identities: user.identities.map((i) => ({
        provider: PROVIDER[i.provider],
        email: i.email,
        linkedAt: i.createdAt.toISOString(),
      })),
      suspension,
      engagement: user.engagement
        ? {
            lastActiveOn: user.engagement.lastActiveOn
              ? localDateFromDb(user.engagement.lastActiveOn)
              : null,
            segment: user.engagement.segment,
            streak: user.engagement.streak,
            activeDays30: user.engagement.activeDays30,
            tracksUsed: user.engagement.tracksUsed,
            updatedAt: user.engagement.updatedAt.toISOString(),
          }
        : null,
      counts: {
        circles: open.length,
        ownedCircles: open.filter((m) => m.badge === CircleBadge.OWNER).length,
        sessions: { app: sessions.app, staff: sessions.admin },
        pushTokens: user._count.pushTokens,
        dayTracks: user._count.dayTracks,
        prayerSessions: user._count.prayerSessions,
        testimonies: user._count.testimonies,
        requests: user._count.circleRequests,
        reportsMade: user._count.reportsMade,
      },
      circles: user.memberships.map((m) => ({
        id: m.circle.id,
        name: m.circle.name,
        type: TYPE_FROM_DB[m.circle.type],
        role: ROLE_FROM_DB[m.role],
        badge: m.badge ? BADGE_FROM_DB[m.badge] : null,
        joinedAt: m.joinedAt.toISOString(),
        memberCount: m.circle._count.members,
        closedAt: iso(m.circle.deletedAt),
      })),
    };
  }

  /** Who suspended them and why: the latest `user.suspend` audit row. */
  private async suspensionOf(
    userId: string,
    at: Date,
  ): Promise<AdminUserDetail['suspension']> {
    const row = await this.prisma.auditLog.findFirst({
      where: {
        action: USER_AUDIT.suspend,
        targetType: 'user',
        targetId: userId,
      },
      orderBy: { createdAt: 'desc' },
      select: { actorId: true, meta: true },
    });
    const meta = (row?.meta ?? {}) as { reason?: unknown };
    return {
      at: at.toISOString(),
      by: row?.actorId ? await this.actor(row.actorId) : null,
      reason: typeof meta.reason === 'string' ? meta.reason : null,
    };
  }

  private async actor(id: string): Promise<AdminActor | null> {
    const row = await this.prisma.user.findUnique({
      where: { id },
      select: { id: true, name: true },
    });
    return row;
  }

  /** Ends every session (app and staff). Support may do it; a staff account needs a super admin. */
  async signOutAll(
    req: AppRequest,
    id: string,
  ): Promise<AdminSignOutAllResult> {
    const target = await this.target(id);
    assertMayActOnAccount(req.staff!.role, target);
    const sessionsEnded = await redisOr503(this.sessions.revokeAll(target.id));
    this.audit.summarize(req, { sessionsEnded });
    return { sessionsEnded };
  }

  /**
   * Suspends the account: `suspendedAt` (kept if already set) and an audit row with the
   * reason, in one transaction; then every session ends (app and staff) and is
   * remembered as suspended, so a refresh says `403 ACCOUNT_SUSPENDED`. Sign-in (email,
   * Google, Apple), refresh and staff sign-in are refused from then on.
   *
   * Sessions are ended after the commit: a sign-in racing this either sees `suspendedAt`
   * (it checks after storing its session) or had its session listed in time to be swept.
   * Redis down → `503` with the suspension already saved; suspending again (allowed,
   * nothing else changes) sweeps the sessions.
   */
  async suspend(
    req: AppRequest,
    id: string,
    input: ReasonInput,
  ): Promise<AdminSuspensionResult> {
    const staff = req.staff!;
    const userId = this.parseId(id);
    if (userId === staff.userId) throw staffSelfAction();

    const { suspendedAt, changed } = await this.prisma.$transaction(
      async (tx) => {
        await lockStaffRoles(tx);
        const actorRole = await actorRoleInTx(tx, staff);
        const target = await this.targetInTx(tx, userId);
        assertMayActOnAccount(actorRole, target);
        let at = target.suspendedAt;
        const changed = !at;
        if (!at) {
          if (target.staffRole === StaffRole.SUPER_ADMIN) {
            await assertNotLastSuperAdmin(tx, userId);
          }
          at = new Date();
          await tx.user.update({
            where: { id: userId },
            data: { suspendedAt: at },
          });
        }
        await this.audit.recordForRequest(
          req,
          {
            action: USER_AUDIT.suspend,
            targetType: 'user',
            targetId: userId,
            meta: {
              reason: input.reason,
              alreadySuspended: !changed,
              targetStaffRole: target.staffRole,
            },
          },
          tx,
        );
        return { suspendedAt: at, changed };
      },
    );

    const sessionsEnded = await redisOr503(
      this.sessions.revokeAllForSuspension(userId),
    );
    this.logger.log(
      `User ${userId} suspended; ${sessionsEnded} session(s) ended`,
    );
    return {
      id: userId,
      suspendedAt: suspendedAt.toISOString(),
      changed,
      sessionsEnded,
    };
  }

  /** Lifts a suspension. They sign in again as usual (their old sessions stay ended). */
  async unsuspend(
    req: AppRequest,
    id: string,
    input: OptionalReasonInput,
  ): Promise<AdminSuspensionResult> {
    const staff = req.staff!;
    const userId = this.parseId(id);
    const changed = await this.prisma.$transaction(async (tx) => {
      await lockStaffRoles(tx);
      const actorRole = await actorRoleInTx(tx, staff);
      const target = await this.targetInTx(tx, userId);
      assertMayActOnAccount(actorRole, target);
      const changed = target.suspendedAt !== null;
      if (changed) {
        await tx.user.update({
          where: { id: userId },
          data: { suspendedAt: null },
        });
      }
      await this.audit.recordForRequest(
        req,
        {
          action: USER_AUDIT.unsuspend,
          targetType: 'user',
          targetId: userId,
          meta: {
            ...(input.reason !== undefined && { reason: input.reason }),
            wasSuspended: changed,
            targetStaffRole: target.staffRole,
          },
        },
        tx,
      );
      return changed;
    });
    return { id: userId, suspendedAt: null, changed };
  }

  /**
   * Deletes the account through the 2.7 path (`AccountDeletionService`): Apple revoked,
   * circles handed over, everything cascades, sessions ended, the account-deleted email.
   * The staff-role lock, the checks and the audit row run inside the deletion's
   * transaction. Like every audit row about a deleted user, the row then loses the user
   * id (backend.md §16 step 5); its meta keeps the reason.
   */
  async delete(req: AppRequest, id: string, input: ReasonInput): Promise<void> {
    const staff = req.staff!;
    const userId = this.parseId(id);
    if (userId === staff.userId) throw staffSelfAction();
    let targetStaffRole: StaffRole | null = null;
    await this.deletion.deleteByStaff(userId, {
      notFound: userNotFound,
      // Also run before the deletion starts: a refused deletion must not revoke
      // the person's Sign in with Apple (step 1).
      check: async (tx) => {
        await lockStaffRoles(tx);
        const actorRole = await actorRoleInTx(tx, staff);
        const target = await this.targetInTx(tx, userId);
        assertMayActOnAccount(actorRole, target);
        if (target.staffRole === StaffRole.SUPER_ADMIN && !target.suspendedAt) {
          await assertNotLastSuperAdmin(tx, userId);
        }
        targetStaffRole = target.staffRole;
      },
      inTx: async (tx) => {
        await this.audit.recordForRequest(
          req,
          {
            action: USER_AUDIT.delete,
            targetType: 'user',
            targetId: userId,
            meta: { reason: input.reason, targetStaffRole },
          },
          tx,
        );
      },
    });
  }

  /**
   * Gives, changes or removes a staff role (super admins only; the route is
   * `@Staff()`). Never your own (`STAFF_SELF_ACTION`), never the last active super
   * admin (`LAST_SUPER_ADMIN`). Takes effect on their next request (AdminGuard reads the
   * role every time; removed staff have their session ended there). Someone staff without
   * two-factor yet gets a new one-time setup code in the answer (shown once; the super
   * admin hands it over), which their first staff sign-in needs.
   */
  async setStaffRole(
    req: AppRequest,
    id: string,
    input: StaffRoleInput,
  ): Promise<AdminStaffRoleResult> {
    const staff = req.staff!;
    const userId = this.parseId(id);
    if (userId === staff.userId) throw staffSelfAction();
    return this.prisma.$transaction(async (tx) => {
      await lockStaffRoles(tx);
      const actorRole = await actorRoleInTx(tx, staff);
      if (actorRole !== StaffRole.SUPER_ADMIN) {
        throw new AppException(HttpStatus.FORBIDDEN, ERROR.STAFF_ROLE_REQUIRED);
      }
      const target = await this.targetInTx(tx, userId);
      const previousRole = target.staffRole;
      if (
        previousRole === StaffRole.SUPER_ADMIN &&
        input.role !== StaffRole.SUPER_ADMIN &&
        !target.suspendedAt
      ) {
        await assertNotLastSuperAdmin(tx, userId);
      }
      // Staff without two-factor yet get a one-time setup code (they need it to turn
      // two-factor on); leaving staff loses any code.
      const setup =
        input.role && !target.totpEnabledAt
          ? newStaffSetupCode(new Date())
          : null;
      if (previousRole !== input.role || setup || !input.role) {
        await tx.user.update({
          where: { id: userId },
          data: {
            staffRole: input.role,
            totpSetupCodeHash: setup?.hash ?? null,
            totpSetupCodeExpiresAt: setup?.expiresAt ?? null,
          },
        });
      }
      await this.audit.recordForRequest(
        req,
        {
          action: USER_AUDIT.staffRole,
          targetType: 'user',
          targetId: userId,
          // Whether a code was made, never the code.
          meta: {
            from: previousRole,
            to: input.role,
            setupCodeIssued: setup !== null,
          },
        },
        tx,
      );
      return {
        id: userId,
        staffRole: input.role,
        previousRole,
        setupCode: setup?.code ?? null,
        setupCodeExpiresAt: setup?.expiresAt.toISOString() ?? null,
      };
    });
  }

  private parseId(id: string): string {
    if (!isUuid(id)) throw userNotFound();
    return id.toLowerCase();
  }

  private async target(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: this.parseId(id) },
      select: { id: true, staffRole: true, suspendedAt: true },
    });
    if (!user) throw userNotFound();
    return user;
  }

  /**
   * The target's row, locked until the transaction ends. `FOR NO KEY UPDATE`, not
   * `FOR UPDATE`: it doesn't block rows that only reference the user (a nudge or inbox
   * item for them, taken under a circle lock), so holding it while account deletion
   * locks circles can't deadlock with a circle action waiting on it.
   */
  private async targetInTx(tx: Prisma.TransactionClient, userId: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "User" WHERE id = ${userId} FOR NO KEY UPDATE`;
    if (!rows.length) throw userNotFound();
    return tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        id: true,
        staffRole: true,
        suspendedAt: true,
        totpEnabledAt: true,
      },
    });
  }
}
