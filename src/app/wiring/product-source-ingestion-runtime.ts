import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  isExplicitMarkdownLocalTarget,
  markdownLocalTargetName,
} from '@/data/markdown/markdown-local-file-url';
import {
  hasHiddenPathSegment,
  hiddenSourceRoot,
  physicalPathDepth,
  physicalPathKey,
  filesystemRelation,
} from '@/core/sources/physical-path';
import {
  fileFieldKey,
  parseFileFieldTarget,
  parseFileFieldsPatch,
  type FileFieldActions,
  type FileFields,
  type FileFieldTarget,
} from '@/core/items/file-fields-contract';
import {
  knowledgeQueryContentRequirement,
  type KnowledgeQuery,
  type ProductSourceLinkObservationScope,
} from '@/core/knowledge/query-contract';
/**
 * OWNER CONTRACT — App Product Source ingestion composition Owner.
 * Owns: same-Host-process per-Library Writer ownership, source registration sequencing,
 * recovery-before-admission, per-source single-flight/coalesce, one Main domain/materialization/
 * device/C01 commit -> eligible post-commit handoff ordering, and disposal.
 * Accepted commands/observation continuations and Search handoffs drain before dependent cleanup;
 * closing fences new consumers, not accepted Main writes. Search indexing never gates Main success.
 * Observation/catch-up requests carry the existing session AbortSignal through coalesce and
 * acquisition admission. Explicit commands supersede queued background hints and survive View close.
 * Folder-add success ends at committed topology; its Source catch-up uses the observation session.
 * Rebuildable metadata-cover work uses this same Main writer lease/lane, independently of Source
 * coalesce maps. Durable pending/version stays in Product; D02 owns syntax; View owns publication.
 * Does not own: Host APIs, DatabasePort/Worker lifecycle, filesystem/Yjs/SQL implementations,
 * Source/Item parsers, Search, durable queues/journals, cross-process locking, or Source-management UI.
 * @hard-rule Source lifecycle wiring reuses the existing writer/observation and Main interface;
 * consumers must not add position watchers, writers, or queues. New Host facts extend host capabilities.
 */
import PQueuePackage from 'p-queue';
import { waitForCoverQueueCapacity } from '@/sources/media';
import { ikuKanbanWebUrlKey } from '@/core/1ku-kanban/card-values';
import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
import type { DatabasePort } from '@/core/database/database-port';
import type { KnowledgeItemReference } from '@/core/knowledge/knowledge-item-reference';
import {
  MAX_KNOWLEDGE_QUERY_LIMIT,
  type KnowledgeItemDisplayLocation,
} from '@/core/knowledge/query-contract';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import type { LibraryId } from '@/core/knowledge/library-id';
import type {
  KnowledgeSourceBindingSnapshot,
  MaterializationScopeResult,
} from '@/core/knowledge/materialization-contract';
import {
  SOURCE_ACQUISITION_PAGE_LIMIT,
  sameKnowledgeSourceBinding,
} from '@/core/knowledge/materialization-contract';
import type {
  ProductPhysicalSource,
  ProductSourceDomainSnapshot,
  ProductRelativeScopeKey,
  ProductSourceDomainOperation,
  ProductSourcePathComparison,
  ProductSourceRegistrationBindingInput,
  ResolvedProductSourceRegistrationBinding,
  ProductTargetRecovery,
  ProductRecoverySource,
  ProductTargetActions,
  ProductPhysicalDeleteTarget,
  ProductPhysicalDeletePreview,
  ProductSourceActivitySnapshot,
  PendingTrashCleanup,
  ProductDeviceSourceState,
  ProductSourcePositionMapping,
} from '@/core/knowledge/product-source-contract';
import {
  applyProductSourceDomainOperations,
  isProductSourceDescendantOf,
  type ProductSourceTargetKind,
} from '@/core/knowledge/product-source-contract';
import {
  createContentSpaceId,
  createSourceId,
  parseContentSpaceId,
  parseSourceId,
  type AssetKind,
  type ContentSpaceId,
  type SourceId,
} from '@/core/knowledge/product-model';
import {
  parseRelativeLocatorKey,
  parseFileLocatorKey,
  relativeLocatorContains,
  relativeLocatorRelativeTo,
  parseRelativeLocatorScopeKey,
  relativeLocatorScopeContains,
  type RelativeLocatorKey,
  type RelativeLocatorScopeKey,
} from '@/core/sources/relative-locator-key';
import type { ProductWorkerBridge } from '@/data/knowledge/product-worker-bridge';
import {
  METADATA_COVER_BATCH_CHARACTERS,
  METADATA_COVER_ID_WINDOW,
  type MetadataCoverCandidateCommitRequest,
} from '@/data/knowledge/metadata-cover-candidate-contract';
import {
  admitProductFileRegistration,
  admitProductSourceCandidate,
  admitProductSourceLayout,
  admitProductSourceRegistration,
  admitProductItemRelink,
  admitProductSourceRebind,
  materializationBatchForAdmission,
  resolveProductFileRegistrationTarget,
  type ProductSourceAcquisitionOutcome,
  type ProductSourceAcquisitionCandidate,
} from '@/data/knowledge/product-source-admission';
import { projectCommittedProductItemFacts } from '@/data/knowledge/product-continuity-operation';
import type { CommittedProductContinuitySnapshot } from '@/data/knowledge/product-continuity-operation';
import {
  ProductSourceC01Runtime,
  type ProductSourceC01Transport,
} from '@/data/knowledge/portable/product-source-c01-runtime';
import type { KnowledgeMutationRequest } from '@/data/knowledge/product-commit-operation';
import type {
  MediaCoverCommitRequest,
  MediaCoverCommitResult,
  WaveformCacheVersion,
} from '@/data/knowledge/media-cover-derivation-contract';
import { knowledgeSourcePositionFingerprint } from '@/data/knowledge/space-mount-projection';
import { initializePortableKnowledgeRuntime } from '@/data/knowledge/portable/portable-knowledge-runtime';
import { createRelatedItemRuntime } from './related-item-runtime';

const PQueue =
  (PQueuePackage as unknown as { readonly default?: typeof PQueuePackage }).default ??
  PQueuePackage;

export interface ProductSourceExternalObservationControl {
  replaceRoots(
    roots: Iterable<string>,
    options?: {
      readonly startTime?: number;
      readonly reconcileAddedRoots?: boolean;
      readonly files?: Iterable<string>;
      readonly missing?: Iterable<string>;
      readonly wakeOnlyRoots?: Iterable<string>;
    },
  ): Promise<void>;
  dispose(): void;
  waitForPendingLinks?(
    root: string,
    scopes: readonly ProductSourceLinkObservationScope[],
    targets: readonly string[],
    signal: AbortSignal,
  ): Promise<boolean>;
}

export type ProductSourceExternalObservationEvent =
  | { readonly kind: 'RECONCILE'; readonly root: string }
  | {
      readonly kind: 'EXACT';
      readonly root: string;
      readonly changedLocatorKeys: readonly RelativeLocatorKey[];
      readonly removedLocatorKeys: readonly RelativeLocatorKey[];
    };

type ExternalNavigationChanges =
  import('@/core/sources/vault-folder-snapshot').ExternalNavigationChanges;

export interface ProductSourceHostSourceInput {
  readonly source: ProductPhysicalSource;
  readonly devicePhysicalRoot?: string;
  /** Current device selection, kept distinct from its last canonical physical root. */
  readonly deviceLocator?: string;
}

/** Existing targets carry the physical root qualified by the Host, including on Windows. */
export type ProductSourceRuntimeRoute =
  | {
      readonly kind: 'VAULT_API';
      readonly rootRealPath: string;
      readonly currentVaultLocator: string;
    }
  | { readonly kind: 'EXTERNAL_FS'; readonly rootRealPath: string }
  | {
      readonly kind: 'UNAVAILABLE';
      readonly devicePhysicalRoot?: string;
      /** A registered External directory may be observed for reappearance, never acquired here. */
      readonly observationRoot?: string;
    };

export interface ProductSourceHostDeviceInput {
  readonly route?: ProductSourceRuntimeRoute;
  readonly stage?: import('@/core/knowledge/materialization-contract').MaterializationStage;
  readonly signal?: AbortSignal | undefined;
  /** Only watcher changes invalidate an otherwise unchanged file version. */
  readonly reliableChanges?: boolean;
  readonly readTrigger?: 'import' | 'reconcile' | 'interactive';
  /** DISCOVERY preparation only. The writer's final acquire omits this option. */
  readonly discovery?:
    | { readonly kind: 'ITEM_HINTS' }
    | { readonly kind: 'RECONCILE_EXISTING' }
    | {
        readonly kind: 'ENUMERATE_NEW';
        readonly readPresentLocators: (
          keys: readonly RelativeLocatorKey[],
        ) => Promise<readonly RelativeLocatorKey[]>;
        readonly readFilePrior: (
          key: RelativeLocatorKey,
        ) => Promise<ProductSourcePriorItemFact | undefined>;
        readonly onEnumeratedPage?: (
          items: readonly { readonly relativeLocatorKey: RelativeLocatorKey }[],
        ) => void;
      };
}

export type ProductSourceVaultObservationSourceInput =
  | {
      readonly sourceId: SourceId;
      readonly bindingKind: 'VAULT_RELATIVE';
      readonly vaultLocator: string;
      readonly targetKind?: ProductSourceTargetKind;
      readonly enabled: boolean;
    }
  | {
      readonly sourceId: SourceId;
      readonly bindingKind: 'EXTERNAL_ABSOLUTE';
      readonly externalDeviceLocator: string;
      readonly targetKind?: ProductSourceTargetKind;
    };

export interface ProductSourceVaultLayoutUpdate {
  readonly sourceId: SourceId;
  readonly vaultLocator: RelativeLocatorScopeKey;
  readonly devicePhysicalRoot: string;
  readonly comparisons: readonly ProductSourcePathComparison[];
}

export type ProductSourceVaultObservationEvent =
  | {
      readonly kind: 'FILE_AVAILABLE';
      readonly locator: RelativeLocatorKey;
      readonly physicalPath: string;
    }
  | {
      readonly kind: 'DIRTY';
      readonly sourceId: SourceId;
      readonly itemHints?: readonly ProductSourceItemAcquisitionHint[];
      readonly onCommit?: () => void;
    }
  | {
      readonly kind: 'SOURCE_LAYOUT_RENAMED';
      readonly updates: readonly ProductSourceVaultLayoutUpdate[];
      readonly trustedMove: {
        readonly oldPath: RelativeLocatorKey;
        readonly newPath: RelativeLocatorKey;
      };
      readonly fileMove?: {
        readonly previousSourceId: SourceId;
        readonly previousLocator: RelativeLocatorKey;
        readonly destination?: {
          readonly sourceId: SourceId;
          readonly locator: RelativeLocatorKey;
        };
      };
    };

export interface ProductSourceVaultObservationControl {
  replaceSources(sources: readonly ProductSourceVaultObservationSourceInput[]): Promise<void>;
  dispose(): void;
}

export interface ProductSourceHostCapabilities {
  /** Pure display coordinates from one qualified Source route; no per-item filesystem work. */
  projectItemDisplayLocation(
    route: ProductSourceRuntimeRoute,
    sourceTargetKind: ProductSourceTargetKind,
    relativeLocatorKey: string,
  ): KnowledgeItemDisplayLocation | null;
  /** Pure coordinate comparison of roots already qualified by resolveRuntimeRoute. */
  compareResolvedSourceRoots?(
    roots: readonly {
      readonly sourceId: SourceId;
      readonly targetKind: ProductSourceTargetKind;
      readonly rootRealPath: string;
    }[],
    owningSourceIds: readonly SourceId[],
  ): readonly ProductSourcePositionMapping[];
  resolveProductTarget(
    route: ProductSourceRuntimeRoute,
    targetKind: ProductSourceTargetKind,
    relativeLocatorKey?: string,
    signal?: AbortSignal,
  ): Promise<string | null>;
  resolveBodyAttachment?(
    origin: import('@/core/knowledge/query-contract').KnowledgeItemDisplayLocation,
    target: string,
    /** Vault locator repair uses only Obsidian's resolved internal link, relative to the Vault. */
    purpose?: 'cover' | 'vault-locator' | 'automatic',
    signal?: AbortSignal,
  ): Promise<string | null>;
  resolveBodyAttachmentLocation?(
    origin: KnowledgeItemDisplayLocation,
    target: string,
    signal: AbortSignal,
  ): Promise<KnowledgeItemDisplayLocation | null>;
  pickProductTarget(
    targetKind: ProductSourceTargetKind,
    oldPath?: string,
    signal?: AbortSignal,
    purpose?: 'asset' | 'export',
  ): Promise<string | null>;
  pickProductFiles?(multiple?: boolean): Promise<readonly string[]>;
  openProductTarget(path: string, intent?: 'open'): Promise<void>;
  resolveRegistration(
    input: ProductSourceRegistrationBindingInput,
    existing: readonly ProductSourceHostSourceInput[],
  ): Promise<ResolvedProductSourceRegistrationBinding>;
  createRouteBatch?(): ProductSourceHostCapabilities['resolveRuntimeRoute'];
  resolveRuntimeRoute(
    devicePhysicalRoot: string | undefined,
    targetKind?: ProductSourceTargetKind,
    source?: ProductPhysicalSource,
  ): Promise<ProductSourceRuntimeRoute>;
  acquire(
    source: ProductPhysicalSource,
    device: ProductSourceHostDeviceInput,
    shadowSources: readonly ProductSourceHostSourceInput[],
    intent?: ProductSourceAcquisitionIntent,
    priorItems?: Readonly<Record<string, ProductSourcePriorItemFact>>,
  ): AsyncIterable<ProductSourceAcquisitionOutcome>;
  sourceMountHints?(
    route: Exclude<ProductSourceRuntimeRoute, { kind: 'UNAVAILABLE' }>,
    scope: LegalMountScope,
    shadows: readonly ProductSourceHostSourceInput[],
    signal: AbortSignal,
    onIncomplete?: (reason: 'unavailable' | 'stale') => void,
  ): AsyncIterable<readonly ProductSourceItemAcquisitionHint[]>;
  readCommittedMarkdownSource?(
    binding: KnowledgeSourceBindingSnapshot,
    relativeLocator: string,
  ): Promise<{ readonly observedContentSha256: string; readonly sourceText: string } | null>;
  acknowledgeRenameWitnesses(witnessIds: readonly string[]): void;
  systemTrashTarget(nativeAbsolutePath: string): Promise<void>;
  createVaultObservation(
    onEvent: (event: ProductSourceVaultObservationEvent) => void | Promise<void>,
  ): ProductSourceVaultObservationControl;
  createExternalObservation(
    onEvent: (event: ProductSourceExternalObservationEvent) => void | Promise<void>,
    onTreeChange?: (root: string, changes: ExternalNavigationChanges) => void,
  ): ProductSourceExternalObservationControl;
}

export interface ProductSourceItemAcquisitionHint {
  readonly relativeLocatorKey: RelativeLocatorKey;
  readonly expectedPresence: 'PRESENT' | 'ABSENT' | 'UNKNOWN';
}

type LegalMountScope = ProductSourceRootMountTarget['relativeScopeKey'];
type TaskProgress = import('./workspace-task-progress-runtime').WorkspaceTaskProgressAdmission;
type SettleTaskStep = import('./workspace-task-progress-runtime').SettleWorkspaceTaskStep;
type MetadataCoverObserver = (outcome: 'done' | 'warn', itemId: ItemId) => void;
type SettleSourceRecovery = (
  result: ProductSourceIngestionAttemptResult | undefined,
  cause?: unknown,
) => void;
type SourceProgressRange = {
  readonly task: TaskProgress;
  readonly contains: (locator: RelativeLocatorScopeKey) => boolean;
  readonly wholeSource?: boolean;
  readonly onAttach?: (
    ranges: Set<SourceProgressRange>,
    work: Promise<ProductSourceIngestionAttemptResult>,
  ) => void;
  readonly onDiscovered?: (result: ProductSourceIngestionAttemptResult) => void;
};

function activeProgressRanges(
  ranges?: ReadonlySet<SourceProgressRange>,
  locator?: RelativeLocatorScopeKey,
) {
  for (const range of ranges ?? []) {
    if (range.task.isActive() && (locator === undefined || range.contains(locator)))
      return range.task;
  }
}

function buildSourceInclusionPredicate(
  scopes: readonly {
    readonly owningSpaceId: string;
    readonly owningMountSourceId: SourceId;
    readonly owningMountRelativeScopeKey: string;
    readonly resolvedSourceId: SourceId;
    readonly resolvedRelativeScopeKey: string;
    readonly scopeEffect: 'INCLUDE' | 'EXCLUDE';
  }[],
  sourceId: SourceId,
): SourceProgressRange['contains'] {
  const matching = scopes.filter((scope) => scope.resolvedSourceId === sourceId);
  if (!matching.length) return () => true;
  const byMount = new Map<
    string,
    { include: RelativeLocatorScopeKey[]; exclude: RelativeLocatorScopeKey[] }
  >();
  for (const scope of matching) {
    const key = `${scope.owningSpaceId}\0${scope.owningMountSourceId}\0${scope.owningMountRelativeScopeKey}`;
    let entry = byMount.get(key);
    if (!entry) {
      entry = { include: [], exclude: [] };
      byMount.set(key, entry);
    }
    const parsed = parseRelativeLocatorScopeKey(scope.resolvedRelativeScopeKey);
    if (scope.scopeEffect === 'INCLUDE') entry.include.push(parsed);
    else entry.exclude.push(parsed);
  }
  const groups = [...byMount.values()];
  return (locator) =>
    groups.some(
      (group) =>
        group.include.some((scope) => relativeLocatorScopeContains(scope, locator)) &&
        !group.exclude.some((scope) => relativeLocatorScopeContains(scope, locator)),
    );
}

function sharedContentProgress(groups?: ReadonlySet<ReadonlySet<SourceProgressRange>>) {
  if (!groups || groups.size <= 1) return groups?.values().next().value;
  return new Set([...groups].flatMap((ranges) => [...ranges]));
}

type InitialCoverMount = {
  spaceId: ContentSpaceId;
  sourceId: SourceId;
  scope: LegalMountScope;
  excluded: LegalMountScope[];
  collecting: boolean;
  activeDemands: number;
};

type FolderCoverCandidate = {
  itemId: ItemId;
  bodySha256: string;
  addedWebUrls?: readonly string[];
  observedAt?: number;
  mountCurrent?: () => boolean;
  watchMount?: (stop: AbortController) => () => void;
  settleLocalCover?: SettleTaskStep;
  releaseDemand?: () => void;
};

type PendingFolderCover = {
  sourceId: SourceId;
  relativeLocatorKey: string;
  revision: number;
  contentFactsRevision: number | null | undefined;
  items: FolderCoverCandidate[];
  metadataReady: boolean;
  referencesReady: boolean;
  settleLocalCover?: SettleTaskStep;
};

export interface ProductSourceAcquisitionIntent {
  readonly kind: 'ITEM_HINTS';
  readonly changes: readonly ProductSourceItemAcquisitionHint[];
}

export interface ProductSourcePriorItemFact {
  readonly continuity: 'PRESENT' | 'ADMITTED_MISSING' | 'UNKNOWN';
  readonly assetKind: AssetKind;
  readonly sizeBytes: number | null;
  readonly mtimeMs: number | null;
  readonly birthtimeMs?: number | null;
  readonly contentSha256: string | null;
  readonly contentFactsRevision?: number | null;
  /** Main committed representation coverage; not device freshness or a content copy. */
  readonly markdownProjectionComplete?: boolean;
  /** Portable ItemId/location is the trusted relocation identity; Host still verifies digest before reuse. */
  readonly trustedPortableRelocation?: true;
}

export interface CommittedSourceIngestion {
  readonly sourceId: SourceId;
  readonly revision: number;
  readonly scopeResult: MaterializationScopeResult;
  readonly stage?: import('@/core/knowledge/materialization-contract').MaterializationStage;
  readonly changedItemIds?: readonly ItemId[];
  readonly sourceChanged?: boolean;
}

/** Compact committed facts for consumers; no Markdown projection or second diff algorithm. */
export interface ProductSourceCommittedChange {
  readonly domainOperationKinds: readonly ProductSourceDomainOperation['kind'][];
  readonly materializedSourceIds: readonly SourceId[];
  readonly projectionChanged: boolean;
  readonly affectedItemIds?: readonly ItemId[];
  readonly bindingChangedSourceIds?: readonly SourceId[];
  readonly sourceChanged?: boolean;
}

export interface ProductSourceIngestionRuntimeOptions {
  readonly libraryId: LibraryId;
  readonly portableStore: ProductSourceC01Transport;
  /** Existing Library with no Main may bootstrap only from admitted current-epoch transport. */
  readonly c01BootstrapRequired?: boolean;
  readonly rebuiltMain?: boolean;
  readonly host: ProductSourceHostCapabilities;
  readonly hostScheduling?: import('./knowledge-search-runtime').KnowledgeSearchHostSchedulingCapabilities;
  readonly database: DatabasePort;
  readonly product: ProductWorkerBridge;
  readonly onCommittedSource?: (ingestion: CommittedSourceIngestion) => void | Promise<void>;
  readonly onInitialFolderCoverCandidates?: (
    items: readonly FolderCoverCandidate[],
    signal: AbortSignal,
  ) => void;
  readonly onWebPreviewCandidates?: (
    items: readonly Pick<FolderCoverCandidate, 'itemId' | 'addedWebUrls'>[],
  ) => void;
  readonly onSourceConsumersChanged?: (sourceIds: readonly SourceId[]) => void | Promise<void>;
  readonly onExternalTreeChange?: (sourceId: SourceId, changes: ExternalNavigationChanges) => void;
  readonly onCommittedItems?: (
    ingestion: CommittedSourceIngestion & {
      readonly itemIds: readonly ItemId[];
      readonly referencesOnly?: boolean;
      readonly progress?: {
        readonly task: TaskProgress;
        readonly itemIds: ReadonlySet<ItemId>;
        readonly settleCovers?: SettleTaskStep;
        readonly settleGeocode?: SettleTaskStep;
        readonly settleAttachments?: SettleTaskStep;
      };
    },
    readTarget: ProductTargetActions['queryProductTargetRecovery'],
  ) => void | Promise<void>;
  readonly onActivitySnapshot?: (snapshot: ProductSourceActivitySnapshot) => void;
  readonly beginFolderImportProgress?: () => TaskProgress | undefined;
  readonly onSpaceMountProjectionCommitted?: (
    affectedSourceIds: readonly SourceId[],
  ) => void | Promise<void>;
  readonly onSpaceUiSnapshotCommitted?: (
    change?: ProductSourceCommittedChange,
  ) => void | Promise<void>;
  readonly onFileFieldsCommitted?: (
    fields: FileFields,
    targets?: readonly FileFieldTarget[],
  ) => void | Promise<void>;
  readonly onMetadataCoverCandidatesCommitted?: (
    itemIds: readonly ItemId[],
  ) => void | Promise<void>;
  readonly onSpaceNameConflictRepaired?: (repairCount: number) => void;
  readonly onWaveformVersionsRetired?: (
    versions: readonly WaveformCacheVersion[],
  ) => void | Promise<void>;
  readonly onPhysicalSourceRetired?: (sourceId: SourceId) => void | Promise<void>;
  readonly beforeWriterLeaseRelease?: () => Promise<void>;
  /** Native lifecycle signal only; Writer ownership remains App-owned. */
  readonly disposalSignal?: AbortSignal;
  /** Host View lifecycle can retain Core while releasing all observation resources. */
  readonly observationInitiallyActive?: boolean;
}

export interface ProductSourceRegistrationRequest {
  readonly binding: ProductSourceRegistrationBindingInput;
  readonly enabled?: boolean;
}

export type ProductSourceIngestionResult =
  | {
      readonly status: 'COMMITTED';
      readonly sourceId: SourceId;
      readonly revision: number;
      readonly scopeResult: MaterializationScopeResult;
    }
  | { readonly status: 'STALE_DISCARDED'; readonly sourceId: SourceId }
  | { readonly status: 'SKIPPED_DISABLED'; readonly sourceId: SourceId };

type ProductSourceIngestionAttemptResult =
  | ProductSourceIngestionResult
  | {
      readonly status: 'INITIAL_BASELINE_PENDING';
      readonly sourceId: SourceId;
      readonly scopeResult: MaterializationScopeResult;
      readonly availability: 'AVAILABLE' | 'SOURCE_UNAVAILABLE';
    };

export interface ProductSourceRebindRequest {
  readonly binding: ProductSourceRegistrationBindingInput;
  readonly enabled?: boolean;
}

export interface ProductSourceRootMountTarget {
  readonly sourceId: SourceId;
  readonly relativeScopeKey: ProductRelativeScopeKey;
}

export interface MediaCoverProductionContinuation {
  readonly signal: AbortSignal;
  commit(input: MediaCoverCommitRequest): Promise<MediaCoverCommitResult>;
}

export interface MediaGeocodeProductionContinuation {
  readonly signal: AbortSignal;
  commit(
    entries: readonly import('@/core/geodata/geodata-contract').MediaGeocodeUpdate[],
  ): Promise<{
    readonly committedItemIds: readonly ItemId[];
    readonly staleItemIds: readonly ItemId[];
  }>;
}

export interface ProductSourceIngestionRuntime extends ProductTargetActions, FileFieldActions {
  /** One accepted Host continuation retains this Writer; native work never holds the Main lock. */
  runMediaCoverProduction(
    consume: (continuation: MediaCoverProductionContinuation) => Promise<void>,
  ): Promise<void>;
  runMediaGeocodeProduction(
    consume: (continuation: MediaGeocodeProductionContinuation) => Promise<void>,
  ): Promise<void>;
  commitMediaCoverResults(input: MediaCoverCommitRequest): Promise<MediaCoverCommitResult>;
  bindIkuKanbanAttachmentTarget(
    attachment: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata,
  ): Promise<void>;
  ensureQuerySourceReady(request: KnowledgeQuery, signal?: AbortSignal): Promise<void>;
  /** Original registration/admission shared by Related and attachment consumers. */
  admitPhysicalTarget(
    target: string | ProductSourceRegistrationBindingInput,
    signal?: AbortSignal,
  ): Promise<ProductRecoverySource>;
  /** Re-read durable consumer demand through the original observation owner. */
  refreshSourceConsumers(
    target?: SourceId | { readonly sourceIds: readonly SourceId[] },
  ): Promise<void>;
  /** A committed file edit reuses the original bounded Item-hint acquisition. */
  refreshItems(itemIds: readonly ItemId[]): Promise<void>;
  repairMissingBodyReferences(
    itemId: ItemId,
    signal: AbortSignal,
    missingItemIds?: readonly ItemId[],
  ): Promise<boolean>;
  /** Transient page priority or durable old-version discovery, using the existing Main writer. */
  ensureMetadataCoverCandidates(
    itemIds?: readonly ItemId[],
    observe?: MetadataCoverObserver,
  ): Promise<void>;
  readItemDisplayLocations(
    references: readonly KnowledgeItemReference[],
    includeMedia?: boolean,
  ): Promise<
    readonly {
      readonly itemId: ItemId;
      readonly location: KnowledgeItemDisplayLocation;
    }[]
  >;
  /** First native viewer subset; shares canonical target/currentness resolution with Open/Reveal. */
  resolveVaultItem(sourceId: SourceId, itemId: ItemId): Promise<string | null>;
  resolveItemFile(
    sourceId: SourceId,
    itemId: ItemId,
    signal?: AbortSignal,
  ): Promise<{ path: string; vaultLocator?: string } | null>;
  readExternalMarkdownLinkTargets(
    path: string,
    targets: readonly string[],
    signal: AbortSignal,
  ): Promise<{
    itemId?: ItemId;
    locations: readonly { target: string; location: KnowledgeItemDisplayLocation }[];
  }>;
  getActivitySnapshot(): ProductSourceActivitySnapshot;
  waitForCoverWrite(signal: AbortSignal): Promise<void>;
  runCoverWrite<T>(
    operation: () => Promise<T>,
    signal: AbortSignal,
    explicit?: boolean,
  ): Promise<T>;
  reconcileUncommittedCover(vaultPath: string): Promise<void>;
  /** Actual C01 execution, not queued Product work or a remote acknowledgement. */
  isSyncInProgress(): boolean;
  readonly relatedItems: ReturnType<typeof createRelatedItemRuntime>;
  registerSource(request: ProductSourceRegistrationRequest): Promise<SourceId>;
  rebindSource(
    sourceId: SourceId,
    request: ProductSourceRebindRequest,
    signal?: AbortSignal,
  ): Promise<void>;
  ingestSource(
    sourceId: SourceId,
    stage?: 'DISCOVERY' | 'CONTENT',
    signal?: AbortSignal,
  ): Promise<ProductSourceIngestionResult>;
  reconcileEnabledSources(signal?: AbortSignal, rebuildProgress?: TaskProgress): Promise<void>;
  hasPendingRebuild?(): boolean;
  setObservationActive(active: boolean): Promise<void>;
  reconcileTransport(signal?: AbortSignal): Promise<void>;
  createSpace(name: string, logoRef?: string): Promise<ContentSpaceId>;
  updateSpaceProfile(spaceId: ContentSpaceId, name: string, logoRef?: string): Promise<void>;
  deleteSpace(spaceId: ContentSpaceId): Promise<void>;
  addSpaceRootMount(
    spaceId: ContentSpaceId,
    sourceId: SourceId,
    relativeScopeKey?: string,
  ): Promise<void>;
  /** Resolves after Main topology commit; session-scoped Source catch-up continues separately. */
  addSpaceRootMounts(
    spaceId: ContentSpaceId,
    bindings: readonly ProductSourceRegistrationBindingInput[],
  ): Promise<readonly ProductSourceRootMountTarget[]>;
  /** Thin adapter for the existing Vault test fixtures. */
  addVaultRootMounts(
    spaceId: ContentSpaceId,
    locators: readonly string[],
  ): Promise<readonly ProductSourceRootMountTarget[]>;
  removeSpaceRootMount(
    spaceId: ContentSpaceId,
    sourceId: SourceId,
    relativeScopeKey: string,
  ): Promise<void>;
  addSpaceMountExclusion(
    spaceId: ContentSpaceId,
    sourceId: SourceId,
    mountRelativeScopeKey: string,
    excludedRelativeScopeKey: string,
  ): Promise<void>;
  prepareControlledProductRebuild(): Promise<boolean>;
  dispose(): Promise<void>;
}

interface WriterLease {
  status: 'ACTIVE' | 'DISPOSING';
  readonly released: Promise<void>;
  readonly resolveReleased: () => void;
}

interface WriterRuntimeRecord {
  readonly libraries: Map<string, WriterLease>;
}

interface AcquiredWriterLease {
  markDisposalRequested(): void;
  release(): void;
}

const writerRuntimeKey = Symbol.for('1ku.product-source-ingestion-writers');

function writerRecord(): WriterRuntimeRecord {
  const realm = globalThis as typeof globalThis & { [key: symbol]: unknown };
  const existing = realm[writerRuntimeKey] as WriterRuntimeRecord | undefined;
  if (existing?.libraries instanceof Map) return existing;
  const created = { libraries: new Map<string, WriterLease>() } satisfies WriterRuntimeRecord;
  realm[writerRuntimeKey] = created;
  return created;
}

async function acquireWriter(
  libraryId: LibraryId,
  disposalSignal?: AbortSignal,
): Promise<AcquiredWriterLease> {
  const record = writerRecord();
  while (true) {
    const predecessor = record.libraries.get(libraryId);
    if (predecessor) {
      if (predecessor.status === 'ACTIVE') {
        throw new Error('PRODUCT_SOURCE_LIBRARY_WRITER_ALREADY_ACTIVE');
      }
      await predecessor.released;
      continue;
    }

    const { promise: released, resolve: resolveReleased } = Promise.withResolvers<void>();
    const lease: WriterLease = { status: 'ACTIVE', released, resolveReleased };
    record.libraries.set(libraryId, lease);
    let releasedOnce = false;
    const markDisposalRequested = () => {
      if (lease.status === 'ACTIVE') lease.status = 'DISPOSING';
    };
    if (disposalSignal?.aborted) markDisposalRequested();
    else disposalSignal?.addEventListener('abort', markDisposalRequested, { once: true });

    return {
      markDisposalRequested,
      release() {
        if (releasedOnce) return;
        releasedOnce = true;
        disposalSignal?.removeEventListener('abort', markDisposalRequested);
        if (record.libraries.get(libraryId) === lease) record.libraries.delete(libraryId);
        lease.resolveReleased();
      },
    };
  }
}

