// "now" for staff sign-in, a provider so tests can pin it
export const ADMIN_CLOCK = Symbol('ADMIN_CLOCK');
export type AdminClock = () => Date;
export const systemAdminClock: AdminClock = () => new Date();
