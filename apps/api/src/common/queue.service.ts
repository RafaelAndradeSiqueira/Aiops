import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { redisConnectionOptions } from '@aiops/config';
import { QUEUES, type QueueName } from '@aiops/shared-types';
import { type JobsOptions, Queue } from 'bullmq';
import { env } from './config.js';

@Injectable()
export class QueueService implements OnModuleDestroy {
  private readonly queues = new Map<string, Queue>();

  private queue(name: QueueName) {
    let queue = this.queues.get(name);

    if (!queue) {
      queue = new Queue(name, { connection: redisConnectionOptions(env.REDIS_URL) });
      this.queues.set(name, queue);
    }

    return queue;
  }

  add(queue: QueueName, name: string, data: Record<string, unknown>, jobId: string, jobOptions: JobsOptions = {}) {
    return this.queue(queue).add(name, data, {
      jobId,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: 500,
      removeOnFail: 1000,
      ...jobOptions,
    });
  }

  async ping(): Promise<boolean> {
    const counts = await Promise.race([
      this.queue(QUEUES.investigation).getJobCounts('waiting'),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000)),
    ]);

    return typeof counts.waiting === 'number';
  }

  async onModuleDestroy() {
    await Promise.all([...this.queues.values()].map((queue) => queue.close()));
  }
}
