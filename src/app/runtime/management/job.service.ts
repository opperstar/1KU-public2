import type { ManagementEventMap, JobItem } from './decorators';
import { EventRepository } from './event.repository';
import { JobRepository } from './job.repository';
import { LoggingRepository } from './logging.repository';

/** Approved non-BullMQ adaptation: notifications cannot replace the original task result/error. */
export class JobService {
  constructor(
    private readonly jobs: JobRepository,
    private readonly events: EventRepository,
    private readonly logger: LoggingRepository,
  ) {
    logger.setContext(JobService.name);
  }
  private async publish<T extends 'JobStart' | 'JobSuccess' | 'JobError' | 'JobComplete'>(
    name: T,
    ...args: ManagementEventMap[T]
  ): Promise<void> {
    try {
      await this.events.emit(name, ...args);
    } catch (cause) {
      this.logger.error(`Task notification failed: ${name}`, cause);
    }
  }
  async run(job: JobItem): Promise<unknown> {
    const queue = this.jobs.getQueueName(job.name);
    await this.publish('JobStart', queue, job);
    try {
      const response = await this.jobs.run(job);
      await this.publish('JobSuccess', { job, response });
      return response;
    } catch (error) {
      await this.publish('JobError', { job, error });
      throw error;
    } finally {
      await this.publish('JobComplete', queue, job);
    }
  }
}
