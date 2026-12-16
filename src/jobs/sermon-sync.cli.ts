import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { Logger } from 'nestjs-pino';
import { loggerConfig } from '../config/logger.config';
import { SermonSyncModule } from '../modules/sermons/sermon-sync.module';
import { SermonSyncService } from '../modules/sermons/sermon-sync.service';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';

// npm run sermons:sync: run once and exit
@Module({
  imports: [
    LoggerModule.forRoot(loggerConfig),
    PrismaModule,
    RedisModule,
    SermonSyncModule,
  ],
})
class SermonSyncCliModule {}

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(SermonSyncCliModule, {
    bufferLogs: true,
  });
  const logger = app.get(Logger);
  app.useLogger(logger);

  let exitCode = 0;
  try {
    const result = await app.get(SermonSyncService).run();
    logger.log(`Sermon sync result: ${JSON.stringify(result)}`);
  } catch {
    // The service already logged the (key-free) error and recorded the run.
    exitCode = 1;
  } finally {
    await app.close();
  }
  process.exit(exitCode);
}

void main();
