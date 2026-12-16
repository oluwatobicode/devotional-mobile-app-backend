import { SetMetadata } from '@nestjs/common';

export const AUDIT_KEY = 'adminAudit';
export const AUDIT_VIEW_KEY = 'adminAuditView';
export const NO_AUDIT_KEY = 'adminNoAudit';

export interface AuditTargetOptions {
  // What the route acts on: `user`, `circle`, `sermon`…
  type: string;
  // The route param holding its id. Default `id`.
  idParam?: string;
}

export interface AuditMeta {
  action: string;
  target?: AuditTargetOptions;
}

// readable action and target for an admin write's audit row
export const Audit = (action: string, target?: AuditTargetOptions) =>
  SetMetadata(AUDIT_KEY, { action, target } satisfies AuditMeta);

// audit a detail view; no row written → no details (500)
export const AuditView = (type: string, idParam = 'id') =>
  SetMetadata(AUDIT_VIEW_KEY, {
    action: `${type}.view`,
    target: { type, idParam },
  } satisfies AuditMeta);

// skip the audit interceptor (route writes its own row or changes nothing)
export const NoAudit = () => SetMetadata(NO_AUDIT_KEY, true);
