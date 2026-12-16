import type { JobsOptions, Queue } from 'bullmq';
import type { QueuedJob } from '../../../types/admin-content.types';

const PENDING_STATES = new Set([
  'waiting',
  'waiting-children',
  'prioritized',
  'delayed',
  'active',
]);

// run-now under a fixed job id, so a double press queues once
export async function queueRunNow(
  queue: Queue,
  name: string,
  jobId: string,
  options: Omit<JobsOptions, 'jobId'> = {},
): Promise<QueuedJob> {
  const existing = await queue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (PENDING_STATES.has(state)) return { queued: false, jobId };
    // A finished copy kept by mistake would block the id: clear it.
    await existing.remove().catch(() => undefined);
  }
  await queue.add(
    name,
    { requestedAt: new Date().toISOString() },
    { ...options, jobId, removeOnComplete: true, removeOnFail: true },
  );
  return { queued: true, jobId };
}
