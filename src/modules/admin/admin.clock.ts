/**
 * "Now" for staff sign-in: TOTP steps, token expiry and the 12-hour session
 * end. A provider so tests can pin it; everywhere else the real clock.
 */
export const ADMIN_CLOCK = Symbol('ADMIN_CLOCK');
export type AdminClock = () => Date;
export const systemAdminClock: AdminClock = () => new Date();
