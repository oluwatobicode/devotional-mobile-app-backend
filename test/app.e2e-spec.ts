import { Controller, Get, INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { Public } from '../src/common/decorators/public.decorator';

/** Routes that only exist in this test, to check the error envelope. */
@Controller('test-errors')
class ErrorsController {
  @Get('crash')
  @Public()
  crash(): never {
    throw new Error('database password is hunter2');
  }
}

describe('Foundation (e2e)', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
      controllers: [ErrorsController],
    }).compile();

    app = moduleFixture.createNestApplication<NestExpressApplication>();
    configureApp(app as NestExpressApplication);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /v1/health reports Postgres and Redis as ok, wrapped in { data }', () => {
    return request(app.getHttpServer())
      .get('/v1/health')
      .expect(200)
      .expect({ data: { status: 'ok', db: 'ok', redis: 'ok' } });
  });

  it('unknown routes return the error envelope', () => {
    return request(app.getHttpServer())
      .get('/v1/nope')
      .expect(404)
      .expect({
        error: { code: 'NOT_FOUND', message: 'We couldn’t find that.' },
      });
  });

  it('unexpected errors return a friendly 500 and never leak details', async () => {
    const res = await request(app.getHttpServer())
      .get('/v1/test-errors/crash')
      .expect(500);
    expect(res.body).toEqual({
      error: {
        code: 'INTERNAL',
        message: 'Something went wrong on our side. Please try again.',
      },
    });
    expect(JSON.stringify(res.body)).not.toContain('hunter2');
  });

  it('sets security headers and hides Express', async () => {
    const res = await request(app.getHttpServer()).get('/v1/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});
