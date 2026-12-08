import type { App } from 'obsidian';
import { join } from 'node:path';
import { parseItemId } from '@/core/items/item-id';
import type { ItemId } from '@/core/items/item-id';
import type { SourceId } from '@/core/knowledge/product-model';
import type {
  KnowledgeLibraryCoverSource,
  KnowledgeLibraryMediaFact,
} from '@/core/knowledge/query-contract';
import { parseRelativeLocatorKey } from '@/core/sources/relative-locator-key';
import { OnEvent, OnJob } from '@/app/runtime/management/decorators';
import { LoggingRepository } from '@/app/runtime/management/logging.repository';
import { JobService } from '@/app/runtime/management/job.service';
import { JobStatus } from '@/app/runtime/management/enum';
import type { IEntityJob } from '@/app/runtime/management/types';
import { MEDIA_COVER_WORK_LIMIT } from '@/data/knowledge/media-cover-derivation-contract';
import type {
  MediaCoverOutcome,
  MediaCoverRecipes,
  MediaCoverInput,
  WaveformCacheVersion,
} from '@/data/knowledge/media-cover-derivation-contract';
import type { ImagePreviewSession } from '@/sources/media';
import {
  CARD_POSTER_RECIPE_VERSION,
  VIDEO_POSTER_RECIPE_VERSION,
  WAVEFORM_RECIPE_VERSION,
  maintainCardPosterCache,
  retireWaveformCacheVersion,
} from '@/sources/media';
import {
  libraryCoverCacheRoot,
  qualifyLibraryMediaFile,
  resolveLibraryMediaPath,
} from '../library-cover';
import { loadMediaPreviewSession } from '../workspace-code';
import { DatabaseService, type LibraryMain } from './database.service';
import { LibraryService } from './library.service';
import type {
  MediaCoverProductionContinuation,
  ProductSourceIngestionRuntime,
} from '@/app/wiring/product-source-ingestion-runtime';

export const MEDIA_GENERATE_JOB = 'AssetGenerateThumbnails';
export const MEDIA_SCAN_JOB = 'AssetGenerateThumbnailsQueueAll';
export const MEDIA_CACHE_MAINTENANCE_JOB = 'MediaCacheMaintenance';
const recipes: MediaCoverRecipes = {
  IMAGE: CARD_POSTER_RECIPE_VERSION,
  VIDEO: VIDEO_POSTER_RECIPE_VERSION,
  AUDIO: WAVEFORM_RECIPE_VERSION,
};

/** Adapted from Immich 4aa31d MediaService.handleGenerateThumbnails: admitted item ->
 * media-kind dispatch -> existing derivation -> file/result publication.
 * D03 owns shared concurrency/cache/decode; Source owns the complete accepted production callback.
 * Audio uses that same pipeline as an approved 1KU capability, with no global Source-busy gate.
 */
