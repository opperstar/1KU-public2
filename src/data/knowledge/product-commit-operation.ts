/**
 * OWNER CONTRACT — Main business commit within the existing knowledge.product Worker.
 * Owns atomic domain/device/C01/outbox writes and committed reads; Domain rules remain Core-owned.
 * Does not own Host I/O, Yjs merge/admission, observation, scheduling, or Search/UI publication.
 * ProductWorkerBridge is the sole caller boundary; consumers never write these tables directly.
 * @hard-rule Main owns publication of local mount coordinates through commitKnowledgeMutation;
 * consumers extend this contract rather than fork its writer. Host paths and C01 merge stay outside.
 */
import { visibleItemSQL } from '@/data/knowledge/product-asset-visibility';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { IkuKanbanAttachmentMetadata } from '@/core/1ku-kanban/attachment-contract';
import {
  readAttachmentBindingOperations,
  runIkuKanbanAttachment,
} from './1ku-kanban/attachment-operation';
import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import type { MediaGeocodeUpdate, PendingMediaGeocode } from '@/core/geodata/geodata-contract';
import { normalizeTag } from '@/core/tags/tag';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import {
  MAX_KNOWLEDGE_QUERY_LIMIT,
  type ItemMediaMetadataFact,
} from '@/core/knowledge/query-contract';
import { markdownFileNameKey } from '@/core/markdown/markdown-contract';
import {
  parseRelativeLocatorKey,
  parseRelativeLocatorScopeKey,
} from '@/core/sources/relative-locator-key';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { runCommittedProductContinuityOperation, itemFact } from './product-continuity-operation';
import {
  applyProductSourceDomainOperations,
  productSourceDomainReadScope,
  normalizeSpaceName,
  parseProductSourceDomainOperation,
  parseProductSourceTargetKind,
  parseExternalSourceLocator,
  parsePendingTrashCleanup,
  parsePortableArtifactReceipt,
  type PortableArtifactReceipt,
  validateProductSourceDomainSnapshot,
  type ProductSourceDomainOperation,
  type ProductSourceDomainSnapshot,
  type PendingTrashCleanup,
  type ProductDeviceSourceState,
} from '@/core/knowledge/product-source-contract';
import { parseLibraryId, type LibraryId } from '@/core/knowledge/library-id';
import {
  parseSourceId,
  parseSourceBindingKind,
  type SourceId,
} from '@/core/knowledge/product-model';
import {
  sameKnowledgeSourceBinding,
  validateKnowledgeMaterializationBatch,
  type KnowledgeMaterializationBatch,
  type KnowledgeMaterializationResult,
  type KnowledgeSourceBindingSnapshot,
  SOURCE_ACQUISITION_PAGE_LIMIT,
} from '@/core/knowledge/materialization-contract';
import {
  runKnowledgeMaterializationOperation,
  runKnowledgeSpaceMountProjectionReadOperation,
  runKnowledgeSpaceMountProjectionReconcileOperation,
  runKnowledgeSpaceMountVisibilityReadOperation,
  productBodyReferenceOwnerSQL,
} from './knowledge-materialization-operation';
import {
  knowledgeSpaceMountProjectionSemanticFingerprint,
  SPACE_MOUNT_POSITIONS_META_KEY,
  parseKnowledgeSourcePositions,
  mergeKnowledgeSourcePositions,
  type KnowledgeSourcePositionObservation,
} from './space-mount-projection';
import {
  c01CommittedDeltas,
  c01Outbox,
  c01ReceivedArtifacts,
  c01State,
  contentSpaces,
  devicePendingTrash,
  itemMedia,
  itemTags,
  knowledgeItems,
  itemDetails,
  ikuKanbanActivity,
  knowledgeMeta,
  knowledgeSources,
  relatedItemPairs,
  sourceBindings,
  sourceMaterialization,
  sourceRetirements,
  spaceMountExclusions,
  spaceMounts,
} from './product-schema';
import { readAuthoredFileFields, writeAuthoredFileFields } from './file-fields-operation';
import {
  readWaveformCacheVersion,
  type WaveformCacheVersion,
} from './media-cover-derivation-contract';
import {
  folderFileLocationColumns,
  retainRetiredFolderReferenceFacts,
  writeFolderFileChanges,
  type FolderFileLocation,
} from './folder-file-activity-operation';
import { fileFieldKey } from '@/core/items/file-fields-contract';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';

type ProductTransaction = Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0];
export interface C01Publication {
  readonly publicationId: string;
  readonly commitSequence: number;
  readonly artifactKind: 'UPDATE' | 'FULL' | 'EPOCH_FENCE';
  readonly transportEpoch: 4;
  readonly artifactHash: string;
  readonly artifactBytes: Uint8Array;
}
export interface C01RuntimeState {
  readonly writerId: string;
  readonly checkpointUpdate: Uint8Array;
  readonly checkpointStateVector: Uint8Array;
  readonly frontierStateVector: Uint8Array;
  readonly checkpointSequence: number;
  readonly lastDeltaSequence: number;
  readonly deltas: readonly { readonly sequence: number; readonly rawUpdate: Uint8Array }[];
}
export interface C01RuntimeCursor {
  readonly writerId: string;
  readonly sequence: number;
}
export type C01CurrentRuntimeState = Pick<
  C01RuntimeState,
  'writerId' | 'lastDeltaSequence' | 'frontierStateVector' | 'checkpointSequence'
> & { readonly kind: 'CURRENT' };
export interface KnowledgeMutationRequest {
  readonly libraryId: LibraryId;
  readonly domainOperations: readonly ProductSourceDomainOperation[];
  readonly materializationBatches: readonly KnowledgeMaterializationBatch[];
  /** Existing attachment binding and its authored scope move commit in this same transaction. */
  readonly attachmentBinding?: IkuKanbanAttachmentMetadata;
  /** Main-local derived projection input; excluded from C01 publication. */
  readonly sourcePositions?: KnowledgeSourcePositionObservation;
  readonly devicePatch?: {
    readonly sources?: readonly {
      readonly sourceId: SourceId;
      readonly binding: KnowledgeSourceBindingSnapshot;
      /** Omitted preserves independent activation; relation demand is derived at read time. */
      readonly enabled?: boolean;
      readonly lastSuccessfulFullAt?: number;
    }[];
    readonly trash?:
      | { readonly kind: 'PREPARE'; readonly pending: PendingTrashCleanup }
      | { readonly kind: 'CONFIRM' | 'FINALIZE' | 'CLEAR'; readonly operationId: string };
  };
  readonly c01: (
    | { readonly mode: 'NONE'; readonly baseCommitSequence?: number }
    | {
        readonly mode: 'LOCAL' | 'REMOTE';
        /** Main sequence also fences delete-only updates whose state vector does not advance. */
        readonly baseCommitSequence: number | null;
        readonly baseStateVector: Uint8Array;
        readonly postStateVector: Uint8Array;
        readonly rawUpdate: Uint8Array;
        readonly exactOutboxArtifacts: readonly Omit<C01Publication, 'commitSequence'>[];
        /** Bootstrap/cutover only; never an ordinary command's alternate read authority. */
        readonly initialize?: {
          readonly writerId: string;
          readonly checkpointUpdate: Uint8Array;
          readonly snapshot: ProductSourceDomainSnapshot;
          readonly retiredSources: readonly {
            readonly sourceId: SourceId;
            readonly targetKind: 'DIRECTORY' | 'FILE';
          }[];
        };
        /** C01 has validated and staged this effective remote set, but has not admitted it yet. */
        readonly remoteSnapshot?: ProductSourceDomainSnapshot;
        readonly retiredSources?: readonly {
          readonly sourceId: SourceId;
          readonly targetKind: 'DIRECTORY' | 'FILE';
        }[];
      }
  ) & { readonly receivedArtifacts?: readonly PortableArtifactReceipt[] };
}
export interface KnowledgeMutationResult {
  readonly commitSequence: number;
  readonly materializations: readonly KnowledgeMaterializationResult[];
  readonly bindingChangedSourceIds?: readonly SourceId[];
  readonly retiredWaveforms?: readonly WaveformCacheVersion[];
  readonly projection?: import('./space-mount-projection').KnowledgeSpaceMountProjectionResult;
  readonly retiredItemSources: readonly {
    readonly sourceId: SourceId;
    readonly committedRevision: number;
  }[];
}

