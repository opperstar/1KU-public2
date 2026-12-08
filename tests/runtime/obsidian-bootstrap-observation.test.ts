// Exercises the production composition lifecycle; IO/domain semantics have their own focused proofs.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
// Load the real entry during collection, before timed cases can share mutable fixture state.
import { createIkuRuntime } from '@/platform/obsidian/bootstrap';
import { createItemId } from '@/core/items/item-id';
import { createSourceId } from '@/core/knowledge/product-model';
import { getQueryClient } from '@/core/query/query-client';
import { MutationObserver, QueryObserver } from '@tanstack/react-query';
import { focusManager, onlineManager } from '@tanstack/query-core';
import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { UserRepository } from '@/platform/obsidian/management/user.repository';
import { MEDIA_SCAN_JOB } from '@/platform/obsidian/management/media.service';
import {
  METADATA_GEOCODE_SCAN_JOB,
  MetadataService,
} from '@/platform/obsidian/management/metadata.service';
import { JobService } from '@/app/runtime/management/job.service';
import { MapRepository } from '@/platform/obsidian/management/map.repository';
import { NotificationSupport } from '@/platform/obsidian/management/notification-support';
import { DatabaseService } from '@/platform/obsidian/management/database.service';
import { LibraryService } from '@/platform/obsidian/management/library.service';
import { externalFileLocator } from '@/platform/obsidian/external-file-locator';
import type { Stats } from 'node:fs';
import type { Vault } from 'obsidian';
import type {
  ProductSourceHostCapabilities,
  ProductSourceIngestionRuntimeOptions,
} from '@/app/wiring/product-source-ingestion-runtime';
import * as workspaceCode from '@/platform/obsidian/workspace-code';

const preferenceFixture = vi.hoisted(() => ({ directory: '' }));

// The production Obsidian renderer uses one browser QueryClient; Node otherwise creates per-call clients.
vi.mock('@/core/query/query-client', async (original) => {
  const actual = await original<typeof import('@/core/query/query-client')>();
  let client: ReturnType<typeof actual.getQueryClient> | undefined;
  return {
    ...actual,
    getQueryClient: vi.fn(() => (client ??= actual.getQueryClient())),
    releaseQueryClient: vi.fn((expected, exited) => {
      if (client === expected) client = undefined;
      return actual.releaseQueryClient(expected, exited);
    }),
  };
});

vi.mock('@/sources/media', async (original) => ({
  ...(await original<typeof import('@/sources/media')>()),
  createImagePreviewSession: vi.fn(async () => ({
    ensureAudioWaveform: fixture.waveform,
    readAudioWaveform: fixture.readWaveform,
    coverPreview: async (input: import('@/sources/media').CoverPreviewInput, mode?: string) => {
      if (mode === 'read') return fixture.readCover(input);
      if (mode === 'display' && input.assetKind !== 'VIDEO')
        return (
          (await fixture.readCover(input)) ?? {
            status: 'unavailable',
            reason: 'host-decode-unavailable',
          }
        );
      return fixture.preview(input);
    },
    waitForCapacity: vi.fn(async () => {}),
    dispose: fixture.disposePreview,
  })),
}));

const fixture = vi.hoisted(() => {
  const events: string[] = [];
  const unregisterConnect = vi.fn();
  const unregisterDerived = vi.fn();
  const unregisterMain = vi.fn();
  const source = {
    relatedItems: {},
    getActivitySnapshot: () => ({ activeSourceIds: [], queuedSourceIds: [] }),
    runMediaCoverProduction: (
      consume: Parameters<
        import('@/app/wiring/product-source-ingestion-runtime').ProductSourceIngestionRuntime['runMediaCoverProduction']
      >[0],
    ) =>
      consume({
        signal: new AbortController().signal,
        commit: async (request) =>
          database.request('product', { kind: 'commit-media-cover-results', payload: request }),
      }),
    ensureQuerySourceReady: vi.fn(async (_request: unknown) => {}),
    readItemDisplayLocations: vi.fn(async () => [
      { itemId: 'page-item', location: { kind: 'VAULT', path: 'Notes/A.md', folder: 'Notes' } },
    ]),
    setObservationActive: vi.fn(async (active: boolean) => {
      events.push(active ? 'watch' : 'stop');
    }),
    reconcileTransport: vi.fn(async () => {
      events.push('c01');
    }),
    hasPendingRebuild: vi.fn(() => false),
    reconcileEnabledSources: vi.fn(async () => {
      events.push('sources');
    }),
    prepareControlledProductRebuild: vi.fn(async () => false),
    dispose: vi.fn(async () => {}),
  };
  const database = {
    request: async <T>(operation: string, payload?: unknown): Promise<T> => {
      if (!fixture.realMain && (payload as { kind: string })?.kind === 'read-device-source-state')
        return { sources: {} } as T;
      if (!fixture.realMain) throw new Error('TEST_NO_REAL_MAIN');
      fixture.requests.push((payload as { kind: string }).kind);
      const { runProductWorkerOperation } =
        await import('@/data/knowledge/product-worker-operation');
      return runProductWorkerOperation(fixture.realMain, payload) as T;
    },
    withMaintenance: async (operation: (connection: unknown) => Promise<unknown>) =>
      operation(database),
    onConnect: () => unregisterConnect,
    onDerivedCorruption: () => unregisterDerived,
    onMainCorruption: (callback: () => void) => {
      fixture.mainCorruption = callback;
      return () => {
        fixture.mainCorruption = null;
        unregisterMain();
      };
    },
    regularBackup: vi.fn(async () => ({ status: 'SKIPPED' })),
    recoverMainDatabase: vi.fn(
      async (
        _admit: (connection: unknown) => Promise<void>,
        _requireAcknowledgement?: boolean,
      ) => ({ status: 'RECOVERED' as const }),
    ),
    acknowledgeMainRecovery: vi.fn(async () => {}),
    prepareMainRecoveryRestart: vi.fn(async (_acceptRestore?: boolean) => {}),
    dispose: vi.fn(async () => {}),
  };
  const tree = { start: vi.fn(), stop: vi.fn(), dispose: vi.fn() };
  const search = {
    repository: { search: vi.fn(async () => ({ hits: [] })) },
    initialize: vi.fn(async () => {}),
    quiesce: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
  };
  const release = vi.fn();
  const createSource = vi.fn(async (options: any) => {
    const bindSource = (target: typeof source) => {
      const dispose = async () => {
        try {
          await target.dispose();
        } finally {
          await options.beforeWriterLeaseRelease?.();
        }
      };
      return new Proxy(target, {
        get(value, key) {
          if (key === 'then') return undefined;
          if (key === 'dispose') return dispose;
          return value[key as keyof typeof source] ?? vi.fn(async () => {});
        },
      });
    };
    if (fixture.sourceOverride) return bindSource({ ...source, ...fixture.sourceOverride });
    if (fixture.realMain) {
      const actual = await vi.importActual<
        typeof import('@/app/wiring/product-source-ingestion-runtime')
      >('@/app/wiring/product-source-ingestion-runtime');
      return actual.createProductSourceIngestionRuntime(options);
    }
    return bindSource(source);
  });
  return {
    mediaProbeLoads: 0,
    restartPlugin: vi.fn(async () => {}),
    backupIdleObservers: new Set<(result: 'ELIGIBLE' | 'DEFERRED') => void>(),
    preview: vi.fn(
      async (
        _input: import('@/sources/media').CoverPreviewInput,
      ): Promise<import('@/sources/media').ImagePreviewResult> => ({
        status: 'unavailable' as const,
        reason: 'host-decode-unavailable' as const,
      }),
    ),
    disposePreview: vi.fn(async () => {}),
    readCover: vi.fn(
      async (
        _input: import('@/sources/media').ImagePreviewInput,
      ): Promise<import('@/sources/media').ImagePreviewResult | null> => null,
    ),
    waveform: vi.fn(
      async (
        _input: import('@/sources/media').AudioWaveformInput,
      ): Promise<import('@/sources/media').AudioWaveformResult> => ({
        status: 'unavailable',
        reason: 'unsupported',
      }),
    ),
    readWaveform: vi.fn(
      async (
        _input: import('@/sources/media').AudioWaveformInput,
      ): Promise<import('@/sources/media').AudioWaveformResult | null> => null,
    ),
    runMediaProbe: vi.fn(async () => ({ evidence: { result: 'PASS' }, evidencePath: 'fixture' })),
    mutateIkuKanban: vi.fn(async (_command: unknown) => ({ id: 'checklist', boardId: null })),
    events,
    unregisterConnect,
    unregisterDerived,
    unregisterMain,
    source,
    database,
    tree,
    search,
    release,
    createSource,
    initializeProduct: vi.fn(async () => ({ status: 'READY' })),
    readPendingGeocode: vi.fn(async () => []),
    readInitialFolderCoverCandidates: vi.fn<
      import('@/data/knowledge/product-worker-bridge').ProductWorkerBridge['readInitialFolderCoverCandidates']
    >(async () => null),
    readLocalLinkCandidates: vi.fn<
      import('@/data/knowledge/product-worker-bridge').ProductWorkerBridge['readLocalLinkCandidates']
    >(async () => []),
    realpath: vi.fn(async (path: string) => path),
    mainCorruption: null as (() => void) | null,
    disposeSpace: vi.fn(async () => {}),
    pickProductTarget: vi.fn(async (): Promise<string | null> => null),
    query: vi.fn(async () => ({
      kind: 'ROWS',
      rows: [
        {
          reference: {
            itemId: 'page-item',
            sourceId: 'page-source',
            relativeLocator: 'A.md',
            assetKind: 'MARKDOWN',
            availability: 'PRESENT',
          },
        },
      ],
      hasMore: false,
    })),
    identityMode: 'FRESH' as 'FRESH' | 'EXISTING',
    mainExists: false,
    recoveryPending: false,
    realMain: null as import('node:sqlite').DatabaseSync | null,
    sourceOverride: null as Record<string, unknown> | null,
    fileResolution: null as Pick<
      ProductSourceHostCapabilities,
      'resolveRuntimeRoute' | 'resolveProductTarget'
    > | null,
    bodyFiles: null as ReturnType<
      typeof import('@/platform/obsidian/product-source-platform-capabilities').createKanbanBodyFiles
    > | null,
    requests: [] as string[],
    transport: null as
      | import('@/data/knowledge/portable/product-source-c01-runtime').ProductSourceC01Transport
      | null,
    libraryId: 'test-library',
    spaceOptions: null as null | {
      readCommittedState: () => Promise<unknown>;
      pickLocalDirectory: (signal: AbortSignal) => Promise<string | null>;
      queryKnowledge: (request: any) => Promise<any>;
    },
  };
});

vi.mock('../../tools/diagnostics/obsidian/probes/d03-media-foundation-host-probe', () => {
  fixture.mediaProbeLoads += 1;
  return { runD03MediaFoundationHostProbe: fixture.runMediaProbe };
});

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    realpathSync: (path: unknown) => {
      if (String(path).replaceAll('\\', '/').endsWith('/.obsidian/plugins/1KU'))
        return preferenceFixture.directory;
      return actual.realpathSync(path as import('node:fs').PathLike);
    },
    existsSync: (path: unknown) =>
      (fixture.mainExists && String(path).endsWith('1ku.sqlite')) ||
      (fixture.recoveryPending && String(path).endsWith('1ku.sqlite.is.corrupt')),
    lstatSync: () => undefined,
  };
});
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs, realpath: fixture.realpath, stat: vi.fn(fs.stat) };
});
vi.mock('obsidian', () => ({
  Platform: { resourcePathPrefix: 'app://qualification/' },
  Component: class {
    onload() {}
    onunload() {}
  },
  MarkdownRenderer: { render: vi.fn() },
  MarkdownRenderChild: class {
    constructor(readonly containerEl: unknown) {}
  },
  editorInfoField: undefined,
  editorLivePreviewField: undefined,
  TFile: class {
    constructor(readonly path: string) {}
    get name() {
      return this.path.split('/').at(-1)!;
    }
    get basename() {
      return this.name.slice(0, -3);
    }
    get extension() {
      return 'md';
    }
  },
  apiVersion: '1.13.1',
  FileSystemAdapter: class {
    getBasePath() {
      return 'C:/test';
    }
  },
  Notice: vi.fn(function Notice(this: { setMessage: ReturnType<typeof vi.fn> }) {
    this.setMessage = vi.fn();
  }),
}));
vi.mock('@/platform/obsidian/view/iku-view', () => ({
  IKU_WORKSPACE_VIEW_TYPE: '1ku-workspace',
  IkuWorkspaceView: class {
    constructor(
      _leaf: unknown,
      private readonly prepareLifecycle: (view: unknown, signal: AbortSignal) => Promise<any>,
    ) {}
    lifecycle: any;
    async prepare() {
      return (this.lifecycle ??= await this.prepareLifecycle(this, new AbortController().signal));
    }
    onClose() {
      return this.lifecycle?.onClose();
    }
  },
}));
vi.mock('../../tools/diagnostics/obsidian/probes/d02-markdown-semantic-host-probe', () => ({
  runD02MarkdownSemanticHostProbe: async () => {},
}));
vi.mock('@/app/wiring/space-ui-runtime', () => ({
  createSpaceUiRuntime: vi.fn((options: typeof fixture.spaceOptions) => {
    fixture.spaceOptions = options;
    return {
      capability: {},
      dispose: fixture.disposeSpace,
      cutGeneration: async () => {},
      captureSourceActivityPublisher: () => () => {},
      notifyProductCommit() {},
      notifySourceCommit() {},
      notifyContentCommit() {},
    };
  }),
}));
vi.mock('@/platform/obsidian/product-source-platform-capabilities', () => ({
  createKanbanBodyFiles: () => fixture.bodyFiles ?? { observeRenames: () => () => {} },
  createVaultFolderTreeReader: vi.fn(() => fixture.tree),
  createProductSourcePlatformCapabilities: () => ({
    createVaultObservation: () => ({ dispose() {} }),
    createExternalObservation: () => ({ async replaceRoots() {}, dispose() {} }),
    resolveRuntimeRoute: async () => ({ kind: 'UNAVAILABLE' }),
    pickProductTarget: fixture.pickProductTarget,
    ...fixture.fileResolution,
  }),
}));
vi.mock('@/app/wiring/product-source-ingestion-runtime', () => ({
  createProductSourceIngestionRuntime: fixture.createSource,
}));
vi.mock('@/platform/obsidian/host-local-paths', () => ({
  createHostLocalPaths: async () => ({
    dataRoot: 'C:/test/data',
    cacheRoot: 'C:/test/cache',
    cleanupRuntimeRoot: async () => {},
  }),
}));
vi.mock('@/platform/sqlite/local-main-exclusive-session', () => ({
  acquireLocalMainExclusiveSession: () => ({
    status: 'HELD',
    session: { release: fixture.release },
  }),
}));
vi.mock('@/platform/obsidian/portable-library-storage', () => ({
  resolvePortableRoot: (path: string) => path,
  preparePortableLibraryIdentityForAdmission: async () => ({
    libraryId: fixture.libraryId,
    identityMode: fixture.identityMode,
  }),
  openPortableLibraryStorage: async () => ({ libraryId: fixture.libraryId, ...fixture.transport }),
}));
vi.mock('@/data/knowledge/portable/portable-knowledge-runtime', () => ({
  initializePortableKnowledgeRuntime: async () => {
    const actual = await vi.importActual<
      typeof import('@/data/knowledge/portable/portable-knowledge-runtime')
    >('@/data/knowledge/portable/portable-knowledge-runtime');
    await actual.initializePortableKnowledgeRuntime('test');
  },
}));
vi.mock('@/platform/sqlite/lazy-database-runtime', () => ({
  createLazyDatabaseRuntime: () => fixture.database,
}));
vi.mock('@/data/knowledge/product-worker-bridge', async (original) => {
  const actual = await original<typeof import('@/data/knowledge/product-worker-bridge')>();
  return {
    ProductWorkerBridge: vi.fn(function ProductWorkerBridge() {
      if (fixture.realMain) return new actual.ProductWorkerBridge(fixture.database as any);
      return new Proxy(
        {},
        {
          get(_target, key) {
            if (key === 'then') return undefined;
            if (key === 'preflight') return async () => ({ kind: 'FRESH' });
            if (key === 'initialize') return fixture.initializeProduct;
            if (key === 'readDomainSnapshot')
              return async () => ({
                schemaVersion: 6,
                authoredFileFields: [],
                sources: [],
                items: [],
                spaces: [],
                mounts: [],
                exclusions: [],
                relatedItemPairs: [],
              });
            if (key === 'readSourcesById') return async () => [];
            if (key === 'readLocalLinkCandidates') return fixture.readLocalLinkCandidates;
            if (key === 'readMetadataCoverCandidateInputs')
              return async () => ({ inputs: [], exhausted: true });
            if (key === 'readDeviceSourceState') return async () => ({ sources: {} });
            if (key === 'readIkuKanbanFileWork') return async () => [];
            if (key === 'readPendingGeocode') return fixture.readPendingGeocode;
            if (key === 'readInitialFolderCoverCandidates')
              return fixture.readInitialFolderCoverCandidates;
            if (key === 'readBoundFileLinks' || key === 'readExternalMarkdownTags')
              return async () => [];
            if (key === 'mutateIkuKanban') return fixture.mutateIkuKanban;
            if (key === 'query') return fixture.query;
            if (key === 'listGlobalTags' || key === 'updateGlobalTag')
              return fixture.sourceOverride?.[key] ?? (async () => {});
            if (key === 'readMediaCoverInputs')
              return async () => ({ inputs: [], exhausted: true });
            return async () => {};
          },
        },
      );
    }),
  };
});
vi.mock('@/platform/obsidian/knowledge-search-navigation-worker-runtime', () => ({
  createKnowledgeSearchNavigationWorkerRuntime: () => ({}),
}));
vi.mock('@/app/wiring/knowledge-search-runtime', () => ({
  createKnowledgeSearchRuntime: () => fixture.search,
}));

vi.mock('@/platform/obsidian/knowledge-search-host-scheduling', async (original) => {
  const actual =
    await original<typeof import('@/platform/obsidian/knowledge-search-host-scheduling')>();
  return {
    createSearchHostScheduling: (workspace: import('obsidian').Workspace) => {
      const host = actual.createSearchHostScheduling(workspace);
      return {
        scheduleBackgroundAdmission: (
          ...[request, listener]: Parameters<typeof host.scheduleBackgroundAdmission>
        ) => {
          if (request.purpose !== 'REGULAR_BACKUP')
            return host.scheduleBackgroundAdmission(request, listener);
          fixture.backupIdleObservers.add(listener);
          return () => {
            fixture.backupIdleObservers.delete(listener);
          };
        },
      };
    },
  };
});

beforeEach(() => {
  preferenceFixture.directory = mkdtempSync(join(tmpdir(), '1ku-startup-preferences-'));
  vi.clearAllMocks();
  fixture.unregisterConnect.mockReset();
  fixture.unregisterDerived.mockReset();
  fixture.unregisterMain.mockReset();
  fixture.events.length = 0;
  fixture.backupIdleObservers.clear();
  fixture.restartPlugin.mockReset().mockResolvedValue(undefined);
  fixture.pickProductTarget.mockReset().mockResolvedValue(null);
  fixture.requests.length = 0;
  fixture.identityMode = 'FRESH';
  fixture.mainExists = false;
  fixture.recoveryPending = false;
  fixture.transport = null;
  fixture.realMain = null;
  fixture.sourceOverride = null;
  fixture.fileResolution = null;
  fixture.readWaveform.mockReset().mockResolvedValue(null);
  fixture.readCover.mockReset().mockResolvedValue(null);
  fixture.readInitialFolderCoverCandidates.mockReset().mockResolvedValue(null);
  fixture.waveform.mockReset().mockResolvedValue({ status: 'unavailable', reason: 'unsupported' });
  fixture.bodyFiles = null;
  fixture.libraryId = 'test-library';
  fixture.spaceOptions = null;
  fixture.mainCorruption = null;
  vi.stubGlobal('IKU_YJS_VERSION', 'test');
  vi.stubGlobal('IKU_READ_DATABASE_WORKER_SOURCE', async () => '');
  vi.stubGlobal('IKU_READ_KNOWLEDGE_SEARCH_MATCH_WORKER_SOURCE', async () => '');
  vi.stubGlobal('IKU_READ_KNOWLEDGE_SEARCH_NAVIGATION_WORKER_SOURCE', async () => '');
});

