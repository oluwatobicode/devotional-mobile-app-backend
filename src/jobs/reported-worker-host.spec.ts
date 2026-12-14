import { Logger } from '@nestjs/common';
import * as Sentry from '@sentry/nestjs';
import type { Job } from 'bullmq';
import { ReportedWorkerHost } from './reported-worker-host';

jest.mock('@sentry/nestjs', () => ({ captureException: jest.fn() }));

// The metadata key @nestjs/bullmq's explorer reads to wire worker events.
const ON_WORKER_EVENT = 'bullmq:worker_events_metadata';

class TestProcessor extends ReportedWorkerHost {
  process(): Promise<void> {
    return Promise.resolve();
  }
}

describe('ReportedWorkerHost', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    (Sentry.captureException as jest.Mock).mockClear();
  });
  afterEach(() => jest.restoreAllMocks());

  it('listens to the worker’s failed event (inherited by processors)', () => {
    // @nestjs/bullmq reads the metadata from instance[method], which walks
    // up to the base class's method.
    const handler: unknown = Reflect.get(new TestProcessor(), 'onFailed');
    expect(Reflect.getMetadata(ON_WORKER_EVENT, handler as object)).toEqual({
      eventName: 'failed',
    });
  });

  it('reports a failed job to Sentry with name and id tags, never its data', () => {
    const error = new Error('YouTube failed');
    const job = {
      name: 'weekly',
      id: '42',
      queueName: 'sermon-sync',
      attemptsMade: 2,
      data: { secret: 'private prayer text' },
    } as unknown as Job;

    new TestProcessor().onFailed(job, error);

    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    const [reported, context] = (Sentry.captureException as jest.Mock).mock
      .calls[0] as [Error, Record<string, unknown>];
    expect(reported).toBe(error);
    expect(context).toEqual({
      tags: {
        queue: 'sermon-sync',
        'job.name': 'weekly',
        'job.id': '42',
        'job.attempt': '2',
      },
    });
    expect(JSON.stringify(context)).not.toContain('private prayer text');
  });

  it('still reports when BullMQ passes no job', () => {
    new TestProcessor().onFailed(undefined, new Error('stalled'));
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      tags: expect.objectContaining({ 'job.name': 'unknown' }) as unknown,
    });
  });
});
