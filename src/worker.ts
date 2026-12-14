import './instrument';

import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { WorkerModule } from './worker.module';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(WorkerModule, {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  // Lets BullMQ finish the current job and close cleanly on deploys (SIGTERM).
  app.enableShutdownHooks();
  app.get(Logger).log('Worker started');
}

void bootstrap();