afterEach(async () => {
  await rm(preferenceFixture.directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('paints before catch-up, shares Core across Views, then releases the last session and freshly reopens', async () => {
  const { FileSystemAdapter, TFile } = await import('obsidian');
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  const hostWindow = {
    requestAnimationFrame(callback: FrameRequestCallback) {
      frames.set(++nextFrame, callback);
      return nextFrame;
    },
    cancelAnimationFrame(id: number) {
      frames.delete(id);
    },
  };
  const ownerDocument = {
    defaultView: hostWindow,
    visibilityState: 'hidden',
    hasFocus: () => false,
    body: { classList: { toggle() {}, remove() {} } },
  };
  let factory!: (leaf: unknown) => { lifecycle: any; prepare(): Promise<any> };
  const plugin = {
    loadData: vi.fn(async () => null),
    saveData: vi.fn(async (_data: unknown) => {}),
    manifest: { dir: '.obsidian/plugins/1KU' },
    app: {
      metadataCache: {
        on: vi.fn((event: string, callback: () => void) => ({ event, callback })),
        offref: vi.fn(),
        resolvedLinks: { 'NotRegistered/Ref.md': { 'Notes/A.md': 1 } },
        getFileCache: () => ({}),
      },
      vault: {
        adapter: new FileSystemAdapter(),
        getName: () => 'Vault',
        getAbstractFileByPath: (path: string) => Object.assign(new TFile(), { path }),
      },
      workspace: {
        containerEl: { ownerDocument },
        layoutReady: true,
        onLayoutReady(callback: () => void) {
          callback();
        },
        getActiveViewOfType: () => null,
        on: () => ({}),
        getLeavesOfType: () => [],
        detachLeavesOfType() {},
      },
    },
    registerView: (_type: string, callback: typeof factory) => {
      factory = callback;
    },
    addCommand() {},
    registerEvent() {},
    register() {},
    registerMarkdownPostProcessor() {},
    registerEditorExtension() {},
  };
  const runtime = await createIkuRuntime(plugin as any, fixture.restartPlugin);
  const first = await factory({}).prepare();
  const second = await factory({}).prepare();
  const paint = async () => {
    for (const callback of frames.values()) callback(0);
    frames.clear();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  try {
    expect(await first.admit()).toBe('HELD');
    first.onOpen();
    const initialRead = fixture.spaceOptions!.readCommittedState();
    await Promise.resolve();
    expect(fixture.createSource).not.toHaveBeenCalled();
    expect(fixture.tree.start).not.toHaveBeenCalled();
    expect(fixture.source.reconcileEnabledSources).not.toHaveBeenCalled();
    await paint();
    await initialRead;
    await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledTimes(1));
    expect(fixture.createSource).toHaveBeenCalledWith(
      expect.objectContaining({ observationInitiallyActive: false }),
    );
    await vi.waitFor(() => expect(fixture.events.slice(0, 3)).toEqual(['watch', 'c01', 'sources']));
    const projected = await fixture.spaceOptions!.queryKnowledge({
      kind: 'ROWS',
      scope: { kind: 'SOURCE', sourceId: 'page-source' },
      limit: 1,
      display: { host: { location: true, links: true, backlinks: true } },
    });
    expect(fixture.source.ensureQuerySourceReady).toHaveBeenCalledWith(
      expect.objectContaining({ scope: { kind: 'SOURCE', sourceId: 'page-source' } }),
      expect.any(AbortSignal),
    );
    expect(projected.rows[0].hostDisplay).toEqual({
      location: { kind: 'VAULT', path: 'Notes/A.md', folder: 'Notes' },
      links: [],
      backlinks: [
        { kind: 'VAULT_FILE', path: 'NotRegistered/Ref.md', name: 'Ref', extension: 'md' },
      ],
    });
    expect(fixture.source.readItemDisplayLocations).toHaveBeenCalledExactlyOnceWith(
      projected.rows.map((row: any) => row.reference),
    );
    expect(await second.admit()).toBe('HELD');
    second.onOpen();
    const resolvedSubscriptions = plugin.app.metadataCache.on.mock.calls.filter(
      ([event]) => event === 'resolved',
    );
    expect(resolvedSubscriptions).toHaveLength(1);
    const resolvedToken =
      plugin.app.metadataCache.on.mock.results[
        plugin.app.metadataCache.on.mock.calls.findIndex(([event]) => event === 'resolved')
      ]!.value;
    const { LIBRARY_QUERY_KEY, LIBRARY_COVER_QUERY_KEY, LIBRARY_POSTER_QUERY_KEY } =
      await import('@/features/library/query-keys');
    const invalidation = vi.spyOn(getQueryClient(), 'invalidateQueries');
    resolvedSubscriptions[0]![1]();
    await vi.waitFor(() =>
      expect(invalidation).toHaveBeenCalledWith(
        expect.objectContaining({
          queryKey: LIBRARY_QUERY_KEY,
          refetchType: 'none',
          predicate: expect.any(Function),
        }),
      ),
    );
    expect(invalidation).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: LIBRARY_POSTER_QUERY_KEY, refetchType: 'none' }),
    );
    expect(invalidation).not.toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: LIBRARY_COVER_QUERY_KEY }),
    );
    invalidation.mockClear();
    const sourceOptions = fixture.createSource.mock.calls[0]![0];
    sourceOptions.onSpaceUiSnapshotCommitted();
    await vi.waitFor(() =>
      expect(invalidation).toHaveBeenCalledWith({
        queryKey: LIBRARY_COVER_QUERY_KEY,
        refetchType: 'none',
      }),
    );
    invalidation.mockRestore();
    await first.onClose();
    expect(plugin.app.metadataCache.offref).not.toHaveBeenCalled();
    expect(fixture.events).not.toContain('stop');
    await second.onClose();
    expect(plugin.app.metadataCache.offref).toHaveBeenCalledTimes(1);
    expect(plugin.app.metadataCache.offref).toHaveBeenCalledWith(resolvedToken);
    expect(fixture.tree.stop).toHaveBeenCalledOnce();
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
    expect(await first.admit()).toBe('HELD');
    first.onOpen();
    const startsBeforePaint = fixture.tree.start.mock.calls.length;
    await Promise.resolve();
    expect(fixture.tree.start).toHaveBeenCalledTimes(startsBeforePaint);
    await paint();
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledTimes(2));
    expect(fixture.createSource).toHaveBeenCalledTimes(2);
    await first.onClose();
    expect(await first.admit()).toBe('HELD');
    first.onOpen();
    await first.onClose();
    await paint();
    expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledTimes(2);
  } finally {
    await runtime.dispose();
    vi.restoreAllMocks();
  }
  expect(fixture.source.dispose).toHaveBeenCalledTimes(2);
  expect(fixture.release).toHaveBeenCalledTimes(3);
});

async function startupHarness(layoutReady = true, createView = true) {
  const { FileSystemAdapter } = await import('obsidian');
  const frames = new Map<number, FrameRequestCallback>();
  const commands = new Map<string, { callback: () => Promise<void> }>();
  const layoutCallbacks: Array<() => void> = [];
  let factory!: (leaf: unknown) => { lifecycle: any; prepare(): Promise<any> };
  const plugin = {
    loadData: vi.fn(async () => null),
    saveData: vi.fn(async (_data: unknown) => {}),
    manifest: { dir: '.obsidian/plugins/1KU' },
    app: {
      metadataCache: { on: vi.fn(() => ({})), offref: vi.fn() },
      vault: { adapter: new FileSystemAdapter(), getName: () => 'Vault' },
      workspace: {
        containerEl: {
          ownerDocument: {
            defaultView: {
              requestAnimationFrame(callback: FrameRequestCallback) {
                frames.set(frames.size + 1, callback);
                return frames.size;
              },
              cancelAnimationFrame(id: number) {
                frames.delete(id);
              },
            },
            visibilityState: 'hidden',
            hasFocus: () => false,
            body: { classList: { toggle() {}, remove() {} } },
          },
        },
        layoutReady,
        onLayoutReady: (callback: () => void) => layoutCallbacks.push(callback),
        getLeaf: () => ({ setViewState: async () => {} }),
        revealLeaf: async () => {},
        getActiveViewOfType: () => null,
        on: () => ({}),
        getLeavesOfType: () => [],
        detachLeavesOfType() {},
      },
    },
    registerView: (_type: string, callback: typeof factory) => {
      factory = callback;
    },
    addCommand(command: { id: string; callback: () => Promise<void> }) {
      commands.set(command.id, command);
    },
    registerEvent() {},
    register() {},
    registerMarkdownPostProcessor() {},
    registerEditorExtension() {},
  };
  const runtime = await createIkuRuntime(plugin as any, fixture.restartPlugin);
  const nativeView = createView ? factory({}) : null;
  await nativeView?.prepare();
  return {
    runtime,
    plugin,
    nativeView,
    commands,
    layoutCallbacks,
    view: nativeView?.lifecycle,
    async paint() {
      for (const callback of frames.values()) callback(0);
      frames.clear();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

it('releases a cancelled folder cover batch and processes the next observation in the same workspace', async () => {
  type Candidate = Parameters<
    NonNullable<ProductSourceIngestionRuntimeOptions['onInitialFolderCoverCandidates']>
  >[0][number];
  const { MEDIA_COVER_DECODE_CONCURRENCY } = await import('@/sources/media');
  const makeCandidate = (current = true) => {
    const unwatch = vi.fn();
    const candidate = {
      itemId: createItemId(),
      bodySha256: 'body-version',
      mountCurrent: () => current,
      watchMount: vi.fn(() => unwatch),
      releaseDemand: vi.fn(),
      settleLocalCover: vi.fn(),
    } satisfies Candidate;
    return { candidate, unwatch };
  };
  const oldObservation = new AbortController();
  const nextObservation = new AbortController();
  const releaseFacts = Promise.withResolvers<null>();
  const old = Array.from({ length: 2 * MEDIA_COVER_DECODE_CONCURRENCY + 1 }, () => makeCandidate());
  const retired = makeCandidate(false);
  const accepted = makeCandidate();
  const read = fixture.readInitialFolderCoverCandidates;
  read.mockImplementation((itemId) =>
    itemId === accepted.candidate.itemId ? Promise.resolve(null) : releaseFacts.promise,
  );
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledOnce());
    const sourceOptions: ProductSourceIngestionRuntimeOptions =
      fixture.createSource.mock.calls[0]![0];
    const publish = sourceOptions.onInitialFolderCoverCandidates!;
    publish(
      old.map(({ candidate }) => candidate),
      oldObservation.signal,
    );
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(MEDIA_COVER_DECODE_CONCURRENCY));
    publish([retired.candidate, accepted.candidate], nextObservation.signal);
    oldObservation.abort();

    const waiting = old.at(-1)!;
    await vi.waitFor(() =>
      expect(waiting.candidate.settleLocalCover).toHaveBeenCalledWith('skipped'),
    );
    expect(waiting.candidate.releaseDemand).toHaveBeenCalledOnce();
    expect(waiting.candidate.watchMount).not.toHaveBeenCalled();
    expect(old[0]!.unwatch).not.toHaveBeenCalled();
    expect(sourceOptions.disposalSignal?.aborted).toBe(false);

    releaseFacts.resolve(null);
    await vi.waitFor(() => {
      for (const { candidate } of [...old, retired, accepted]) {
        expect(candidate.settleLocalCover).toHaveBeenCalledExactlyOnceWith('skipped');
        expect(candidate.releaseDemand).toHaveBeenCalledOnce();
      }
    });
    for (const { candidate, unwatch } of old.slice(0, MEDIA_COVER_DECODE_CONCURRENCY)) {
      expect(candidate.watchMount).toHaveBeenCalledOnce();
      expect(unwatch).toHaveBeenCalledOnce();
    }
    expect(retired.candidate.watchMount).not.toHaveBeenCalled();
    expect(accepted.candidate.watchMount).toHaveBeenCalledOnce();
    expect(accepted.unwatch).toHaveBeenCalledOnce();
    expect(read.mock.calls.map(([itemId]) => itemId)).toContain(accepted.candidate.itemId);
  } finally {
    releaseFacts.resolve(null);
    oldObservation.abort();
    nextObservation.abort();
    await h.runtime.dispose();
  }
});

it('loads the non-global tag catalogue through the Workspace and Product query contracts', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
  const { runProductFoundationInitializationOperation } =
    await import('@/data/knowledge/product-foundation-operation');
  fixture.libraryId = crypto.randomUUID();
  const database = (fixture.realMain = new DatabaseSync(':memory:'));
  configureDatabase(database);
  runProductFoundationInitializationOperation(database, {
    expectedLibraryId: fixture.libraryId,
    allowFresh: true,
  });
  database
    .prepare("update knowledge_meta set value='COMPLETE' where key='main_first_continuation'")
    .run();
  const sourceId = createSourceId();
  const itemId = createItemId();
  database
    .prepare(
      "insert into sources(source_id,binding_kind,target_kind,vault_locator,availability) values (?,'VAULT_RELATIVE','DIRECTORY','Photos','AVAILABLE')",
    )
    .run(sourceId);
  database
    .prepare(
      "insert into items(item_id,source_id,relative_locator,relative_locator_key,file_name_key,presence,asset_kind,metadata_state,last_seen_revision) values (?,?,'test.jpg','test.jpg','test.jpg','PRESENT','IMAGE','NONE',1)",
    )
    .run(itemId, sourceId);
  database.prepare("insert into item_tags values (?,'work','FRONTMATTER')").run(itemId);
  fixture.sourceOverride = {
    ensureQuerySourceReady: (request: unknown) =>
      fixture.database.request('product', {
        kind: 'read-query-source-baselines',
        payload: request,
      }),
  };
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    const tags = h.view.globalTags as import('@/core/tags/tag').GlobalTagCapability;
    const scope = { kind: 'SOURCE', sourceId } as const;
    await expect(
      tags.listSearchable!(scope, 'en', new AbortController().signal),
    ).resolves.toMatchObject([{ filterTag: 'work', count: 1 }]);
    expect(fixture.requests).toContain('read-query-source-baselines');
  } finally {
    await h.runtime.dispose();
    database.close();
  }
});

it('runs the startup geocode job after the thumbnail scan fails', async () => {
  const coverFailure = new Error('MEDIA_BATCH_FAILED');
  const readPendingGeocode = fixture.readPendingGeocode;
  const run = JobService.prototype.run;
  const jobs = vi
    .spyOn(JobService.prototype, 'run')
    .mockImplementation(function (this: JobService, job) {
      return job.name === MEDIA_SCAN_JOB ? Promise.reject(coverFailure) : run.call(this, job);
    });
  fixture.sourceOverride = {
    runMediaGeocodeProduction: (
      consume: Parameters<
        import('@/app/wiring/product-source-ingestion-runtime').ProductSourceIngestionRuntime['runMediaGeocodeProduction']
      >[0],
    ) =>
      consume({
        signal: new AbortController().signal,
        commit: async () => ({ committedItemIds: [], staleItemIds: [] }),
      }),
  };
  vi.spyOn(MapRepository.prototype, 'version', 'get').mockReturnValue('test-geodata');
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(readPendingGeocode).toHaveBeenCalledOnce());
    const scans = jobs.mock.calls.map(([job]) => job.name);
    expect(scans.indexOf(MEDIA_SCAN_JOB)).toBeGreaterThanOrEqual(0);
    const geocode = scans.indexOf(METADATA_GEOCODE_SCAN_JOB);
    expect(geocode).toBeGreaterThan(scans.indexOf(MEDIA_SCAN_JOB));
    await expect(jobs.mock.results[geocode]!.value).resolves.toBeUndefined();
  } finally {
    await h.runtime.dispose();
    jobs.mockRestore();
  }
});

it.each(['batch', 'library'] as const)(
  'settles the geocode scan without refreshing its catalogue when the %s stops',
  async (boundary) => {
    const libraryStop = new AbortController();
    const batchStop = new AbortController();
    const stop = boundary === 'batch' ? batchStop : libraryStop;
    const itemId = createItemId();
    const pending = {
      itemId,
      latitude: 43.4674,
      longitude: 11.8851,
      contentFactsRevision: 1,
      geoVersion: null,
    };
    const readPendingGeocode = vi
      .fn(async (): Promise<(typeof pending)[]> => {
        stop.abort(new Error('TEST_GEOCODE_STOPPED'));
        return [];
      })
      .mockResolvedValueOnce([pending]);
    const commit = vi.fn(async () => ({ committedItemIds: [itemId], staleItemIds: [] }));
    const runtime = {
      runMediaGeocodeProduction: (
        consume: Parameters<
          import('@/app/wiring/product-source-ingestion-runtime').ProductSourceIngestionRuntime['runMediaGeocodeProduction']
        >[0],
      ) => consume({ signal: batchStop.signal, commit }),
    };
    const library = { signal: libraryStop.signal, getRuntime: async () => runtime };
    const database = {
      getReady: async () => ({
        paths: { cacheRoot: 'test-cache' },
        product: { readPendingGeocode },
      }),
    };
    const maps = new MapRepository();
    vi.spyOn(maps, 'version', 'get').mockReturnValue('test-geodata');
    vi.spyOn(maps, 'reverseGeocodeBatch').mockResolvedValue([null]);
    const notifications = new NotificationSupport();
    const publish = vi.spyOn(notifications, 'publishMediaGeocode');
    const refresh = vi.spyOn(notifications, 'refreshSearchableTags');
    const service = new MetadataService(
      database as unknown as DatabaseService,
      library as unknown as LibraryService,
      maps,
      notifications,
      new AbortController().signal,
    );
    await expect(service.scan({})).resolves.toBeUndefined();
    expect(readPendingGeocode).toHaveBeenCalledTimes(2);
    expect(commit).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledExactlyOnceWith([itemId]);
    expect(refresh).not.toHaveBeenCalled();
  },
);

