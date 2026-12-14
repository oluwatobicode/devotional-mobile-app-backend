import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'isPublic';

/**
 * Marks a route as reachable without signing in. SessionGuard (global)
 * requires a valid access token and a live session on every other route.
 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
