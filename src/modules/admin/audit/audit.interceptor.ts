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

/**
 * Global interceptor: after every successful staff write under `/v1/admin`
 * (POST / PUT / PATCH / DELETE), and every GET marked `@AuditView(…)`,
 * writes an AuditLog row: the staff member, the action (`@Audit(…)` or
 * `<METHOD> <route>`), the target type and id, a safe summary (the method,
 * the route pattern, the status, the body's field *names* and whatever the
 * handler added with `AuditService.summarize`; never values, private text or
 * secrets), the IP and the time.
 *
 * Why after the handler and not in its transaction: an interceptor can't
 * join a transaction the handler opens. Handlers that change the database in
 * a transaction call `AuditService.recordForRequest(req, …, tx)` themselves
 * so both commit together, and this interceptor then skips the request.
 * When it does write: a view whose row can't be written fails (500), so
 * nobody sees details without a trace; a write that already committed is
 * returned anyway, and the missing row is logged as an error.
 *
 * Failed requests (4xx, 5xx) write nothing: nothing changed and nothing was shown.
 * Public routes (sign-in) have no staff member yet and write their own rows.
 */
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

/** The matched route without `/v1/admin`, e.g. `/users/:id`. */
function routePattern(req: AppRequest): string {
  const route = (req as { route?: { path?: unknown } }).route;
  const path = typeof route?.path === 'string' ? route.path : req.path;
  return path.startsWith(ADMIN_PATH_PREFIX)
    ? path.slice(ADMIN_PATH_PREFIX.length) || '/'
    : path;
}