it('globally renames both YAML and inline tags in Vault and external notes with merging disabled', async () => {
  const { TFile } = await import('obsidian');
  type NativeFile = InstanceType<typeof TFile>;
  const dir = await mkdtemp(join(tmpdir(), 'iku-global-tag-'));
  const path = join(dir, 'external.md');
  const original = '---\nTags: [before]\n---\nText #before\n';
  const vaultFile = new (TFile as unknown as new (path: string) => NativeFile)('Vault.md');
  let vaultSource = original;
  const old = {
    id: 'old',
    name: 'before',
    canonicalKey: 'before',
    color: '',
    createdAt: 0,
    updatedAt: 0,
  };
  const reserved = { ...old, id: 'reserved', name: 'occupied', canonicalKey: 'occupied' };
  const updateGlobalTag = vi.fn(async () => ({ ...old, name: 'after', canonicalKey: 'after' }));
  const refreshItems = vi.fn(async () => {});
  fixture.sourceOverride = {
    settleKanbanFileWrites: async () => {},
    listGlobalTags: async () => [old, reserved],
    updateGlobalTag,
    refreshItems,
    readItemDisplayLocations: async () => [
      { itemId: 'page-item', location: { kind: 'EXTERNAL', path, folder: dir } },
    ],
  };
  const h = await startupHarness();
  Object.assign(h.plugin.app.vault, {
    getMarkdownFiles: () => [vaultFile],
    cachedRead: async () => vaultSource,
    process: async (_file: NativeFile, write: (source: string) => string) => {
      vaultSource = write(vaultSource);
    },
  });
  try {
    await writeFile(path, original);
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    const tags = h.view.globalTags as import('@/core/tags/tag').GlobalTagCapability;
    await expect(tags.update(old.id, { name: 'occupied', reuseExisting: false })).rejects.toThrow(
      'label name already exists',
    );
    expect(vaultSource).toBe(original);
    expect(await readFile(path, 'utf8')).toBe(original);
    expect(updateGlobalTag).not.toHaveBeenCalled();
    await tags.update(old.id, { name: 'after', reuseExisting: false });
    const updated = '---\nTags: [after]\n---\nText #after\n';
    expect(vaultSource).toBe(updated);
    expect(await readFile(path, 'utf8')).toBe(updated);
    expect(refreshItems).toHaveBeenCalledWith(['page-item']);
    expect(updateGlobalTag).toHaveBeenCalledWith(old.id, { name: 'after', reuseExisting: false });
  } finally {
    try {
      await h.runtime.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

it('opens a committed external item with a pending trash cleanup without entering a Main mutation', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
  const { runProductFoundationInitializationOperation } =
    await import('@/data/knowledge/product-foundation-operation');
  const { runReadPendingTrashCleanup } = await import('@/data/knowledge/product-commit-operation');
  await bootstrapTransport();
  fixture.mainExists = true;
  const database = (fixture.realMain = new DatabaseSync(':memory:'));
  const location = join(preferenceFixture.directory, 'book.pdf');
  const target = {
    itemId: createItemId(),
    sourceId: createSourceId(),
    relativeLocator: 'book.pdf',
    assetKind: 'OTHER_FILE',
    availability: 'PRESENT',
  } as const;
  configureDatabase(database);
  runProductFoundationInitializationOperation(database, {
    expectedLibraryId: fixture.libraryId,
    allowFresh: true,
  });
  database
    .prepare("UPDATE knowledge_meta SET value='COMPLETE' WHERE key='main_first_continuation'")
    .run();
  await writeFile(location, 'test PDF');
  const h = await startupHarness();
  const { createProductSourcePlatformCapabilities } = await vi.importActual<
    typeof import('@/platform/obsidian/product-source-platform-capabilities')
  >('@/platform/obsidian/product-source-platform-capabilities');
  const vault = Object.assign(h.plugin.app.vault, {
    getRoot: () => ({ path: '', children: [] }),
    getAbstractFileByPath: () => null,
  }) as unknown as Vault;
  const { resolveRuntimeRoute, resolveProductTarget } =
    createProductSourcePlatformCapabilities(vault);
  fixture.fileResolution = { resolveRuntimeRoute, resolveProductTarget };
  try {
    expect(await h.view.admit()).toBe('HELD');
    expect(await h.view.resolveNativeItem(target)).toBeNull();
    database
      .prepare(
        "INSERT INTO sources(source_id,target_kind,binding_kind,external_locator,availability) VALUES(?,'FILE','EXTERNAL_ABSOLUTE',?,'AVAILABLE')",
      )
      .run(target.sourceId, location);
    database
      .prepare(
        "INSERT INTO source_bindings(source_id,binding_kind,locator,locator_key,root_real_path,enabled) VALUES(?,'EXTERNAL_ABSOLUTE',?,?,?,1)",
      )
      .run(target.sourceId, location, location, location);
    database
      .prepare(
        "INSERT INTO items(item_id,source_id,relative_locator,relative_locator_key,presence,asset_kind,metadata_state,last_seen_revision) VALUES(?,?,?,?,'PRESENT',?,'NONE',1)",
      )
      .run(target.itemId, target.sourceId, 'book.pdf', 'book.pdf', target.assetKind);
    const trash = join(preferenceFixture.directory, 'unrelated.pdf');
    database
      .prepare(
        "INSERT INTO device_pending_trash(singleton,operation_id,target_binding_kind,target_canonical_locator,native_absolute_path,target_json,affected_source_ids_json,retirement_operations_json,phase) VALUES(1,'test-trash','EXTERNAL_ABSOLUTE',?,?,?,'[]','[]','PREPARED')",
      )
      .run(trash, trash, JSON.stringify({ sourceId: createSourceId() }));
    expect(runReadPendingTrashCleanup(database)?.phase).toBe('PREPARED');
    const uri = await h.view.imageUrl(target, new AbortController().signal);
    expect(uri).toMatch(/book\.pdf\?8-[\d.]+$/u);
    expect(fixture.requests).toContain('read-item-display-facts');
    expect(runReadPendingTrashCleanup(database)?.phase).toBe('PREPARED');
  } finally {
    await h.runtime.dispose();
    database.close();
    fixture.realMain = null;
  }
});

const external = (path: string) =>
  ({
    kind: 'EXTERNAL_FILE',
    path: externalFileLocator(path),
    name: 'outside',
    extension: 'pdf',
  }) as const;

it('aborts explicit external opens before stat and versions the native resource URI', async () => {
  const h = await startupHarness();
  const { TFile } = await import('obsidian');
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const file = join(preferenceFixture.directory, 'outside.pdf');
  await writeFile(file, 'fixture');
  const canonical = await actual.realpath(file);
  const controller = new AbortController();
  let enterRealpath!: () => void;
  let releaseRealpath!: () => void;
  const entered = new Promise<void>((resolve) => (enterRealpath = resolve));
  const release = new Promise<void>((resolve) => (releaseRealpath = resolve));
  const getFileByPath = (locator: string) =>
    Object.assign(new TFile(), { path: locator, getRealPath: () => locator.slice('file:'.length) });
  Object.assign(h.plugin.app.vault, { getFileByPath });
  try {
    fixture.realpath.mockImplementationOnce(async (path) => {
      const verified = await actual.realpath(path);
      enterRealpath();
      await release;
      return verified;
    });
    const opening = h.view.serveHtmlFile(external(file), controller.signal);
    const stopped = expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    await entered;
    controller.abort();
    releaseRealpath();
    await stopped;
    expect(stat).not.toHaveBeenCalledWith(canonical);

    const path =
      process.platform === 'win32' ? '\\\\server\\share\\outside.pdf' : '/share/outside.pdf';
    fixture.realpath.mockResolvedValueOnce(path);
    vi.mocked(stat).mockResolvedValueOnce({ isFile: () => true, size: 17, mtimeMs: 42 } as Stats);
    expect(await h.view.imageUrl(external(path), new AbortController().signal)).toBe(
      'app://qualification/' +
        (process.platform === 'win32' ? '%5C%5Cserver/share' : 'share') +
        '/outside.pdf?17-42',
    );
  } finally {
    releaseRealpath();
    await h.runtime.dispose();
  }
});

it('delivers a Vault image URI through the session from the native file and real disk version', async () => {
  const h = await startupHarness();
  const { TFile } = await import('obsidian');
  const image = Object.assign(new TFile(), { path: 'image.png' });
  const path = join(preferenceFixture.directory, image.path);
  const vault = h.plugin.app.vault;
  const getResourcePath = vi.fn(() => 'app://vault/image.png?123');
  Object.assign(vault.adapter, { getBasePath: () => preferenceFixture.directory });
  Object.assign(vault, {
    getAbstractFileByPath: (locator: string) => (locator === image.path ? image : null),
    getResourcePath,
  });
  try {
    await writeFile(path, new Uint8Array([1, 2]));
    const { mtimeMs } = await stat(path);
    const reference = { kind: 'VAULT_FILE', path: image.path, name: 'image', extension: 'png' };
    expect(await h.view.imageUrl(reference, new AbortController().signal)).toBe(
      `app://vault/image.png?2-${mtimeMs}`,
    );
    expect(getResourcePath).toHaveBeenCalledExactlyOnceWith(image);
  } finally {
    await h.runtime.dispose();
  }
});

it('does not publish a cover video after its Workspace generation exits during Host loading', async () => {
  const openCard = vi.fn();
  type MediaModule = Awaited<ReturnType<typeof workspaceCode.loadMediaPlaybackHost>>;
  let finishLoading!: (module: MediaModule) => void;
  let requestMedia!: () => void;
  const loading = new Promise<MediaModule>((resolve) => (finishLoading = resolve));
  const requested = new Promise<void>((resolve) => (requestMedia = resolve));
  const load = vi.spyOn(workspaceCode, 'loadMediaPlaybackHost').mockImplementationOnce(() => {
    requestMedia();
    return loading;
  });
  const media = {
    createMediaPlaybackHost: () => ({ openCard, dispose: async () => {} }),
  } as unknown as MediaModule;
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    const opening = h.view.loadLibraryCover.openVideo(
      { path: '/sample.mp4', size: 1, mtimeMs: 1 },
      h.plugin.app.workspace.containerEl.ownerDocument,
      new AbortController().signal,
      'app://sample',
    );
    const stopped = expect(opening).rejects.toMatchObject({ name: 'AbortError' });
    await requested;
    await h.view.onClose();
    expect(await h.view.admit()).toBe('HELD');
    finishLoading(media);
    await stopped;
    expect(openCard).not.toHaveBeenCalled();
  } finally {
    finishLoading(media);
    await h.runtime.dispose();
    load.mockRestore();
  }
});

it('serves explicit data demand before the hidden View paints while catch-up remains deferred', async () => {
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await fixture.spaceOptions!.readCommittedState();
    const result = await h.view.knowledgeSearch(
      { domain: 'kanban', query: '#1', mode: 'DEFAULT', limit: 50 },
      new AbortController().signal,
    );
    expect(result).toEqual({ hits: [] });
    expect(fixture.createSource).toHaveBeenCalledOnce();
    expect(fixture.tree.start).not.toHaveBeenCalled();
    expect(fixture.source.reconcileEnabledSources).not.toHaveBeenCalled();
    expect(h.view.databaseLifecycleInteraction.locked).toBe(false);
    await h.paint();
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledOnce());
  } finally {
    await h.runtime.dispose();
  }
});

it('keeps public card moves out of file recovery and source/media refresh while retaining cross-list rules', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
  const { ProductWorkerBridge } = await vi.importActual<
    typeof import('@/data/knowledge/product-worker-bridge')
  >('@/data/knowledge/product-worker-bridge');
  const { runProductFoundationInitializationOperation } =
    await import('@/data/knowledge/product-foundation-operation');
  fixture.libraryId = crypto.randomUUID();
  const database = (fixture.realMain = new DatabaseSync(':memory:'));
  configureDatabase(database);
  runProductFoundationInitializationOperation(database, {
    expectedLibraryId: fixture.libraryId,
    allowFresh: true,
  });
  database
    .prepare("UPDATE knowledge_meta SET value='COMPLETE' WHERE key='main_first_continuation'")
    .run();
  const refreshSourceConsumers = vi.fn(async () => {});
  fixture.sourceOverride = { refreshSourceConsumers };
  const trashAttachment = vi.fn().mockResolvedValue(undefined);
  fixture.bodyFiles = { observeRenames: () => () => {}, trashAttachment } as unknown as NonNullable<
    typeof fixture.bodyFiles
  >;
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await fixture.spaceOptions!.readCommittedState();
    await h.paint();
    const product = new ProductWorkerBridge(fixture.database as any);
    const board = await product.mutateIkuKanban({ type: 'board.create', name: 'Moves' });
    const list = await product.mutateIkuKanban({
      type: 'list.create',
      boardId: board.id,
      name: 'Todo',
    });
    const done = await product.mutateIkuKanban({
      type: 'list.create',
      boardId: board.id,
      name: 'Done',
    });
    await product.mutateIkuKanban({
      type: 'list.update',
      id: done.id,
      patch: { onEnter: { kind: 'complete' } },
    });
    const first = await product.mutateIkuKanban({
      type: 'card.create',
      listId: list.id,
      title: 'First',
    });
    const second = await product.mutateIkuKanban({
      type: 'card.create',
      listId: list.id,
      title: 'Second',
    });
    fixture.requests.length = 0;
    refreshSourceConsumers.mockClear();
    const kanban = h.view.kanban as import('@/core/1ku-kanban/kanban-contract').IkuKanbanCapability;
    const { IKU_KANBAN_QUERY_KEY } = await import('@/core/1ku-kanban/kanban-contract');
    // Exercise the production Writer's invalidation, not only NotificationSupport's direct API.
    await kanban.readCard(first.id, []);
    const client = getQueryClient();
    const reads = [
      'attachment-preparation',
      'attachment-preview',
      'web-preview',
      'board-cover',
    ].map((kind) => {
      const read = vi.fn(async () => true);
      const observer = new QueryObserver(client, {
        queryKey: [...IKU_KANBAN_QUERY_KEY, kind, first.id],
        queryFn: read,
        initialData: true,
        staleTime: Infinity,
      });
      return { read, stop: observer.subscribe(() => {}) };
    });
    const facts = vi.fn(() => kanban.readCard(first.id, []));
    const detail = new QueryObserver(client, {
      queryKey: [...IKU_KANBAN_QUERY_KEY, 'card', first.id],
      queryFn: facts,
      initialData: await kanban.readCard(first.id, []),
      staleTime: Infinity,
    });
    const stopDetail = detail.subscribe(() => {});
    try {
      const comment = await kanban.mutate({
        type: 'comment.create',
        cardId: first.id,
        body: 'First comment',
      });
      await vi.waitFor(() => expect(facts).toHaveBeenCalledOnce());
      await kanban.mutateBatch([
        { type: 'comment.update', id: comment.id, patch: { body: 'Edited comment' } },
      ]);
      await vi.waitFor(() => expect(facts).toHaveBeenCalledTimes(2));
      expect(
        (await product.getIkuKanbanCard(first.id))!.comments.some(
          (entry) => entry.body === 'Edited comment',
        ),
      ).toBe(true);
      expect(reads.every(({ read }) => read.mock.calls.length === 0)).toBe(true);
    } finally {
      stopDetail();
      for (const { stop } of reads) stop();
    }
    fixture.requests.length = 0;
    await kanban.mutate({
      type: 'card.move',
      id: second.id,
      toListId: list.id,
      beforeId: null,
      afterId: first.id,
    });
    expect((await product.getIkuKanbanBoard(board.id))!.lists[0]!.cards.map((c) => c.id)).toEqual([
      second.id,
      first.id,
    ]);
    await product.mutateIkuKanban({
      type: 'card.update',
      id: second.id,
      patch: { repeat: { unit: 'day', every: 1 } },
    });
    await kanban.mutate({
      type: 'card.move',
      id: second.id,
      toListId: list.id,
      beforeId: first.id,
      afterId: null,
    });
    await product.mutateIkuKanban({ type: 'card.update', id: second.id, patch: { repeat: null } });
    await kanban.mutate({
      type: 'card.move',
      id: second.id,
      toListId: done.id,
      beforeId: null,
      afterId: null,
    });
    expect((await product.getIkuKanbanCard(second.id))!.completed).toBe(true);
    expect(refreshSourceConsumers).not.toHaveBeenCalled();
    expect(fixture.requests).not.toContain('kanban-undo');
    expect(fixture.requests).not.toContain('kanban-body');
    expect(fixture.preview).not.toHaveBeenCalled();
    await kanban.undo(board.id);
    expect((await product.getIkuKanbanCard(second.id))!.listId).toBe(list.id);
    const attachment = await product.addIkuKanbanAttachment({
      id: crypto.randomUUID(),
      cardId: first.id,
      filename: 'keep.pdf',
      purpose: 'reference',
      relPath: 'keep.pdf',
      mime: 'application/pdf',
      size: 3,
      sourceUrl: null,
      sourceTitle: null,
    });
    await kanban.mutate({ type: 'attachment.delete', id: attachment.id, keepFile: true });
    expect(trashAttachment).not.toHaveBeenCalled();
    expect(await product.getIkuKanbanAttachment(attachment.id)).toBeNull();
    await kanban.undo(board.id);
    await kanban.mutate({ type: 'attachment.delete', id: attachment.id });
    expect(trashAttachment).toHaveBeenCalledWith(expect.objectContaining({ id: attachment.id }));
  } finally {
    await h.runtime.dispose();
    database.close();
    fixture.realMain = null;
  }
});

it('connects public Kanban create, guarded undo/redo and tag clicks to real Main and the native Markdown Writer', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
  const { TFile } = await import('obsidian');
  const { createKanbanBodyFiles } = await vi.importActual<
    typeof import('@/platform/obsidian/product-source-platform-capabilities')
  >('@/platform/obsidian/product-source-platform-capabilities');
  const { readMarkdownFrontmatterTags } = await import('@/data/markdown');
  fixture.libraryId = crypto.randomUUID();
  const database = (fixture.realMain = new DatabaseSync(':memory:'));
  configureDatabase(database);
  const { runProductFoundationInitializationOperation } =
    await import('@/data/knowledge/product-foundation-operation');
  runProductFoundationInitializationOperation(database, {
    expectedLibraryId: fixture.libraryId,
    allowFresh: true,
  });
  database
    .prepare("UPDATE knowledge_meta SET value='COMPLETE' WHERE key='main_first_continuation'")
    .run();
  const files = new Map<string, { file: InstanceType<typeof TFile>; source: string }>();
  const refreshItems = vi.fn(async () => {});
  fixture.sourceOverride = {
    async admitPhysicalTarget(binding: { locator: string }) {
      const sourceId = crypto.randomUUID(),
        itemId = crypto.randomUUID();
      database
        .prepare(
          "INSERT INTO sources(source_id,target_kind,binding_kind,vault_locator,availability) VALUES(?,'FILE','VAULT_RELATIVE',?,'AVAILABLE')",
        )
        .run(sourceId, binding.locator);
      database
        .prepare(
          "INSERT INTO items(item_id,source_id,relative_locator,relative_locator_key,presence,asset_kind,metadata_state,last_seen_revision) VALUES(?,?,?,?,'PRESENT','MARKDOWN','NONE',1)",
        )
        .run(
          itemId,
          sourceId,
          binding.locator.split('/').at(-1)!,
          binding.locator.split('/').at(-1)!,
        );
      return { sourceId, itemId };
    },
    refreshItems,
    async resolveVaultItem(sourceId: string) {
      return database.prepare('SELECT vault_locator FROM sources WHERE source_id=?').get(sourceId)
        ?.vault_locator;
    },
    async previewPhysicalDelete(target: { sourceId: string }) {
      return {
        targetPath: database
          .prepare('SELECT vault_locator FROM sources WHERE source_id=?')
          .get(target.sourceId)?.vault_locator,
      };
    },
    async deletePhysicalTarget(target: { itemId: string }, path: string) {
      files.delete(path);
      database.prepare('DELETE FROM items WHERE item_id=?').run(target.itemId);
      database
        .prepare('DELETE FROM sources WHERE source_id NOT IN (SELECT source_id FROM items)')
        .run();
    },
  };
  const h = await startupHarness();
  Object.assign(h.plugin.app.vault.adapter, { exists: async (path: string) => files.has(path) });
  Object.assign(h.plugin.app.vault, {
    getAbstractFileByPath: (path: string) => files.get(path)?.file,
    on: () => ({}),
    offref() {},
    async create(path: string, source: string) {
      if (files.has(path)) throw new Error('Occupied');
      const file = new (TFile as any)(path);
      files.set(path, { file, source });
      return file;
    },
    async read(file: InstanceType<typeof TFile>) {
      return files.get(file.path)!.source;
    },
    async process(file: InstanceType<typeof TFile>, transform: (source: string) => string) {
      const target = files.get(file.path)!;
      target.source = transform(target.source);
    },
  });
  fixture.bodyFiles = createKanbanBodyFiles(h.plugin.app as any);
  let releaseIndex: (() => void) | undefined;
  let stopBoard: (() => void) | undefined;
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    const ready = fixture.spaceOptions!.readCommittedState();
    await h.paint();
    await ready;
    const kanban = h.view.kanban as import('@/core/1ku-kanban/kanban-contract').IkuKanbanCapability;
    const board = await kanban.mutate({ type: 'board.create', name: 'Bodies', bodyFolder: '' });
    const list = await kanban.mutate({ type: 'list.create', boardId: board.id, name: 'Todo' });
    const label = await kanban.mutate({
      type: 'label.create',
      boardId: board.id,
      name: 'Main',
      color: '',
    });
    const create = {
      type: 'card.create' as const,
      id: crypto.randomUUID(),
      listId: list.id,
      title: 'Immediate',
    };
    const { IKU_KANBAN_QUERY_KEY } = await import('@/core/1ku-kanban/kanban-contract');
    const boardQuery = new QueryObserver(getQueryClient(), {
      queryKey: [...IKU_KANBAN_QUERY_KEY, 'board', board.id],
      queryFn: () => kanban.getBoard(board.id),
      initialData: await kanban.getBoard(board.id),
      staleTime: Infinity,
    });
    stopBoard = boardQuery.subscribe(() => {});
    const indexBlocked = new Promise<void>((resolve) => {
      releaseIndex = resolve;
    });
    refreshItems.mockImplementationOnce(async () => {
      await indexBlocked;
      throw new Error('TEST_SOURCE_REFRESH_FAILED');
    });
    const created = vi.fn();
    const creating = kanban.mutate(create).then((result) => {
      created(result);
      return result;
    });
    void creating.catch(() => {});
    await vi.waitFor(() => expect(created).toHaveBeenCalledOnce());
    const card = await creating;
    expect(boardQuery.getCurrentResult().data?.lists[0]?.cards).toEqual([
      expect.objectContaining({ id: card.id, number: 1 }),
    ]);
    await vi.waitFor(() => expect(refreshItems).toHaveBeenCalledOnce());
    expect((await kanban.readCard(card.id, []))?.id).toBe(card.id);
    const readers = [kanban.ensureCardBody!(card.id), kanban.ensureCardBody!(card.id)];
    const outcomes = Promise.allSettled(readers);
    releaseIndex?.();
    expect(await outcomes).toEqual(
      readers.map(() => ({ status: 'rejected', reason: new Error('TEST_SOURCE_REFRESH_FAILED') })),
    );
    expect(refreshItems).toHaveBeenCalledOnce();
    await expect(kanban.ensureCardBody!(card.id)).resolves.toMatchObject({ path: 'Immediate.md' });
    expect(refreshItems).toHaveBeenCalledTimes(2);
    expect(await kanban.mutate(create)).toMatchObject({ id: card.id });
    expect(database.prepare('SELECT count(*) AS n FROM item_details').get()?.n).toBe(1);
    expect(
      database
        .prepare("SELECT count(*) AS n FROM iku_kanban_activity WHERE type='created' AND card_id=?")
        .get(card.id)?.n,
    ).toBe(1);
    await expect(kanban.mutate({ ...create, title: 'Different' })).rejects.toThrow(
      'KANBAN_CARD_CREATION_ID_CONFLICT',
    );
    expect(files.get('Immediate.md')?.source).toBe('');
    expect(
      database.prepare('SELECT body_file_item_id FROM item_details WHERE id=?').get(card.id)
        ?.body_file_item_id,
    ).toEqual(expect.any(String));
    files.get('Immediate.md')!.source = 'user edit';
    await expect(kanban.undo(board.id)).rejects.toThrow('正文已修改');
    expect(files.get('Immediate.md')?.source).toBe('user edit');
    files.get('Immediate.md')!.source = '';
    await kanban.undo(board.id);
    expect(files.has('Immediate.md')).toBe(false);
    files.set('Immediate.md', {
      file: new (TFile as any)('Immediate.md'),
      source: 'occupied by user',
    });
    await expect(kanban.redo(board.id)).rejects.toThrow('目标已被占用');
    expect(files.get('Immediate.md')?.source).toBe('occupied by user');
    expect(database.prepare('SELECT id FROM item_details WHERE id=?').get(card.id)).toBeUndefined();
    files.delete('Immediate.md');
    await kanban.redo(board.id);
    expect(files.get('Immediate.md')?.source).toBe('');
    for (const present of [true, false]) {
      await kanban.mutate({
        type: 'card.setLabels',
        id: card.id,
        labelIds: [],
        toggleLabel: { kind: 'existing', id: label.id, role: 'primary', present },
      });
      expect(readMarkdownFrontmatterTags(files.get('Immediate.md')!.source)).toEqual(
        present ? ['Main'] : [],
      );
    }
    expect(refreshItems).toHaveBeenCalled();
    expect(
      database
        .prepare(
          "SELECT id FROM iku_kanban_undo_log WHERE status IN ('applying','undoing','redoing')",
        )
        .all(),
    ).toEqual([]);

    const closingIndex = new Promise<void>((resolve) => {
      releaseIndex = resolve;
    });
    const indexBeforeClose = vi.fn(() => closingIndex);
    refreshItems.mockImplementationOnce(indexBeforeClose);
    const closingCard = await kanban.mutate({
      ...create,
      id: crypto.randomUUID(),
      title: 'Closing',
    });
    await vi.waitFor(() => expect(indexBeforeClose).toHaveBeenCalledOnce());
    stopBoard?.();
    const closing = h.view.onClose();
    await vi.waitFor(() => expect(fixture.disposeSpace).toHaveBeenCalledOnce());
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    releaseIndex?.();
    await closing;
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(
      database
        .prepare(
          "SELECT status FROM iku_kanban_undo_log WHERE json_extract(file_effect, '$.cardId')=? AND status='undoable'",
        )
        .get(closingCard.id),
    ).toBeDefined();
  } finally {
    stopBoard?.();
    releaseIndex?.();
    await h.runtime.dispose();
    database.close();
    fixture.realMain = null;
  }
});

