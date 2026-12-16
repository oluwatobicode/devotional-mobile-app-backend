import type { Request } from 'express';
import { isAdminRoute } from './admin-route';

const req = (routePath: string | undefined, path = '/x') =>
  ({
    route: routePath === undefined ? undefined : { path: routePath },
    path,
  }) as unknown as Request;

describe('isAdminRoute', () => {
  it('is decided by the matched route pattern', () => {
    expect(isAdminRoute(req('/v1/admin/me'))).toBe(true);
    expect(isAdminRoute(req('/v1/admin/users/:id'))).toBe(true);
    expect(isAdminRoute(req('/v1/admin'))).toBe(true);
    // The URL as sent doesn't matter once a route matched.
    expect(isAdminRoute(req('/v1/admin/me', '/v1/ADMIN//me'))).toBe(true);
    expect(isAdminRoute(req('/v1/me', '/v1/admin/me'))).toBe(false);
  });

  it('does not match look-alikes', () => {
    expect(isAdminRoute(req('/v1/administrators'))).toBe(false);
    expect(isAdminRoute(req('/v1/me/admin'))).toBe(false);
    expect(isAdminRoute(req('/admin/me'))).toBe(false);
  });

  it('falls back to the lower-cased path when no route matched', () => {
    expect(isAdminRoute(req(undefined, '/v1/ADMIN/me'))).toBe(true);
    expect(isAdminRoute(req(undefined, '/v1/sermons'))).toBe(false);
  });
});
