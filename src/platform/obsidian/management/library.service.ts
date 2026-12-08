import { OnEvent, OnJob } from '@/app/runtime/management/decorators';
import {
  createProductSourceIngestionRuntime,
  type ProductSourceIngestionRuntime,
  type ProductSourceIngestionRuntimeOptions,
} from '@/app/wiring/product-source-ingestion-runtime';
import { DatabaseService } from './database.service';
import type { ProjectFileService } from './project-file.service';
import type { WorkspaceTaskProgressAdmission } from '@/app/wiring/workspace-task-progress-runtime';

// Fixed Immich JobName.LibraryScanQueueAll / QueueName.Library; registry metadata, not a new queue.
export const LIBRARY_SCAN_JOB = 'LibraryScanQueueAll';
export type LibraryServiceOptions = Omit<
  ProductSourceIngestionRuntimeOptions,
  | 'libraryId'
  | 'portableStore'
  | 'c01BootstrapRequired'
  | 'database'
  | 'product'
  | 'disposalSignal'
  | 'observationInitiallyActive'
>;

/** Adapted from Immich 4aa31d LibraryService: exclusive ownership, conditional watching,
 * explicit scan job, and awaited shutdown. The existing Source runtime owns both discovery
 * and existing-file verification, C01, commits, watchers and accepted-work drain.
 * Host View admission replaces Immich's watch config; no cron, Redis or second watcher.
 */
export class LibraryService {
  private readonly stopping = new AbortController();
  readonly signal: AbortSignal;
  private opening: Promise<ProductSourceIngestionRuntime | null> | null = null;
  private runtime: ProductSourceIngestionRuntime | null = null;
  private closing: Promise<void> | null = null;

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly options: LibraryServiceOptions,
    signal: AbortSignal,
    private readonly files: ProjectFileService,
  ) {
    this.signal = AbortSignal.any([signal, this.stopping.signal]);
  }

  async onBootstrap(): Promise<void> {
    await this.getRuntime();
  }

  getRuntime(): Promise<ProductSourceIngestionRuntime | null> {
    this.signal.throwIfAborted();
    return (this.opening ??= this.create());
  }

  private async create(): Promise<ProductSourceIngestionRuntime | null> {
    try {
      const main = await this.databaseService.getReady();
      this.signal.throwIfAborted();
      if (!main) return null;
      this.runtime = await createProductSourceIngestionRuntime({
        ...this.options,
        libraryId: main.portable.libraryId,
        portableStore: main.portable,
        c01BootstrapRequired: main.c01BootstrapRequired,
        rebuiltMain: main.rebuiltMain,
        database: main.database,
        product: main.product,
        disposalSignal: this.signal,
        observationInitiallyActive: false,
      });
      this.signal.throwIfAborted();
      return this.runtime;
    } catch (cause) {
      try {
        await this.runtime?.dispose();
      } catch (cleanupCause) {
        throw new AggregateError([cause, cleanupCause], 'LIBRARY_BOOTSTRAP_EXIT_FAILED', {
          cause: cleanupCause,
        });
      }
      throw cause;
    }
  }

  async handleQueueScanAll(
    request?:
      | AbortSignal
      | { readonly signal: AbortSignal; readonly progress: WorkspaceTaskProgressAdmission },
  ): Promise<void> {
    const signal = request && ('progress' in request ? request.signal : request);
    const progress = request && 'progress' in request ? request.progress : undefined;
    const runtime = await this.getRuntime();
    if (!runtime || signal?.aborted) return;
    // C01 supplies the committed Source set before the original owner walks enabled sources.
    const finish = progress?.start('prepare');
    try {
      await runtime.reconcileTransport(signal);
      finish?.(signal?.aborted ? 'skipped' : 'done');
    } catch (cause) {
      finish?.(signal?.aborted ? 'skipped' : 'failed');
      throw cause;
    }
    if (signal?.aborted) return;
    void this.files.resumePendingFileWrites();
    const releaseScanFeed = progress?.holdFeed('scan');
    const finishScan = progress?.start('scan');
    try {
      await runtime.reconcileEnabledSources(signal, progress);
      finishScan?.(signal?.aborted ? 'skipped' : 'done');
    } catch (cause) {
      finishScan?.(signal?.aborted ? 'skipped' : 'failed');
      throw cause;
    } finally {
      releaseScanFeed?.();
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping.abort(new Error('LIBRARY_SERVICE_CLOSED'));
    return (this.closing = (async () => {
      await this.opening?.catch(() => undefined);
      await this.runtime?.dispose();
      this.runtime = null;
    })());
  }

  async onShutdown(): Promise<void> {
    await this.close();
  }
}

OnEvent({ name: 'AppBootstrap' })(
  LibraryService.prototype,
  'onBootstrap',
  Object.getOwnPropertyDescriptor(LibraryService.prototype, 'onBootstrap')!,
);
OnEvent({ name: 'AppShutdown' })(
  LibraryService.prototype,
  'onShutdown',
  Object.getOwnPropertyDescriptor(LibraryService.prototype, 'onShutdown')!,
);
OnJob({ name: LIBRARY_SCAN_JOB, queue: 'library' })(
  LibraryService.prototype,
  'handleQueueScanAll',
  Object.getOwnPropertyDescriptor(LibraryService.prototype, 'handleQueueScanAll')!,
);
