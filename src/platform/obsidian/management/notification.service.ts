import { OnEvent, type ManagementEventMap } from '@/app/runtime/management/decorators';
import { JobStatus } from '@/app/runtime/management/enum';
import type { IEntityJob } from '@/app/runtime/management/types';
import { EventRepository } from '@/app/runtime/management/event.repository';
import { MediaService, MEDIA_GENERATE_JOB } from './media.service';
import type { ProductWorkerBridge } from '@/data/knowledge/product-worker-bridge';
import type { createKanbanAttachmentActions } from '../kanban-attachment-actions';
import type {
  ProductSourceIngestionRuntimeOptions,
  ProductSourceCommittedChange,
} from '@/app/wiring/product-source-ingestion-runtime';
import type { FileFields, FileFieldTarget } from '@/core/items/file-fields-contract';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import { parseSourceId } from '@/core/knowledge/product-model';
import { NotificationSupport } from './notification-support';
import * as diagnostics from '@/core/diagnostics/runtime-diagnostics';

/** Immich 4aa31d JobService.onDone + NotificationService, using the existing local event transport.
 * Host-specific result qualification stays here; the generic JobService never imports Obsidian.
 */
export class NotificationService {
  private closed = false;
  private consumers:
    | {
        product: ProductWorkerBridge;
        attachments: ReturnType<typeof createKanbanAttachmentActions>;
      }
    | undefined;

  constructor(
    private readonly media: MediaService,
    private readonly events: EventRepository,
    private readonly signal: AbortSignal,
    private readonly support: NotificationSupport,
  ) {}

  bind(
    product: ProductWorkerBridge,
    attachments: ReturnType<typeof createKanbanAttachmentActions>,
  ): void {
    if (this.consumers) throw new Error('NOTIFICATION_CONSUMER_ALREADY_BOUND');
    this.consumers = { product, attachments };
  }

  private context() {
    if (!this.consumers) throw new Error('NOTIFICATION_CONSUMER_NOT_READY');
    return this.consumers;
  }

  async onJobSuccess({ job, response }: ManagementEventMap['JobSuccess'][0]): Promise<void> {
    if (this.closed || this.signal.aborted) return;
    if (response !== JobStatus.Success && response !== JobStatus.Skipped) return;
    if (job.name !== MEDIA_GENERATE_JOB) return;
    const data = job.data as IEntityJob;
    if (data.notify !== true && data.source !== 'upload') return;
    try {
      const asset = await this.media.readReady(data.id);
      if (this.closed || this.signal.aborted || !asset) return;
      await this.events.emit('AssetUploadReadyV1', { asset });
    } catch (cause) {
      if (!this.closed && !this.signal.aborted) throw cause;
    }
  }

  async onAssetUploadReady({ asset }: ManagementEventMap['AssetUploadReadyV1'][0]): Promise<void> {
    if (
      this.closed ||
      this.signal.aborted ||
      !this.support.connected ||
      asset.record?.status !== 'READY'
    )
      return;
    const { product } = this.context();
    const path = asset.record.sourceRealPath;
    const itemIds = new Set<string>([asset.itemId]);
    let after: import('@/core/items/item-id').ItemId | undefined;
    do {
      const page = await product.readFileReferenceConsumers([asset.itemId], after);
      for (const item of page.items) itemIds.add(item.itemId);
      after = page.nextAfterItemId;
      if (this.closed || this.signal.aborted) return;
    } while (after);
    if ((await this.media.isCurrentReady(asset)) && !this.closed && !this.signal.aborted)
      this.support.covers(itemIds, path);
  }

  async onCommittedItems(
    ...[ingestion, readTarget, observeRelation]: [
      ...Parameters<NonNullable<ProductSourceIngestionRuntimeOptions['onCommittedItems']>>,
      observeRelation?: (outcome: 'done' | 'warn', itemIds?: readonly ItemId[]) => void,
    ]
  ): Promise<void> {
    const { itemIds, ...source } = ingestion;
    const changedItemIds = ingestion.changedItemIds ?? itemIds;
    if (!changedItemIds.length && ingestion.sourceChanged === false && !ingestion.referencesOnly)
      return;
    const sourceWide = ingestion.sourceChanged === true;
    const { product, attachments } = this.context();
    let relatedCards: ReadonlySet<string> | undefined;
    try {
      if (
        (ingestion.stage === 'CONTENT' || sourceWide) &&
        !this.closed &&
        !this.signal.aborted &&
        this.support.connected
      ) {
        const consumers = await product.readIkuKanbanBodyConsumers(
          sourceWide ? [] : changedItemIds,
          sourceWide || !changedItemIds.length ? [ingestion.sourceId] : undefined,
        );
        if (!this.closed && !this.signal.aborted)
          this.support.cards(new Set(consumers.map(({ id }) => id)));
      }
      // Membership is an accepted Source write and must settle after view notifications close.
      if (!ingestion.referencesOnly) {
        let syncedItemIds: readonly ItemId[] = [];
        const related = await attachments.synchronizeSource(
          sourceWide ? source : { ...source, itemIds: changedItemIds },
          readTarget,
          observeRelation
            ? (synced) => {
                syncedItemIds = synced;
              }
            : undefined,
        );
        if (related.length) {
          relatedCards = new Set(related);
          observeRelation?.('done', syncedItemIds);
        }
      }
    } catch (cause) {
      if (!this.signal.aborted) observeRelation?.('warn');
      diagnostics.error('KANBAN_ATTACHMENT_MEMBERSHIP_REFRESH_FAILED', cause);
    }
    if (this.closed || this.signal.aborted) return;
    if (!ingestion.referencesOnly)
      this.support.mediaMetadata(
        new Set(changedItemIds),
        sourceWide ? new Set([ingestion.sourceId]) : undefined,
      );
    this.support.covers(
      new Set(changedItemIds),
      undefined,
      sourceWide ? ingestion.sourceId : undefined,
      relatedCards,
    );
    this.support.collection();
    if (ingestion.stage === 'CONTENT') this.support.content();
    else this.support.source();
  }

