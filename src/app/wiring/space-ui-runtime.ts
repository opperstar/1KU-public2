import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
import type { FileFieldActions } from '@/core/items/file-fields-contract';
/**
 * OWNER CONTRACT — App-facing Space snapshot and command capability.
 * Owns: active-Space resolution and Product-backed Mount/direct-child navigation projection,
 * and the single reactive handoff consumed by Shell, Picker, and Space UI.
 * @hard-rule Owns admission and complete-operation exit for this capability. Consumers
 * await the same dispose promise; abort/cancel alone is not a completion witness.
 * Does not own: Portable/Product persistence, P008 observation, Search, or leaf UI presentation.
 * Consumers must not fork this snapshot/lifecycle. Extend SpaceUiCapability at this Owner;
 * reconfirm the Owner/interface if that contract cannot express a requested behavior.
 */
import { QueryObserver, replaceEqualDeep } from '@tanstack/query-core';
import { getQueryClient } from '@/core/query/query-client';
import type { PreferenceRepository } from '@/core/preferences/preferences';
import type { KnowledgeQuery, KnowledgeQueryResult } from '@/core/knowledge/query-contract';
import type { ContentSpaceId, SourceId } from '@/core/knowledge/product-model';
import { physicalRootDisplayName } from '@/core/sources/physical-path';
import {
  createSpaceTablerIconRef,
  createSpaceMascotRef,
  type ProductRecoverySource,
  type ProductSourceRegistrationBindingInput,
  type ProductTargetActions,
  type ProductSourceActivitySnapshot,
  type SpaceLogoAssetExtension,
  type SpaceLogoInput,
} from '@/core/knowledge/product-source-contract';
import {
  parseRelativeLocatorScopeKey,
  relativeLocatorScopeContains,
  type RelativeLocatorScopeKey,
} from '@/core/sources/relative-locator-key';
import {
  compareFolderNames,
  type ExternalNavigationChanges,
  type NavigationBranchConsumer,
  type NavigationBranchKey,
  type NavigationBranch,
  type NavigationChild,
  type SpaceMountedFolderNode,
  type VaultFolderPickerSnapshot,
  type VaultFolderStructureNode,
  type VaultFolderStats,
} from '@/core/sources/vault-folder-snapshot';

export interface SpaceUiSnapshot {
  readonly activity: ProductSourceActivitySnapshot;
  readonly identity: {
    readonly activeSpaceId: ContentSpaceId | null;
    readonly committedSpaceId: ContentSpaceId | null;
    readonly spaces: SpaceUiState['spaces'];
    readonly status: SpaceUiSliceStatus;
    readonly error: unknown;
  };
  readonly count: {
    readonly spaceId: ContentSpaceId | null;
    readonly value: number | null;
    readonly status: SpaceUiSliceStatus;
    readonly error: unknown;
  };
  readonly navigation: {
    readonly mountedFolders: readonly SpaceMountedFolderNode[];
    /** The last accepted mount topology stays valid through individual branch read failures. */
    readonly projectionRevision?: number;
    readonly status: SpaceUiSliceStatus;
    readonly error: unknown;
  };
  readonly sourceHealth: {
    readonly missingSources: readonly ProductRecoverySource[];
    readonly status: SpaceUiSliceStatus;
    readonly error: unknown;
  };
}

type SpaceUiSliceStatus = 'PENDING' | 'CURRENT' | 'ERROR';

interface SpaceUiSourceFact {
  readonly sourceId: SourceId;
  readonly targetKind: 'DIRECTORY' | 'FILE';
  readonly bindingKind: 'VAULT_RELATIVE' | 'EXTERNAL_ABSOLUTE';
  readonly vaultLocator?: string;
}

interface SpaceUiCurrentRouteFact {
  readonly sourceId: SourceId;
  readonly route:
    | {
        readonly kind: 'VAULT_API';
        readonly rootRealPath: string;
        readonly currentVaultLocator: string;
      }
    | { readonly kind: 'EXTERNAL_FS'; readonly rootRealPath: string }
    | { readonly kind: 'UNAVAILABLE'; readonly devicePhysicalRoot?: string };
}

interface SpaceUiProjection {
  readonly projectionRevision: number;
  readonly mounts: readonly {
    readonly spaceId: string;
    readonly sourceId: SourceId;
    readonly relativeScopeKey: string;
  }[];
  readonly scopes: readonly {
    readonly owningSpaceId: string;
    readonly owningMountSourceId: SourceId;
    readonly owningMountRelativeScopeKey: string;
    readonly scopeEffect: 'INCLUDE' | 'EXCLUDE';
    readonly resolvedSourceId: SourceId;
    readonly resolvedRelativeScopeKey: string;
  }[];
}

export interface SpaceUiState {
  readonly spaces: readonly {
    readonly spaceId: ContentSpaceId;
    readonly name: string;
    readonly logoRef?: string;
  }[];
  readonly sources: readonly SpaceUiSourceFact[];
  readonly currentRoutes: readonly SpaceUiCurrentRouteFact[];
  readonly missingSources: readonly ProductRecoverySource[];
  readonly projection: SpaceUiProjection;
}

interface VaultFolderTargetState {
  readonly path: string;
  readonly globallyRegistered: boolean;
  readonly currentSpaceRoot: boolean;
  readonly currentAncestorCoverage: boolean;
}

export interface SpaceUiProductPort extends ProductTargetActions, FileFieldActions {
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
  createSpace(name: string, logoRef?: string): Promise<ContentSpaceId>;
  updateSpaceProfile(spaceId: ContentSpaceId, name: string, logoRef?: string): Promise<void>;
  deleteSpace(spaceId: ContentSpaceId): Promise<void>;
  addSpaceRootMounts(
    spaceId: ContentSpaceId,
    bindings: readonly ProductSourceRegistrationBindingInput[],
  ): Promise<unknown>;
}

export type SpaceUiLogoInput = SpaceLogoInput;

export type SpaceIdentityResult =
  | { readonly kind: 'PUBLISHED'; readonly spaceId: ContentSpaceId | null }
  | { readonly kind: 'ERROR'; readonly cause: unknown }
  | { readonly kind: 'SUPERSEDED' };

type ReportSpaceIdentity = (result: SpaceIdentityResult) => void;

export interface SpaceUiCapability extends ProductTargetActions, FileFieldActions {
  readNavigationChildren(
    key: NavigationBranchKey,
    requested?: boolean,
    consumer?: NavigationBranchConsumer,
  ): Promise<'ERROR' | void>;
  stageNavigationDisclosure(nodeId: string, open: boolean, sidebar: symbol): () => void;
  cancelSourceFolderAssociation(
    sourceId: SourceId,
    relativeScopeKey: string,
    mountRelativeScopeKey: string,
  ): Promise<void>;
  getSnapshot(): SpaceUiSnapshot;
  subscribe(listener: () => void): () => void;
  createSpace(
    name: string,
    logo?: SpaceUiLogoInput,
    reportIdentity?: ReportSpaceIdentity,
  ): Promise<ContentSpaceId>;
  updateSpace(spaceId: ContentSpaceId, name: string, logo?: SpaceUiLogoInput): Promise<void>;
  readSpaceLogo(
    ref: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly mimeType: string } | null>;
  switchSpace(spaceId: ContentSpaceId, reportIdentity?: ReportSpaceIdentity): Promise<void>;
  deleteSpace(spaceId: ContentSpaceId, reportIdentity?: ReportSpaceIdentity): Promise<void>;
  readFolderPicker(parentPath?: string): Promise<VaultFolderPickerSnapshot>;
  subscribeFolderPicker(listener: () => void): () => void;
  readFolderPickerStats(parentPath: string): Promise<VaultFolderStats>;
  selectAllFolderPickerPaths(): Promise<readonly string[]>;
  addRootMounts(paths: readonly string[]): Promise<void>;
  addLocalFolder(): Promise<void>;
}

