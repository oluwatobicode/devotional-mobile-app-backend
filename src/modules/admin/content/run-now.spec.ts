import type { Queue } from 'bullmq';
import { queueRunNow } from './run-now';

function fakeQueue(existing?: { state: string }) {
  const removed: string[] = [];
  const added: { name: string; opts: Record<string, unknown> }[] = [];
  const queue = {
    getJob: jest.fn((id: string) =>
      Promise.resolve(
        existing
          ? {
              getState: () => Promise.resolve(existing.state),
              remove: () => {
                removed.push(id);
                return Promise.resolve();
              },
            }
          : undefined,
      ),
    ),
    add: jest.fn(
      (name: string, _data: unknown, opts: Record<string, unknown>) => {
        added.push({ name, opts });
        return Promise.resolve({});
      },
    ),
  };
  return { queue: queue as unknown as Queue, added, removed };
}

describe('queueRunNow', () => {
  it('adds a job under the fixed id, removed when done', async () => {
    const { queue, added } = fakeQueue();
    await expect(
      queueRunNow(queue, 'run-now', 'x-run-now', { attempts: 2 }),
    ).resolves.toEqual({ queued: true, jobId: 'x-run-now' });
    expect(added).toEqual([
      {
        name: 'run-now',
        opts: {
          attempts: 2,
          jobId: 'x-run-now',
          removeOnComplete: true,
          removeOnFail: true,
        },
      },
    ]);
  });

  it.each(['waiting', 'active', 'delayed', 'prioritized'])(
    'adds nothing while one is %s',
    async (state) => {
      const { queue, added } = fakeQueue({ state });
      await expect(queueRunNow(queue, 'run-now', 'x')).resolves.toEqual({
        queued: false,
        jobId: 'x',
      });
      expect(added).toEqual([]);
    },
  );

  it('clears a finished copy and queues again', async () => {
    const { queue, added, removed } = fakeQueue({ state: 'completed' });
    await expect(queueRunNow(queue, 'run-now', 'x')).resolves.toMatchObject({
      queued: true,
    });
    expect(removed).toEqual(['x']);
    expect(added).toHaveLength(1);
  });
});