function writeDeviceSourcePatches(
  tx: ProductTransaction,
  patch: KnowledgeMutationRequest['devicePatch'],
  batches: readonly KnowledgeMaterializationBatch[],
  sourceIds: ReadonlySet<string>,
): readonly SourceId[] {
  const bindingChanged: SourceId[] = [];
  for (const source of patch?.sources ?? []) {
    const sourceId = parseSourceId(source.sourceId);
    const keepEnabled =
      source.enabled === undefined || batches.some((batch) => batch.source.sourceId === sourceId);
    const previous =
      keepEnabled || !batches.length
        ? tx.select().from(sourceBindings).where(eq(sourceBindings.sourceId, sourceId)).get()
        : undefined;
    const enabled = keepEnabled
      ? (previous?.enabled ?? Number(!!source.enabled))
      : Number(!!source.enabled);
    if (
      !sourceIds.has(sourceId) ||
      (source.enabled !== undefined && typeof source.enabled !== 'boolean')
    )
      fail('PRODUCT_DEVICE_SOURCE_INVALID');
    if (
      !batches.length &&
      !sameKnowledgeSourceBinding(
        previous && {
          kind: parseSourceBindingKind(previous.bindingKind),
          locator: previous.locator,
          locatorKey: previous.locatorKey,
          ...(previous.rootRealPath === null ? {} : { rootRealPath: previous.rootRealPath }),
        },
        source.binding,
      )
    )
      bindingChanged.push(sourceId);
    const values = {
      bindingKind: source.binding.kind,
      locator: source.binding.locator,
      locatorKey: source.binding.locatorKey,
      rootRealPath: source.binding.rootRealPath ?? null,
      enabled,
      lastSuccessfulFullAt: source.lastSuccessfulFullAt ?? null,
    };
    tx.insert(sourceBindings)
      .values({ sourceId, ...values })
      .onConflictDoUpdate({ target: sourceBindings.sourceId, set: values })
      .run();
  }
  return bindingChanged;
}

function fail(code: string): never {
  throw new Error(code);
}
const bytesEqual = (left: Uint8Array, right: Uint8Array) =>
  Buffer.from(left).equals(Buffer.from(right));

function requireCommittedDomain(database: DatabaseSync): void {
  const db = drizzle({ client: database });
  if (
    db.select().from(knowledgeMeta).where(eq(knowledgeMeta.key, 'main_first_continuation')).get()
      ?.value !== 'COMPLETE'
  )
    fail('MAIN_FIRST_CONTINUATION_PENDING');
}

const sourceDomainColumns = {
  sourceId: knowledgeSources.sourceId,
  parentSourceId: knowledgeSources.parentSourceId,
  targetKind: knowledgeSources.targetKind,
  bindingKind: knowledgeSources.bindingKind,
  vaultLocator: knowledgeSources.vaultLocator,
  externalLocator: knowledgeSources.externalLocator,
};
function sourceRecord(
  row: Pick<typeof knowledgeSources.$inferSelect, keyof typeof sourceDomainColumns>,
): ProductSourceDomainSnapshot['sources'][number] {
  return {
    sourceId: parseSourceId(row.sourceId),
    parentSourceId: row.parentSourceId === null ? null : parseSourceId(row.parentSourceId),
    targetKind: parseProductSourceTargetKind(row.targetKind),
    bindingKind: parseSourceBindingKind(row.bindingKind),
    ...(row.vaultLocator === null
      ? {}
      : { vaultLocator: parseRelativeLocatorScopeKey(row.vaultLocator) }),
    ...(row.externalLocator === null
      ? {}
      : { externalLocator: parseExternalSourceLocator(row.externalLocator) }),
  };
}

/** Same Source projection for ID pages or topology enumeration; never hydrates Items or Spaces. */
export function runReadSourcesById(
  database: DatabaseSync,
  input: unknown,
): ProductSourceDomainSnapshot['sources'] {
  if (input !== undefined && (!Array.isArray(input) || input.length > MAX_KNOWLEDGE_QUERY_LIMIT))
    fail('PRODUCT_SOURCE_DISPLAY_PAGE_LIMIT_INVALID');
  const ids = input === undefined ? undefined : [...new Set(input.map(parseSourceId))];
  requireCommittedDomain(database);
  if (ids?.length === 0) return [];
  return drizzle({ client: database })
    .select(sourceDomainColumns)
    .from(knowledgeSources)
    .where(ids ? inArray(knowledgeSources.sourceId, ids) : undefined)
    .orderBy(asc(knowledgeSources.sourceId))
    .all()
    .map(sourceRecord);
}

export function runReadDomainSnapshot(
  database: DatabaseSync,
  scope: ReturnType<typeof productSourceDomainReadScope> | 'MOUNT_TOPOLOGY' = 'FULL',
  operations: readonly ProductSourceDomainOperation[] = [],
): ProductSourceDomainSnapshot {
  requireCommittedDomain(database);
  const db = drizzle({ client: database });
  const readMounts = scope === 'FULL' || scope === 'MOUNT_TOPOLOGY';
  const sources =
    scope === 'SPACE_NAMES'
      ? []
      : db
          .select(sourceDomainColumns)
          .from(knowledgeSources)
          .orderBy(asc(knowledgeSources.sourceId))
          .all()
          .map(sourceRecord);
  const registrations = operations.filter((operation) => operation.kind === 'REGISTER_ITEM');
  const fieldOperations = operations.filter((operation) => operation.kind === 'PATCH_FILE_FIELDS');
  const fieldTargets = fieldOperations.map((operation) => operation.target);
  const fieldKeys = new Set(
    fieldOperations.flatMap((operation) =>
      Object.keys(operation.fields).map((field) => fileFieldKey(operation.target, field)),
    ),
  );
  const fileSourceIds = sources
    .filter(
      (source) =>
        source.targetKind === 'FILE' &&
        registrations.some((operation) => operation.sourceId === source.sourceId),
    )
    .map((source) => source.sourceId);
  return validateProductSourceDomainSnapshot({
    schemaVersion: 6,
    authoredFileFields:
      scope === 'FULL'
        ? readAuthoredFileFields(db)
        : scope === 'FILE_FIELDS'
          ? readAuthoredFileFields(db, fieldTargets, fieldKeys)
          : [],
    sources,
    items:
      scope === 'SPACE_NAMES' || scope === 'MOUNT_TOPOLOGY'
        ? []
        : db
            .select({
              itemId: knowledgeItems.itemId,
              sourceId: knowledgeItems.sourceId,
              relativeLocatorKey: knowledgeItems.relativeLocatorKey,
            })
            .from(knowledgeItems)
            .where(
              scope === 'FILE_FIELDS'
                ? inArray(
                    knowledgeItems.itemId,
                    fieldTargets.flatMap((target) =>
                      target.kind === 'ITEM' ? [target.itemId] : [],
                    ),
                  )
                : scope === 'ITEM_REGISTRATION'
                  ? or(
                      inArray(
                        knowledgeItems.itemId,
                        registrations.map((operation) => operation.itemId),
                      ),
                      fileSourceIds.length
                        ? inArray(knowledgeItems.sourceId, fileSourceIds)
                        : undefined,
                      ...registrations.map((operation) =>
                        and(
                          eq(knowledgeItems.sourceId, operation.sourceId),
                          eq(knowledgeItems.relativeLocatorKey, operation.relativeLocatorKey),
                        ),
                      ),
                    )
                  : undefined,
            )
            .orderBy(asc(knowledgeItems.itemId))
            .all(),
    spaces:
      scope === 'ITEM_REGISTRATION' || scope === 'FILE_FIELDS'
        ? []
        : db
            .select()
            .from(contentSpaces)
            .orderBy(asc(contentSpaces.creationOrder), asc(contentSpaces.spaceId))
            .all()
            .map((row) => ({
              spaceId: row.spaceId,
              name: row.name,
              ...(row.logoRef === null ? {} : { logoRef: row.logoRef }),
            })),
    mounts: readMounts ? db.select().from(spaceMounts).all() : [],
    exclusions: readMounts ? db.select().from(spaceMountExclusions).all() : [],
    relatedItemPairs: scope !== 'FULL' ? [] : db.select().from(relatedItemPairs).all(),
  });
}

export function runReadDomainMutationBasis(database: DatabaseSync, input: unknown) {
  if (!Array.isArray(input)) fail('PRODUCT_MUTATION_INVALID');
  const operations = input.map(parseProductSourceDomainOperation);
  const scope = productSourceDomainReadScope(operations);
  return { scope, snapshot: runReadDomainSnapshot(database, scope, operations) };
}

export function runReadCommittedSpaceMountProjection(database: DatabaseSync) {
  requireCommittedDomain(database);
  return runKnowledgeSpaceMountProjectionReadOperation(database);
}

export interface SourceIngestionReadRequest {
  readonly sourceId: SourceId;
  readonly locators?: readonly string[];
  readonly afterItemId?: ItemId | undefined;
  readonly pendingOnly?: boolean;
  readonly markdownOnly?: boolean;
}

