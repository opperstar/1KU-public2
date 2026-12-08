import type { Type } from '@nestjs/common';
import { ModuleRef, Reflector } from '@nestjs/core';
import {
  EVENT_CONFIG,
  type EventConfig,
  type ManagementEvent,
  type ManagementEventMap,
} from './decorators';
import { getMethodNames } from './methods';
import * as diagnostics from '@/core/diagnostics/runtime-diagnostics';
import type { JobItem } from './decorators';

type Handler = {
  readonly server: boolean;
  readonly priority: number;
  readonly invoke: (...args: readonly unknown[]) => unknown;
};

/** Port of Immich 4aa31d EventRepository: discover, filter, stable order, await. */
export class EventRepository {
  private diagnosticJobs?: WeakMap<
    JobItem,
    { token: diagnostics.DiagnosticToken; failed: boolean }[]
  >;
  private readonly handlers = new Map<ManagementEvent, Handler[]>();

  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly worker: string,
  ) {}

  setup(services: readonly Type<unknown>[]): void {
    if (!this.worker) throw new Error('Unable to determine worker type');
    const reflector = this.moduleRef.get(Reflector, { strict: false });
    const items: { name: ManagementEvent; handler: Handler }[] = [];
    for (const Service of services) {
      const instance = this.moduleRef.get<Record<string, unknown>>(Service);
      for (const property of getMethodNames(instance)) {
        const method = instance[property];
        if (typeof method !== 'function') continue;
        const config = reflector.get<EventConfig>(EVENT_CONFIG, method);
        if (!config || (config.workers && !config.workers.includes(this.worker))) continue;
        items.push({
          name: config.name,
          handler: {
            priority: config.priority || 0,
            server: config.server ?? false,
            invoke: (...args) => method.apply(instance, args),
          },
        });
      }
    }
    // ES2022 stable sort is equivalent to Immich orderBy for this single numeric key.
    items.sort((left, right) => left.handler.priority - right.handler.priority);
    for (const { name, handler } of items) {
      const registered = this.handlers.get(name) ?? [];
      registered.push(handler);
      this.handlers.set(name, registered);
    }
  }

  emit<T extends ManagementEvent>(name: T, ...args: ManagementEventMap[T]): Promise<void> {
    return this.onEvent({ name, args, server: false });
  }

  async onEvent<T extends ManagementEvent>(event: {
    readonly name: T;
    readonly args: ManagementEventMap[T];
    readonly server: boolean;
  }): Promise<void> {
    const shutdown =
      event.name === 'AppShutdown'
        ? diagnostics.diagnosticBegin(
            'nest.lifecycle',
            'shutdown',
            'src/app/runtime/management/event.repository.ts',
            true,
          )
        : undefined;
    if (diagnostics.diagnosticEnabled() && event.name.startsWith('Job')) {
      const job = (
        event.name === 'JobStart' || event.name === 'JobComplete'
          ? event.args[1]
          : (event.args[0] as { job?: JobItem })?.job
      ) as JobItem | undefined;
      if (job) {
        if (event.name === 'JobStart') {
          const token = diagnostics.diagnosticBegin(
            'nest.job',
            job.name,
            'src/app/runtime/management/job.service.ts',
          );
          if (token) {
            this.diagnosticJobs ??= new WeakMap();
            const active = (this.diagnosticJobs.get(job) ?? []).filter(
              (item) => item.token.runId === token.runId,
            );
            if (active.length) diagnostics.diagnosticCount(token, 'ambiguousConcurrentJobIdentity');
            active.push({ token, failed: false });
            this.diagnosticJobs.set(job, active);
          }
        } else {
          const active = this.diagnosticJobs?.get(job);
          const operation = active?.at(-1);
          if (operation) {
            if (event.name === 'JobError') operation.failed = true;
            if (event.name === 'JobComplete') {
              diagnostics.diagnosticEnd(operation.token, operation.failed ? 'failure' : 'complete');
              active!.pop();
              if (!active!.length) this.diagnosticJobs?.delete(job);
            }
          }
        }
      }
    }
    const failures: unknown[] = [];
    for (const handler of this.handlers.get(event.name) ?? []) {
      if (!handler.server && event.server) continue;
      try {
        await handler.invoke(...event.args);
      } catch (cause) {
        // A plugin cannot rely on Immich's process exit to release later resources.
        if (event.name !== 'AppShutdown') throw cause;
        failures.push(cause);
      }
    }
    diagnostics.diagnosticEnd(shutdown, failures.length ? 'failure' : 'complete');
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'MANAGEMENT_SHUTDOWN_FAILED');
  }
}
