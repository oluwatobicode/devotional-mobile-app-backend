import { Injectable } from '@nestjs/common';
import type { AppRequest } from '../../../common/types/request.types';
import { Prisma } from '../../../generated/prisma/client';
import { ActorType } from '../../../generated/prisma/enums';
import { PrismaService } from '../../../prisma/prisma.service';

/**
 * One AuditLog row. `meta` is a safe summary: ids, counts, field names,
 * old / new roles or flags. Never private text (prayer, notes, testimonies),
 * passwords, codes, tokens or secrets.
 */
export interface AuditEntry {
  actorType?: ActorType;
  /** The staff member; null for the system (scripts, jobs). */
  actorId: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  // a user id goes only under a key in AUDIT_USER_ID_KEYS (audit-meta.ts)
  meta?: Record<string, unknown>;
  ip?: string | null;
}

/** Most field names kept from a request body in `meta.fields`. */
const MAX_FIELDS = 50;
const MAX_ID_LENGTH = 200;

/**
 * Writes the audit log (docs/backend.md section 19, "Audit"). AuditInterceptor
 * calls it after every admin write and audited view; a handler that changes
 * the database in a transaction should call `recordForRequest(req, …, tx)`
 * inside that transaction instead, so the change and its row commit
 * together (the interceptor then skips that request).
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(
    entry: AuditEntry,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    await db.auditLog.create({
      data: {
        actorType: entry.actorType ?? ActorType.STAFF,
        actorId: entry.actorId,
        action: entry.action.slice(0, 200),
        targetType: entry.targetType?.slice(0, 50) ?? null,
        targetId: entry.targetId?.slice(0, MAX_ID_LENGTH) ?? null,
        meta: entry.meta
          ? (entry.meta as Prisma.InputJsonValue)
          : Prisma.JsonNull,
        ip: entry.ip ?? null,
      },
    });
  }

  /**
   * The row for this admin request, written by the handler (in its
   * transaction when it passes `db`): actor and IP from the request, plus any
   * summary set with `summarize`. Marks the request so AuditInterceptor
   * doesn't write a second row.
   */
  async recordForRequest(
    req: AppRequest,
    entry: Omit<AuditEntry, 'actorId' | 'ip'> & { actorId?: string },
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    await this.record(
      {
        ...entry,
        actorId: entry.actorId ?? req.staff?.userId ?? null,
        ip: clientIp(req),
        meta: { ...req.audit?.summary, ...entry.meta },
      },
      db,
    );
    req.audit = { ...req.audit, written: true };
  }

  /** Adds safe details to the row this request will get (ids, counts; never private text). */
  summarize(req: AppRequest, summary: Record<string, unknown>): void {
    req.audit = {
      ...req.audit,
      summary: { ...req.audit?.summary, ...summary },
    };
  }
}

export function clientIp(req: AppRequest): string | null {
  return req.ip ?? req.socket?.remoteAddress ?? null;
}

/**
 * The names (never the values) of a JSON body's top-level fields, sorted:
 * enough to tell "changed topic and hidden" without copying what was typed.
 */
export function bodyFieldNames(body: unknown): string[] | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return undefined;
  const names = Object.keys(body).sort();
  return names.length ? names.slice(0, MAX_FIELDS) : undefined;
}
