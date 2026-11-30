import { createLogger } from '../lib/logger.ts';
import { runJob } from '../pipeline/orchestrator.ts';

const log = createLogger('queue');

type Task = { id: string; run: () => Promise<void> };

const pending: Task[] = [];
let running = 0;

/** Simple concurrency-limited job queue. */
export class JobQueue {
  limit: number;

  constructor(concurrency: number) {
    this.limit = Math.max(1, concurrency);
  }

  setConcurrency(n: number): void {
    this.limit = Math.max(1, n);
    this.pump();
  }

  enqueue(id: string, run: () => Promise<void>): void {
    pending.push({ id, run });
    this.pump();
  }

  get stats(): { pending: number; running: number; limit: number } {
    return { pending: pending.length, running, limit: this.limit };
  }

  private pump(): void {
    while (running < this.limit && pending.length) {
      const task = pending.shift()!;
      running++;
      void task
        .run()
        .catch((err) => log.error(`task ${task.id} failed: ${(err as Error).message}`))
        .finally(() => {
          running--;
          this.pump();
        });
    }
  }
}

export const queue = new JobQueue(Number(process.env.CLIPFORGE_CONCURRENCY ?? 2));

export function scheduleJob(jobId: string): void {
  queue.enqueue(jobId, () => runJob(jobId));
}