export function runReadPresentSourceLocators(
  database: DatabaseSync,
  input: { readonly sourceId: SourceId; readonly locators: readonly string[] },
) {
  const sourceId = parseSourceId(input?.sourceId);
  if (!Array.isArray(input.locators) || input.locators.length > SOURCE_ACQUISITION_PAGE_LIMIT)
    fail('PRODUCT_INGESTION_LOCATOR_PAGE_INVALID');
  const locators = input.locators.map(parseRelativeLocatorKey);
  requireCommittedDomain(database);
  if (!locators.length) return [];
  return drizzle({ client: database })
    .select({ key: knowledgeItems.relativeLocatorKey })
    .from(knowledgeItems)
    .where(
      and(
        eq(knowledgeItems.sourceId, sourceId),
        eq(knowledgeItems.presence, 'PRESENT'),
        inArray(knowledgeItems.relativeLocatorKey, locators),
      ),
    )
    .all()
    .map(({ key }) => parseRelativeLocatorKey(key));
}

function readSourceIngestionItems(database: DatabaseSync, input: SourceIngestionReadRequest) {
  const sourceId = parseSourceId(input?.sourceId);
  const locators = input.locators?.map(parseRelativeLocatorKey);
  if (locators && (locators.length > SOURCE_ACQUISITION_PAGE_LIMIT * 2 || input.afterItemId))
    fail('PRODUCT_INGESTION_LOCATOR_PAGE_INVALID');
  requireCommittedDomain(database);
  const db = drizzle({ client: database });
  const materialization = db
    .select()
    .from(sourceMaterialization)
    .where(eq(sourceMaterialization.sourceId, sourceId))
    .get();
  const rows =
    locators?.length === 0
      ? []
      : db
          .select()
          .from(knowledgeItems)
          .where(
            and(
              eq(knowledgeItems.sourceId, sourceId),
              locators ? inArray(knowledgeItems.relativeLocatorKey, locators) : undefined,
              input.afterItemId
                ? gt(knowledgeItems.itemId, parseItemId(input.afterItemId))
                : undefined,
              input.markdownOnly ? eq(knowledgeItems.assetKind, 'MARKDOWN') : undefined,
              input.pendingOnly ? visibleItemSQL() : undefined,
              input.pendingOnly
                ? and(
                    eq(knowledgeItems.presence, 'PRESENT'),
                    isNull(knowledgeItems.contentFactsRevision),
                  )
                : undefined,
            ),
          )
          .orderBy(asc(knowledgeItems.itemId))
          .limit(locators ? SOURCE_ACQUISITION_PAGE_LIMIT * 2 : SOURCE_ACQUISITION_PAGE_LIMIT)
          .all();
  return {
    revision: materialization?.revision ?? 0,
    completedDiscoveryRevision: materialization?.completedDiscoveryRevision ?? null,
    items: rows.map((row) => ({
      ...itemFact(
        { ...row, sourceId },
        row.presence === 'PRESENT' ? 'PRESENT' : 'ADMITTED_MISSING',
      ),
      continuity:
        row.presence === 'UNKNOWN'
          ? ('UNKNOWN' as const)
          : row.presence === 'PRESENT'
            ? ('PRESENT' as const)
            : ('ADMITTED_MISSING' as const),
      sourceId,
      relativeLocator: row.relativeLocator,
      relativeLocatorKey: parseRelativeLocatorKey(row.relativeLocatorKey),
      presence: row.presence,
      lastSeenRevision: row.lastSeenRevision,
    })),
    nextAfterItemId:
      !locators && rows.length === SOURCE_ACQUISITION_PAGE_LIMIT
        ? parseItemId(rows.at(-1)!.itemId)
        : undefined,
  };
}

export type SourceIngestionContextRequest = Pick<
  SourceIngestionReadRequest,
  'sourceId' | 'locators'
>;

/** Source/shadow topology, device state and scoped items share one Main snapshot. */
export function runReadSourceIngestionContext(
  database: DatabaseSync,
  input: SourceIngestionContextRequest,
) {
  const db = drizzle({ client: database });
  return db.transaction(() => {
    const items = readSourceIngestionItems(database, input);
    const sources = db
      .select(sourceDomainColumns)
      .from(knowledgeSources)
      .where(sql`${knowledgeSources.sourceId} IN (
        WITH RECURSIVE descendants(source_id) AS (
          SELECT source_id FROM sources WHERE source_id=${input.sourceId}
          UNION SELECT s.source_id FROM sources s JOIN descendants d ON s.parent_source_id=d.source_id
        ) SELECT source_id FROM descendants
      )`)
      .all()
      .map(sourceRecord);
    return { sources, state: readDeviceSourceState(database, sources), ...items };
  });
}

export function runReadSourceIngestionItems(
  database: DatabaseSync,
  input: SourceIngestionReadRequest,
) {
  return drizzle({ client: database }).transaction(() => readSourceIngestionItems(database, input));
}

export type SourceIngestionContext = ReturnType<typeof runReadSourceIngestionContext>;
export type SourceIngestionItemsPage = ReturnType<typeof runReadSourceIngestionItems>;

/** One Worker snapshot, not the acquisition/writer lane; no Host IO occurs inside this read. */
export function runReadItemDisplayFacts(database: DatabaseSync, input: unknown) {
  if (!Array.isArray(input) || input.length > MAX_KNOWLEDGE_QUERY_LIMIT)
    fail('PRODUCT_ITEM_DISPLAY_PAGE_LIMIT_INVALID');
  return drizzle({ client: database }).transaction(() => {
    const items = runCommittedProductContinuityOperation(database, {
      mode: 'read-items-by-id',
      itemIds: input,
    });
    const ids = [...new Set(items.map((item) => item.sourceId))];
    return {
      items,
      media: input.length
        ? drizzle({ client: database })
            .select({
              itemId: itemMedia.itemId,
              mediaKind: itemMedia.mediaKind,
              durationSeconds: itemMedia.durationSeconds,
              codec: itemMedia.codec,
            })
            .from(itemMedia)
            .where(inArray(itemMedia.itemId, input.map(parseItemId)))
            .all()
        : [],
      sources: runReadSourcesById(database, ids),
      state: runReadDeviceSourceState(database, ids),
    };
  });
}
export function runReadItemMediaMetadata(
  database: DatabaseSync,
  input: unknown,
): ItemMediaMetadataFact | null {
  const itemId = parseItemId(input);
  const {
    itemId: _itemId,
    coverDerivationJson: _cover,
    mediaKind: _kind,
    geoVersion: _geoVersion,
    ...media
  } = getTableColumns(itemMedia);
  const row = drizzle({ client: database })
    .select({
      itemId: knowledgeItems.itemId,
      sourceId: knowledgeItems.sourceId,
      assetKind: knowledgeItems.assetKind,
      relativeLocator: knowledgeItems.relativeLocator,
      sizeBytes: knowledgeItems.sizeBytes,
      mtimeMs: knowledgeItems.mtimeMs,
      ...media,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .leftJoin(itemMedia, eq(itemMedia.itemId, knowledgeItems.itemId))
    .where(
      and(
        eq(knowledgeItems.itemId, itemId),
        eq(knowledgeItems.presence, 'PRESENT'),
        eq(knowledgeSources.availability, 'AVAILABLE'),
        visibleItemSQL(),
      ),
    )
    .get();
  if (row?.assetKind !== 'IMAGE' && row?.assetKind !== 'VIDEO' && row?.assetKind !== 'AUDIO')
    return null;
  return {
    ...row,
    itemId,
    sourceId: parseSourceId(row.sourceId),
    assetKind: row.assetKind,
    isAnimated: row.isAnimated === null ? null : row.isAnimated === 1,
    embeddedPreviewAvailable:
      row.embeddedPreviewAvailable === null ? null : row.embeddedPreviewAvailable === 1,
    frameRateEstimated: row.frameRateEstimated === null ? null : row.frameRateEstimated === 1,
  };
}

export interface PendingMediaGeocodeRequest {
  readonly geodataVersion: string;
  readonly itemIds?: readonly ItemId[];
  readonly afterItemId?: ItemId;
  readonly limit: number;
}

export function runReadPendingMediaGeocodeItems(
  database: DatabaseSync,
  request: PendingMediaGeocodeRequest,
): readonly PendingMediaGeocode[] {
  if (request.itemIds?.length === 0) return [];
  return drizzle({ client: database })
    .select({
      itemId: itemMedia.itemId,
      latitude: sql<number>`${itemMedia.gpsLatitude}`,
      longitude: sql<number>`${itemMedia.gpsLongitude}`,
      contentFactsRevision: knowledgeItems.contentFactsRevision,
      geoVersion: itemMedia.geoVersion,
    })
    .from(itemMedia)
    .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemMedia.itemId))
    .where(
      and(
        isNotNull(itemMedia.gpsLatitude),
        isNotNull(itemMedia.gpsLongitude),
        or(isNull(itemMedia.geoVersion), ne(itemMedia.geoVersion, request.geodataVersion)),
        request.afterItemId ? gt(itemMedia.itemId, request.afterItemId) : undefined,
        request.itemIds ? inArray(itemMedia.itemId, request.itemIds) : undefined,
      ),
    )
    .orderBy(asc(itemMedia.itemId))
    .limit(request.limit)
    .all()
    .map((row) => ({ ...row, itemId: parseItemId(row.itemId) }));
}

