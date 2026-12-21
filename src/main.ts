import './instrument';

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';
import { env, isLoopbackHost, listenHost } from './config/env.validation';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bufferLogs: true,
  });
  configureApp(app);
  const host = listenHost(env);
  await app.listen(env.PORT, host);
  const logger = new Logger('Bootstrap');
  logger.log(`API started (NODE_ENV=${env.NODE_ENV}) on ${host}:${env.PORT}`);
  // trust proxy 1 is only safe when nothing but the proxy can reach the port
  if (env.NODE_ENV === 'production' && !isLoopbackHost(host)) {
    logger.warn(
      `Listening on ${host}: firewall the port so only the reverse proxy reaches it`,
    );
  }
}

void bootstrap();