it('rolls back a held foundation when SpaceUi admission fails, then admits a fresh session', async () => {
  const { createSpaceUiRuntime } = await import('@/app/wiring/space-ui-runtime');
  const cause = new Error('TEST_SPACE_UI_STARTUP_FAILED');
  vi.mocked(createSpaceUiRuntime).mockImplementationOnce(() => {
    throw cause;
  });
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('STARTUP_ERROR');
    expect(fixture.release).toHaveBeenCalledOnce();
    expect(await h.view.admit()).toBe('HELD');
    await h.view.onClose();
    expect(fixture.release).toHaveBeenCalledTimes(2);
  } finally {
    await h.runtime.dispose();
  }
});

it('drains the original session even when stopping observation rejects', async () => {
  const h = await startupHarness();
  const cause = new Error('TEST_OBSERVATION_STOP_FAILED');
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledOnce());
    expect(h.view.workspaceTaskProgress?.getSnapshot()).toBeNull();
    expect(fixture.events.indexOf('c01')).toBeLessThan(fixture.events.indexOf('sources'));
    fixture.source.setObservationActive.mockRejectedValueOnce(cause);
    await expect(h.view.onClose()).rejects.toBe(cause);
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    await h.runtime.dispose();
  }
});

it('projects a real startup rebuild admission to the View and releases it on close', async () => {
  const prepare = Promise.withResolvers<void>();
  const scan = Promise.withResolvers<void>();
  fixture.source.hasPendingRebuild.mockReturnValueOnce(true);
  fixture.source.reconcileTransport.mockImplementationOnce(() => prepare.promise);
  fixture.source.reconcileEnabledSources.mockImplementationOnce(() => scan.promise);
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    expect(h.view.workspaceTaskProgress?.getSnapshot()).toBeNull();
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() =>
      expect(h.view.workspaceTaskProgress?.getSnapshot()?.steps.slice(0, 2)).toEqual([
        { id: 'prepare', state: 'in-progress' },
        { id: 'scan', state: 'pending' },
      ]),
    );
    expect(fixture.source.reconcileEnabledSources).not.toHaveBeenCalled();
    prepare.resolve();
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledOnce());
    await vi.waitFor(() =>
      expect(h.view.workspaceTaskProgress?.getSnapshot()).toMatchObject({
        kind: 'rebuild',
        state: 'running',
        steps: [
          { id: 'prepare', state: 'done' },
          { id: 'scan', state: 'in-progress' },
          { id: 'content', state: 'pending' },
          { id: 'relations', state: 'pending' },
          { id: 'covers', state: 'pending' },
        ],
      }),
    );
    const closed = h.view.onClose();
    expect(h.view.workspaceTaskProgress?.getSnapshot()).toBeNull();
    scan.resolve();
    await closed;
    expect(h.view.workspaceTaskProgress?.getSnapshot()).toBeNull();
  } finally {
    prepare.resolve();
    scan.resolve();
    await h.runtime.dispose();
  }
});

it('does not skip Product drain when media session disposal rejects', async () => {
  const folder = await mkdtemp(join(tmpdir(), '1KU-media-failed-exit-'));
  const path = join(folder, 'image.png');
  await writeFile(path, 'fixture');
  const h = await startupHarness();
  const cause = new Error('TEST_MEDIA_EXIT_FAILED');
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledOnce());
    await h.view.loadLibraryCover(
      {
        reference: {
          itemId: 'image',
          sourceId: 'source',
          assetKind: 'IMAGE',
          availability: 'PRESENT',
          relativeLocator: 'image.png',
        },
        hostDisplay: { location: { kind: 'EXTERNAL', path, folder } },
      },
      null,
      new AbortController().signal,
    );
    fixture.disposePreview.mockRejectedValueOnce(cause);
    await expect(h.runtime.dispose()).rejects.toBe(cause);
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    await h.runtime.dispose().catch(() => undefined);
    await rm(folder, { recursive: true, force: true });
  }
});

it('registers and disables an unused plugin without reading Preferences or creating a Workspace session', async () => {
  const h = await startupHarness(true, false);
  expect(h.commands.has('open-1ku-workspace')).toBe(true);
  expect(h.runtime.openViewCount).toBe(0);
  expect(h.plugin.loadData).not.toHaveBeenCalled();
  expect(fixture.createSource).not.toHaveBeenCalled();
  expect(fixture.initializeProduct).not.toHaveBeenCalled();
  runtimeDiagnostics.setDebugOutputEnabled(true);
  runtimeDiagnostics.debug('unused registration fixture');
  expect(runtimeDiagnostics.countDebugOutput()).toBe(1);
  await h.runtime.dispose();
  await h.runtime.dispose();
  expect(runtimeDiagnostics.countDebugOutput()).toBe(0);
  expect(h.plugin.loadData).not.toHaveBeenCalled();
  expect(h.plugin.saveData).not.toHaveBeenCalled();
  expect(fixture.database.dispose).not.toHaveBeenCalled();
  await expect(h.runtime.openOrFocusWorkspace()).rejects.toThrow('1KU_RUNTIME_DISPOSED');
  expect(h.plugin.loadData).not.toHaveBeenCalled();
});

it('publishes Library updates and the last in-flight invalidation without waiting for a slow cover', async () => {
  const h = await startupHarness();
  let releaseList!: (value: number) => void;
  let releaseCover!: (value: number) => void;
  const listGate = new Promise<number>((resolve) => {
    releaseList = resolve;
  });
  const coverGate = new Promise<number>((resolve) => {
    releaseCover = resolve;
  });
  const stops: (() => void)[] = [];
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    const read = fixture.spaceOptions!.readCommittedState();
    await h.paint();
    await read;
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledOnce());
    const { LIBRARY_QUERY_KEY, LIBRARY_COVER_QUERY_KEY } =
      await import('@/features/library/query-keys');
    const client = getQueryClient();
    let calls = 0;
    const list = new QueryObserver(client, {
      queryKey: [...LIBRARY_QUERY_KEY, 'refresh-proof'],
      initialData: 0,
      staleTime: Infinity,
      queryFn: async () => (++calls === 1 ? listGate : calls),
    });
    const cover = new QueryObserver(client, {
      queryKey: [...LIBRARY_COVER_QUERY_KEY, 'refresh-proof'],
      initialData: 0,
      staleTime: Infinity,
      queryFn: () => coverGate,
    });
    let fastCoverCalls = 0;
    const fastCover = new QueryObserver(client, {
      queryKey: [...LIBRARY_COVER_QUERY_KEY, 'fast-cover'],
      initialData: 0,
      staleTime: Infinity,
      queryFn: async () => ++fastCoverCalls,
    });
    stops.push(
      list.subscribe(() => {}),
      cover.subscribe(() => {}),
      fastCover.subscribe(() => {}),
    );
    const cancel = vi.spyOn(client, 'cancelQueries');
    const sourceOptions = fixture.createSource.mock.calls[0]![0];
    sourceOptions.onSpaceUiSnapshotCommitted();
    await vi.waitFor(() => expect(calls).toBe(1));
    await vi.waitFor(() => expect(fastCover.getCurrentResult().data).toBe(1));
    sourceOptions.onSpaceUiSnapshotCommitted();
    releaseList(1);
    await vi.waitFor(() => expect(list.getCurrentResult().data).toBe(2));
    await vi.waitFor(() => expect(fastCover.getCurrentResult().data).toBe(2));
    expect(cover.getCurrentResult().isFetching).toBe(true);
    expect(cancel).not.toHaveBeenCalled();
    cancel.mockRestore();
  } finally {
    releaseList(1);
    releaseCover(1);
    for (const stop of stops) stop();
    await h.view.onClose();
    await h.runtime.dispose();
  }
});

it('waits last-View Product exit before fresh admission and clears only the old Query client', async () => {
  const { createSpaceUiRuntime } = await import('@/app/wiring/space-ui-runtime');
  const h = await startupHarness();
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    const read = fixture.spaceOptions!.readCommittedState();
    await h.paint();
    await read;
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledOnce());
    const oldClient = getQueryClient();
    oldClient.setQueryData(['non-library-family'], 'old data');
    await h.view.preferences.update((current: any) => ({
      ...current,
      layout: { ...current.layout, leftWidth: 444 },
    }));
    fixture.source.dispose.mockImplementationOnce(() => blocked);
    const closing = h.view.onClose();
    await vi.waitFor(() => expect(fixture.source.dispose).toHaveBeenCalledOnce());
    let reopened = false;
    const reopening = h.view.admit().then((status: string) => {
      reopened = true;
      return status;
    });
    await Promise.resolve();
    expect(reopened).toBe(false);
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled();
    expect(createSpaceUiRuntime).toHaveBeenCalledOnce();
    expect(oldClient.getQueryData(['non-library-family'])).toBe('old data');
    finish();
    await closing;
    expect(await reopening).toBe('HELD');
    const newClient = getQueryClient();
    expect(newClient).not.toBe(oldClient);
    newClient.setQueryData(['new-session'], 'new data');
    expect(oldClient.getQueryCache().getAll()).toHaveLength(0);
    expect(newClient.getQueryData(['new-session'])).toBe('new data');
    expect((await h.view.preferences.load()).layout.leftWidth).toBe(444);
    expect(fixture.release).toHaveBeenCalledOnce();
    expect(createSpaceUiRuntime).toHaveBeenCalledTimes(2);
    h.view.onOpen();
    const newRead = fixture.spaceOptions!.readCommittedState();
    await h.paint();
    await newRead;
    expect(fixture.createSource).toHaveBeenCalledTimes(2);
    await h.view.onClose();
  } finally {
    finish();
    await h.runtime.dispose();
  }
});

it('finishes last-View release when plugin disable overlaps its canonical close, without self-wait', async () => {
  const h = await startupHarness();
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    const read = fixture.spaceOptions!.readCommittedState();
    await h.paint();
    await read;
    fixture.source.dispose.mockImplementationOnce(() => blocked);
    const closing = h.view.onClose();
    // Native View's real onClose shares its pending Promise; reproduce that boundary
    // here while the separate Native View suite exercises its production implementation.
    vi.spyOn(h.nativeView as any, 'onClose').mockReturnValue(closing);
    await vi.waitFor(() => expect(fixture.source.dispose).toHaveBeenCalledOnce());
    const disabled = h.runtime.dispose();
    expect(await h.view.admit()).toBe('STARTUP_ERROR');
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled();
    finish();
    await Promise.all([closing, disabled]);
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
    await expect(h.view.preferences.load()).rejects.toThrow('PREFERENCE_REPOSITORY_DISPOSED');
  } finally {
    finish();
    await h.runtime.dispose();
  }
});

it('retires failed first preferences even while another Host consumer keeps the Host alive', async () => {
  const { FileSystemAdapter } = await import('obsidian');
  const { HostService } = await import('@/platform/obsidian/management/host.service');
  const cause = new Error('FIRST_PREFERENCE_READ_FAILED');
  const loadData = vi.fn().mockRejectedValueOnce(cause).mockResolvedValue(null);
  const host = new HostService(
    {
      manifest: { dir: '.obsidian/plugins/1KU' },
      app: {
        vault: { adapter: new FileSystemAdapter() },
        workspace: { on: vi.fn(), onLayoutReady: vi.fn() },
        metadataCache: { on: vi.fn() },
      },
      registerEvent: vi.fn(),
      loadData,
    } as any,
    () => false,
  );
  vi.spyOn(host.views, 'consumerCount', 'get').mockReturnValue(1);
  try {
    const [first, shared] = await Promise.all([host.getPreferences(), host.getPreferences()]);
    expect(shared).toBe(first);
    await expect(first.load()).rejects.toBe(cause);
    await expect(first.load()).rejects.toBe(cause);
    expect(first.getCommitted()).toBeUndefined();
    const retry = await host.getPreferences();
    expect(retry).not.toBe(first);
    const loaded = await retry.load();
    expect(retry.getCommitted()).toBe(loaded);
    expect(loadData).toHaveBeenCalledTimes(2);
  } finally {
    await host.close();
  }
});

it('keeps Preferences within the Session until its parent exit, while last-admission drain releases C04 without an unneeded DB', async () => {
  const h = await startupHarness();
  let finish!: () => void;
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  try {
    expect(await h.view.admit()).toBe('HELD');
    const preferences = h.view.preferences;
    fixture.disposeSpace.mockImplementationOnce(async () => {
      await blocked;
      await preferences.update((current: any) => ({
        ...current,
        layout: { ...current.layout, leftWidth: 555 },
      }));
    });
    const closing = h.view.onClose();
    await Promise.resolve();
    expect(fixture.release).not.toHaveBeenCalled();
    finish();
    await closing;
    expect((await preferences.load()).layout.leftWidth).toBe(555);
    expect(fixture.release).toHaveBeenCalledOnce();
    expect(fixture.createSource).not.toHaveBeenCalled();
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    expect(await h.view.admit()).toBe('HELD');
    expect(h.view.preferences).toBe(preferences);
    await h.view.onClose();
  } finally {
    finish();
    await h.runtime.dispose();
  }
});

it.each(['close', 'disable'] as const)(
  'settles offline scoped edits at last-View %s',
  async (exit) => {
    const h = await startupHarness();
    const online = onlineManager.isOnline();
    const focused = focusManager.isFocused();
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    fixture.mutateIkuKanban.mockImplementationOnce(async () => {
      await blocked;
      return { id: 'first', boardId: null };
    });
    try {
      expect(await h.view.admit()).toBe('HELD');
      h.view.onOpen();
      const client = getQueryClient();
      const options = {
        mutationFn: (name: string) =>
          h.view.kanban.mutate({
            type: 'checklist.create',
            cardId: 'card',
            name,
          }),
        scope: { id: '1ku-kanban-card:card' },
      };
      onlineManager.setOnline(false);
      const edits = Promise.allSettled([
        new MutationObserver(client, options).mutate('first'),
        new MutationObserver(client, options).mutate('second'),
      ]);
      await vi.waitFor(() => expect(fixture.mutateIkuKanban).toHaveBeenCalledOnce());
      focusManager.setFocused(false);
      const closing = h.view.onClose();
      await vi.waitFor(() =>
        expect(fixture.source.setObservationActive).toHaveBeenCalledWith(false),
      );
      let disabled: Promise<void> | undefined;
      if (exit === 'disable') {
        vi.spyOn(h.nativeView as any, 'onClose').mockReturnValue(closing);
        disabled = h.runtime.dispose();
      }
      expect(fixture.database.dispose).not.toHaveBeenCalled();
      unblock();
      const results = await edits;
      await Promise.all([closing, disabled]);
      expect(results.map(({ status }) => status)).toEqual([
        'fulfilled',
        exit === 'close' ? 'fulfilled' : 'rejected',
      ]);
      expect(fixture.mutateIkuKanban.mock.calls.map(([input]) => input)).toEqual([
        expect.objectContaining({ name: 'first' }),
        ...(exit === 'close' ? [expect.objectContaining({ name: 'second' })] : []),
      ]);
      expect(fixture.database.dispose).toHaveBeenCalledOnce();
    } finally {
      unblock();
      onlineManager.setOnline(online);
      focusManager.setFocused(focused);
      await h.runtime.dispose();
    }
  },
);

it('drains entered Host SQL on last-View close before releasing its DB and rejects the old publication', async () => {
  const h = await startupHarness();
  let finish!: (result: any) => void;
  const blocked = new Promise<any>((resolve) => {
    finish = resolve;
  });
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    const read = fixture.spaceOptions!.readCommittedState();
    await h.paint();
    await read;
    fixture.query.mockImplementationOnce(() => blocked);
    const pending = fixture.spaceOptions!.queryKnowledge({
      kind: 'ROWS',
      scope: { kind: 'GLOBAL' },
      limit: 1,
    });
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(fixture.query).toHaveBeenCalledOnce());
    const closing = h.view.onClose();
    await vi.waitFor(() => expect(fixture.disposeSpace).toHaveBeenCalledOnce());
    expect(fixture.source.dispose).not.toHaveBeenCalled();
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled();
    finish({ kind: 'ROWS', rows: [], hasMore: false });
    await cancelled;
    await closing;
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    finish({ kind: 'ROWS', rows: [], hasMore: false });
    await h.runtime.dispose();
  }
});

it('cleans shared dependencies on last-View failure and preserves the admission failure contract during that exit', async () => {
  const h = await startupHarness();
  let fail!: (cause: Error) => void;
  const blocked = new Promise<void>((_resolve, reject) => {
    fail = reject;
  });
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    const read = fixture.spaceOptions!.readCommittedState();
    await h.paint();
    await read;
    const oldClient = getQueryClient();
    oldClient.setQueryData(['old-session'], 'data');
    fixture.disposeSpace.mockImplementationOnce(() => blocked);
    const closing = h.view.onClose();
    const failed = expect(closing).rejects.toThrow('SPACE_EXIT_FAILED');
    await vi.waitFor(() => expect(fixture.disposeSpace).toHaveBeenCalledOnce());
    const reopening = h.view.admit();
    fail(new Error('SPACE_EXIT_FAILED'));
    await failed;
    expect(await reopening).toBe('STARTUP_ERROR');
    expect(h.runtime.openViewCount).toBe(0);
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
    expect(oldClient.getQueryCache().getAll()).toHaveLength(0);
    expect(await h.view.admit()).toBe('HELD');
    await h.view.onClose();
  } finally {
    fail(new Error('SPACE_EXIT_FAILED'));
    await h.runtime.dispose();
  }
});

it('releases the last View without waiting for the native folder dialog and keeps the dialog single-flight across reopen', async () => {
  let completeDialog!: (path: string | null) => void;
  const rawDialog = new Promise<string | null>((complete) => {
    completeDialog = complete;
  });
  fixture.pickProductTarget.mockReturnValueOnce(rawDialog);
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    const signal = new AbortController().signal;
    const first = fixture.spaceOptions!.pickLocalDirectory(signal);
    await vi.waitFor(() => expect(fixture.pickProductTarget).toHaveBeenCalledOnce());

    let closed = false;
    const closing = Promise.resolve(h.view.onClose()).then(() => {
      closed = true;
    });
    await vi.waitFor(() => expect(closed).toBe(true));
    await closing;
    expect(await first).toBeNull();
    expect(fixture.disposeSpace).toHaveBeenCalledOnce();
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();

    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    expect(await fixture.spaceOptions!.pickLocalDirectory(signal)).toBeNull();
    expect(fixture.pickProductTarget).toHaveBeenCalledOnce();
    completeDialog('/outside/late');
    await rawDialog;
    expect(await fixture.spaceOptions!.pickLocalDirectory(signal)).toBeNull();
    expect(fixture.pickProductTarget).toHaveBeenCalledTimes(2);
    await h.view.onClose();
  } finally {
    completeDialog(null);
    await h.runtime.dispose();
  }
});

