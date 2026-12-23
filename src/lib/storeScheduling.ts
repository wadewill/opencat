/**
 * Shared, bounded metadata-request scheduler for the renderer.
 *
 * All listDatabases calls (startup cache warm, Refresh All, object explorer
 * refresh) share this queue, so clicking Refresh All with dozens of connected
 * profiles cannot fan out an unbounded burst of INFORMATION_SCHEMA queries.
 */
export const METADATA_CONCURRENCY = 2;

type Task<T> = {
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
};

const queue: Array<Task<unknown>> = [];
let active = 0;

export function scheduleMetadataRequest<T>(run: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    queue.push({ run, resolve, reject } as Task<unknown>);
    drainMetadataQueue();
  });
}

function drainMetadataQueue(): void {
  while (active < METADATA_CONCURRENCY && queue.length > 0) {
    const task = queue.shift();
    if (!task) break;
    active += 1;
    void Promise.resolve()
      .then(() => task.run())
      .then(task.resolve, task.reject)
      .finally(() => {
        active -= 1;
        drainMetadataQueue();
      });
  }
}

/** Test/diagnostic helper. */
export function getMetadataSchedulerStats(): { active: number; queued: number } {
  return { active, queued: queue.length };
}
