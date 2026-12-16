import { SetMetadata } from '@nestjs/common';

export const AUDIT_KEY = 'adminAudit';
export const AUDIT_VIEW_KEY = 'adminAuditView';
export const NO_AUDIT_KEY = 'adminNoAudit';

export interface AuditTargetOptions {
  /** What the route acts on: `user`, `circle`, `sermon`… */
  type: string;
  /** The route param holding its id. Default `id`. */
  idParam?: string;
}

export interface AuditMeta {
  action: string;
  target?: AuditTargetOptions;
}

/**
 * Names the AuditLog row AuditInterceptor writes for an admin write
 * (POST / PATCH / PUT / DELETE under `/v1/admin`). Every admin write is
 * audited with or without this; it only gives the row a readable action
 * (`circle.close`, `user.sign-out-all`) and a target. Without it the action
 * is `<METHOD> <route>` (e.g. `POST /circles/:id/close`) and the target id is
 * the `:id` param, if any.
 *
 *   @Audit('circle.close', { type: 'circle' })
 *   @Post('circles/:id/close') …
 */
export const Audit = (action: string, target?: AuditTargetOptions) =>
  SetMetadata(AUDIT_KEY, { action, target } satisfies AuditMeta);

/**
 * Audits a read: a GET that shows one person's details (docs/backend.md
 * section 19: "every view of a user's detail page"). Writes `<type>.view`
 * with the id from the route param. The row is written before the response
 * goes out; if it can't be written, the details aren't shown (500).
 *
 *   @AuditView('user')
 *   @Get('users/:id') …
 */
export const AuditView = (type: string, idParam = 'id') =>
  SetMetadata(AUDIT_VIEW_KEY, {
    action: `${type}.view`,
    target: { type, idParam },
  } satisfies AuditMeta);

/**
 * Skips AuditInterceptor on an admin write. Only for routes that write
 * their own, better row (sign-in, which has no staff member yet when it
 * starts) or that change nothing (a POST used as a search).
 */
export const NoAudit = () => SetMetadata(NO_AUDIT_KEY, true);