it('keeps a healthy session when another View is admitted before terminal last-View fencing', async () => {
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    const read = fixture.spaceOptions!.readCommittedState();
    await h.paint();
    await read;
    const client = getQueryClient();
    const closing = h.view.onClose();
    expect(await h.view.admit()).toBe('HELD');
    await closing;
    expect(h.runtime.openViewCount).toBe(1);
    expect(fixture.disposeSpace).not.toHaveBeenCalled();
    expect(fixture.source.dispose).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled();
    expect(getQueryClient()).toBe(client);
    h.view.onOpen();
    await h.paint();
    await h.view.onClose();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    await h.runtime.dispose();
  }
});

it('closes the last View during layout-blocked initialization without waiting for layout-ready', async () => {
  const h = await startupHarness(false);
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    const read = fixture.spaceOptions!.readCommittedState();
    const cancelled = expect(read).rejects.toMatchObject({ name: 'AbortError' });
    await h.paint();
    expect(h.layoutCallbacks.length).toBeGreaterThan(0);
    await h.view.onClose();
    await cancelled;
    expect(fixture.createSource).not.toHaveBeenCalled();
    expect(fixture.release).toHaveBeenCalledOnce();
    h.plugin.app.workspace.layoutReady = true;
    h.layoutCallbacks.forEach((callback) => callback());
    await Promise.resolve();
    expect(fixture.createSource).not.toHaveBeenCalled();
    expect(await h.view.admit()).toBe('HELD');
    await h.view.onClose();
  } finally {
    await h.runtime.dispose();
  }
});

it('drains direct UI preference writes before DB/C04 exit and clears the whole captured Query instance', async () => {
  const h = await startupHarness();
  let release!: () => void;
  const writing = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledOnce());
    await h.view.preferences.load();
    await h.view.preferences.whenIdle();
    const client = getQueryClient();
    client.setQueryData(['non-library-family'], 'old data');
    client.getMutationCache().build(client, { mutationFn: async () => {} });
    const clear = vi.spyOn(client, 'clear');
    const persist = UserRepository.prototype.set;
    const saving = vi
      .spyOn(UserRepository.prototype, 'set')
      .mockImplementationOnce(async function (this: UserRepository, key, value) {
        await writing;
        return persist.call(this, key, value);
      });
    const write = h.view.preferences.update((current: any) => ({
      ...current,
      layout: { ...current.layout, leftWidth: 444 },
    }));
    await vi.waitFor(() => expect(saving).toHaveBeenCalledOnce());
    const closing = h.runtime.dispose();
    expect(h.runtime.dispose()).toBe(closing);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(client.getQueryData(['non-library-family'])).toBe('old data');
    release();
    expect((await write).layout.leftWidth).toBe(444);
    await closing;
    expect(clear).toHaveBeenCalledOnce();
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    await expect(h.view.preferences.load()).rejects.toThrow('PREFERENCE_REPOSITORY_DISPOSED');
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    release();
    await h.runtime.dispose();
  }
});

it('keeps Preferences admitted for a legal Space UI continuation before its terminal exit', async () => {
  const h = await startupHarness();
  let release!: () => void;
  const work = new Promise<void>((resolve) => {
    release = resolve;
  });
  fixture.disposeSpace.mockImplementationOnce(async () => {
    await work;
    await h.view.preferences.update((current: any) => ({
      ...current,
      layout: { ...current.layout, leftWidth: 555 },
    }));
  });
  try {
    expect(await h.view.admit()).toBe('HELD');
    const closing = h.runtime.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.release).not.toHaveBeenCalled();
    release();
    await closing;
    const { DatabaseSync } = await import('node:sqlite');
    const saved = new DatabaseSync(join(preferenceFixture.directory, 'preferences.sqlite'));
    try {
      const row = saved
        .prepare('SELECT value FROM user_metadata WHERE key = ?')
        .get('1ku.app-preferences');
      expect(JSON.parse(String(row!.value))).toMatchObject({ layout: { leftWidth: 555 } });
    } finally {
      saved.close();
    }
    expect(h.plugin.saveData).not.toHaveBeenCalled();
    await expect(h.view.preferences.load()).rejects.toThrow('PREFERENCE_REPOSITORY_DISPOSED');
  } finally {
    release();
    await h.runtime.dispose();
  }
});

it('awaits the canonical native View close even when native leaf detach has no completion promise', async () => {
  const h = await startupHarness();
  let release!: () => void;
  const closingView = new Promise<void>((resolve) => {
    release = resolve;
  });
  const nativeView = h.nativeView as unknown as { onClose(): Promise<void> };
  const close = nativeView.onClose.bind(nativeView);
  vi.spyOn(nativeView, 'onClose').mockImplementationOnce(async () => {
    await closingView;
    await close();
  });
  try {
    expect(await h.view.admit()).toBe('HELD');
    const client = getQueryClient();
    const clear = vi.spyOn(client, 'clear');
    const closing = h.runtime.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(clear).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled();
    release();
    await closing;
    expect(clear).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    release();
    await h.runtime.dispose();
  }
});

it('finishes the parent exit when a native View close throws synchronously', async () => {
  const h = await startupHarness();
  const failure = new Error('TEST_NATIVE_CLOSE_FAILED');
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledOnce());
    const client = getQueryClient();
    const clear = vi.spyOn(client, 'clear');
    vi.spyOn(h.nativeView as any, 'onClose').mockImplementation(() => {
      throw failure;
    });
    const closing = h.runtime.dispose();
    expect(h.runtime.dispose()).toBe(closing);
    await expect(closing).rejects.toBe(failure);
    expect(fixture.disposeSpace).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledOnce();
    await expect(h.view.preferences.load()).rejects.toThrow('PREFERENCE_REPOSITORY_DISPOSED');
  } finally {
    await h.runtime.dispose().catch(() => undefined);
  }
});

it('releases the last View session after a synchronous tree stop failure and admits a fresh generation', async () => {
  const h = await startupHarness();
  const failure = new Error('TEST_TREE_STOP_FAILED');
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledOnce());
    fixture.tree.stop.mockImplementationOnce(() => {
      throw failure;
    });
    await expect(h.view.onClose()).rejects.toBe(failure);
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
    expect(await h.view.admit()).toBe('HELD');
    await h.view.onClose();
    expect(fixture.release).toHaveBeenCalledTimes(2);
  } finally {
    await h.runtime.dispose().catch(() => undefined);
  }
});

it('finishes plugin exit when unregistering observation or disposing the tree throws', async () => {
  for (const phase of ['observation', 'tree'] as const) {
    const h = await startupHarness();
    const failure = new Error(`TEST_${phase}_EXIT_FAILED`);
    try {
      expect(await h.view.admit()).toBe('HELD');
      h.view.onOpen();
      await h.paint();
      await vi.waitFor(() => expect(fixture.tree.start).toHaveBeenCalled());
      if (phase === 'observation')
        h.plugin.app.metadataCache.offref.mockImplementationOnce(() => {
          throw failure;
        });
      else
        fixture.tree.dispose.mockImplementationOnce(() => {
          throw failure;
        });
      await expect(h.runtime.dispose()).rejects.toBe(failure);
      expect(fixture.database.dispose).toHaveBeenCalledTimes(phase === 'observation' ? 1 : 2);
      expect(fixture.release).toHaveBeenCalledTimes(phase === 'observation' ? 1 : 2);
    } finally {
      await h.runtime.dispose().catch(() => undefined);
    }
  }
});

it('awaits the Space UI complete-operation exit before disposing Product, Main and C04', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  fixture.disposeSpace.mockImplementationOnce(() => blocked);
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledOnce());
    const closing = h.runtime.dispose();
    expect(h.runtime.dispose()).toBe(closing);
    expect(fixture.disposeSpace).toHaveBeenCalledOnce();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.source.dispose).not.toHaveBeenCalled();
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled();
    release();
    await closing;
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    release();
    await h.runtime.dispose();
  }
});

it('preserves Space UI cleanup failure after completing Product, DB and C04 cleanup', async () => {
  let reject!: (cause: unknown) => void;
  const blocked = new Promise<void>((_resolve, no) => {
    reject = no;
  });
  fixture.disposeSpace.mockImplementationOnce(() => blocked);
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledOnce());
    const closing = h.runtime.dispose();
    const failure = new Error('Space cleanup failed');
    const rejected = expect(closing).rejects.toBe(failure);
    reject(failure);
    await rejected;
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    reject(new Error('fixture finished'));
    await h.runtime.dispose().catch(() => undefined);
  }
});

it('passes an indexed short-name PDF to the cold note-cover reader', async () => {
  const folder = await mkdtemp(join(tmpdir(), '1KU-pdf-short-cover-'));
  const path = join(folder, 'manual.pdf');
  const noteFolder = join(folder, 'notes');
  await writeFile(path, 'PDF qualification fixture');
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    const ref = {
      itemId: createItemId(),
      sourceId: createSourceId(),
      assetKind: 'OTHER_FILE',
      availability: 'PRESENT',
      relativeLocator: 'manual.pdf',
    } as const;
    fixture.readLocalLinkCandidates.mockResolvedValueOnce([{ ...ref, target: 'manual.pdf' }]);
    fixture.source.readItemDisplayLocations.mockResolvedValueOnce([
      { itemId: ref.itemId, location: { kind: 'EXTERNAL', path, folder } },
    ]);
    const result = await h.view.loadLibraryCover(
      {
        reference: {
          ...ref,
          itemId: createItemId(),
          assetKind: 'MARKDOWN',
          relativeLocator: 'note.md',
        },
        hostDisplay: {
          location: { kind: 'EXTERNAL', path: join(noteFolder, 'note.md'), folder: noteFolder },
        },
        display: { coverCandidates: { status: 'READY', properties: ['manual.pdf'], body: [] } },
      },
      null,
      new AbortController().signal,
      undefined,
      'read',
    );
    expect(result).toMatchObject({ source: { path }, pendingPreparation: { kind: 'local' } });
    expect(fixture.source.readItemDisplayLocations).toHaveBeenCalledWith(
      [expect.objectContaining({ itemId: ref.itemId })],
      true,
    );
  } finally {
    await h.runtime.dispose();
    await rm(folder, { recursive: true, force: true });
  }
});

it('drains accepted cover IO before Product and exits D03 after Query but before Main release', async () => {
  const { createImagePreviewSession } = await import('@/sources/media');
  const folder = await mkdtemp(join(tmpdir(), '1KU-host-media-exit-'));
  const path = join(folder, 'image.png');
  await writeFile(path, 'physical qualification fixture');
  let finishPreview!: () => void;
  const blockedPreview = new Promise<void>((resolve) => {
    finishPreview = resolve;
  });
  let finishExit!: () => void;
  const blockedExit = new Promise<void>((resolve) => {
    finishExit = resolve;
  });
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledOnce());
    expect(createImagePreviewSession).not.toHaveBeenCalled();
    fixture.readCover.mockImplementationOnce(async () => {
      await blockedPreview;
      return { status: 'unavailable', reason: 'host-decode-unavailable' };
    });
    fixture.disposePreview.mockImplementationOnce(() => blockedExit);
    const cover = h.view
      .loadLibraryCover(
        {
          reference: {
            itemId: 'image',
            sourceId: 'source',
            assetKind: 'IMAGE',
            availability: 'PRESENT',
            relativeLocator: 'image.png',
          },
          hostDisplay: { location: { kind: 'EXTERNAL', path, folder } },
        },
        null,
        new AbortController().signal,
      )
      .catch(() => null);
    await vi.waitFor(() => expect(fixture.readCover).toHaveBeenCalledOnce());
    expect(fixture.preview).not.toHaveBeenCalled();
    const client = getQueryClient();
    client.setQueryData(['media-exit-witness'], 'must clear before retirement');
    const closing = h.runtime.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.disposePreview).not.toHaveBeenCalled();
    expect(fixture.source.dispose).not.toHaveBeenCalled();
    finishPreview();
    await cover;
    await vi.waitFor(() => expect(fixture.disposePreview).toHaveBeenCalledOnce());
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(fixture.release).not.toHaveBeenCalled();
    finishExit();
    await closing;
    expect(fixture.source.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
    expect(createImagePreviewSession).toHaveBeenCalledOnce();
  } finally {
    finishPreview();
    finishExit();
    await h.runtime.dispose();
    await rm(folder, { recursive: true, force: true });
  }
});

it('waits for an accepted SQL read to really settle before releasing its database and lease', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledOnce());
    fixture.query.mockImplementationOnce(async () => {
      await blocked;
      return { kind: 'ROWS', rows: [], hasMore: false };
    });
    const read = h.view.queryKnowledge({ kind: 'ROWS', scope: { kind: 'GLOBAL' }, limit: 1 }).then(
      () => 'published',
      () => 'cancelled',
    );
    await vi.waitFor(() => expect(fixture.query).toHaveBeenCalledOnce());
    const closing = h.runtime.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled();
    await expect(
      h.view.queryKnowledge({ kind: 'ROWS', scope: { kind: 'GLOBAL' }, limit: 1 }),
    ).rejects.toThrow('1KU_RUNTIME_DISPOSED');
    expect(fixture.query).toHaveBeenCalledOnce();
    release();
    expect(await read).toBe('cancelled');
    await closing;
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    release();
    await h.runtime.dispose();
  }
});

it('finishes an already-started regular backup before releasing Main', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  fixture.database.regularBackup.mockImplementationOnce(async () => {
    await blocked;
    return { status: 'SKIPPED' };
  });
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.backupIdleObservers.size).toBe(1));
    [...fixture.backupIdleObservers][0]!('ELIGIBLE');
    await vi.waitFor(() => expect(fixture.database.regularBackup).toHaveBeenCalledOnce());
    fixture.source.dispose.mockImplementationOnce(async () => {
      await fixture.createSource.mock.calls[0]![0].beforeWriterLeaseRelease();
    });
    const closing = h.runtime.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled();
    release();
    await closing;
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    release();
    await h.runtime.dispose();
  }
});

it('defers idle backup until initial source preparation completes', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  fixture.source.reconcileEnabledSources.mockImplementationOnce(() => blocked);
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledOnce());
    const idle = [...fixture.backupIdleObservers][0]!;
    idle('ELIGIBLE');
    expect(fixture.database.regularBackup).not.toHaveBeenCalled();
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    idle('ELIGIBLE');
    await vi.waitFor(() => expect(fixture.database.regularBackup).toHaveBeenCalledOnce());
  } finally {
    release();
    await h.runtime.dispose();
  }
});

it.each(['main'] as const)(
  'continues Session dependency exit after %s unregistration fails, without closing DB before Search',
  async (kind) => {
    const cause = new Error(`TEST_${kind}_UNREGISTER_FAILED`);
    const unregister = {
      connect: fixture.unregisterConnect,
      derived: fixture.unregisterDerived,
      main: fixture.unregisterMain,
    }[kind];
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const h = await startupHarness();
    try {
      expect(await h.view.admit()).toBe('HELD');
      h.view.onOpen();
      await h.paint();
      await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledOnce());
      await h.view.knowledgeSearch(
        { domain: 'kanban', query: '#1', mode: 'DEFAULT', limit: 50 },
        new AbortController().signal,
      );
      unregister.mockImplementationOnce(() => {
        throw cause;
      });
      fixture.search.dispose.mockImplementationOnce(() => pending);
      fixture.source.dispose.mockImplementationOnce(async () => {
        await fixture.createSource.mock.calls[0]![0].beforeWriterLeaseRelease();
      });
      const closing = h.runtime.dispose();
      const result = closing.catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fixture.search.dispose).toHaveBeenCalledOnce();
      expect(fixture.database.dispose).not.toHaveBeenCalled();
      expect(fixture.release).not.toHaveBeenCalled();
      finish();
      expect(await result).toBe(cause);
      expect(fixture.unregisterConnect).not.toHaveBeenCalled();
      expect(fixture.unregisterDerived).not.toHaveBeenCalled();
      expect(fixture.unregisterMain).toHaveBeenCalledOnce();
      expect(fixture.database.dispose).toHaveBeenCalledOnce();
      expect(fixture.release).toHaveBeenCalledOnce();
      expect(h.runtime.dispose()).toBe(closing);
    } finally {
      finish();
      await h.runtime.dispose().catch(() => undefined);
      fixture.search.dispose.mockReset().mockResolvedValue(undefined);
    }
  },
);

it('cancels a pending native layout gate without creating a runtime from its late callback', async () => {
  const h = await startupHarness(false);
  const initialLayoutCallbacks = h.layoutCallbacks.length;
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() =>
      expect(h.layoutCallbacks.length).toBeGreaterThan(initialLayoutCallbacks),
    );
    await h.runtime.dispose();
    expect(fixture.initializeProduct).not.toHaveBeenCalled();
    expect(fixture.createSource).not.toHaveBeenCalled();
    expect(fixture.release).toHaveBeenCalledOnce();
    for (const callback of h.layoutCallbacks) callback();
    await Promise.resolve();
    expect(fixture.tree.start).not.toHaveBeenCalled();
    expect(fixture.createSource).not.toHaveBeenCalled();
  } finally {
    await h.runtime.dispose();
  }
});

it('waits for native admission IO and rejects its late continuation before C04 acquisition', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  fixture.realpath.mockImplementationOnce(async (path) => {
    await blocked;
    return path;
  });
  const h = await startupHarness();
  try {
    const admission = h.view.admit();
    await vi.waitFor(() => expect(fixture.realpath).toHaveBeenCalledOnce());
    let closed = false;
    const closing = h.runtime.dispose().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closed).toBe(false);
    release();
    expect(await admission).toBe('STARTUP_ERROR');
    await closing;
    expect(fixture.release).not.toHaveBeenCalled();
    expect(fixture.createSource).not.toHaveBeenCalled();
    expect(getQueryClient).not.toHaveBeenCalled();
  } finally {
    release();
    await h.runtime.dispose();
  }
});

it('keeps the existing Space UI facade usable after a fault-recovery generation cut', async () => {
  fixture.createSource.mockRejectedValueOnce(new Error('fixture startup failure'));
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    const shared = fixture.spaceOptions!;
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(h.view.isRestartRequired()).toBe(true));
    await h.runtime.openOrFocusWorkspace();
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await expect(shared.readCommittedState()).resolves.toBeDefined();
    expect(fixture.createSource).toHaveBeenCalledTimes(2);
  } finally {
    await h.runtime.dispose();
  }
});

const previewFamilies = ({ queryKey }: { queryKey: readonly unknown[] }) =>
  typeof queryKey[0] === 'string' &&
  (queryKey[0].startsWith('body-web-') || queryKey[0] === 'site-icon');

it('drains a real web preview request before closing Main on a fault reopen', async () => {
  const url = 'https://example.com/preview-before-reopen';
  const result = { title: 'Cancelled preview', cover: null, faviconUrl: null };
  let finish!: () => void;
  const blocked = new Promise<typeof result>((resolve) => {
    finish = () => resolve(result);
  });
  const fetch = vi
    .spyOn(await import('@/platform/obsidian/kanban-link-preview'), 'fetchKanbanLinkPreview')
    .mockReturnValue(blocked);
  const request = fixture.database.request;
  const spy = vi.spyOn(fixture.database, 'request').mockImplementation((operation, payload) => {
    if (operation !== 'webpreviews.operation') return request(operation, payload);
    const { action } = (payload as { request: { action: string } }).request;
    if (action === 'read') return Promise.resolve([]);
    if (action === 'recover') return Promise.resolve(false);
    throw new Error(`Unexpected preview operation: ${action}`);
  });
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledOnce());
    const client = getQueryClient();
    const cache = client.getQueryCache();
    const publish = vi.fn();
    const preparing = h.view.kanban
      .prepareBodyWebPreviews([url], publish, new AbortController().signal)
      .catch(() => undefined);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(cache.findAll({ predicate: previewFamilies }).length).toBeGreaterThan(0);

    fixture.restartPlugin.mockRejectedValueOnce(new Error('fixture restart failure'));
    fixture.mainCorruption!();
    h.view.databaseLifecycleInteraction.startRecovery();
    await vi.waitFor(() => expect(h.view.isRestartRequired()).toBe(true));
    const reopening = h.runtime.openOrFocusWorkspace();
    await vi.waitFor(() => expect(fetch.mock.calls[0]?.[1].aborted).toBe(true));
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    finish();
    await preparing;
    await reopening;
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(cache.findAll({ predicate: previewFamilies })).toEqual([]));
    expect(getQueryClient()).toBe(client);
  } finally {
    finish();
    await h.runtime.dispose();
    spy.mockRestore();
    fetch.mockRestore();
  }
});

