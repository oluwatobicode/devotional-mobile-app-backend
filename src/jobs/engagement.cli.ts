import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { Logger } from 'nestjs-pino';
import { loggerConfig } from '../config/logger.config';
import { EngagementModule } from '../modules/engagement/engagement.module';
import { EngagementService } from '../modules/engagement/engagement.service';
import { PrismaModule } from '../prisma/prisma.module';

/**
 * `npm run engagement:run`: recomputes `UserEngagement` for every user once, in this process,
 * and exits (0 on success, 1 on failure). Same work as the daily `engagement` job; safe to run
 * at any time. Logs counts only.
 */
@Module({
  imports: [LoggerModule.forRoot(loggerConfig), PrismaModule, EngagementModule],
})
class EngagementCliModule {}

async function main(): Promise<void> {
  const app = await NestFactory.createApplicationContext(EngagementCliModule, {
    bufferLogs: true,
  });
  const logger = app.get(Logger);
  app.useLogger(logger);

  let exitCode = 0;
  try {
    const result = await app.get(EngagementService).run();
    logger.log(`Engagement result: ${JSON.stringify(result)}`);
  } catch (err) {
    logger.error(`Engagement run failed: ${(err as Error).message}`);
    exitCode = 1;
  } finally {
    await app.close();
  }
  process.exit(exitCode);
}

void main();
