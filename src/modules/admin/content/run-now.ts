import type { JobsOptions, Queue } from 'bullmq';
import type { QueuedJob } from '../../../types/admin-content.types';

const PENDING_STATES = new Set([
  'waiting',
  'waiting-children',
  'prioritized',
  'delayed',
  'active',
]);

/**
 * Adds a staff "run now" job under a fixed id, so pressing the button twice queues one run: while
 * one is waiting or running, nothing new is added (`queued: false`). Finished jobs are removed
 * (`removeOnComplete` / `removeOnFail`), so the next press queues again. Two presses at the same
 * instant still add one job (BullMQ ignores a second add with the same id).
 */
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