export function runCommitMediaGeocodeResults(
  database: DatabaseSync,
  entries: readonly MediaGeocodeUpdate[],
): { readonly committedItemIds: readonly ItemId[]; readonly staleItemIds: readonly ItemId[] } {
  const db = drizzle({ client: database });
  return db.transaction(
    (tx) => {
      const committedItemIds: ItemId[] = [];
      const staleItemIds: ItemId[] = [];
      for (const { expected, version, place } of entries) {
        const { itemId } = expected;
        const result = tx
          .update(itemMedia)
          .set({
            geoCity: place?.city ?? null,
            geoCityZh: place?.cityZh ?? null,
            geoState: place?.state ?? null,
            geoStateZh: place?.stateZh ?? null,
            geoCountry: place?.country ?? null,
            geoCountryCode: place?.countryCode ?? null,
            geoVersion: version,
          })
          .where(
            and(
              eq(itemMedia.itemId, itemId),
              eq(itemMedia.gpsLatitude, expected.latitude),
              eq(itemMedia.gpsLongitude, expected.longitude),
              sql`${itemMedia.geoVersion} is ${expected.geoVersion}`,
              sql`exists (select 1 from ${knowledgeItems} where ${knowledgeItems.itemId} = ${itemMedia.itemId}
          and ${knowledgeItems.contentFactsRevision} is ${expected.contentFactsRevision})`,
            ),
          )
          .run();
        if (result.changes !== 1) {
          staleItemIds.push(itemId);
          continue;
        }
        tx.delete(itemTags)
          .where(and(eq(itemTags.itemId, itemId), eq(itemTags.origin, 'MEDIA_GEO')))
          .run();
        const keys = new Set(
          [place?.city, place?.cityZh, place?.state, place?.stateZh, place?.country].flatMap(
            (value) => (value ? [normalizeTag(value)] : []),
          ),
        );
        if (keys.size)
          tx.insert(itemTags)
            .values(
              [...keys].map((canonicalKey) => ({ itemId, canonicalKey, origin: 'MEDIA_GEO' })),
            )
            .run();
        committedItemIds.push(itemId);
      }
      return { committedItemIds, staleItemIds };
    },
    { behavior: 'immediate' },
  );
}

export function runReadC01RuntimeState(database: DatabaseSync): C01RuntimeState | null;
export function runReadC01RuntimeState(
  database: DatabaseSync,
  known: C01RuntimeCursor | undefined,
): C01RuntimeState | C01CurrentRuntimeState | null;
export function runReadC01RuntimeState(
  database: DatabaseSync,
  known?: C01RuntimeCursor,
): C01RuntimeState | C01CurrentRuntimeState | null {
  const db = drizzle({ client: database });
  if (known !== undefined) {
    if (
      !known ||
      typeof known !== 'object' ||
      Array.isArray(known) ||
      typeof known.writerId !== 'string' ||
      !known.writerId ||
      !Number.isSafeInteger(known.sequence) ||
      known.sequence < 0
    )
      fail('C01_RUNTIME_CURSOR_INVALID');
    const header = db
      .select({
        writerId: c01State.writerId,
        lastDeltaSequence: c01State.lastDeltaSequence,
        frontierStateVector: c01State.frontierStateVector,
        checkpointSequence: c01State.checkpointSequence,
      })
      .from(c01State)
      .get();
    if (!header) return null;
    if (header.writerId === known.writerId && header.lastDeltaSequence === known.sequence)
      return { kind: 'CURRENT', ...header };
  }
  const row = db.select().from(c01State).get();
  if (!row) return null;
  return {
    ...row,
    deltas: db
      .select({ sequence: c01CommittedDeltas.sequence, rawUpdate: c01CommittedDeltas.rawUpdate })
      .from(c01CommittedDeltas)
      .orderBy(asc(c01CommittedDeltas.sequence))
      .all(),
  };
}
export function runReadPendingC01Publications(database: DatabaseSync): readonly C01Publication[] {
  return drizzle({ client: database })
    .select()
    .from(c01Outbox)
    .orderBy(asc(c01Outbox.commitSequence), asc(c01Outbox.publicationId))
    .all() as C01Publication[];
}

export function runReadC01ReceivedArtifacts(
  database: DatabaseSync,
): readonly PortableArtifactReceipt[] {
  return drizzle({ client: database })
    .select()
    .from(c01ReceivedArtifacts)
    .all()
    .map((row) => parsePortableArtifactReceipt({ ...row, epoch: 4 }));
}

export function runReadC01CheckpointStatus(database: DatabaseSync) {
  return (
    drizzle({ client: database })
      .select({
        checkpointSequence: c01State.checkpointSequence,
        lastDeltaSequence: c01State.lastDeltaSequence,
      })
      .from(c01State)
      .get() ?? null
  );
}

export function runReadSourceRetirements(database: DatabaseSync) {
  return drizzle({ client: database })
    .select()
    .from(sourceRetirements)
    .orderBy(asc(sourceRetirements.sourceId))
    .all()
    .map((row) => ({
      sourceId: parseSourceId(row.sourceId),
      targetKind: row.targetKind as 'DIRECTORY' | 'FILE',
    }));
}

export function runReadPendingTrashCleanup(database: DatabaseSync): PendingTrashCleanup | null {
  const row = drizzle({ client: database }).select().from(devicePendingTrash).get();
  return row
    ? parsePendingTrashCleanup({
        ...row,
        target: JSON.parse(row.targetJson),
        affectedSourceIds: JSON.parse(row.affectedSourceIdsJson),
        retirementOperations: JSON.parse(row.retirementOperationsJson),
      })
    : null;
}

export function runReadDeviceSourceState(
  database: DatabaseSync,
  sourceIds?: unknown,
): ProductDeviceSourceState {
  return readDeviceSourceState(database, runReadSourcesById(database, sourceIds));
}

function readDeviceSourceState(
  database: DatabaseSync,
  sources: ProductSourceDomainSnapshot['sources'],
): ProductDeviceSourceState {
  const db = drizzle({ client: database });
  const requestedSources = JSON.stringify(sources.map((source) => source.sourceId));
  const visibility = new Map(
    runKnowledgeSpaceMountVisibilityReadOperation(database, {
      sourceIds: sources.map((source) => source.sourceId),
    }).map((source) => [source.sourceId, source.globallyVisible]),
  );
  const bindings = new Map(
    db
      .select()
      .from(sourceBindings)
      .where(sql`${sourceBindings.sourceId} IN (SELECT value FROM json_each(${requestedSources}))`)
      .all()
      .map((binding) => [binding.sourceId, binding]),
  );
  const pendingTrashCleanup = runReadPendingTrashCleanup(database);
  // Ancestor demand enables a requested descendant without walking unrelated descendant trees.
  const consumerDemand = new Set(
    db
      .all<{ sourceId: string }>(sql`
    WITH RECURSIVE requested(source_id) AS (
      SELECT value FROM json_each(${requestedSources})
    ), ancestors(source_id) AS (
      SELECT source_id FROM requested
      UNION SELECT s.parent_source_id FROM sources s JOIN ancestors a ON s.source_id=a.source_id
        WHERE s.parent_source_id IS NOT NULL
    ), folders(source_id) AS (
      SELECT a.source_id FROM iku_kanban_attachment a WHERE a.source_id IS NOT NULL AND
        a.source_id IN (SELECT source_id FROM ancestors) AND
        (a.direct_link=1 OR (a.relative_scope_key='' AND EXISTS (SELECT 1 FROM iku_kanban_attachment_member m WHERE m.attachment_id=a.id AND m.included=1)))
      UNION SELECT s.source_id FROM sources s JOIN folders f ON s.parent_source_id=f.source_id
        WHERE s.source_id IN (SELECT source_id FROM ancestors)
    ) SELECT source_id AS sourceId FROM folders WHERE source_id IN (SELECT source_id FROM requested)
    UNION SELECT i.source_id AS sourceId FROM iku_kanban_attachment a JOIN items i ON a.item_id=i.item_id
      WHERE i.source_id IN (SELECT source_id FROM requested) AND
        (a.direct_link=1 OR EXISTS (SELECT 1 FROM iku_kanban_attachment_member m WHERE m.attachment_id=a.id AND m.included=1))
    UNION SELECT i.source_id AS sourceId FROM item_details c JOIN items i ON c.body_file_item_id=i.item_id
      WHERE c.list_id IS NOT NULL AND i.source_id IN (SELECT source_id FROM requested)
    UNION SELECT t.source_id AS sourceId FROM item_body_references r JOIN items p ON p.item_id=r.item_id JOIN items t ON t.item_id=r.target_item_id
      WHERE t.source_id IN (SELECT source_id FROM requested) AND
        ${productBodyReferenceOwnerSQL({ itemId: sql.raw('p.item_id'), sourceId: sql.raw('p.source_id'), relativeLocatorKey: sql.raw('p.relative_locator_key'), presence: sql.raw('p.presence') })}
  `)
      .map((entry) => entry.sourceId),
  );
  return {
    sources: Object.fromEntries(
      sources.map((source) => {
        const binding = bindings.get(source.sourceId);
        return [
          source.sourceId,
          {
            enabled:
              consumerDemand.has(source.sourceId) ||
              visibility.get(source.sourceId) === true ||
              (binding ? binding.enabled !== 0 : source.targetKind === 'FILE'),
            ...(binding
              ? {
                  binding: {
                    kind: binding.bindingKind as KnowledgeSourceBindingSnapshot['kind'],
                    locator: binding.locator,
                    locatorKey: binding.locatorKey,
                    ...(binding.rootRealPath === null
                      ? {}
                      : { rootRealPath: binding.rootRealPath }),
                  },
                }
              : {}),
            ...(binding?.lastSuccessfulFullAt == null
              ? {}
              : { lastSuccessfulFullAt: binding.lastSuccessfulFullAt }),
          },
        ];
      }),
    ),
    ...(pendingTrashCleanup === null ? {} : { pendingTrashCleanup }),
  };
}

