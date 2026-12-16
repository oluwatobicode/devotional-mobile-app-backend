import { Injectable } from '@nestjs/common';
import type { AppRequest } from '../../../common/types/request.types';
import { Prisma } from '../../../generated/prisma/client';
import { ActorType } from '../../../generated/prisma/enums';
import { PrismaService } from '../../../prisma/prisma.service';

// audit row; meta never holds private text or secrets
export interface AuditEntry {
  actorType?: ActorType;
  // The staff member; null for the system (scripts, jobs).
  actorId: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  // a user id goes only under a key in AUDIT_USER_ID_KEYS (audit-meta.ts)
  meta?: Record<string, unknown>;
  ip?: string | null;
}

// Most field names kept from a request body in `meta.fields`.
const MAX_FIELDS = 50;
const MAX_ID_LENGTH = 200;

// audit log writer; in-tx writes go through recordForRequest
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

  // write the request's audit row (in the handler's tx) and mark it done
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

  // Adds safe details to the row this request will get (ids, counts; never private text).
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

// top-level body field names only, never values
export function bodyFieldNames(body: unknown): string[] | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return undefined;
  const names = Object.keys(body).sort();
  return names.length ? names.slice(0, MAX_FIELDS) : undefined;
}