function hostSourceInput(
  source: ProductPhysicalSource,
  entry: ProductDeviceSourceState['sources'][string] | undefined,
): ProductSourceHostSourceInput {
  const devicePhysicalRoot =
    entry?.binding?.rootRealPath ??
    (entry?.binding?.kind === 'EXTERNAL_ABSOLUTE' ? entry.binding.locator : undefined);
  return {
    source,
    ...(devicePhysicalRoot === undefined ? {} : { devicePhysicalRoot }),
    ...(entry?.binding?.kind === 'EXTERNAL_ABSOLUTE'
      ? { deviceLocator: entry.binding.locator }
      : {}),
  };
}

function sourceEntryOrFail(
  state: ProductDeviceSourceState,
  sourceId: SourceId,
): ProductDeviceSourceState['sources'][string] {
  const entry = state.sources[sourceId];
  if (!entry) throw new Error('PRODUCT_SOURCE_DEVICE_STATE_MISSING');
  return entry;
}

function vaultRelativeScope(rootInput: string, targetInput: string): ProductRelativeScopeKey {
  const scope = relativeLocatorRelativeTo(
    parseRelativeLocatorScopeKey(rootInput),
    parseRelativeLocatorScopeKey(targetInput),
  );
  if (scope === null) throw new Error('PRODUCT_SOURCE_MOUNT_TARGET_OUTSIDE_SOURCE');
  return scope;
}

function joinVaultScope(root: string, relativeScopeKey: string): string {
  return relativeScopeKey === ''
    ? root
    : root === ''
      ? relativeScopeKey
      : `${root}/${relativeScopeKey}`;
}

function pathAtOrBelow(pathInput: string, rootInput: string): boolean {
  return relativeLocatorScopeContains(
    parseRelativeLocatorScopeKey(rootInput),
    parseRelativeLocatorScopeKey(pathInput),
  );
}

function replaceVaultPathPrefix(
  pathInput: string,
  oldRootInput: string,
  newRootInput: string,
): string | null {
  const suffix = relativeLocatorRelativeTo(
    parseRelativeLocatorKey(oldRootInput),
    parseRelativeLocatorScopeKey(pathInput),
  );
  if (suffix === null) return null;
  const newRoot = parseRelativeLocatorKey(newRootInput);
  return suffix === '' ? newRoot : `${newRoot}/${suffix}`;
}

function visibleDeviceSources(
  snapshot: Pick<ProductSourceDomainSnapshot, 'sources'>,
  state: ProductDeviceSourceState,
) {
  return snapshot.sources.filter(
    (source) => !hiddenSourceRoot(source, state.sources[source.sourceId]?.binding?.rootRealPath),
  );
}

function vaultOwnerForPath(
  snapshot: Pick<ProductSourceDomainSnapshot, 'sources'>,
  routes: ReadonlyMap<SourceId, ProductSourceRuntimeRoute>,
  pathInput: string,
): ProductSourceRootMountTarget | null {
  const path = parseRelativeLocatorScopeKey(pathInput);
  const candidates = snapshot.sources.flatMap((source) => {
    const route = routes.get(source.sourceId);
    if (route?.kind !== 'VAULT_API') return [];
    const root = parseRelativeLocatorScopeKey(route.currentVaultLocator);
    if (source.targetKind === 'FILE' ? path !== root : !pathAtOrBelow(path, root)) return [];
    return [{ source, root, exact: path === root, depth: root.split('/').filter(Boolean).length }];
  });
  const exact = candidates.filter((candidate) => candidate.exact);
  if (exact.length > 1) throw new Error('PRODUCT_SOURCE_PATH_EQUIVALENCE_CONFLICT');
  const selected = exact[0] ?? candidates.toSorted((left, right) => right.depth - left.depth)[0];
  if (!selected) return null;
  const peers = candidates.filter((candidate) => candidate.depth === selected.depth);
  if (!selected.exact && peers.length > 1) throw new Error('PRODUCT_SOURCE_PARENT_AMBIGUOUS');
  return {
    sourceId: selected.source.sourceId,
    relativeScopeKey: vaultRelativeScope(selected.root, path),
  };
}

function mountPhysicalPath(
  routes: ReadonlyMap<SourceId, ProductSourceRuntimeRoute>,
  sourceId: SourceId,
  relativeScopeKey: string,
): string | null {
  const route = routes.get(sourceId);
  if (route?.kind !== 'VAULT_API') return null;
  return joinVaultScope(route.currentVaultLocator, relativeScopeKey);
}