export interface C01CheckpointRequest {
  readonly libraryId: LibraryId;
  readonly throughSequence: number;
  readonly checkpointUpdate: Uint8Array;
  readonly checkpointStateVector: Uint8Array;
}

/** Local committed log compaction only. Transport history and pending exact publications are untouched. */
export function runCompactC01Checkpoint(
  database: DatabaseSync,
  input: C01CheckpointRequest,
): boolean {
  const libraryId = parseLibraryId(input?.libraryId);
  if (
    !Number.isSafeInteger(input.throughSequence) ||
    input.throughSequence < 0 ||
    !(input.checkpointUpdate instanceof Uint8Array) ||
    !input.checkpointUpdate.byteLength ||
    !(input.checkpointStateVector instanceof Uint8Array)
  )
    fail('C01_CHECKPOINT_INVALID');
  return drizzle({ client: database }).transaction(
    (tx) => {
      if (
        tx.select().from(knowledgeMeta).where(eq(knowledgeMeta.key, 'library_id')).get()?.value !==
        libraryId
      )
        fail('KNOWLEDGE_LIBRARY_ID_MISMATCH');
      const state = tx.select().from(c01State).get();
      if (!state) fail('C01_COMMITTED_STATE_REQUIRED');
      if (input.throughSequence <= state.checkpointSequence) return false;
      if (input.throughSequence > state.lastDeltaSequence) fail('C01_CHECKPOINT_SEQUENCE_INVALID');
      const captured = tx
        .select()
        .from(c01CommittedDeltas)
        .where(eq(c01CommittedDeltas.sequence, input.throughSequence))
        .get();
      if (!captured || !bytesEqual(captured.postStateVector, input.checkpointStateVector))
        fail('C01_CHECKPOINT_FRONTIER_INVALID');
      tx.update(c01State)
        .set({
          checkpointSequence: input.throughSequence,
          checkpointUpdate: Buffer.from(input.checkpointUpdate),
          checkpointStateVector: Buffer.from(input.checkpointStateVector),
        })
        .where(eq(c01State.singleton, 1))
        .run();
      tx.delete(c01CommittedDeltas)
        .where(lte(c01CommittedDeltas.sequence, input.throughSequence))
        .run();
      return true;
    },
    { behavior: 'immediate' },
  );
}
export function runCompleteC01Publication(
  database: DatabaseSync,
  input: { readonly publicationId: string; readonly commitSequence: number },
): boolean {
  if (
    typeof input?.publicationId !== 'string' ||
    !Number.isSafeInteger(input.commitSequence) ||
    input.commitSequence < 0
  )
    fail('C01_PUBLICATION_COMPLETION_INVALID');
  return (
    drizzle({ client: database })
      .delete(c01Outbox)
      .where(
        and(
          eq(c01Outbox.publicationId, input.publicationId),
          eq(c01Outbox.commitSequence, input.commitSequence),
        ),
      )
      .run().changes === 1
  );
}

const pairKey = (pair: { leftItemId: string; rightItemId: string }) =>
  JSON.stringify([pair.leftItemId, pair.rightItemId]);
const mountKey = (mount: { spaceId: string; sourceId: string; relativeScopeKey: string }) =>
  JSON.stringify([mount.spaceId, mount.sourceId, mount.relativeScopeKey]);
const exclusionKey = (value: {
  spaceId: string;
  sourceId: string;
  mountRelativeScopeKey: string;
  excludedRelativeScopeKey: string;
}) =>
  JSON.stringify([
    value.spaceId,
    value.sourceId,
    value.mountRelativeScopeKey,
    value.excludedRelativeScopeKey,
  ]);

