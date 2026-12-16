import type { Request } from 'express';

// Every staff panel route lives under this path (after the `/v1` prefix).
export const ADMIN_PATH_PREFIX = '/v1/admin';

const ADMIN_ROUTE = /^\/v1\/admin(\/|$)/;

// admin route by matched route path, not raw url, so staff access is default-deny
export function isAdminRoute(req: Request): boolean {
  const route = (req as { route?: { path?: unknown } }).route;
  const path =
    typeof route?.path === 'string' ? route.path : req.path.toLowerCase();
  return ADMIN_ROUTE.test(path);
}
