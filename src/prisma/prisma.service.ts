import {
  HttpStatus,
  Injectable,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { ERROR } from '../common/constants/messages.config';
import { AppException } from '../common/errors/app.exception';
import {
  databasePoolMax,
  env,
  type ProcessRole,
} from '../config/env.validation';
import { Prisma, PrismaClient } from '../generated/prisma/client';
import { userSyncLockKey } from './user-sync-lock';

// longest wait for another push of the same user before 503 SERVER_BUSY
export const SYNC_LOCK_WAIT_MS = 5_000;

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  // set to 'worker' by worker.ts before the app is created
  static role: ProcessRole = 'api';

  constructor() {
    super({
      adapter: new PrismaPg({
        connectionString: env.DATABASE_URL,
        max: databasePoolMax(env, PrismaService.role),
        connectionTimeoutMillis: env.DATABASE_CONNECT_TIMEOUT_MS,
      }),
      // errors name the call, never its arguments (emails, names) in logs or Sentry
      errorFormat: 'minimal',
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  // every write to synced rows must hold this lock so pull never skips a rev
  withUserSyncLock<T>(
    userId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { maxWait?: number; timeout?: number; lockWaitMs?: number },
  ): Promise<T> {
    const { lockWaitMs = SYNC_LOCK_WAIT_MS, ...txOptions } = options ?? {};
    return this.$transaction(async (tx) => {
      await lockUserForSync(tx, userId, lockWaitMs);
      return fn(tx);
    }, txOptions);
  }
}

// takes the user's sync lock, waiting at most `waitMs`; past it 503 SERVER_BUSY
export async function lockUserForSync(
  tx: Prisma.TransactionClient,
  userId: string,
  waitMs: number,
): Promise<void> {
  try {
    // lock_timeout is set in FROM, so before the lock in the select list
    await tx.$executeRaw`
      SELECT pg_advisory_xact_lock(hashtext(${userSyncLockKey(userId)}))
      FROM (SELECT set_config('lock_timeout', ${`${waitMs}ms`}, true) AS v) AS t
      WHERE t.v IS NOT NULL`;
  } catch (err) {
    if (isLockTimeout(err)) {
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ERROR.SERVER_BUSY,
        `Sync lock of user ${userId} not free after ${waitMs} ms`,
      );
    }
    throw err;
  }
  await tx.$executeRawUnsafe('SET LOCAL lock_timeout TO DEFAULT');
}

// Postgres 55P03 lock_not_available ("canceling statement due to lock timeout")
export function isLockTimeout(err: unknown): boolean {
  const text = errorText(err);
  return /55P03|lock timeout/i.test(text);
}

function errorText(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const meta = (err as { meta?: unknown }).meta;
  return `${err.message} ${meta ? JSON.stringify(meta) : ''}`;
}
