import type { Request } from 'express';

/** Every staff panel route lives under this path (after the `/v1` prefix). */
export const ADMIN_PATH_PREFIX = '/v1/admin';

const ADMIN_ROUTE = /^\/v1\/admin(\/|$)/;

/**
 * Whether the request matched a staff panel route (`/v1/admin/*`).
 *
 * Decided by the path of the route Express matched (`req.route.path`, e.g.
 * `/v1/admin/users/:id`), not by the URL as sent, so case (`/v1/ADMIN/me`),
 * doubled slashes or encoding can't make an admin route look like an app
 * route. This is what makes staff access default-deny: any controller mounted
 * under `admin/` is guarded by AdminGuard, whatever decorators it has.
 */
export function isAdminRoute(req: Request): boolean {
  const route = (req as { route?: { path?: unknown } }).route;
  const path =
    typeof route?.path === 'string' ? route.path : req.path.toLowerCase();
  return ADMIN_ROUTE.test(path);
}