  onSnapshot(change?: ProductSourceCommittedChange): void {
    if (this.closed || this.signal.aborted) return;
    // Item materialization has its own complete handoff; do not also re-prime all topology.
    if (
      change?.materializedSourceIds.length &&
      !change.projectionChanged &&
      change.domainOperationKinds.every(
        (kind) =>
          kind === 'REGISTER_ITEM' || kind === 'SET_ITEM_LOCATION' || kind === 'RETIRE_ITEM',
      )
    )
      return;
    if (change && !change.materializedSourceIds.length) {
      if (change.affectedItemIds?.length || change.bindingChangedSourceIds?.length)
        this.support.mediaMetadata(
          new Set(change.affectedItemIds),
          new Set(change.bindingChangedSourceIds),
        );
      else if (change.sourceChanged === true) this.support.mediaMetadata();
    }
    this.support.topology();
  }

  async onFields(fields: FileFields, targets?: readonly FileFieldTarget[]): Promise<void> {
    if (!this.support.connected || this.closed || this.signal.aborted) return;
    const noteOnly = Object.keys(fields).length === 1 && Object.hasOwn(fields, 'note');
    const { product } = this.context();
    this.support.collection();
    try {
      if (!targets?.length) {
        if (!noteOnly) this.support.covers();
        this.support.allCards(false, 'committed file fields without reliable target scope');
      } else {
        const itemIds = targets.flatMap((target) =>
          target.kind === 'ITEM' ? [parseItemId(target.itemId)] : [],
        );
        const directorySources = targets.flatMap((target) =>
          target.kind === 'DIRECTORY' ? [parseSourceId(target.sourceId)] : [],
        );
        const items = itemIds.length ? await product.readItemsById(itemIds) : [];
        const sourceIds = [
          ...new Set([...directorySources, ...items.map((item) => item.sourceId)]),
        ];
        const cards = new Set(
          (
            await product.readIkuKanbanBodyConsumers(
              itemIds,
              directorySources.length ? directorySources : undefined,
            )
          ).map((body) => body.id),
        );
        if (sourceIds.length)
          for (const attachment of await product.readIkuKanbanSourceAttachments(sourceIds))
            if (
              (attachment.sourceId &&
                directorySources.includes(parseSourceId(attachment.sourceId))) ||
              (attachment.itemId && itemIds.includes(parseItemId(attachment.itemId)))
            )
              cards.add(attachment.cardId);
        if (this.closed || this.signal.aborted) return;
        this.support.cards(cards);
        if (!noteOnly) this.support.covers(directorySources.length ? undefined : new Set(itemIds));
      }
    } catch (cause) {
      if (this.closed || this.signal.aborted) return;
      diagnostics.error('IKU_FILE_FIELDS_CONSUMER_FAILED', cause);
      // Preserve the original broad refresh when the committed change cannot be scoped.
      this.support.allCards(false, 'committed file fields without reliable target scope');
      if (!noteOnly) this.support.covers();
    }
    if (Object.hasOwn(fields, 'tags')) this.support.tags();
  }

  onMetadataCovers(itemIds: readonly import('@/core/items/item-id').ItemId[]): void {
    if (this.closed || this.signal.aborted) return;
    this.support.collection();
    this.support.covers(new Set(itemIds));
  }
  onRetired(): void {
    if (this.closed || this.signal.aborted) return;
    this.support.topology();
    this.support.allCards(true, 'retired Source may remove consumers across the workspace');
  }

  close(): void {
    this.closed = true;
  }
}

OnEvent({ name: 'JobSuccess' })(
  NotificationService.prototype,
  'onJobSuccess',
  Object.getOwnPropertyDescriptor(NotificationService.prototype, 'onJobSuccess')!,
);
OnEvent({ name: 'AppShutdown' })(
  NotificationService.prototype,
  'close',
  Object.getOwnPropertyDescriptor(NotificationService.prototype, 'close')!,
);
OnEvent({ name: 'AssetUploadReadyV1' })(
  NotificationService.prototype,
  'onAssetUploadReady',
  Object.getOwnPropertyDescriptor(NotificationService.prototype, 'onAssetUploadReady')!,
);
