import { applyTestEnv, resolveTestEnv } from './test-env';

// Runs before any app module loads, so env validation sees only test DB/Redis
applyTestEnv(resolveTestEnv());
