import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { concatMap, Observable } from 'rxjs';
import {
  ADMIN_PATH_PREFIX,
  isAdminRoute,
} from '../../../common/guards/admin-route';
import type { AppRequest } from '../../../common/types/request.types';
import {
  AUDIT_KEY,
  AUDIT_VIEW_KEY,
  NO_AUDIT_KEY,
  type AuditMeta,
} from './audit.decorators';
import { AuditService, bodyFieldNames, clientIp } from './audit.service';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// audit after each staff write/view; never values, private text or secrets
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  private readonly logger = new Logger(AuditInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const req = context.switchToHttp().getRequest<AppRequest>();
    if (!isAdminRoute(req)) return next.handle();

    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(NO_AUDIT_KEY, targets)) {
      return next.handle();
    }
    const view = this.reflector.getAllAndOverride<AuditMeta | undefined>(
      AUDIT_VIEW_KEY,
      targets,
    );
    const isWrite = WRITE_METHODS.has(req.method.toUpperCase());
    if (!isWrite && !view) return next.handle();

    const named = isWrite
      ? this.reflector.getAllAndOverride<AuditMeta | undefined>(
          AUDIT_KEY,
          targets,
        )
      : view;
    const res = context.switchToHttp().getResponse<Response>();

    return next.handle().pipe(
      concatMap(async (body: unknown) => {
        if (!req.staff || req.audit?.written) return body;
        try {
          await this.write(req, res, named);
        } catch (err) {
          if (!isWrite) throw err;
          this.logger.error(
            `Admin write not audited (${req.method} ${routePattern(req)}): ${
              err instanceof Error ? err.name : 'unknown error'
            }`,
          );
        }
        return body;
      }),
    );
  }

  private async write(
    req: AppRequest,
    res: Response,
    named: AuditMeta | undefined,
  ): Promise<void> {
    const route = routePattern(req);
    const idParam = named?.target?.idParam ?? 'id';
    const rawId = req.params?.[idParam];
    const targetId = typeof rawId === 'string' && rawId ? rawId : null;
    await this.audit.record({
      actorId: req.staff!.userId,
      action: named?.action ?? `${req.method.toUpperCase()} ${route}`,
      targetType: named?.target?.type ?? null,
      targetId,
      meta: {
        method: req.method.toUpperCase(),
        route,
        status: res.statusCode,
        fields: bodyFieldNames(req.body),
        role: req.staff!.role,
        ...req.audit?.summary,
      },
      ip: clientIp(req),
    });
  }
}

// The matched route without `/v1/admin`, e.g. `/users/:id`.
function routePattern(req: AppRequest): string {
  const route = (req as { route?: { path?: unknown } }).route;
  const path = typeof route?.path === 'string' ? route.path : req.path;
  return path.startsWith(ADMIN_PATH_PREFIX)
    ? path.slice(ADMIN_PATH_PREFIX.length) || '/'
    : path;
}