export class MediaService {
  private readonly stopping = new AbortController();
  private readonly signal: AbortSignal;
  private preview: Promise<ImagePreviewSession> | null = null;
  private closing: Promise<void> | null = null;
  private readonly pendingGeneration = new Map<string, Promise<unknown>>();

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly libraryService: LibraryService,
    private readonly app: App,
    private readonly document: Document,
    private readonly logger: LoggingRepository,
    private readonly jobs: JobService,
    private readonly previewOwner?: () => Promise<ImagePreviewSession>,
  ) {
    this.signal = AbortSignal.any([libraryService.signal, this.stopping.signal]);
    logger.setContext(MediaService.name);
  }

  private async runCoverProduction<T>(
    unavailable: T,
    preserveCancellation: boolean,
    consume: (
      main: LibraryMain,
      runtime: ProductSourceIngestionRuntime,
      continuation: MediaCoverProductionContinuation,
      signal: AbortSignal,
    ) => Promise<T>,
  ): Promise<T | JobStatus.Skipped> {
    let signal = this.signal;
    try {
      signal.throwIfAborted();
      const main = await this.databaseService.getReady();
      signal.throwIfAborted();
      const runtime = await this.libraryService.getRuntime();
      if (!main || !runtime) return unavailable;
      let result = unavailable;
      await runtime.runMediaCoverProduction(async (continuation) => {
        signal = AbortSignal.any([this.signal, continuation.signal]);
        signal.throwIfAborted();
        result = await consume(main, runtime, continuation, signal);
      });
      return result;
    } catch (cause) {
      if (preserveCancellation || !signal.aborted || cause !== signal.reason) throw cause;
      return JobStatus.Skipped;
    }
  }

  async handleGenerateThumbnails({
    id,
    force = false,
    expectedToken,
  }: IEntityJob & { expectedToken?: string }): Promise<JobStatus> {
    const itemId = parseItemId(id);
    return this.runCoverProduction<JobStatus>(
      JobStatus.Failed,
      force,
      async (main, runtime, continuation, signal) => {
        const input = await this.readInput(main, itemId);
        signal.throwIfAborted();
        if (!input) return JobStatus.Failed;
        if (expectedToken !== undefined && input.expectedToken !== expectedToken)
          return JobStatus.Skipped;
        if (input.current && input.record?.status !== 'READY' && !force)
          return input.record?.status === 'FAILED' ? JobStatus.Failed : JobStatus.Skipped;
        const write = async (outcome: MediaCoverOutcome | null) => {
          const result = await continuation.commit({
            libraryId: main.portable.libraryId,
            entries: [
              {
                itemId,
                expectedToken: input.expectedToken,
                recipeVersion: input.recipeVersion,
                outcome,
                ...(outcome === null ? { expectedRecordToken: input.recordToken } : {}),
              },
            ],
          });
          if (result.retiredWaveforms?.length)
            await this.retireWaveformVersions(result.retiredWaveforms);
          return result;
        };
        try {
          const item = input.witness.item;
          const file = await this.qualifyInput(input, runtime, signal);
          if (!file) {
            await write({ status: 'FAILED', reason: 'source-unavailable' });
            return JobStatus.Failed;
          }
          const preview = await this.getPreviewSession();
          signal.throwIfAborted();
          const common = {
            sourcePath: file.path,
            size: file.size,
            mtimeMs: file.mtimeMs,
            signal,
            ...(force || (!input.current && input.recordToken !== null)
              ? {
                  refresh: {
                    version: input.expectedToken,
                    isCurrent: async () =>
                      (await this.readInput(main, itemId))?.expectedToken === input.expectedToken,
                  },
                }
              : {}),
          };
          const cacheRoot =
            item.mediaKind === 'AUDIO'
              ? join(main.paths.cacheRoot, 'media', 'audio')
              : libraryCoverCacheRoot(main.paths.cacheRoot, main.canonicalMainPath);
          const cover = {
            ...common,
            cacheRoot,
            purpose: 'card-cover' as const,
            ...(item.mediaKind === 'VIDEO'
              ? { assetKind: item.mediaKind, ...(input.codec ? { videoCodec: input.codec } : {}) }
              : {}),
            mountTarget: this.document.body,
          };
          const cached = () =>
            item.mediaKind === 'AUDIO'
              ? preview.readAudioWaveform({ ...common, cacheRoot })
              : preview.coverPreview(cover, 'read');
          if (input.current) {
            const result = force ? null : await cached();
            if (result?.status === 'ready') return JobStatus.Skipped;
            if (!(await write(null)).committedItemIds.includes(itemId)) return JobStatus.Skipped;
          }
          await preview.waitForCapacity(signal);
          signal.throwIfAborted();
          const result =
            item.mediaKind === 'AUDIO'
              ? await preview.ensureAudioWaveform({
                  ...common,
                  cacheRoot,
                  ...(input.durationSeconds ? { durationSeconds: input.durationSeconds } : {}),
                })
              : await preview.coverPreview(cover);
          signal.throwIfAborted();
          if (result.status === 'stale') {
            if ((await this.readInput(main, itemId))?.expectedToken !== input.expectedToken)
              return JobStatus.Skipped;
            await runtime.refreshItems([itemId]);
            const committed = await write({
              status: 'FAILED',
              reason: 'source-changed',
              sourceRealPath: file.path,
            });
            return committed.committedItemIds.includes(itemId)
              ? JobStatus.Failed
              : JobStatus.Skipped;
          }
          const outcome = this.outcome(result, file);
          const committed = await write(outcome);
          if (committed.staleItemIds.includes(itemId)) return JobStatus.Skipped;
          if (outcome.status === 'FAILED') return JobStatus.Failed;
          return outcome.status === 'READY' && committed.committedItemIds.includes(itemId)
            ? JobStatus.Success
            : JobStatus.Skipped;
        } catch (cause) {
          if (!signal.aborted) {
            this.logger.error(`Media generation failed: ${itemId}`, cause);
            try {
              await write({
                status: 'FAILED',
                reason:
                  cause instanceof Error
                    ? cause.message.slice(0, 4096) || cause.name
                    : 'media-generation-failed',
              });
            } catch (commitCause) {
              throw new AggregateError([cause, commitCause], 'MEDIA_GENERATION_COMMIT_FAILED', {
                cause: commitCause,
              });
            }
          }
          throw cause;
        }
      },
    );
  }

  async correctDuration(
    media: KnowledgeLibraryMediaFact,
    source: KnowledgeLibraryCoverSource,
    durationSeconds: number,
    callerSignal: AbortSignal,
  ): Promise<boolean> {
    const signal = AbortSignal.any([callerSignal, this.signal]);
    signal.throwIfAborted();
    if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return false;
    const main = await this.databaseService.getReady();
    const runtime = await this.libraryService.getRuntime();
    if (!main || !runtime) return false;
    let committed = false;
    await runtime.runMediaCoverProduction(async (continuation) => {
      const cancellation = AbortSignal.any([signal, continuation.signal]);
      cancellation.throwIfAborted();
      const input = await this.readInput(main, media.itemId);
      if (
        !input ||
        input.witness.item.contentFactsRevision !== media.revision ||
        (input.durationSeconds !== media.durationSeconds &&
          input.durationSeconds !== durationSeconds) ||
        (input.witness.item.mediaKind !== 'VIDEO' && input.witness.item.mediaKind !== 'AUDIO')
      )
        return;
      const file = await this.qualifyInput(input, runtime, cancellation);
      cancellation.throwIfAborted();
      if (
        !file ||
        file.path !== source.path ||
        file.size !== source.size ||
        file.mtimeMs !== source.mtimeMs
      )
        return;
      const result = await continuation.commit({
        libraryId: main.portable.libraryId,
        entries: [
          {
            itemId: media.itemId,
            expectedToken: input.expectedToken,
            recipeVersion: input.recipeVersion,
            expectedDurationSeconds: media.durationSeconds,
            durationSeconds,
          },
        ],
      });
      committed =
        result.committedItemIds.includes(media.itemId) ||
        result.alreadyCurrentItemIds.includes(media.itemId);
    });
    return committed;
  }

  private async readInput(main: LibraryMain, itemId: ItemId) {
    return (
      await main.product.readMediaCoverInputs({
        libraryId: main.portable.libraryId,
        mode: 'ITEMS',
        itemIds: [itemId],
        recipes,
        kinds: ['IMAGE', 'VIDEO', 'AUDIO'],
      })
    ).inputs[0];
  }

  private async qualifyInput(
    input: MediaCoverInput,
    runtime: ProductSourceIngestionRuntime,
    signal: AbortSignal,
  ) {
    const item = input.witness.item;
    const location = (
      await runtime.readItemDisplayLocations([
        {
          itemId: input.itemId,
          sourceId: item.sourceId,
          relativeLocator: parseRelativeLocatorKey(item.relativeLocatorKey),
          assetKind: item.mediaKind,
          availability: 'PRESENT',
        },
      ])
    )[0]?.location;
    const path = location ? resolveLibraryMediaPath(this.app, location) : undefined;
    return path
      ? qualifyLibraryMediaFile(path, signal, { size: item.sizeBytes, mtimeMs: item.mtimeMs })
      : null;
  }

  /** Original notifyMediaReady's current Main/physical checks, shared with generation qualification. */
  async readReady(id: string): Promise<MediaCoverInput | null> {
    const signal = this.signal;
    if (signal.aborted) return null;
    try {
      const main = await this.databaseService.getReady();
      const runtime = await this.libraryService.getRuntime();
      if (!main || !runtime) return null;
      const input = await this.readInput(main, parseItemId(id));
      if (!input?.current || input.record?.status !== 'READY') return null;
      const file = await this.qualifyInput(input, runtime, signal);
      signal.throwIfAborted();
      if (file?.path !== input.record.sourceRealPath) return null;
      // Physical IO yielded; do not announce a witness or result superseded during qualification.
      return (await this.isCurrentReady(input)) && !signal.aborted ? input : null;
    } catch (cause) {
      if (!signal.aborted || cause !== signal.reason) throw cause;
      return null;
    }
  }

  async isCurrentReady(input: MediaCoverInput): Promise<boolean> {
    this.signal.throwIfAborted();
    const main = await this.databaseService.getReady();
    if (!main) return false;
    const current = await this.readInput(main, input.itemId);
    return !!(
      current?.current &&
      current.record?.status === 'READY' &&
      current.expectedToken === input.expectedToken &&
      current.recordToken === input.recordToken
    );
  }

  /** Original Main page budget bounds dispatch; D03 remains the only execution queue. */
  async generateItems(
    itemIds: readonly ItemId[],
    force = false,
    notification: Pick<IEntityJob, 'source' | 'notify'> = {},
    observe?: (id: ItemId, status: JobStatus) => void,
  ): Promise<void> {
    await this.runCoverProduction<void>(
      undefined,
      force,
      async (main, _runtime, _continuation, signal) => {
        const failures: unknown[] = [];
        for (let start = 0; start < itemIds.length; start += MEDIA_COVER_WORK_LIMIT) {
          if (signal.aborted) break;
          const page = await main.product.readMediaCoverInputs({
            libraryId: main.portable.libraryId,
            mode: 'ITEMS',
            itemIds: itemIds.slice(start, start + MEDIA_COVER_WORK_LIMIT),
            recipes,
            kinds: ['IMAGE', 'VIDEO', 'AUDIO'],
          });
          await this.generateInputs(page.inputs, force, notification, signal, failures, observe);
        }
        if (failures.length) throw new AggregateError(failures, 'MEDIA_BATCH_FAILED');
        signal.throwIfAborted();
      },
    );
  }

  private async generateInputs(
    inputs: readonly MediaCoverInput[],
    force: boolean,
    notification: Pick<IEntityJob, 'source' | 'notify'>,
    signal: AbortSignal,
    failures: unknown[],
    observe?: (id: ItemId, status: JobStatus) => void,
  ): Promise<void> {
    // Keep directory-batch ordering; each job rechecks its current input before execution.
    for (const deferredAudio of [false, true]) {
      if (signal.aborted) break;
      const batch = inputs.filter(
        (input) =>
          (input.witness.item.mediaKind === 'AUDIO' &&
            input.witness.source.targetKind === 'DIRECTORY') === deferredAudio,
      );
      const results = await Promise.allSettled(
        batch.map((input) => {
          // A forced refresh or a caller that needs a READY notification is separate work.
          const key = JSON.stringify([
            input.expectedToken,
            force,
            notification.notify === true || notification.source === 'upload',
          ]);
          const pending = this.pendingGeneration.get(key);
          if (pending) return pending;
          const work = this.jobs
            .run({
              name: MEDIA_GENERATE_JOB,
              data: {
                id: input.itemId,
                force,
                expectedToken: input.expectedToken,
                ...notification,
              },
            })
            .finally(() => this.pendingGeneration.delete(key));
          this.pendingGeneration.set(key, work);
          return work;
        }),
      );
      if (observe && !signal.aborted) {
        results.forEach((result, index) => {
          const status = result.status === 'rejected' ? JobStatus.Failed : result.value;
          observe(
            batch[index]!.itemId,
            status === JobStatus.Failed
              ? JobStatus.Failed
              : status === JobStatus.Success
                ? JobStatus.Success
                : JobStatus.Skipped,
          );
        });
      }
      failures.push(
        ...results.flatMap((result) =>
          result.status === 'rejected' && !(signal.aborted && result.reason === signal.reason)
            ? [result.reason]
            : [],
        ),
      );
    }
  }

  /** Explicit recovery/startup intent; never called by an activity snapshot or AppBootstrap. */
  async handleQueueGenerateThumbnails({
    force = false,
    sourceIds,
    notify = false,
    observe,
  }: {
    readonly force?: boolean;
    readonly sourceIds?: readonly SourceId[];
    readonly notify?: boolean;
    readonly observe?: (id: ItemId, status: JobStatus) => void;
  }): Promise<void | JobStatus.Skipped> {
    return this.runCoverProduction<void>(
      undefined,
      false,
      async (main, _runtime, _continuation, signal) => {
        let afterItemId: ItemId | undefined;
        const failures: unknown[] = [];
        for (;;) {
          if (signal.aborted) break;
          const page = await main.product.readMediaCoverInputs({
            libraryId: main.portable.libraryId,
            mode: force ? 'SCAN' : 'PENDING',
            ...(sourceIds !== undefined ? { sourceIds } : {}),
            recipes,
            kinds: ['IMAGE', 'VIDEO', 'AUDIO'],
            ...(afterItemId ? { afterItemId } : {}),
          });
          await this.generateInputs(page.inputs, force, { notify }, signal, failures, observe);
          if (signal.aborted || page.exhausted) break;
          if (!page.nextCursor || page.nextCursor === afterItemId)
            throw new Error('PRODUCT_MEDIA_COVER_SCAN_NO_PROGRESS');
          afterItemId = page.nextCursor;
        }
        // Cancellation of later pages must not replace an earlier child failure.
        if (failures.length) throw new AggregateError(failures, 'MEDIA_BATCH_FAILED');
        signal.throwIfAborted();
      },
    );
  }

  /** Immich's explicit migration-job boundary; cacache owns shared-content retirement. */
  async handleCacheMaintenance(): Promise<JobStatus> {
    this.signal.throwIfAborted();
    const main = await this.databaseService.getReady();
    const runtime = await this.libraryService.getRuntime();
    if (!main || !runtime) return JobStatus.Failed;
    let status = JobStatus.Skipped;
    await runtime.runMediaCoverProduction(async () => {
      this.signal.throwIfAborted();
      if (
        (await maintainCardPosterCache(
          libraryCoverCacheRoot(main.paths.cacheRoot, main.canonicalMainPath),
          join(main.paths.cacheRoot, 'media', 'audio'),
        )) === 'completed'
      )
        status = JobStatus.Success;
    });
    return status;
  }

  /** A committed version can retire during Source startup, before its runtime is available. */
  async retireWaveformVersions(versions: readonly WaveformCacheVersion[]): Promise<void> {
    try {
      const main = await this.databaseService.getReady();
      if (!main) return;
      const cacheRoot = join(main.paths.cacheRoot, 'media', 'audio');
      for (const version of versions) {
        try {
          await retireWaveformCacheVersion(cacheRoot, version);
        } catch (cause) {
          this.logger.warn('Waveform cache retirement deferred', cause);
        }
      }
    } catch (cause) {
      this.logger.warn('Waveform cache retirement unavailable', cause);
    }
  }

  private outcome(
    result:
      | Awaited<ReturnType<ImagePreviewSession['coverPreview']>>
      | Awaited<ReturnType<ImagePreviewSession['ensureAudioWaveform']>>,
    { path, size, mtimeMs }: KnowledgeLibraryCoverSource,
  ): MediaCoverOutcome {
    if (result.status === 'ready')
      return {
        status: 'READY',
        sourceRealPath: path,
        mode: 'cachePath' in result ? 'waveform-json' : result.mode,
        ...('cachePath' in result
          ? { path: result.cachePath, waveformSourceFacts: { size, mtimeMs } }
          : { path: result.path }),
      };
    if (result.status === 'unavailable')
      return {
        status: result.reason === 'host-decode-unavailable' ? 'FAILED' : 'UNAVAILABLE',
        reason: result.reason,
        sourceRealPath: path,
      };
    return {
      status: 'FAILED',
      reason: result.status === 'io-error' ? result.failure : 'no-static-poster',
      sourceRealPath: path,
    };
  }

  getPreviewSession(): Promise<ImagePreviewSession> {
    this.signal.throwIfAborted();
    if (this.previewOwner) return this.previewOwner();
    return (this.preview ??= loadMediaPreviewSession());
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopping.abort(new Error('MEDIA_SERVICE_CLOSED'));
    return (this.closing = (async () => {
      await Promise.allSettled(this.pendingGeneration.values());
      const preview = await this.preview?.catch(() => undefined);
      await preview?.dispose();
    })());
  }

  async onShutdown(): Promise<void> {
    await this.close();
  }
}

OnJob({ name: MEDIA_GENERATE_JOB, queue: 'thumbnailGeneration' })(
  MediaService.prototype,
  'handleGenerateThumbnails',
  Object.getOwnPropertyDescriptor(MediaService.prototype, 'handleGenerateThumbnails')!,
);
OnJob({ name: MEDIA_SCAN_JOB, queue: 'thumbnailGeneration' })(
  MediaService.prototype,
  'handleQueueGenerateThumbnails',
  Object.getOwnPropertyDescriptor(MediaService.prototype, 'handleQueueGenerateThumbnails')!,
);
OnEvent({ name: 'AppShutdown' })(
  MediaService.prototype,
  'onShutdown',
  Object.getOwnPropertyDescriptor(MediaService.prototype, 'onShutdown')!,
);
OnJob({ name: MEDIA_CACHE_MAINTENANCE_JOB, queue: 'migration' })(
  MediaService.prototype,
  'handleCacheMaintenance',
  Object.getOwnPropertyDescriptor(MediaService.prototype, 'handleCacheMaintenance')!,
);
