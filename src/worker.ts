import './instrument';

import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { env } from './config/env.validation';
import { PrismaService } from './prisma/prisma.service';
import { WorkerModule } from './worker.module';

async function bootstrap(): Promise<void> {
  // the worker's own (smaller) database pool
  PrismaService.role = 'worker';
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  // Lets BullMQ finish the current job and close cleanly on deploys (SIGTERM).
  app.enableShutdownHooks();
  app.get(Logger).log(`Worker started (NODE_ENV=${env.NODE_ENV})`);
}

void bootstrap();