function writeDomain(
  tx: ProductTransaction,
  next: ProductSourceDomainSnapshot,
  scope: ReturnType<typeof productSourceDomainReadScope> = 'FULL',
  operations: readonly ProductSourceDomainOperation[] = [],
  retiredWaveforms?: WaveformCacheVersion[],
): void {
  if (scope === 'FILE_FIELDS') {
    const patches = operations.filter((operation) => operation.kind === 'PATCH_FILE_FIELDS');
    writeAuthoredFileFields(
      tx as unknown as NodeSQLiteDatabase,
      next.authoredFileFields,
      patches.map((operation) => operation.target),
      new Set(
        patches.flatMap((operation) =>
          Object.keys(operation.fields).map((field) => fileFieldKey(operation.target, field)),
        ),
      ),
    );
    return;
  }
  // The admitted result is authoritative; existing rows are only the transaction's diff baseline.
  // This also converges pre-activation projections whose domain profile fields are incomplete.
  const previous = {
    sources:
      scope === 'SPACE_NAMES' ? [] : tx.select(sourceDomainColumns).from(knowledgeSources).all(),
    items:
      scope === 'SPACE_NAMES'
        ? []
        : tx
            .select({
              itemId: knowledgeItems.itemId,
              sourceId: knowledgeItems.sourceId,
              relativeLocatorKey: knowledgeItems.relativeLocatorKey,
            })
            .from(knowledgeItems)
            .where(
              scope === 'ITEM_REGISTRATION'
                ? inArray(
                    knowledgeItems.itemId,
                    next.items.map((item) => item.itemId),
                  )
                : undefined,
            )
            .all(),
    spaces: scope === 'ITEM_REGISTRATION' ? [] : tx.select().from(contentSpaces).all(),
    mounts: scope !== 'FULL' ? [] : tx.select().from(spaceMounts).all(),
    exclusions: scope !== 'FULL' ? [] : tx.select().from(spaceMountExclusions).all(),
    relatedItemPairs: scope !== 'FULL' ? [] : tx.select().from(relatedItemPairs).all(),
  };
  const sourceIds = new Set(next.sources.map((source) => source.sourceId));
  const itemIds = new Set(next.items.map((item) => item.itemId));
  const spaceIds = new Set(next.spaces.map((space) => space.spaceId));
  const priorItems = new Map(previous.items.map((item) => [item.itemId, item]));
  const priorSources = new Map(previous.sources.map((source) => [source.sourceId, source]));
  const priorSpaces = new Map(previous.spaces.map((space) => [space.spaceId, space]));
  const nextSpaces = new Map(next.spaces.map((space) => [space.spaceId as string, space]));
  const nextPairs = new Set(next.relatedItemPairs.map(pairKey));
  const nextMounts = new Set(next.mounts.map(mountKey));
  const nextExclusions = new Set(next.exclusions.map(exclusionKey));
  const priorPairs = new Set(previous.relatedItemPairs.map(pairKey));
  const priorMounts = new Set(previous.mounts.map(mountKey));
  const priorExclusions = new Set(previous.exclusions.map(exclusionKey));
  // Delete only identities excluded by the admitted Domain result, never by physical absence.
  for (const pair of previous.relatedItemPairs)
    if (!nextPairs.has(pairKey(pair)))
      tx.delete(relatedItemPairs)
        .where(
          and(
            eq(relatedItemPairs.leftItemId, pair.leftItemId),
            eq(relatedItemPairs.rightItemId, pair.rightItemId),
          ),
        )
        .run();
  const retiredItems = previous.items
    .filter(
      (item) => !itemIds.has(item.itemId as ProductSourceDomainSnapshot['items'][number]['itemId']),
    )
    .map((item) => item.itemId);
  if (retiredItems.length) {
    const retired = JSON.stringify(retiredItems);
    if (retiredWaveforms) {
      const removed = tx
        .select({ itemId: knowledgeItems.itemId, ...folderFileLocationColumns })
        .from(knowledgeItems)
        .innerJoin(
          sourceMaterialization,
          eq(sourceMaterialization.sourceId, knowledgeItems.sourceId),
        )
        .where(
          and(
            eq(sourceMaterialization.folderActivityBaselined, true),
            eq(knowledgeItems.presence, 'PRESENT'),
            sql`${knowledgeItems.itemId} IN (SELECT value FROM json_each(${retired}))`,
          ),
        )
        .all();
      writeFolderFileChanges(
        tx,
        removed.map((before) => ({ itemId: before.itemId, before })),
      );
      const audio = tx
        .select({ record: itemMedia.coverDerivationJson })
        .from(itemMedia)
        .where(
          and(
            eq(itemMedia.mediaKind, 'AUDIO'),
            sql`${itemMedia.itemId} IN (SELECT value FROM json_each(${retired}))`,
          ),
        )
        .all();
      for (const { record } of audio) {
        const version = readWaveformCacheVersion(record);
        if (version) retiredWaveforms.push(version);
      }
    }
    const details = tx
      .select({ id: itemDetails.id })
      .from(itemDetails)
      .where(
        and(
          isNull(itemDetails.listId),
          sql`${itemDetails.bodyFileItemId} IN (SELECT value FROM json_each(${retired}))`,
        ),
      );
    tx.delete(ikuKanbanActivity).where(inArray(ikuKanbanActivity.cardId, details)).run();
    tx.delete(itemDetails).where(inArray(itemDetails.id, details)).run();
    retainRetiredFolderReferenceFacts(tx, retired);
    tx.delete(knowledgeItems)
      .where(sql`${knowledgeItems.itemId} IN (SELECT value FROM json_each(${retired}))`)
      .run();
  }
  for (const source of previous.sources)
    if (!sourceIds.has(source.sourceId as SourceId)) {
      tx.insert(sourceRetirements)
        .values({ sourceId: source.sourceId, targetKind: source.targetKind })
        .onConflictDoNothing()
        .run();
      tx.update(knowledgeSources)
        .set({ parentSourceId: null })
        .where(eq(knowledgeSources.parentSourceId, source.sourceId))
        .run();
      tx.delete(knowledgeSources).where(eq(knowledgeSources.sourceId, source.sourceId)).run();
    }
  for (const source of next.sources) {
    const prior = priorSources.get(source.sourceId);
    if (
      prior &&
      prior.targetKind === source.targetKind &&
      prior.bindingKind === source.bindingKind &&
      prior.vaultLocator === (source.vaultLocator ?? null) &&
      prior.externalLocator === (source.externalLocator ?? null)
    )
      continue;
    if (
      !prior &&
      tx
        .select()
        .from(sourceRetirements)
        .where(eq(sourceRetirements.sourceId, source.sourceId))
        .get()
    )
      fail('PRODUCT_SOURCE_RETIRED_ID_REUSE');
    tx.insert(knowledgeSources)
      .values({
        sourceId: source.sourceId,
        targetKind: source.targetKind,
        bindingKind: source.bindingKind,
        vaultLocator: source.vaultLocator ?? null,
        externalLocator: source.externalLocator ?? null,
        availability: 'UNBOUND',
      })
      .onConflictDoUpdate({
        target: knowledgeSources.sourceId,
        set: {
          targetKind: source.targetKind,
          bindingKind: source.bindingKind,
          vaultLocator: source.vaultLocator ?? null,
          externalLocator: source.externalLocator ?? null,
        },
      })
      .run();
  }
  for (const source of next.sources)
    if (priorSources.get(source.sourceId)?.parentSourceId !== source.parentSourceId)
      tx.update(knowledgeSources)
        .set({ parentSourceId: source.parentSourceId })
        .where(eq(knowledgeSources.sourceId, source.sourceId))
        .run();
  for (const item of next.items) {
    const prior = priorItems.get(item.itemId);
    if (
      prior &&
      (prior.sourceId !== item.sourceId || prior.relativeLocatorKey !== item.relativeLocatorKey)
    ) {
      tx.update(knowledgeItems)
        .set({
          sourceId: item.sourceId,
          relativeLocator: item.relativeLocatorKey,
          relativeLocatorKey: item.relativeLocatorKey,
          fileNameKey: markdownFileNameKey(item.relativeLocatorKey),
          presence: 'UNKNOWN',
        })
        .where(eq(knowledgeItems.itemId, item.itemId))
        .run();
    } else if (!prior)
      tx.insert(knowledgeItems)
        .values({
          ...item,
          relativeLocator: item.relativeLocatorKey,
          fileNameKey: markdownFileNameKey(item.relativeLocatorKey),
          presence: 'UNKNOWN',
          assetKind: 'OTHER_FILE',
          metadataState: 'NONE',
          lastSeenRevision: 1,
        })
        .onConflictDoNothing()
        .run();
  }
  // Clear unique name keys inside this transaction to permit validated remote rename permutations.
  for (const space of previous.spaces) {
    if (!spaceIds.has(space.spaceId as ProductSourceDomainSnapshot['spaces'][number]['spaceId']))
      tx.delete(contentSpaces).where(eq(contentSpaces.spaceId, space.spaceId)).run();
    else if (nextSpaces.get(space.spaceId)?.name !== space.name)
      tx.update(contentSpaces)
        .set({ nameKey: null })
        .where(eq(contentSpaces.spaceId, space.spaceId))
        .run();
  }
  // Preserve the admitted C01 ordering, including remote insertion/rename convergence.
  for (const [index, space] of next.spaces.entries()) {
    const creationOrder = index + 1;
    const prior = priorSpaces.get(space.spaceId);
    if (
      prior?.name === space.name &&
      prior.logoRef === (space.logoRef ?? null) &&
      prior.creationOrder === creationOrder
    )
      continue;
    tx.insert(contentSpaces)
      .values({
        spaceId: space.spaceId,
        name: space.name,
        nameKey: normalizeSpaceName(space.name).comparisonKey,
        logoRef: space.logoRef ?? null,
        creationOrder,
      })
      .onConflictDoUpdate({
        target: contentSpaces.spaceId,
        set: {
          name: space.name,
          nameKey: normalizeSpaceName(space.name).comparisonKey,
          logoRef: space.logoRef ?? null,
          creationOrder,
        },
      })
      .run();
  }
  for (const mount of previous.mounts)
    if (!nextMounts.has(mountKey(mount)))
      tx.delete(spaceMounts)
        .where(
          and(
            eq(spaceMounts.spaceId, mount.spaceId),
            eq(spaceMounts.sourceId, mount.sourceId),
            eq(spaceMounts.relativeScopeKey, mount.relativeScopeKey),
          ),
        )
        .run();
  for (const mount of next.mounts)
    if (!priorMounts.has(mountKey(mount))) tx.insert(spaceMounts).values(mount).run();
  for (const exclusion of previous.exclusions)
    if (!nextExclusions.has(exclusionKey(exclusion)))
      tx.delete(spaceMountExclusions)
        .where(
          and(
            eq(spaceMountExclusions.spaceId, exclusion.spaceId),
            eq(spaceMountExclusions.sourceId, exclusion.sourceId),
            eq(spaceMountExclusions.mountRelativeScopeKey, exclusion.mountRelativeScopeKey),
            eq(spaceMountExclusions.excludedRelativeScopeKey, exclusion.excludedRelativeScopeKey),
          ),
        )
        .run();
  for (const exclusion of next.exclusions)
    if (!priorExclusions.has(exclusionKey(exclusion)))
      tx.insert(spaceMountExclusions).values(exclusion).run();
  for (const pair of next.relatedItemPairs)
    if (!priorPairs.has(pairKey(pair))) tx.insert(relatedItemPairs).values(pair).run();
  if (scope === 'FULL')
    writeAuthoredFileFields(tx as unknown as NodeSQLiteDatabase, next.authoredFileFields);
}

function patchTrash(
  tx: ProductTransaction,
  patch: NonNullable<KnowledgeMutationRequest['devicePatch']>['trash'],
): void {
  if (!patch) return;
  const current = tx.select().from(devicePendingTrash).get();
  if (patch.kind === 'PREPARE') {
    if (current || patch.pending.phase !== 'PREPARED')
      fail('PRODUCT_PENDING_TRASH_ALREADY_PENDING');
    const pending = parsePendingTrashCleanup(patch.pending);
    tx.insert(devicePendingTrash)
      .values({
        singleton: 1,
        operationId: pending.operationId,
        targetBindingKind: pending.targetBindingKind,
        targetCanonicalLocator: pending.targetCanonicalLocator,
        nativeAbsolutePath: pending.nativeAbsolutePath,
        targetJson: JSON.stringify(pending.target),
        affectedSourceIdsJson: JSON.stringify(pending.affectedSourceIds),
        retirementOperationsJson: JSON.stringify(
          pending.retirementOperations.map(parseProductSourceDomainOperation),
        ),
        phase: pending.phase,
      })
      .run();
    return;
  }
  if (!current || current.operationId !== patch.operationId)
    fail('PRODUCT_PENDING_TRASH_OPERATION_MISMATCH');
  if (patch.kind === 'CLEAR') {
    tx.delete(devicePendingTrash)
      .where(eq(devicePendingTrash.operationId, patch.operationId))
      .run();
    return;
  }
  if (current.phase === 'FINALIZED') return;
  if (patch.kind === 'FINALIZE' && current.phase !== 'TRASH_CONFIRMED')
    fail('PRODUCT_PENDING_TRASH_CONFIRMATION_REQUIRED');
  tx.update(devicePendingTrash)
    .set({ phase: patch.kind === 'CONFIRM' ? 'TRASH_CONFIRMED' : 'FINALIZED' })
    .where(eq(devicePendingTrash.operationId, patch.operationId))
    .run();
}

