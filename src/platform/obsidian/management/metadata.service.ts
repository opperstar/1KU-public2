/** Bounded geodata work follows the existing Workspace jobs and Source Writer lifetime. */
import { OnEvent, OnJob } from '@/app/runtime/management/decorators';
import type { ItemId } from '@/core/items/item-id';
import type { DatabaseService } from './database.service';
import type { LibraryService } from './library.service';
import type { MapRepository } from './map.repository';
import type { NotificationSupport } from './notification-support';

export const METADATA_GEOCODE_JOB = 'MetadataGeocode';
export const METADATA_GEOCODE_SCAN_JOB = 'MetadataGeocodeScan';
const batchSize = 100;

interface GeocodeJob {
  readonly itemIds?: readonly ItemId[];
  readonly signal?: AbortSignal;
  readonly observe?: (itemId: ItemId) => void;
}

export class MetadataService {
  constructor(
    private readonly database: DatabaseService,
    private readonly library: LibraryService,
    private readonly maps: MapRepository,
    private readonly notifications: NotificationSupport,
    private readonly signal: AbortSignal,
  ) {}

  async geocode(job: GeocodeJob): Promise<void> {
    const signal = AbortSignal.any(
      job.signal
        ? [this.signal, this.library.signal, job.signal]
        : [this.signal, this.library.signal],
    );
    if (signal.aborted || job.itemIds?.length === 0) return;
    let active = signal;
    let changed = false;
    try {
      const main = await this.database.getReady();
      signal.throwIfAborted();
      const runtime = await this.library.getRuntime();
      signal.throwIfAborted();
      if (!main || !runtime) return;
      const { product } = main;
      const runBatch = async (itemIds?: readonly ItemId[], afterItemId?: ItemId) => {
        let last: ItemId | undefined;
        await runtime.runMediaGeocodeProduction(async (continuation) => {
          active = AbortSignal.any([signal, continuation.signal]);
          active.throwIfAborted();
          const pending = await product.readPendingGeocode({
            geodataVersion: this.maps.version,
            limit: batchSize,
            ...(itemIds ? { itemIds } : {}),
            ...(afterItemId ? { afterItemId } : {}),
          });
          active.throwIfAborted();
          if (!pending.length) return;
          const places = await this.maps.reverseGeocodeBatch(
            product,
            main.paths.cacheRoot,
            pending,
            active,
          );
          active.throwIfAborted();
          const result = await continuation.commit(
            pending.map((expected, index) => ({
              expected,
              version: this.maps.version,
              place: places[index] ?? null,
            })),
          );
          active.throwIfAborted();
          if (result.committedItemIds.length) {
            changed = true;
            if (job.observe) for (const itemId of result.committedItemIds) job.observe(itemId);
            await this.notifications.publishMediaGeocode(result.committedItemIds);
          }
          last = pending.at(-1)?.itemId;
        });
        return last;
      };
      if (job.itemIds) {
        for (let offset = 0; !active.aborted && offset < job.itemIds.length; offset += batchSize)
          await runBatch(job.itemIds.slice(offset, offset + batchSize));
      } else {
        let cursor: ItemId | undefined;
        do {
          cursor = await runBatch(undefined, cursor);
        } while (cursor && !active.aborted);
      }
    } catch (cause) {
      if (!active.aborted || cause !== active.reason) throw cause;
    } finally {
      if (changed && !active.aborted) await this.notifications.refreshSearchableTags();
    }
  }

  scan(job: GeocodeJob): Promise<void> {
    return this.geocode(job);
  }

  close(): Promise<void> {
    return this.maps.close();
  }

  onShutdown(): Promise<void> {
    return this.close();
  }
}

OnJob({ name: METADATA_GEOCODE_JOB, queue: 'migration' })(
  MetadataService.prototype,
  'geocode',
  Object.getOwnPropertyDescriptor(MetadataService.prototype, 'geocode')!,
);
OnJob({ name: METADATA_GEOCODE_SCAN_JOB, queue: 'migration' })(
  MetadataService.prototype,
  'scan',
  Object.getOwnPropertyDescriptor(MetadataService.prototype, 'scan')!,
);
OnEvent({ name: 'AppShutdown' })(
  MetadataService.prototype,
  'onShutdown',
  Object.getOwnPropertyDescriptor(MetadataService.prototype, 'onShutdown')!,
);
