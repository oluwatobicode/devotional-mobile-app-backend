import * as Sentry from '@sentry/nestjs';
import { env, isProduction } from './config/env.validation';

// Prisma and driver error types whose text can quote query arguments
const REDACTED_TYPES = /^(?:PrismaClient\w*Error|DriverAdapterError)$/;

// drops the message of Prisma errors captured anywhere (API, worker, jobs)
export function redactPrismaEvent<E extends Sentry.ErrorEvent>(event: E): E {
  for (const value of event.exception?.values ?? []) {
    if (value.type && REDACTED_TYPES.test(value.type)) {
      value.value = '(message redacted)';
    }
  }
  return event;
}

Sentry.init({
  dsn: env.SENTRY_DSN,
  enabled: Boolean(env.SENTRY_DSN),
  environment: env.NODE_ENV,
  tracesSampleRate: isProduction ? 0.1 : 1.0,
  beforeSend: (event) => redactPrismaEvent(event),
  dataCollection: {
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false,
    graphQL: { document: false, variables: false },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
  },
});