it('resumes Source and Search only after recovery acknowledgement, using the recovered maintenance connection', async () => {
  let releaseSources!: () => void;
  const pendingSources = new Promise<void>((resolve) => {
    releaseSources = resolve;
  });
  fixture.source.reconcileEnabledSources.mockImplementationOnce(async () => {
    await pendingSources;
  });
  fixture.initializeProduct.mockImplementationOnce(async () => {
    throw Object.assign(new Error('accepted recovery'), {
      code: 'DATABASE_OPEN_RECOVERY_REQUIRED',
    });
  });
  fixture.database.recoverMainDatabase.mockImplementationOnce(async (admit: any) => {
    await admit(fixture.database);
    return { status: 'RECOVERED' as const };
  });
  const h = await startupHarness();
  const states: string[] = [];
  const unregister = h.view.databaseLifecycleInteraction.registerPresenter(
    (snapshot: { state: string }) => {
      states.push(snapshot.state);
    },
  );
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(states).toContain('SUCCESS'));
    expect(fixture.createSource).not.toHaveBeenCalled();
    expect(fixture.search.initialize).not.toHaveBeenCalled();
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    h.view.databaseLifecycleInteraction.acknowledge();
    await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledOnce());
    // Ordinary Source reconciliation continues after recovery admission; it does not hold Search/UI.
    expect(fixture.search.initialize).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(states.at(-1)).toBe('IDLE'));
    releaseSources();
    await vi.waitFor(() => expect(states.at(-1)).toBe('IDLE'));
    expect(fixture.database.acknowledgeMainRecovery).toHaveBeenCalledOnce();
    expect(fixture.search.initialize).not.toHaveBeenCalled();
  } finally {
    releaseSources();
    unregister();
    await h.runtime.dispose();
  }
});

it.each(['restart', 'user-disable'] as const)(
  'persists acceptance before %s and never repairs a newly confirmed corruption in the old generation',
  async (mode) => {
    let persist!: () => void;
    const pending = new Promise<void>((resolve) => {
      persist = resolve;
    });
    fixture.database.prepareMainRecoveryRestart.mockImplementationOnce(async () => {
      await pending;
    });
    fixture.initializeProduct.mockImplementationOnce(async () => {
      fixture.mainCorruption!();
      throw Object.assign(new Error('corrupt'), { code: 'DATABASE_MAIN_CORRUPTION_CONFIRMED' });
    });
    const h = await startupHarness();
    const states: string[] = [];
    const unregister = h.view.databaseLifecycleInteraction.registerPresenter(
      (snapshot: { state: string }) => states.push(snapshot.state),
    );
    fixture.restartPlugin.mockImplementationOnce(async () => {
      await h.runtime.dispose();
    });
    try {
      await h.view.admit();
      h.view.onOpen();
      await h.paint();
      await vi.waitFor(() => expect(states).toContain('DECISION'));
      h.view.databaseLifecycleInteraction.startRecovery();
      await vi.waitFor(() =>
        expect(fixture.database.prepareMainRecoveryRestart).toHaveBeenCalledWith(true),
      );
      expect(fixture.restartPlugin).not.toHaveBeenCalled();
      const closing = mode === 'user-disable' ? h.runtime.dispose() : undefined;
      persist();
      if (closing) {
        await closing;
        expect(fixture.restartPlugin).not.toHaveBeenCalled();
      } else await vi.waitFor(() => expect(fixture.restartPlugin).toHaveBeenCalledOnce());
      await h.runtime.dispose();
      expect(fixture.database.recoverMainDatabase).not.toHaveBeenCalled();
      expect(fixture.database.dispose).toHaveBeenCalledOnce();
      expect(fixture.release).toHaveBeenCalledOnce();
    } finally {
      persist();
      unregister();
      await h.runtime.dispose();
    }
  },
);

it('settles a startup recovery decision on shutdown without requiring a UI answer', async () => {
  fixture.initializeProduct.mockImplementationOnce(async () => {
    fixture.mainCorruption!();
    throw Object.assign(new Error('corrupt'), { code: 'DATABASE_MAIN_CORRUPTION_CONFIRMED' });
  });
  const h = await startupHarness();
  const states: string[] = [];
  const unregister = h.view.databaseLifecycleInteraction.registerPresenter(
    (snapshot: { state: string }) => {
      states.push(snapshot.state);
    },
  );
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(states).toContain('DECISION'));
    await h.runtime.dispose();
    expect(fixture.database.recoverMainDatabase).not.toHaveBeenCalled();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
    expect(fixture.createSource).not.toHaveBeenCalled();
  } finally {
    unregister();
    await h.runtime.dispose();
  }
});

it.each(['marker', 'restart'] as const)(
  'settles startup and presents the original failure after %s rejection',
  async (point) => {
    const cause = Object.assign(new Error('fixture permission failure'), { code: 'EACCES' });
    if (point === 'marker')
      fixture.database.prepareMainRecoveryRestart.mockRejectedValueOnce(cause);
    else fixture.restartPlugin.mockRejectedValueOnce(cause);
    fixture.initializeProduct.mockImplementationOnce(async () => {
      fixture.mainCorruption!();
      throw Object.assign(new Error('corrupt'), { code: 'DATABASE_MAIN_CORRUPTION_CONFIRMED' });
    });
    const h = await startupHarness();
    const states: any[] = [];
    const stop = h.view.databaseLifecycleInteraction.registerPresenter((snapshot: any) =>
      states.push(snapshot),
    );
    try {
      expect(await h.view.admit()).toBe('HELD');
      h.view.onOpen();
      await h.paint();
      await vi.waitFor(() => expect(states.at(-1)?.state).toBe('DECISION'));
      h.view.databaseLifecycleInteraction.startRecovery();
      await vi.waitFor(() =>
        expect(states.at(-1)).toMatchObject({ state: 'FAILURE', result: { reason: 'PERMISSION' } }),
      );
      await vi.waitFor(() => expect(fixture.database.dispose).toHaveBeenCalledOnce());
      h.view.databaseLifecycleInteraction.acknowledge();
      expect(states.at(-1)?.state).toBe('IDLE');
      expect(fixture.createSource).not.toHaveBeenCalled();
      expect(await h.view.admit()).toBe('RESTART_REQUIRED');
    } finally {
      stop();
      await h.runtime.dispose();
    }
  },
);

it('drains an accepted recovery before closing Main even when its startup presenter has exited', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  fixture.initializeProduct.mockImplementationOnce(async () => {
    throw Object.assign(new Error('accepted recovery'), {
      code: 'DATABASE_OPEN_RECOVERY_REQUIRED',
    });
  });
  fixture.database.recoverMainDatabase.mockImplementationOnce(async () => {
    await blocked;
    return { status: 'RECOVERED' };
  });
  const h = await startupHarness();
  const states: string[] = [];
  const unregister = h.view.databaseLifecycleInteraction.registerPresenter(
    (snapshot: { state: string }) => {
      states.push(snapshot.state);
    },
  );
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.database.recoverMainDatabase).toHaveBeenCalledOnce());
    const closing = h.runtime.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fixture.database.dispose).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled();
    release();
    await closing;
    expect(states).not.toContain('SUCCESS');
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
    expect(fixture.createSource).not.toHaveBeenCalled();
  } finally {
    unregister();
    release();
    await h.runtime.dispose();
  }
});

it('quiesces Search on generation abort before awaiting startup catch-up, then disposes it in Product cleanup', async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  fixture.source.reconcileEnabledSources.mockImplementationOnce(() => blocked);
  fixture.search.quiesce.mockImplementation(() => {
    fixture.events.push('search-quiesce');
    release();
    return Promise.resolve();
  });
  fixture.search.dispose.mockImplementationOnce(async () => {
    fixture.events.push('search-dispose');
  });
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.source.reconcileEnabledSources).toHaveBeenCalledOnce());
    await h.view.knowledgeSearch(
      { domain: 'kanban', query: '#1', mode: 'DEFAULT', limit: 50 },
      new AbortController().signal,
    );
    fixture.source.dispose.mockImplementationOnce(async () => {
      fixture.events.push('product-drain');
      await fixture.createSource.mock.calls[0]![0].beforeWriterLeaseRelease();
    });
    await h.runtime.dispose();
    expect(fixture.events.indexOf('search-quiesce')).toBeLessThan(
      fixture.events.indexOf('product-drain'),
    );
    expect(fixture.events.indexOf('product-drain')).toBeLessThan(
      fixture.events.indexOf('search-dispose'),
    );
    expect(fixture.search.dispose).toHaveBeenCalledOnce();
    expect(fixture.database.dispose).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    release();
    fixture.search.quiesce.mockImplementation(async () => {});
    await h.runtime.dispose();
  }
});

it('does not request Query or Space UI during registration or unused-plugin disposal, then shares them after View admission', async () => {
  const { createSpaceUiRuntime } = await import('@/app/wiring/space-ui-runtime');
  const { createVaultFolderTreeReader } =
    await import('@/platform/obsidian/product-source-platform-capabilities');
  for (let i = 0; i < 2; i++) {
    const unused = await startupHarness();
    expect(getQueryClient).not.toHaveBeenCalled();
    expect(createSpaceUiRuntime).not.toHaveBeenCalled();
    expect(createVaultFolderTreeReader).not.toHaveBeenCalled();
    await unused.runtime.dispose();
    expect(getQueryClient).not.toHaveBeenCalled();
    expect(createSpaceUiRuntime).not.toHaveBeenCalled();
  }
  const active = await startupHarness();
  try {
    expect(getQueryClient).not.toHaveBeenCalled();
    expect(await active.view.admit()).toBe('HELD');
    expect(getQueryClient).toHaveBeenCalledOnce();
    expect(createSpaceUiRuntime).toHaveBeenCalledOnce();
    const capability = active.view.spaceUi;
    expect(active.view.spaceUi).toBe(capability);
    expect(createSpaceUiRuntime).toHaveBeenCalledOnce();
    await active.view.onClose();
    expect(await active.view.admit()).toBe('HELD');
    expect(active.view.spaceUi).not.toBe(capability);
    expect(getQueryClient).toHaveBeenCalledTimes(2);
    expect(createSpaceUiRuntime).toHaveBeenCalledTimes(2);
    await active.view.onClose();
  } finally {
    await active.runtime.dispose();
  }
});

it('registers product commands and the inert diagnostic export command; manual probes remain explicit', async () => {
  const { runtime, commands, plugin } = await startupHarness(true, false);
  try {
    const productCommands = [
      'open-1ku-workspace',
      'open-knowledge-search',
      'restore-markdown-properties',
      'diagnostics-stop-export',
    ];
    expect([...commands.keys()]).toEqual(productCommands);
    expect(fixture.mediaProbeLoads).toBe(0);
    const { createHostProbes } = await import('../../tools/diagnostics/obsidian/host-probes');
    const probes = createHostProbes(plugin as unknown as import('obsidian').Plugin);
    expect(probes.list().map((probe) => probe.id)).toContain('probe-e04-search-match-locator');
    expect(probes.list().some((probe) => probe.id.startsWith('probe-e02-knowledge-search'))).toBe(
      false,
    );
    expect([...commands.keys()]).toEqual(productCommands);
    expect(fixture.mediaProbeLoads).toBe(0);
    await probes.run('probe-d03-media-foundation');
    expect(fixture.mediaProbeLoads).toBe(1);
    expect(fixture.runMediaProbe).toHaveBeenCalledTimes(1);
    await probes.run('probe-d03-media-foundation');
    expect(fixture.mediaProbeLoads).toBe(1);
    expect(fixture.runMediaProbe).toHaveBeenCalledTimes(2);
    expect(plugin.loadData).not.toHaveBeenCalled();
    expect(fixture.initializeProduct).not.toHaveBeenCalled();
    expect(fixture.createSource).not.toHaveBeenCalled();
  } finally {
    await runtime.dispose();
  }
});

async function bootstrapTransport() {
  const actual = await vi.importActual<
    typeof import('@/data/knowledge/portable/portable-knowledge-runtime')
  >('@/data/knowledge/portable/portable-knowledge-runtime');
  await actual.initializePortableKnowledgeRuntime('test');
  const { stageC01Activation } =
    await import('@/data/knowledge/portable/product-source-c01-runtime');
  const { createLibraryId } = await import('@/core/knowledge/library-id');
  const { createContentSpaceId } = await import('@/core/knowledge/product-model');
  fixture.libraryId = createLibraryId();
  const writerId = crypto.randomUUID();
  const spaceId = createContentSpaceId();
  const staged = stageC01Activation([], writerId, [
    { kind: 'CREATE_SPACE', spaceId, name: 'From A' },
  ]);
  const artifacts = staged.exactOutboxArtifacts.map((publication) => ({
    version: 4 as const,
    writerId,
    hash: publication.artifactHash,
    bytes: Uint8Array.from(publication.artifactBytes),
  }));
  fixture.identityMode = 'EXISTING';
  fixture.transport = {
    writerId,
    readC01ActivationWitness: vi.fn(async () => true),
    observeTransportUpdateArtifacts: vi.fn(async () => ({
      origin: 'TRANSPORT' as const,
      artifacts,
      failures: [],
    })),
    readLocalUpdateObservation: vi.fn(async () => {
      throw new Error('OLD_DONOR_MUST_NOT_BE_READ');
    }),
    publishC01Artifact: vi.fn(async () => {}),
  };
  return spaceId;
}

it.each(['empty', 'valid-full'] as const)(
  'continues an accepted new-Main recovery through real Product/C01 and allows new business writes (%s)',
  async (transportMode) => {
    const oldSpaceId = await bootstrapTransport();
    fixture.recoveryPending = true;
    if (transportMode === 'empty') {
      vi.mocked(fixture.transport!.readC01ActivationWitness).mockResolvedValue(false);
      vi.mocked(fixture.transport!.observeTransportUpdateArtifacts).mockResolvedValue({
        origin: 'TRANSPORT',
        artifacts: [],
        failures: [],
      });
      vi.mocked(fixture.transport!.readLocalUpdateObservation).mockResolvedValue({
        origin: 'HOST_LOCAL',
        artifacts: [],
        failures: [],
      });
    }
    const { DatabaseSync } = await import('node:sqlite');
    const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
    fixture.realMain = new DatabaseSync(':memory:');
    configureDatabase(fixture.realMain);
    const maintenance = vi
      .spyOn(fixture.database, 'withMaintenance')
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error('accepted recovery'), {
          code: 'DATABASE_OPEN_RECOVERY_REQUIRED',
        });
      });
    fixture.database.recoverMainDatabase.mockImplementationOnce(async (admit: any) => {
      const result = {
        status: 'RECOVERED' as const,
        source: 'NEW_EMPTY' as const,
        reason: 'NO_BACKUP' as const,
      };
      await admit(fixture.database, result);
      expect(fixture.realMain!.prepare('SELECT * FROM c01_state').all()).toHaveLength(1);
      return result;
    });
    const h = await startupHarness();
    const states: string[] = [];
    const unregister = h.view.databaseLifecycleInteraction.registerPresenter(
      (snapshot: { state: string }) => states.push(snapshot.state),
    );
    try {
      expect(await h.view.admit()).toBe('HELD');
      expect(fixture.transport!.readC01ActivationWitness).not.toHaveBeenCalled();
      h.view.onOpen();
      const read = fixture.spaceOptions!.readCommittedState();
      await h.paint();
      await vi.waitFor(() => expect(states.at(-1)).toBe('SUCCESS'));
      expect(fixture.createSource).not.toHaveBeenCalled();
      h.view.databaseLifecycleInteraction.acknowledge();
      await read;
      await vi.waitFor(() => expect(states.at(-1)).toBe('IDLE'));
      const source = await fixture.createSource.mock.results[0]!.value;
      const newSpaceId = await source.createSpace('Created after recovery');
      expect(
        fixture.realMain
          .prepare('SELECT name FROM content_spaces WHERE space_id=?')
          .get(newSpaceId),
      ).toEqual({ name: 'Created after recovery' });
      expect(
        fixture.realMain
          .prepare('SELECT name FROM content_spaces WHERE space_id=?')
          .get(oldSpaceId),
      ).toEqual(transportMode === 'valid-full' ? { name: 'From A' } : undefined);
    } finally {
      unregister();
      await h.runtime.dispose();
      maintenance.mockRestore();
      fixture.realMain.close();
      fixture.realMain = null;
    }
  },
);

it.each(['valid', 'no-witness', 'changed-after-preflight'] as const)(
  'rebuilds an existing old Main through the original C01 admission (%s)',
  async (mode) => {
    const spaceId = await bootstrapTransport();
    const { DatabaseSync } = await import('node:sqlite');
    const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
    const { runProductFoundationInitializationOperation } =
      await import('@/data/knowledge/product-foundation-operation');
    const { PRODUCT_SCHEMA_VERSION } = await import('@/data/knowledge/product-schema');
    fixture.realMain = new DatabaseSync(':memory:');
    configureDatabase(fixture.realMain);
    runProductFoundationInitializationOperation(fixture.realMain, {
      expectedLibraryId: fixture.libraryId,
      allowFresh: true,
    });
    fixture.realMain
      .prepare(
        "UPDATE knowledge_meta SET value='19' WHERE key IN ('product_schema_version','db_compatibility_version')",
      )
      .run();
    fixture.mainExists = true;
    if (mode === 'no-witness')
      vi.mocked(fixture.transport!.readC01ActivationWitness).mockResolvedValue(false);
    if (mode === 'changed-after-preflight')
      vi.mocked(fixture.transport!.readC01ActivationWitness)
        .mockResolvedValueOnce(true)
        .mockResolvedValue(false);
    const h = await startupHarness();
    try {
      expect(await h.view.admit()).toBe('HELD');
      expect(fixture.transport!.readC01ActivationWitness).not.toHaveBeenCalled();
      h.view.onOpen();
      const read = fixture.spaceOptions!.readCommittedState();
      const result =
        mode === 'valid'
          ? read
          : expect(read).rejects.toThrow('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
      await h.paint();
      await result;
      if (mode === 'valid') {
        expect(fixture.createSource.mock.calls.at(-1)?.[0].rebuiltMain).toBe(true);
        expect(fixture.realMain.prepare('SELECT space_id FROM content_spaces').all()).toEqual([
          { space_id: spaceId },
        ]);
        expect(
          fixture.realMain
            .prepare("SELECT value FROM knowledge_meta WHERE key='product_schema_version'")
            .get(),
        ).toEqual({ value: PRODUCT_SCHEMA_VERSION });
      } else {
        expect(fixture.requests).not.toContain('commit-knowledge-mutation');
        if (mode === 'no-witness') expect(fixture.requests).not.toContain('initialize');
      }
      expect(fixture.transport!.readLocalUpdateObservation).not.toHaveBeenCalled();
      await h.view.onClose();
    } finally {
      await h.runtime.dispose();
      fixture.realMain.close();
      fixture.realMain = null;
    }
  },
);

it('connects EXISTING/no-Main Host startup to real C01 and Main COMMIT before committed UI reads', async () => {
  const spaceId = await bootstrapTransport();
  const { DatabaseSync } = await import('node:sqlite');
  const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
  fixture.realMain = new DatabaseSync(':memory:');
  configureDatabase(fixture.realMain);
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    expect(fixture.requests).toEqual([]); // C01 preflight does not open Main.
    h.view.onOpen();
    const read = fixture.spaceOptions!.readCommittedState();
    await h.paint();
    await read;
    expect(fixture.realMain.prepare('SELECT space_id, name FROM content_spaces').all()).toEqual([
      expect.objectContaining({ space_id: spaceId, name: 'From A' }),
    ]);
    expect(fixture.realMain.prepare('SELECT * FROM c01_state').all()).toHaveLength(1);
    expect(fixture.requests).not.toContain('read-device-source-bootstrap');
    expect(fixture.transport!.readLocalUpdateObservation).not.toHaveBeenCalled();
    expect(fixture.realMain.prepare('PRAGMA database_list').all()).not.toContainEqual(
      expect.objectContaining({ name: 'devicestate' }),
    );
    await h.view.onClose();
  } finally {
    await h.runtime.dispose();
    fixture.realMain.close();
    fixture.realMain = null;
  }
});