export async function createProductSourceIngestionRuntime(
  options: ProductSourceIngestionRuntimeOptions,
): Promise<ProductSourceIngestionRuntime> {
  const writerLease = await acquireWriter(options.libraryId, options.disposalSignal);
  let externalObservation: ProductSourceExternalObservationControl | null = null;
  let vaultObservation: ProductSourceVaultObservationControl | null = null;
  let observationActive = options.observationInitiallyActive !== false;
  let observationEpoch = 0;
  let observationStartTime = Date.now();
  let observationController = new AbortController();
  const observationCancelled = new Error('PRODUCT_SOURCE_OBSERVATION_CANCELLED');
  const isObservationCancellation = (cause: unknown, ...signals: (AbortSignal | undefined)[]) =>
    cause === observationCancelled ||
    signals.some((signal) => signal?.aborted && cause === signal.reason);
  const sourceRetired = new Error('PRODUCT_SOURCE_RETIRED');
  const admitObservation = (signal?: AbortSignal) => {
    if (signal?.aborted) throw observationCancelled;
  };
  let disposed = false;
  let closing = false;
  const selectionCancellation = new AbortController();
  let disposal: Promise<void> | null = null;
  const acceptedWork = new Set<Promise<unknown>>();
  const trackWork = <T>(work: Promise<T>): Promise<T> => {
    acceptedWork.add(work);
    const settled = () => acceptedWork.delete(work);
    void work.then(settled, settled);
    return work;
  };
  const runObservation = (signal: AbortSignal | undefined, work: () => Promise<void>) =>
    trackWork(
      (async () => {
        try {
          admitObservation(signal);
          await work();
        } catch (error) {
          if (!isObservationCancellation(error, signal)) throw error;
        }
      })(),
    );
  const searchHandoffs = new Set<Promise<void>>();
  const dispatchSearchHandoff = (consume: () => void | Promise<void>) => {
    const work = Promise.resolve()
      .then(consume)
      .catch((cause: unknown) => {
        runtimeDiagnostics.error('IKU_PRODUCT_SEARCH_HANDOFF_FAILED', cause);
      });
    searchHandoffs.add(work);
    void work.then(() => searchHandoffs.delete(work));
    return work;
  };
  const drainSearchHandoffs = async () => {
    while (searchHandoffs.size) await Promise.allSettled(searchHandoffs);
  };
  const active = new Map<
    SourceId,
    {
      work: Promise<ProductSourceIngestionAttemptResult>;
      acquisition: Promise<ProductSourceIngestionAttemptResult> | undefined;
      discovered: Promise<ProductSourceIngestionAttemptResult>;
      firstCommitted: Promise<ProductSourceIngestionAttemptResult>;
      resolveFirstCommit: (result: ProductSourceIngestionAttemptResult) => void;
      observationSignal?: AbortSignal | undefined;
      resolveDiscovery: (result: ProductSourceIngestionAttemptResult) => void;
      rejectDiscovery: (cause: unknown) => void;
      wake?: (() => void) | undefined;
      targetWork?: Promise<void> | undefined;
      progress: Set<SourceProgressRange>;
      attachProgress?: ((range: SourceProgressRange) => void) | undefined;
      targets: {
        intent: ProductSourceAcquisitionIntent;
        targetDemand: boolean;
        signal: AbortSignal | undefined;
        started?: boolean;
        resolve: (result: ProductSourceIngestionAttemptResult) => void;
        reject: (cause: unknown) => void;
        work: Promise<ProductSourceIngestionAttemptResult>;
        progress: Set<SourceProgressRange>;
        onDiscovered: ((result: ProductSourceIngestionAttemptResult) => void)[];
      }[];
    }
  >();
  const pending = new Map<
    SourceId,
    {
      readonly intent: ProductSourceAcquisitionIntent | null;
      readonly recovery: boolean;
      readonly targetDemand: boolean;
      readonly signal: AbortSignal | undefined;
      readonly progress: Set<SourceProgressRange>;
      readonly settleRecovery?: Set<SettleSourceRecovery>;
    }
  >();
  const pendingProgress = new Map<SourceId, Set<SourceProgressRange>>();
  let initialBaselinePendingSourceIds: Set<SourceId> | null = null;
  const initialCoverSources = new Set<SourceId>();
  const rebuildSources = new Set<SourceId>();
  const initialCoverMounts = new Set<InitialCoverMount>();
  const releaseIdleCoverMount = (mount: InitialCoverMount) => {
    if (!mount.collecting && mount.activeDemands === 0) initialCoverMounts.delete(mount);
  };
  const initialCoverDemands = new Map<
    AbortController,
    { itemId: ItemId; sourceId: SourceId; mountCurrent?: () => boolean }
  >();
  let rootToSource = new Map<string, { readonly sourceId: SourceId; readonly missing: boolean }>();
  let metadataCoverWork: Promise<void> | null = null;
  const metadataCoverPriority = new Set<ItemId>();
  const metadataCoverObservers = new Map<ItemId, Set<MetadataCoverObserver>>();
  const metadataCoverScanObservers = new Set<MetadataCoverObserver>();
  const reportMetadataCoverWork = (itemId: ItemId, outcome: 'done' | 'warn') => {
    for (const observe of metadataCoverScanObservers) observe(outcome, itemId);
    for (const observe of metadataCoverObservers.get(itemId) ?? []) observe(outcome, itemId);
  };
  const pendingFolderCovers = new Map<ItemId, PendingFolderCover>();
  const reportedSourceScans = new WeakMap<object, Map<SourceId, number>>();
  const discardFolderCover = (
    itemId: ItemId,
    retained: readonly FolderCoverCandidate[] = [],
    outcome: 'warn' | 'skipped' = 'skipped',
  ) => {
    const pendingCover = pendingFolderCovers.get(itemId);
    pendingCover?.settleLocalCover?.(outcome);
    for (const candidate of pendingCover?.items ?? [])
      if (!retained.includes(candidate)) candidate.releaseDemand?.();
    pendingFolderCovers.delete(itemId);
  };
  let metadataCoverScanRequested = false;
  const stopObservations = () => {
    observationActive = false;
    observationEpoch++;
    observationController.abort(observationCancelled);
    pendingProgress.clear();
    initialCoverSources.clear();
    initialCoverMounts.clear();
    initialCoverDemands.clear();
    const observations = [externalObservation, vaultObservation];
    externalObservation = null;
    vaultObservation = null;
    rootToSource.clear();
    metadataCoverPriority.clear();
    metadataCoverObservers.clear();
    metadataCoverScanObservers.clear();
    for (const itemId of pendingFolderCovers.keys()) discardFolderCover(itemId);
    metadataCoverScanRequested = false;
    const failures: unknown[] = [];
    for (const observation of observations) {
      try {
        observation?.dispose();
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length)
      throw new AggregateError(failures, 'PRODUCT_SOURCE_OBSERVATION_EXIT_FAILED');
  };
  const durableMutations = new PQueue({ concurrency: 1 });
  const foregroundWritePriority = 1;
  // CONTENT jobs only: discovery, Main writes and D03 retain their own admission.
  const contentAcquisitions = new PQueue({ concurrency: 5 });
  const CONTENT_ACQUISITION_QUEUE_WATERMARK = 128;
  const contentJobs = new Map<
    string,
    {
      key: string;
      sourceId: SourceId;
      controller: AbortController;
      started: boolean;
      consumers: number;
      work: Promise<ProductSourceIngestionAttemptResult>;
      progress: Set<ReadonlySet<SourceProgressRange>> | undefined;
    }
  >();
  const referenceAcquisitions = new Map<SourceId, number>();
  let activitySnapshot: ProductSourceActivitySnapshot = {
    activeSourceIds: [],
    queuedSourceIds: [],
    lastTerminal: null,
  };
  const publishActivity = (lastTerminal = activitySnapshot.lastTerminal) => {
    activitySnapshot = {
      activeSourceIds: [
        ...new Set([
          ...active.keys(),
          ...referenceAcquisitions.keys(),
          ...[...contentJobs.values()].map((job) => job.sourceId),
        ]),
      ],
      queuedSourceIds: [...pending.keys()],
      lastTerminal,
    };
    try {
      options.onActivitySnapshot?.(activitySnapshot);
    } catch (cause) {
      runtimeDiagnostics.error('IKU_P008_ACTIVITY_CONSUMER_FAILED', cause);
    }
  };
  const throwIfDisposed = () => {
    if (disposed) throw new Error('PRODUCT_SOURCE_INGESTION_RUNTIME_DISPOSED');
  };
  const throwIfAdmissionClosed = () => {
    options.disposalSignal?.throwIfAborted();
    if (closing) throw new Error('PRODUCT_SOURCE_INGESTION_RUNTIME_DISPOSED');
    throwIfDisposed();
  };
  // Only the returned capability admits new consumers. Internal calls are continuations of
  // accepted work and retain the same writer until their entire command has settled.
  const accept =
    <Args extends unknown[], T>(operation: (...args: Args) => Promise<T>) =>
    (...args: Args): Promise<T> => {
      try {
        throwIfAdmissionClosed();
        return trackWork(operation(...args));
      } catch (cause) {
        return Promise.reject(cause);
      }
    };

  // Caller cancellation stops consumption, not a shared Host operation.
  // The original operation remains tracked by its Owner until it settles.
  const awaitHostResult = <T>(selection: Promise<T>, callerSignal?: AbortSignal): Promise<T> =>
    new Promise<T>((resolveSelection, reject) => {
      const signal = callerSignal
        ? AbortSignal.any([selectionCancellation.signal, callerSignal])
        : selectionCancellation.signal;
      const cancel = () => {
        signal.removeEventListener('abort', cancel);
        reject(new Error('PRODUCT_SOURCE_INGESTION_RUNTIME_DISPOSED'));
      };
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      void selection.then(
        (result) => {
          signal.removeEventListener('abort', cancel);
          resolveSelection(result);
        },
        (cause) => {
          signal.removeEventListener('abort', cancel);
          reject(cause);
        },
      );
    });

  const runDurableMutation = <T>(operation: () => Promise<T>, priority = 0): Promise<T> =>
    durableMutations.add(
      async () => {
        if (disposed) throw new Error('PRODUCT_SOURCE_INGESTION_RUNTIME_DISPOSED');
        return operation();
      },
      { priority },
    ) as Promise<T>;

  let disposeC01: (() => void) | undefined;
  let stopC01Publication: (() => void) | undefined;

  // Both startup rollback and normal exit own the same accepted-work drain.
  const disposeRuntime = (): Promise<void> => {
    writerLease.markDisposalRequested();
    if (disposal) return disposal;
    closing = true;
    stopC01Publication?.();
    for (const entry of active.values()) entry.wake?.();
    selectionCancellation.abort();
    disposal = (async () => {
      const failures: unknown[] = [];
      try {
        stopObservations();
      } catch (cause) {
        failures.push(cause);
      }
      try {
        while (acceptedWork.size) await Promise.allSettled(acceptedWork);
        await Promise.allSettled([...active.values()].map((entry) => entry.work));
        if (metadataCoverWork) await Promise.allSettled([metadataCoverWork]);
        await durableMutations.onIdle();
        await drainSearchHandoffs();
        await contentAcquisitions.onIdle();
        await durableMutations.onIdle();
        disposed = true;
        pending.clear();
        rebuildSources.clear();
        await options.beforeWriterLeaseRelease?.();
      } catch (cause) {
        failures.push(cause);
      } finally {
        disposed = true;
        try {
          disposeC01?.();
        } finally {
          writerLease.release();
        }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, 'PRODUCT_SOURCE_EXIT_FAILED');
    })();
    return disposal;
  };

  try {
    throwIfAdmissionClosed();
    await initializePortableKnowledgeRuntime(IKU_YJS_VERSION);
    throwIfAdmissionClosed();
    const c01 = new ProductSourceC01Runtime(
      options.libraryId,
      options.product,
      options.portableStore,
    );
    disposeC01 = () => c01.dispose();
    await c01.activate(options.c01BootstrapRequired);
    throwIfAdmissionClosed();
    if (options.rebuiltMain) {
      const state = await options.product.readDeviceSourceState();
      for (const { sourceId } of visibleDeviceSources(
        { sources: await options.product.readSourcesById() },
        state,
      )) {
        if (state.sources[sourceId]?.enabled) rebuildSources.add(sourceId);
      }
      throwIfAdmissionClosed();
    }
    let publicationTimer: ReturnType<typeof setTimeout> | undefined;
    let maintenanceTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelMaintenanceAdmission: (() => void) | undefined;
    let publicationWork: Promise<void> | undefined;
    let publicationQueued = false;
    stopC01Publication = () => {
      if (publicationTimer !== undefined) clearTimeout(publicationTimer);
      publicationTimer = undefined;
      publicationQueued = false;
      if (maintenanceTimer !== undefined) clearTimeout(maintenanceTimer);
      maintenanceTimer = undefined;
      cancelMaintenanceAdmission?.();
      cancelMaintenanceAdmission = undefined;
    };
    const scheduleC01Maintenance = (delayMs = 1000): void => {
      if (closing || disposed || !observationActive) return;
      if (maintenanceTimer !== undefined) clearTimeout(maintenanceTimer);
      cancelMaintenanceAdmission?.();
      const admit = (result: 'ELIGIBLE' | 'DEFERRED') => {
        maintenanceTimer = undefined;
        cancelMaintenanceAdmission = undefined;
        if (closing || disposed || !observationActive) return;
        if (result === 'DEFERRED') {
          scheduleC01Maintenance(3000);
          return;
        }
        void trackWork(
          c01
            .compactIfNeeded(runDurableMutation)
            .catch((cause: unknown) =>
              runtimeDiagnostics.error('IKU_C01_CHECKPOINT_PENDING', cause),
            ),
        );
      };
      // The official provider's debounce reuses the original Host idle gate and accepted-work drain.
      if (options.hostScheduling)
        cancelMaintenanceAdmission = options.hostScheduling.scheduleBackgroundAdmission(
          { purpose: 'C01_MAINTENANCE', delayMs },
          admit,
        );
      else maintenanceTimer = setTimeout(() => admit('ELIGIBLE'), delayMs);
    };
    const publishCommittedC01 = (): Promise<void> => {
      if (closing || disposed) return Promise.resolve();
      if (publicationTimer !== undefined) clearTimeout(publicationTimer);
      publicationTimer = undefined;
      if (publicationWork) {
        publicationQueued = true;
        // The settled callback starts an accepted continuation before this waiter resumes.
        return publicationWork.then(() => publicationWork ?? Promise.resolve());
      }
      publicationQueued = false;
      const work = trackWork(
        c01
          .publishPending(undefined, runDurableMutation)
          .catch((cause: unknown) =>
            runtimeDiagnostics.error('IKU_C01_PUBLICATION_PENDING', cause),
          ),
      );
      publicationWork = work;
      const settled = () => {
        publicationWork = undefined;
        if (publicationQueued && !closing) void publishCommittedC01();
      };
      void work.then(settled, settled);
      return work;
    };
    const scheduleC01Publication = () => {
      if (closing || disposed) return;
      if (publicationTimer !== undefined) clearTimeout(publicationTimer);
      // Zotero AutoSyncListener._editTimeout: coalesce sending, never local persistence.
      publicationTimer = setTimeout(() => {
        publicationTimer = undefined;
        void publishCommittedC01();
      }, 3000);
    };

    const reconcileFolderCoverDemand = async (
      operations: readonly ProductSourceDomainOperation[],
    ) => {
      if (!(initialCoverMounts.size || pendingFolderCovers.size || initialCoverDemands.size))
        return;
      const retiredItems = new Set<ItemId>();
      const retiredSources = new Set<SourceId>();
      let topologyChanged = false;
      for (const operation of operations) {
        switch (operation.kind) {
          case 'RETIRE_ITEM':
            retiredItems.add(operation.itemId);
            break;
          case 'RETIRE_PHYSICAL_SOURCE':
            retiredSources.add(operation.sourceId);
            initialCoverSources.delete(operation.sourceId);
            topologyChanged = true;
            break;
          case 'DELETE_SPACE':
          case 'REMOVE_SPACE_ROOT_MOUNT':
          case 'ADD_SPACE_MOUNT_EXCLUSION':
          case 'REMOVE_SPACE_MOUNT_EXCLUSION':
            topologyChanged = true;
            break;
        }
      }
      if (!(topologyChanged || retiredItems.size)) return;
      if (topologyChanged && initialCoverMounts.size) {
        const committed = await options.product.readDomainSnapshot('MOUNT_TOPOLOGY');
        for (const mount of initialCoverMounts) {
          if (
            !committed.mounts.some(
              (entry) =>
                entry.spaceId === mount.spaceId &&
                entry.sourceId === mount.sourceId &&
                entry.relativeScopeKey === mount.scope,
            )
          ) {
            initialCoverMounts.delete(mount);
            continue;
          }
          mount.excluded = committed.exclusions.flatMap((entry) =>
            entry.spaceId === mount.spaceId &&
            entry.sourceId === mount.sourceId &&
            entry.mountRelativeScopeKey === mount.scope
              ? [entry.excludedRelativeScopeKey]
              : [],
          );
        }
      }
      for (const [itemId, pendingCover] of pendingFolderCovers) {
        if (retiredSources.has(pendingCover.sourceId) || retiredItems.has(itemId)) {
          discardFolderCover(itemId);
          continue;
        }
        pendingCover.items = pendingCover.items.filter((item) => {
          if (item.mountCurrent?.() !== false) return true;
          item.releaseDemand?.();
          return false;
        });
        if (!pendingCover.items.length) discardFolderCover(itemId);
      }
      for (const [stop, demand] of initialCoverDemands) {
        if (
          !retiredItems.has(demand.itemId) &&
          !retiredSources.has(demand.sourceId) &&
          demand.mountCurrent?.() !== false
        )
          continue;
        initialCoverDemands.delete(stop);
        stop.abort(observationCancelled);
      }
    };

    const commitKnowledge = async (
      domainOperations: readonly ProductSourceDomainOperation[],
      devicePatch?: KnowledgeMutationRequest['devicePatch'],
      materializationBatches: KnowledgeMutationRequest['materializationBatches'] = [],
      attachmentBinding?: KnowledgeMutationRequest['attachmentBinding'],
      sourcePositions?: KnowledgeMutationRequest['sourcePositions'],
      beforeNotify?: () => Promise<void>,
    ) => {
      const basis = domainOperations.length
        ? await options.product.readDomainMutationBasis(domainOperations)
        : undefined;
      const staged = basis
        ? await c01.stageLocal(basis.snapshot, domainOperations, basis.scope)
        : { mode: 'NONE' as const };
      let committed;
      try {
        committed = await options.product.commitKnowledgeMutation({
          libraryId: options.libraryId,
          domainOperations,
          materializationBatches,
          ...(attachmentBinding ? { attachmentBinding } : {}),
          ...(devicePatch ? { devicePatch } : {}),
          ...(sourcePositions ? { sourcePositions } : {}),
          c01: staged,
        });
        if (staged.mode !== 'NONE') c01.confirmLocalCommit(staged, committed.commitSequence);
      } catch (cause) {
        c01.discardLocalMutation();
        throw cause;
      }
      // Sync failure is post-commit work; the command's Main success is never rolled back.
      if (staged.mode !== 'NONE') scheduleC01Publication();
      if (staged.mode !== 'NONE') scheduleC01Maintenance();
      if (domainOperations.length)
        await reconcileFolderCoverDemand(domainOperations).catch((cause: unknown) =>
          runtimeDiagnostics.error('IKU_PRODUCT_COVER_SCOPE_RECONCILIATION_FAILED', cause),
        );
      const fieldOperations = domainOperations.filter(
        (operation) =>
          operation.kind === 'PATCH_FILE_FIELDS' || operation.kind === 'MOVE_DIRECTORY_FIELDS',
      );
      if (fieldOperations.length || attachmentBinding)
        await notifyFileFields(
          Object.fromEntries(
            fieldOperations.flatMap((operation) =>
              operation.kind === 'PATCH_FILE_FIELDS' ? Object.entries(operation.fields) : [],
            ),
          ),
          fieldOperations.length
            ? fieldOperations.flatMap((operation) =>
                operation.kind === 'PATCH_FILE_FIELDS'
                  ? [operation.target]
                  : [operation.from, operation.to],
              )
            : undefined,
        );
      if (
        domainOperations.some(
          (operation) =>
            operation.kind !== 'PATCH_FILE_FIELDS' && operation.kind !== 'MOVE_DIRECTORY_FIELDS',
        ) ||
        devicePatch ||
        materializationBatches.length ||
        (!fieldOperations.length && !attachmentBinding)
      ) {
        const affectedItemIds = materializationBatches.length
          ? []
          : domainOperations.flatMap((operation) =>
              operation.kind === 'SET_ITEM_LOCATION' || operation.kind === 'RETIRE_ITEM'
                ? [operation.itemId]
                : [],
            );
        const registeredSources = new Set(
          domainOperations.flatMap((operation) =>
            operation.kind === 'REGISTER_SOURCE' ? [operation.sourceId] : [],
          ),
        );
        const bindingChangedSourceIds = (committed.bindingChangedSourceIds ?? []).filter(
          (sourceId) => !registeredSources.has(sourceId),
        );
        if (beforeNotify) await beforeNotify();
        await notifyCommitted(
          committed.projection?.status === 'COMMITTED'
            ? committed.projection.affectedResolvedSourceIds
            : [],
          {
            domainOperationKinds: [...new Set(domainOperations.map((operation) => operation.kind))],
            materializedSourceIds: [
              ...new Set(materializationBatches.map((batch) => batch.source.sourceId)),
            ],
            projectionChanged: committed.projection?.status === 'COMMITTED',
            ...(affectedItemIds.length ? { affectedItemIds } : {}),
            ...(bindingChangedSourceIds.length ? { bindingChangedSourceIds } : {}),
          },
        );
      }
      return committed;
    };

    const notifyFileFields = async (fields: FileFields, targets?: readonly FileFieldTarget[]) => {
      try {
        await options.onFileFieldsCommitted?.(fields, targets);
      } catch (cause) {
        runtimeDiagnostics.error('IKU_FILE_FIELDS_CONSUMER_FAILED', cause);
      }
    };

    const notifyCommitted = async (
      affectedSourceIds?: readonly SourceId[],
      change?: ProductSourceCommittedChange,
    ) => {
      const affected =
        affectedSourceIds ??
        (await options.product.readSourcesById()).map((source) => source.sourceId);
      if (affected.length)
        void dispatchSearchHandoff(() => options.onSpaceMountProjectionCommitted?.(affected));
      // Zotero db.js commit callbacks cannot turn a committed transaction into a rollback.
      try {
        await options.onSpaceUiSnapshotCommitted?.(change);
      } catch (cause) {
        runtimeDiagnostics.error('IKU_P008_COMMITTED_UI_CONSUMER_FAILED', cause);
      }
    };

    const runMainMutation = <T>(
      operation: () => Promise<T>,
      allowPendingTrash = false,
      priority = 0,
    ): Promise<T> =>
      runDurableMutation(async () => {
        if (!allowPendingTrash && (await options.product.readPendingTrashCleanup()))
          throw new Error('PRODUCT_PHYSICAL_DELETE_CLEANUP_PENDING');
        return operation();
      }, priority);

    // Complete Zotero derived-production lifecycle adapted to the existing Main/App owners.
    // No queue/timer/persistent pending map is added; every write re-enters the original lane.
    const publishFolderCoverReady = (itemId: ItemId, ready: PendingFolderCover) => {
      if (!ready.metadataReady || !ready.referencesReady) return;
      const signal = observationController.signal;
      void dispatchSearchHandoff(() => {
        if (signal.aborted || pendingFolderCovers.get(itemId) !== ready) return;
        pendingFolderCovers.delete(itemId);
        const items = ready.items.flatMap((item) => {
          const { mountCurrent } = item;
          if (mountCurrent?.() === false) {
            item.releaseDemand?.();
            return [];
          }
          let owned = false;
          return [
            {
              ...item,
              releaseDemand() {
                if (!owned) item.releaseDemand?.();
              },
              ...(item.observedAt === undefined && ready.settleLocalCover
                ? { settleLocalCover: ready.settleLocalCover }
                : {}),
              watchMount(stop: AbortController) {
                owned = true;
                if (mountCurrent?.() !== false)
                  initialCoverDemands.set(stop, {
                    itemId,
                    sourceId: ready.sourceId,
                    ...(mountCurrent ? { mountCurrent } : {}),
                  });
                else stop.abort(observationCancelled);
                return () => {
                  initialCoverDemands.delete(stop);
                  item.releaseDemand?.();
                };
              },
            },
          ];
        });
        if (items.length && options.onInitialFolderCoverCandidates) {
          if (!items.some((item) => item.settleLocalCover)) ready.settleLocalCover?.('skipped');
          try {
            options.onInitialFolderCoverCandidates(items, signal);
          } catch (cause) {
            for (const item of items) item.releaseDemand();
            ready.settleLocalCover?.(signal.aborted ? 'skipped' : 'warn');
            throw cause;
          }
        } else {
          for (const item of items) item.releaseDemand();
          ready.settleLocalCover?.('skipped');
        }
      });
    };
    const publishMetadataCoverReady = (itemId: ItemId) => {
      const ready = pendingFolderCovers.get(itemId);
      if (!ready) return;
      ready.metadataReady = true;
      publishFolderCoverReady(itemId, ready);
    };
    const materializeMetadataCovers = async (itemIds?: readonly ItemId[]): Promise<void> => {
      if (closing || disposed || options.disposalSignal?.aborted) return Promise.resolve();
      if (itemIds) itemIds.forEach((itemId) => metadataCoverPriority.add(parseItemId(itemId)));
      else metadataCoverScanRequested = true;
      if (!observationActive) return Promise.resolve();
      const waiting = () =>
        itemIds
          ? itemIds.some((itemId) => metadataCoverPriority.has(itemId))
          : metadataCoverScanRequested;
      while (metadataCoverWork) {
        try {
          await metadataCoverWork;
        } catch (cause) {
          if (!waiting()) throw cause;
        }
        if (
          !waiting() ||
          !observationActive ||
          closing ||
          disposed ||
          options.disposalSignal?.aborted
        )
          return;
      }
      const observationSignal = options.disposalSignal
        ? AbortSignal.any([observationController.signal, options.disposalSignal])
        : observationController.signal;
      // Publish the shared work before taking the next pending window so every
      // waiter released by the previous work can see which targets need it.
      const attempt = Promise.resolve().then(async () => {
        let cursor: ItemId | undefined;
        let scanning = false;
        let passProgress = 0;
        const staleInputs = new Map<ItemId, string>();
        while (true) {
          if (observationSignal.aborted) return;
          throwIfAdmissionClosed();
          const priority = [...metadataCoverPriority].toSorted().slice(0, METADATA_COVER_ID_WINDOW);
          if (!priority.length && !scanning) {
            if (!metadataCoverScanRequested) return;
            metadataCoverScanRequested = false;
            scanning = true;
            cursor = undefined;
            passProgress = 0;
          }
          // Consume before awaiting so a new request for this identity cannot be erased.
          for (const itemId of priority) metadataCoverPriority.delete(itemId);
          const snapshot = await options.product.readMetadataCoverCandidateInputs({
            libraryId: options.libraryId,
            ...(priority.length
              ? { mode: 'ITEMS' as const, itemIds: priority }
              : { mode: 'SCAN' as const, ...(cursor ? { afterItemId: cursor } : {}) }),
          });
          throwIfAdmissionClosed();
          if (observationSignal.aborted) return;
          if (
            !snapshot.exhausted &&
            (!snapshot.nextCursor || (!priority.length && snapshot.nextCursor === cursor))
          )
            throw new Error('PRODUCT_COVER_DISCOVERY_NO_PROGRESS');
          if (priority.length) {
            const remainingItems = new Set(snapshot.inputs.map((input) => input.itemId));
            for (const itemId of priority) {
              if (!snapshot.exhausted && itemId > snapshot.nextCursor!)
                metadataCoverPriority.add(itemId);
              else if (!remainingItems.has(itemId)) publishMetadataCoverReady(itemId);
            }
          } else cursor = snapshot.nextCursor;

          if (snapshot.inputs.length) {
            const { materializeMetadataCoverCandidates } = await import('@/data/markdown');
            let entries: MetadataCoverCandidateCommitRequest['entries'][number][] = [];
            let characters = 0;
            const flush = async () => {
              if (!entries.length || observationSignal.aborted) return;
              throwIfAdmissionClosed();
              const result = await runMainMutation(() =>
                options.product.commitMetadataCoverCandidates({
                  libraryId: options.libraryId,
                  entries,
                }),
              );
              if (observationSignal.aborted) return;
              if (
                result.committedItemIds.length &&
                (metadataCoverObservers.size || metadataCoverScanObservers.size)
              ) {
                const committed = new Set(result.committedItemIds);
                for (const entry of entries)
                  if (entry.bindings?.length && committed.has(entry.itemId))
                    reportMetadataCoverWork(entry.itemId, 'done');
              }
              for (const itemId of result.committedItemIds) publishMetadataCoverReady(itemId);
              for (const itemId of result.alreadyCurrentItemIds) publishMetadataCoverReady(itemId);
              for (const itemId of result.staleItemIds) {
                const input = entries.find((entry) => entry.itemId === itemId)!;
                if (staleInputs.get(itemId) === input.expectedToken) continue;
                staleInputs.set(itemId, input.expectedToken);
                metadataCoverPriority.add(itemId);
              }
              passProgress += result.committedItemIds.length;
              entries = [];
              characters = 0;
              if (result.committedItemIds.length && !disposed) {
                try {
                  if (!observationSignal.aborted) {
                    const sourceIds = await options.product.readFileReferenceSourceIds(
                      result.committedItemIds,
                    );
                    if (sourceIds.length && !observationSignal.aborted)
                      await refreshSourceConsumers({ sourceIds }, observationSignal);
                  }
                  const notify = options.onMetadataCoverCandidatesCommitted;
                  if (notify) void dispatchSearchHandoff(() => notify(result.committedItemIds));
                } catch (cause) {
                  runtimeDiagnostics.error('IKU_PRODUCT_COVER_PUBLICATION_FAILED', cause);
                }
              }
            };
            for (const input of snapshot.inputs) {
              throwIfAdmissionClosed();
              if (observationSignal.aborted) break; // Leave unread work pending for the next observation.
              if (staleInputs.get(input.itemId) === input.expectedToken) continue;
              let representation: ReturnType<typeof materializeMetadataCoverCandidates>;
              const bindings: { ordinal: number; targetItemId: ItemId }[] = [];
              try {
                representation = materializeMetadataCoverCandidates(input.orderedMetadata);
                if (representation.targets?.length && options.host.resolveBodyAttachment) {
                  const origin = (await runtime.readItemDisplayLocations([input.reference]))[0]
                    ?.location;
                  const indexed =
                    origin?.kind === 'EXTERNAL'
                      ? new Map(
                          (
                            await options.product.readLocalLinkCandidates(
                              input.itemId,
                              representation.targets,
                            )
                          ).map((candidate) => [candidate.target, candidate]),
                        )
                      : undefined;
                  const targets = new Map<
                    string,
                    Awaited<ReturnType<typeof admitMarkdownAttachment>>
                  >();
                  if (origin)
                    for (const [ordinal, target] of representation.targets.entries()) {
                      throwIfAdmissionClosed();
                      if (!observationActive) return;
                      const candidate = indexed?.get(target);
                      if (candidate) {
                        if (candidate.assetKind === 'IMAGE' || candidate.assetKind === 'VIDEO')
                          bindings.push({ ordinal, targetItemId: candidate.itemId });
                        continue;
                      }
                      const path = await options.host.resolveBodyAttachment(
                        origin,
                        target,
                        'cover',
                        observationSignal,
                      );
                      if (!path) continue;
                      let admitted = targets.get(path);
                      if (admitted === undefined) {
                        admitted = await admitMarkdownAttachment(
                          path,
                          observationController.signal,
                        );
                        targets.set(path, admitted);
                      }
                      if (admitted?.itemId && admitted.itemId !== input.itemId) {
                        const item = (await options.product.readItemsById([admitted.itemId]))[0];
                        if (item && (item.assetKind === 'IMAGE' || item.assetKind === 'VIDEO'))
                          bindings.push({ ordinal, targetItemId: admitted.itemId });
                      }
                    }
                }
              } catch (cause) {
                if (observationSignal.aborted) return;
                throwIfAdmissionClosed();
                runtimeDiagnostics.error(
                  'IKU_PRODUCT_COVER_MATERIALIZATION_FAILED',
                  input.itemId,
                  cause,
                );
                reportMetadataCoverWork(input.itemId, 'warn');
                continue;
              }
              const size = JSON.stringify(representation).length;
              if (size > METADATA_COVER_BATCH_CHARACTERS) await flush();
              entries.push({
                itemId: input.itemId,
                expectedToken: input.expectedToken,
                representation,
                bindings,
              });
              characters += size;
              if (
                characters >= METADATA_COVER_BATCH_CHARACTERS ||
                pendingFolderCovers.has(input.itemId)
              )
                await flush();
            }
            // View exit doesn't veto an already computed, current Product representation.
            await flush();
          }
          if (!priority.length && snapshot.exhausted) {
            scanning = false;
            cursor = undefined;
            // Revisit earlier identities only after committed progress or a real new trigger.
            // Stale/no-progress work stops; no invented retry count, delay or hot loop.
            if (passProgress) metadataCoverScanRequested = true;
          }
        }
      });
      metadataCoverWork = attempt
        .catch((cause) => {
          if (!disposed && !options.disposalSignal?.aborted)
            runtimeDiagnostics.error('IKU_PRODUCT_COVER_MATERIALIZATION_FAILED', cause);
          throw cause;
        })
        .finally(() => {
          metadataCoverWork = null;
        });
      return metadataCoverWork;
    };

    const ensureMetadataCoverCandidates = async (
      itemIds?: readonly ItemId[],
      observe?: MetadataCoverObserver,
    ) => {
      if (!observe) return materializeMetadataCovers(itemIds);
      if (itemIds) {
        for (const itemId of itemIds) {
          const listeners = metadataCoverObservers.get(itemId) ?? new Set<MetadataCoverObserver>();
          listeners.add(observe);
          metadataCoverObservers.set(itemId, listeners);
        }
      } else metadataCoverScanObservers.add(observe);
      try {
        await materializeMetadataCovers(itemIds);
      } finally {
        if (itemIds) {
          for (const itemId of itemIds) {
            const listeners = metadataCoverObservers.get(itemId);
            listeners?.delete(observe);
            if (listeners?.size === 0) metadataCoverObservers.delete(itemId);
          }
        } else metadataCoverScanObservers.delete(observe);
      }
    };

    const repositories = async () => {
      if (disposed) throw new Error('PRODUCT_SOURCE_INGESTION_RUNTIME_DISPOSED');
      return { materialization: options.product, continuity: options.product };
    };

    const resolveCurrentRoutes = async (
      snapshot: Pick<ProductSourceDomainSnapshot, 'sources'>,
      stateInput?: ProductDeviceSourceState,
      resolveRoute = options.host.createRouteBatch?.() ??
        options.host.resolveRuntimeRoute.bind(options.host),
    ): Promise<ReadonlyMap<SourceId, ProductSourceRuntimeRoute>> => {
      const state = stateInput ?? (await options.product.readDeviceSourceState());
      const entries = await Promise.all(
        snapshot.sources.map(
          async (source) =>
            [
              source.sourceId,
              await resolveRoute(
                state.sources[source.sourceId]?.binding?.rootRealPath,
                source.targetKind,
                source,
              ),
            ] as const,
        ),
      );
      return new Map(entries);
    };

    const buildSourcePositions = (
      snapshot: ProductSourceDomainSnapshot,
      state: ProductDeviceSourceState,
      routes: ReadonlyMap<SourceId, ProductSourceRuntimeRoute>,
    ): KnowledgeMutationRequest['sourcePositions'] => {
      if (!options.host.compareResolvedSourceRoots) return undefined;
      const roots = visibleDeviceSources(snapshot, state).flatMap(({ sourceId, targetKind }) => {
        const route = routes.get(sourceId);
        return !route || route.kind === 'UNAVAILABLE'
          ? []
          : [{ sourceId, targetKind, rootRealPath: route.rootRealPath }];
      });
      return {
        sourceFingerprint: knowledgeSourcePositionFingerprint(snapshot),
        knownSourceIds: roots.map((root) => root.sourceId),
        mappings: options.host.compareResolvedSourceRoots(roots, [
          ...new Set(snapshot.mounts.map((mount) => mount.sourceId)),
        ]),
      };
    };

    const recoverContinuity = async (
      sourceId: SourceId,
    ): Promise<CommittedProductContinuitySnapshot | null> => {
      const { continuity } = await repositories();
      const snapshot = await continuity.read(sourceId);
      if (!snapshot) return null;
      return snapshot;
    };

    interface ObservationConfiguration {
      readonly externalRoots: readonly (readonly [
        string,
        SourceId,
        ProductSourceTargetKind,
        boolean,
      ])[];
      readonly vaultSources: readonly ProductSourceVaultObservationSourceInput[];
      readonly fingerprint: string;
    }

    const readCommittedProjection = async () => {
      const projection = await options.product.readSpaceMountProjection();
      return {
        affectedResolvedSourceIds: [
          ...new Set(projection.scopes.map((scope) => scope.resolvedSourceId)),
        ],
      };
    };

    const prepareObservationConfiguration = (): Promise<ObservationConfiguration> =>
      runDurableMutation(async () => {
        const [portableSnapshot, state] = await Promise.all([
          options.product.readDomainSnapshot('MOUNT_TOPOLOGY'),
          options.product.readDeviceSourceState(),
        ]);
        const visibleSources = visibleDeviceSources(portableSnapshot, state);
        const routes = await resolveCurrentRoutes({ sources: visibleSources }, state);
        const routedSources = visibleSources.map((source) => ({
          source,
          enabled: state.sources[source.sourceId]?.enabled ?? false,
          route: routes.get(source.sourceId)!,
        }));
        // Reuse the existing Main writer and already-resolved roots. No filesystem scan,
        // extra watcher, Portable field, or consumer-local position authority is introduced.
        const sourcePositions = buildSourcePositions(portableSnapshot, state, routes);
        if (sourcePositions) {
          const committed = await options.product.commitKnowledgeMutation({
            libraryId: options.libraryId,
            domainOperations: [],
            materializationBatches: [],
            c01: { mode: 'NONE' },
            sourcePositions,
          });
          if (committed.projection?.status === 'COMMITTED') {
            await notifyCommitted(committed.projection.affectedResolvedSourceIds, {
              domainOperationKinds: [],
              materializedSourceIds: [],
              projectionChanged: true,
            });
            const updatedState = await options.product.readDeviceSourceState();
            for (const entry of routedSources)
              entry.enabled = updatedState.sources[entry.source.sourceId]?.enabled ?? false;
          }
        }
        const externalRoots = routedSources
          .flatMap(
            ({
              source,
              enabled,
              route,
            }): (readonly [string, SourceId, ProductSourceTargetKind, boolean])[] => {
              const root =
                route.kind === 'EXTERNAL_FS'
                  ? route.rootRealPath
                  : route.kind === 'UNAVAILABLE'
                    ? route.observationRoot
                    : undefined;
              return enabled && root
                ? [
                    [
                      root,
                      source.sourceId,
                      source.targetKind,
                      route.kind === 'UNAVAILABLE',
                    ] as const,
                  ]
                : [];
            },
          )
          .toSorted(([leftRoot, leftSourceId], [rightRoot, rightSourceId]) =>
            leftRoot === rightRoot
              ? leftSourceId.localeCompare(rightSourceId)
              : leftRoot.localeCompare(rightRoot),
          );
        const vaultSources = routedSources
          .flatMap(({ source, enabled, route }): ProductSourceVaultObservationSourceInput[] => {
            if (route.kind === 'VAULT_API') {
              return [
                {
                  sourceId: source.sourceId,
                  bindingKind: 'VAULT_RELATIVE' as const,
                  vaultLocator: route.currentVaultLocator,
                  targetKind: source.targetKind,
                  enabled,
                },
              ];
            }
            return route.kind === 'EXTERNAL_FS'
              ? [
                  {
                    sourceId: source.sourceId,
                    bindingKind: 'EXTERNAL_ABSOLUTE' as const,
                    externalDeviceLocator: route.rootRealPath,
                    targetKind: source.targetKind,
                  },
                ]
              : [];
          })
          .toSorted((left, right) => left.sourceId.localeCompare(right.sourceId));
        return {
          externalRoots,
          vaultSources,
          fingerprint: JSON.stringify([externalRoots, vaultSources]),
        };
      });

    const applyObservationConfiguration = async (configuration: ObservationConfiguration) => {
      throwIfDisposed();
      if (!observationActive) return;
      rootToSource = new Map(
        configuration.externalRoots.map(([root, sourceId, , missing]) => [
          root,
          { sourceId, missing },
        ]),
      );
      if (externalObservation) {
        await externalObservation.replaceRoots(
          [
            ...configuration.externalRoots.map(([root]) => root),
            ...(options.portableStore.transportRoot ? [options.portableStore.transportRoot] : []),
          ],
          {
            startTime: observationStartTime,
            reconcileAddedRoots: false,
            wakeOnlyRoots: options.portableStore.transportRoot
              ? [options.portableStore.transportRoot]
              : [],
            files: configuration.externalRoots
              .filter(([, , targetKind]) => targetKind === 'FILE')
              .map(([root]) => root),
            missing: configuration.externalRoots
              .filter(([, , , missing]) => missing)
              .map(([root]) => root),
          },
        );
      }
      if (vaultObservation) await vaultObservation.replaceSources(configuration.vaultSources);
    };

    const syncObservations = async () => {
      if (!observationActive) return;
      const capturedEpoch = observationEpoch;
      let configuration = await prepareObservationConfiguration();
      while (true) {
        if (!observationActive || capturedEpoch !== observationEpoch) return;
        await applyObservationConfiguration(configuration);
        const latest = await prepareObservationConfiguration();
        if (latest.fingerprint === configuration.fingerprint) return;
        configuration = latest;
      }
    };

    const refreshSourceConsumers = async (
      target?: SourceId | { readonly sourceIds: readonly SourceId[] },
      observationSignal?: AbortSignal,
    ) => {
      await syncObservations();
      if (observationSignal?.aborted) return;
      if (typeof target === 'string') await ingestSource(target);
      else {
        const sourceIds =
          target?.sourceIds ??
          Object.keys((await options.product.readDeviceSourceState()).sources).map(parseSourceId);
        if (sourceIds.length)
          void dispatchSearchHandoff(async () => {
            if (observationSignal?.aborted) return;
            await options.onSourceConsumersChanged?.([...new Set(sourceIds.map(parseSourceId))]);
          });
      }
    };

    const readIngestionContext = async (
      sourceId: SourceId,
      locators: readonly RelativeLocatorKey[] = [],
    ) => {
      const basis = await options.product.readSourceIngestionContext({ sourceId, locators });
      const { state } = basis;
      const source = basis.sources.find((entry) => entry.sourceId === sourceId);
      if (!source) {
        if (
          (await options.product.readSourceRetirements()).some(
            (entry) => entry.sourceId === sourceId,
          )
        )
          throw sourceRetired;
        throw new Error('PRODUCT_SOURCE_NOT_REGISTERED');
      }
      const deviceSource = sourceEntryOrFail(state, sourceId);
      const byId = new Map(basis.sources.map((entry) => [entry.sourceId, entry]));
      const shadows = basis.sources
        .filter(
          (entry) =>
            entry.sourceId !== sourceId && isProductSourceDescendantOf(entry, sourceId, byId),
        )
        .map((entry) => hostSourceInput(entry, state.sources[entry.sourceId]));
      const route = await options.host.resolveRuntimeRoute(
        deviceSource.binding?.rootRealPath,
        source.targetKind,
        source,
      );
      return {
        basis,
        source,
        deviceSource,
        shadows,
        route,
        token: JSON.stringify([source, shadows, route]),
      };
    };

    const commitAcquisition = async (
      candidate: ProductSourceAcquisitionCandidate,
      captured: Awaited<ReturnType<typeof readIngestionContext>>,
      recovery: boolean,
      signal: AbortSignal | undefined,
      targetDemand: boolean,
      progress?:
        | ReadonlySet<SourceProgressRange>
        | (() => ReadonlySet<SourceProgressRange> | undefined),
    ): Promise<ProductSourceIngestionAttemptResult> => {
      const sourceId = candidate.source.sourceId;
      const coverSignal = options.disposalSignal
        ? AbortSignal.any([observationController.signal, options.disposalSignal])
        : observationController.signal;
      const completed = await runMainMutation(
        async () => {
          admitObservation(signal);
          const locators = [
            ...new Set(
              candidate.items
                .flatMap((item) => [
                  item.relativeLocatorKey,
                  ...(item.trustedPreviousLocatorKey ? [item.trustedPreviousLocatorKey] : []),
                ])
                .concat(candidate.confirmedAbsentLocatorKeys ?? []),
            ),
          ];
          const current = await readIngestionContext(sourceId, locators);
          // An explicitly admitted file can gain an observation consumer while being read.
          if (
            JSON.stringify(candidate.source) !== JSON.stringify(current.source) ||
            captured.token !== current.token ||
            (!targetDemand && (!captured.deviceSource.enabled || !current.deviceSource.enabled))
          )
            return null;
          if (candidate.stage === 'CONTENT') {
            for (const item of candidate.items) {
              const old = captured.basis.items.find(
                (row) => row.relativeLocatorKey === item.relativeLocatorKey,
              );
              const now = current.basis.items.find(
                (row) => row.relativeLocatorKey === item.relativeLocatorKey,
              );
              if (
                !old ||
                !now ||
                old.itemId !== now.itemId ||
                old.lastSeenRevision !== now.lastSeenRevision
              )
                return null;
            }
          }
          // Only this page is revalidated under the existing writer lane; no content IO here.
          const changes = [
            ...candidate.items.map((item) => ({
              relativeLocatorKey: item.relativeLocatorKey,
              expectedPresence: 'PRESENT' as const,
            })),
            ...(candidate.confirmedAbsentLocatorKeys ?? []).map((relativeLocatorKey) => ({
              relativeLocatorKey,
              expectedPresence: 'ABSENT' as const,
            })),
          ];
          if (changes.length) {
            let checked = 0;
            for await (const check of options.host.acquire(
              current.source,
              { route: current.route, stage: 'DISCOVERY', signal, reliableChanges: false },
              current.shadows,
              { kind: 'ITEM_HINTS', changes },
            )) {
              if (check.status === 'stale') return null;
              if (check.candidate.availability !== candidate.availability) return null;
              for (const item of check.candidate.items) {
                const before = candidate.items.find(
                  (row) => row.relativeLocatorKey === item.relativeLocatorKey,
                );
                if (
                  !before ||
                  before.sizeBytes !== item.sizeBytes ||
                  before.mtimeMs !== item.mtimeMs ||
                  (before.birthtimeMs ?? null) !== (item.birthtimeMs ?? null) ||
                  before.trustedRenameWitnessId !== item.trustedRenameWitnessId ||
                  before.trustedPreviousLocatorKey !== item.trustedPreviousLocatorKey
                )
                  return null;
                checked++;
              }
              checked += check.candidate.confirmedAbsentLocatorKeys?.length ?? 0;
            }
            if (checked !== changes.length) return null;
          }
          admitObservation(signal);
          const admission = admitProductSourceCandidate({
            candidate,
            committed: { items: current.basis.items },
            priorItems: Object.fromEntries(
              current.basis.items
                .filter((row) => row.continuity !== 'UNKNOWN')
                .map((row) => [
                  row.relativeLocatorKey,
                  {
                    itemId: row.itemId,
                    continuity: row.continuity as 'PRESENT' | 'ADMITTED_MISSING',
                  },
                ]),
            ),
          });
          const batch = materializationBatchForAdmission(
            options.libraryId,
            current.basis.revision,
            admission,
            new Map(
              current.basis.items
                .filter((row) => row.continuity !== 'UNKNOWN')
                .map((row) => [
                  row.itemId,
                  { ...row, continuity: row.continuity as 'PRESENT' | 'ADMITTED_MISSING' },
                ]),
            ),
          );
          const previousBodySources =
            candidate.stage === 'CONTENT' && options.host.resolveBodyAttachment
              ? await options.product.readFileReferenceSourceIds(
                  batch.items.map((item) => item.itemId),
                )
              : [];
          const mutation = await commitKnowledge(
            admission.domainOperations,
            {
              sources: [
                {
                  sourceId,
                  binding: admission.binding,
                  enabled: current.deviceSource.enabled,
                  ...(recovery &&
                  candidate.stage === 'DISCOVERY' &&
                  batch.scopeResult === 'COMPLETE_SUCCESS'
                    ? { lastSuccessfulFullAt: Date.now() }
                    : current.deviceSource.lastSuccessfulFullAt === undefined
                      ? {}
                      : { lastSuccessfulFullAt: current.deviceSource.lastSuccessfulFullAt }),
                },
              ],
            },
            [batch],
          );
          const result = mutation.materializations[0];
          if (!result || result.status !== 'COMMITTED')
            throw new Error('PRODUCT_MATERIALIZATION_STALE');
          if (admission.consumedRenameWitnessIds.length)
            options.host.acknowledgeRenameWitnesses(admission.consumedRenameWitnessIds);
          if (candidate.stage === 'CONTENT' && options.onWebPreviewCandidates) {
            const baseline = new Set(result.initialWebPreviewItemIds);
            const items: Pick<FolderCoverCandidate, 'itemId' | 'addedWebUrls'>[] = [
              ...(result.dailyWebCoverItems ?? []),
            ];
            for (const item of batch.items) {
              if (!baseline.has(item.itemId)) continue;
              const mount = [...initialCoverMounts].some(
                (entry) =>
                  entry.sourceId === sourceId &&
                  entry.collecting &&
                  relativeLocatorScopeContains(entry.scope, item.relativeLocatorKey) &&
                  !entry.excluded.some((scope) =>
                    relativeLocatorScopeContains(scope, item.relativeLocatorKey),
                  ),
              );
              if (mount || initialCoverSources.has(sourceId) || rebuildSources.has(sourceId))
                items.push({ itemId: item.itemId });
            }
            if (items.length) options.onWebPreviewCandidates(items);
          }
          const ranges = typeof progress === 'function' ? progress() : progress;
          const progressByItem = ranges?.size ? new Map<ItemId, TaskProgress>() : undefined;
          if (progressByItem && ranges)
            for (const item of batch.items) {
              const task = activeProgressRanges(ranges, item.relativeLocatorKey);
              if (task) progressByItem.set(item.itemId, task);
            }
          const folderCovers = new Map<ItemId, PendingFolderCover>();
          if (
            candidate.stage === 'CONTENT' &&
            !coverSignal.aborted &&
            options.onInitialFolderCoverCandidates
          ) {
            const daily = new Map(result.dailyWebCoverItems?.map((item) => [item.itemId, item]));
            for (const item of batch.items) {
              const { itemId, contentSha256, relativeLocatorKey } = item;
              if (item.assetKind !== 'MARKDOWN' || item.presence !== 'PRESENT' || !contentSha256) {
                discardFolderCover(itemId);
                continue;
              }
              const prior = current.basis.items.find((row) => row.itemId === itemId);
              const pendingFolderCover = pendingFolderCovers.get(itemId);
              const first = pendingFolderCover?.items.find(
                (cover) => cover.observedAt === undefined,
              );
              const items: FolderCoverCandidate[] = [];
              if (first) {
                if (
                  pendingFolderCover?.sourceId === sourceId &&
                  pendingFolderCover.relativeLocatorKey === relativeLocatorKey &&
                  first.bodySha256 === contentSha256 &&
                  first.mountCurrent?.() !== false
                )
                  items.push(first);
              } else if (prior && prior.contentFactsRevision == null) {
                const matches = [...initialCoverMounts].filter(
                  (mount) =>
                    mount.sourceId === sourceId &&
                    mount.collecting &&
                    relativeLocatorScopeContains(mount.scope, relativeLocatorKey) &&
                    !mount.excluded.some((scope) =>
                      relativeLocatorScopeContains(scope, relativeLocatorKey),
                    ),
                );
                if (matches.length || initialCoverSources.has(sourceId)) {
                  for (const mount of matches) mount.activeDemands++;
                  let released = false;
                  items.push({
                    itemId,
                    bodySha256: contentSha256,
                    ...(matches.length
                      ? {
                          releaseDemand: () => {
                            if (released) return;
                            released = true;
                            for (const mount of matches) {
                              mount.activeDemands--;
                              releaseIdleCoverMount(mount);
                            }
                          },
                          mountCurrent: () =>
                            matches.some(
                              (mount) =>
                                initialCoverMounts.has(mount) &&
                                !mount.excluded.some((scope) =>
                                  relativeLocatorScopeContains(scope, relativeLocatorKey),
                                ),
                            ),
                        }
                      : {}),
                  });
                }
              }
              const newest = daily.get(itemId);
              const added = newest && new Set(newest.addedWebUrls.map(ikuKanbanWebUrlKey));
              for (const cover of pendingFolderCover?.items ?? []) {
                if (!cover.addedWebUrls) continue;
                const addedWebUrls = added
                  ? cover.addedWebUrls.filter((url) => !added.has(ikuKanbanWebUrlKey(url)))
                  : cover.addedWebUrls;
                if (addedWebUrls.length) items.push({ ...cover, addedWebUrls });
              }
              if (newest) items.push(newest);
              discardFolderCover(itemId, items);
              if (items.length) {
                const localCoverTask = items.some((cover) => cover.observedAt === undefined)
                  ? progressByItem?.get(itemId)
                  : undefined;
                const rawSettleLocalCover = localCoverTask?.start('covers');
                const settleLocalCover: SettleTaskStep | undefined = rawSettleLocalCover
                  ? (outcome = 'done', count) => {
                      if (outcome === 'done') localCoverTask!.advance('covers', [itemId]);
                      rawSettleLocalCover(outcome, count);
                    }
                  : undefined;
                const cover: PendingFolderCover = {
                  items,
                  sourceId,
                  relativeLocatorKey,
                  revision: result.committedRevision,
                  contentFactsRevision:
                    item.contentChanged === false
                      ? prior?.contentFactsRevision
                      : result.committedRevision,
                  metadataReady: false,
                  referencesReady: false,
                  ...(settleLocalCover ? { settleLocalCover } : {}),
                };
                pendingFolderCovers.set(itemId, cover);
                folderCovers.set(itemId, cover);
              }
            }
          }
          if (candidate.stage === 'DISCOVERY' && batch.scopeResult === 'COMPLETE_SUCCESS')
            initialBaselinePendingSourceIds?.delete(sourceId);
          return {
            folderCovers,
            handoff: {
              sourceId,
              revision: result.committedRevision,
              scopeResult: batch.scopeResult,
              stage: candidate.stage ?? 'CONTENT',
              ...(result.changedItemIds === undefined
                ? {}
                : {
                    changedItemIds: [
                      ...new Set([
                        ...result.changedItemIds,
                        ...admission.domainOperations.flatMap((operation) =>
                          operation.kind === 'REGISTER_ITEM' ||
                          operation.kind === 'SET_ITEM_LOCATION' ||
                          operation.kind === 'RETIRE_ITEM'
                            ? [operation.itemId]
                            : [],
                        ),
                      ]),
                    ],
                  }),
              ...(result.sourceChanged === undefined
                ? {}
                : {
                    sourceChanged:
                      result.sourceChanged ||
                      !sameKnowledgeSourceBinding(current.deviceSource.binding, admission.binding),
                  }),
            },
            itemIds: batch.items.map((item) => item.itemId),
            previousBodySources,
            progressByItem,
          };
        },
        false,
        targetDemand ? 0 : foregroundWritePriority,
      );
      if (!completed) return { status: 'STALE_DISCARDED', sourceId };
      const handoff = completed.handoff;
      const activeItems =
        completed.progressByItem &&
        [...completed.progressByItem].filter(([, entry]) => entry.isActive());
      const task = activeItems?.[0]?.[1];
      const observedItemIds = task ? new Set(activeItems?.map(([itemId]) => itemId)) : undefined;
      if (handoff.stage === 'CONTENT' && task && observedItemIds?.size)
        task.advance('content', observedItemIds);
      const changedItems = handoff.changedItemIds ?? completed.itemIds;
      const changedObserved =
        !!observedItemIds && changedItems.some((id) => observedItemIds.has(id));
      const settleCovers =
        handoff.stage === 'CONTENT' && changedObserved ? task?.start('covers') : undefined;
      const settleGeocode = handoff.stage === 'CONTENT' ? task?.start('content') : undefined;
      const settleAttachments = changedObserved ? task?.start('relations') : undefined;
      const observed = task &&
        observedItemIds && {
          task,
          itemIds: observedItemIds,
          ...(settleCovers ? { settleCovers } : {}),
          ...(settleGeocode ? { settleGeocode } : {}),
          ...(settleAttachments ? { settleAttachments } : {}),
        };
      const releaseRelations =
        handoff.stage === 'CONTENT' || handoff.changedItemIds?.length
          ? task?.start('relations')
          : undefined;
      const releaseMetadata = handoff.stage === 'CONTENT' ? task?.start('covers') : undefined;
      const settleUndeliveredCovers = (
        readiness: 'metadataReady' | 'referencesReady',
        outcome: 'warn' | 'skipped',
      ) => {
        for (const [itemId, cover] of completed.folderCovers)
          if (pendingFolderCovers.get(itemId) === cover && !cover[readiness])
            discardFolderCover(itemId, [], outcome);
      };
      // Search consumes committed names immediately; content-only consumers keep their original Owner.
      if (handoff.stage === 'CONTENT') {
        let outcome: 'done' | 'skipped' | 'warn' = 'skipped';
        void ensureMetadataCoverCandidates(
          completed.itemIds,
          observed &&
            ((result, itemId) => {
              if (!observed.itemIds.has(itemId)) return;
              if (result === 'done') observed.task.advance('covers', [itemId]);
              if (outcome !== 'warn') outcome = result;
            }),
        ).then(
          () => {
            releaseMetadata?.(coverSignal.aborted ? 'skipped' : outcome);
            settleUndeliveredCovers('metadataReady', 'skipped');
          },
          () => {
            releaseMetadata?.(coverSignal.aborted ? 'skipped' : 'warn');
            settleUndeliveredCovers('metadataReady', coverSignal.aborted ? 'skipped' : 'warn');
          },
        );
      }
      // Main holds the recoverable inputs; media production owns its bounded admission.
      void dispatchSearchHandoff(() => options.onCommittedSource?.(handoff));
      if (handoff.stage === 'CONTENT') {
        referenceAcquisitions.set(sourceId, (referenceAcquisitions.get(sourceId) ?? 0) + 1);
        publishActivity();
      }
      void dispatchSearchHandoff(async () => {
        let failedReferences = false;
        const changedRelationItems = new Set<ItemId>();
        const publications = [
          dispatchSearchHandoff(async () => {
            try {
              await options.onCommittedItems?.(
                {
                  ...handoff,
                  itemIds: completed.itemIds,
                  ...(observed ? { progress: observed } : {}),
                },
                queryProductTargetRecovery,
              );
            } finally {
              settleCovers?.('skipped');
              settleGeocode?.('skipped');
              settleAttachments?.('skipped');
            }
          }),
        ];
        const publishReferences = (itemId: ItemId, fromObservedTarget = false) => {
          if (fromObservedTarget || observed?.itemIds.has(itemId)) changedRelationItems.add(itemId);
          publications.push(
            dispatchSearchHandoff(() =>
              options.onCommittedItems?.(
                {
                  ...handoff,
                  itemIds: [itemId],
                  changedItemIds: [itemId],
                  referencesOnly: true,
                  sourceChanged: false,
                },
                queryProductTargetRecovery,
              ),
            ),
          );
        };
        try {
          if (handoff.stage === 'CONTENT') {
            await reconcileBodyReferences(completed.itemIds, {
              previousSourceIds: completed.previousBodySources,
              expectedRevision: handoff.revision,
              expectedCovers: completed.folderCovers,
              lateSignal: coverSignal,
              onBound: (itemId, changed) => {
                if (changed) publishReferences(itemId);
                const ready = completed.folderCovers.get(itemId);
                if (!coverSignal.aborted && ready && pendingFolderCovers.get(itemId) === ready) {
                  ready.referencesReady = true;
                  publishFolderCoverReady(itemId, ready);
                }
              },
            });
          }
          if (handoff.changedItemIds?.length) {
            await bindLateLocalLinks(
              handoff.changedItemIds,
              publishReferences,
              coverSignal,
              observed?.itemIds,
            );
          }
        } catch (cause) {
          if (isObservationCancellation(cause, coverSignal, options.disposalSignal)) return;
          failedReferences = true;
          throw cause;
        } finally {
          settleUndeliveredCovers(
            'referencesReady',
            coverSignal.aborted || !failedReferences ? 'skipped' : 'warn',
          );
          if (!coverSignal.aborted && changedRelationItems.size)
            observed?.task.advance('relations', changedRelationItems);
          releaseRelations?.(
            coverSignal.aborted
              ? 'skipped'
              : failedReferences
                ? 'warn'
                : changedRelationItems.size
                  ? 'done'
                  : 'skipped',
          );
          await Promise.all(publications);
          if (handoff.stage === 'CONTENT') {
            const remaining = referenceAcquisitions.get(sourceId)! - 1;
            if (remaining) referenceAcquisitions.set(sourceId, remaining);
            else referenceAcquisitions.delete(sourceId);
            publishActivity();
          }
        }
      });
      const result = {
        status: 'COMMITTED' as const,
        sourceId,
        revision: handoff.revision,
        scopeResult: handoff.scopeResult,
      };
      if (handoff.stage === 'DISCOVERY') active.get(sourceId)?.resolveFirstCommit(result);
      return result;
    };

    const waitForContentAdmission = async (sourceId: SourceId, signal?: AbortSignal) => {
      if (!options.hostScheduling) return;
      const cancellation = AbortSignal.any([
        ...(signal ? [signal] : []),
        ...(options.disposalSignal ? [options.disposalSignal] : []),
      ]);
      let delayMs = 0;
      for (;;) {
        admitObservation(cancellation);
        if (closing) throw observationCancelled;
        await drainPriorityTargets(sourceId);
        const result = await new Promise<'ELIGIBLE' | 'DEFERRED' | 'TARGET'>((resolveResult) => {
          let cancel: (() => void) | undefined;
          const entry = active.get(sourceId);
          const finish = (value: 'ELIGIBLE' | 'DEFERRED' | 'TARGET') => {
            cancel?.();
            cancellation.removeEventListener('abort', abort);
            if (entry?.wake === wake) entry.wake = undefined;
            resolveResult(value);
          };
          const wake = () => finish('TARGET');
          const abort = () => finish('DEFERRED');
          if (entry) entry.wake = wake;
          cancellation.addEventListener('abort', abort, { once: true });
          cancel = options.hostScheduling!.scheduleBackgroundAdmission(
            { purpose: 'SOURCE_CONTENT', delayMs },
            finish,
          );
          if (cancellation.aborted) abort();
          else if (entry?.targets.length) wake();
        });
        admitObservation(cancellation);
        if (result === 'ELIGIBLE' && !c01.isSyncInProgress) return;
        delayMs = result === 'TARGET' ? 0 : 3_000;
      }
    };

    const contentInputKey = (
      context: Awaited<ReturnType<typeof readIngestionContext>>,
      change: ProductSourceAcquisitionIntent['changes'][number],
    ) => {
      const prior = context.basis.items.find(
        (row) => row.relativeLocatorKey === change.relativeLocatorKey,
      );
      return JSON.stringify([context.token, prior?.itemId, prior?.lastSeenRevision, change]);
    };

    const enqueueContent = async (
      sourceId: SourceId,
      change: ProductSourceAcquisitionIntent['changes'][number],
      recovery: boolean,
      signal: AbortSignal | undefined,
      targetDemand: boolean,
      onlyPending: boolean,
      discardedInputs: ReadonlySet<string>,
      background: boolean,
      progress?: ReadonlySet<SourceProgressRange>,
    ) => {
      // Precise changes share the bounded queue; only catch-up waits for user idle.
      if (background && !closing) await waitForContentAdmission(sourceId, signal);
      admitObservation(signal);
      if (closing && signal) throw observationCancelled;
      const captured = await readIngestionContext(sourceId, [change.relativeLocatorKey]);
      const prior = captured.basis.items.find(
        (row) => row.relativeLocatorKey === change.relativeLocatorKey,
      );
      if (onlyPending && prior?.contentFactsRevision != null) return null;
      const key = contentInputKey(captured, change);
      if (discardedInputs.has(key)) return null;
      const capacitySignal =
        signal && options.disposalSignal
          ? AbortSignal.any([signal, options.disposalSignal])
          : (signal ?? options.disposalSignal);
      let job = contentJobs.get(key);
      for (;;) {
        job = contentJobs.get(key);
        if (job?.controller.signal.aborted) {
          await job.work.catch(() => undefined);
          admitObservation(signal);
          continue;
        }
        if (job || contentAcquisitions.size < CONTENT_ACQUISITION_QUEUE_WATERMARK) break;
        if (capacitySignal)
          await waitForCoverQueueCapacity(
            contentAcquisitions,
            CONTENT_ACQUISITION_QUEUE_WATERMARK,
            capacitySignal,
          );
        else await contentAcquisitions.onSizeLessThan(CONTENT_ACQUISITION_QUEUE_WATERMARK);
        admitObservation(signal);
        if (closing && signal) throw observationCancelled;
      }
      if (!job) {
        const controller = new AbortController();
        const created = {
          key,
          sourceId,
          controller,
          started: false,
          consumers: 0,
          progress: progress ? new Set([progress]) : undefined,
          work: Promise.resolve<ProductSourceIngestionAttemptResult>({
            status: 'STALE_DISCARDED',
            sourceId,
          }),
        };
        created.work = trackWork(
          (
            contentAcquisitions.add(
              async () => {
                created.started = true;
                admitObservation(controller.signal);
                let result: ProductSourceIngestionAttemptResult = {
                  status: 'STALE_DISCARDED',
                  sourceId,
                };
                const current = await readIngestionContext(sourceId, [change.relativeLocatorKey]);
                admitObservation(controller.signal);
                if (
                  onlyPending &&
                  current.basis.items.some(
                    (item) =>
                      item.relativeLocatorKey === change.relativeLocatorKey &&
                      item.itemId === prior?.itemId &&
                      item.continuity === 'PRESENT' &&
                      item.contentFactsRevision != null,
                  )
                )
                  return {
                    status: 'COMMITTED',
                    sourceId,
                    revision: current.basis.revision,
                    scopeResult: 'POSITIVE_ONLY',
                  } as const;
                if (
                  contentInputKey(current, change) !== key ||
                  (!targetDemand &&
                    (!captured.deviceSource.enabled || !current.deviceSource.enabled))
                )
                  return result;
                const pages = options.host.acquire(
                  captured.source,
                  {
                    route: captured.route,
                    stage: 'CONTENT',
                    signal: controller.signal,
                    reliableChanges: true,
                    readTrigger: targetDemand ? 'interactive' : background ? 'reconcile' : 'import',
                  },
                  captured.shadows,
                  { kind: 'ITEM_HINTS', changes: [change] },
                  Object.fromEntries(
                    captured.basis.items.map((row) => [row.relativeLocatorKey, row]),
                  ),
                );
                try {
                  for await (const page of pages) {
                    admitObservation(controller.signal);
                    if (page.status === 'stale')
                      return { status: 'STALE_DISCARDED', sourceId } as const;
                    result = await commitAcquisition(
                      { ...page.candidate, stage: 'CONTENT' },
                      captured,
                      recovery,
                      controller.signal,
                      targetDemand,
                      () => sharedContentProgress(created.progress),
                    );
                    if (result.status !== 'COMMITTED') break;
                  }
                } catch (cause) {
                  if (isObservationCancellation(cause, controller.signal))
                    throw observationCancelled;
                  throw cause;
                }
                return result;
              },
              { priority: background ? 0 : 1, id: key },
            ) as Promise<ProductSourceIngestionAttemptResult>
          ).finally(() => {
            if (contentJobs.get(key) === created) contentJobs.delete(key);
            publishActivity();
          }),
        );
        contentJobs.set(key, created);
        void created.work.catch(() => undefined);
        publishActivity();
        job = created;
      }
      if (progress) {
        job.progress ??= new Set();
        job.progress.add(progress);
      }
      if (!background && !job.started) contentAcquisitions.setPriority(key, 1);
      return job;
    };

    const ingestOnce = async (
      sourceId: SourceId,
      intent?: ProductSourceAcquisitionIntent,
      recovery = false,
      signal?: AbortSignal,
      targetDemand = false,
      progress = new Set<SourceProgressRange>(),
      onDiscovered?: (result: ProductSourceIngestionAttemptResult) => void,
    ): Promise<ProductSourceIngestionAttemptResult> => {
      admitObservation(signal);
      if (targetDemand && intent && intent.changes.length > 1) {
        let result!: ProductSourceIngestionAttemptResult;
        for (const change of intent.changes) {
          result = await ingestOnce(
            sourceId,
            { kind: 'ITEM_HINTS', changes: [change] },
            recovery,
            signal,
            true,
          );
          if (result.status !== 'COMMITTED') break;
        }
        return result;
      }
      const sharedChanges = targetDemand && intent ? intent.changes : [];
      const initial = await readIngestionContext(
        sourceId,
        sharedChanges.map((change) => change.relativeLocatorKey),
      );
      admitObservation(signal);
      if (!initial.deviceSource.enabled && !targetDemand)
        return { status: 'SKIPPED_DISABLED', sourceId };
      const sharesPendingContent =
        sharedChanges.length > 0 &&
        sharedChanges.every((change) => {
          const prior = initial.basis.items.find(
            (row) => row.relativeLocatorKey === change.relativeLocatorKey,
          );
          if (
            change.expectedPresence !== 'PRESENT' ||
            prior?.continuity !== 'PRESENT' ||
            prior.contentFactsRevision != null
          )
            return false;
          const job = contentJobs.get(contentInputKey(initial, change));
          return !!job && !job.controller.signal.aborted;
        });
      let result: ProductSourceIngestionAttemptResult = sharesPendingContent
        ? {
            status: 'COMMITTED',
            sourceId,
            revision: initial.basis.revision,
            scopeResult: 'POSITIVE_ONLY',
          }
        : { status: 'STALE_DISCARDED', sourceId };
      let contentResult: ProductSourceIngestionAttemptResult | undefined;
      let discardedContent: ProductSourceIngestionAttemptResult | undefined;
      const discardedLocators = new Set<RelativeLocatorKey>();
      let contentFailed = false;
      let contentFailure: unknown;
      let acquisitionFailed = false;
      let contentStopped = false;
      const discardedInputs = new Set<string>();
      const contentRequests = new Map<
        Promise<ProductSourceIngestionAttemptResult>,
        Promise<void>
      >();
      let contentProducer: Promise<void> | undefined;
      let contentRequested = false;
      let terminal: ProductSourceAcquisitionCandidate | undefined;
      let terminalContext: Awaited<ReturnType<typeof readIngestionContext>> | undefined;
      let discoveredNotified = false;
      let discoveredResult: ProductSourceIngestionAttemptResult | undefined;
      let detachScan: (() => void) | undefined;
      const notifyDiscovered = (discoveredResult: ProductSourceIngestionAttemptResult) => {
        if (discoveredNotified) return;
        discoveredNotified = true;
        onDiscovered?.(discoveredResult);
        for (const range of progress) range.onDiscovered?.(discoveredResult);
      };
      let finishContent: SettleTaskStep | undefined;
      const acquire = async (
        stage: 'DISCOVERY' | 'CONTENT',
        request?: ProductSourceAcquisitionIntent,
        existingItems?: readonly (ProductSourcePriorItemFact & {
          readonly relativeLocatorKey: RelativeLocatorKey;
        })[],
      ): Promise<boolean> => {
        if (stage === 'CONTENT') {
          if (!request) throw new Error('PRODUCT_CONTENT_ITEM_HINTS_REQUIRED');
          for (const change of request.changes) {
            if (contentStopped || contentFailed) break;
            const job = await enqueueContent(
              sourceId,
              change,
              recovery,
              signal,
              targetDemand,
              !intent || sharesPendingContent,
              discardedInputs,
              !intent && !targetDemand,
              progress,
            );
            if (!job || contentRequests.has(job.work)) continue;
            finishContent ??= activeProgressRanges(progress, change.relativeLocatorKey)?.start(
              'content',
            );
            job.consumers++;
            let detached = false;
            const detach = () => {
              if (detached) return;
              detached = true;
              if (--job.consumers === 0) job.controller.abort(observationCancelled);
            };
            signal?.addEventListener('abort', detach, { once: true });
            if (signal?.aborted) detach();
            const accepted = (async () => {
              try {
                const committed = await job.work;
                admitObservation(signal);
                if (!contentStopped) contentResult = committed;
                if (committed.status !== 'COMMITTED') {
                  discardedLocators.add(change.relativeLocatorKey);
                  if (intent) contentStopped = true;
                  else {
                    discardedContent = committed;
                    discardedInputs.add(job.key);
                    requestContent();
                  }
                } else discardedLocators.delete(change.relativeLocatorKey);
              } catch (cause) {
                contentFailed = true;
                contentFailure = cause;
              } finally {
                signal?.removeEventListener('abort', detach);
                detach();
                contentRequests.delete(job.work);
              }
            })();
            contentRequests.set(job.work, accepted);
          }
          return !contentStopped && !contentFailed;
        }
        if (request && request.changes.length > SOURCE_ACQUISITION_PAGE_LIMIT) {
          for (
            let offset = 0;
            offset < request.changes.length;
            offset += SOURCE_ACQUISITION_PAGE_LIMIT
          )
            if (
              !(await acquire(stage, {
                kind: 'ITEM_HINTS',
                changes: request.changes.slice(offset, offset + SOURCE_ACQUISITION_PAGE_LIMIT),
              }))
            )
              return false;
          return true;
        }
        const captured = await readIngestionContext(
          sourceId,
          existingItems ? [] : request?.changes.map((item) => item.relativeLocatorKey),
        );
        const prior = Object.fromEntries(
          (existingItems ?? captured.basis.items).map((row) => [row.relativeLocatorKey, row]),
        );
        const attemptScanCounts = new Map<object, number>();
        const reportScanCount = (task: TaskProgress, count: number) => {
          const run = task.run;
          attemptScanCounts.set(run, count);
          let bySource = reportedSourceScans.get(run);
          if (!bySource) {
            bySource = new Map();
            reportedSourceScans.set(run, bySource);
          }
          const reported = bySource.get(sourceId) ?? 0;
          if (count > reported) {
            bySource.set(sourceId, count);
            task.advance('scan', count - reported);
          }
        };
        let crawlCount = 0;
        if (!existingItems && !request) {
          const entry = active.get(sourceId);
          const work = entry?.acquisition;
          if (entry && work) {
            const attachProgress = (range: SourceProgressRange) => {
              if (progress.has(range) || !range.task.isActive()) return;
              progress.add(range);
              range.onAttach?.(progress, work);
              if (discoveredResult) range.onDiscovered?.(discoveredResult);
              if (range.wholeSource && crawlCount) reportScanCount(range.task, crawlCount);
            };
            entry.attachProgress = attachProgress;
            detachScan = () => {
              if (entry.attachProgress === attachProgress) entry.attachProgress = undefined;
            };
            const waiting = pendingProgress.get(sourceId);
            pendingProgress.delete(sourceId);
            for (const range of waiting ?? []) attachProgress(range);
          }
        }
        const discovery: ProductSourceHostDeviceInput['discovery'] = existingItems
          ? { kind: 'RECONCILE_EXISTING' }
          : request
            ? { kind: 'ITEM_HINTS' }
            : {
                kind: 'ENUMERATE_NEW',
                readPresentLocators: (keys) =>
                  options.product.readPresentSourceLocators(sourceId, keys),
                async readFilePrior(key) {
                  const page = await options.product.readSourceIngestionItems({
                    sourceId,
                    locators: [key],
                  });
                  return page.items.find((row) => row.continuity === 'PRESENT');
                },
                onEnumeratedPage(items) {
                  const pageCounts = new Map<object, { task: TaskProgress; count: number }>();
                  const locators = new Set<RelativeLocatorKey>();
                  for (const { relativeLocatorKey: locator } of items) {
                    if (locators.has(locator) || hasHiddenPathSegment(locator)) continue;
                    locators.add(locator);
                    const seenRuns = new Set<object>();
                    for (const { task, contains } of progress) {
                      if (seenRuns.has(task.run) || !task.isActive() || !contains(locator))
                        continue;
                      seenRuns.add(task.run);
                      const previous = pageCounts.get(task.run);
                      if (previous) previous.count++;
                      else pageCounts.set(task.run, { task, count: 1 });
                    }
                  }
                  crawlCount += locators.size;
                  for (const [run, { task, count }] of pageCounts)
                    reportScanCount(task, (attemptScanCounts.get(run) ?? 0) + count);
                },
              };
        const acquisition = options.host.acquire(
          captured.source,
          {
            route: captured.route,
            stage,
            signal,
            reliableChanges: intent !== undefined && !targetDemand,
            discovery,
          },
          captured.shadows,
          request,
          prior,
        );
        const pages = acquisition[Symbol.asyncIterator]();
        try {
          for (;;) {
            const next = await pages.next();
            if (next.done) break;
            const page = next.value;

            admitObservation(signal);
            if (page.status === 'stale') {
              result = { status: 'STALE_DISCARDED', sourceId };
              return false;
            }
            const candidate = { ...page.candidate, stage };
            if (!request && stage === 'DISCOVERY' && candidate.scopeResult === 'COMPLETE_SUCCESS') {
              if (initial.source.targetKind === 'FILE') {
                const { confirmedAbsentLocatorKeys: _absences, ...complete } = candidate;
                terminal = { ...complete, items: [], negativeAdmission: 'NONE' };
                if (candidate.items.length || candidate.confirmedAbsentLocatorKeys?.length) {
                  result = await commitAcquisition(
                    { ...candidate, scopeResult: 'POSITIVE_ONLY', negativeAdmission: 'NONE' },
                    captured,
                    recovery,
                    signal,
                    targetDemand,
                    progress,
                  );
                  if (result.status !== 'COMMITTED') return false;
                  if (candidate.items.length) requestContent();
                }
              } else terminal = candidate;
              terminalContext = captured;
              continue;
            }
            if (
              existingItems &&
              candidate.availability === 'AVAILABLE' &&
              candidate.scopeResult === 'POSITIVE_ONLY' &&
              candidate.items.length === 0 &&
              !candidate.confirmedAbsentLocatorKeys?.length
            ) {
              if (!targetDemand) await drainPriorityTargets(sourceId);
              continue;
            }
            result = await commitAcquisition(
              candidate,
              captured,
              recovery,
              signal,
              targetDemand,
              progress,
            );
            if (
              result.status !== 'COMMITTED' ||
              (existingItems && candidate.scopeResult === 'INCOMPLETE')
            )
              return false;
            if (!intent && candidate.items.length) requestContent();
            if (!intent && !targetDemand) await drainPriorityTargets(sourceId);
          }
        } catch (cause) {
          if (isObservationCancellation(cause, signal, options.disposalSignal))
            throw observationCancelled;
          throw cause;
        } finally {
          await pages.return?.();
        }
        return true;
      };
      const requestContent = () => {
        contentRequested = true;
        if (contentProducer || contentFailed || contentStopped) return;
        const work = (async () => {
          do {
            contentRequested = false;
            let afterItemId: ItemId | undefined;
            do {
              admitObservation(signal);
              const page = await options.product.readSourceIngestionItems({
                sourceId,
                afterItemId,
                pendingOnly: true,
              });
              if (
                page.items.length &&
                !(await acquire('CONTENT', {
                  kind: 'ITEM_HINTS',
                  changes: page.items.map((row) => ({
                    relativeLocatorKey: row.relativeLocatorKey,
                    expectedPresence: 'PRESENT',
                  })),
                }))
              )
                return;
              afterItemId = page.nextAfterItemId;
            } while (afterItemId);
            if (closing) return;
          } while (contentRequested);
        })();
        const settled = work
          .catch((cause) => {
            contentFailed = true;
            contentFailure = cause;
          })
          .finally(() => {
            if (contentProducer === settled) contentProducer = undefined;
            if (
              contentRequested &&
              !contentFailed &&
              !contentStopped &&
              !closing &&
              !signal?.aborted
            )
              requestContent();
          });
        contentProducer = settled;
      };
      const settleContent = async () => {
        for (;;) {
          if (!contentProducer && !contentRequests.size) break;
          if (contentProducer) {
            await contentProducer;
            continue;
          }
          if (!intent && !targetDemand) await drainPriorityTargets(sourceId);
          if (!contentRequests.size) break;
          const completed = Promise.allSettled(contentRequests.values());
          const entry = !intent && !targetDemand ? active.get(sourceId) : undefined;
          if (!entry || closing) {
            await completed;
            continue;
          }
          let wake!: () => void;
          const changed = new Promise<void>((resolveChange) => {
            wake = resolveChange;
            entry.wake = wake;
          });
          if (entry.targets.length) wake();
          await Promise.race([completed, changed]);
          if (entry.wake === wake) entry.wake = undefined;
        }
      };
      try {
        // A pending in-flight Item already passed discovery; rediscovery would invalidate its witness.
        if (!sharesPendingContent && !(await acquire('DISCOVERY', intent))) return result;
        if (
          !intent &&
          terminal?.availability === 'AVAILABLE' &&
          initial.source.targetKind !== 'FILE'
        ) {
          let afterItemId: ItemId | undefined;
          do {
            admitObservation(signal);
            const page = await options.product.readSourceIngestionItems({ sourceId, afterItemId });
            admitObservation(signal);
            const existing = new Map<RelativeLocatorKey, (typeof page.items)[number]>();
            for (const row of page.items) {
              if (
                hasHiddenPathSegment(row.relativeLocatorKey) ||
                (row.continuity !== 'UNKNOWN' && row.lastSeenRevision > initial.basis.revision)
              )
                continue;
              if (!existing.has(row.relativeLocatorKey) || row.continuity === 'PRESENT')
                existing.set(row.relativeLocatorKey, row);
            }
            if (
              existing.size &&
              !(await acquire(
                'DISCOVERY',
                {
                  kind: 'ITEM_HINTS',
                  changes: [...existing.keys()].map((relativeLocatorKey) => ({
                    relativeLocatorKey,
                    expectedPresence: 'UNKNOWN',
                  })),
                },
                [...existing.values()],
              ))
            )
              return result;
            afterItemId = page.nextAfterItemId;
          } while (afterItemId);
        }
        if (terminal) {
          result = await commitAcquisition(
            terminal,
            terminalContext!,
            recovery,
            signal,
            targetDemand,
            progress,
          );
          if (result.status !== 'COMMITTED') return result;
        }
        const discovered = result;
        discoveredResult = discovered;
        notifyDiscovered(discovered);
        if (!intent) active.get(sourceId)?.resolveDiscovery(discovered);
        if (intent) {
          const present = intent.changes.filter((item) => item.expectedPresence !== 'ABSENT');
          if (present.length) await acquire('CONTENT', { kind: 'ITEM_HINTS', changes: present });
        } else {
          requestContent();
        }
        await settleContent();
        if (contentStopped) return contentResult!;
        if (discardedContent && discardedLocators.size) return discardedContent;
        return intent ? (contentResult ?? result) : discovered;
      } catch (cause) {
        acquisitionFailed = !isObservationCancellation(cause, signal, options.disposalSignal);
        throw cause;
      } finally {
        detachScan?.();
        notifyDiscovered(result);
        await settleContent();
        const recovering =
          intent &&
          !targetDemand &&
          !closing &&
          !signal?.aborted &&
          contentStopped &&
          contentResult?.status === 'STALE_DISCARDED';
        const failedProgress =
          !recovering && !signal?.aborted
            ? [...discardedLocators]
                .map((locator) => activeProgressRanges(progress, locator))
                .find(Boolean)
            : undefined;
        if (failedProgress && !finishContent) failedProgress.start('content')('warn');
        finishContent?.(
          signal?.aborted ? 'skipped' : contentFailed || failedProgress ? 'warn' : 'skipped',
        );
        // Cancellation must not bypass a completed CONTENT failure or replace a real acquisition error.
        // eslint-disable-next-line no-unsafe-finally
        if (contentFailed && !acquisitionFailed) throw contentFailure;
      }
    };

    const mergePending = (
      sourceId: SourceId,
      intent: ProductSourceAcquisitionIntent | undefined,
      recovery = false,
      signal?: AbortSignal,
      targetDemand = false,
      progress?: SourceProgressRange,
    ) => {
      if (signal?.aborted) return;
      const current = pending.get(sourceId);
      const progressRanges = current?.progress ?? new Set<SourceProgressRange>();
      if (progress) progressRanges.add(progress);
      // All explicit callers request a full Source read. It covers later background hints;
      // background cancellation/recovery must not replace or contaminate that command.
      if (current && !current.signal && signal) {
        if (targetDemand) pending.set(sourceId, { ...current, targetDemand: true });
        return;
      }
      if (
        !current ||
        current.signal?.aborted ||
        (!signal && current.signal) ||
        intent === undefined
      ) {
        pending.set(sourceId, {
          ...current,
          intent: intent ?? null,
          recovery: recovery || (current?.signal === signal ? (current?.recovery ?? false) : false),
          targetDemand:
            targetDemand || (current?.signal === signal && current?.targetDemand) || false,
          signal,
          progress: progressRanges,
        });
        return;
      }
      if (current.intent === null) {
        if (recovery || targetDemand)
          pending.set(sourceId, {
            ...current,
            recovery: current.recovery || recovery,
            targetDemand: current.targetDemand || targetDemand,
          });
        return;
      }
      const changes = new Map(
        current.intent.changes.map((change) => [change.relativeLocatorKey, change] as const),
      );
      for (const change of intent.changes) changes.set(change.relativeLocatorKey, change);
      pending.set(sourceId, {
        ...current,
        intent: { kind: 'ITEM_HINTS', changes: [...changes.values()] },
        recovery: recovery || current.recovery,
        targetDemand: current.targetDemand || targetDemand,
        signal: current.signal,
        progress: progressRanges,
      });
    };

    const queueSourceRecovery = (
      sourceId: SourceId,
      signal: AbortSignal | undefined,
      progress: ReadonlySet<SourceProgressRange>,
      complete?: (result: ProductSourceIngestionAttemptResult) => void,
      reject?: (cause: unknown) => void,
    ) => {
      mergePending(sourceId, undefined, true, signal);
      const queued = pending.get(sourceId);
      if (!queued) return false;
      const retained = new Map<object, () => void>();
      for (const range of progress) {
        if (!range.task.isActive()) continue;
        queued.progress.add(range);
        if (retained.has(range.task.run)) continue;
        const releaseFeed = range.task.holdFeed('content');
        const releaseTask = range.task.retain();
        retained.set(range.task.run, () => {
          releaseFeed();
          releaseTask();
        });
      }
      if (!retained.size && !complete && !reject) return false;
      const settle = queued.settleRecovery ?? new Set<SettleSourceRecovery>();
      settle.add((result, cause) => {
        for (const release of retained.values()) release();
        if (result) complete?.(result);
        else reject?.(cause);
      });
      if (!queued.settleRecovery) pending.set(sourceId, { ...queued, settleRecovery: settle });
      return true;
    };

    const ingestSourceWithIntent = async (
      sourceIdInput: SourceId,
      intent?: ProductSourceAcquisitionIntent,
      recovery = false,
      signal?: AbortSignal,
      targetDemand = false,
      progress?: SourceProgressRange,
      onDiscovered?: (result: ProductSourceIngestionAttemptResult) => void,
    ): Promise<ProductSourceIngestionAttemptResult> => {
      const sourceId = parseSourceId(sourceIdInput);
      admitObservation(signal);
      const running = active.get(sourceId);
      if (running) {
        if (intent) {
          const existing = running.targets.find(
            (request) =>
              request.targetDemand === targetDemand &&
              request.signal === (targetDemand ? undefined : signal) &&
              (targetDemand
                ? JSON.stringify(request.intent) === JSON.stringify(intent)
                : !request.started),
          );
          if (existing) {
            if (progress) existing.progress.add(progress);
            if (onDiscovered) existing.onDiscovered.push(onDiscovered);
            if (!targetDemand) {
              const changes = new Map(
                existing.intent.changes.map((change) => [change.relativeLocatorKey, change]),
              );
              for (const change of intent.changes) changes.set(change.relativeLocatorKey, change);
              existing.intent = { kind: 'ITEM_HINTS', changes: [...changes.values()] };
            }
            return signal ? awaitHostResult(existing.work, signal) : existing.work;
          }
          const {
            promise: work,
            resolve: resolveTarget,
            reject,
          } = Promise.withResolvers<ProductSourceIngestionAttemptResult>();
          running.targets.push({
            intent,
            targetDemand,
            signal: targetDemand ? undefined : signal,
            resolve: resolveTarget,
            reject,
            work,
            progress: new Set(progress ? [progress] : []),
            onDiscovered: onDiscovered ? [onDiscovered] : [],
          });
          running.wake?.();
          return signal ? awaitHostResult(work, signal) : work;
        }
        mergePending(sourceId, intent, recovery, signal, targetDemand, progress);
        if (progress) running.progress.add(progress);
        publishActivity();
        return running.work;
      }
      // A failed observation waits here for a real trigger, never an automatic retry.
      mergePending(
        sourceId,
        intent,
        recovery,
        targetDemand ? undefined : signal,
        targetDemand,
        progress,
      );
      const admitted = pending.get(sourceId)!;
      pending.delete(sourceId);
      const {
        promise: firstCommitted,
        resolve: resolveFirstCommit,
        reject: rejectFirstCommit,
      } = Promise.withResolvers<ProductSourceIngestionAttemptResult>();
      void firstCommitted.catch(() => undefined);
      const {
        promise: discovered,
        resolve: resolveDiscovery,
        reject: rejectDiscovery,
      } = Promise.withResolvers<ProductSourceIngestionAttemptResult>();
      void discovered.catch(() => undefined);
      let acquisition: Promise<ProductSourceIngestionAttemptResult> | undefined;
      const finished = (async () => {
        try {
          let result: ProductSourceIngestionAttemptResult | undefined;
          let nextIntent = admitted.intent ?? undefined;
          let nextRecovery = admitted.recovery;
          let nextSignal = admitted.signal;
          let nextTargetDemand = admitted.targetDemand;
          let nextProgress = admitted.progress;
          let settleRecovery = admitted.settleRecovery;
          let nextOnDiscovered = onDiscovered;
          while (true) {
            let completed: ProductSourceIngestionAttemptResult | undefined;
            try {
              admitObservation(nextSignal);
              const discoveredHook = nextOnDiscovered;
              nextOnDiscovered = undefined;
              acquisition = ingestOnce(
                sourceId,
                nextIntent,
                nextRecovery,
                nextSignal,
                nextTargetDemand,
                nextProgress,
                discoveredHook,
              );
              const entry = active.get(sourceId);
              if (entry) entry.acquisition = acquisition;
              completed = await acquisition;
              result = completed;
              if (
                !nextIntent &&
                !nextTargetDemand &&
                !nextSignal?.aborted &&
                completed.status === 'COMMITTED' &&
                completed.scopeResult === 'COMPLETE_SUCCESS'
              )
                rebuildSources.delete(sourceId);
            } catch (error) {
              for (const settle of settleRecovery ?? []) settle(undefined, error);
              // Iterator cleanup may reject from finally, outside acquire's catch.
              if (!isObservationCancellation(error, nextSignal, options.disposalSignal))
                throw error;
            }
            if (completed) for (const settle of settleRecovery ?? []) settle(completed);
            if (
              completed?.status === 'STALE_DISCARDED' &&
              !nextTargetDemand &&
              nextIntent &&
              !nextSignal?.aborted &&
              !closing
            )
              queueSourceRecovery(sourceId, nextSignal, nextProgress);
            do {
              await drainPriorityTargets(sourceId);
            } while (active.get(sourceId)?.targets.length);
            const queued = pending.get(sourceId);
            pending.delete(sourceId);
            if (!queued) {
              if (result) {
                resolveDiscovery(result);
                resolveFirstCommit(result);
                activitySnapshot = {
                  ...activitySnapshot,
                  lastTerminal: { sourceId, status: result.status },
                };
                return result;
              }
              // No acquisition started: only the owning observation session was cancelled.
              throw observationCancelled;
            }
            nextIntent = queued.intent ?? undefined;
            nextRecovery = queued.recovery;
            nextSignal = queued.signal;
            nextTargetDemand = queued.targetDemand;
            nextProgress = queued.progress;
            settleRecovery = queued.settleRecovery;
            active.get(sourceId)!.progress = nextProgress;
          }
        } catch (error) {
          if (error === sourceRetired) {
            const result = { status: 'STALE_DISCARDED' as const, sourceId };
            resolveDiscovery(result);
            resolveFirstCommit(result);
            return result;
          }
          rejectDiscovery(error);
          rejectFirstCommit(error);
          if (error !== observationCancelled) {
            activitySnapshot = {
              ...activitySnapshot,
              lastTerminal: { sourceId, status: 'FAILED', error },
            };
          }
          throw error;
        } finally {
          const abandoned = pending.get(sourceId)?.settleRecovery;
          if (abandoned) {
            for (const settle of abandoned) settle(undefined, observationCancelled);
            abandoned.clear();
          }
          const requests = active.get(sourceId)?.targets ?? [];
          for (const request of requests)
            request.reject(new Error('PRODUCT_SOURCE_TARGET_NOT_COMPLETED'));
          active.delete(sourceId);
          initialCoverSources.delete(sourceId);
          publishActivity();
        }
      })();
      active.set(sourceId, {
        work: finished,
        acquisition,
        firstCommitted,
        resolveFirstCommit,
        observationSignal: admitted.signal,
        discovered,
        resolveDiscovery,
        rejectDiscovery,
        targets: [],
        progress: admitted.progress,
      });
      publishActivity();
      return targetDemand && signal ? awaitHostResult(finished, signal) : finished;
    };

    const drainPriorityTargets = (sourceId: SourceId): Promise<void> => {
      const entry = active.get(sourceId);
      if (!entry) return Promise.resolve();
      if (entry.targetWork) return entry.targetWork;
      const work = (async () => {
        while (entry.targets.length) {
          const request = entry.targets[0]!;
          const queued = pending.get(sourceId);
          if (!request.targetDemand && queued?.intent === null && !queued.signal) {
            // An explicit full command already covers this unstarted observation.
            void entry.work.then(request.resolve, request.reject);
            entry.targets.shift();
            continue;
          }
          request.started = true;
          try {
            const result = await ingestOnce(
              sourceId,
              request.intent,
              false,
              request.signal,
              request.targetDemand,
              request.progress,
              request.onDiscovered.length
                ? (discoveredResult) => {
                    for (const notify of request.onDiscovered) notify(discoveredResult);
                  }
                : undefined,
            );
            if (
              result.status === 'STALE_DISCARDED' &&
              !request.targetDemand &&
              !request.signal?.aborted &&
              !closing
            ) {
              if (
                queueSourceRecovery(
                  sourceId,
                  request.signal,
                  request.progress,
                  request.resolve,
                  request.reject,
                )
              )
                continue;
            }
            request.resolve(result);
          } catch (cause) {
            request.reject(cause);
          } finally {
            entry.targets.shift();
          }
        }
      })();
      const settled = work.finally(() => {
        if (entry.targetWork === settled) entry.targetWork = undefined;
      });
      entry.targetWork = settled;
      return settled;
    };

    const reportContentFailure = (sourceId: SourceId, cause: unknown) => {
      if (cause !== observationCancelled)
        runtimeDiagnostics.error('IKU_PRODUCT_SOURCE_CONTENT_FAILED', sourceId, cause);
    };

    const ingestDiscovery = (
      sourceId: SourceId,
      intent?: ProductSourceAcquisitionIntent,
      recovery = false,
      signal?: AbortSignal,
      targetDemand = false,
      progress?: SourceProgressRange,
    ): Promise<ProductSourceIngestionAttemptResult> => {
      if (closing || disposed) return Promise.reject(observationCancelled);
      const observeWork = (
        ranges: Set<SourceProgressRange> | undefined,
        acquisition: Promise<ProductSourceIngestionAttemptResult> | undefined,
      ) => {
        if (!acquisition || !progress?.task.isActive()) return;
        // Keep the acquired scope past discovery until its own CONTENT producers drain.
        // A subsequently queued observation of the same source has a separate acquisition.
        const release = progress.task.retain();
        const releaseContentFeed = progress.task.holdFeed('content');
        ranges?.add(progress);
        const settled = () => {
          ranges?.delete(progress);
          releaseContentFeed();
          release();
        };
        void acquisition.then(settled, (cause) => {
          if (!isObservationCancellation(cause, signal, options.disposalSignal))
            progress.task.start('content')('warn');
          settled();
        });
      };
      const existing = active.get(sourceId);
      if (existing && !existing.observationSignal?.aborted) {
        observeWork(existing.progress, existing.acquisition);
        return existing.firstCommitted;
      }
      if (existing)
        return existing.work
          .catch(() => undefined)
          .then(() => ingestDiscovery(sourceId, intent, recovery, signal, targetDemand, progress));
      const work = ingestSourceWithIntent(
        sourceId,
        intent,
        recovery,
        signal,
        targetDemand,
        progress,
      );
      const accepted = active.get(sourceId);
      observeWork(accepted?.progress, accepted?.acquisition);
      void work.catch((cause) => reportContentFailure(sourceId, cause));
      return accepted?.firstCommitted ?? work;
    };

    const ingestSource = async (
      sourceId: SourceId,
      stage: 'DISCOVERY' | 'CONTENT' = 'CONTENT',
      signal?: AbortSignal,
    ): Promise<ProductSourceIngestionResult> => {
      const running = active.get(sourceId);
      const work =
        stage === 'DISCOVERY' && running ? running.discovered : ingestSourceWithIntent(sourceId);
      const phase = stage === 'DISCOVERY' ? (active.get(sourceId)?.discovered ?? work) : work;
      if (phase !== work) void work.catch((cause) => reportContentFailure(sourceId, cause));
      const result = await (signal ? awaitHostResult(phase, signal) : phase);
      if (result.status === 'INITIAL_BASELINE_PENDING') {
        throw new Error('PRODUCT_INITIAL_BASELINE_PENDING');
      }
      return result;
    };

    const runSourceObservation = (
      sourceId: SourceId,
      signal: AbortSignal,
      work: () => Promise<void>,
    ) =>
      runObservation(signal, work).catch((cause: unknown) => {
        // Product failure is not a fatal Host watcher failure. Lost precise work needs
        // Source reconciliation on the next event or command, before new hints commit.
        if (!closing && !signal.aborted) {
          mergePending(sourceId, undefined, false, signal);
          publishActivity();
        }
        runtimeDiagnostics.error('IKU_PRODUCT_SOURCE_OBSERVATION_FAILED', sourceId, cause);
      });

    const handleVaultObservation = async (
      event: ProductSourceVaultObservationEvent,
      signal: AbortSignal,
    ) => {
      const pendingTrash = await options.product.readPendingTrashCleanup();
      if (event.kind === 'FILE_AVAILABLE') {
        if (pendingTrash) return;
        const name = basename(event.locator).toLowerCase();
        const names = name.endsWith('.md') ? [name, name.slice(0, -3)].filter(Boolean) : [name];
        const paths = new Map(names.map((key) => [key, [event.physicalPath]]));
        let after: ItemId | undefined;
        do {
          signal.throwIfAborted();
          const owners = await options.product.readPendingLocalLinkOwners([], after, names);
          const changed = await reconcileBodyReferences(owners, {
            latePaths: paths,
            lateSignal: signal,
          });
          for (const fact of changed.length ? await options.product.readItemsById(changed) : []) {
            signal.throwIfAborted();
            await dispatchSearchHandoff(() =>
              options.onCommittedItems?.(
                {
                  sourceId: fact.sourceId,
                  revision: fact.lastSeenRevision!,
                  scopeResult: 'POSITIVE_ONLY',
                  itemIds: [fact.itemId],
                  changedItemIds: [fact.itemId],
                  referencesOnly: true,
                  sourceChanged: false,
                },
                queryProductTargetRecovery,
              ),
            );
          }
          after = owners.length === 128 ? owners.at(-1) : undefined;
        } while (after);
        return;
      }
      if (pendingTrash) {
        if (event.kind === 'DIRTY' && pendingTrash.affectedSourceIds.includes(event.sourceId))
          return;
        if (event.kind === 'SOURCE_LAYOUT_RENAMED') {
          const target = pendingTrash.targetCanonicalLocator;
          const sourceOverlap = [
            ...event.updates.map(({ sourceId }) => sourceId),
            event.fileMove?.previousSourceId,
            event.fileMove?.destination?.sourceId,
          ].some((sourceId) => sourceId && pendingTrash.affectedSourceIds.includes(sourceId));
          const pathOverlap =
            pendingTrash.targetBindingKind === 'VAULT_RELATIVE' &&
            (pathAtOrBelow(event.trustedMove.oldPath, target) ||
              pathAtOrBelow(target, event.trustedMove.oldPath) ||
              pathAtOrBelow(event.trustedMove.newPath, target) ||
              pathAtOrBelow(target, event.trustedMove.newPath));
          if (sourceOverlap || pathOverlap) return;
        }
      }
      if (event.kind === 'DIRTY') {
        if (event.itemHints !== undefined && event.itemHints.length === 0) {
          throw new Error('PRODUCT_SOURCE_ITEM_HINTS_EMPTY');
        }
        const result = await ingestSourceWithIntent(
          event.sourceId,
          event.itemHints === undefined
            ? undefined
            : { kind: 'ITEM_HINTS', changes: event.itemHints },
          false,
          signal,
        );
        if (result.status === 'COMMITTED' && result.scopeResult !== 'INCOMPLETE')
          event.onCommit?.();
        return;
      }
      if (event.fileMove) {
        await commitRelinkTargets([], signal, undefined, {
          ...event.fileMove,
          path: event.trustedMove.newPath,
        });
        return;
      }

      const mutation = await runMainMutation(async () => {
        admitObservation(signal);
        const portableBefore = await options.product.readDomainSnapshot();
        const deviceBefore = await options.product.readDeviceSourceState();
        const currentRoutes = new Map(await resolveCurrentRoutes(portableBefore, deviceBefore));
        // The trusted Vault observer event is the only legal witness for the pre-move relative
        // route of an already-bound source. Do not reuse Portable vaultLocator outside this event.
        for (const update of event.updates) {
          const source = portableBefore.sources.find(
            ({ sourceId }) => sourceId === update.sourceId,
          );
          const binding = deviceBefore.sources[update.sourceId]?.binding;
          if (
            !source ||
            source.bindingKind !== 'VAULT_RELATIVE' ||
            source.vaultLocator === undefined ||
            !binding
          ) {
            throw new Error('PRODUCT_SOURCE_TRUSTED_RENAME_BINDING_REQUIRED');
          }
          currentRoutes.set(update.sourceId, {
            kind: 'VAULT_API',
            rootRealPath: binding.rootRealPath!,
            currentVaultLocator: source.vaultLocator,
          });
        }

        const layoutAdmission = admitProductSourceLayout({
          committed: portableBefore,
          updates: event.updates,
        });
        const sourceOperations: ProductSourceDomainOperation[] = [
          ...layoutAdmission.domainOperations,
        ];
        let working = applyProductSourceDomainOperations(portableBefore, sourceOperations);
        const workingRoutes = new Map(currentRoutes);
        const pendingBindings = new Map<SourceId, string>();
        for (const update of event.updates) {
          pendingBindings.set(update.sourceId, update.devicePhysicalRoot);
          workingRoutes.set(update.sourceId, {
            kind: 'VAULT_API',
            rootRealPath: update.devicePhysicalRoot,
            currentVaultLocator: update.vaultLocator,
          });
        }
        const newlyRegisteredSourceIds: SourceId[] = [];
        const { oldPath, newPath } = event.trustedMove;

        // A trusted move can cross out of every existing canonical Source. Reuse the existing
        // registration admission Owner once for the moved folder root so descendants have one
        // canonical target; do not create a relocation-specific Source path.
        if (vaultOwnerForPath(working, workingRoutes, newPath) === null) {
          const existing = working.sources.map((source) => ({
            source,
            ...((pendingBindings.get(source.sourceId) ??
            deviceBefore.sources[source.sourceId]?.binding?.rootRealPath)
              ? {
                  devicePhysicalRoot:
                    pendingBindings.get(source.sourceId) ??
                    deviceBefore.sources[source.sourceId]!.binding!.rootRealPath,
                }
              : {}),
          }));
          const resolved = await options.host.resolveRegistration(
            { kind: 'VAULT_RELATIVE', locator: newPath },
            existing,
          );
          const canonicalSourceId =
            resolved.comparisons.find((entry) => entry.relation === 'SAME')?.existingSourceId ??
            createSourceId();
          const registration = admitProductSourceRegistration({
            committed: working,
            resolved,
            sourceId: canonicalSourceId,
          });
          sourceOperations.push(...registration.domainOperations);
          working = applyProductSourceDomainOperations(working, registration.domainOperations);
          pendingBindings.set(registration.sourceId, registration.devicePhysicalRoot);
          const route = await options.host.resolveRuntimeRoute(
            registration.devicePhysicalRoot,
            resolved.targetKind,
          );
          if (route.kind !== 'VAULT_API') {
            throw new Error('PRODUCT_SOURCE_FOLDER_RELOCATION_TARGET_NOT_VAULT');
          }
          workingRoutes.set(registration.sourceId, route);
          if (registration.domainOperations.some(({ kind }) => kind === 'REGISTER_SOURCE')) {
            newlyRegisteredSourceIds.push(registration.sourceId);
          }
        }

        const removeExclusions: ProductSourceDomainOperation[] = [];
        const removeMounts: ProductSourceDomainOperation[] = [];
        const addMounts: ProductSourceDomainOperation[] = [];
        const addExclusions: ProductSourceDomainOperation[] = [];
        const itemMoves: ProductSourceDomainOperation[] = [];
        const affectedSourceIds = new Set<SourceId>(event.updates.map(({ sourceId }) => sourceId));

        for (const mount of portableBefore.mounts) {
          const oldPhysicalPath = mountPhysicalPath(
            currentRoutes,
            mount.sourceId,
            mount.relativeScopeKey,
          );
          if (oldPhysicalPath === null) continue;
          const newPhysicalPath = replaceVaultPathPrefix(oldPhysicalPath, oldPath, newPath);
          if (newPhysicalPath === null) continue;
          const target = vaultOwnerForPath(working, workingRoutes, newPhysicalPath);
          if (!target) throw new Error('PRODUCT_SOURCE_FOLDER_RELOCATION_TARGET_MISSING');
          if (
            target.sourceId !== mount.sourceId ||
            target.relativeScopeKey !== mount.relativeScopeKey
          ) {
            removeMounts.push({ kind: 'REMOVE_SPACE_ROOT_MOUNT', ...mount });
            addMounts.push({
              kind: 'ADD_SPACE_ROOT_MOUNT',
              spaceId: mount.spaceId,
              sourceId: target.sourceId,
              relativeScopeKey: target.relativeScopeKey,
            });
          }
          affectedSourceIds.add(mount.sourceId);
          affectedSourceIds.add(target.sourceId);
        }

        for (const exclusion of portableBefore.exclusions) {
          const oldOwnerPath = mountPhysicalPath(
            currentRoutes,
            exclusion.sourceId,
            exclusion.mountRelativeScopeKey,
          );
          const oldExcludedPath = mountPhysicalPath(
            currentRoutes,
            exclusion.sourceId,
            exclusion.excludedRelativeScopeKey,
          );
          if (oldOwnerPath === null || oldExcludedPath === null) continue;
          const mappedOwner = replaceVaultPathPrefix(oldOwnerPath, oldPath, newPath);
          const mappedExcluded = replaceVaultPathPrefix(oldExcludedPath, oldPath, newPath);
          if (mappedOwner === null && mappedExcluded === null) continue;
          const newOwnerPath = mappedOwner ?? oldOwnerPath;
          const newExcludedPath = mappedExcluded ?? oldExcludedPath;
          if (!pathAtOrBelow(newExcludedPath, newOwnerPath) || newExcludedPath === newOwnerPath) {
            removeExclusions.push({ kind: 'REMOVE_SPACE_MOUNT_EXCLUSION', ...exclusion });
            continue;
          }
          const targetOwner = vaultOwnerForPath(working, workingRoutes, newOwnerPath);
          if (!targetOwner) throw new Error('PRODUCT_SOURCE_FOLDER_RELOCATION_OWNER_MISSING');
          const targetRoute = workingRoutes.get(targetOwner.sourceId);
          if (targetRoute?.kind !== 'VAULT_API') {
            throw new Error('PRODUCT_SOURCE_FOLDER_RELOCATION_OWNER_NOT_VAULT');
          }
          if (!pathAtOrBelow(newExcludedPath, targetRoute.currentVaultLocator)) {
            removeExclusions.push({ kind: 'REMOVE_SPACE_MOUNT_EXCLUSION', ...exclusion });
            continue;
          }
          const nextExcludedRelativeScopeKey = vaultRelativeScope(
            targetRoute.currentVaultLocator,
            newExcludedPath,
          ) as RelativeLocatorKey;
          if (
            targetOwner.sourceId !== exclusion.sourceId ||
            targetOwner.relativeScopeKey !== exclusion.mountRelativeScopeKey ||
            nextExcludedRelativeScopeKey !== exclusion.excludedRelativeScopeKey
          ) {
            removeExclusions.push({ kind: 'REMOVE_SPACE_MOUNT_EXCLUSION', ...exclusion });
            addExclusions.push({
              kind: 'ADD_SPACE_MOUNT_EXCLUSION',
              spaceId: exclusion.spaceId,
              sourceId: targetOwner.sourceId,
              mountRelativeScopeKey: targetOwner.relativeScopeKey,
              excludedRelativeScopeKey: nextExcludedRelativeScopeKey,
            });
          }
          affectedSourceIds.add(exclusion.sourceId);
          affectedSourceIds.add(targetOwner.sourceId);
        }

        for (const item of portableBefore.items) {
          const oldRoute = currentRoutes.get(item.sourceId);
          if (oldRoute?.kind !== 'VAULT_API') continue;
          const oldPhysicalPath =
            portableBefore.sources.find(({ sourceId }) => sourceId === item.sourceId)
              ?.targetKind === 'FILE'
              ? oldRoute.currentVaultLocator
              : joinVaultScope(oldRoute.currentVaultLocator, item.relativeLocatorKey);
          const newPhysicalPath = replaceVaultPathPrefix(oldPhysicalPath, oldPath, newPath);
          if (newPhysicalPath === null) continue;
          const target = vaultOwnerForPath(working, workingRoutes, newPhysicalPath);
          const targetLocator =
            target &&
            working.sources.find(({ sourceId }) => sourceId === target.sourceId)?.targetKind ===
              'FILE'
              ? parseFileLocatorKey(newPhysicalPath.split('/').at(-1))
              : target?.relativeScopeKey;
          if (!target || !targetLocator) {
            throw new Error('PRODUCT_SOURCE_FOLDER_RELOCATION_ITEM_TARGET_INVALID');
          }
          if (target.sourceId !== item.sourceId || targetLocator !== item.relativeLocatorKey) {
            itemMoves.push({
              kind: 'SET_ITEM_LOCATION',
              itemId: item.itemId,
              sourceId: target.sourceId,
              relativeLocatorKey: targetLocator as RelativeLocatorKey,
            });
          }
          affectedSourceIds.add(item.sourceId);
          affectedSourceIds.add(target.sourceId);
        }

        const operations = [
          ...sourceOperations,
          ...removeExclusions,
          ...removeMounts,
          ...addMounts,
          ...addExclusions,
          ...itemMoves,
        ];
        await commitKnowledge(operations, {
          sources: [...pendingBindings].map(([sourceId, physical]) => {
            const source = working.sources.find((entry) => entry.sourceId === sourceId)!;
            return {
              sourceId,
              binding: {
                kind: source.bindingKind,
                locator: source.vaultLocator ?? source.externalLocator ?? physical,
                locatorKey: source.vaultLocator ?? source.externalLocator ?? physical,
                rootRealPath: physical,
              },
            };
          }),
        });
        for (const sourceId of newlyRegisteredSourceIds) {
          if (!pendingBindings.has(sourceId)) {
            throw new Error('PRODUCT_SOURCE_FOLDER_RELOCATION_BINDING_MISSING');
          }
        }
        const projection = await readCommittedProjection();
        projection.affectedResolvedSourceIds.forEach((sourceId) => affectedSourceIds.add(sourceId));
        return [...affectedSourceIds].toSorted();
      });

      await syncObservations();
      const postMutationState = await options.product.readDeviceSourceState();
      for (const sourceId of mutation) {
        if (postMutationState.sources[sourceId]?.enabled)
          await ingestSourceWithIntent(sourceId, undefined, false, signal);
      }
    };

    const preparePhysicalTrash = async (
      snapshot: ProductSourceDomainSnapshot,
      state: ProductDeviceSourceState,
      target: ProductPhysicalDeleteTarget,
    ) => {
      const source = snapshot.sources.find(
        (candidate) => candidate.sourceId === parseSourceId(target.sourceId),
      );
      if (!source) throw new Error('PRODUCT_SOURCE_NOT_REGISTERED');
      if (source.targetKind === 'FILE' && (target.relativeScopeKey ?? '') !== '')
        throw new Error('PRODUCT_TRASH_ITEM_SCOPE_INVALID');
      const item =
        target.itemId === undefined
          ? undefined
          : snapshot.items.find((candidate) => candidate.itemId === parseItemId(target.itemId));
      if (target.itemId !== undefined && item?.sourceId !== source.sourceId)
        throw new Error('PRODUCT_TRASH_ITEM_SCOPE_INVALID');
      const targetScope =
        source.targetKind === 'FILE'
          ? ''
          : (item?.relativeLocatorKey ??
            parseRelativeLocatorScopeKey(target.relativeScopeKey ?? ''));
      const route = await options.host.resolveRuntimeRoute(
        state.sources[source.sourceId]?.binding?.rootRealPath,
        source.targetKind,
        source,
      );
      if (
        !item &&
        source.targetKind === 'DIRECTORY' &&
        targetScope === '' &&
        route.kind === 'VAULT_API' &&
        route.currentVaultLocator === ''
      )
        throw new Error('PRODUCT_TRASH_VAULT_ROOT_FORBIDDEN');
      const path = await options.host.resolveProductTarget(
        route,
        item ? 'FILE' : source.targetKind,
        targetScope,
      );
      if (!path) throw new Error('PRODUCT_TRASH_TARGET_UNAVAILABLE');
      const resolved = await options.host.resolveRegistration(
        { kind: 'EXTERNAL_ABSOLUTE', locator: path },
        snapshot.sources.map((candidate) =>
          hostSourceInput(candidate, state.sources[candidate.sourceId]),
        ),
      );
      const scopes = new Map<SourceId, ProductRelativeScopeKey>();
      const retiredSourceIds: SourceId[] = [];
      for (const comparison of resolved.comparisons) {
        if (comparison.relation === 'AMBIGUOUS') throw new Error('PRODUCT_TRASH_SCOPE_UNQUALIFIED');
        if (comparison.relation === 'SAME' || comparison.relation === 'CANDIDATE_PARENT_OF') {
          scopes.set(comparison.existingSourceId, '');
          retiredSourceIds.push(comparison.existingSourceId);
        } else if (comparison.relation === 'CANDIDATE_CHILD_OF') {
          if (comparison.relativeLocatorKey === undefined)
            throw new Error('PRODUCT_TRASH_SCOPE_UNQUALIFIED');
          scopes.set(comparison.existingSourceId, comparison.relativeLocatorKey);
        }
      }
      if (!scopes.has(source.sourceId)) throw new Error('PRODUCT_TRASH_SCOPE_UNQUALIFIED');
      const retiredSet = new Set(retiredSourceIds);
      const operations: ProductSourceDomainOperation[] = [];
      const retiredItems = snapshot.items.filter((candidate) => {
        const scope = scopes.get(candidate.sourceId);
        return scope !== undefined && relativeLocatorContains(scope, candidate.relativeLocatorKey);
      });
      for (const candidate of retiredItems)
        operations.push({ kind: 'RETIRE_ITEM', itemId: candidate.itemId });
      for (const mount of snapshot.mounts) {
        const scope = scopes.get(mount.sourceId);
        if (scope !== undefined && relativeLocatorScopeContains(scope, mount.relativeScopeKey))
          operations.push({ kind: 'REMOVE_SPACE_ROOT_MOUNT', ...mount });
      }
      for (const exclusion of snapshot.exclusions) {
        const scope = scopes.get(exclusion.sourceId);
        if (
          scope !== undefined &&
          (relativeLocatorScopeContains(scope, exclusion.mountRelativeScopeKey) ||
            relativeLocatorContains(scope, exclusion.excludedRelativeScopeKey))
        )
          operations.push({ kind: 'REMOVE_SPACE_MOUNT_EXCLUSION', ...exclusion });
      }
      for (const sourceId of retiredSourceIds)
        operations.push({ kind: 'RETIRE_PHYSICAL_SOURCE', sourceId });
      const affectedMounts = snapshot.mounts.filter((mount) => {
        const scope = scopes.get(mount.sourceId);
        return (
          scope !== undefined &&
          (relativeLocatorScopeContains(scope, mount.relativeScopeKey) ||
            relativeLocatorScopeContains(mount.relativeScopeKey, scope))
        );
      });
      const preview: ProductPhysicalDeletePreview = {
        targetPath: path,
        affectedSpaceIds: [...new Set(affectedMounts.map((mount) => mount.spaceId))].toSorted(),
        affectedSourceIds: [...scopes.keys()].toSorted(),
        retiredSourceIds: [...retiredSet].toSorted(),
        affectedMountCount: affectedMounts.length,
        retiredItemCount: retiredItems.length,
      };
      return {
        preview,
        pending: {
          operationId: globalThis.crypto.randomUUID(),
          targetBindingKind: resolved.kind,
          targetCanonicalLocator:
            resolved.kind === 'VAULT_RELATIVE' ? resolved.portableVaultLocator! : path,
          nativeAbsolutePath: path,
          target,
          affectedSourceIds: preview.affectedSourceIds,
          retirementOperations: operations,
        } satisfies Omit<PendingTrashCleanup, 'phase'>,
      };
    };

    const commitSourceRetirement = async (
      operations: readonly ProductSourceDomainOperation[],
      sourceIds: readonly SourceId[],
      handoff = true,
    ) => {
      if (operations.length > 0) await commitKnowledge(operations);
      const projection = await readCommittedProjection();
      if (handoff)
        for (const sourceId of sourceIds)
          void dispatchSearchHandoff(() => options.onPhysicalSourceRetired?.(sourceId));
      return projection;
    };

    const prepareItemRelink = async (
      itemId: ItemId,
      binding: ProductSourceRegistrationBindingInput,
      context?: {
        snapshot: ProductSourceDomainSnapshot;
        state: ProductDeviceSourceState;
        observedDestination?: SourceId;
      },
    ) => {
      const snapshot = context?.snapshot ?? (await options.product.readDomainSnapshot());
      const item = snapshot.items.find((candidate) => candidate.itemId === parseItemId(itemId));
      if (!item) throw new Error('PRODUCT_RELINK_ITEM_NOT_FOUND');
      const source = snapshot.sources.find((candidate) => candidate.sourceId === item.sourceId)!;
      const state = context?.state ?? (await options.product.readDeviceSourceState());
      const resolved = await options.host.resolveRegistration(
        binding,
        snapshot.sources
          .filter(
            (candidate) =>
              (!context?.observedDestination ||
                candidate.sourceId === context.observedDestination) &&
              !(source.targetKind === 'FILE' && candidate.sourceId === source.sourceId),
          )
          .map((candidate) => hostSourceInput(candidate, state.sources[candidate.sourceId])),
      );
      const admission = admitProductItemRelink({
        committed: snapshot,
        itemId,
        resolved,
        proposedSourceId: createSourceId(),
      });
      if (context?.observedDestination && admission.sourceId !== context.observedDestination)
        throw new Error('PRODUCT_SOURCE_VAULT_MOVE_DESTINATION_CHANGED');
      const committed = await options.product.readSourceIngestionItems({
        sourceId: admission.sourceId,
        locators: [admission.relativeLocatorKey],
      });
      if (committed.items.some((row) => row.itemId !== itemId))
        throw new Error('PRODUCT_RELINK_TARGET_OCCUPIED');
      if (
        Object.entries(state.sources).some(
          ([sourceId, entry]) =>
            sourceId !== admission.sourceId &&
            entry.binding?.rootRealPath === admission.devicePhysicalRoot,
        )
      )
        throw new Error('PRODUCT_SOURCE_REBIND_PATH_CONFLICT');
      return { ...admission, targetPhysicalPath: resolved.devicePhysicalRoot };
    };

    const queryProductTargetRecovery = async (
      sourceIdInput: SourceId,
      itemIdInput?: ItemId,
    ): Promise<ProductTargetRecovery> =>
      runMainMutation(async () => {
        const sourceId = parseSourceId(sourceIdInput);
        const snapshot = await options.product.readDomainSnapshot();
        const source = snapshot.sources.find((candidate) => candidate.sourceId === sourceId);
        if (!source) throw new Error('PRODUCT_SOURCE_NOT_REGISTERED');
        const item =
          itemIdInput === undefined
            ? source.targetKind === 'FILE'
              ? snapshot.items.find((candidate) => candidate.sourceId === sourceId)
              : undefined
            : snapshot.items.find(
                (candidate) =>
                  candidate.itemId === parseItemId(itemIdInput) && candidate.sourceId === sourceId,
              );
        if ((itemIdInput !== undefined || source.targetKind === 'FILE') && !item)
          throw new Error('PRODUCT_RELINK_ITEM_NOT_FOUND');
        const state = await options.product.readDeviceSourceState();
        const physicalRoot =
          source.externalLocator ?? state.sources[sourceId]?.binding?.rootRealPath;
        const oldPath = physicalRoot
          ? source.targetKind === 'FILE' || !item
            ? physicalRoot
            : `${physicalRoot}/${item.relativeLocatorKey}`
          : (source.vaultLocator ?? '');
        const result: ProductTargetRecovery = {
          sourceId,
          targetKind: item ? 'FILE' : 'DIRECTORY',
          ...(item ? { itemId: item.itemId } : {}),
          oldPath,
        };
        // Recovery reports the recorded path only. Candidate discovery has no product authority.
        return result;
      });

    const commitRelinkTargets = async (
      targets: readonly { readonly itemId: ItemId; readonly path: string }[],
      signal?: AbortSignal,
      directory?: {
        readonly path: string;
        readonly items: readonly { itemId: ItemId; relativeLocatorKey: string }[];
      },
      observedMove?: NonNullable<
        Extract<ProductSourceVaultObservationEvent, { kind: 'SOURCE_LAYOUT_RENAMED' }>['fileMove']
      > & { readonly path: RelativeLocatorKey },
    ) => {
      if (targets.length === 0 && !directory && !observedMove) return;
      let directoryTarget: ProductRecoverySource | undefined;
      const dependentSources = new Set<SourceId>();
      const committed = await runMainMutation(async () => {
        signal?.throwIfAborted();
        // Validate the whole selected set before the first durable write.
        const plans: Awaited<ReturnType<typeof prepareItemRelink>>[] = [];
        let snapshot = await options.product.readDomainSnapshot();
        let state = await options.product.readDeviceSourceState();
        const operations: ProductSourceDomainOperation[] = [];
        const bindings: NonNullable<
          NonNullable<KnowledgeMutationRequest['devicePatch']>['sources']
        >[number][] = [];
        const itemIds = new Set<ItemId>();
        for (const target of [...targets, ...(directory?.items ?? [])]) {
          if (itemIds.has(target.itemId)) throw new Error('PRODUCT_RELINK_ITEM_DUPLICATE');
          itemIds.add(target.itemId);
        }
        if (directory) {
          const resolved = await options.host.resolveRegistration(
            { kind: 'EXTERNAL_ABSOLUTE', locator: directory.path },
            snapshot.sources.map((source) =>
              hostSourceInput(source, state.sources[source.sourceId]),
            ),
          );
          if (resolved.targetKind !== 'DIRECTORY') throw new Error('PRODUCT_RELINK_TARGET_INVALID');
          const registration = admitProductSourceRegistration({
            committed: snapshot,
            resolved,
            sourceId:
              resolved.comparisons.find((entry) => entry.relation === 'SAME')?.existingSourceId ??
              createSourceId(),
          });
          operations.push(...registration.domainOperations);
          snapshot = applyProductSourceDomainOperations(snapshot, registration.domainOperations);
          const source = snapshot.sources.find(
            (entry) => entry.sourceId === registration.sourceId,
          )!;
          const locator =
            source.bindingKind === 'VAULT_RELATIVE'
              ? source.vaultLocator!
              : (source.externalLocator ?? directory.path);
          const binding = {
            kind: source.bindingKind,
            locator,
            locatorKey: locator,
            rootRealPath: registration.devicePhysicalRoot,
          };
          const enabled = state.sources[source.sourceId]?.enabled ?? false;
          state = {
            ...state,
            sources: { ...state.sources, [source.sourceId]: { enabled, binding } },
          };
          bindings.push({ sourceId: source.sourceId, enabled, binding });
          directoryTarget = {
            sourceId: source.sourceId,
            targetKind: 'DIRECTORY',
            name: directory.path,
          };
          const route = await options.host.resolveRuntimeRoute(
            registration.devicePhysicalRoot,
            'DIRECTORY',
            source,
          );
          for (const target of directory.items) {
            const key = parseRelativeLocatorKey(target.relativeLocatorKey);
            const path = await options.host.resolveProductTarget(route, 'FILE', key);
            const item = snapshot.items.find((entry) => entry.itemId === target.itemId);
            if (!item) throw new Error('PRODUCT_RELINK_ITEM_NOT_FOUND');
            if (path)
              plans.push(
                await prepareItemRelink(
                  target.itemId,
                  { kind: 'EXTERNAL_ABSOLUTE', locator: path },
                  { snapshot, state },
                ),
              );
            else {
              // An explicitly selected directory also relocates its retained missing records.
              if (
                snapshot.items.some(
                  (entry) =>
                    entry.itemId !== item.itemId &&
                    entry.sourceId === source.sourceId &&
                    entry.relativeLocatorKey === key,
                )
              )
                throw new Error('PRODUCT_RELINK_TARGET_OCCUPIED');
              plans.push({
                sourceId: source.sourceId,
                previousSourceId: item.sourceId,
                relativeLocatorKey: key,
                devicePhysicalRoot: registration.devicePhysicalRoot,
                targetPhysicalPath: `${source.sourceId}:${key}`,
                domainOperations: [
                  {
                    kind: 'SET_ITEM_LOCATION',
                    itemId: item.itemId,
                    sourceId: source.sourceId,
                    relativeLocatorKey: key,
                  },
                ],
              });
            }
          }
        }
        for (const target of targets)
          plans.push(
            await prepareItemRelink(
              target.itemId,
              { kind: 'EXTERNAL_ABSOLUTE', locator: target.path },
              { snapshot, state },
            ),
          );
        if (observedMove) {
          admitObservation(signal);
          const item = snapshot.items.find(
            ({ sourceId, relativeLocatorKey }) =>
              sourceId === observedMove.previousSourceId &&
              relativeLocatorKey === observedMove.previousLocator,
          );
          if (!item) return [];
          plans.push(
            await prepareItemRelink(
              item.itemId,
              { kind: 'VAULT_RELATIVE', locator: observedMove.path },
              {
                snapshot,
                state,
                ...(observedMove.destination
                  ? { observedDestination: observedMove.destination.sourceId }
                  : {}),
              },
            ),
          );
        }
        const locations = new Set<string>();
        for (const plan of plans) {
          const key = plan.targetPhysicalPath;
          if (locations.has(key)) throw new Error('PRODUCT_RELINK_TARGET_OCCUPIED');
          locations.add(key);
        }
        operations.push(...plans.flatMap((plan) => plan.domainOperations));
        snapshot = applyProductSourceDomainOperations(
          await options.product.readDomainSnapshot(),
          operations,
        );
        signal?.throwIfAborted();
        await commitKnowledge(
          operations,
          observedMove?.destination
            ? undefined
            : {
                sources: [
                  ...bindings,
                  ...plans
                    .filter((plan) => plan.sourceId !== directoryTarget?.sourceId)
                    .map((plan) => {
                      const source = snapshot.sources.find(
                        (entry) => entry.sourceId === plan.sourceId,
                      );
                      if (!source) throw new Error('PRODUCT_SOURCE_NOT_REGISTERED');
                      const locator =
                        source.bindingKind === 'VAULT_RELATIVE'
                          ? source.vaultLocator!
                          : (source.externalLocator ?? plan.devicePhysicalRoot);
                      return {
                        sourceId: plan.sourceId,
                        enabled: true,
                        binding: {
                          kind: source.bindingKind,
                          locator,
                          locatorKey: locator,
                          rootRealPath: plan.devicePhysicalRoot,
                        },
                      };
                    }),
                ],
              },
        );
        if (!observedMove && options.host.resolveBodyAttachment) {
          const ids = [
            ...new Set([
              ...targets.map((target) => target.itemId),
              ...(directory?.items.map((item) => item.itemId) ?? []),
            ]),
          ];
          for (let offset = 0; offset < ids.length; offset += 128)
            for (const id of await options.product.invalidateFileReferenceTargets(
              ids.slice(offset, offset + 128),
            ))
              dependentSources.add(id);
        }
        return plans;
      });
      if (observedMove) {
        if (committed.length && !observedMove.destination) await syncObservations();
        const plan = committed[0];
        const destination = plan
          ? { sourceId: plan.sourceId, locator: plan.relativeLocatorKey }
          : observedMove.destination;
        if (destination)
          await ingestSourceWithIntent(
            destination.sourceId,
            {
              kind: 'ITEM_HINTS',
              changes: [{ relativeLocatorKey: destination.locator, expectedPresence: 'PRESENT' }],
            },
            false,
            signal,
          );
        await ingestSourceWithIntent(
          observedMove.previousSourceId,
          {
            kind: 'ITEM_HINTS',
            changes: [
              { relativeLocatorKey: observedMove.previousLocator, expectedPresence: 'ABSENT' },
            ],
          },
          false,
          signal,
        );
        return;
      }
      await syncObservations();
      for (const sourceId of new Set([
        ...committed.map((plan) => plan.sourceId),
        ...(directoryTarget ? [directoryTarget.sourceId] : []),
      ]))
        await ingestSource(sourceId);
      await runMainMutation(async () => {
        const snapshot = await options.product.readDomainSnapshot();
        const empty = [...new Set(committed.map((plan) => plan.previousSourceId))].filter(
          (sourceId) =>
            snapshot.sources.some(
              (source) => source.sourceId === sourceId && source.targetKind === 'FILE',
            ) && !snapshot.items.some((item) => item.sourceId === sourceId),
        );
        await commitSourceRetirement(
          empty.map((sourceId) => ({ kind: 'RETIRE_PHYSICAL_SOURCE', sourceId })),
          empty,
        );
      });
      await syncObservations();
      if (dependentSources.size)
        await runtime.refreshSourceConsumers({ sourceIds: [...dependentSources] });
      return directoryTarget;
    };
    const relinkProductTargets = async (
      targets: readonly { readonly itemId: ItemId; readonly path: string }[],
      signal?: AbortSignal,
    ) => {
      await commitRelinkTargets(targets, signal);
    };

    const resolveCurrentProductTarget = async (
      sourceId: SourceId,
      relativeScopeKey = '',
      itemId?: ItemId,
    ) =>
      runMainMutation(async () => {
        const snapshot = await options.product.readDomainSnapshot();
        const source = snapshot.sources.find(
          (candidate) => candidate.sourceId === parseSourceId(sourceId),
        );
        if (!source) throw new Error('PRODUCT_SOURCE_NOT_REGISTERED');
        const state = await options.product.readDeviceSourceState();
        const route = await options.host.resolveRuntimeRoute(
          state.sources[sourceId]?.binding?.rootRealPath,
          source.targetKind,
          source,
        );
        if (itemId !== undefined) {
          const fact = (await options.product.readItemsById([parseItemId(itemId)]))[0];
          if (!fact || fact.sourceId !== sourceId || fact.continuity !== 'PRESENT') return null;
          const path = await options.host.resolveProductTarget(
            route,
            'FILE',
            source.targetKind === 'FILE' ? '' : fact.relativeLocatorKey,
          );
          return path ? { path, route, source, fact } : null;
        }
        const path = await options.host.resolveProductTarget(
          route,
          source.targetKind,
          relativeScopeKey,
        );
        return path ? { path, route, source, fact: undefined } : null;
      });

    const resolveItemFile: ProductSourceIngestionRuntime['resolveItemFile'] = async (
      sourceId,
      itemId,
      signal,
    ) => {
      signal?.throwIfAborted();
      const { items, state, sources } = await options.product.readItemDisplayFacts([
        parseItemId(itemId),
      ]);
      signal?.throwIfAborted();
      const fact = items.find((item) => item.itemId === itemId && item.sourceId === sourceId);
      const source = sources.find((entry) => entry.sourceId === sourceId);
      if (!fact || fact.continuity !== 'PRESENT' || !source) return null;
      const route = await options.host.resolveRuntimeRoute(
        state.sources[sourceId]?.binding?.rootRealPath,
        source.targetKind,
        source,
      );
      signal?.throwIfAborted();
      const scope = source.targetKind === 'FILE' ? '' : fact.relativeLocatorKey;
      const path = await options.host.resolveProductTarget(route, 'FILE', scope, signal);
      signal?.throwIfAborted();
      if (!path) return null;
      return route.kind === 'VAULT_API'
        ? {
            path,
            vaultLocator: parseRelativeLocatorKey(
              [route.currentVaultLocator, scope].filter(Boolean).join('/'),
            ),
          }
        : { path };
    };

    const resolveExternalMarkdownOwner = async (path: string, signal: AbortSignal) => {
      const route = [...rootToSource]
        .filter(([root, entry]) => {
          const relation = filesystemRelation(path, root);
          return !entry.missing && (relation === 'SAME' || relation === 'CANDIDATE_CHILD_OF');
        })
        .toSorted(([left], [right]) => right.length - left.length)[0];
      if (!route) return undefined;
      const [root, entry] = route;
      const locator = parseRelativeLocatorKey(
        relative(root, path).split(sep).join('/') || basename(path),
      );
      const { items } = await options.product.readSourceIngestionContext({
        sourceId: entry.sourceId,
        locators: [locator],
      });
      signal.throwIfAborted();
      const item = items.find(
        (current) => current.relativeLocatorKey === locator && current.presence === 'PRESENT',
      );
      return item ? { itemId: item.itemId, root } : undefined;
    };

    const readExternalMarkdownLinkTargets: ProductSourceIngestionRuntime['readExternalMarkdownLinkTargets'] =
      async (path, targets, signal) => {
        signal.throwIfAborted();
        const owner = await resolveExternalMarkdownOwner(path, signal);
        const explicitLocations = async (unresolved: Iterable<string>) => {
          const locations: { target: string; location: KnowledgeItemDisplayLocation }[] = [];
          const locate = options.host.resolveBodyAttachmentLocation;
          if (!locate) return locations;
          const origin = { kind: 'EXTERNAL' as const, path, folder: resolve(path, '..') };
          for (const target of unresolved) {
            signal.throwIfAborted();
            if (!isExplicitMarkdownLocalTarget(target)) continue;
            const location = await locate(origin, target, signal);
            if (location) locations.push({ target, location });
          }
          return locations;
        };
        if (!owner) return { locations: await explicitLocations(targets) };
        const selected = new Map<string, ItemId>();
        const needed = new Set(targets);
        let cursor = -1;
        let cursorKind: import('@/core/markdown').MarkdownContentReferenceKind = 'BODY';
        while (needed.size && targets.length) {
          const page = await options.product.readBodyReferences(
            owner.itemId,
            cursor,
            undefined,
            cursorKind,
          );
          signal.throwIfAborted();
          for (const entry of page) {
            if (!entry.targetItemId || !needed.delete(entry.target)) continue;
            selected.set(entry.target, parseItemId(entry.targetItemId));
          }
          if (page.length < 128) break;
          cursor = page.at(-1)!.ordinal;
          cursorKind = page.at(-1)!.referenceKind;
        }
        const query = async () => {
          const unresolved = Array.from(needed);
          for (let offset = 0; offset < unresolved.length; offset += 128) {
            const matches = await options.product.readLocalLinkCandidates(
              owner.itemId,
              unresolved.slice(offset, offset + 128),
            );
            signal.throwIfAborted();
            for (const { target, itemId } of matches) {
              selected.set(target, itemId);
              needed.delete(target);
            }
          }
        };
        // Read the matching Space scopes before the first candidate query so an
        // observation that settles during this read is visible to that query.
        const scopes =
          needed.size && externalObservation?.waitForPendingLinks
            ? await options.product.readLocalLinkScopes(owner.itemId)
            : [];
        signal.throwIfAborted();
        await query();
        if (needed.size && externalObservation?.waitForPendingLinks) {
          const { markdownLocalLinkCandidates } = await import('@/core/markdown/markdown-contract');
          const names = [...needed].flatMap((target) =>
            markdownLocalLinkCandidates(target).map(({ key }) => key),
          );
          if (names.length && scopes.length) {
            const pendingLinks = externalObservation?.waitForPendingLinks?.(
              owner.root,
              scopes.map(({ include, excludes }) => ({
                include: resolve(owner.root, include),
                excludes: excludes.map((scope) => resolve(owner.root, scope)),
              })),
              names,
              signal,
            );
            if (pendingLinks && (await awaitHostResult(pendingLinks, signal))) await query();
          }
        }
        const locations: { target: string; location: KnowledgeItemDisplayLocation }[] = [];
        const byItem = new Map<ItemId, KnowledgeItemDisplayLocation>();
        const ids = [...new Set(selected.values())];
        for (let offset = 0; offset < ids.length; offset += 128) {
          const facts = await options.product.readItemsById(ids.slice(offset, offset + 128), true);
          const references = facts
            .filter((fact) => fact.continuity === 'PRESENT')
            .map((fact) => ({
              itemId: fact.itemId,
              sourceId: fact.sourceId,
              assetKind: fact.assetKind,
              relativeLocator: fact.relativeLocatorKey,
              availability: 'PRESENT' as const,
            }));
          for (const result of await runtime.readItemDisplayLocations(references))
            byItem.set(result.itemId, result.location);
          signal.throwIfAborted();
        }
        for (const [target, itemId] of selected) {
          const location = byItem.get(itemId);
          if (location) locations.push({ target, location });
        }
        locations.push(...(await explicitLocations(needed)));
        return { itemId: owner.itemId, locations };
      };

    const operateResolvedProductTarget = async (
      sourceId: SourceId,
      relativeScopeKey = '',
      itemId?: ItemId,
    ): Promise<boolean> => {
      const target = await resolveCurrentProductTarget(sourceId, relativeScopeKey, itemId);
      const path = target?.path;
      if (!path) return false;
      try {
        await options.host.openProductTarget(path);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw cause;
      }
      return true;
    };

    const cleanupConfirmedTrash = async (pendingTrash: PendingTrashCleanup) => {
      if (pendingTrash.phase === 'PREPARED') throw new Error('DEVICE_SOURCE_TRASH_NOT_CONFIRMED');
      if (pendingTrash.phase === 'FINALIZED') {
        await commitKnowledge([], {
          trash: { kind: 'CLEAR', operationId: pendingTrash.operationId },
        });
        return [];
      }
      const mutation = await commitKnowledge(pendingTrash.retirementOperations, {
        trash: { kind: 'FINALIZE', operationId: pendingTrash.operationId },
      });
      if (mutation.retiredWaveforms?.length)
        await options.onWaveformVersionsRetired?.(mutation.retiredWaveforms);
      await commitKnowledge([], {
        trash: { kind: 'CLEAR', operationId: pendingTrash.operationId },
      });
      return mutation.retiredItemSources;
    };

    const recoverPendingTrash = async () => {
      const state = await options.product.readDeviceSourceState();
      const pendingTrash = state.pendingTrashCleanup;
      if (!pendingTrash) return;
      if (pendingTrash.phase === 'PREPARED') {
        // HR-U06: only the same still-present target makes this interrupted intent stale.
        // Absence, an unavailable Host, or a relocated target never proves OS trash success.
        const snapshot = await options.product.readDomainSnapshot();
        const source = snapshot.sources.find(
          (candidate) => candidate.sourceId === pendingTrash.target.sourceId,
        );
        if (!source) return;
        let path: string | null;
        try {
          path = await options.host.resolveProductTarget(
            { kind: 'EXTERNAL_FS', rootRealPath: pendingTrash.nativeAbsolutePath },
            pendingTrash.target.itemId ? 'FILE' : source.targetKind,
          );
        } catch {
          return;
        }
        if (path !== pendingTrash.nativeAbsolutePath) return;
        await commitKnowledge([], {
          trash: { kind: 'CLEAR', operationId: pendingTrash.operationId },
        });
        return;
      }
      await runMainMutation(() => cleanupConfirmedTrash(pendingTrash), true);
    };

    await recoverPendingTrash();
    throwIfAdmissionClosed();

    const reconcileTransport = async (signal?: AbortSignal, notifySearch = true) => {
      if (signal?.aborted) return false;
      let sourceChanged = false;
      await c01.reconcile(signal, (applyReconciliation) =>
        runDurableMutation(async () => {
          admitObservation(signal);
          const before = await options.product.readDomainSnapshot();
          if (await options.product.readPendingTrashCleanup())
            throw new Error('PRODUCT_PHYSICAL_DELETE_CLEANUP_PENDING');
          const changed = await applyReconciliation();
          const after = await options.product.readDomainSnapshot();
          sourceChanged =
            JSON.stringify([before.sources, before.items, before.mounts, before.exclusions]) !==
            JSON.stringify([after.sources, after.items, after.mounts, after.exclusions]);
          if (changed) {
            const previousFields = new Map(
              before.authoredFileFields.map((field) => [
                fileFieldKey(field.target, field.field),
                field,
              ]),
            );
            const currentFields = new Map(
              after.authoredFileFields.map((field) => [
                fileFieldKey(field.target, field.field),
                field,
              ]),
            );
            const changedFields = [...currentFields]
              .filter(
                ([key, field]) =>
                  JSON.stringify(previousFields.get(key)?.value) !== JSON.stringify(field.value),
              )
              .map(([, field]) => [field.field, field.value] as const);
            const removedFields = [...previousFields]
              .filter(([key]) => !currentFields.has(key))
              .map(([, field]) => [field.field, null] as const);
            if (changedFields.length || removedFields.length)
              await notifyFileFields(Object.fromEntries([...changedFields, ...removedFields]));
          }
          if (notifySearch) {
            const afterIds = new Set(after.sources.map((source) => source.sourceId));
            for (const source of before.sources)
              if (!afterIds.has(source.sourceId))
                void dispatchSearchHandoff(() =>
                  options.onPhysicalSourceRetired?.(source.sourceId),
                );
            const publicDomainChanged =
              sourceChanged ||
              JSON.stringify([before.spaces, before.relatedItemPairs]) !==
                JSON.stringify([after.spaces, after.relatedItemPairs]);
            if (changed && publicDomainChanged)
              await notifyCommitted(sourceChanged ? undefined : [], {
                domainOperationKinds: [],
                materializedSourceIds: [],
                projectionChanged: true,
                sourceChanged,
              });
          }
          return changed;
        }),
      );
      if (!signal?.aborted) await publishCommittedC01();
      if (!signal?.aborted) scheduleC01Maintenance();
      if (!signal?.aborted && externalObservation && sourceChanged) await syncObservations();
      return sourceChanged;
    };

    // Read-only startup must remain available while uncertain trash evidence blocks mutations.
    await runDurableMutation(async () => {
      const [sources, state, { continuity }] = await Promise.all([
        options.product.readSourcesById(),
        options.product.readDeviceSourceState(),
        repositories(),
      ]);
      const currentSourceIds = new Set(
        (await continuity.listCommittedRevisions({ completedDiscoveryOnly: true })).map(
          ({ sourceId }) => sourceId,
        ),
      );
      const missingEnabledSourceIds = visibleDeviceSources({ sources }, state).flatMap(
        ({ sourceId }) =>
          state.sources[sourceId]?.enabled === true && !currentSourceIds.has(sourceId)
            ? [sourceId]
            : [],
      );
      if (missingEnabledSourceIds.length > 0) {
        initialBaselinePendingSourceIds = new Set(missingEnabledSourceIds);
      }
    });

    throwIfAdmissionClosed();
    const startObservations = async () => {
      if (closing || !observationActive || externalObservation) return;
      const capturedEpoch = observationEpoch;
      const observationSignal = observationController.signal;
      const onExternalEvent = async (event: ProductSourceExternalObservationEvent) => {
        if (!observationActive || capturedEpoch !== observationEpoch) return;
        if (event.root === options.portableStore.transportRoot) {
          return runObservation(observationSignal, async () => {
            // Wake-only: return before root reconfiguration drains the native callback.
            // The existing writer and per-Source coalesce own all admitted work.
            void runObservation(observationSignal, async () => {
              const sourceChanged = await reconcileTransport(observationSignal);
              admitObservation(observationSignal);
              if (sourceChanged) await runtime.reconcileEnabledSources(observationSignal);
            }).catch((cause: unknown) =>
              runtimeDiagnostics.error('IKU_C01_TRANSPORT_OBSERVATION_FAILED', cause),
            );
          });
        }
        const observed = rootToSource.get(event.root);
        if (!observed) return;
        const { sourceId } = observed;
        if (observed.missing) {
          // Release the D01 callback before replacing roots: replaceRoots drains that callback.
          void runSourceObservation(sourceId, observationSignal, async () => {
            if (
              (await options.product.readPendingTrashCleanup())?.affectedSourceIds.includes(
                sourceId,
              )
            )
              return;
            await ingestSourceWithIntent(sourceId, undefined, false, observationSignal);
            admitObservation(observationSignal);
            await syncObservations();
          }).catch((cause: unknown) => {
            if (observationActive && !observationSignal.aborted)
              runtimeDiagnostics.error('IKU_EXTERNAL_SOURCE_RECOVERY_FAILED', cause);
          });
          return;
        }
        return runSourceObservation(sourceId, observationSignal, async () => {
          if (
            (await options.product.readPendingTrashCleanup())?.affectedSourceIds.includes(sourceId)
          )
            return;
          if (event.kind === 'RECONCILE') {
            await ingestSourceWithIntent(sourceId, undefined, false, observationSignal);
            return;
          }
          const committed = await recoverContinuity(sourceId);
          const priorItems = committed === null ? {} : projectCommittedProductItemFacts(committed);
          const changes: ProductSourceItemAcquisitionHint[] = event.changedLocatorKeys.map(
            (relativeLocatorKey) => ({ relativeLocatorKey, expectedPresence: 'PRESENT' }),
          );
          let reconcile = false;
          for (const relativeLocatorKey of event.removedLocatorKeys) {
            if (
              Object.entries(priorItems).some(
                ([locator, fact]) =>
                  fact.continuity === 'PRESENT' &&
                  locator !== relativeLocatorKey &&
                  relativeLocatorContains(relativeLocatorKey, parseRelativeLocatorKey(locator)),
              )
            ) {
              reconcile = true;
              break;
            }
            if (priorItems[relativeLocatorKey]?.continuity === 'PRESENT') {
              changes.push({ relativeLocatorKey, expectedPresence: 'ABSENT' });
            }
          }
          if (reconcile)
            await ingestSourceWithIntent(sourceId, undefined, false, observationSignal);
          else if (changes.length > 0)
            await ingestSourceWithIntent(
              sourceId,
              { kind: 'ITEM_HINTS', changes },
              false,
              observationSignal,
            );
        });
      };
      externalObservation = options.host.createExternalObservation(
        onExternalEvent,
        options.onExternalTreeChange &&
          ((root, changes) => {
            if (!observationActive || capturedEpoch !== observationEpoch) return;
            const observed = rootToSource.get(root);
            if (observed) options.onExternalTreeChange?.(observed.sourceId, changes);
          }),
      );
      throwIfDisposed();
      vaultObservation = options.host.createVaultObservation((event) => {
        if (!observationActive || capturedEpoch !== observationEpoch) return;
        if (event.kind === 'DIRTY')
          return runSourceObservation(event.sourceId, observationSignal, () =>
            handleVaultObservation(event, observationSignal),
          );
        if (event.kind === 'SOURCE_LAYOUT_RENAMED' && event.fileMove)
          return runSourceObservation(event.fileMove.previousSourceId, observationSignal, () =>
            handleVaultObservation(event, observationSignal),
          );
        return runObservation(observationSignal, () =>
          handleVaultObservation(event, observationSignal),
        );
      });
      throwIfDisposed();
      await syncObservations();
    };
    await startObservations();

    const mutateRelatedItemOperations = (operations: readonly ProductSourceDomainOperation[]) => {
      throwIfDisposed();
      return runMainMutation(async () => {
        await commitKnowledge(operations);
        return options.product.readDomainSnapshot();
      });
    };

    const registerSourceBinding = async (
      request: ProductSourceRegistrationRequest,
      relationOnly = false,
      signal?: AbortSignal,
    ) => {
      const registration = await runMainMutation(async () => {
        signal?.throwIfAborted();
        const sources = await options.product.readSourcesById();
        const state = await options.product.readDeviceSourceState();
        const existing = sources.map((source) =>
          hostSourceInput(source, state.sources[source.sourceId]),
        );
        const resolved = await options.host.resolveRegistration(request.binding, existing);
        const same = resolved.comparisons.filter((entry) => entry.relation === 'SAME');
        if (same.length > 1) throw new Error('PRODUCT_SOURCE_PATH_EQUIVALENCE_CONFLICT');
        const proposedSourceId = same[0]?.existingSourceId ?? createSourceId();
        const registrationInput = {
          committed: { sources, items: [] },
          resolved,
          sourceId: proposedSourceId,
        };
        const target =
          resolved.targetKind === 'FILE'
            ? resolveProductFileRegistrationTarget(registrationInput)
            : undefined;
        const items = target?.existing
          ? (
              await options.product.readSourceIngestionItems({
                sourceId: target.sourceId,
                locators: [target.locator],
              })
            ).items
          : [];
        const admission = target
          ? admitProductFileRegistration({ items, resolved, target })
          : admitProductSourceRegistration(registrationInput);
        const projectionChanged = admission.domainOperations.some(
          ({ kind }) => kind === 'REGISTER_SOURCE' || kind === 'SET_SOURCE_PARENT',
        );
        signal?.throwIfAborted();
        const currentSource = sources.find((source) => source.sourceId === admission.sourceId);
        const currentBinding = state.sources[admission.sourceId]?.binding;
        const coveredDirectory =
          currentSource?.targetKind === 'DIRECTORY' && resolved.targetKind === 'FILE';
        const binding = coveredDirectory
          ? (currentBinding ?? {
              kind: currentSource.bindingKind,
              locator:
                currentSource.vaultLocator ??
                currentSource.externalLocator ??
                admission.devicePhysicalRoot,
              locatorKey:
                currentSource.vaultLocator ??
                currentSource.externalLocator ??
                admission.devicePhysicalRoot,
              rootRealPath: admission.devicePhysicalRoot,
            })
          : {
              kind: resolved.kind,
              locator:
                resolved.portableVaultLocator ??
                resolved.externalLocator ??
                admission.devicePhysicalRoot,
              locatorKey:
                resolved.portableVaultLocator ??
                resolved.externalLocator ??
                admission.devicePhysicalRoot,
              rootRealPath: admission.devicePhysicalRoot,
            };
        const devicePatch =
          relationOnly && currentBinding
            ? undefined
            : {
                sources: [
                  {
                    sourceId: admission.sourceId,
                    ...(!relationOnly ? { enabled: request.enabled ?? true } : {}),
                    binding,
                  },
                ],
              };
        if (admission.domainOperations.length || devicePatch)
          await commitKnowledge(admission.domainOperations, devicePatch);
        if (projectionChanged) {
          await readCommittedProjection();
        }
        if (
          !relationOnly &&
          (request.enabled ?? true) &&
          resolved.targetKind === 'DIRECTORY' &&
          admission.domainOperations.some((operation) => operation.kind === 'REGISTER_SOURCE')
        )
          initialCoverSources.add(admission.sourceId);
        return { admission, resolved, itemLocator: target?.locator };
      });
      if (!relationOnly && initialBaselinePendingSourceIds !== null && (request.enabled ?? true)) {
        initialBaselinePendingSourceIds.add(registration.admission.sourceId);
      }
      if (!relationOnly) await syncObservations();
      return registration;
    };

    const admitPhysicalTarget = async (
      target: string | ProductSourceRegistrationBindingInput,
      signal?: AbortSignal,
    ): Promise<ProductRecoverySource> => {
      signal?.throwIfAborted();
      throwIfDisposed();
      const binding: ProductSourceRegistrationBindingInput =
        typeof target === 'string' ? { kind: 'EXTERNAL_ABSOLUTE', locator: target } : target;
      // One owning registration transaction qualifies this target; no whole-library replay.
      const { admission, resolved, itemLocator } = await registerSourceBinding(
        { binding },
        true,
        signal,
      );
      if (resolved.targetKind === 'FILE') {
        let item = (await options.product.readItemsById([admission.itemId!]))[0];
        if (!item && !itemLocator) throw new Error('RELATED_FILE_PRODUCT_COMMIT_REQUIRED');
        if (item?.continuity !== 'PRESENT') {
          signal?.throwIfAborted();
          // This accepted target command grants one read, not independent observation demand.
          await ingestSourceWithIntent(
            admission.sourceId,
            {
              kind: 'ITEM_HINTS',
              changes: [
                {
                  relativeLocatorKey: parseRelativeLocatorKey(
                    item?.relativeLocatorKey ?? itemLocator,
                  ),
                  expectedPresence: 'PRESENT',
                },
              ],
            },
            false,
            signal,
            true,
          );
          item = (await options.product.readItemsById([admission.itemId!]))[0];
        }
        if (item?.continuity !== 'PRESENT') throw new Error('RELATED_FILE_PRODUCT_COMMIT_REQUIRED');
      }
      return {
        sourceId: admission.sourceId,
        ...(admission.itemId ? { itemId: admission.itemId } : {}),
        targetKind: resolved.targetKind ?? 'DIRECTORY',
        name: binding.locator,
      };
    };

    const admitMarkdownAttachment = async (
      target: string | ProductSourceRegistrationBindingInput,
      signal?: AbortSignal,
    ) => {
      try {
        return await admitPhysicalTarget(target, signal);
      } catch (cause) {
        if (
          cause instanceof Error &&
          (cause.message === 'P008_HIDDEN_SOURCE' || cause.message === 'P008_PROTECTED_SOURCE')
        ) {
          signal?.throwIfAborted();
          return null;
        }
        throw cause;
      }
    };

    async function bindLateLocalLinks(
      changedItemIds: readonly ItemId[],
      publishReferences: (itemId: ItemId, fromObservedTarget: boolean) => void,
      signal: AbortSignal,
      observedTargets?: ReadonlySet<ItemId>,
    ) {
      const changed = new Set(changedItemIds);
      for (let offset = 0; offset < changedItemIds.length; offset += 128) {
        const ids = changedItemIds.slice(offset, offset + 128);
        let paths: Map<string, string[]> | undefined;
        let after: ItemId | undefined;
        do {
          if (signal.aborted) return;
          const owners = await options.product.readPendingLocalLinkOwners(ids, after);
          const explicitOwners = new Set<ItemId>();
          const changedOwners = new Map<ItemId, boolean>();
          for (const owner of owners) {
            for (const referenceKind of ['BODY', 'PROPERTY_COVER'] as const) {
              let cursor = -1;
              let cursorKind: import('@/core/markdown').MarkdownContentReferenceKind = 'BODY';
              for (;;) {
                const references =
                  referenceKind === 'BODY'
                    ? await options.product.readBodyReferences(owner, cursor, undefined, cursorKind)
                    : await options.product.readUnboundCoverLinks(owner, cursor);
                if (!references.length || signal.aborted) break;
                cursor = references.at(-1)!.ordinal;
                const last = references.at(-1)!;
                if ('referenceKind' in last) cursorKind = last.referenceKind as typeof cursorKind;
                const unbound = references.filter(
                  (reference) => !('targetItemId' in reference && reference.targetItemId),
                );
                if (unbound.some(({ target }) => isExplicitMarkdownLocalTarget(target)))
                  explicitOwners.add(owner);
                const candidates = new Map(
                  (
                    await options.product.readLocalLinkCandidates(
                      owner,
                      unbound.map(({ target }) => target),
                    )
                  ).map((candidate) => [candidate.target, candidate]),
                );
                const bindings = unbound.flatMap((reference) => {
                  const { ordinal, target, contentSha256 } = reference;
                  const candidate = candidates.get(target);
                  return contentSha256 &&
                    candidate &&
                    changed.has(candidate.itemId) &&
                    (referenceKind === 'BODY' ||
                      candidate.assetKind === 'IMAGE' ||
                      candidate.assetKind === 'VIDEO')
                    ? [
                        {
                          ordinal,
                          target,
                          contentSha256,
                          referenceKind:
                            'referenceKind' in reference
                              ? (reference.referenceKind as typeof cursorKind)
                              : referenceKind,
                          targetItemId: candidate.itemId,
                        },
                      ]
                    : [];
                });
                if (bindings.length && !signal.aborted) {
                  const results = await runMainMutation(() =>
                    options.product.bindBodyReferences(owner, bindings),
                  );
                  if (results.some(Boolean)) {
                    const hit = results.some(
                      (bound, index) =>
                        bound && observedTargets?.has(bindings[index]!.targetItemId),
                    );
                    changedOwners.set(owner, changedOwners.get(owner) === true || hit);
                  }
                }
                if (references.length < 128) break;
              }
            }
          }
          if (explicitOwners.size && !paths) {
            paths = new Map<string, string[]>();
            for (const fact of await options.product.readItemsById(ids, true)) {
              if (fact.continuity !== 'PRESENT') continue;
              const target = await resolveItemFile(fact.sourceId, fact.itemId, signal);
              if (!target) continue;
              const name = basename(target.path).toLowerCase();
              const names =
                fact.assetKind === 'MARKDOWN' && name.endsWith('.md')
                  ? [name, name.slice(0, -3)]
                  : [name];
              for (const key of names) paths.set(key, [...(paths.get(key) ?? []), target.path]);
            }
          }
          if (explicitOwners.size && paths?.size)
            await reconcileBodyReferences([...explicitOwners], {
              latePaths: paths,
              lateSignal: signal,
              ...(observedTargets ? { observedTargets } : {}),
              onBound: (itemId, bound, fromObservedTarget) => {
                const previous = changedOwners.get(itemId);
                changedOwners.delete(itemId);
                if (previous !== undefined || bound)
                  publishReferences(itemId, previous === true || fromObservedTarget);
              },
            });
          for (const [itemId, hit] of changedOwners) publishReferences(itemId, hit);
          after = owners.length === 128 ? owners.at(-1) : undefined;
        } while (after);
      }
    }

    const reconcileBodyReferences = async (
      itemIds: readonly ItemId[],
      {
        previousSourceIds = [],
        expectedRevision,
        expectedCovers,
        repairSignal,
        missingItemIds,
        onBound,
        latePaths,
        lateSignal,
        observedTargets,
      }: {
        previousSourceIds?: readonly SourceId[];
        expectedRevision?: number;
        expectedCovers?: ReadonlyMap<ItemId, PendingFolderCover>;
        repairSignal?: AbortSignal;
        missingItemIds?: readonly ItemId[] | undefined;
        onBound?: (itemId: ItemId, changed: boolean, fromObservedTarget: boolean) => void;
        latePaths?: ReadonlyMap<string, readonly string[]>;
        lateSignal?: AbortSignal | undefined;
        observedTargets?: ReadonlySet<ItemId>;
      },
    ) => {
      const resolveBodyAttachment = options.host.resolveBodyAttachment;
      if (!resolveBodyAttachment) {
        for (const itemId of itemIds) onBound?.(itemId, false, false);
        return [];
      }
      const affected = new Set<SourceId>(previousSourceIds);
      const changed = new Set<ItemId>();
      try {
        for (const itemId of itemIds) {
          (repairSignal ?? lateSignal)?.throwIfAborted();
          let fromObservedTarget = false;
          let revision = expectedRevision;
          const expectedCover = expectedCovers?.get(itemId);
          const current = async () => {
            if (revision === undefined) return true;
            const [item] = await options.product.readItemsById([itemId]);
            if (item?.lastSeenRevision === revision) return true;
            const coverJob = pendingFolderCovers.get(itemId);
            // Discovery may advance the seen revision while retaining the committed body facts.
            if (
              !coverJob ||
              coverJob !== expectedCover ||
              item?.continuity !== 'PRESENT' ||
              !item.markdownProjectionComplete ||
              item.contentFactsRevision !== coverJob.contentFactsRevision ||
              item.sourceId !== coverJob.sourceId ||
              item.relativeLocatorKey !== coverJob.relativeLocatorKey ||
              item.lastSeenRevision === undefined
            )
              return false;
            revision = item.lastSeenRevision;
            return true;
          };
          if (!(await current())) continue;
          type BodyBinding = Parameters<ProductWorkerBridge['bindBodyReferences']>[1][number];
          const recordBindings = (
            bindings: readonly BodyBinding[],
            results: readonly boolean[],
          ) => {
            if (results.some(Boolean)) changed.add(itemId);
            fromObservedTarget ||= results.some(
              (bound, index) => bound && observedTargets?.has(bindings[index]!.targetItemId),
            );
          };
          type MissingBodyGroup = {
            references: Omit<BodyBinding, 'targetItemId'>[];
            candidates: Set<ItemId>;
          };
          const repairs = new Map<ItemId, MissingBodyGroup>();
          let expectedOwner: { sourceId: string; relativeLocator: string } | undefined;
          let repairSha: string | undefined;
          const targets = new Map<string, Awaited<ReturnType<typeof admitMarkdownAttachment>>>();
          const admitResolved = async (path: string, vaultLocator = false) => {
            let admitted = targets.get(path);
            if (admitted === undefined) {
              admitted = await admitMarkdownAttachment(
                vaultLocator ? { kind: 'VAULT_RELATIVE', locator: path } : path,
                repairSignal ?? lateSignal,
              );
              targets.set(path, admitted);
            }
            return admitted;
          };
          const resolveLatePath = async (
            origin: KnowledgeItemDisplayLocation,
            target: string,
            purpose: 'automatic' | 'cover',
          ) => {
            const witnesses = latePaths?.get(markdownLocalTargetName(target).toLowerCase());
            if (!witnesses || !isExplicitMarkdownLocalTarget(target)) return null;
            const path = await resolveBodyAttachment(origin, target, purpose, lateSignal);
            return path && witnesses.some((item) => filesystemRelation(item, path) === 'SAME')
              ? path
              : null;
          };
          let afterOrdinal = -1;
          let afterReferenceKind: import('@/core/markdown').MarkdownContentReferenceKind = 'BODY';
          let resolved = true;
          for (;;) {
            const page = await options.product.readBodyReferences(
              itemId,
              afterOrdinal,
              missingItemIds,
              afterReferenceKind,
            );
            if (!page.length) break;
            const origin = (await runtime.readItemDisplayLocations([page[0]!.reference]))[0]
              ?.location;
            if (!origin) {
              resolved = false;
              break;
            }
            if (repairSignal) {
              const { sourceId, relativeLocator, contentSha256 } = page[0]!;
              if (
                expectedOwner &&
                (expectedOwner.sourceId !== sourceId ||
                  expectedOwner.relativeLocator !== relativeLocator ||
                  repairSha !== contentSha256)
              ) {
                repairs.clear();
                break;
              }
              expectedOwner ??= { sourceId, relativeLocator };
              repairSha ??= contentSha256;
            }
            const indexed =
              origin.kind === 'EXTERNAL' && !latePaths
                ? new Map(
                    (
                      await options.product.readLocalLinkCandidates(
                        itemId,
                        page.map((reference) => reference.target),
                      )
                    ).map((candidate) => [candidate.target, candidate.itemId]),
                  )
                : undefined;
            const bindings: BodyBinding[] = [];
            for (const reference of page) {
              (repairSignal ?? lateSignal)?.throwIfAborted();
              let group: MissingBodyGroup | undefined;
              if (repairSignal) {
                if (!(reference.targetItemId && reference.targetMissing)) continue;
                const previous = parseItemId(reference.targetItemId);
                group = repairs.get(previous) ?? { references: [], candidates: new Set() };
                repairs.set(previous, group);
                group.references.push({
                  referenceKind: reference.referenceKind,
                  ordinal: reference.ordinal,
                  target: reference.target,
                  contentSha256: reference.contentSha256,
                  expectedTargetItemId: previous,
                });
              } else if (reference.targetItemId) continue;
              const candidate = indexed?.get(reference.target);
              if (candidate) {
                if (group) group.candidates.add(candidate);
                else
                  bindings.push({
                    referenceKind: reference.referenceKind,
                    ordinal: reference.ordinal,
                    target: reference.target,
                    contentSha256: reference.contentSha256,
                    targetItemId: candidate,
                  });
                continue;
              }
              if (
                !repairSignal &&
                origin.kind === 'EXTERNAL' &&
                !isExplicitMarkdownLocalTarget(reference.target)
              )
                continue;
              const vaultLocator = repairSignal && origin.kind === 'VAULT';
              const path = latePaths
                ? await resolveLatePath(origin, reference.target, 'automatic')
                : await resolveBodyAttachment(
                    origin,
                    reference.target,
                    vaultLocator ? 'vault-locator' : repairSignal ? undefined : 'automatic',
                    repairSignal ?? lateSignal ?? options.disposalSignal,
                  );
              if (!path) continue;
              if (!(await current())) break;
              const admitted = await admitResolved(path, !!vaultLocator);
              if (!admitted?.itemId || admitted.itemId === itemId) continue;
              if (group) {
                group.candidates.add(admitted.itemId);
                continue;
              }
              bindings.push({
                referenceKind: reference.referenceKind,
                ordinal: reference.ordinal,
                target: reference.target,
                contentSha256: reference.contentSha256,
                targetItemId: admitted.itemId,
              });
              affected.add(admitted.sourceId);
            }
            if (bindings.length)
              recordBindings(
                bindings,
                await runMainMutation(() =>
                  options.product.bindBodyReferences(itemId, bindings, {
                    sourceId: page[0]!.sourceId,
                    relativeLocator: page[0]!.relativeLocator,
                  }),
                ),
              );
            afterOrdinal = page.at(-1)!.ordinal;
            afterReferenceKind = page.at(-1)!.referenceKind;
            if (page.length < 128) break;
          }
          if (latePaths) {
            const [fact] = await options.product.readItemsById([itemId]);
            const origin =
              fact &&
              (
                await runtime.readItemDisplayLocations([
                  {
                    itemId,
                    sourceId: fact.sourceId,
                    relativeLocator: fact.relativeLocatorKey,
                    assetKind: fact.assetKind,
                    availability: 'PRESENT',
                  },
                ])
              )[0]?.location;
            if (origin)
              for (let after = -1; ;) {
                const page = await options.product.readUnboundCoverLinks(itemId, after);
                const bindings: BodyBinding[] = [];
                for (const { ordinal, target, contentSha256 } of page) {
                  lateSignal?.throwIfAborted();
                  if (!contentSha256) continue;
                  const path = await resolveLatePath(origin, target, 'cover');
                  if (!path) continue;
                  const admitted = await admitResolved(path);
                  if (!admitted?.itemId || admitted.itemId === itemId) continue;
                  bindings.push({
                    referenceKind: 'PROPERTY_COVER',
                    ordinal,
                    target,
                    contentSha256,
                    targetItemId: admitted.itemId,
                  });
                  affected.add(admitted.sourceId);
                }
                if (bindings.length)
                  recordBindings(
                    bindings,
                    await runMainMutation(() =>
                      options.product.bindBodyReferences(itemId, bindings),
                    ),
                  );
                if (page.length < 128) break;
                after = page.at(-1)!.ordinal;
              }
          }
          if (repairSignal && expectedOwner) {
            // Multiple spellings of the same former file stay grouped only when native links agree.
            const bindings = [...repairs.values()].flatMap(({ references, candidates }) =>
              candidates.size === 1
                ? references.map((reference) => ({
                    ...reference,
                    targetItemId: [...candidates][0]!,
                  }))
                : [],
            );
            for (let offset = 0; offset < bindings.length; offset += 128) {
              repairSignal.throwIfAborted();
              const results = await runMainMutation(() => {
                repairSignal.throwIfAborted();
                return options.product.bindBodyReferences(
                  itemId,
                  bindings.slice(offset, offset + 128),
                  expectedOwner,
                );
              });
              if (results.some(Boolean)) changed.add(itemId);
            }
          }
          if (
            expectedCover &&
            pendingFolderCovers.get(itemId) === expectedCover &&
            !(await current())
          )
            continue;
          if (resolved && revision !== undefined) {
            const removed = await runMainMutation(() =>
              options.product.reconcileBodyReferenceCovers([itemId], revision!),
            );
            if (removed.length) changed.add(itemId);
          }
          onBound?.(itemId, changed.has(itemId), fromObservedTarget);
        }
      } finally {
        if (affected.size && !lateSignal?.aborted)
          await refreshSourceConsumers({ sourceIds: [...affected] }, lateSignal);
      }
      return [...changed];
    };

    const runtime: ProductSourceIngestionRuntime = {
      async bindIkuKanbanAttachmentTarget(attachment) {
        const binding = { ...attachment };
        await runMainMutation(async () => {
          const operations = await options.product.readAttachmentBindingOperations(binding);
          await commitKnowledge(operations, undefined, [], binding);
        });
      },
      readFileFields: (target) => options.product.readFileFields(target),
      async writeFileFields(target, fields, expected) {
        // Zotero SyncedSettings.set captures before awaiting; Main and Yjs must use the same patch.
        const captured = parseFileFieldTarget(target);
        const operation = {
          kind: 'PATCH_FILE_FIELDS',
          target: captured,
          fields: parseFileFieldsPatch(captured, fields),
          ...(expected === undefined ? {} : { expected: parseFileFieldsPatch(captured, expected) }),
        } as const;
        await runMainMutation(() => commitKnowledge([operation]));
      },
      admitPhysicalTarget,
      refreshSourceConsumers,
      async refreshItems(itemIds) {
        const ids = [...new Set(itemIds.map(parseItemId))];
        for (let offset = 0; offset < ids.length; offset += 1000) {
          const items = await options.product.readItemsById(ids.slice(offset, offset + 1000));
          if (items.length !== ids.slice(offset, offset + 1000).length)
            throw new Error('PRODUCT_ITEM_NOT_FOUND');
          const sources = new Map<
            SourceId,
            {
              relativeLocatorKey: ReturnType<typeof parseRelativeLocatorKey>;
              expectedPresence: 'PRESENT';
            }[]
          >();
          for (const item of items) {
            const changes = sources.get(item.sourceId) ?? [];
            changes.push({
              relativeLocatorKey: parseRelativeLocatorKey(item.relativeLocatorKey),
              expectedPresence: 'PRESENT',
            });
            sources.set(item.sourceId, changes);
          }
          for (const [sourceId, changes] of sources) {
            const result = await ingestSourceWithIntent(
              sourceId,
              { kind: 'ITEM_HINTS', changes },
              false,
              undefined,
              true,
            );
            if (result.status !== 'COMMITTED')
              throw new Error('PRODUCT_ITEM_REFRESH_NOT_COMMITTED');
          }
        }
      },
      async repairMissingBodyReferences(itemId, signal, missingItemIds) {
        const changed = await reconcileBodyReferences([itemId], {
          repairSignal: signal,
          missingItemIds,
        });
        if (changed.length) void ensureMetadataCoverCandidates(changed).catch(() => undefined);
        return changed.length > 0;
      },
      ensureMetadataCoverCandidates,
      runMediaCoverProduction: (consume) =>
        consume({
          signal: selectionCancellation.signal,
          commit: (input) => runMainMutation(() => options.product.commitMediaCoverResults(input)),
        }),
      runMediaGeocodeProduction: (consume) =>
        consume({
          signal: selectionCancellation.signal,
          commit: (entries) => runMainMutation(() => options.product.commitMediaGeocode(entries)),
        }),
      commitMediaCoverResults: (input) =>
        runMainMutation(() => options.product.commitMediaCoverResults(input)),
      getActivitySnapshot: () => activitySnapshot,
      waitForCoverWrite: (signal) =>
        awaitHostResult(
          runDurableMutation(async () => {
            signal.throwIfAborted();
            throwIfAdmissionClosed();
          }),
          signal,
        ),
      runCoverWrite: (operation, signal, explicit = false) =>
        runDurableMutation(
          () => {
            signal.throwIfAborted();
            return operation();
          },
          explicit ? foregroundWritePriority : 0,
        ),
      async reconcileUncommittedCover(vaultPath) {
        const path = parseRelativeLocatorKey(vaultPath);
        const sources = await options.product.readSourcesById();
        // An admitted standalone file may already be absent and no longer resolve as VAULT_API.
        const exact = sources.find(
          (source) =>
            source.targetKind === 'FILE' &&
            source.bindingKind === 'VAULT_RELATIVE' &&
            source.vaultLocator === path,
        );
        const topology = { sources };
        const owner =
          exact ?? vaultOwnerForPath(topology, await resolveCurrentRoutes(topology), path);
        if (!owner) return;
        const { sourceId } = owner;
        const scope = 'relativeScopeKey' in owner ? owner.relativeScopeKey : '';
        const relativeLocatorKey = scope
          ? parseRelativeLocatorKey(scope)
          : parseFileLocatorKey(path.split('/').at(-1));
        const result = await ingestSourceWithIntent(
          sourceId,
          {
            kind: 'ITEM_HINTS',
            changes: [{ relativeLocatorKey, expectedPresence: 'ABSENT' }],
          },
          false,
          undefined,
          true,
        );
        if (
          (result.status !== 'COMMITTED' || result.scopeResult === 'INCOMPLETE') &&
          (
            await options.product.readSourceIngestionItems({
              sourceId,
              locators: [relativeLocatorKey],
            })
          ).items.some((current) => current.continuity === 'PRESENT')
        )
          throw new Error('KANBAN_COVER_SOURCE_RETIREMENT_NOT_COMMITTED');
      },
      isSyncInProgress: () => c01.isSyncInProgress,
      relatedItems: createRelatedItemRuntime(mutateRelatedItemOperations, async () => {
        throwIfDisposed();
        if (!options.host.pickProductFiles) throw new Error('RELATED_FILE_SELECTION_UNAVAILABLE');
        const paths = await awaitHostResult(options.host.pickProductFiles());
        const itemIds: ItemId[] = [];
        for (const path of paths) {
          const admitted = await admitPhysicalTarget(path);
          if (!admitted.itemId) throw new Error('RELATED_FILE_PRODUCT_COMMIT_REQUIRED');
          itemIds.push(admitted.itemId);
        }
        return itemIds;
      }),
      async unlinkDirectorySource(sourceIdInput) {
        throwIfDisposed();
        const sourceId = parseSourceId(sourceIdInput);
        const projection = await runMainMutation(async () => {
          const snapshot = await options.product.readDomainSnapshot();
          const source = snapshot.sources.find((entry) => entry.sourceId === sourceId);
          const retired = source
            ? undefined
            : (await options.product.readSourceRetirements()).find(
                (entry) => entry.sourceId === sourceId,
              );
          if (!source && !retired) throw new Error('PRODUCT_SOURCE_NOT_REGISTERED');
          if ((source ?? retired)!.targetKind !== 'DIRECTORY')
            throw new Error('PRODUCT_SOURCE_UNLINK_DIRECTORY_REQUIRED');
          return commitSourceRetirement(
            source ? [{ kind: 'RETIRE_PHYSICAL_SOURCE', sourceId }] : [],
            [sourceId],
          );
        });
        await syncObservations();
        const state = await options.product.readDeviceSourceState();
        for (const affected of projection.affectedResolvedSourceIds) {
          if (affected !== sourceId && state.sources[affected]?.enabled)
            await ingestSource(affected);
        }
      },

      async registerSource(request) {
        return (await registerSourceBinding(request)).admission.sourceId;
      },
      async rebindSource(sourceIdInput, request, signal) {
        const sourceId = parseSourceId(sourceIdInput);
        const dependentSources = new Set<SourceId>();
        await runMainMutation(async () => {
          signal?.throwIfAborted();
          const portableSnapshot = await options.product.readDomainSnapshot();
          const source = portableSnapshot.sources.find(
            (candidate) => candidate.sourceId === sourceId,
          );
          if (!source) throw new Error('PRODUCT_SOURCE_NOT_REGISTERED');
          const state = await options.product.readDeviceSourceState();
          const existing = portableSnapshot.sources
            .filter((candidate) => candidate.sourceId !== sourceId)
            .map((candidate) => hostSourceInput(candidate, state.sources[candidate.sourceId]));
          const resolved = await options.host.resolveRegistration(request.binding, existing);
          const operations = admitProductSourceRebind({
            committed: portableSnapshot,
            sourceId,
            resolved,
          });
          await commitKnowledge(operations, {
            sources: [
              {
                sourceId,
                ...(request.enabled === undefined ? {} : { enabled: request.enabled }),
                binding: {
                  kind: source.bindingKind,
                  locator:
                    resolved.portableVaultLocator ??
                    resolved.externalLocator ??
                    resolved.devicePhysicalRoot,
                  locatorKey:
                    resolved.portableVaultLocator ??
                    resolved.externalLocator ??
                    resolved.devicePhysicalRoot,
                  rootRealPath: resolved.devicePhysicalRoot,
                },
              },
            ],
          });
          if (
            options.host.resolveBodyAttachment &&
            state.sources[sourceId]?.binding?.rootRealPath !== resolved.devicePhysicalRoot
          ) {
            const ids = portableSnapshot.items
              .filter((item) => item.sourceId === sourceId)
              .map((item) => item.itemId);
            for (let offset = 0; offset < ids.length; offset += 128)
              for (const id of await options.product.invalidateFileReferenceTargets(
                ids.slice(offset, offset + 128),
              ))
                dependentSources.add(id);
          }
        });
        await syncObservations();
        await ingestSource(sourceId);
        if (dependentSources.size)
          await runtime.refreshSourceConsumers({ sourceIds: [...dependentSources] });
      },
      queryProductTargetRecovery,
      async ensureQuerySourceReady(request, signal) {
        signal?.throwIfAborted();
        // Folder statistics observe committed content. The existing source pipeline fills the index.
        const requirement = request.folderUsage
          ? 'NONE'
          : knowledgeQueryContentRequirement(request);
        const required = await options.product.readQuerySourceBaselines(request);
        signal?.throwIfAborted();
        const state = await options.product.readDeviceSourceState(
          required.map((row) => row.sourceId),
        );
        for (const row of required) {
          signal?.throwIfAborted();
          if (!state.sources[row.sourceId]?.enabled || row.availability === 'SOURCE_UNAVAILABLE')
            continue;
          if (
            row.committedRevision === null ||
            (requirement !== 'NONE' && row.completedDiscoveryRevision === null)
          ) {
            await ingestDiscovery(row.sourceId);
            signal?.throwIfAborted();
            if (requirement !== 'NONE') await active.get(row.sourceId)?.discovered;
          }
          if (requirement !== 'NONE') {
            let afterItemId: ItemId | undefined;
            do {
              signal?.throwIfAborted();
              const page = await options.product.readSourceIngestionItems({
                sourceId: row.sourceId,
                afterItemId,
                pendingOnly: true,
                markdownOnly: requirement === 'MARKDOWN',
              });
              signal?.throwIfAborted();
              if (page.items.length)
                await runtime.refreshItems(page.items.map((item) => item.itemId));
              afterItemId = page.nextAfterItemId;
            } while (afterItemId);
          }
        }
        signal?.throwIfAborted();
        if (requirement === 'NONE') return;
        const ready = await options.product.readQuerySourceBaselines(request);
        signal?.throwIfAborted();
        if (
          ready.some(
            (row) =>
              row.enabled === 1 &&
              row.availability === 'AVAILABLE' &&
              (row.completedDiscoveryRevision === null ||
                (requirement === 'ALL' ? row.contentPending > 0 : row.markdownPending > 0)),
          )
        )
          throw new Error('PRODUCT_INITIAL_BASELINE_PENDING');
      },
      async readItemDisplayLocations(references, includeMedia = false) {
        if (references.length > MAX_KNOWLEDGE_QUERY_LIMIT)
          throw new Error('PRODUCT_ITEM_DISPLAY_PAGE_LIMIT_INVALID');
        if (references.length === 0) return [];
        const requested = new Map(
          references.map((reference) => [
            parseItemId(reference.itemId),
            parseSourceId(reference.sourceId),
          ]),
        );
        const {
          sources: sourceFacts,
          state,
          items,
          media,
        } = await options.product.readItemDisplayFacts([...requested.keys()]);
        const mediaByItem = includeMedia
          ? new Map(media.map((entry) => [entry.itemId, entry]))
          : undefined;
        const sources = new Map(sourceFacts.map((source) => [source.sourceId, source]));
        const routes = new Map<SourceId, ProductSourceRuntimeRoute>();
        const result: { itemId: ItemId; location: KnowledgeItemDisplayLocation }[] = [];
        for (const fact of items) {
          if (requested.get(fact.itemId) !== fact.sourceId) continue;
          const source = sources.get(fact.sourceId);
          if (!source) continue;
          let route = routes.get(source.sourceId);
          if (!route) {
            route = await options.host.resolveRuntimeRoute(
              state.sources[source.sourceId]?.binding?.rootRealPath,
              source.targetKind,
              source,
            );
            routes.set(source.sourceId, route);
          }
          const location = options.host.projectItemDisplayLocation(
            route,
            source.targetKind,
            fact.relativeLocatorKey,
          );
          if (!location) continue;
          const mediaFact = mediaByItem?.get(fact.itemId);
          const version =
            mediaFact &&
            (mediaFact.mediaKind === 'AUDIO' || mediaFact.mediaKind === 'VIDEO') &&
            fact.continuity === 'PRESENT' &&
            fact.contentFactsRevision != null &&
            fact.sizeBytes != null &&
            fact.mtimeMs != null
              ? {
                  itemId: fact.itemId,
                  revision: fact.contentFactsRevision,
                  sizeBytes: fact.sizeBytes,
                  mtimeMs: fact.mtimeMs,
                  durationSeconds: mediaFact.durationSeconds,
                  ...(mediaFact.mediaKind === 'VIDEO' && mediaFact.codec
                    ? { videoCodec: mediaFact.codec }
                    : {}),
                }
              : undefined;
          result.push({
            itemId: fact.itemId,
            location: version ? { ...location, media: version } : location,
          });
        }
        return result;
      },
      async resolveVaultItem(sourceId, itemId) {
        return (await resolveItemFile(sourceId, itemId))?.vaultLocator ?? null;
      },
      resolveItemFile,
      readExternalMarkdownLinkTargets,
      relinkProductTargets,
      async locateProductTarget(target, itemId, signal) {
        signal?.throwIfAborted();
        const recovery =
          typeof target === 'string'
            ? await queryProductTargetRecovery(target, itemId)
            : { oldPath: target.recordedPath, targetKind: target.targetKind, itemId: undefined };
        const path = await awaitHostResult(
          options.host.pickProductTarget(
            recovery.targetKind,
            recovery.oldPath,
            signal
              ? AbortSignal.any([signal, selectionCancellation.signal])
              : selectionCancellation.signal,
          ),
          signal,
        );
        if (path === null) return false;
        if (typeof target !== 'string')
          return target.items && target.targetKind === 'DIRECTORY'
            ? (await commitRelinkTargets([], signal, { path, items: target.items }))!
            : admitPhysicalTarget(path, signal);
        if (recovery.itemId)
          await relinkProductTargets([{ itemId: recovery.itemId, path }], signal);
        else
          await runtime.rebindSource(
            target,
            { binding: { kind: 'EXTERNAL_ABSOLUTE', locator: path } },
            signal,
          );
        return true;
      },
      openResolvedProductTarget: (sourceId, relativeScopeKey, itemId) =>
        operateResolvedProductTarget(sourceId, relativeScopeKey, itemId),
      ingestSource,
      async setObservationActive(next) {
        throwIfDisposed();
        if (closing && next) return;
        if (!next) {
          stopC01Publication?.();
          stopObservations();
          return;
        }
        if (!observationActive) {
          observationActive = true;
          observationEpoch++;
          observationStartTime = Date.now();
          observationController = new AbortController();
        }
        await startObservations();
        void publishCommittedC01();
        scheduleC01Maintenance();
      },
      async reconcileTransport(signal) {
        await reconcileTransport(signal);
      },
      hasPendingRebuild: () => rebuildSources.size > 0,
      async reconcileEnabledSources(signal, rebuildProgress) {
        const workSignal = signal
          ? AbortSignal.any([signal, observationController.signal])
          : undefined;
        return runObservation(workSignal, async () => {
          const { sources, state, projection } = await runMainMutation(async () => ({
            sources: await options.product.readSourcesById(),
            state: await options.product.readDeviceSourceState(),
            projection: rebuildProgress
              ? await options.product.readSpaceMountProjection()
              : undefined,
          }));
          const { continuity } = await repositories();
          const visibleSources = visibleDeviceSources({ sources }, state);
          const committedBefore = new Set(
            (await continuity.listCommittedRevisions({ completedDiscoveryOnly: true })).map(
              ({ sourceId }) => sourceId,
            ),
          );
          if (initialBaselinePendingSourceIds !== null) {
            initialBaselinePendingSourceIds = new Set(
              visibleSources.flatMap(({ sourceId }) =>
                state.sources[sourceId]?.enabled === true && !committedBefore.has(sourceId)
                  ? [sourceId]
                  : [],
              ),
            );
          }
          for (const { sourceId } of visibleSources) {
            if (options.disposalSignal?.aborted || workSignal?.aborted) return;
            if (!state.sources[sourceId]?.enabled) continue;
            if (initialBaselinePendingSourceIds !== null && committedBefore.has(sourceId)) continue;
            const first = await ingestDiscovery(
              sourceId,
              undefined,
              false,
              workSignal,
              false,
              rebuildProgress && rebuildSources.has(sourceId)
                ? {
                    task: rebuildProgress,
                    contains: buildSourceInclusionPredicate(projection?.scopes ?? [], sourceId),
                  }
                : undefined,
            );
            const discovered = (await active.get(sourceId)?.discovered) ?? first;
            if (
              rebuildProgress &&
              !workSignal?.aborted &&
              (discovered.status === 'STALE_DISCARDED' ||
                (discovered.status === 'COMMITTED' && discovered.scopeResult === 'INCOMPLETE'))
            )
              rebuildProgress.start('scan')('warn');
          }
          if (initialBaselinePendingSourceIds !== null) {
            const committedAfter = new Set(
              (await continuity.listCommittedRevisions({ completedDiscoveryOnly: true })).map(
                ({ sourceId }) => sourceId,
              ),
            );
            initialBaselinePendingSourceIds = new Set(
              visibleSources.flatMap(({ sourceId }) =>
                state.sources[sourceId]?.enabled === true && !committedAfter.has(sourceId)
                  ? [sourceId]
                  : [],
              ),
            );
            if (initialBaselinePendingSourceIds.size > 0) {
              throw new Error('PRODUCT_INITIAL_BASELINE_PENDING');
            }
            initialBaselinePendingSourceIds = null;
          }
        });
      },
      async createSpace(name, logoRef) {
        const spaceId = createContentSpaceId();
        await runMainMutation(async () => {
          await commitKnowledge([
            {
              kind: 'CREATE_SPACE',
              spaceId,
              name,
              ...(logoRef ? { logoRef } : {}),
            },
          ]);
          await readCommittedProjection();
        });
        return spaceId;
      },
      async updateSpaceProfile(spaceIdInput, name, logoRef) {
        const spaceId = parseContentSpaceId(spaceIdInput);
        await runMainMutation(async () => {
          await commitKnowledge([
            {
              kind: 'SET_SPACE_PROFILE',
              spaceId,
              name,
              ...(logoRef ? { logoRef } : {}),
            },
          ]);
          await readCommittedProjection();
        });
      },
      async deleteSpace(spaceIdInput) {
        const spaceId = parseContentSpaceId(spaceIdInput);
        await runMainMutation(async () => {
          await commitKnowledge([{ kind: 'DELETE_SPACE', spaceId }]);
          await readCommittedProjection();
        });
        await syncObservations();
      },
      async addSpaceRootMount(spaceIdInput, sourceIdInput, relativeScopeKeyInput = '') {
        const spaceId = parseContentSpaceId(spaceIdInput);
        const sourceId = parseSourceId(sourceIdInput);
        const relativeScopeKey =
          relativeScopeKeyInput === '' ? '' : parseRelativeLocatorKey(relativeScopeKeyInput);
        await runMainMutation(async () => {
          await commitKnowledge([
            {
              kind: 'ADD_SPACE_ROOT_MOUNT',
              spaceId,
              sourceId,
              relativeScopeKey,
            },
          ]);
          await readCommittedProjection();
        });
        await syncObservations();
      },
      addVaultRootMounts: (spaceId, locators) =>
        runtime.addSpaceRootMounts(
          spaceId,
          locators.map((locator) => ({ kind: 'VAULT_RELATIVE', locator })),
        ),
      async addSpaceRootMounts(spaceIdInput, bindings) {
        const spaceId = parseContentSpaceId(spaceIdInput);
        const inputs = new Map<
          string,
          { binding: ProductSourceRegistrationBindingInput; depth: number }
        >();
        for (const binding of bindings) {
          if (binding.kind === 'VAULT_RELATIVE') {
            const locator = parseRelativeLocatorScopeKey(binding.locator);
            inputs.set(JSON.stringify([binding.kind, locator]), {
              binding: { kind: binding.kind, locator },
              depth: locator ? locator.split('/').length : 0,
            });
          } else {
            if (!isAbsolute(binding.locator))
              throw new Error('P008_EXTERNAL_SOURCE_ABSOLUTE_REQUIRED');
            const physical = resolve(binding.locator);
            const key = JSON.stringify([binding.kind, physicalPathKey(physical)]);
            if (!inputs.has(key)) inputs.set(key, { binding, depth: physicalPathDepth(physical) });
          }
        }
        const orderedBindings = [...inputs.values()].toSorted(
          (left, right) =>
            left.depth - right.depth || left.binding.locator.localeCompare(right.binding.locator),
        );
        const signal = observationController.signal;
        let task: TaskProgress | undefined;
        let releaseScanFeed: (() => void) | undefined;
        let settle: SettleTaskStep | undefined;
        const contentWorks: Promise<unknown>[] = [];
        type FolderSourceProgress = {
          range: SourceProgressRange;
          baseline: number | null;
          discovery: Promise<ProductSourceIngestionAttemptResult>;
          discovered?: ProductSourceIngestionAttemptResult;
          attached?: Set<SourceProgressRange>;
        };
        const registered = new Map<SourceId, FolderSourceProgress>();
        const begin = (
          contains: SourceProgressRange['contains'],
        ): SourceProgressRange | undefined => {
          if (!task) {
            task = options.beginFolderImportProgress?.();
            releaseScanFeed = task?.holdFeed('scan');
            settle = task?.start('scan');
          }
          return task && { task, contains };
        };
        const trackContentWork = (work: Promise<unknown>) => {
          const releaseContentFeed = task?.holdFeed('content');
          const releaseAdmission = task?.retain();
          const release = () => {
            releaseContentFeed?.();
            releaseAdmission?.();
          };
          contentWorks.push(
            work.then(release, (cause) => {
              if (!isObservationCancellation(cause, signal, options.disposalSignal))
                task?.start('content')('warn');
              release();
            }),
          );
        };
        const registerProgress = (
          sourceId: SourceId,
          range: SourceProgressRange,
          retiringRanges?: ReadonlySet<SourceProgressRange>,
        ) => {
          const running = active.get(sourceId);
          if (
            running?.attachProgress &&
            running.progress !== retiringRanges &&
            !running.observationSignal?.aborted
          ) {
            running.attachProgress(range);
          } else {
            const waiting = pendingProgress.get(sourceId) ?? new Set<SourceProgressRange>();
            waiting.add(range);
            pendingProgress.set(sourceId, waiting);
          }
        };
        const cleanupProgress = () => {
          for (const [sourceId, registration] of registered) {
            registration.attached?.delete(registration.range);
            const waiting = pendingProgress.get(sourceId);
            if (waiting?.delete(registration.range) && !waiting.size)
              pendingProgress.delete(sourceId);
          }
          registered.clear();
          releaseScanFeed?.();
          task?.finish();
          task = undefined;
          settle = undefined;
        };
        const targets = await runMainMutation(async () => {
          let working = await options.product.readDomainSnapshot('MOUNT_TOPOLOGY');
          if (!working.spaces.some((space) => space.spaceId === spaceId))
            throw new Error('CONTENT_SPACE_NOT_FOUND');
          const state = await options.product.readDeviceSourceState();
          const resolveRoute =
            options.host.createRouteBatch?.() ??
            options.host.resolveRuntimeRoute.bind(options.host);
          const routes = new Map(await resolveCurrentRoutes(working, state, resolveRoute));
          const plannedBindings = new Map<SourceId, string>();
          const plannedOperations: ProductSourceDomainOperation[] = [];
          const newSources: { readonly sourceId: SourceId; readonly devicePhysicalRoot: string }[] =
            [];
          const plannedTargets = new Map<string, ProductSourceRootMountTarget>();
          const newMounts: InitialCoverMount[] = [];
          for (const { binding } of orderedBindings) {
            const existing = working.sources.map((source) => {
              const devicePhysicalRoot =
                plannedBindings.get(source.sourceId) ??
                state.sources[source.sourceId]?.binding?.rootRealPath;
              return {
                source,
                ...(devicePhysicalRoot === undefined ? {} : { devicePhysicalRoot }),
              };
            });
            const resolved = await options.host.resolveRegistration(binding, existing);
            if (resolved.targetKind === 'FILE') throw new Error('PRODUCT_SOURCE_FOLDER_REQUIRED');
            const same = resolved.comparisons.filter(
              (comparison) => comparison.relation === 'SAME',
            );
            if (same.length > 1) throw new Error('PRODUCT_SOURCE_PATH_EQUIVALENCE_CONFLICT');
            let target: ProductSourceRootMountTarget;
            if (same.length === 1) {
              const sourceId = same[0]!.existingSourceId;
              if (
                working.sources.find((source) => source.sourceId === sourceId)?.targetKind !==
                'DIRECTORY'
              )
                throw new Error('PRODUCT_SOURCE_FOLDER_REQUIRED');
              target = { sourceId, relativeScopeKey: '' };
            } else {
              const covering = resolved.comparisons
                .filter(
                  (comparison) =>
                    comparison.relation === 'CANDIDATE_CHILD_OF' &&
                    working.sources.some(
                      (source) =>
                        source.sourceId === comparison.existingSourceId &&
                        source.targetKind === 'DIRECTORY',
                    ),
                )
                .toSorted(
                  (left, right) => (right.existingDepth ?? -1) - (left.existingDepth ?? -1),
                );
              if (
                covering.length > 1 &&
                covering[0]!.existingDepth === covering[1]!.existingDepth
              ) {
                throw new Error('PRODUCT_SOURCE_PARENT_AMBIGUOUS');
              }
              const parent = covering[0];
              const coveringSource = working.sources.find(
                (source) => source.sourceId === parent?.existingSourceId,
              );
              const coveringRoute = coveringSource && routes.get(coveringSource.sourceId);
              if (
                coveringSource?.bindingKind === resolved.kind &&
                resolved.kind === 'VAULT_RELATIVE' &&
                coveringRoute?.kind === 'VAULT_API'
              ) {
                target = {
                  sourceId: coveringSource.sourceId,
                  relativeScopeKey: vaultRelativeScope(
                    coveringRoute.currentVaultLocator,
                    resolved.portableVaultLocator!,
                  ),
                };
              } else if (
                coveringSource?.bindingKind === resolved.kind &&
                resolved.kind === 'EXTERNAL_ABSOLUTE' &&
                coveringRoute?.kind === 'EXTERNAL_FS' &&
                parent?.relativeLocatorKey
              ) {
                target = {
                  sourceId: coveringSource.sourceId,
                  relativeScopeKey: parent.relativeLocatorKey,
                };
              } else {
                const canonicalSourceId = createSourceId();
                const admission = admitProductSourceRegistration({
                  committed: working,
                  resolved,
                  sourceId: canonicalSourceId,
                });
                plannedOperations.push(...admission.domainOperations);
                working = applyProductSourceDomainOperations(working, admission.domainOperations);
                plannedBindings.set(admission.sourceId, admission.devicePhysicalRoot);
                const registeredSource = working.sources.find(
                  (source) => source.sourceId === admission.sourceId,
                )!;
                routes.set(
                  admission.sourceId,
                  await resolveRoute(admission.devicePhysicalRoot, 'DIRECTORY', registeredSource),
                );
                if (
                  admission.domainOperations.some(
                    (operation) => operation.kind === 'REGISTER_SOURCE',
                  )
                ) {
                  newSources.push({
                    sourceId: admission.sourceId,
                    devicePhysicalRoot: admission.devicePhysicalRoot,
                  });
                }
                target = { sourceId: admission.sourceId, relativeScopeKey: '' };
              }
            }
            plannedTargets.set(JSON.stringify([target.sourceId, target.relativeScopeKey]), target);
            if (
              working.mounts.some(
                (mount) =>
                  mount.spaceId === spaceId &&
                  mount.sourceId === target.sourceId &&
                  mount.relativeScopeKey === target.relativeScopeKey,
              )
            )
              continue;
            const mount = { spaceId, ...target };
            working = { ...working, mounts: [...working.mounts, mount] };
            plannedOperations.push({ kind: 'ADD_SPACE_ROOT_MOUNT', ...mount });
            newMounts.push({
              spaceId,
              sourceId: target.sourceId,
              scope: target.relativeScopeKey,
              excluded: [],
              collecting: true,
              activeDemands: 0,
            });
          }
          if (!plannedOperations.length)
            return {
              plannedTargets: [...plannedTargets.values()],
              newMounts,
              affectedSources: new Set<SourceId>(),
              previouslyEnabled: new Set<SourceId>(),
              scopes: [],
            };
          const visibleSourceIds = new Set(
            visibleDeviceSources(working, state).map(({ sourceId }) => sourceId),
          );
          const affectedSources = new Set<SourceId>();
          const previouslyEnabled = new Set<SourceId>();
          await commitKnowledge(
            plannedOperations,
            {
              sources: newSources.map(({ sourceId, devicePhysicalRoot }) => {
                const source = working.sources.find((entry) => entry.sourceId === sourceId)!;
                return {
                  sourceId,
                  enabled: false,
                  binding: {
                    kind: source.bindingKind,
                    locator: source.vaultLocator ?? source.externalLocator ?? devicePhysicalRoot,
                    locatorKey: source.vaultLocator ?? source.externalLocator ?? devicePhysicalRoot,
                    rootRealPath: devicePhysicalRoot,
                  },
                };
              }),
            },
            [],
            undefined,
            buildSourcePositions(working, state, routes),
            async () => {
              if (!observationActive || signal.aborted) return;
              try {
                for (const mount of newMounts) initialCoverMounts.add(mount);
                const projection = await options.product.readSpaceMountProjection();
                admitObservation(signal);
                const scopes = projection.scopes.filter((scope) => scope.owningSpaceId === spaceId);
                for (const scope of scopes) {
                  if (
                    scope.scopeEffect === 'INCLUDE' &&
                    visibleSourceIds.has(scope.resolvedSourceId) &&
                    newMounts.some(
                      (mount) =>
                        mount.sourceId === scope.owningMountSourceId &&
                        mount.scope === scope.owningMountRelativeScopeKey,
                    )
                  )
                    affectedSources.add(scope.resolvedSourceId);
                }
                for (const sourceId of affectedSources) {
                  const wasEnabled = state.sources[sourceId]?.enabled === true;
                  if (wasEnabled) previouslyEnabled.add(sourceId);
                  const { completedDiscoveryRevision: baseline } =
                    await options.product.readSourceIngestionItems({ sourceId, locators: [] });
                  admitObservation(signal);
                  const running = active.get(sourceId);
                  if (wasEnabled && baseline !== null && (running || !pending.has(sourceId)))
                    continue;
                  const matchesMount = (scope: (typeof scopes)[number], mount: InitialCoverMount) =>
                    scope.owningMountSourceId === mount.sourceId &&
                    scope.owningMountRelativeScopeKey === mount.scope;
                  const sourceScopes = scopes.filter(
                    (scope) => scope.resolvedSourceId === sourceId,
                  );
                  const matches = newMounts.map((mount) => ({
                    mount,
                    contains: buildSourceInclusionPredicate(
                      sourceScopes.filter((scope) => matchesMount(scope, mount)),
                      sourceId,
                    ),
                    projected: sourceScopes.some((scope) => matchesMount(scope, mount)),
                  }));
                  const base = begin((locator) =>
                    matches.some(
                      ({ mount, contains, projected }) =>
                        initialCoverMounts.has(mount) &&
                        (mount.sourceId === sourceId
                          ? relativeLocatorScopeContains(mount.scope, locator) &&
                            !mount.excluded.some((excluded) =>
                              relativeLocatorScopeContains(excluded, locator),
                            )
                          : projected && contains(locator)),
                    ),
                  );
                  if (!base) continue;
                  const discovery = Promise.withResolvers<ProductSourceIngestionAttemptResult>();
                  const registration: FolderSourceProgress = {
                    baseline,
                    discovery: discovery.promise,
                    range: {
                      ...base,
                      wholeSource: newMounts.some(
                        (mount) =>
                          mount.sourceId === sourceId &&
                          mount.scope === '' &&
                          !mount.excluded.length &&
                          sourceScopes.some(
                            (scope) =>
                              matchesMount(scope, mount) &&
                              scope.scopeEffect === 'INCLUDE' &&
                              scope.resolvedRelativeScopeKey === '',
                          ) &&
                          !sourceScopes.some(
                            (scope) =>
                              matchesMount(scope, mount) && scope.scopeEffect === 'EXCLUDE',
                          ),
                      ),
                      onAttach(ranges, work) {
                        registration.attached = ranges;
                        trackContentWork(work);
                      },
                      onDiscovered(result) {
                        registration.discovered = result;
                        discovery.resolve(result);
                      },
                    },
                  };
                  registered.set(sourceId, registration);
                  registerProgress(sourceId, registration.range);
                }
              } catch (cause) {
                for (const mount of newMounts) {
                  mount.collecting = false;
                  releaseIdleCoverMount(mount);
                }
                settle?.('skipped');
                cleanupProgress();
                if (!isObservationCancellation(cause, signal, options.disposalSignal))
                  runtimeDiagnostics.error('IKU_P008_FOLDER_PROGRESS_REGISTRATION_FAILED', cause);
              }
            },
          );
          return {
            plannedTargets: [...plannedTargets.values()],
            newMounts,
            affectedSources,
            previouslyEnabled,
          };
        });
        // Main topology is committed. Catch-up cannot delay or reject folder-add success.
        let enteredObservation = false;
        if (observationActive && targets.newMounts.length) {
          void runObservation(signal, async () => {
            enteredObservation = true;
            let failed = false;
            try {
              await syncObservations();
              admitObservation(signal);
              const [currentState, revisions] = await Promise.all([
                options.product.readDeviceSourceState([...targets.affectedSources]),
                options.product.listCommittedRevisions({ completedDiscoveryOnly: true }),
              ]);
              const completed = new Set(revisions.map(({ sourceId }) => sourceId));
              const catchUp = new Set<SourceId>();
              for (const sourceId of targets.affectedSources) {
                admitObservation(signal);
                if (!currentState.sources[sourceId]?.enabled) continue;
                const running = active.get(sourceId);
                const registration = registered.get(sourceId);
                const needsCatchUp =
                  registration !== undefined ||
                  !targets.previouslyEnabled.has(sourceId) ||
                  !completed.has(sourceId) ||
                  (!running && pending.has(sourceId));
                if (!needsCatchUp) continue;
                catchUp.add(sourceId);
                if (registration || (running && !completed.has(sourceId))) {
                  const discovered = registration?.attached
                    ? await awaitHostResult(registration.discovery, signal)
                    : registration?.discovered;
                  if (
                    discovered?.status === 'COMMITTED' &&
                    discovered.scopeResult === 'COMPLETE_SUCCESS'
                  )
                    continue;
                  if (discovered && registration) {
                    admitObservation(signal);
                    const retiringRanges = registration.attached;
                    // The next discovery can already be queued while the failed one drains.
                    registerProgress(sourceId, registration.range, retiringRanges);
                    if (running && running.progress === retiringRanges) {
                      await awaitHostResult(running.work, signal);
                    }
                  }
                  const { completedDiscoveryRevision } =
                    await options.product.readSourceIngestionItems({
                      sourceId,
                      locators: [],
                    });
                  if (
                    completedDiscoveryRevision !== null &&
                    completedDiscoveryRevision > (registration?.baseline ?? 0)
                  )
                    continue;
                }
                const first = await ingestDiscovery(sourceId, undefined, false, signal, false);
                const entry = active.get(sourceId);
                const work = entry?.acquisition ?? entry?.work;
                if (work) contentWorks.push(work.catch(() => undefined));
                const discovered = entry ? await awaitHostResult(entry.discovered, signal) : first;
                if (
                  !signal.aborted &&
                  (discovered.status === 'STALE_DISCARDED' ||
                    (discovered.status === 'COMMITTED' && discovered.scopeResult === 'INCOMPLETE'))
                )
                  failed = true;
              }
              for (const mount of targets.newMounts) {
                if (
                  !initialCoverMounts.has(mount) ||
                  !currentState.sources[mount.sourceId]?.enabled
                )
                  continue;
                if (catchUp.has(mount.sourceId)) continue;
                const { route, shadows } = await readIngestionContext(mount.sourceId);
                if (
                  route.kind === 'UNAVAILABLE' ||
                  (route.kind === 'EXTERNAL_FS' && mount.scope === '') ||
                  !options.host.sourceMountHints
                )
                  continue;
                let bufferedScanCount = 0;
                const flushBufferedScan = () => {
                  if (task && bufferedScanCount > 0) {
                    task.advance('scan', bufferedScanCount);
                    bufferedScanCount = 0;
                  }
                };
                for await (const changes of options.host.sourceMountHints(
                  route,
                  mount.scope,
                  shadows,
                  signal,
                  () => {
                    failed = true;
                    if (!signal.aborted) {
                      begin(() => false);
                      flushBufferedScan();
                    }
                  },
                )) {
                  if (!initialCoverMounts.has(mount)) break;
                  const inScopeChanges = changes.filter(
                    (change) =>
                      !hasHiddenPathSegment(change.relativeLocatorKey) &&
                      relativeLocatorScopeContains(mount.scope, change.relativeLocatorKey) &&
                      !mount.excluded.some((scope) =>
                        relativeLocatorScopeContains(scope, change.relativeLocatorKey),
                      ),
                  );
                  if (!inScopeChanges.length) continue;
                  bufferedScanCount += inScopeChanges.length;
                  flushBufferedScan();
                  const baseline = await options.product.readSourceIngestionContext({
                    sourceId: mount.sourceId,
                    locators: inScopeChanges.map((change) => change.relativeLocatorKey),
                  });
                  admitObservation(signal);
                  const known = new Set(
                    baseline.items
                      .filter(
                        (item) =>
                          item.continuity === 'PRESENT' && item.contentFactsRevision != null,
                      )
                      .map((item) => item.relativeLocatorKey),
                  );
                  const withinMount = inScopeChanges.filter(
                    (change) => !known.has(change.relativeLocatorKey),
                  );
                  if (withinMount.length) {
                    const hintProgress = begin(
                      (locator) =>
                        initialCoverMounts.has(mount) &&
                        relativeLocatorScopeContains(mount.scope, locator) &&
                        !mount.excluded.some((scope) =>
                          relativeLocatorScopeContains(scope, locator),
                        ),
                    );
                    flushBufferedScan();
                    const { promise: pageDiscovered, resolve: resolvePageDiscovered } =
                      Promise.withResolvers<ProductSourceIngestionAttemptResult>();
                    const work = ingestSourceWithIntent(
                      mount.sourceId,
                      { kind: 'ITEM_HINTS', changes: withinMount },
                      false,
                      signal,
                      false,
                      hintProgress,
                      resolvePageDiscovered,
                    );
                    trackContentWork(work);
                    let discovered = await awaitHostResult(
                      Promise.race([pageDiscovered, work]),
                      signal,
                    );
                    if (discovered.status === 'STALE_DISCARDED' && !signal.aborted) {
                      discovered = await awaitHostResult(work, signal);
                    }
                    if (
                      !signal.aborted &&
                      (discovered.status === 'STALE_DISCARDED' ||
                        (discovered.status === 'COMMITTED' &&
                          discovered.scopeResult === 'INCOMPLETE'))
                    )
                      failed = true;
                  }
                }
              }
              // Discovery for this folder import is complete; let Step 1 check off before CONTENT finishes.
              settle?.(signal.aborted ? 'skipped' : failed ? 'warn' : 'done');
              releaseScanFeed?.();
              if (contentWorks.length) await Promise.allSettled(contentWorks);
            } catch (cause) {
              failed = !isObservationCancellation(cause, signal, options.disposalSignal);
              throw cause;
            } finally {
              for (const mount of targets.newMounts) {
                mount.collecting = false;
                releaseIdleCoverMount(mount);
              }
              settle?.(signal.aborted ? 'skipped' : failed ? 'warn' : 'done');
              cleanupProgress();
            }
          })
            .catch((cause: unknown) =>
              runtimeDiagnostics.error('IKU_P008_FOLDER_CATCH_UP_FAILED', cause),
            )
            .finally(() => {
              if (enteredObservation) return;
              for (const mount of targets.newMounts) {
                mount.collecting = false;
                releaseIdleCoverMount(mount);
              }
              settle?.('skipped');
              cleanupProgress();
            });
        } else {
          for (const mount of targets.newMounts) {
            mount.collecting = false;
            releaseIdleCoverMount(mount);
          }
          settle?.('skipped');
          cleanupProgress();
        }
        return targets.plannedTargets;
      },
      async removeSpaceRootMount(spaceIdInput, sourceIdInput, relativeScopeKey) {
        const spaceId = parseContentSpaceId(spaceIdInput);
        const sourceId = parseSourceId(sourceIdInput);
        await runMainMutation(async () => {
          await commitKnowledge([
            {
              kind: 'REMOVE_SPACE_ROOT_MOUNT',
              spaceId,
              sourceId,
              relativeScopeKey:
                relativeScopeKey === '' ? '' : parseRelativeLocatorKey(relativeScopeKey),
            },
          ]);
          await readCommittedProjection();
        });
        await syncObservations();
      },
      async addSpaceMountExclusion(
        spaceIdInput,
        sourceIdInput,
        mountRelativeScopeKey,
        excludedRelativeScopeKey,
      ) {
        const spaceId = parseContentSpaceId(spaceIdInput);
        const sourceId = parseSourceId(sourceIdInput);
        await runMainMutation(async () => {
          await commitKnowledge([
            {
              kind: 'ADD_SPACE_MOUNT_EXCLUSION',
              spaceId,
              sourceId,
              mountRelativeScopeKey:
                mountRelativeScopeKey === '' ? '' : parseRelativeLocatorKey(mountRelativeScopeKey),
              excludedRelativeScopeKey: parseRelativeLocatorKey(excludedRelativeScopeKey),
            },
          ]);
          await readCommittedProjection();
        });
        await syncObservations();
      },
      async previewPhysicalDelete(target) {
        return runMainMutation(async () => {
          const [snapshot, state] = await Promise.all([
            options.product.readDomainSnapshot(),
            options.product.readDeviceSourceState(),
          ]);
          return (await preparePhysicalTrash(snapshot, state, target)).preview;
        });
      },
      async deletePhysicalTarget(target, confirmedPath) {
        const result = await runMainMutation(async () => {
          const existing = (await options.product.readDeviceSourceState()).pendingTrashCleanup;
          if (existing) {
            if (
              existing.target.sourceId !== target.sourceId ||
              (existing.target.relativeScopeKey ?? '') !== (target.relativeScopeKey ?? '') ||
              existing.target.itemId !== target.itemId ||
              existing.nativeAbsolutePath !== confirmedPath
            )
              throw new Error('DEVICE_SOURCE_TRASH_OPERATION_ALREADY_PENDING');
            if (existing.phase === 'PREPARED')
              throw new Error('DEVICE_SOURCE_TRASH_OPERATION_ALREADY_PENDING');
            // A failed logical phase rejoins the same confirmed intent; never issue another OS call.
            return {
              revisions: await cleanupConfirmedTrash(existing),
              retiredSourceIds: existing.retirementOperations.flatMap((operation) =>
                operation.kind === 'RETIRE_PHYSICAL_SOURCE' ? [operation.sourceId] : [],
              ),
            };
          }
          const [snapshot, state] = await Promise.all([
            options.product.readDomainSnapshot(),
            options.product.readDeviceSourceState(),
          ]);
          const prepared = await preparePhysicalTrash(snapshot, state, target);
          if (prepared.pending.nativeAbsolutePath !== confirmedPath)
            throw new Error('PRODUCT_TRASH_TARGET_CHANGED');
          await commitKnowledge([], {
            trash: { kind: 'PREPARE', pending: { ...prepared.pending, phase: 'PREPARED' } },
          });
          try {
            await options.host.systemTrashTarget(prepared.pending.nativeAbsolutePath);
          } catch (cause) {
            await commitKnowledge([], {
              trash: { kind: 'CLEAR', operationId: prepared.pending.operationId },
            });
            throw cause;
          }
          await commitKnowledge([], {
            trash: { kind: 'CONFIRM', operationId: prepared.pending.operationId },
          });
          const confirmed = await options.product.readPendingTrashCleanup();
          if (!confirmed) throw new Error('DEVICE_SOURCE_TRASH_CONFIRMED_STATE_MISSING');
          return {
            revisions: await cleanupConfirmedTrash(confirmed),
            retiredSourceIds: prepared.preview.retiredSourceIds,
          };
        }, true);
        await syncObservations();
        for (const sourceId of result.retiredSourceIds) {
          void dispatchSearchHandoff(() => options.onPhysicalSourceRetired?.(sourceId));
        }
        for (const { sourceId, committedRevision } of result.revisions) {
          void dispatchSearchHandoff(() =>
            options.onCommittedSource?.({
              sourceId,
              revision: committedRevision,
              scopeResult: 'POSITIVE_ONLY',
            }),
          );
        }
      },
      async prepareControlledProductRebuild() {
        return runMainMutation(async () => {
          await commitKnowledge([]);
          const { continuity } = await repositories();
          const revisions = await continuity.listCommittedRevisions({
            completedDiscoveryOnly: true,
          });
          const state = await options.product.readDeviceSourceState();
          const sources = await options.product.readSourcesById();
          const currentSourceIds = new Set(revisions.map(({ sourceId }) => sourceId));
          initialBaselinePendingSourceIds = new Set(
            visibleDeviceSources({ sources }, state).flatMap(({ sourceId }) =>
              state.sources[sourceId]?.enabled === true && !currentSourceIds.has(sourceId)
                ? [sourceId]
                : [],
            ),
          );
          if (initialBaselinePendingSourceIds.size === 0) {
            initialBaselinePendingSourceIds = null;
            return false;
          }
          return true;
        });
      },
      dispose: disposeRuntime,
    };
    if (observationActive) {
      void publishCommittedC01();
      scheduleC01Maintenance();
    }
    return {
      ...runtime,
      readFileFields: accept(runtime.readFileFields),
      ensureQuerySourceReady: accept(runtime.ensureQuerySourceReady),
      writeFileFields: accept(runtime.writeFileFields),
      bindIkuKanbanAttachmentTarget: accept(runtime.bindIkuKanbanAttachmentTarget),
      admitPhysicalTarget: accept(runtime.admitPhysicalTarget),
      refreshSourceConsumers: accept(runtime.refreshSourceConsumers),
      refreshItems: accept(runtime.refreshItems),
      repairMissingBodyReferences: accept(runtime.repairMissingBodyReferences),
      ensureMetadataCoverCandidates: accept(runtime.ensureMetadataCoverCandidates),
      runMediaCoverProduction: accept(runtime.runMediaCoverProduction),
      runMediaGeocodeProduction: accept(runtime.runMediaGeocodeProduction),
      commitMediaCoverResults: accept(runtime.commitMediaCoverResults),
      waitForCoverWrite: accept(runtime.waitForCoverWrite),
      runCoverWrite: accept(runtime.runCoverWrite),
      reconcileUncommittedCover: accept(runtime.reconcileUncommittedCover),
      readItemDisplayLocations: accept(runtime.readItemDisplayLocations),
      resolveVaultItem: accept(runtime.resolveVaultItem),
      resolveItemFile: accept(runtime.resolveItemFile),
      readExternalMarkdownLinkTargets: accept(runtime.readExternalMarkdownLinkTargets),
      relatedItems: {
        addRelatedItems: accept(runtime.relatedItems.addRelatedItems),
        addPhysicalRelatedItems: accept(runtime.relatedItems.addPhysicalRelatedItems),
        removeRelatedItem: accept(runtime.relatedItems.removeRelatedItem),
      },
      registerSource: accept(runtime.registerSource),
      rebindSource: accept(runtime.rebindSource),
      ingestSource: accept(runtime.ingestSource),
      reconcileEnabledSources: accept(runtime.reconcileEnabledSources),
      setObservationActive: accept(runtime.setObservationActive),
      reconcileTransport: accept(runtime.reconcileTransport),
      createSpace: accept(runtime.createSpace),
      updateSpaceProfile: accept(runtime.updateSpaceProfile),
      deleteSpace: accept(runtime.deleteSpace),
      addSpaceRootMount: accept(runtime.addSpaceRootMount),
      addSpaceRootMounts: accept(runtime.addSpaceRootMounts),
      addVaultRootMounts: accept(runtime.addVaultRootMounts),
      removeSpaceRootMount: accept(runtime.removeSpaceRootMount),
      addSpaceMountExclusion: accept(runtime.addSpaceMountExclusion),
      unlinkDirectorySource: accept(runtime.unlinkDirectorySource),
      queryProductTargetRecovery: accept(runtime.queryProductTargetRecovery),
      relinkProductTargets: accept(runtime.relinkProductTargets),
      locateProductTarget: accept(runtime.locateProductTarget),
      openResolvedProductTarget: accept(runtime.openResolvedProductTarget),
      previewPhysicalDelete: accept(runtime.previewPhysicalDelete),
      deletePhysicalTarget: accept(runtime.deletePhysicalTarget),
      prepareControlledProductRebuild: accept(runtime.prepareControlledProductRebuild),
    };
  } catch (cause) {
    try {
      await disposeRuntime();
    } catch (cleanupCause) {
      throw new AggregateError([cause, cleanupCause], 'PRODUCT_SOURCE_STARTUP_EXIT_FAILED', {
        cause: cleanupCause,
      });
    }
    throw cause;
  }
}