export interface SpaceUiRuntime {
  captureSourceActivityPublisher(): (activity: ProductSourceActivitySnapshot) => void;
  readonly capability: SpaceUiCapability;
  notifyProductCommit(affectedSpaceIds?: readonly ContentSpaceId[]): void;
  notifySourceCommit(): void;
  notifyContentCommit(): void;
  notifyExternalTreeChange(sourceId: SourceId, changes: ExternalNavigationChanges): void;
  cutGeneration(): Promise<void>;
  dispose(): Promise<void>;
}

function joinVaultPath(root: string, relative: string): string {
  if (!root) return relative;
  if (!relative) return root;
  return `${root}/${relative}`;
}

function scopeFromNodeId(nodeId: string, prefix: string) {
  if (!nodeId.startsWith(prefix)) return;
  try {
    return parseRelativeLocatorScopeKey(nodeId.slice(prefix.length));
  } catch {
    // Saved disclosure keys can outlive the tree that produced them.
    return undefined;
  }
}

function navigationMounts(activeSpaceId: ContentSpaceId | null, state: SpaceUiState) {
  const directorySources = new Set(
    state.sources
      .filter((source) => source.targetKind === 'DIRECTORY')
      .map((source) => source.sourceId),
  );
  const mounts = state.projection.mounts
    .filter((mount) => mount.spaceId === activeSpaceId && directorySources.has(mount.sourceId))
    .map((mount) => ({
      ...mount,
      relativeScopeKey: parseRelativeLocatorScopeKey(mount.relativeScopeKey),
    }));
  return mounts.map((mount) => {
    const hiddenRoots = [
      ...mounts
        .filter(
          (other) =>
            other.sourceId === mount.sourceId &&
            other.relativeScopeKey !== mount.relativeScopeKey &&
            relativeLocatorScopeContains(mount.relativeScopeKey, other.relativeScopeKey),
        )
        .map((other) => other.relativeScopeKey),
      ...state.projection.scopes
        .filter((scope) => {
          if (scope.owningSpaceId !== activeSpaceId || scope.resolvedSourceId !== mount.sourceId)
            return false;
          const belongs =
            scope.owningMountSourceId === mount.sourceId &&
            scope.owningMountRelativeScopeKey === mount.relativeScopeKey;
          if (belongs) return scope.scopeEffect === 'EXCLUDE';
          const resolved = parseRelativeLocatorScopeKey(scope.resolvedRelativeScopeKey);
          return (
            scope.scopeEffect === 'INCLUDE' &&
            resolved !== mount.relativeScopeKey &&
            relativeLocatorScopeContains(mount.relativeScopeKey, resolved)
          );
        })
        .map((scope) => parseRelativeLocatorScopeKey(scope.resolvedRelativeScopeKey)),
    ];
    return {
      ...mount,
      nodePrefix: `${mount.spaceId}:${mount.sourceId}:${mount.relativeScopeKey}:`,
      contains: (scope: RelativeLocatorScopeKey) =>
        scope === mount.relativeScopeKey ||
        (relativeLocatorScopeContains(mount.relativeScopeKey, scope) &&
          !hiddenRoots.some((root) => relativeLocatorScopeContains(root, scope))),
    };
  });
}

function projectMountedFolders(
  activeSpaceId: ContentSpaceId | null,
  state: SpaceUiState,
  branches: ReadonlyMap<string, NavigationBranch>,
  currentBranches: ReadonlySet<string>,
  mounts = navigationMounts(activeSpaceId, state),
): readonly SpaceMountedFolderNode[] {
  const routes = new Map(state.currentRoutes.map((fact) => [fact.sourceId, fact.route] as const));
  return mounts
    .map((mount) => {
      const route = routes.get(mount.sourceId);
      const project = (
        relativeScopeKey: string,
        name: string,
        hasChildren?: boolean,
      ): SpaceMountedFolderNode => {
        const branch = branches.get(JSON.stringify([mount.sourceId, relativeScopeKey]));
        const current =
          currentBranches.has(JSON.stringify([mount.sourceId, relativeScopeKey])) &&
          branch?.acceptedRevision === state.projection.projectionRevision &&
          route?.kind !== 'UNAVAILABLE';
        return {
          id: mount.nodePrefix + relativeScopeKey,
          sourceId: mount.sourceId,
          relativeScopeKey,
          mountRelativeScopeKey: mount.relativeScopeKey,
          name,
          childrenLoaded:
            route?.kind === 'UNAVAILABLE' || branch !== undefined || hasChildren === false,
          availability:
            route?.kind === 'UNAVAILABLE'
              ? 'UNAVAILABLE'
              : current
                ? 'CURRENT'
                : branch
                  ? 'LKG'
                  : 'UNAVAILABLE',
          children:
            route?.kind === 'UNAVAILABLE'
              ? []
              : (branch?.children
                  .filter((child) =>
                    mount.contains(parseRelativeLocatorScopeKey(child.relativeScopeKey)),
                  )
                  .toSorted(compareFolderNames)
                  .map((child) => project(child.relativeScopeKey, child.name, child.hasChildren)) ??
                []),
        };
      };
      const name =
        mount.relativeScopeKey.split('/').at(-1) ||
        (route?.kind === 'VAULT_API'
          ? route.currentVaultLocator.split('/').at(-1) ||
            physicalRootDisplayName(route.rootRealPath)
          : route?.kind === 'EXTERNAL_FS'
            ? physicalRootDisplayName(route.rootRealPath)
            : undefined) ||
        state.missingSources.find((source) => source.sourceId === mount.sourceId)?.name ||
        mount.sourceId;
      return project(mount.relativeScopeKey, name);
    })
    .toSorted(compareFolderNames);
}

function classifyPickerPath(
  state: SpaceUiState,
  activeSpaceId: ContentSpaceId | null,
  path: string,
): VaultFolderTargetState {
  const scope = parseRelativeLocatorScopeKey(path);
  const routes = new Map(state.currentRoutes.map((row) => [row.sourceId, row.route] as const));
  const mountPaths = state.projection.mounts
    .filter((mount) => mount.spaceId === activeSpaceId)
    .flatMap((mount) => {
      const route = routes.get(mount.sourceId);
      return route?.kind === 'VAULT_API'
        ? [
            parseRelativeLocatorScopeKey(
              joinVaultPath(route.currentVaultLocator, mount.relativeScopeKey),
            ),
          ]
        : [];
    });
  const currentSpaceRoot = mountPaths.includes(scope);
  return {
    path,
    currentSpaceRoot,
    currentAncestorCoverage:
      !currentSpaceRoot && mountPaths.some((root) => relativeLocatorScopeContains(root, scope)),
    globallyRegistered: state.sources.some((source) => {
      const route = routes.get(source.sourceId);
      return (
        source.targetKind === 'DIRECTORY' &&
        route?.kind === 'VAULT_API' &&
        relativeLocatorScopeContains(parseRelativeLocatorScopeKey(route.currentVaultLocator), scope)
      );
    }),
  };
}

function nextActiveSpace(
  spaces: SpaceUiState['spaces'],
  requested: ContentSpaceId | null,
): ContentSpaceId | null {
  if (requested && spaces.some((space) => space.spaceId === requested)) return requested;
  return spaces[0]?.spaceId ?? null;
}

