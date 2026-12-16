import { Injectable } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import type { AdminPage } from '../../../types/admin-content.types';
import type { AdminAuditEntry } from '../../../types/admin.types';
import { toPage } from '../content/admin-page';
import type { AdminAuditListQuery } from './admin-audit.dto';

// the audit log browser (super admins; not itself audited)
@Injectable()
export class AdminAuditService {
  constructor(private readonly prisma: PrismaService) {}

  async list(query: AdminAuditListQuery): Promise<AdminPage<AdminAuditEntry>> {
    const where: Prisma.AuditLogWhereInput[] = [];
    if (query.actor) where.push({ actorId: query.actor });
    if (query.action) where.push({ action: query.action });
    if (query.targetType) where.push({ targetType: query.targetType });
    if (query.targetId) where.push({ targetId: query.targetId });
    if (query.from) where.push({ createdAt: { gte: new Date(query.from) } });
    if (query.to) where.push({ createdAt: { lte: new Date(query.to) } });
    if (query.cursor) {
      // keyset: strictly older than the last row, ties broken by id
      const [at, id] = query.cursor;
      const t = new Date(at);
      where.push({
        OR: [{ createdAt: { lt: t } }, { createdAt: t, id: { lt: id } }],
      });
    }
    const rows = await this.prisma.auditLog.findMany({
      where: { AND: where },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
    });
    const actorIds = [
      ...new Set(rows.flatMap((r) => (r.actorId ? [r.actorId] : []))),
    ];
    const actors = new Map(
      (
        await this.prisma.user.findMany({
          where: { id: { in: actorIds } },
          select: { id: true, name: true, email: true },
        })
      ).map((u) => [u.id, u]),
    );
    return toPage(
      rows,
      query.limit,
      (r): AdminAuditEntry => ({
        id: r.id,
        at: r.createdAt.toISOString(),
        actorType: r.actorType,
        actorId: r.actorId,
        actor: (r.actorId && actors.get(r.actorId)) || null,
        action: r.action,
        targetType: r.targetType,
        targetId: r.targetId,
        meta: r.meta,
        ip: r.ip,
      }),
      (r) => [r.createdAt.toISOString(), r.id],
    );
  }
}