it.each(['no-witness', 'no-full', 'corrupt', 'future'] as const)(
  'refuses EXISTING/no-Main bootstrap with %s before any Main write',
  async (failure) => {
    await bootstrapTransport();
    const transport = fixture.transport!;
    if (failure === 'no-witness')
      vi.mocked(transport.readC01ActivationWitness).mockResolvedValue(false);
    else {
      const observation = await transport.observeTransportUpdateArtifacts();
      vi.mocked(transport.observeTransportUpdateArtifacts).mockResolvedValue({
        ...observation,
        artifacts:
          failure === 'no-full'
            ? []
            : (observation.artifacts.map((artifact) => ({
                ...artifact,
                ...(failure === 'future' ? { version: 5 } : { bytes: new Uint8Array([1, 2]) }),
              })) as typeof observation.artifacts),
      });
    }
    const h = await startupHarness();
    try {
      expect(await h.view.admit()).toBe('STARTUP_ERROR');
      expect(fixture.requests).toEqual([]);
      expect(fixture.createSource).not.toHaveBeenCalled();
      expect(fixture.release).toHaveBeenCalledOnce();
    } finally {
      await h.runtime.dispose();
    }
  },
);

it('does not fall back to empty activation if the bootstrap witness disappears after Host preflight', async () => {
  await bootstrapTransport();
  vi.mocked(fixture.transport!.readC01ActivationWitness)
    .mockResolvedValueOnce(true)
    .mockResolvedValue(false);
  const { DatabaseSync } = await import('node:sqlite');
  const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
  fixture.realMain = new DatabaseSync(':memory:');
  configureDatabase(fixture.realMain);
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    const failedRead = expect(fixture.spaceOptions!.readCommittedState()).rejects.toThrow(
      'PRODUCT_SOURCE_RUNTIME_UNAVAILABLE',
    );
    await h.paint();
    await failedRead;
    expect(fixture.realMain.prepare('SELECT * FROM c01_state').all()).toEqual([]);
    expect(fixture.transport!.readLocalUpdateObservation).not.toHaveBeenCalled();
    expect(fixture.requests).not.toContain('commit-knowledge-mutation');
    expect(fixture.transport!.readC01ActivationWitness).toHaveBeenCalledTimes(2);
    await h.view.onClose();
  } finally {
    await h.runtime.dispose();
    fixture.realMain.close();
    fixture.realMain = null;
  }
});

it.each([false, true])(
  'produces images after CONTENT, rejects stale publication and retains audio handoff (%s)',
  async (stale) => {
    const { DatabaseSync } = await import('node:sqlite');
    const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
    const { runProductFoundationInitializationOperation } =
      await import('@/data/knowledge/product-foundation-operation');
    const { LIBRARY_POSTER_QUERY_KEY } = await import('@/features/library/query-keys');
    const { IKU_KANBAN_QUERY_KEY } = await import('@/core/1ku-kanban/kanban-contract');
    const folder = await mkdtemp(join(tmpdir(), '1KU-import-covers-'));
    const path = join(folder, 'photo.png');
    await writeFile(path, 'physical image fixture');
    const sourceId = crypto.randomUUID(),
      itemId = crypto.randomUUID(),
      mdId = crypto.randomUUID(),
      audioIds = Array.from({ length: 4 }, () => crypto.randomUUID());
    const entries = [
      [itemId, 'IMAGE', 'photo.png'],
      [mdId, 'MARKDOWN', 'note.md'],
      ...audioIds.map((id, index) => [id, 'AUDIO', `track-${index}.wav`] as const),
    ] as const;
    const names = new Map<string, string>(entries.map(([id, , name]) => [id, name]));
    for (const [, , name] of entries.slice(1))
      await writeFile(join(folder, name), 'physical fixture');
    fixture.libraryId = crypto.randomUUID();
    const database = (fixture.realMain = new DatabaseSync(':memory:'));
    configureDatabase(database);
    runProductFoundationInitializationOperation(database, {
      expectedLibraryId: fixture.libraryId,
      allowFresh: true,
    });
    database
      .prepare("UPDATE knowledge_meta SET value='COMPLETE' WHERE key='main_first_continuation'")
      .run();
    let contentPending = true;
    fixture.sourceOverride = {
      getActivitySnapshot: () => ({
        activeSourceIds: [],
        queuedSourceIds: contentPending ? [sourceId] : [],
      }),
      runMediaCoverProduction: (
        consume: import('@/app/wiring/product-source-ingestion-runtime').ProductSourceIngestionRuntime['runMediaCoverProduction'] extends (
          callback: infer C,
        ) => unknown
          ? C
          : never,
      ) =>
        consume({
          signal: new AbortController().signal,
          commit: async (request) => {
            const { runProductWorkerOperation } =
              await import('@/data/knowledge/product-worker-operation');
            return runProductWorkerOperation(database, {
              kind: 'commit-media-cover-results',
              payload: request,
            }) as import('@/data/knowledge/media-cover-derivation-contract').MediaCoverCommitResult;
          },
        }),
      readItemDisplayLocations: async (
        items: Parameters<
          import('@/app/wiring/product-source-ingestion-runtime').ProductSourceIngestionRuntime['readItemDisplayLocations']
        >[0],
      ) =>
        items.map(({ itemId: id }) => ({
          itemId: id,
          location: {
            kind: 'EXTERNAL' as const,
            path: join(folder, names.get(id) ?? 'photo.png'),
            folder,
          },
        })),
    };
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    fixture.preview.mockImplementationOnce(async () => {
      await blocked;
      return { status: 'ready', mode: 'derived-webp', path: path + '.webp' };
    });
    let releaseAllAudio = false;
    const audioStarts: { itemId: string; finish: () => void }[] = [];
    fixture.waveform.mockImplementation(async (input) => {
      const id = audioIds.find(
        (audioId) => join(folder, names.get(audioId)!) === input.sourcePath,
      )!;
      if (!releaseAllAudio)
        await new Promise<void>((resolve) => {
          audioStarts.push({ itemId: id, finish: resolve });
        });
      return {
        status: 'ready',
        cachePath: input.sourcePath + '.json',
        durationSeconds: 1,
        peakResolution: 1024,
        peaks: new Float32Array(2048),
        rms: new Float32Array(1024),
      };
    });
    const h = await startupHarness();
    let publication: Promise<void> | undefined;
    let audioPublication: Promise<void> | undefined;
    try {
      expect(await h.view.admit()).toBe('HELD');
      h.view.onOpen();
      await h.paint();
      await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledOnce());
      database
        .prepare(
          "INSERT INTO sources(source_id,target_kind,binding_kind,external_locator,availability) VALUES(?,'DIRECTORY','EXTERNAL_ABSOLUTE',?,'AVAILABLE')",
        )
        .run(sourceId, folder);
      database
        .prepare(
          "INSERT INTO source_bindings(source_id,binding_kind,locator,locator_key,root_real_path,enabled) VALUES(?,'EXTERNAL_ABSOLUTE',?,?,?,1)",
        )
        .run(sourceId, folder, folder, folder);
      for (const [id, kind, name] of entries) {
        const info = await stat(join(folder, name));
        database
          .prepare(
            "INSERT INTO items(item_id,source_id,relative_locator,relative_locator_key,presence,asset_kind,metadata_state,last_seen_revision,content_facts_revision,size_bytes,mtime_ms) VALUES(?,?,?,?,'PRESENT',?,'NONE',1,1,?,?)",
          )
          .run(id, sourceId, name, name, kind, info.size, Math.round(info.mtimeMs));
      }
      database
        .prepare("INSERT INTO item_media(item_id,media_kind,format) VALUES(?,'IMAGE','png')")
        .run(itemId);
      for (const id of audioIds)
        database
          .prepare("INSERT INTO item_media(item_id,media_kind,format) VALUES(?,'AUDIO','wav')")
          .run(id);
      database
        .prepare(
          "INSERT INTO item_body_references(item_id,ordinal,syntax,target,raw,is_embed,target_item_id) VALUES(?,0,'WIKI_EMBED','photo.png','![[photo.png]]',1,?)",
        )
        .run(mdId, itemId);
      const client = getQueryClient();
      const direct = [...LIBRARY_POSTER_QUERY_KEY, { itemId }];
      const note = [...LIBRARY_POSTER_QUERY_KEY, { itemId: mdId }];
      const attachment = [
        ...IKU_KANBAN_QUERY_KEY,
        'attachment-preview',
        'card',
        'attachment',
        path,
      ];
      const bodyAttachment = [
        ...IKU_KANBAN_QUERY_KEY,
        'attachment-preview',
        'card',
        { itemId, sourceId },
      ];
      for (const key of [direct, note, attachment, bodyAttachment]) client.setQueryData(key, null);
      publication = fixture.createSource.mock.calls[0]![0].onCommittedItems(
        {
          sourceId,
          itemIds: [itemId],
          stage: 'CONTENT',
          revision: 1,
          scopeResult: 'POSITIVE_ONLY',
        },
        vi.fn(),
      );
      await vi.waitFor(() => expect(fixture.preview).toHaveBeenCalledOnce());
      if (stale)
        database.prepare('UPDATE items SET mtime_ms=mtime_ms+1 WHERE item_id=?').run(itemId);
      finish();
      await publication;
      const record = database
        .prepare('SELECT cover_derivation_json FROM item_media WHERE item_id=?')
        .get(itemId) as { cover_derivation_json: string | null };
      expect(record.cover_derivation_json && JSON.parse(record.cover_derivation_json).status).toBe(
        stale ? null : 'READY',
      );
      for (const key of [note, attachment])
        expect(client.getQueryState(key)?.isInvalidated).toBe(!stale);
      // Public file previews refresh on the Source commit, independently of D03 publication.
      expect(client.getQueryState(bodyAttachment)?.isInvalidated).toBe(true);
      expect(fixture.waveform).not.toHaveBeenCalled();
      contentPending = false;
      for (const id of audioIds)
        client.setQueryData([...LIBRARY_POSTER_QUERY_KEY, { itemId: id }], null);
      audioPublication = fixture.createSource.mock.calls[0]![0].onCommittedItems(
        {
          sourceId,
          itemIds: audioIds,
          stage: 'CONTENT',
          revision: 1,
          scopeResult: 'POSITIVE_ONLY',
        },
        vi.fn(),
      );
      await vi.waitFor(() => expect(fixture.waveform).toHaveBeenCalledTimes(4));
      await vi.waitFor(() => {
        for (const id of audioIds)
          expect(
            client.getQueryState([...LIBRARY_POSTER_QUERY_KEY, { itemId: id }])?.isInvalidated,
          ).toBe(true);
      });
      for (const id of audioIds)
        client.setQueryData([...LIBRARY_POSTER_QUERY_KEY, { itemId: id }], null);
      const firstAudio = audioStarts[0]!;
      firstAudio.finish();
      await vi.waitFor(() => {
        expect(
          client.getQueryState([...LIBRARY_POSTER_QUERY_KEY, { itemId: firstAudio.itemId }])
            ?.isInvalidated,
        ).toBe(true);
        expect(fixture.waveform).toHaveBeenCalledTimes(4);
      });
      for (const id of audioIds.filter((audioId) => audioId !== firstAudio.itemId))
        expect(
          client.getQueryState([...LIBRARY_POSTER_QUERY_KEY, { itemId: id }])?.isInvalidated,
        ).toBe(false);
      if (!stale) {
        releaseAllAudio = true;
        for (const audio of audioStarts) audio.finish();
        await audioPublication;
        // A missing READY cache may repair once; an unsupported result is not another cache miss.
        fixture.waveform.mockResolvedValue({ status: 'unavailable', reason: 'unsupported' });
        const row = {
          reference: {
            itemId: firstAudio.itemId,
            sourceId,
            assetKind: 'AUDIO' as const,
            availability: 'PRESENT' as const,
            relativeLocator: names.get(firstAudio.itemId)!,
          },
          hostDisplay: {
            location: {
              kind: 'EXTERNAL' as const,
              path: join(folder, names.get(firstAudio.itemId)!),
              folder,
            },
          },
        };
        await h.view.loadLibraryCover(row, null, new AbortController().signal);
        await vi.waitFor(() => {
          expect(fixture.waveform).toHaveBeenCalledTimes(5);
          const storedRecord = database
            .prepare('SELECT cover_derivation_json AS result FROM item_media WHERE item_id=?')
            .get(firstAudio.itemId) as { result: string };
          expect(JSON.parse(storedRecord.result).status).toBe('UNAVAILABLE');
        });
        await h.view.loadLibraryCover(row, null, new AbortController().signal);
        expect(fixture.waveform).toHaveBeenCalledTimes(5);
      }
    } finally {
      releaseAllAudio = true;
      for (const audio of audioStarts) audio.finish();
      finish();
      await Promise.all([publication, audioPublication]);
      await h.runtime.dispose();
      fixture.realMain = null;
      database.close();
      await rm(folder, { recursive: true, force: true });
    }
  },
);

it('does not scan media for activity or an empty content delta, while explicit source changes remain eligible', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
  const { runProductFoundationInitializationOperation } =
    await import('@/data/knowledge/product-foundation-operation');
  fixture.libraryId = crypto.randomUUID();
  const database = (fixture.realMain = new DatabaseSync(':memory:'));
  configureDatabase(database);
  runProductFoundationInitializationOperation(database, {
    expectedLibraryId: fixture.libraryId,
    allowFresh: true,
  });
  database
    .prepare("UPDATE knowledge_meta SET value='COMPLETE' WHERE key='main_first_continuation'")
    .run();
  fixture.sourceOverride = {};
  const sourceId = crypto.randomUUID();
  const pendingRequests: string[] = [];
  const originalRequest = fixture.database.request;
  const request = vi
    .spyOn(fixture.database, 'request')
    .mockImplementation(async (_operation, envelope: any) => {
      if (envelope?.kind === 'read-device-source-state')
        return { sources: { [sourceId]: { enabled: true } } };
      if (envelope?.kind === 'read-media-cover-inputs') {
        pendingRequests.push(
          `${envelope.payload.mode}:${envelope.payload.sourceId}:${envelope.payload.kinds.join(',')}`,
        );
        return { inputs: [], exhausted: true };
      }
      return originalRequest(_operation, envelope);
    });
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() =>
      expect(pendingRequests.some((value) => value.includes('AUDIO'))).toBe(true),
    );
    const before = pendingRequests.length;
    const callbacks = fixture.createSource.mock.calls[0]![0];
    for (let index = 0; index < 5; index++) {
      callbacks.onActivitySnapshot({
        activeSourceIds: [],
        queuedSourceIds: [],
        lastTerminal: null,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(pendingRequests).toHaveLength(before);
    await callbacks.onCommittedItems(
      { sourceId, itemIds: [], stage: 'CONTENT', revision: 2, scopeResult: 'POSITIVE_ONLY' },
      vi.fn(),
    );
    expect(pendingRequests).toHaveLength(before);
    const afterCommit = pendingRequests.length;
    await callbacks.onSourceConsumersChanged([sourceId]);
    await vi.waitFor(() =>
      expect(pendingRequests.slice(afterCommit).some((value) => value.startsWith('PENDING:'))).toBe(
        true,
      ),
    );
    expect(pendingRequests.slice(afterCommit).some((value) => value.startsWith('SCAN:'))).toBe(
      false,
    );
  } finally {
    await h.runtime.dispose();
    request.mockRestore();
    fixture.realMain = null;
    database.close();
  }
});

it('returns an empty static audio read while original Host-owned repair is still running', async () => {
  const { MediaService } = await import('@/platform/obsidian/management/media.service');
  const folder = await mkdtemp(join(tmpdir(), '1KU-audio-public-miss-'));
  const path = join(folder, 'track.wav');
  await writeFile(path, 'physical audio fixture');
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const repair = vi.spyOn(MediaService.prototype, 'generateItems').mockImplementation(() => held);
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    const result = await h.view.loadLibraryCover(
      {
        reference: {
          itemId: 'audio',
          sourceId: 'source',
          assetKind: 'AUDIO',
          availability: 'PRESENT',
          relativeLocator: 'track.wav',
        },
        hostDisplay: { location: { kind: 'EXTERNAL', path, folder } },
      },
      null,
      new AbortController().signal,
    );
    expect(result).toBeNull();
    await vi.waitFor(() => expect(repair).toHaveBeenCalled());
    expect(fixture.waveform).not.toHaveBeenCalled();
    finish();
  } finally {
    finish();
    await h.runtime.dispose();
    repair.mockRestore();
    await rm(folder, { recursive: true, force: true });
  }
});

it('reads a cached audio waveform without starting full statistics from the gallery', async () => {
  const folder = await mkdtemp(join(tmpdir(), '1KU-audio-public-cache-'));
  const path = join(folder, 'track.wav');
  await writeFile(path, 'physical audio fixture');
  fixture.readWaveform.mockResolvedValueOnce({
    status: 'ready',
    cachePath: path + '.json',
    durationSeconds: 120,
    peakResolution: 1024,
    rms: Float32Array.of(0.2),
    peaks: new Float32Array(2048),
  });
  const h = await startupHarness();
  const progress = vi.fn();
  try {
    expect(await h.view.admit()).toBe('HELD');
    const result = await h.view.loadLibraryCover(
      {
        reference: {
          itemId: 'audio',
          sourceId: 'source',
          assetKind: 'AUDIO',
          availability: 'PRESENT',
          relativeLocator: 'track.wav',
        },
        hostDisplay: { location: { kind: 'EXTERNAL', path, folder } },
      },
      null,
      new AbortController().signal,
      undefined,
      progress,
    );
    expect(result).toMatchObject({
      waveform: { durationSeconds: 120 },
      playback: { kind: 'audio' },
    });
    expect(fixture.readWaveform).toHaveBeenCalledOnce();
    expect(fixture.waveform).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
  } finally {
    await h.runtime.dispose();
    await rm(folder, { recursive: true, force: true });
  }
});

it('produces an uncached attachment video poster through the original Host preview owner', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
  const { runProductFoundationInitializationOperation } =
    await import('@/data/knowledge/product-foundation-operation');
  fixture.libraryId = crypto.randomUUID();
  const database = (fixture.realMain = new DatabaseSync(':memory:'));
  configureDatabase(database);
  runProductFoundationInitializationOperation(database, {
    expectedLibraryId: fixture.libraryId,
    allowFresh: true,
  });
  database
    .prepare("UPDATE knowledge_meta SET value='COMPLETE' WHERE key='main_first_continuation'")
    .run();
  fixture.sourceOverride = {};
  const { ProductWorkerBridge } = await vi.importActual<
    typeof import('@/data/knowledge/product-worker-bridge')
  >('@/data/knowledge/product-worker-bridge');
  const attachment = {
    id: 'video',
    cardId: 'detail',
    filename: 'clip.mp4',
    relPath: 'clip.mp4',
    mime: 'video/mp4',
  };
  const read = vi
    .spyOn(ProductWorkerBridge.prototype, 'getIkuKanbanAttachment')
    .mockResolvedValue(
      attachment as Awaited<
        ReturnType<typeof ProductWorkerBridge.prototype.getIkuKanbanAttachment>
      >,
    );
  fixture.bodyFiles = {
    observeRenames: () => () => {},
    attachmentDisplay: async () => ({ availability: 'PRESENT' }),
    attachmentMedia: async () => ({ sourcePath: 'C:/test/clip.mp4', size: 100, mtimeMs: 1 }),
    mediaUrl: (
      target: import('@/platform/obsidian/kanban-attachment-files').MediaResourceTarget,
    ) => (target.kind === 'derived' ? `app://${target.path}` : undefined),
  } as unknown as NonNullable<typeof fixture.bodyFiles>;
  fixture.preview.mockResolvedValueOnce({
    status: 'ready',
    mode: 'derived-webp',
    path: 'C:/test/clip.webp',
  });
  const h = await startupHarness();
  try {
    expect(await h.view.admit()).toBe('HELD');
    const result = await h.view.kanban.loadAttachmentPreview(
      'detail',
      'video',
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      uri: 'app://C:/test/clip.webp',
      source: { path: 'C:/test/clip.mp4' },
    });
    expect(fixture.preview).toHaveBeenCalledWith(
      expect.objectContaining({
        sourcePath: 'C:/test/clip.mp4',
        purpose: 'attachment-cover',
        mountTarget: h.plugin.app.workspace.containerEl.ownerDocument.body,
      }),
    );
    expect(fixture.readCover).not.toHaveBeenCalled();
  } finally {
    await h.runtime.dispose();
    read.mockRestore();
    database.close();
    fixture.realMain = null;
  }
});

