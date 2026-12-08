import type { Type } from '@nestjs/common';
import { OnEvent } from './decorators';
import { JobRepository } from './job.repository';

/** Immich bootstrap registration, without a second queue or execution worker. */
export class QueueService {
  private services: readonly Type<unknown>[] = [];
  constructor(
    private readonly jobs: JobRepository,
    private readonly names: readonly string[],
  ) {}
  setServices(services: readonly Type<unknown>[]): void {
    this.services = services;
  }
  onBootstrap(): void {
    this.jobs.setup(this.services, this.names);
  }
}
OnEvent({ name: 'AppBootstrap', priority: -190 })(
  QueueService.prototype,
  'onBootstrap',
  Object.getOwnPropertyDescriptor(QueueService.prototype, 'onBootstrap')!,
);