export function createSpaceUiRuntime(options: {
  readonly preferences: PreferenceRepository;
  readonly product: () => Promise<SpaceUiProductPort>;
  readonly readCommittedIdentity: () => Promise<SpaceUiState['spaces']>;
  readonly readCommittedState: () => Promise<SpaceUiState>;
  readonly queryKnowledge: (request: KnowledgeQuery) => Promise<KnowledgeQueryResult>;
  readonly publishLogoAsset: (
    bytes: Uint8Array,
    extension: SpaceLogoAssetExtension,
  ) => Promise<{ readonly ref: string }>;
  readonly readLogoAsset: (ref: string) => Promise<Uint8Array>;
  readonly readPickerChildren: (parentPath: string) => Promise<readonly VaultFolderStructureNode[]>;
  readonly readPickerStats: (parentPath: string) => Promise<VaultFolderStats>;
  readonly subscribePhysicalTree: (listener: () => void) => () => void;
  readonly pickLocalDirectory: (signal: AbortSignal) => Promise<string | null>;
  readonly readChildren: (
    route: SpaceUiCurrentRouteFact['route'],
    parentRelativeScopeKey: string,
  ) => Promise<readonly NavigationChild[]>;
  readonly readNavigationLkg: (key: NavigationBranchKey) => Promise<NavigationBranch | null>;
  readonly writeNavigationLkg: (branch: NavigationBranch) => Promise<boolean>;
}): SpaceUiRuntime {
  const queryClient = getQueryClient();
  let disposed = false;
  let disposal: Promise<void> | null = null;
  const acceptedWork = new Set<Promise<unknown>>();
  const trackWork = <T>(work: Promise<T>): Promise<T> => {
    acceptedWork.add(work);
    const settled = () => acceptedWork.delete(work);
    void work.then(settled, settled);
    return work;
  };
  // Admission belongs to the returned capability; accepted command continuations retain
  // their original Product/Preference work until settlement, without another queue.
  const accept =
    <Args extends unknown[], T>(operation: (...args: Args) => Promise<T>) =>
    (...args: Args): Promise<T> => {
      if (disposed) return Promise.reject(new Error('SPACE_UI_RUNTIME_DISPOSED'));
      try {
        return trackWork(operation(...args));
      } catch (cause) {
        return Promise.reject(cause);
      }
    };
  const folderPickerSubscriptions = new Set<() => void>();
  let epoch = 0;
  let intent = 0;
  let pendingSwitchIntent: number | null = null;
  let localFolderSelection: AbortController | undefined;
  let readGeneration = 0;
  let primeGeneration = 0;
  let identityRefresh: Promise<SpaceIdentityResult> | undefined;
  let identityNeedsRefresh = false;
  let navigationNeedsRefresh = false;
  let committedSpaceId: ContentSpaceId | null = null;
  let state: SpaceUiState | null = null;
  const branches = new Map<string, NavigationBranch>();
  const branchGenerationByKey = new Map<string, number>();
  const branchCurrent = new Set<string>();
  const missingBranches = new Set<string>();
  const requestedBranches = new Map<string, Map<symbol | undefined, string | undefined>>();
  const branchReads = new Map<
    string,
    {
      readonly epoch: number;
      readonly intent: number;
      readonly revision: number;
      readonly route: string | undefined;
      readonly generation: number;
      preparation: (() => boolean) | undefined;
      publishResult: boolean;
      work: Promise<'ERROR' | void>;
    }
  >();
  const pendingDisclosure = new Map<string, { readonly open: boolean }>();
  let navigationRefresh:
    | {
        readonly epoch: number;
        readonly intent: number;
        readonly disclosure: Map<string, { readonly open: boolean }>;
        readonly work: Promise<void>;
      }
    | undefined;
  const emptySnapshot: SpaceUiSnapshot = {
    activity: { activeSourceIds: [], queuedSourceIds: [], lastTerminal: null },
    identity: {
      activeSpaceId: null,
      committedSpaceId: null,
      spaces: [],
      status: 'PENDING',
      error: null,
    },
    count: { spaceId: null, value: null, status: 'PENDING', error: null },
    navigation: { mountedFolders: [], status: 'PENDING', error: null },
    sourceHealth: { missingSources: [], status: 'PENDING', error: null },
  };
  let snapshot = emptySnapshot;
  const listeners = new Set<() => void>();
  let countObserver: QueryObserver<number> | null = null;
  let unsubscribeCount: (() => void) | null = null;
  const publish = (next: SpaceUiSnapshot) => {
    if (disposed) return;
    // Native structural sharing keeps unchanged directory branches stable across enrichment.
    next = {
      ...next,
      navigation: {
        ...next.navigation,
        mountedFolders: replaceEqualDeep(
          snapshot.navigation.mountedFolders,
          next.navigation.mountedFolders,
        ),
      },
      sourceHealth: {
        ...next.sourceHealth,
        missingSources: replaceEqualDeep(
          snapshot.sourceHealth.missingSources,
          next.sourceHealth.missingSources,
        ),
      },
    };
    snapshot = next;
    for (const listener of listeners) listener();
  };
  const admitted = (capturedEpoch: number, capturedIntent: number) =>
    !disposed && epoch === capturedEpoch && intent === capturedIntent;
  const currentNavigationRefresh = () =>
    navigationRefresh && admitted(navigationRefresh.epoch, navigationRefresh.intent)
      ? navigationRefresh
      : undefined;
  const detachCount = () => {
    unsubscribeCount?.();
    unsubscribeCount = null;
    countObserver?.destroy();
    countObserver = null;
  };

  const readCount = accept(
    async (spaceId: ContentSpaceId, capturedEpoch: number): Promise<number> => {
      const result = await options.queryKnowledge({
        scope: { kind: 'SPACE', spaceId },
        filters: [{ kind: 'AVAILABILITY', availability: 'PRESENT' }],
        sort: [
          {
            field: { kind: 'ASSET_KIND', valueKind: 'TEXT' },
            direction: 'ASC',
          },
        ],
        aggregate: { kind: 'COUNT' },
        includeEmptyBuckets: false,
        limit: 1,
      });
      const value = result.kind === 'AGGREGATE' ? result.rows[0]?.value : undefined;
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new Error('SPACE_UI_ACTIVE_ITEM_COUNT_INVALID');
      }
      if (disposed || epoch !== capturedEpoch) throw new Error('SPACE_UI_COUNT_GENERATION_STALE');
      return value;
    },
  );
  const observeCount = (spaceId: ContentSpaceId | null) => {
    detachCount();
    if (snapshot.count.spaceId && snapshot.count.spaceId !== spaceId) {
      const previous = queryClient.getQueryCache().find({
        queryKey: ['space-item-count', snapshot.count.spaceId],
      });
      if (previous?.getObserversCount() === 0) queryClient.getQueryCache().remove(previous);
    }
    const capturedEpoch = epoch;
    const capturedIntent = intent;
    const cached = spaceId
      ? queryClient.getQueryData<number>(['space-item-count', spaceId])
      : undefined;
    publish({
      ...snapshot,
      count: { spaceId, value: cached ?? null, status: 'PENDING', error: null },
    });
    if (!spaceId || listeners.size === 0) return;
    const observer = new QueryObserver<number>(queryClient, {
      queryKey: ['space-item-count', spaceId],
      queryFn: () => readCount(spaceId, capturedEpoch),
      staleTime: Infinity,
    });
    countObserver = observer;
    const apply = () => {
      if (!admitted(capturedEpoch, capturedIntent) || snapshot.identity.activeSpaceId !== spaceId)
        return;
      const result = observer.getCurrentResult();
      publish({
        ...snapshot,
        count: {
          spaceId,
          value: result.data ?? snapshot.count.value,
          status: result.isError
            ? 'ERROR'
            : result.isFetching || result.data === undefined
              ? 'PENDING'
              : 'CURRENT',
          error: result.error,
        },
      });
    };
    unsubscribeCount = observer.subscribe(apply);
    apply();
  };
  const releaseBranchConsumer = (
    branchKey: string,
    sidebar: symbol | undefined,
    nodeId: string | undefined,
  ) => {
    const consumers = requestedBranches.get(branchKey);
    if (!consumers?.has(sidebar) || consumers.get(sidebar) !== nodeId) return;
    consumers.delete(sidebar);
    if (consumers.size) return;
    requestedBranches.delete(branchKey);
    if (!branchReads.get(branchKey)?.preparation?.())
      branchGenerationByKey.set(branchKey, (branchGenerationByKey.get(branchKey) ?? 0) + 1);
  };
  const releaseDepartedNavigationBranches = (current: SpaceUiState | null) => {
    // Source-neutral branches can be shared by mounts in both Spaces.
    const mounts = current ? navigationMounts(snapshot.identity.activeSpaceId, current) : [];
    for (const cache of [
      branches,
      branchCurrent,
      missingBranches,
      branchGenerationByKey,
      requestedBranches,
    ]) {
      for (const key of cache.keys()) {
        const [sourceId, rawScope] = JSON.parse(key) as [SourceId, string];
        const scope = parseRelativeLocatorScopeKey(rawScope);
        if (
          !mounts.some(
            (mount) =>
              mount.sourceId === sourceId &&
              (cache === missingBranches
                ? mount.relativeScopeKey === scope
                : mount.contains(scope)),
          )
        )
          cache.delete(key);
      }
    }
    for (const [branchKey, consumers] of requestedBranches) {
      const [sourceId, rawScope] = JSON.parse(branchKey) as [SourceId, string];
      const scope = parseRelativeLocatorScopeKey(rawScope);
      for (const [sidebar, nodeId] of consumers) {
        if (
          nodeId &&
          !mounts.some(
            (mount) =>
              mount.sourceId === sourceId &&
              mount.contains(scope) &&
              nodeId === `source:${mount.nodePrefix}${scope}`,
          )
        )
          releaseBranchConsumer(branchKey, sidebar, nodeId);
      }
    }
  };
  const refreshNavigation = (reuseCommittedState = false) => {
    if (disposed) return Promise.resolve();
    const committedState = reuseCommittedState && !navigationNeedsRefresh ? state : null;
    if (!committedState) navigationNeedsRefresh = true;
    const capturedEpoch = epoch;
    const capturedIntent = intent;
    const capturedRead = ++readGeneration;
    // Keep changes for this read even if their writes settle over an older snapshot.
    const disclosure = new Map(pendingDisclosure);
    const currentRefresh = () =>
      admitted(capturedEpoch, capturedIntent) && capturedRead === readGeneration;

    const work = trackWork(
      Promise.resolve().then(async () => {
        try {
          const next = committedState ?? (await options.readCommittedState());
          if (!currentRefresh()) return;
          state = next;
          navigationNeedsRefresh = false;
          if (!committedState) {
            // During an optimistic switch, keep branches that may be needed for rollback.
            if (pendingSwitchIntent === null) releaseDepartedNavigationBranches(next);
            branchCurrent.clear();
          }
          const preferences = await options.preferences.load();
          if (!currentRefresh()) return;
          const opened = preferences.sidebarTree.openNodeState;
          const openNodeIds = new Set([...Object.keys(opened), ...disclosure.keys()]);
          for (const consumers of requestedBranches.values())
            for (const nodeId of consumers.values()) if (nodeId) openNodeIds.add(nodeId);
          const isOpen = (id: string) => disclosure.get(id)?.open ?? opened[id] === true;
          const lkgByBranch = new Map<
            string,
            { branch: NavigationBranch | null; generation: number | undefined }
          >();
          const preparedBranches = new Set<string>();
          const mounts = navigationMounts(snapshot.identity.activeSpaceId, next);
          for (const mount of mounts) {
            const prefix = `source:${mount.nodePrefix}`;
            const scopes = new Set([mount.relativeScopeKey]);
            const reachable = (scope: string) => {
              for (;;) {
                if (!isOpen(prefix + scope)) return false;
                if (scope === mount.relativeScopeKey) return true;
                scope = scope.slice(0, Math.max(0, scope.lastIndexOf('/')));
              }
            };
            const wanted = (scope: RelativeLocatorScopeKey) => {
              if (!mount.contains(scope)) return false;
              const consumers = requestedBranches.get(JSON.stringify([mount.sourceId, scope]));
              // A live request from a different sidebar must survive a saved collapse.
              if (consumers) {
                for (const nodeId of consumers.values()) {
                  if (nodeId === prefix + scope) return true;
                }
              }
              return reachable(scope);
            };
            for (const id of openNodeIds) {
              const scope = scopeFromNodeId(id, prefix);
              if (scope !== undefined && scope !== mount.relativeScopeKey && wanted(scope))
                scopes.add(scope);
            }
            for (const parentRelativeScopeKey of scopes) {
              const prepare = () => currentRefresh() && wanted(parentRelativeScopeKey);
              if (parentRelativeScopeKey !== mount.relativeScopeKey && !prepare()) continue;
              const key = { sourceId: mount.sourceId, parentRelativeScopeKey };
              const branchKey = JSON.stringify([key.sourceId, key.parentRelativeScopeKey]);
              if (branchCurrent.has(branchKey) || missingBranches.has(branchKey)) continue;
              let lookup = lkgByBranch.get(branchKey);
              if (!lookup) {
                const generation = branchGenerationByKey.get(branchKey);
                const branch = await options.readNavigationLkg(key);
                if (!currentRefresh()) return;
                lookup = { branch, generation };
                lkgByBranch.set(branchKey, lookup);
              }
              if (missingBranches.has(branchKey)) continue;
              if (
                lookup.branch &&
                (parentRelativeScopeKey === mount.relativeScopeKey || prepare()) &&
                branchGenerationByKey.get(branchKey) === lookup.generation &&
                !branchCurrent.has(branchKey)
              )
                branches.set(branchKey, lookup.branch);
              if (!lookup.branch && prepare() && !preparedBranches.has(branchKey)) {
                preparedBranches.add(branchKey);
                await readNavigationBranch(key, prepare);
                if (!currentRefresh()) return;
              }
            }
          }
          if (currentRefresh())
            publish({
              ...snapshot,
              navigation: {
                ...snapshot.navigation,
                projectionRevision: next.projection.projectionRevision,
                status: 'CURRENT',
                error: null,
                mountedFolders: projectMountedFolders(
                  snapshot.identity.activeSpaceId,
                  next,
                  branches,
                  branchCurrent,
                  mounts,
                ),
              },
              sourceHealth: { missingSources: next.missingSources, status: 'CURRENT', error: null },
            });
          if (currentRefresh())
            for (const branchKey of requestedBranches.keys()) {
              if (
                preparedBranches.has(branchKey) ||
                branchCurrent.has(branchKey) ||
                missingBranches.has(branchKey)
              )
                continue;
              const [sourceId, parentRelativeScopeKey] = JSON.parse(branchKey) as [
                SourceId,
                string,
              ];
              void trackWork(readNavigationBranch({ sourceId, parentRelativeScopeKey })).catch(
                (cause) => runtimeDiagnostics.error('IKU_SOURCE_NAVIGATION_READ_FAILED', cause),
              );
            }
        } catch (error) {
          if (!currentRefresh()) return;
          publish({
            ...snapshot,
            navigation: {
              mountedFolders: snapshot.navigation.mountedFolders,
              status: 'ERROR',
              error,
            },
            sourceHealth: committedState
              ? snapshot.sourceHealth
              : { ...snapshot.sourceHealth, status: 'ERROR', error },
          });
        } finally {
          if (navigationRefresh?.disclosure === disclosure) navigationRefresh = undefined;
        }
      }),
    );
    navigationRefresh = { epoch: capturedEpoch, intent: capturedIntent, disclosure, work };
    return work;
  };
  const supersededIdentity: SpaceIdentityResult = { kind: 'SUPERSEDED' };
  const prime = (): Promise<SpaceIdentityResult> => {
    // A real identity refresh may be interrupted by a newer selection or its preference write.
    if (disposed) return Promise.resolve(supersededIdentity);
    identityNeedsRefresh = true;
    if (pendingSwitchIntent !== null) return Promise.resolve(supersededIdentity);
    const capturedEpoch = epoch;
    const capturedIntent = intent;
    const capturedPrime = ++primeGeneration;
    const work = trackWork(
      (async (): Promise<SpaceIdentityResult> => {
        try {
          const [spaces, preferences] = await Promise.all([
            trackWork(options.readCommittedIdentity()),
            trackWork(options.preferences.load()),
          ]);
          if (!admitted(capturedEpoch, capturedIntent)) return supersededIdentity;
          if (capturedPrime !== primeGeneration) return identityRefresh ?? supersededIdentity;
          identityNeedsRefresh = false;
          const nextSpaceId = nextActiveSpace(spaces, preferences.activeContentSpaceId);
          const switchedSpace = snapshot.identity.activeSpaceId !== nextSpaceId;
          committedSpaceId = nextSpaceId;
          publish({
            ...snapshot,
            identity: {
              activeSpaceId: committedSpaceId,
              committedSpaceId,
              spaces,
              status: 'CURRENT',
              error: null,
            },
            navigation: switchedSpace
              ? {
                  mountedFolders: state
                    ? projectMountedFolders(nextSpaceId, state, branches, branchCurrent)
                    : [],
                  status: 'PENDING',
                  error: null,
                }
              : snapshot.navigation,
          });
          observeCount(committedSpaceId);
          void refreshNavigation();
          return { kind: 'PUBLISHED', spaceId: nextSpaceId };
        } catch (error) {
          if (!admitted(capturedEpoch, capturedIntent)) return supersededIdentity;
          if (capturedPrime !== primeGeneration) return identityRefresh ?? supersededIdentity;
          publish({ ...snapshot, identity: { ...snapshot.identity, status: 'ERROR', error } });
          return { kind: 'ERROR', cause: error };
        }
      })(),
    );
    identityRefresh = work;
    return work;
  };
  const invalidateSnapshot = () => {
    if (!disposed && listeners.size > 0) return prime();
  };
  const settleIdentity = async (reportIdentity?: ReportSpaceIdentity) => {
    const capturedEpoch = epoch;
    const capturedIntent = intent;
    const refreshed = invalidateSnapshot();
    if (refreshed) {
      const result = await refreshed;
      reportIdentity?.(admitted(capturedEpoch, capturedIntent) ? result : supersededIdentity);
    } else reportIdentity?.(supersededIdentity);
  };
  const refreshAfterSwitch = () => {
    releaseDepartedNavigationBranches(state);
    if (listeners.size === 0) return;
    if (identityNeedsRefresh) void prime();
    else void refreshNavigation(true);
  };
  const resolveState = async () => ({
    product: await options.product(),
    state: await options.readCommittedState(),
    activeSpaceId: snapshot.identity.status === 'CURRENT' ? snapshot.identity.activeSpaceId : null,
  });
  const mountRoots = accept(
    async (
      bindings: readonly ProductSourceRegistrationBindingInput[],
      getTarget: () => ContentSpaceId | null,
    ) => {
      const product = await options.product();
      const target = getTarget();
      if (target === null) return;
      await product.addSpaceRootMounts(target, bindings);
      if (!disposed) invalidateSnapshot();
    },
  );
  const unsubscribePhysical = options.subscribePhysicalTree(() => {
    if (!disposed && listeners.size > 0) void refreshNavigation();
  });
  const isCurrentNavigationMount = (sourceId: SourceId, scope: RelativeLocatorScopeKey) =>
    state !== null &&
    navigationMounts(snapshot.identity.activeSpaceId, state).some(
      (mount) => mount.sourceId === sourceId && mount.relativeScopeKey === scope,
    );

  const readNavigationBranch = (
    key: NavigationBranchKey,
    preparation?: () => boolean,
    publishResult = preparation === undefined,
  ): Promise<'ERROR' | void> => {
    if (!state || snapshot.identity.status !== 'CURRENT') return Promise.resolve();
    const capturedEpoch = epoch;
    const capturedIntent = intent;
    const capturedRevision = state.projection.projectionRevision;
    const branchKey = JSON.stringify([key.sourceId, key.parentRelativeScopeKey]);
    if (
      branchCurrent.has(branchKey) &&
      branches.get(branchKey)?.acceptedRevision === capturedRevision
    )
      return Promise.resolve();
    const route = state.currentRoutes.find((row) => row.sourceId === key.sourceId)?.route;
    const routeIdentity = JSON.stringify(route);
    const running = branchReads.get(branchKey);
    if (
      running &&
      running.epoch === capturedEpoch &&
      running.intent === capturedIntent &&
      running.revision === capturedRevision &&
      running.route === routeIdentity &&
      running.generation === branchGenerationByKey.get(branchKey)
    ) {
      if (preparation) running.preparation = preparation;
      if (publishResult) running.publishResult = true;
      return running.work;
    }
    const generation = (branchGenerationByKey.get(branchKey) ?? 0) + 1;
    branchGenerationByKey.set(branchKey, generation);
    const stillRequested = () =>
      admitted(capturedEpoch, capturedIntent) &&
      branchReads.get(branchKey) === read &&
      (requestedBranches.has(branchKey) || read.preparation?.() === true) &&
      branchGenerationByKey.get(branchKey) === generation &&
      state?.projection.projectionRevision === capturedRevision;
    const publishBranch = (status?: 'CURRENT' | 'ERROR', error?: unknown) => {
      if (
        !state ||
        !read.publishResult ||
        (!requestedBranches.has(branchKey) && read.preparation?.() !== true) ||
        currentNavigationRefresh()
      )
        return;
      publish({
        ...snapshot,
        navigation: {
          ...snapshot.navigation,
          mountedFolders: projectMountedFolders(
            snapshot.identity.activeSpaceId,
            state,
            branches,
            branchCurrent,
          ),
          ...(status !== undefined &&
          snapshot.navigation.status !== 'PENDING' &&
          snapshot.navigation.projectionRevision !== undefined
            ? { status, error }
            : {}),
        },
      });
    };

    const work = Promise.resolve()
      .then(async (): Promise<'ERROR' | void> => {
        let readingDirectory = false;
        try {
          if (!stillRequested()) return;
          if (!route) throw new Error('SOURCE_NAVIGATION_UNAVAILABLE');
          readingDirectory = true;
          const children = await options.readChildren(route, key.parentRelativeScopeKey);
          readingDirectory = false;
          if (!stillRequested()) return;
          // Reuse the committed model; the LKG Writer below admits the database revision atomically.
          const current = state;
          if (
            !current ||
            !stillRequested() ||
            current.projection.projectionRevision !== capturedRevision ||
            JSON.stringify(
              current.currentRoutes.find((row) => row.sourceId === key.sourceId)?.route,
            ) !== JSON.stringify(route)
          )
            return;
          const branch = { ...key, acceptedRevision: capturedRevision, children };
          if (!(await options.writeNavigationLkg(branch)) || !stillRequested()) return;
          missingBranches.delete(branchKey);
          branches.set(branchKey, branch);
          branchCurrent.add(branchKey);
          publishBranch('CURRENT', null);
        } catch (error) {
          if (!stillRequested()) return;
          branchCurrent.delete(branchKey);
          const code = (error as { code?: string } | null | undefined)?.code;
          const absent =
            readingDirectory &&
            (code === 'ENOENT' ||
              code === 'ENOTDIR' ||
              (error instanceof Error && error.message === 'SOURCE_NAVIGATION_NOT_DIRECTORY'));
          if (absent) {
            if (
              route?.kind === 'EXTERNAL_FS' &&
              isCurrentNavigationMount(
                key.sourceId,
                parseRelativeLocatorScopeKey(key.parentRelativeScopeKey),
              )
            )
              missingBranches.add(branchKey);
            branches.delete(branchKey);
          }
          if (absent || missingBranches.has(branchKey)) {
            publishBranch();
            return 'ERROR';
          }
          const cached = await options.readNavigationLkg(key);
          if (!stillRequested()) return;
          if (cached) branches.set(branchKey, cached);
          publishBranch('ERROR', error);
          return 'ERROR';
        }
      })
      .finally(() => {
        if (branchReads.get(branchKey) === read) branchReads.delete(branchKey);
      });
    const read = {
      epoch: capturedEpoch,
      intent: capturedIntent,
      revision: capturedRevision,
      route: routeIdentity,
      generation,
      preparation,
      publishResult,
      work,
    };
    branchReads.set(branchKey, read);
    return work;
  };
  const refreshExternalBranches = (sourceId: SourceId, changes: ExternalNavigationChanges) => {
    if (disposed || listeners.size === 0 || !state || snapshot.identity.status !== 'CURRENT')
      return;
    const route = state.currentRoutes.find((entry) => entry.sourceId === sourceId)?.route;
    if (route?.kind !== 'EXTERNAL_FS') return;
    const loaded = [...branches].filter(([, branch]) => branch.sourceId === sourceId);
    const mounts = navigationMounts(snapshot.identity.activeSpaceId, state).filter(
      (mount) => mount.sourceId === sourceId,
    );
    const mountedScopes = new Set(mounts.map((mount) => mount.relativeScopeKey));
    const affected = new Map<string, NavigationBranchKey>();
    if (changes === null) {
      for (const [key, branch] of loaded) affected.set(key, branch);
      for (const mount of mounts) {
        const key = JSON.stringify([sourceId, mount.relativeScopeKey]);
        if (missingBranches.has(key))
          affected.set(key, { sourceId, parentRelativeScopeKey: mount.relativeScopeKey });
      }
    } else {
      for (const change of changes) {
        const path = parseRelativeLocatorScopeKey(change.relativeScopeKey);
        const parent = path.slice(0, Math.max(0, path.lastIndexOf('/')));
        const parentKey = JSON.stringify([sourceId, parent]);
        const branch = branches.get(parentKey);
        if (
          branch &&
          (change.directory || branch.children.some((child) => child.relativeScopeKey === path))
        )
          affected.set(parentKey, branch);
        for (const mount of mounts) {
          if (!relativeLocatorScopeContains(path, mount.relativeScopeKey)) continue;
          const key = JSON.stringify([sourceId, mount.relativeScopeKey]);
          affected.set(key, { sourceId, parentRelativeScopeKey: mount.relativeScopeKey });
        }
        if (!change.directory) {
          for (const [key, descendant] of loaded) {
            const scope = parseRelativeLocatorScopeKey(descendant.parentRelativeScopeKey);
            if (mountedScopes.has(scope) || !relativeLocatorScopeContains(path, scope)) continue;
            branchReads.delete(key);
            branchCurrent.delete(key);
            branches.delete(key);
            affected.delete(key);
          }
        }
      }
    }
    for (const [key, branch] of affected) {
      const scope = parseRelativeLocatorScopeKey(branch.parentRelativeScopeKey);
      const stillPresent = mountedScopes.has(scope)
        ? () => isCurrentNavigationMount(sourceId, scope)
        : () => branches.has(key);
      if (!stillPresent()) continue;
      branchCurrent.delete(key);
      branchReads.delete(key);
      void trackWork(readNavigationBranch(branch, stillPresent, true));
    }
  };
  const readNavigationChildren = accept(
    async (key: NavigationBranchKey, requested = true, consumer?: NavigationBranchConsumer) => {
      const branchKey = JSON.stringify([key.sourceId, key.parentRelativeScopeKey]);
      if (!requested) {
        releaseBranchConsumer(branchKey, consumer?.sidebar, consumer?.nodeId);
        return;
      }
      if (!state || snapshot.identity.status !== 'CURRENT') return;
      const scope = parseRelativeLocatorScopeKey(key.parentRelativeScopeKey);
      if (
        !navigationMounts(snapshot.identity.activeSpaceId, state).some(
          (mount) =>
            mount.sourceId === key.sourceId &&
            mount.contains(scope) &&
            (!consumer || consumer.nodeId === `source:${mount.nodePrefix}${scope}`),
        )
      )
        return;
      let consumers = requestedBranches.get(branchKey);
      if (!consumers) requestedBranches.set(branchKey, (consumers = new Map()));
      consumers.set(consumer?.sidebar, consumer?.nodeId);
      const capturedEpoch = epoch;
      const capturedIntent = intent;
      const capturedRevision = state.projection.projectionRevision;
      const result = await readNavigationBranch(key);
      // The tree's open action waits for the children to reach the committed snapshot.
      const activeConsumers = requestedBranches.get(branchKey);
      if (
        admitted(capturedEpoch, capturedIntent) &&
        activeConsumers?.has(consumer?.sidebar) &&
        activeConsumers.get(consumer?.sidebar) === consumer?.nodeId
      ) {
        await currentNavigationRefresh()?.work;
        if (
          result === 'ERROR' &&
          admitted(capturedEpoch, capturedIntent) &&
          state?.projection.projectionRevision === capturedRevision &&
          !branchCurrent.has(branchKey) &&
          requestedBranches.get(branchKey)?.has(consumer?.sidebar) &&
          requestedBranches.get(branchKey)?.get(consumer?.sidebar) === consumer?.nodeId
        )
          return result;
      }
    },
  );
  const capability: SpaceUiCapability = {
    readNavigationChildren,
    stageNavigationDisclosure(nodeId, open, sidebar) {
      if (disposed || !nodeId.startsWith('source:')) return () => undefined;
      const change = { open };
      pendingDisclosure.set(nodeId, change);
      currentNavigationRefresh()?.disclosure.set(nodeId, change);
      if (!open) {
        for (const [branchKey, consumers] of requestedBranches) {
          const requestedId = consumers.get(sidebar);
          if (!requestedId) continue;
          const [, scope] = JSON.parse(branchKey) as [SourceId, string];
          const prefix = requestedId.slice(0, requestedId.length - scope.length);
          const ancestor = scopeFromNodeId(nodeId, prefix);
          if (
            ancestor !== undefined &&
            relativeLocatorScopeContains(ancestor, parseRelativeLocatorScopeKey(scope))
          )
            releaseBranchConsumer(branchKey, sidebar, requestedId);
        }
      }
      return () => {
        if (pendingDisclosure.get(nodeId) === change) pendingDisclosure.delete(nodeId);
      };
    },
    async cancelSourceFolderAssociation(sourceId, relativeScopeKey, mountRelativeScopeKey) {
      const { product, activeSpaceId } = await resolveState();
      if (!activeSpaceId) throw new Error('CONTENT_SPACE_REQUIRED');
      if (relativeScopeKey === mountRelativeScopeKey)
        await product.removeSpaceRootMount(activeSpaceId, sourceId, relativeScopeKey);
      else
        await product.addSpaceMountExclusion(
          activeSpaceId,
          sourceId,
          mountRelativeScopeKey,
          relativeScopeKey,
        );
      invalidateSnapshot();
    },
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (disposed) throw new Error('SPACE_UI_RUNTIME_DISPOSED');
      listeners.add(listener);
      if (listeners.size === 1) void prime();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) detachCount();
      };
    },
    async createSpace(name, logo, reportIdentity) {
      const product = await options.product();
      const logoRef = logo
        ? logo.kind === 'tabler-icon'
          ? createSpaceTablerIconRef(logo.iconId)
          : logo.kind === 'mascot'
            ? createSpaceMascotRef(logo.shape)
            : (await options.publishLogoAsset(logo.bytes, logo.extension)).ref
        : undefined;
      const spaceId = await product.createSpace(name, logoRef);
      const spaces = await options.readCommittedIdentity();
      if (!spaces.some((space) => space.spaceId === spaceId)) {
        throw new Error('CONTENT_SPACE_PROJECTION_NOT_READY');
      }
      await options.preferences.update((current) => ({
        ...current,
        activeContentSpaceId: spaceId,
      }));
      await settleIdentity(reportIdentity);
      return spaceId;
    },
    async updateSpace(spaceId, name, logo) {
      const product = await options.product();
      const spaces = await options.readCommittedIdentity();
      const current = spaces.find((space) => space.spaceId === spaceId);
      if (!current) throw new Error('CONTENT_SPACE_NOT_FOUND');
      const logoRef = logo
        ? logo.kind === 'tabler-icon'
          ? createSpaceTablerIconRef(logo.iconId)
          : logo.kind === 'mascot'
            ? createSpaceMascotRef(logo.shape)
            : (await options.publishLogoAsset(logo.bytes, logo.extension)).ref
        : current.logoRef;
      await product.updateSpaceProfile(spaceId, name, logoRef);
      invalidateSnapshot();
    },
    async readSpaceLogo(ref) {
      const match = /^sha256:[a-f0-9]{64}:(png|jpg|jpeg|webp)$/u.exec(ref);
      if (!match?.[1]) return null;
      try {
        const bytes = await options.readLogoAsset(ref);
        const mimeType =
          match[1] === 'png' ? 'image/png' : match[1] === 'webp' ? 'image/webp' : 'image/jpeg';
        return { bytes, mimeType };
      } catch {
        return null;
      }
    },
    async switchSpace(spaceId, reportIdentity) {
      if (
        snapshot.identity.status !== 'CURRENT' ||
        !snapshot.identity.spaces.some((space) => space.spaceId === spaceId)
      ) {
        throw new Error('CONTENT_SPACE_NOT_FOUND');
      }
      const capturedEpoch = epoch;
      const capturedIntent = ++intent;
      localFolderSelection?.abort();
      pendingSwitchIntent = capturedIntent;
      publish({
        ...snapshot,
        identity: { ...snapshot.identity, activeSpaceId: spaceId, error: null },
        navigation: {
          mountedFolders: state
            ? projectMountedFolders(spaceId, state, branches, branchCurrent)
            : [],
          status: 'PENDING',
          error: null,
        },
      });
      observeCount(spaceId);
      try {
        await options.preferences.update((current) => ({
          ...current,
          activeContentSpaceId: spaceId,
        }));
        if (!disposed && epoch === capturedEpoch) committedSpaceId = spaceId;
        if (admitted(capturedEpoch, capturedIntent)) {
          pendingSwitchIntent = null;
          publish({ ...snapshot, identity: { ...snapshot.identity, committedSpaceId } });
        }
      } catch (error) {
        if (admitted(capturedEpoch, capturedIntent)) {
          pendingSwitchIntent = null;
          publish({
            ...snapshot,
            identity: {
              ...snapshot.identity,
              activeSpaceId: committedSpaceId,
              committedSpaceId,
              error,
            },
          });
          observeCount(committedSpaceId);
          refreshAfterSwitch();
          reportIdentity?.({ kind: 'ERROR', cause: error });
        } else reportIdentity?.(supersededIdentity);
        throw error;
      }
      if (admitted(capturedEpoch, capturedIntent)) {
        refreshAfterSwitch();
        reportIdentity?.({ kind: 'PUBLISHED', spaceId });
      } else reportIdentity?.(supersededIdentity);
    },
    async deleteSpace(spaceId, reportIdentity) {
      const product = await options.product();
      try {
        await product.deleteSpace(spaceId);
      } finally {
        try {
          // The Writer may have committed before its downstream work reported failure.
          const spaces = await options.readCommittedIdentity();
          if (
            !spaces.some((space) => space.spaceId === spaceId) &&
            (await options.preferences.load()).activeContentSpaceId === spaceId
          ) {
            await options.preferences.update((current) =>
              current.activeContentSpaceId === spaceId
                ? { ...current, activeContentSpaceId: nextActiveSpace(spaces, null) }
                : current,
            );
          }
        } finally {
          await settleIdentity(reportIdentity);
        }
      }
    },
    async readFolderPicker(parentPath = '') {
      const capturedEpoch = epoch,
        capturedIntent = intent;
      const [current, children] = await Promise.all([
        trackWork(options.readCommittedState()),
        trackWork(options.readPickerChildren(parentPath)),
      ]);
      if (!admitted(capturedEpoch, capturedIntent)) throw new Error('SPACE_UI_REQUEST_STALE');
      return {
        itemCount: null,
        sizeBytes: null,
        modifiedMs: null,
        folders: children.map((child) => ({
          ...child,
          ...classifyPickerPath(current, snapshot.identity.activeSpaceId, child.path),
          itemCount: null,
          sizeBytes: null,
          modifiedMs: null,
          childrenLoaded: child.hasChildren === false,
          children: [],
        })),
      };
    },
    subscribeFolderPicker(listener) {
      if (disposed) throw new Error('SPACE_UI_RUNTIME_DISPOSED');
      const unsubscribe = options.subscribePhysicalTree(() => {
        if (!disposed) listener();
      });
      const stop = () => {
        if (!folderPickerSubscriptions.delete(stop)) return;
        unsubscribe();
      };
      folderPickerSubscriptions.add(stop);
      return stop;
    },
    async readFolderPickerStats(parentPath) {
      const capturedEpoch = epoch,
        capturedIntent = intent;
      const result = await options.readPickerStats(parentPath);
      if (!admitted(capturedEpoch, capturedIntent)) throw new Error('SPACE_UI_REQUEST_STALE');
      return result;
    },
    async selectAllFolderPickerPaths() {
      const capturedEpoch = epoch,
        capturedIntent = intent;
      const current = await options.readCommittedState();
      if (!admitted(capturedEpoch, capturedIntent)) throw new Error('SPACE_UI_REQUEST_STALE');
      return classifyPickerPath(current, snapshot.identity.activeSpaceId, '').currentSpaceRoot
        ? []
        : [''];
    },
    async addRootMounts(paths) {
      await mountRoots(
        paths.map((locator) => ({ kind: 'VAULT_RELATIVE', locator })),
        () => {
          const { activeSpaceId, status } = snapshot.identity;
          if (status !== 'CURRENT' || !activeSpaceId) throw new Error('CONTENT_SPACE_REQUIRED');
          return activeSpaceId;
        },
      );
    },
    async addLocalFolder() {
      const { activeSpaceId, status } = snapshot.identity;
      if (
        disposed ||
        localFolderSelection ||
        status !== 'CURRENT' ||
        !activeSpaceId ||
        pendingSwitchIntent !== null
      )
        return;
      const capturedEpoch = epoch,
        capturedIntent = intent;
      const current = () =>
        admitted(capturedEpoch, capturedIntent) &&
        pendingSwitchIntent === null &&
        snapshot.identity.activeSpaceId === activeSpaceId;
      const selection = new AbortController();
      localFolderSelection = selection;
      try {
        const locator = await options.pickLocalDirectory(selection.signal);
        if (locator && current())
          await mountRoots([{ kind: 'EXTERNAL_ABSOLUTE', locator }], () =>
            current() ? activeSpaceId : null,
          );
      } finally {
        if (localFolderSelection === selection) localFolderSelection = undefined;
      }
    },
    async readFileFields(target) {
      const capturedEpoch = epoch;
      const { product } = await resolveState();
      const fields = await product.readFileFields(target);
      if (capturedEpoch !== epoch || disposed) throw new Error('SPACE_UI_REQUEST_STALE');
      return fields;
    },
    async writeFileFields(target, fields, expected) {
      const { product } = await resolveState();
      await product.writeFileFields(target, fields, expected);
    },
    async queryProductTargetRecovery(sourceId, itemId) {
      const capturedEpoch = epoch;
      const { product } = await resolveState();
      const recovery = await product.queryProductTargetRecovery(sourceId, itemId);
      if (capturedEpoch !== epoch || disposed) throw new Error('SPACE_UI_REQUEST_STALE');
      return recovery;
    },
    async locateProductTarget(sourceId, itemId, signal) {
      const { product } = await resolveState();
      const changed = await product.locateProductTarget(sourceId, itemId, signal);
      if (changed) invalidateSnapshot();
      return changed;
    },
    async relinkProductTargets(targets, signal) {
      const { product } = await resolveState();
      await product.relinkProductTargets(targets, signal);
      invalidateSnapshot();
    },
    async unlinkDirectorySource(sourceId) {
      const { product } = await resolveState();
      await product.unlinkDirectorySource(sourceId);
      invalidateSnapshot();
    },
    async openResolvedProductTarget(sourceId, relativeScopeKey, itemId) {
      const { product } = await resolveState();
      return product.openResolvedProductTarget(sourceId, relativeScopeKey, itemId);
    },
    async previewPhysicalDelete(target) {
      const { product } = await resolveState();
      return product.previewPhysicalDelete(target);
    },
    async deletePhysicalTarget(target, confirmedPath) {
      const { product } = await resolveState();
      await product.deletePhysicalTarget(target, confirmedPath);
      invalidateSnapshot();
    },
  };

  const invalidateCounts = (affectedSpaceIds?: readonly ContentSpaceId[]) => {
    const filters = affectedSpaceIds
      ? affectedSpaceIds.map((spaceId) => ({
          queryKey: ['space-item-count', spaceId],
          exact: true,
          refetchType: 'active' as const,
        }))
      : [{ queryKey: ['space-item-count'], refetchType: 'active' as const }];
    for (const filter of filters)
      void trackWork(queryClient.invalidateQueries(filter)).catch((cause: unknown) =>
        runtimeDiagnostics.error('IKU_SPACE_UI_COUNT_INVALIDATE_FAILED', cause),
      );
  };

  return {
    captureSourceActivityPublisher() {
      const capturedEpoch = epoch;
      return (activity) => {
        if (!disposed && epoch === capturedEpoch) publish({ ...snapshot, activity });
      };
    },
    capability: {
      ...capability,
      createSpace: accept(capability.createSpace),
      updateSpace: accept(capability.updateSpace),
      readSpaceLogo: accept(capability.readSpaceLogo),
      switchSpace: accept(capability.switchSpace),
      deleteSpace: accept(capability.deleteSpace),
      readFolderPicker: accept(capability.readFolderPicker),
      readFolderPickerStats: accept(capability.readFolderPickerStats),
      selectAllFolderPickerPaths: accept(capability.selectAllFolderPickerPaths),
      cancelSourceFolderAssociation: accept(capability.cancelSourceFolderAssociation),
      readFileFields: accept(capability.readFileFields),
      writeFileFields: accept(capability.writeFileFields),
      queryProductTargetRecovery: accept(capability.queryProductTargetRecovery),
      locateProductTarget: accept(capability.locateProductTarget),
      relinkProductTargets: accept(capability.relinkProductTargets),
      unlinkDirectorySource: accept(capability.unlinkDirectorySource),
      openResolvedProductTarget: accept(capability.openResolvedProductTarget),
      previewPhysicalDelete: accept(capability.previewPhysicalDelete),
      deletePhysicalTarget: accept(capability.deletePhysicalTarget),
    },
    notifyProductCommit(affectedSpaceIds) {
      if (disposed) return;
      invalidateCounts(affectedSpaceIds);
      invalidateSnapshot();
    },
    notifySourceCommit() {
      if (disposed) return;
      invalidateCounts();
      if (listeners.size > 0) void refreshNavigation();
    },
    notifyContentCommit() {
      if (!disposed) invalidateCounts();
    },
    notifyExternalTreeChange: refreshExternalBranches,
    cutGeneration: accept(async () => {
      localFolderSelection?.abort();
      ++epoch;
      ++intent;
      ++readGeneration;
      ++primeGeneration;
      identityRefresh = undefined;
      pendingSwitchIntent = null;
      identityNeedsRefresh = false;
      navigationNeedsRefresh = false;
      state = null;
      branches.clear();
      branchCurrent.clear();
      missingBranches.clear();
      branchGenerationByKey.clear();
      requestedBranches.clear();
      branchReads.clear();
      pendingDisclosure.clear();
      navigationRefresh = undefined;
      committedSpaceId = null;
      detachCount();
      publish({
        activity: { activeSourceIds: [], queuedSourceIds: [], lastTerminal: null },
        identity: { ...snapshot.identity, committedSpaceId, status: 'PENDING', error: null },
        count: { ...snapshot.count, status: 'PENDING', error: null },
        navigation: {
          mountedFolders: snapshot.navigation.mountedFolders,
          status: 'PENDING',
          error: null,
        },
        sourceHealth: { ...snapshot.sourceHealth, status: 'PENDING', error: null },
      });
      await queryClient.cancelQueries({ queryKey: ['space-item-count'] });
      await queryClient.invalidateQueries({ queryKey: ['space-item-count'], refetchType: 'none' });
    }),
    dispose() {
      if (disposal) return disposal;
      disposed = true;
      localFolderSelection?.abort();
      disposal = Promise.resolve().then(async () => {
        try {
          await queryClient.cancelQueries({ queryKey: ['space-item-count'] });
        } finally {
          // Native Query cancellation can settle before its ignored-signal queryFn does.
          // Promise.all can also reject while an accepted sibling IO is still running.
          while (acceptedWork.size) await Promise.allSettled(acceptedWork);
          state = null;
          pendingSwitchIntent = null;
          committedSpaceId = null;
          branches.clear();
          branchCurrent.clear();
          missingBranches.clear();
          branchGenerationByKey.clear();
          requestedBranches.clear();
          branchReads.clear();
          pendingDisclosure.clear();
          navigationRefresh = undefined;
          identityRefresh = undefined;
          snapshot = emptySnapshot;
          queryClient.removeQueries({ queryKey: ['space-item-count'] });
        }
      });
      unsubscribePhysical();
      for (const stop of folderPickerSubscriptions) stop();
      ++epoch;
      detachCount();
      listeners.clear();
      return disposal;
    },
  };
}
