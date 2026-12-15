import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { env } from '../config/env.validation';
import { Prisma, PrismaClient } from '../generated/prisma/client';
import { userSyncLockKey } from './user-sync-lock';

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    super({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /**
   * Runs `fn` in a transaction that holds this user's sync lock.
   *
   * Every write to a user's synced rows (sync push, a finished prayer session
   * creating a DayTrack, gap covers, inbox items, jobs) must go through here.
   * The lock makes one user's `rev` numbers commit in order, so
   * GET /sync/pull?since=<rev> never skips a row. See docs/backend.md section 3.
   *
   * `options` are Prisma's transaction options; long writers (a sync push of
   * 500 changes) raise `timeout`, which also covers waiting for the lock.
   */
  withUserSyncLock<T>(
    userId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<T> {
    return this.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${userSyncLockKey(userId)}))`;
      return fn(tx);
    }, options);
  }
}