export function runKnowledgeMutation(
  database: DatabaseSync,
  input: KnowledgeMutationRequest,
): KnowledgeMutationResult {
  const libraryId = parseLibraryId(input?.libraryId);
  if (!Array.isArray(input.domainOperations) || !Array.isArray(input.materializationBatches))
    fail('PRODUCT_MUTATION_INVALID');
  const operations = input.domainOperations.map(parseProductSourceDomainOperation);
  const batches = input.materializationBatches.map(validateKnowledgeMaterializationBatch);
  const replication = input.c01;
  if (!replication || !['NONE', 'LOCAL', 'REMOTE'].includes(replication.mode))
    fail('PRODUCT_C01_MUTATION_MODE_INVALID');
  const receipts = (replication.receivedArtifacts ?? []).map(parsePortableArtifactReceipt);
  if (replication.mode === 'NONE' && operations.length)
    fail('PRODUCT_REPLICATED_MUTATION_REQUIRES_C01');
  if (
    replication.mode === 'REMOTE' &&
    (input.devicePatch || operations.length || input.attachmentBinding)
  )
    fail('PRODUCT_REMOTE_LOCAL_AUTHORITY_FORBIDDEN');
  return drizzle({ client: database }).transaction(
    (tx) => {
      if (
        tx.select().from(knowledgeMeta).where(eq(knowledgeMeta.key, 'library_id')).get()?.value !==
        libraryId
      )
        fail('KNOWLEDGE_LIBRARY_ID_MISMATCH');
      const state = tx
        .select({
          frontierStateVector: c01State.frontierStateVector,
          lastDeltaSequence: c01State.lastDeltaSequence,
        })
        .from(c01State)
        .get();
      if (replication.mode !== 'NONE') {
        if (
          !(replication.baseStateVector instanceof Uint8Array) ||
          !(replication.postStateVector instanceof Uint8Array) ||
          !(replication.rawUpdate instanceof Uint8Array)
        )
          fail('PRODUCT_C01_UPDATE_INVALID');
        if (
          state
            ? replication.baseCommitSequence !== state.lastDeltaSequence ||
              !bytesEqual(state.frontierStateVector, replication.baseStateVector)
            : !replication.initialize || replication.baseCommitSequence !== null
        )
          fail('PRODUCT_C01_FRONTIER_STALE');
        if (state && replication.initialize) fail('PRODUCT_C01_ALREADY_ACTIVATED');
      }
      if (receipts.length) {
        if (replication.baseCommitSequence !== (state?.lastDeltaSequence ?? null))
          fail('PRODUCT_C01_FRONTIER_STALE');
        for (const receipt of receipts)
          tx.insert(c01ReceivedArtifacts)
            .values(receipt)
            .onConflictDoUpdate({
              target: [
                c01ReceivedArtifacts.epoch,
                c01ReceivedArtifacts.writerId,
                c01ReceivedArtifacts.artifactHash,
              ],
              set: { fileStamp: receipt.fileStamp, isFull: receipt.isFull },
            })
            .run();
        if (
          replication.mode === 'NONE' &&
          !operations.length &&
          !batches.length &&
          !input.devicePatch &&
          !input.sourcePositions &&
          !input.attachmentBinding
        ) {
          requireCommittedDomain(database);
          return {
            commitSequence: state!.lastDeltaSequence,
            materializations: [],
            retiredItemSources: [],
          };
        }
      }
      if (input.attachmentBinding) {
        const expected = readAttachmentBindingOperations(
          tx as unknown as NodeSQLiteDatabase,
          input.attachmentBinding,
        );
        if (
          !isDeepStrictEqual(
            operations.filter((operation) => operation.kind === 'MOVE_DIRECTORY_FIELDS'),
            expected,
          )
        )
          fail('PRODUCT_ATTACHMENT_BINDING_STALE');
        runIkuKanbanAttachment(
          database,
          { action: 'bind', attachment: input.attachmentBinding },
          tx,
        );
      }
      for (const batch of batches) {
        if (
          batch.libraryId !== libraryId ||
          (tx
            .select()
            .from(sourceMaterialization)
            .where(eq(sourceMaterialization.sourceId, batch.source.sourceId))
            .get()?.revision ?? 0) !== batch.expectedBaseRevision
        )
          fail('PRODUCT_SOURCE_REVISION_STALE');
        for (const item of batch.items)
          if (item.expectedProductLocation) {
            const row = tx
              .select()
              .from(knowledgeItems)
              .where(eq(knowledgeItems.itemId, item.itemId))
              .get();
            if (
              !row ||
              row.sourceId !== item.expectedProductLocation.sourceId ||
              row.relativeLocatorKey !== item.expectedProductLocation.relativeLocatorKey ||
              row.presence !== item.expectedProductLocation.presence ||
              (item.expectedProductLocation.lastSeenRevision !== undefined &&
                row.lastSeenRevision !== item.expectedProductLocation.lastSeenRevision)
            )
              fail('PRODUCT_ITEM_LOCATION_STALE');
          }
      }
      if (
        replication.mode === 'NONE' &&
        operations.length === 0 &&
        batches.length > 0 &&
        !input.sourcePositions &&
        !input.devicePatch?.trash
      ) {
        requireCommittedDomain(database);
        const sourceIds = new Set([
          ...batches.map((batch) => batch.source.sourceId),
          ...(input.devicePatch?.sources ?? []).map((source) => source.sourceId),
        ]);
        const sources = new Map(
          tx
            .select()
            .from(knowledgeSources)
            .where(inArray(knowledgeSources.sourceId, [...sourceIds]))
            .all()
            .map((source) => [source.sourceId, source]),
        );
        for (const batch of batches) {
          const source = sources.get(batch.source.sourceId);
          if (!source) fail('PRODUCT_UNREGISTERED_SOURCE');
          if (
            batch.source.targetKind !== undefined &&
            source.targetKind !== batch.source.targetKind
          )
            fail('PRODUCT_MATERIALIZATION_DOMAIN_MISMATCH');
          for (const item of batch.items) {
            const canonical = tx
              .select({
                sourceId: knowledgeItems.sourceId,
                relativeLocatorKey: knowledgeItems.relativeLocatorKey,
              })
              .from(knowledgeItems)
              .where(eq(knowledgeItems.itemId, item.itemId))
              .get();
            if (
              !canonical ||
              canonical.sourceId !== source.sourceId ||
              canonical.relativeLocatorKey !== item.relativeLocatorKey
            )
              fail('PRODUCT_MATERIALIZATION_DOMAIN_MISMATCH');
          }
        }
        writeDeviceSourcePatches(tx, input.devicePatch, batches, new Set(sources.keys()));
        const materializations = batches.map((batch) => {
          const result = runKnowledgeMaterializationOperation(
            database,
            {
              ...batch,
              items: batch.items.map(({ expectedProductLocation: _expected, ...item }) => item),
              source: {
                ...batch.source,
                targetKind: parseProductSourceTargetKind(
                  sources.get(batch.source.sourceId)!.targetKind,
                ),
              },
            },
            tx,
          );
          if (result.status !== 'COMMITTED') fail('PRODUCT_MATERIALIZATION_STALE');
          return result;
        });
        return {
          commitSequence: state?.lastDeltaSequence ?? 0,
          materializations,
          retiredItemSources: [],
        };
      }
      let scope =
        replication.mode === 'LOCAL' &&
        !replication.initialize &&
        !input.devicePatch?.trash &&
        !input.sourcePositions
          ? productSourceDomainReadScope(operations)
          : 'FULL';
      if (
        (scope === 'SPACE_NAMES' || scope === 'FILE_FIELDS') &&
        (input.devicePatch || batches.length)
      )
        scope = 'FULL';
      if (scope === 'ITEM_REGISTRATION') {
        const itemIds = new Set(
          operations.flatMap((operation) =>
            operation.kind === 'REGISTER_ITEM' ? [operation.itemId] : [],
          ),
        );
        if (batches.some((batch) => batch.items.some((item) => !itemIds.has(item.itemId))))
          scope = 'FULL';
      }
      // An observation updates only the derived mount projection, never portable items or fields.
      const positionsOnly =
        input.sourcePositions !== undefined &&
        replication.mode === 'NONE' &&
        operations.length === 0 &&
        batches.length === 0 &&
        !input.devicePatch &&
        !input.attachmentBinding;
      const priorItemRows =
        positionsOnly || scope !== 'FULL'
          ? []
          : tx
              .select({ itemId: knowledgeItems.itemId, sourceId: knowledgeItems.sourceId })
              .from(knowledgeItems)
              .all();
      const retiredWaveforms: WaveformCacheVersion[] = [];
      let next: ProductSourceDomainSnapshot;
      let movedFrom: ReadonlyMap<string, FolderFileLocation> | undefined;
      if (replication.mode !== 'NONE' && replication.initialize) {
        next = validateProductSourceDomainSnapshot(replication.initialize.snapshot);
        writeDomain(tx, next);
      } else {
        const previous = runReadDomainSnapshot(
          database,
          positionsOnly ? 'MOUNT_TOPOLOGY' : scope,
          operations,
        );
        next =
          replication.mode === 'REMOTE'
            ? validateProductSourceDomainSnapshot(replication.remoteSnapshot)
            : positionsOnly
              ? previous
              : applyProductSourceDomainOperations(previous, operations);
        if (replication.mode !== 'NONE') {
          const moves = operations.filter((operation) => operation.kind === 'SET_ITEM_LOCATION');
          if (moves.length && batches.length) {
            const observedMoves = new Set(
              batches.flatMap((batch) =>
                batch.source.availability === 'AVAILABLE'
                  ? batch.items
                      .filter((item) => item.presence === 'PRESENT')
                      .map((item) => item.itemId)
                  : [],
              ),
            );
            const movedIds = moves
              .map((operation) => operation.itemId)
              .filter((itemId) => observedMoves.has(itemId));
            if (movedIds.length) {
              movedFrom = new Map(
                tx
                  .select({ itemId: knowledgeItems.itemId, ...folderFileLocationColumns })
                  .from(knowledgeItems)
                  .innerJoin(
                    sourceMaterialization,
                    eq(sourceMaterialization.sourceId, knowledgeItems.sourceId),
                  )
                  .where(
                    and(
                      eq(sourceMaterialization.folderActivityBaselined, true),
                      eq(knowledgeItems.presence, 'PRESENT'),
                      sql`${knowledgeItems.itemId} IN (SELECT value FROM json_each(${JSON.stringify(movedIds)}))`,
                    ),
                  )
                  .all()
                  .map((row) => [row.itemId, row]),
              );
            }
          }
          writeDomain(
            tx,
            next,
            scope,
            operations,
            input.devicePatch?.trash?.kind === 'FINALIZE' ? retiredWaveforms : undefined,
          );
        }
      }
      const canonicalSources = new Map(next.sources.map((source) => [source.sourceId, source]));
      const canonicalItems = new Map(next.items.map((item) => [item.itemId, item]));
      for (const batch of batches) {
        const source = canonicalSources.get(batch.source.sourceId);
        if (!source) fail('PRODUCT_UNREGISTERED_SOURCE');
        if (batch.source.targetKind !== undefined && source.targetKind !== batch.source.targetKind)
          fail('PRODUCT_MATERIALIZATION_DOMAIN_MISMATCH');
        for (const item of batch.items) {
          const canonical = canonicalItems.get(item.itemId);
          if (
            !canonical ||
            canonical.sourceId !== batch.source.sourceId ||
            canonical.relativeLocatorKey !== item.relativeLocatorKey
          )
            fail('PRODUCT_MATERIALIZATION_DOMAIN_MISMATCH');
        }
      }
      const bindingChangedSourceIds = writeDeviceSourcePatches(
        tx,
        input.devicePatch,
        batches,
        new Set(canonicalSources.keys()),
      );
      patchTrash(tx, input.devicePatch?.trash);
      const materializations = batches.map((batch) => {
        const result = runKnowledgeMaterializationOperation(
          database,
          {
            ...batch,
            items: batch.items.map(({ expectedProductLocation: _expected, ...item }) => item),
            source: {
              ...batch.source,
              targetKind: canonicalSources.get(batch.source.sourceId)!.targetKind,
            },
          },
          tx,
          movedFrom,
        );
        if (result.status !== 'COMMITTED') fail('PRODUCT_MATERIALIZATION_STALE');
        return result;
      });
      const survivingItemIds = new Set(next.items.map((item) => item.itemId as string));
      const retiredItemSources = [
        ...new Set(
          priorItemRows
            .filter((item) => !survivingItemIds.has(item.itemId))
            .map((item) => item.sourceId),
        ),
      ].flatMap((sourceId) => {
        const row = tx
          .select()
          .from(sourceMaterialization)
          .where(eq(sourceMaterialization.sourceId, sourceId))
          .get();
        if (!row) return [];
        const committedRevision = row.revision + 1;
        tx.update(sourceMaterialization)
          .set({ revision: committedRevision })
          .where(eq(sourceMaterialization.sourceId, sourceId))
          .run();
        return [{ sourceId: parseSourceId(sourceId), committedRevision }];
      });
      let projection: KnowledgeMutationResult['projection'];
      if (scope === 'FULL') {
        const positions = mergeKnowledgeSourcePositions(
          next,
          parseKnowledgeSourcePositions(
            tx
              .select({ value: knowledgeMeta.value })
              .from(knowledgeMeta)
              .where(eq(knowledgeMeta.key, SPACE_MOUNT_POSITIONS_META_KEY))
              .get()?.value,
          ),
          input.sourcePositions,
        );
        const fingerprint = knowledgeSpaceMountProjectionSemanticFingerprint(next, positions);
        const currentFingerprint = tx
          .select()
          .from(knowledgeMeta)
          .where(eq(knowledgeMeta.key, 'space_mount_projection_fingerprint'))
          .get()?.value;
        projection =
          currentFingerprint === fingerprint
            ? undefined
            : runKnowledgeSpaceMountProjectionReconcileOperation(
                database,
                {
                  libraryId,
                  snapshot: next,
                  ...(input.sourcePositions ? { positions: input.sourcePositions } : {}),
                  expectedProjectionRevision: Number(
                    tx
                      .select()
                      .from(knowledgeMeta)
                      .where(eq(knowledgeMeta.key, 'space_mount_projection_revision'))
                      .get()?.value ?? 0,
                  ),
                },
                tx,
              );
      }
      let sequence = state?.lastDeltaSequence ?? 0;
      if (replication.mode !== 'NONE') {
        if (replication.initialize) {
          tx.insert(c01State)
            .values({
              singleton: 1,
              writerId: replication.initialize.writerId,
              transportEpoch: 4,
              productSourceSchema: 6,
              checkpointUpdate: Buffer.from(replication.initialize.checkpointUpdate),
              checkpointStateVector: Buffer.from(replication.postStateVector),
              frontierStateVector: Buffer.from(replication.postStateVector),
              checkpointSequence: 0,
              lastDeltaSequence: 0,
            })
            .run();
          tx.insert(knowledgeMeta)
            .values({ key: 'main_first_continuation', value: 'COMPLETE' })
            .onConflictDoUpdate({ target: knowledgeMeta.key, set: { value: 'COMPLETE' } })
            .run();
        } else {
          sequence += 1;
          tx.insert(c01CommittedDeltas)
            .values({
              sequence,
              origin: replication.mode,
              baseStateVector: Buffer.from(replication.baseStateVector),
              postStateVector: Buffer.from(replication.postStateVector),
              rawUpdate: Buffer.from(replication.rawUpdate),
            })
            .run();
          tx.update(c01State)
            .set({
              frontierStateVector: Buffer.from(replication.postStateVector),
              lastDeltaSequence: sequence,
            })
            .where(eq(c01State.singleton, 1))
            .run();
        }
        for (const retired of replication.initialize?.retiredSources ??
          replication.retiredSources ??
          []) {
          if (next.sources.some((source) => source.sourceId === retired.sourceId))
            fail('PRODUCT_RETIREMENT_ACTIVE_SOURCE_CONFLICT');
          tx.insert(sourceRetirements).values(retired).onConflictDoNothing().run();
        }
        for (const artifact of replication.exactOutboxArtifacts) {
          const hash = createHash('sha256').update(artifact.artifactBytes).digest('hex');
          if (
            artifact.transportEpoch !== 4 ||
            artifact.artifactHash !== hash ||
            artifact.publicationId !== `${artifact.artifactKind}:4:${hash}`
          )
            fail('C01_OUTBOX_ARTIFACT_INVALID');
          tx.insert(c01Outbox)
            .values({
              ...artifact,
              commitSequence: sequence,
              artifactBytes: Buffer.from(artifact.artifactBytes),
            })
            .onConflictDoNothing()
            .run();
        }
      }
      return {
        commitSequence: sequence,
        materializations,
        retiredItemSources,
        ...(bindingChangedSourceIds.length ? { bindingChangedSourceIds } : {}),
        ...(retiredWaveforms.length ? { retiredWaveforms } : {}),
        ...(projection ? { projection } : {}),
      };
    },
    { behavior: 'immediate' },
  );
}