it('settles a visible PDF failure through the real workspace cover capability', async () => {
  const folder = await mkdtemp(join(tmpdir(), '1KU-poster-settlement-'));
  const path = join(folder, 'encrypted.pdf');
  await writeFile(path, 'physical PDF fixture');
  const h = await startupHarness();
  const row = {
    reference: {
      itemId: 'pdf',
      sourceId: 'source',
      assetKind: 'OTHER_FILE',
      availability: 'PRESENT',
      relativeLocator: 'encrypted.pdf',
    },
    hostDisplay: { location: { kind: 'EXTERNAL', path, folder } },
  } as const;
  try {
    expect(await h.view.admit()).toBe('HELD');
    const load = h.view.loadLibraryCover;
    const signal = new AbortController().signal;
    const cold = await load(row, null, signal, undefined, 'read');
    expect(cold?.pendingPreparation).toEqual({ kind: 'local' });
    expect(fixture.preview).not.toHaveBeenCalled();

    fixture.preview.mockResolvedValueOnce({ status: 'unavailable', reason: 'corrupt' });
    const prepare = load.prepare!;
    const result = await prepare(row, cold!.source, cold!.pendingPreparation!, signal);
    expect(result).toMatchObject({ settled: { uri: null, unavailable: true } });
    expect(fixture.preview).toHaveBeenCalledOnce();

    fixture.preview.mockResolvedValueOnce({ status: 'stale' });
    expect(await prepare(row, cold!.source, cold!.pendingPreparation!, signal)).toEqual({
      settled: null,
    });

    fixture.preview.mockResolvedValueOnce({ status: 'io-error', failure: 'EACCES' });
    expect(await prepare(row, cold!.source, cold!.pendingPreparation!, signal)).toMatchObject({
      settled: { unavailable: true },
    });

    fixture.preview.mockResolvedValueOnce({ status: 'unavailable', reason: 'unsupported' });
    expect(await prepare(row, cold!.source, cold!.pendingPreparation!, signal)).toEqual({
      settled: null,
    });

    const consumer = new AbortController();
    fixture.preview.mockImplementationOnce(
      (input) =>
        new Promise((resolve) => {
          input.signal!.addEventListener('abort', () => resolve({ status: 'stale' }), {
            once: true,
          });
        }),
    );
    const pending = prepare(row, cold!.source, cold!.pendingPreparation!, consumer.signal);
    await vi.waitFor(() => expect(fixture.preview).toHaveBeenCalledTimes(5));
    consumer.abort();
    expect(await pending).toBeUndefined();

    fixture.preview.mockImplementationOnce(async () => {
      await rm(path);
      return { status: 'io-error', failure: 'EACCES' };
    });
    expect(await prepare(row, cold!.source, cold!.pendingPreparation!, signal)).toEqual({
      settled: null,
    });
  } finally {
    await h.runtime.dispose();
    await rm(folder, { recursive: true, force: true });
  }
});

it('uses the Main poster partition and retains D03 through live-page fault recovery', async () => {
  const { createHash } = await import('node:crypto');
  const { createImagePreviewSession } = await import('@/sources/media');
  const folder = await mkdtemp(join(tmpdir(), '1KU-session-cache-boundary-'));
  const path = join(folder, 'image.png');
  await writeFile(path, 'physical qualification fixture');
  const h = await startupHarness();
  const row = {
    reference: {
      itemId: 'image',
      sourceId: 'source',
      assetKind: 'IMAGE',
      availability: 'PRESENT',
      relativeLocator: 'image.png',
    },
    hostDisplay: { location: { kind: 'EXTERNAL', path, folder } },
  } as const;
  try {
    expect(await h.view.admit()).toBe('HELD');
    await h.view.loadLibraryCover(row, null, new AbortController().signal);
    expect(createImagePreviewSession).toHaveBeenCalledOnce();
    const main = join('C:/test/data', 'libraries', fixture.libraryId, '1ku.sqlite');
    const partition = join(
      'C:/test/cache',
      'media',
      'libraries',
      createHash('sha256').update(main).digest('hex'),
    );
    expect(fixture.readCover.mock.calls[0]?.[0].cacheRoot).toBe(partition);
    expect(fixture.preview).not.toHaveBeenCalled();
    const { size, mtimeMs } = await stat(path);
    const animated = await h.view.loadLibraryCover(
      row,
      { path, size, mtimeMs },
      new AbortController().signal,
    );
    expect(animated).toMatchObject({ animation: 'available', source: { path, size, mtimeMs } });
    expect(fixture.preview).not.toHaveBeenCalled();
    expect(fixture.readCover).toHaveBeenCalledOnce();
    const legacyPoster = { status: 'ready', mode: 'derived-webp', path } as const;
    fixture.readCover.mockResolvedValueOnce(legacyPoster).mockResolvedValueOnce(legacyPoster);
    const cached = await h.view.loadLibraryCover(
      row,
      null,
      new AbortController().signal,
      undefined,
      'read',
    );
    expect(cached).toMatchObject({
      animation: 'unavailable',
      pendingPreparation: { kind: 'local' },
    });
    expect(cached?.uri).toBeTruthy();
    const expected = {
      settled: { source: { path, size, mtimeMs }, uri: cached!.uri, animation: 'unavailable' },
    };
    const prepare = () =>
      h.view.loadLibraryCover.prepare!(
        row,
        { path, size, mtimeMs },
        { kind: 'local' },
        new AbortController().signal,
      );
    fixture.preview.mockResolvedValueOnce({ status: 'io-error', failure: 'animation-read' });
    await expect(prepare()).resolves.toEqual(expected);
    fixture.preview.mockRejectedValueOnce(new Error('animation preparation rejected'));
    fixture.readCover.mockResolvedValueOnce(legacyPoster);
    await expect(prepare()).resolves.toEqual(expected);
    fixture.createSource.mockRejectedValueOnce(new Error('fault with a handed-off poster'));
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(h.view.isRestartRequired()).toBe(true));
    await h.runtime.openOrFocusWorkspace();
    expect(fixture.disposePreview).not.toHaveBeenCalled();
    expect(fixture.release).not.toHaveBeenCalled();
    expect(await h.view.admit()).toBe('HELD');
    await h.view.loadLibraryCover(row, null, new AbortController().signal);
    expect(createImagePreviewSession).toHaveBeenCalledOnce();
    expect(fixture.readCover.mock.calls.at(-1)?.[0].cacheRoot).toBe(partition);
    await h.runtime.dispose();
    expect(fixture.disposePreview).toHaveBeenCalledOnce();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    await h.runtime.dispose();
    await rm(folder, { recursive: true, force: true });
  }
});
it.each(['close', 'disable', 'overlap'] as const)(
  'keeps C04 through real Query terminal resource release: %s',
  async (kind) => {
    const h = await startupHarness();
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const client = getQueryClient();
    const mutation = client.getMutationCache().build(client, { mutationFn: () => blocked });
    try {
      expect(await h.view.admit()).toBe('HELD');
      client.setQueryData(['poster-resource'], 'still held');
      const accepted = mutation.execute(undefined);
      await vi.waitFor(() => expect(client.isMutating()).toBe(1));
      const closing = kind === 'disable' ? h.runtime.dispose() : h.view.onClose();
      const disabling = kind === 'overlap' ? h.runtime.dispose() : Promise.resolve();
      let exited = false;
      const exit = Promise.all([closing, disabling]).then(() => {
        exited = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(exited).toBe(false);
      expect(client.getQueryData(['poster-resource'])).toBe('still held');
      expect(fixture.release).not.toHaveBeenCalled();
      finish();
      await accepted;
      await exit;
      expect(client.getQueryCache().getAll()).toHaveLength(0);
      expect(fixture.release).toHaveBeenCalledOnce();
    } finally {
      finish();
      await h.runtime.dispose();
    }
  },
);
it('fault rebuild retains the existing parent C04 until the live View exits', async () => {
  const h = await startupHarness();
  const states: string[] = [];
  const stop = h.view.databaseLifecycleInteraction.observe((snapshot: { state: string }) =>
    states.push(snapshot.state),
  );
  try {
    fixture.initializeProduct.mockRejectedValueOnce(new Error('fault for boundary qualification'));
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(h.view.isRestartRequired()).toBe(true));
    await h.runtime.openOrFocusWorkspace();
    expect(states.at(-1)).toBe('IDLE');
    expect(fixture.release).not.toHaveBeenCalled();
    expect(await h.view.admit()).toBe('HELD');
    await h.runtime.dispose();
    expect(fixture.release).toHaveBeenCalledOnce();
  } finally {
    stop();
    await h.runtime.dispose();
  }
});

it('presents the actual first-open failure before terminal handoff without starting physical recovery', async () => {
  fixture.initializeProduct.mockRejectedValueOnce(
    Object.assign(new Error('open failed'), { code: 'DATABASE_OPEN_PERMISSION' }),
  );
  const h = await startupHarness();
  const snapshots: any[] = [];
  const stop = h.view.databaseLifecycleInteraction.observe((snapshot: any) =>
    snapshots.push(snapshot),
  );
  try {
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() =>
      expect(snapshots.at(-1)).toMatchObject({
        state: 'FAILURE',
        result: { reason: 'PERMISSION' },
      }),
    );
    await vi.waitFor(() => expect(fixture.database.dispose).toHaveBeenCalledOnce());
    expect(fixture.database.recoverMainDatabase).not.toHaveBeenCalled();
    expect(fixture.database.prepareMainRecoveryRestart).not.toHaveBeenCalled();
    expect(fixture.createSource).not.toHaveBeenCalled();
    h.view.databaseLifecycleInteraction.acknowledge();
    expect(snapshots.at(-1)?.state).toBe('IDLE');
  } finally {
    stop();
    await h.runtime.dispose();
  }
});

it('counts a shared MediaService cover job once across concurrent observers and marks JobStatus.Failed as warn', async () => {
  const { MediaService, MEDIA_GENERATE_JOB } =
    await import('@/platform/obsidian/management/media.service');
  const { JobStatus } = await import('@/app/runtime/management/enum');
  const { createWorkspaceTaskProgressRuntime } =
    await import('@/app/wiring/workspace-task-progress-runtime');
  const item1 = createItemId();
  const item2 = createItemId();
  const inputs = [item1, item2].map((itemId) => ({
    itemId,
    expectedToken: `tok-${itemId}`,
    witness: {
      item: { mediaKind: 'IMAGE' },
      source: { targetKind: 'DIRECTORY' },
    },
  }));
  const readMediaCoverInputs = vi.fn().mockResolvedValue({ inputs, exhausted: true });
  const libraryStop = new AbortController();
  const runJobs: string[] = [];
  let releaseItem1!: () => void;
  const item1Entered = new Promise<void>((resolve) => {
    releaseItem1 = resolve;
  });
  let finishItem1!: (status: (typeof JobStatus)[keyof typeof JobStatus]) => void;
  const item1Result = new Promise<(typeof JobStatus)[keyof typeof JobStatus]>((resolve) => {
    finishItem1 = resolve;
  });
  const jobs = {
    run: vi.fn((job: { name: string; data: { id: string } }) => {
      if (job.name !== MEDIA_GENERATE_JOB) return Promise.resolve(JobStatus.Skipped);
      runJobs.push(job.data.id);
      if (job.data.id === item1) {
        releaseItem1();
        return item1Result;
      }
      return Promise.resolve(JobStatus.Failed);
    }),
  };
  const databaseService = {
    getReady: async () => ({
      portable: { libraryId: 'lib' },
      product: { readMediaCoverInputs },
    }),
  };
  const libraryService = {
    signal: libraryStop.signal,
    getRuntime: async () => ({
      runMediaCoverProduction: (
        consume: (continuation: {
          signal: AbortSignal;
          commit: () => Promise<void>;
        }) => Promise<void>,
      ) => consume({ signal: libraryStop.signal, commit: async () => {} }),
    }),
  };
  const media = new MediaService(
    databaseService as any,
    libraryService as any,
    {} as any,
    {} as any,
    { setContext() {}, debug() {}, warn() {}, error() {} } as any,
    jobs as any,
  );
  const progress = createWorkspaceTaskProgressRuntime();
  const task = progress.begin('rebuild');
  const seen: string[] = [];
  const makeObserver = (label: string) => {
    const settle = task.start('covers');
    let succeeded = false;
    let failed = false;
    return {
      observe: (
        id: ReturnType<typeof createItemId>,
        status: (typeof JobStatus)[keyof typeof JobStatus],
      ) => {
        seen.push(`${label}:${id}:${status}`);
        if (status === JobStatus.Success) {
          succeeded = true;
          task.advance('covers', [id]);
        }
        if (status === JobStatus.Failed) failed = true;
      },
      finish: () => settle(failed ? 'warn' : succeeded ? 'done' : 'skipped'),
    };
  };
  try {
    const scanObserver = makeObserver('scan');
    const importObserver = makeObserver('import');
    const scanRun = media
      .handleQueueGenerateThumbnails({ notify: true, observe: scanObserver.observe })
      .finally(scanObserver.finish);
    await item1Entered;
    const importRun = media
      .generateItems([item1, item2], false, { notify: true }, importObserver.observe)
      .finally(importObserver.finish);
    await vi.waitFor(() => expect(readMediaCoverInputs).toHaveBeenCalledTimes(2));
    await Promise.resolve();
    finishItem1(JobStatus.Success);
    await Promise.all([scanRun, importRun]);
    task.finish();

    // Pending generation reused the single in-flight job for item1 while both observers reported it.
    expect(runJobs.filter((id) => id === item1)).toHaveLength(1);
    expect(seen).toContain(`scan:${item1}:${JobStatus.Success}`);
    expect(seen).toContain(`import:${item1}:${JobStatus.Success}`);
    expect(progress.capability.getSnapshot()).toMatchObject({
      kind: 'rebuild',
      state: 'warn',
      steps: expect.arrayContaining([{ id: 'covers', state: 'warn', count: 1 }]),
    });
  } finally {
    finishItem1(JobStatus.Skipped);
    progress.dispose();
  }
});

it('keeps task progress silent on fresh install and holds rebuild content until geocode runs', async () => {
  // Part A: fresh install (no pending rebuild) never opens the progress drawer.
  const fresh = await startupHarness();
  try {
    expect(await fresh.view.admit()).toBe('HELD');
    fresh.view.onOpen();
    await fresh.paint();
    await vi.waitFor(() => expect(fixture.events.slice(0, 3)).toEqual(['watch', 'c01', 'sources']));
    expect(fresh.view.workspaceTaskProgress.getSnapshot()).toBeNull();
  } finally {
    await fresh.runtime.dispose();
  }

  // Part B: rebuild keeps content open before scanMediaGeocode starts while relations settles independently.
  let resolveCoverScan!: () => void;
  const coverScanStarted = new Promise<void>((resolve) => {
    resolveCoverScan = resolve;
  });
  let finishCoverScan!: () => void;
  const coverScanHeld = new Promise<void>((resolve) => {
    finishCoverScan = resolve;
  });
  let resolveGeocode!: () => void;
  const geocodeStarted = new Promise<void>((resolve) => {
    resolveGeocode = resolve;
  });
  let finishGeocode!: () => void;
  const geocodeHeld = new Promise<void>((resolve) => {
    finishGeocode = resolve;
  });
  const run = JobService.prototype.run;
  const jobs = vi
    .spyOn(JobService.prototype, 'run')
    .mockImplementation(function (this: JobService, job) {
      if (job.name === MEDIA_SCAN_JOB) {
        resolveCoverScan();
        return coverScanHeld;
      }
      if (job.name === METADATA_GEOCODE_SCAN_JOB) {
        resolveGeocode();
        return geocodeHeld;
      }
      return run.call(this, job);
    });
  fixture.sourceOverride = {
    hasPendingRebuild: () => true,
    ensureMetadataCoverCandidates: vi.fn(async () => {}),
  };
  const rebuild = await startupHarness();
  try {
    expect(await rebuild.view.admit()).toBe('HELD');
    rebuild.view.onOpen();
    await rebuild.paint();
    await coverScanStarted;

    // While scanMediaCovers is running and scanMediaGeocode has not even started:
    // prepare/scan are done, relations already settled independently, covers is in-progress, and content is STILL held!
    expect(rebuild.view.workspaceTaskProgress.getSnapshot()).toEqual({
      kind: 'rebuild',
      state: 'running',
      steps: [
        { id: 'prepare', state: 'done' },
        { id: 'scan', state: 'done' },
        { id: 'content', state: 'pending' },
        { id: 'relations', state: 'skipped' },
        { id: 'covers', state: 'in-progress' },
      ],
    });

    finishCoverScan();
    await geocodeStarted;
    // Covers settled ahead of geocode; content is now in-progress until geocode completes.
    await vi.waitFor(() =>
      expect(rebuild.view.workspaceTaskProgress.getSnapshot()).toEqual({
        kind: 'rebuild',
        state: 'running',
        steps: [
          { id: 'prepare', state: 'done' },
          { id: 'scan', state: 'done' },
          { id: 'content', state: 'in-progress' },
          { id: 'relations', state: 'skipped' },
          { id: 'covers', state: 'skipped' },
        ],
      }),
    );

    finishGeocode();
    await vi.waitFor(() =>
      expect(rebuild.view.workspaceTaskProgress.getSnapshot()?.state).toBe('done'),
    );
  } finally {
    finishCoverScan();
    finishGeocode();
    await rebuild.runtime.dispose();
    jobs.mockRestore();
  }
});

it.each([
  ['counts only files inside the linked folder', 'linked/a.pdf', { state: 'done', count: 1 }],
  ['skips a linked folder with no matching files', 'other/a.pdf', { state: 'skipped' }],
] as const)('%s in import relations progress', async (_label, locator, expected) => {
  const { DatabaseSync } = await import('node:sqlite');
  const { configureDatabase } = await import('@/platform/sqlite/connection-adapter');
  const { runProductFoundationInitializationOperation } =
    await import('@/data/knowledge/product-foundation-operation');
  const { createKanbanBodyFiles } = await vi.importActual<
    typeof import('@/platform/obsidian/product-source-platform-capabilities')
  >('@/platform/obsidian/product-source-platform-capabilities');
  const { ProductWorkerBridge } = await vi.importActual<
    typeof import('@/data/knowledge/product-worker-bridge')
  >('@/data/knowledge/product-worker-bridge');
  fixture.libraryId = crypto.randomUUID();
  const database = (fixture.realMain = new DatabaseSync(':memory:'));
  configureDatabase(database);
  runProductFoundationInitializationOperation(database, {
    expectedLibraryId: fixture.libraryId,
    allowFresh: true,
  });
  database
    .prepare("UPDATE knowledge_meta SET value='COMPLETE' WHERE key='main_first_continuation'")
    .run();
  fixture.sourceOverride = {};
  const sourceId = createSourceId();
  const rootPath = preferenceFixture.directory;
  const items = [locator, 'other/b.pdf', 'other/c.pdf'].map((relativeLocatorKey) => ({
    itemId: createItemId(),
    sourceId,
    relativeLocatorKey,
    continuity: 'PRESENT' as const,
    assetKind: 'OTHER_FILE' as const,
    sizeBytes: 10,
    mtimeMs: 1,
    contentSha256: null,
  }));
  const itemIds = items.map(({ itemId }) => itemId);
  vi.spyOn(ProductWorkerBridge.prototype, 'readIkuKanbanSourceAttachments').mockResolvedValue([
    {
      id: 'folder-attachment',
      cardId: 'card-1',
      sourceId,
      filename: 'linked',
      relPath: 'links/linked',
      relativeScopeKey: 'linked',
      directLink: true,
      mime: 'inode/directory',
      size: null,
      sourceUrl: null,
      sourceTitle: null,
      createdAt: 1,
    },
  ]);
  vi.spyOn(ProductWorkerBridge.prototype, 'readItemsById').mockResolvedValue(items);
  const sync = vi
    .spyOn(ProductWorkerBridge.prototype, 'syncIkuKanbanFolderAttachments')
    .mockResolvedValue(undefined);
  const covers = vi.spyOn(NotificationSupport.prototype, 'covers');
  const h = await startupHarness();
  try {
    Object.assign(h.plugin.app.vault, { on: () => ({}), offref() {} });
    fixture.bodyFiles = createKanbanBodyFiles(h.plugin.app as any);
    expect(await h.view.admit()).toBe('HELD');
    h.view.onOpen();
    await h.paint();
    await vi.waitFor(() => expect(fixture.createSource).toHaveBeenCalledOnce());
    const callbacks = fixture.createSource.mock.calls[0]![0];
    const task = callbacks.beginFolderImportProgress();
    await callbacks.onCommittedItems(
      {
        sourceId,
        revision: 1,
        stage: 'DISCOVERY',
        scopeResult: 'POSITIVE_ONLY',
        itemIds,
        changedItemIds: itemIds,
        progress: { task, itemIds: new Set(itemIds), settleAttachments: task.start('relations') },
      },
      async () => ({ sourceId, targetKind: 'DIRECTORY', oldPath: rootPath }),
    );
    task.finish();

    const relation = h.view.workspaceTaskProgress
      .getSnapshot()
      .steps.find(({ id }: { id: string }) => id === 'relations');
    expect(relation).toEqual({ id: 'relations', ...expected });
    expect(sync).toHaveBeenCalledTimes('count' in expected ? 1 : 0);
    expect(covers).toHaveBeenCalledWith(
      new Set(itemIds),
      undefined,
      undefined,
      new Set(['card-1']),
    );
  } finally {
    await h.runtime.dispose();
    fixture.realMain = null;
    database.close();
  }
});
