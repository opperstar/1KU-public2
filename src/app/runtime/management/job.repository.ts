import type { Type } from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import { JOB_CONFIG, type JobConfig, type JobItem } from './decorators';
import { LoggingRepository } from './logging.repository';
import { getMethodNames } from './methods';

/** Immich handler discovery/validation. Execution transport remains the original 1KU Owner. */
export class JobRepository {
  private readonly handlers = new Map<
    string,
    { queue: string; label: string; run(data: unknown): unknown }
  >();
  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly logger: LoggingRepository,
  ) {
    logger.setContext(JobRepository.name);
  }
  setup(services: readonly Type<unknown>[], names: readonly string[]): void {
    const reflector = this.moduleRef.get(Reflector, { strict: false });
    for (const Service of services) {
      const instance = this.moduleRef.get<Record<string, unknown>>(Service);
      for (const methodName of getMethodNames(instance)) {
        const method = instance[methodName];
        if (typeof method !== 'function') continue;
        const config = reflector.get<JobConfig>(JOB_CONFIG, method);
        if (!config) continue;
        const label = `${Service.name}.${methodName}`;
        // 1KU's explicit catalogue replaces Immich's closed JobName enum.
        if (!names.includes(config.name)) throw new Error(`Undeclared job handler: ${config.name}`);
        if (this.handlers.has(config.name))
          throw new Error(`Duplicate job handler: ${config.name} (${label})`);
        this.handlers.set(config.name, {
          queue: config.queue,
          label,
          run: (data) => method.call(instance, data),
        });
        this.logger.verbose(`Added job handler: ${config.name} => ${label}`);
      }
    }
    for (const name of names)
      if (!this.handlers.has(name)) throw new Error(`Missing job handler: ${name}`);
  }
  getQueueName(name: string): string {
    const item = this.handlers.get(name);
    if (!item) throw new Error(`Unknown job: ${name}`);
    return item.queue;
  }
  async run(job: JobItem): Promise<unknown> {
    const item = this.handlers.get(job.name);
    if (!item) throw new Error(`Unknown job: ${job.name}`);
    return item.run(job.data);
  }
}
