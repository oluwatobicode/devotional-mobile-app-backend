import { applyTestEnv, resolveTestEnv } from './test-env';

// Runs in every e2e test file before any app module loads (Jest setupFiles),
// so src/config/env.validation.ts only ever sees the test database and Redis.
applyTestEnv(resolveTestEnv());
