import 'reflect-metadata';
import {
  Module,
  Inject,
  Scope,
  type DynamicModule,
  type OnModuleDestroy,
  type OnModuleInit,
  type Provider,
  type Type,
} from '@nestjs/common';
import { ModuleRef, NestFactory } from '@nestjs/core';
import { EventRepository } from './event.repository';
import { LoggingRepository } from './logging.repository';
import { JobRepository } from './job.repository';
import { JobService } from './job.service';
import { QueueService } from './queue.service';

export class BaseModule implements OnModuleInit, OnModuleDestroy {
  private shutdown: Promise<void> | undefined;
  constructor(
    private readonly events: EventRepository,
    private readonly services: readonly Type<unknown>[],
    logger: LoggingRepository,
    worker: string,
    private readonly queue: QueueService,
  ) {
    logger.setAppName(worker);
  }
  async onModuleInit(): Promise<void> {
    this.queue.setServices(this.services);
    this.events.setup(this.services);
    await this.events.emit('AppBootstrap');
  }
  onModuleDestroy(): Promise<void> {
    return (this.shutdown ??= this.events.emit('AppShutdown'));
  }
}

export interface ManagementModuleOptions {
  readonly worker: string;
  readonly services: readonly Type<unknown>[];
  readonly providers: readonly Provider[];
  readonly jobs: readonly string[];
  /** Re-await the original terminal resource promises that Nest may only log. */
  readonly shutdownWitnesses?: readonly (() => Promise<void>)[];
}

const SERVICES = Symbol('management:services');
const WORKER = Symbol('management:worker');

export class ManagementModule extends BaseModule {
  static register(options: ManagementModuleOptions): DynamicModule {
    return {
      module: ManagementModule,
      providers: [
        ...options.services,
        ...options.providers,
        { provide: SERVICES, useValue: [QueueService, ...options.services] },
        { provide: WORKER, useValue: options.worker },
        {
          provide: LoggingRepository,
          scope: Scope.TRANSIENT,
          useFactory: () => new LoggingRepository(options.worker),
        },
        {
          provide: JobRepository,
          inject: [ModuleRef, LoggingRepository],
          useFactory: (ref: ModuleRef, logger: LoggingRepository) => new JobRepository(ref, logger),
        },
        {
          provide: QueueService,
          inject: [JobRepository],
          useFactory: (jobs: JobRepository) => new QueueService(jobs, options.jobs),
        },
        {
          provide: JobService,
          inject: [JobRepository, EventRepository, LoggingRepository],
          useFactory: (jobs: JobRepository, events: EventRepository, logger: LoggingRepository) =>
            new JobService(jobs, events, logger),
        },
        {
          provide: EventRepository,
          inject: [ModuleRef],
          useFactory: (ref: ModuleRef) => new EventRepository(ref, options.worker),
        },
      ],
      exports: [EventRepository, LoggingRepository, JobService],
    };
  }
}
// Use the public decorator function: no global compiler/decorator configuration change.
Module({})(ManagementModule);
Inject(EventRepository)(ManagementModule, undefined, 0);
Inject(SERVICES)(ManagementModule, undefined, 1);
Inject(LoggingRepository)(ManagementModule, undefined, 2);
Inject(WORKER)(ManagementModule, undefined, 3);
Inject(QueueService)(ManagementModule, undefined, 4);

/** Standalone adaptation of Immich's worker entry for Host and Workspace lifecycle scopes. */
export async function createManagementApplication(options: ManagementModuleOptions) {
  const app = await NestFactory.createApplicationContext(ManagementModule.register(options), {
    bufferLogs: true,
    abortOnError: false,
  });
  const logger = await app.resolve(LoggingRepository);
  logger.setContext('Bootstrap');
  app.useLogger(logger);
  const lifecycle = app.get(ManagementModule);
  const close = app.close.bind(app);
  let closing: Promise<void> | undefined;
  app.close = () =>
    (closing ??= (async () => {
      const results = await Promise.allSettled([close()]);
      results.push(
        ...(await Promise.allSettled([
          lifecycle.onModuleDestroy(),
          ...(options.shutdownWitnesses ?? []).map((witness) => Promise.resolve().then(witness)),
        ])),
      );
      const failures = [
        ...new Set(
          results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
        ),
      ];
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, 'MANAGEMENT_SHUTDOWN_FAILED');
    })());
  return app;
}
