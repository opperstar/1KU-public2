import {
  isPendingKanbanBodyCreation,
  type IkuKanbanBodyRecord,
  type IkuKanbanFileWork,
} from '@/core/1ku-kanban/body-contract';
import { ikuKanbanWebUrlKey } from '@/core/1ku-kanban/card-values';
import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import { parseRelativeLocatorKey } from '@/core/sources/relative-locator-key';
import {
  GLOBAL_TAG_QUERY_KEY,
  isObsidianTagLabel,
  mergeVaultTags,
  normalizeTag,
  type GlobalTag,
} from '@/core/tags/tag';
import { DatabaseBackupService } from './database-backup.service';
import { DatabaseRepository } from './database.repository';
import { DatabaseService } from './database.service';
import { LibraryService, LIBRARY_SCAN_JOB } from './library.service';
import { MediaService, MEDIA_SCAN_JOB } from './media.service';
import { METADATA_GEOCODE_SCAN_JOB } from './metadata.service';
import { JobService } from '@/app/runtime/management/job.service';
import { JobStatus } from '@/app/runtime/management/enum';
import {
  NotificationSupport,
  KANBAN_FACT_QUERY_FILTERS,
  kanbanMutationQueryFilters,
  kanbanDetailQueryFilters,
} from './notification-support';
import type { InvalidateQueryFilters } from '@/core/query/query-client';
import { ProjectFileService } from './project-file.service';
import { SearchService } from './search.service';
import {
  externalFileLocator,
  externalFilePath,
  openPhysicalTarget,
  qualifyExternalFile,
  resolveHostExternalFile,
} from '../external-file-locator';
import { mediaResourceUrl, type MediaResourceTarget } from '../kanban-attachment-files';
import { physicalRootDisplayName } from '@/core/sources/physical-path';
import { createWorkspaceManagementApplication, WORKSPACE_SOURCE_HOST } from './workspace.module';
/**
 * OWNER CONTRACT — Host Workspace session within platform.obsidian.
 * Consumes shared Host Preferences, owns View admission and the original parent C04/D03 lifetime,
 * and delegates Product/DB/Source/Search/media management to the single Nest workspace module.
 * Owns the captured View/business handoff; registration belongs to management/plugin-runtime.
 * Does not own Product semantics, persistence implementations or View rendering.
 * Consumers use bootstrap's single session; do not create parallel DB/Search/Source runtimes.
 * @hard-rule Keep accepted IO/continuations legal until their original drain completes;
 * last-View release and plugin disposal reuse this chain, never a second shutdown manager.
 * D03 exits after accepted Host IO and Query release, before relinquishing the Main cache lease.
 */
import { createDatabaseLifecycleInteractionRuntime } from '@/app/wiring/database-lifecycle-interaction-runtime';
import { type KnowledgeSearchHostSchedulingCapabilities } from '@/app/wiring/knowledge-search-runtime';
import { createSpaceUiRuntime, type SpaceUiRuntime } from '@/app/wiring/space-ui-runtime';
import {
  createWorkspaceTaskProgressRuntime,
  type WorkspaceTaskProgressAdmission,
} from '@/app/wiring/workspace-task-progress-runtime';
import { isIkuKanbanCoverAttachment } from '@/core/1ku-kanban/attachment-contract';
import { nativeDocumentFormat, ownVaultWriteSnapshot } from '@/core/knowledge/native-file-open';
import {
  IKU_KANBAN_QUERY_KEY,
  IKU_KANBAN_TEMPLATES_QUERY_KEY,
  parseIkuKanbanMutation,
  type IkuKanbanCapability,
  type IkuKanbanCoverPhase,
  type IkuKanbanMutationResult,
} from '@/core/1ku-kanban/kanban-contract';
import type {
  ProductRecoverySource,
  RelatedItemCapability,
} from '@/core/knowledge/product-source-contract';
import {
  isLibraryVideoPath,
  isLibraryMediaReference,
  MAX_KNOWLEDGE_QUERY_LIMIT,
  type KnowledgeLibraryCoverInput,
  type KnowledgeLibraryCoverPreparation,
  type KnowledgeLibraryCoverResource,
  type KnowledgeLibraryCoverSource,
  type KnowledgeLibraryMediaFact,
  type KnowledgeQuery,
  type KnowledgeQueryRepository,
} from '@/core/knowledge/query-contract';
import {
  getQueryClient,
  readQueryResource,
  releaseQueryClient,
  waitForQueryMutations,
} from '@/core/query/query-client';
import type { StoragePreferenceRepository } from '@/data/preferences/storage-preference-repository';
import type { PreferenceRepository } from '@/core/preferences/preferences';
import { LIBRARY_COVER_QUERY_KEY, LIBRARY_QUERY_KEY } from '@/features/library/query-keys';
import {
  acquireLocalMainExclusiveSession,
  type LocalMainExclusiveSession,
} from '@/platform/sqlite/local-main-exclusive-session';
import { recoveryFailure } from '@/platform/sqlite/recovery-policy';
// Frizbee retained but disconnected; no Navigation Worker payload is shipped.
// import { createKnowledgeSearchNavigationWorkerRuntime } from '../knowledge-search-navigation-worker-runtime';
import {
  createImagePreviewSession,
  imagePreviewAnimationMimeType,
  imagePreviewMimeType,
  MEDIA_COVER_DECODE_CONCURRENCY,
  queueCoverDecode,
  waitForCoverQueueCapacity,
  type CoverPreviewInput,
  type CoverPreviewMode,
  type ImagePreviewResult,
  type ImagePreviewSession,
} from '@/sources/media';
import PQueue from 'p-queue';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { FileSystemAdapter, TFile, type EventRef, type Plugin } from 'obsidian';
import { createKanbanAttachmentActions } from '../kanban-attachment-actions';
import { createBodyWebPreviews, WEB_PREVIEW_CONCURRENCY } from '../body-web-previews';
import {
  createLibraryCoverLoader,
  libraryCoverCacheRoot,
  qualifyLibraryMediaFile,
  resolveLibraryMediaPath,
} from '../library-cover';
import { projectCommittedFileLinks, projectLibraryHostDisplay } from '../library-host-display';
import {
  createProductSourcePlatformCapabilities,
  createVaultFolderTreeReader,
  projectProductDisplayLocation,
  readVaultTagCatalog,
} from '../product-source-platform-capabilities';
import {
  IKU_WORKSPACE_VIEW_TYPE,
  IkuWorkspaceView,
  type IkuWorkspaceViewLifecycle,
} from '../view/iku-view';
import { loadNativeWebViewer } from '../workspace-code';

export interface IkuWorkspaceSession {
  readonly openViewCount: number;
  readonly markdownLinks: import('../view/native-markdown-links').NativeMarkdownLinkPort;
  bindView(view: IkuWorkspaceView): IkuWorkspaceViewLifecycle;
  prepareReopen(): Promise<void>;
  syncWorkspaceChrome(): void;
  dispose(): Promise<void>;
}

export function createIkuWorkspaceSession(
  plugin: Plugin,
  searchHostScheduling: KnowledgeSearchHostSchedulingCapabilities,
  preferences: Pick<
    StoragePreferenceRepository,
    'load' | 'save' | 'update' | 'subscribe' | 'whenIdle'
  > &
    Pick<PreferenceRepository, 'getCommitted'>,
  getMediaHost: () => Promise<
    ReturnType<typeof import('../view/media-player').createMediaPlaybackHost>
  >,
  openMarkdownViews: (path?: string) => readonly import('obsidian').MarkdownView[],
  restartPlugin: () => Promise<void>,
  subscribeClipboardEdits?: import('../view/native-markdown-views').SubscribeMarkdownClipboard,
  markdownLinkListeners = new Set<(ids: readonly ItemId[]) => void>(),
): IkuWorkspaceSession {
  let openViewCount = 0;
  let disposed = false;
  let terminal: 'STARTUP_ERROR' | null = null;
  let initialSourceReconcilePending = false;
  let terminalPresentationQueued = false;
  let markerWriter: (() => Promise<boolean>) | null = null;
  const requestStartupIntegrityMarker = (): void => {
    if (!markerWriter) return;
    void markerWriter().catch((cause: unknown) => {
      runtimeDiagnostics.error('IKU_PRODUCT_INTEGRITY_MARKER_FAILED', cause);
    });
  };
  const setStartupErrorTerminal = (): void => {
    terminal ??= 'STARTUP_ERROR';
  };
  const scheduleTerminalPresentation = (): void => {
    if (terminalPresentationQueued) return;
    terminalPresentationQueued = true;
    queueMicrotask(() => {
      terminalPresentationQueued = false;
      if (!terminal || disposed) return;
      for (const leaf of plugin.app.workspace.getLeavesOfType(IKU_WORKSPACE_VIEW_TYPE)) {
        if (leaf.view instanceof IkuWorkspaceView) leaf.view.presentRestartRequired();
      }
    });
  };
  const enterUnhandledStartupError = (cause: unknown, presentImmediately = true): void => {
    setStartupErrorTerminal();
    runtimeDiagnostics.error('IKU_RUNTIME_STARTUP_ERROR', cause);
    requestStartupIntegrityMarker();
    if (presentImmediately) scheduleTerminalPresentation();
  };
  const databaseLifecycleInteraction = createDatabaseLifecycleInteractionRuntime();
  const taskProgress = createWorkspaceTaskProgressRuntime();
  const ownerDocument = plugin.app.workspace.containerEl.ownerDocument;
  let productSourceDisposalController = new AbortController();
  const acceptedHostWork = new Set<Promise<unknown>>();
  const acceptHostWork = <T>(
    operation: () => Promise<T>,
    signal = productSourceDisposalController.signal,
  ): Promise<T> => {
    if (disposed) return Promise.reject(new Error('1KU_RUNTIME_DISPOSED'));
    if (signal.aborted) return Promise.reject(signal.reason);
    let work: Promise<T>;
    try {
      work = operation();
    } catch (cause) {
      return Promise.reject(cause);
    }
    acceptedHostWork.add(work);
    const settled = () => acceptedHostWork.delete(work);
    void work.then(settled, settled);
    return work;
  };
  // The canonical Query client and Space UI are requested only after native View admission.
  // Registration/disposal without a View must not instantiate them as a cleanup side effect.
  let libraryQueryClient: ReturnType<typeof getQueryClient> | null = null;
  const publishGlobalTagColor = (tag: GlobalTag) => {
    const client = libraryQueryClient;
    const filter = { queryKey: GLOBAL_TAG_QUERY_KEY, exact: true };
    if (!client?.getQueryData<readonly GlobalTag[]>(GLOBAL_TAG_QUERY_KEY)) {
      return client?.invalidateQueries(filter);
    }
    // A pre-commit list response must not overwrite the committed color.
    void client.cancelQueries(filter);
    client.setQueryData<readonly GlobalTag[]>(GLOBAL_TAG_QUERY_KEY, (tags) =>
      tags?.some(({ id }) => id === tag.id)
        ? tags.map((previous) => (previous.id === tag.id ? { ...previous, ...tag } : previous))
        : [...(tags ?? []), tag].toSorted((a, b) => (a.name > b.name ? 1 : -1)),
    );
  };
  function loadCoverPreview(
    input: CoverPreviewInput,
    mode: 'read',
  ): Promise<ImagePreviewResult | null>;
  function loadCoverPreview(
    input: CoverPreviewInput,
    mode?: Exclude<CoverPreviewMode, 'read'>,
    settleFailure?: true,
  ): Promise<ImagePreviewResult>;
  function loadCoverPreview(
    input: CoverPreviewInput,
    mode: CoverPreviewMode,
    settleFailure?: true,
  ): Promise<ImagePreviewResult | null>;
  async function loadCoverPreview(
    input: CoverPreviewInput,
    mode: CoverPreviewMode = 'prepare',
    settleFailure?: true,
  ) {
    const client = libraryQueryClient;
    if (!client) throw new Error('D03_QUERY_CLIENT_NOT_ADMITTED');
    const signal = input.signal ?? productSourceDisposalController.signal;
    const result = await readQueryResource(
      client,
      [
        'd03-preview',
        input.cacheRoot,
        input.sourcePath,
        input.size,
        input.mtimeMs,
        mode,
        input.purpose,
        input.assetKind,
        input.formatFilename,
        !!input.qualifiedSource,
      ],
      (requestSignal) =>
        // Query cancellation detaches a caller; Host drain still witnesses the real native task.
        acceptHostWork(async () => {
          const preview = await getPreviewSession();
          const request = { ...input, signal: requestSignal, mountTarget: ownerDocument.body };
          return mode === 'read'
            ? preview.coverPreview(request, 'read')
            : preview.coverPreview(request, mode);
        }, requestSignal),
      signal,
    );
    if (
      !settleFailure &&
      mode !== 'read' &&
      (result?.status === 'stale' || result?.status === 'io-error')
    )
      throw new Error('D03_PREVIEW_' + result.status.toUpperCase(), { cause: result });
    return result;
  }
  function refreshLibraryMedia(
    media: Pick<KnowledgeLibraryMediaFact, 'itemId' | 'revision'>,
    source: KnowledgeLibraryCoverSource,
    callerSignal: AbortSignal,
  ) {
    if (!libraryQueryClient || callerSignal.aborted) return;
    return readQueryResource(
      libraryQueryClient,
      [
        'd03-preview',
        'refresh-media-facts',
        media.itemId,
        media.revision,
        source.path,
        source.size,
        source.mtimeMs,
      ],
      (requestSignal) =>
        acceptHostWork(async () => {
          const runtime = await ensureProductSourceRuntime();
          return runtime
            ? runtime.refreshMediaFact(media.itemId, media.revision, requestSignal)
            : false;
        }, requestSignal),
      callerSignal,
    ).catch((cause) => {
      if (!callerSignal.aborted) runtimeDiagnostics.error('MEDIA_FACT_REFRESH_FAILED', cause);
    });
  }
  let vaultFolderTree: ReturnType<typeof createVaultFolderTreeReader> | null = null;
  let libraryLinksResolved: EventRef | null = null;
  let spaceUiRuntime: SpaceUiRuntime | null = null;
  let spaceUiDisposalPromise: Promise<void> | null = null;
  let viewDisposalPromise: Promise<void> | null = null;
  let preferenceDisposalPromise: Promise<void> | null = null;
  const sessionViews = new Set<IkuWorkspaceView>();
  let pluginDisposalPromise: Promise<void> | null = null;
  let viewSessionDisposalPromise: Promise<void> | null = null;

  let databaseRepository: DatabaseRepository | null = null;
  let heldMainSession: { path: string; session: LocalMainExclusiveSession } | null = null;
  let imagePreviewSessionPromise: Promise<ImagePreviewSession> | null = null;
  let systemFfmpeg: ReturnType<typeof import('../system-ffmpeg').createSystemFfmpeg> | undefined;
  const isSystemFfmpegEnabled = async () =>
    (await preferences.load()).mediaAcceleration?.enabled !== false;
  const loadSystemFfmpeg = async () => {
    const { createSystemFfmpeg } = await import('../system-ffmpeg');
    return (systemFfmpeg ??= createSystemFfmpeg(isSystemFfmpegEnabled));
  };
  const getPreviewSession = () =>
    (imagePreviewSessionPromise ??= createImagePreviewSession({
      isEnabled: isSystemFfmpegEnabled,
      detect: async (signal) => (await loadSystemFfmpeg()).detect(signal),
      extractPosterFrame: async (path, signal) =>
        systemFfmpeg?.extractPosterFrame(path, signal) ?? null,
    }));
  const releaseHeldMainSession = async () => {
    const held = heldMainSession;
    heldMainSession = null;
    const preview = imagePreviewSessionPromise;
    imagePreviewSessionPromise = null;
    try {
      await (await preview?.catch(() => null))?.dispose();
    } finally {
      held?.session.release();
    }
  };
  let workspaceManagementPromise: ReturnType<typeof createWorkspaceManagementApplication> | null =
    null;
  let workspaceManagement: Awaited<ReturnType<typeof createWorkspaceManagementApplication>> | null =
    null;
  const getDatabaseRepository = () =>
    (databaseRepository ??= new DatabaseRepository(
      plugin,
      productSourceDisposalController.signal,
      undefined,
      (dataRoot, path) => {
        if (heldMainSession && heldMainSession.path !== path)
          throw new Error('LIBRARY_MAIN_IDENTITY_CHANGED');
        if (!heldMainSession) {
          const admission = acquireLocalMainExclusiveSession(dataRoot, path);
          if (admission.status !== 'HELD') return admission;
          heldMainSession = { path, session: admission.session };
        }
        return { status: 'HELD', session: heldMainSession.session };
      },
    ));
  let knowledgeQueryRepository: KnowledgeQueryRepository | null = null;
  let teardownPromise: Promise<void> | null = null;
  const ensureVaultFolderTree = () =>
    (vaultFolderTree ??= createVaultFolderTreeReader(plugin.app.vault));

  const createProductSourceFoundation = async () => {
    const signal = productSourceDisposalController.signal;
    signal.throwIfAborted();
    await teardownPromise;
    if (disposed) return null;
    signal.throwIfAborted();
    return getDatabaseRepository().getFoundation();
  };
  let productSourceFoundationPromise: ReturnType<typeof createProductSourceFoundation> | null =
    null;
  const ensureProductSourceFoundation = () => {
    if (disposed) return Promise.reject(new Error('1KU_RUNTIME_DISPOSED'));
    productSourceDisposalController.signal.throwIfAborted();
    if (!productSourceFoundationPromise) {
      const attempt = createProductSourceFoundation();
      productSourceFoundationPromise = attempt;
      void attempt.catch(() => {
        if (productSourceFoundationPromise === attempt) productSourceFoundationPromise = null;
      });
    }
    return productSourceFoundationPromise;
  };

  const createProductSourceRuntime = async () => {
    const generationSignal = productSourceDisposalController.signal;
    generationSignal.throwIfAborted();
    const foundation = await ensureProductSourceFoundation();
    if (!foundation) return null;
    const { paths, portable, canonicalMainPath } = foundation;
    let onInitialFolderCoverCandidates: import('@/app/wiring/product-source-ingestion-runtime').ProductSourceIngestionRuntimeOptions['onInitialFolderCoverCandidates'];
    let onWebPreviewCandidates: import('@/app/wiring/product-source-ingestion-runtime').ProductSourceIngestionRuntimeOptions['onWebPreviewCandidates'];
    try {
      const app = await (workspaceManagementPromise ??= createWorkspaceManagementApplication(
        plugin,
        generationSignal,
        databaseLifecycleInteraction,
        restartPlugin,
        {
          hostScheduling: searchHostScheduling,
          onCommittedItems(ingestion) {
            if (!generationSignal.aborted && ingestion.changedItemIds?.length)
              for (const update of markdownLinkListeners) update(ingestion.changedItemIds);
          },
          onExternalTreeChange(sourceId, changes) {
            if (!generationSignal.aborted)
              spaceUiRuntime?.notifyExternalTreeChange(sourceId, changes);
          },
          beginFolderImportProgress: () =>
            !disposed && !generationSignal.aborted && openViewCount > 0
              ? taskProgress.begin('import')
              : undefined,
          onInitialFolderCoverCandidates: (items, signal) => {
            if (onInitialFolderCoverCandidates) onInitialFolderCoverCandidates(items, signal);
            else
              for (const item of items) {
                item.releaseDemand?.();
                item.settleLocalCover?.('skipped');
              }
          },
          onWebPreviewCandidates: (items) => onWebPreviewCandidates?.(items),
        },
        ownerDocument,
        openMarkdownViews,
        getDatabaseRepository(),
        () => {
          if (terminal) scheduleTerminalPresentation();
        },
        setStartupErrorTerminal,
        getPreviewSession,
        subscribeClipboardEdits,
        {
          system: [paths.dataRoot, paths.cacheRoot, paths.runtimeBase],
          portable: foundation.identity.portableRoot,
        },
      ));
      generationSignal.throwIfAborted();
      workspaceManagement = app;
      const main = await app.get(DatabaseService).getReady();
      const library = app.get(LibraryService);
      const runtime = await library.getRuntime();
      if (!main || !runtime) {
        await app.close();
        return null;
      }
      const { product } = main;
      markerWriter = () => product.markIntegrityCheckRequired(portable.libraryId);
      const sourceHost =
        app.get<ReturnType<typeof createProductSourcePlatformCapabilities>>(WORKSPACE_SOURCE_HOST);
      const media = app.get(MediaService);
      const jobs = app.get(JobService);
      const search = app.get(SearchService);
      const files = app.get(ProjectFileService);
      const support = app.get(NotificationSupport);
      if (libraryQueryClient && !support.connected)
        support.connect({
          queryClient: libraryQueryClient,
          ...(spaceUiRuntime ? { spaceUi: spaceUiRuntime } : {}),
        });
      const bodyFiles = files.getBodyFiles();
      const mediaCacheRoot = libraryCoverCacheRoot(paths.cacheRoot, canonicalMainPath);
      const webPreviews = createBodyWebPreviews(
        main.database,
        join(mediaCacheRoot, 'web-previews.sqlite'),
        join(mediaCacheRoot, 'web-previews'),
        () => (libraryQueryClient ??= getQueryClient()),
        generationSignal,
        acceptHostWork,
      );
      onWebPreviewCandidates = webPreviews.enqueue;
      const attachmentActions = createKanbanAttachmentActions(
        product,
        bodyFiles,
        sourceHost,
        generationSignal,
        runtime,
        (work) => files.withDocumentWrite(work),
        (cardId, itemId, filename) => files.prepareAttachmentReferences(cardId, itemId, filename),
        webPreviews.readTitle,
      );
      const withLabelWrite = files.withLabelWrite.bind(files);
      const labelTarget = (id: string) =>
        files.withLabelWrite(id, (publication) => publication.labelTarget(id));
      const coverCandidateUnavailable = new Set([
        'KANBAN_INITIAL_COVER_NO_LONGER_AVAILABLE',
        'KANBAN_BODY_WEB_REFERENCE_CHANGED',
        'KANBAN_READY_COVER_SLOT_CHANGED',
        'KANBAN_PREVIEW_IMAGE_MISSING',
        'KANBAN_ATTACHMENT_MISSING',
        'KANBAN_COVER_SOURCE_CHANGED',
        'MEDIA_ITEM_NOT_AVAILABLE',
        'D03_PREVIEW_STALE',
      ]);
      const prepareCardPoster = async (
        file: Pick<CoverPreviewInput, 'sourcePath' | 'size' | 'mtimeMs'>,
        signal: AbortSignal,
      ) => {
        const result = await loadCoverPreview({
          ...file,
          cacheRoot: mediaCacheRoot,
          purpose: 'card-cover',
          signal,
        });
        signal.throwIfAborted();
        if (result.status !== 'ready') throw new Error('KANBAN_PREVIEW_IMAGE_MISSING');
      };
      const commitCover = async (
        metadata: Parameters<typeof product.addIkuKanbanCoverAttachment>[0],
        signal: AbortSignal,
        qualified?: Pick<CoverPreviewInput, 'sourcePath' | 'size' | 'mtimeMs'> & {
          readonly posterReady: boolean;
        },
      ) => {
        signal.throwIfAborted();
        const { file, attachment: source } =
          'existingAttachmentId' in metadata
            ? await attachmentActions.readMedia(metadata.cardId, metadata.existingAttachmentId)
            : {
                attachment: metadata,
                file:
                  qualified ??
                  (await bodyFiles.attachmentMedia({
                    id: metadata.id,
                    filename: metadata.filename,
                    relPath: metadata.relPath,
                    localPath:
                      'localPath' in metadata && typeof metadata.localPath === 'string'
                        ? metadata.localPath
                        : null,
                    size: metadata.size,
                    mime: metadata.mime,
                    sourceUrl: metadata.sourceUrl,
                    sourceTitle: metadata.sourceTitle,
                    createdAt: 0,
                  })),
              };
        if (qualified?.posterReady) {
          if (!(await qualifyLibraryMediaFile(qualified.sourcePath, signal, qualified)))
            throw new Error('KANBAN_COVER_SOURCE_CHANGED');
        } else await prepareCardPoster(file, signal);
        const itemId =
          'itemId' in source && typeof source.itemId === 'string' ? source.itemId : null;
        signal.throwIfAborted();
        const explicit =
          metadata.readyObservedAt === undefined &&
          !('initialBodySha256' in metadata && metadata.initialBodySha256 !== undefined) &&
          !('dailyObservedAt' in metadata && metadata.dailyObservedAt !== undefined);
        const result = await runtime.runCoverWrite(
          () =>
            product.addIkuKanbanCoverAttachment({
              ...metadata,
              ...(itemId
                ? { preparedSource: { itemId, size: file.size, mtimeMs: file.mtimeMs } }
                : {}),
            }),
          signal,
          explicit,
        );
        const changes = result.changes;
        if (!changes) throw new Error('KANBAN_CHANGE_SCOPE_REQUIRED:cover');
        if (!('existingAttachmentId' in metadata) || metadata.readyObservedAt !== undefined)
          void support.refresh(
            kanbanMutationQueryFilters([changes], libraryQueryClient?.getQueryCache()),
          );
        const selection = result.coverSelection;
        if (selection?.cover) {
          const { cover, itemId: ownerItemId } = selection;
          void acceptHostWork(async () => {
            const [target] = await runtime.readItemDisplayLocations([cover.reference], true);
            const card = await product.getIkuKanbanCard(metadata.cardId, []);
            generationSignal.throwIfAborted();
            if (card?.coverAttachmentId !== result.attachmentId) return;
            if (target)
              support.publishLibraryCover(ownerItemId, {
                cover,
                location: target.location,
              });
            else support.collection();
          }, generationSignal).catch((cause) => {
            if (!generationSignal.aborted) {
              support.collection();
              runtimeDiagnostics.error('IKU_LIBRARY_COVER_PUBLICATION_FAILED', cause);
            }
          });
        } else if (selection) support.collection();
        return { ...result, changes };
      };
      const publishClearedCover = async (cardId: string) => {
        try {
          const card = await product.getIkuKanbanCard(cardId, []);
          if (
            !generationSignal.aborted &&
            card?.coverAttachmentId === null &&
            card.coverClearedAt !== undefined &&
            card.bodyFileItemId
          )
            support.publishLibraryCover(card.bodyFileItemId, {
              cover: null,
              clearedAt: card.coverClearedAt,
            });
        } catch (cause) {
          if (!generationSignal.aborted) {
            support.collection();
            runtimeDiagnostics.error('IKU_LIBRARY_COVER_PUBLICATION_FAILED', cause);
          }
        }
      };
      const saveCover = async (
        cardId: string,
        input: {
          bytes: Uint8Array;
          filename: string;
          mime: string | null;
          sourceUrl: string | null;
          sourceTitle: string | null;
        },
        bodyWeb = false,
        initialBodySha256?: string,
        signal = generationSignal,
        options?: { manualWeb?: true; dailyObservedAt?: number; readyObservedAt?: number },
      ) => {
        return attachmentActions.savePreview(
          cardId,
          input,
          async (metadata) => {
            signal.throwIfAborted();
            return {
              id: (
                await commitCover(
                  {
                    ...metadata,
                    linked: false,
                    size: input.bytes.byteLength,
                    bodyWeb,
                    initialBodySha256,
                    ...options,
                  },
                  signal,
                )
              ).attachmentId,
            };
          },
          signal,
        );
      };
      const registerLinkedCover = (
        cardId: string,
        itemId: ItemId,
        signal?: AbortSignal,
        onPending?: Parameters<typeof attachmentActions.addAttachment>[1],
      ) =>
        attachmentActions.addAttachment(
          { cardId, itemId, purpose: 'reference', asCover: true },
          onPending,
          signal,
          async (metadata) => {
            signal?.throwIfAborted();
            if (!metadata.localPath) throw new Error('KANBAN_COVER_LINK_REQUIRED');
            const result = await commitCover(
              {
                ...metadata,
                linked: true,
                purpose: 'reference',
                directLink: true,
                itemId,
                localPath: metadata.localPath,
              },
              signal ?? generationSignal,
            );
            const attachment = await product.getIkuKanbanAttachment(result.attachmentId);
            if (!attachment) throw new Error('KANBAN_ATTACHMENT_MISSING');
            return attachment;
          },
        );

      const selectReadyCover = async (
        cardId: string,
        candidate: import('@/core/1ku-kanban/attachment-contract').IkuKanbanReadyCover,
        signal: AbortSignal,
        {
          readyObservedAt,
          initialBodySha256,
          dailyObservedAt,
          prepared,
          webImage,
        }: {
          readyObservedAt?: number;
          initialBodySha256?: string;
          dailyObservedAt?: number;
          prepared?: Awaited<ReturnType<typeof qualifyLibraryMediaFile>> & object;
          webImage?: { path: string; filename: string; title: string | null };
        },
      ): Promise<void> => {
        signal.throwIfAborted();
        if (candidate.kind === 'attachment') {
          if (readyObservedAt === undefined) throw new Error('KANBAN_READY_COVER_SLOT_CHANGED');
          await commitCover(
            { cardId, existingAttachmentId: candidate.id, readyObservedAt },
            signal,
          );
        } else if (candidate.kind === 'body-file') {
          const itemId = parseItemId(candidate.id);
          const path = prepared?.path ?? (await attachmentActions.readBodyCoverPath(itemId));
          const file = prepared ?? (path && (await qualifyLibraryMediaFile(path, signal)));
          if (!file) throw new Error('MEDIA_ITEM_NOT_AVAILABLE');
          const metadata = bodyFiles.linkedFileMetadata(file.path, file);
          await commitCover(
            {
              ...metadata,
              id: crypto.randomUUID(),
              cardId,
              linked: true,
              purpose: 'reference',
              directLink: true,
              itemId,
              sourceUrl: null,
              sourceTitle: null,
              initialBodySha256,
              readyObservedAt,
            },
            signal,
            { ...file, sourcePath: file.path, posterReady: prepared !== undefined },
          );
        } else {
          const cover = webImage
            ? {
                bytes: ownVaultWriteSnapshot(await readFile(webImage.path, { signal })),
                filename: webImage.filename,
                mime: imagePreviewMimeType(webImage.filename) ?? null,
                sourceUrl: ikuKanbanWebUrlKey(candidate.url),
                sourceTitle: webImage.title,
              }
            : (await webPreviews.get(candidate.url, signal, false, true)).cover;
          signal.throwIfAborted();
          if (
            !cover ||
            !(await saveCover(cardId, cover, !candidate.manualLink, initialBodySha256, signal, {
              ...(readyObservedAt === undefined ? {} : { readyObservedAt }),
              ...(dailyObservedAt === undefined ? {} : { dailyObservedAt }),
              ...(candidate.manualLink ? { manualWeb: true as const } : {}),
            }))
          )
            throw new Error('KANBAN_PREVIEW_IMAGE_MISSING');
        }
      };

      const initialCoverNotes = new PQueue({ concurrency: MEDIA_COVER_DECODE_CONCURRENCY });
      const initialWebWrites = new PQueue({ concurrency: WEB_PREVIEW_CONCURRENCY });
      const INITIAL_WEB_WRITE_QUEUE_WATERMARK = 128;
      const autoCoverWrites = new Map<string, Promise<void>>();
      const submitAutoCover: typeof selectReadyCover = async (id, candidate, signal, evidence) => {
        await runtime.waitForCoverWrite(signal);
        signal.throwIfAborted();
        const tail = autoCoverWrites.get(id) ?? Promise.resolve();
        const work = tail
          .catch(() => undefined)
          .then(async () => {
            signal.throwIfAborted();
            const { readyObservedAt, initialBodySha256, dailyObservedAt } = evidence;
            const owner = { cardId: id, readyObservedAt };
            await product.checkIkuKanbanCoverCandidate(
              candidate.kind === 'attachment'
                ? { ...owner, existingAttachmentId: candidate.id }
                : candidate.kind === 'body-file'
                  ? { ...owner, linked: true, itemId: candidate.id, initialBodySha256 }
                  : {
                      ...owner,
                      sourceUrl: ikuKanbanWebUrlKey(candidate.url),
                      bodyWeb: !candidate.manualLink,
                      ...(candidate.manualLink ? { manualWeb: true as const } : {}),
                      initialBodySha256,
                      dailyObservedAt,
                    },
            );
            signal.throwIfAborted();
            await selectReadyCover(id, candidate, signal, evidence);
          });
        autoCoverWrites.set(id, work);
        try {
          await work;
        } finally {
          if (autoCoverWrites.get(id) === work) autoCoverWrites.delete(id);
        }
      };
      const reportCandidate = (signal: AbortSignal, cause: unknown) => {
        if (
          !signal.aborted &&
          !(cause instanceof Error && coverCandidateUnavailable.has(cause.message))
        )
          runtimeDiagnostics.error('KANBAN_INITIAL_COVER_FAILED', cause);
      };
      const prepareInitialCover = async (
        {
          itemId,
          bodySha256,
          addedWebUrls,
          observedAt,
          mountCurrent,
          watchMount,
        }: Parameters<NonNullable<typeof onInitialFolderCoverCandidates>>[0][number],
        signal: AbortSignal,
      ) => {
        signal.throwIfAborted();
        if (mountCurrent && !mountCurrent()) return 'skipped' as const;
        const stop = new AbortController();
        const unwatch = watchMount?.(stop);
        const demand = AbortSignal.any([signal, stop.signal]);
        const facts = await product
          .readInitialFolderCoverCandidates(itemId, bodySha256, observedAt)
          .catch((cause: unknown) => {
            unwatch?.();
            throw cause;
          });
        if (!facts || demand.aborted) {
          unwatch?.();
          return 'skipped' as const;
        }
        const writes = unwatch && new Set<Promise<unknown>>();
        let card: Promise<string> | undefined;
        const submit = async (
          candidate: import('@/core/1ku-kanban/attachment-contract').IkuKanbanReadyCover,
          evidence: Pick<Parameters<typeof selectReadyCover>[3], 'prepared' | 'webImage'> = {},
        ) => {
          demand.throwIfAborted();
          if (mountCurrent && !mountCurrent()) return;
          const cardId = await (card ??= runtime.runCoverWrite(
            () => product.ensureFileDetails(itemId),
            demand,
          ));
          await submitAutoCover(cardId, candidate, demand, {
            ...evidence,
            ...(observedAt === undefined
              ? { initialBodySha256: bodySha256 }
              : { dailyObservedAt: observedAt }),
          });
          stop.abort();
        };
        const added = addedWebUrls && new Set(addedWebUrls.map(ikuKanbanWebUrlKey));
        const urls = facts.bodyWebLinks
          .map(({ url }) => url)
          .filter((url) => !added || added.has(ikuKanbanWebUrlKey(url)));
        // Offline web demand stays in its own admission lane so file candidates keep moving.
        const web = urls.length
          ? acceptHostWork(async () => {
              if (mountCurrent && !mountCurrent()) return;
              const addresses = new Map(urls.map((url) => [ikuKanbanWebUrlKey(url), url]));
              await webPreviews.prepare(
                urls,
                () => {},
                demand,
                true,
                undefined,
                async (preview, path) => {
                  const url = addresses.get(preview.urlKey);
                  const filename = preview.coverFilename;
                  if (!path || !filename || !url || demand.aborted) return;
                  while (
                    initialWebWrites.size >= INITIAL_WEB_WRITE_QUEUE_WATERMARK &&
                    !demand.aborted
                  )
                    await waitForCoverQueueCapacity(
                      initialWebWrites,
                      INITIAL_WEB_WRITE_QUEUE_WATERMARK,
                      demand,
                    );
                  if (demand.aborted) return;
                  const write = acceptHostWork(
                    () =>
                      queueCoverDecode(initialWebWrites, demand, () =>
                        submit(
                          { kind: 'web', url, manualLink: false },
                          {
                            webImage: { path, filename, title: preview.title },
                          },
                        ),
                      ),
                    demand,
                  ).catch((cause) => reportCandidate(demand, cause));
                  if (writes) {
                    writes.add(write);
                    void write.then(() => writes.delete(write));
                  }
                },
              );
            }, demand).catch((cause) => reportCandidate(demand, cause))
          : undefined;
        try {
          if (added || demand.aborted) return 'skipped' as const;
          const attachments = facts.bodyAttachments.filter(
            ({ filename, reference }) =>
              reference.availability === 'PRESENT' &&
              (imagePreviewMimeType(filename) ||
                isLibraryVideoPath(filename) ||
                nativeDocumentFormat(filename) === 'pdf'),
          );
          if (!attachments.length) return 'skipped' as const;
          const preview = await getPreviewSession();
          let next = 0;
          let selected = false;
          let failed = false;
          await Promise.all(
            Array.from(
              { length: Math.min(attachments.length, MEDIA_COVER_DECODE_CONCURRENCY) },
              async () => {
                while (!demand.aborted && next < attachments.length) {
                  const { reference } = attachments[next++]!;
                  try {
                    await preview.waitForCapacity(demand);
                    demand.throwIfAborted();
                    const [target] = await runtime.readItemDisplayLocations([reference]);
                    const path = target && resolveLibraryMediaPath(plugin.app, target.location);
                    const file = path && (await qualifyLibraryMediaFile(path, demand));
                    if (!file) continue;
                    await prepareCardPoster(
                      { sourcePath: file.path, size: file.size, mtimeMs: file.mtimeMs },
                      demand,
                    );
                    await submit({ kind: 'body-file', id: reference.itemId }, { prepared: file });
                    selected = true;
                  } catch (cause) {
                    if (!demand.aborted) failed = true;
                    reportCandidate(demand, cause);
                  }
                }
              },
            ),
          );
          return selected
            ? ('done' as const)
            : failed && !demand.aborted
              ? ('warn' as const)
              : ('skipped' as const);
        } finally {
          if (unwatch && web)
            void web.then(async () => {
              await Promise.allSettled(writes ?? []);
              unwatch();
            });
          else unwatch?.();
        }
      };
      type InitialCoverBatch = Parameters<NonNullable<typeof onInitialFolderCoverCandidates>>;
      const initialCoverBatches: InitialCoverBatch[] = [];
      const settleInitialCover = (
        item: InitialCoverBatch[0][number],
        outcome: 'done' | 'warn' | 'skipped',
      ) => {
        item.releaseDemand?.();
        item.settleLocalCover?.(outcome);
      };
      let feedingInitialCovers = false;
      onInitialFolderCoverCandidates = (items, observationSignal) => {
        if (generationSignal.aborted || observationSignal.aborted) {
          for (const item of items) settleInitialCover(item, 'skipped');
          return;
        }
        initialCoverBatches.push([items, observationSignal]);
        if (feedingInitialCovers) return;
        feedingInitialCovers = true;
        void acceptHostWork(async () => {
          try {
            while (initialCoverBatches.length && !generationSignal.aborted) {
              const [batch, observation] = initialCoverBatches.shift()!;
              const signal = AbortSignal.any([generationSignal, observation]);
              let index = 0;
              try {
                for (; index < batch.length; index++) {
                  const item = batch[index]!;
                  if (initialCoverNotes.size >= MEDIA_COVER_DECODE_CONCURRENCY) {
                    try {
                      await waitForCoverQueueCapacity(
                        initialCoverNotes,
                        MEDIA_COVER_DECODE_CONCURRENCY,
                        signal,
                      );
                    } catch (cause) {
                      if (signal.aborted) break;
                      throw cause;
                    }
                  }
                  if (signal.aborted) break;
                  void acceptHostWork(
                    () =>
                      queueCoverDecode(initialCoverNotes, signal, () =>
                        prepareInitialCover(item, signal),
                      ),
                    signal,
                  ).then(
                    (outcome) => settleInitialCover(item, outcome ?? 'skipped'),
                    (cause) => {
                      settleInitialCover(item, signal.aborted ? 'skipped' : 'warn');
                      reportCandidate(signal, cause);
                    },
                  );
                }
              } finally {
                for (; index < batch.length; index++) settleInitialCover(batch[index]!, 'skipped');
              }
            }
          } finally {
            if (generationSignal.aborted) {
              for (const [batch] of initialCoverBatches)
                for (const item of batch) settleInitialCover(item, 'skipped');
              initialCoverBatches.length = 0;
            }
            feedingInitialCovers = false;
          }
        }, generationSignal).catch((cause) => reportCandidate(generationSignal, cause));
      };

      const bindRenamedBody = async (record: IkuKanbanBodyRecord, file: TFile) => {
        if (file.path === record.bodyPath) return;
        if (record.bodyFileItemId)
          await runtime.relinkProductTargets([
            {
              itemId: parseItemId(record.bodyFileItemId),
              path: bodyFiles.absoluteTargetPath(file.path),
            },
          ]);
        if (
          !(await product.bindIkuKanbanBody(record.id, record.bodyPath, file.path)) &&
          (await product.readIkuKanbanBodies('card', record.id))[0]?.bodyPath !== file.path
        )
          throw new Error('正文文件关联更新未完成。');
      };
      const createBodyFiles = async (ids: readonly string[]) => {
        for (const id of ids) await composed.kanban.ensureCardBody(id);
      };
      const writeKanbanCommand = async (
        command: Parameters<IkuKanbanCapability['mutate']>[0],
        bodySources?: Readonly<Record<string, string>>,
      ): Promise<IkuKanbanMutationResult> => {
        const result = await product.mutateIkuKanban(command, bodySources, true);
        const createdIds = [
          ...(command.type === 'card.create' ? [result.id] : []),
          ...(result.createdCardIds ?? []),
        ];
        if (command.type === 'card.create') {
          // Main has committed both the card and its recoverable file work.
          void acceptHostWork(async () => {
            await createBodyFiles(createdIds);
            if (!generationSignal.aborted)
              void support.refresh({ queryKey: [...IKU_KANBAN_QUERY_KEY, 'card', result.id] });
          }, generationSignal).catch((cause) => {
            if (!generationSignal.aborted)
              runtimeDiagnostics.error('KANBAN_FILE_WRITE_PENDING', result.id, cause);
          });
          return result;
        }
        try {
          await createBodyFiles(createdIds);
        } catch (cause) {
          // Main committed already; a later file failure must not leave the committed facts hidden.
          await workspaceManagement
            ?.get(NotificationSupport)
            .refresh(
              kanbanMutationQueryFilters([result.changes], libraryQueryClient?.getQueryCache()),
            );
          throw cause;
        }
        return result;
      };
      const mutateKanban = async (
        input: Parameters<IkuKanbanCapability['mutate']>[0],
      ): Promise<IkuKanbanMutationResult> => {
        if (input.type === 'attachment.delete') {
          const attachment = await product.getIkuKanbanAttachment(input.id);
          if (attachment && !input.keepFile) await bodyFiles.trashAttachment(attachment);
          const { coverClearedCardId, ...result } = await product.mutateIkuKanban(input);
          if (coverClearedCardId) await publishClearedCover(coverClearedCardId);
          return result;
        }
        const command = parseIkuKanbanMutation(input);
        if (command.type === 'card.move') {
          const body = files.pendingBodyCompletion(command.id);
          if (body) await body;
        }
        if (command.type === 'card.setLabels')
          return withLabelWrite(
            command.id,
            async ({ resumeCardFileWrites, labelTarget: readLabelTarget, publishFileWork }) => {
              await resumeCardFileWrites(command.id);
              const { tags } = await readLabelTarget(command.id);
              const work = await product.prepareIkuKanbanLabelWrite(command, tags);
              await publishFileWork(work, false);
              return product.finishIkuKanbanFileWork(work.id);
            },
          );
        let pending: readonly IkuKanbanFileWork[] = [];
        if (command.type.startsWith('card.') && command.type !== 'card.move' && 'id' in command)
          pending = await product.readIkuKanbanFileWork(command.id);
        else if (command.type === 'board.delete')
          pending = (await product.readIkuKanbanFileWork()).filter(
            (work) => work.boardId === command.id,
          );
        else if (command.type === 'list.delete') {
          const ids = new Set(
            (await product.readIkuKanbanBodies('list', command.id)).map((record) => record.id),
          );
          pending = (await product.readIkuKanbanFileWork()).filter((work) =>
            ids.has(work.effect.cardId),
          );
        }
        for (const work of pending)
          await withLabelWrite(work.effect.cardId, ({ resumeCardFileWrites }) =>
            resumeCardFileWrites(work.effect.cardId),
          );
        if (
          command.type === 'card.update' &&
          typeof command.patch.coverAttachmentId === 'string' &&
          Object.keys(command.patch).length === 1
        ) {
          const result = await commitCover(
            { cardId: command.id, existingAttachmentId: command.patch.coverAttachmentId },
            generationSignal,
          );
          return result;
        }
        if (command.type === 'board.create' && command.bodyFolder !== undefined)
          // Keep the directory on an unconfirmed Main write; it may already contain user files.
          await bodyFiles.ensureProjectFolder(command.bodyFolder);
        if (command.type === 'board.delete') {
          if (!command.deleteFilesConfirmed)
            throw new Error('请再次确认：整个项目文件夹及其中全部文件将移入系统回收站。');
          const boards = await product.listIkuKanbanBoards();
          const board = boards.find((candidate) => candidate.id === command.id);
          if (!board) return { id: command.id, boardId: null };
          if (board.bodyFolder === undefined) throw new Error('KANBAN_PROJECT_FOLDER_UNAVAILABLE');
          const target = await bodyFiles.projectTrashTarget(
            board.bodyFolder,
            boards
              .filter((candidate) => candidate.id !== board.id)
              .map((candidate) => candidate.bodyFolder ?? ''),
          );
          if (target) await sourceHost.systemTrashTarget(target);
          return product.mutateIkuKanban(command);
        }
        if (command.type === 'card.update' && command.patch.title !== undefined) {
          const record = (await product.readIkuKanbanBodies('card', command.id))[0];
          if (record?.bodyPath && record.title !== command.patch.title) {
            const file = await bodyFiles.rename(record, command.patch.title);
            await bindRenamedBody(record, file);
          }
        }
        if (command.type === 'card.delete' || command.type === 'list.delete') {
          const scope = command.type === 'card.delete' ? 'card' : 'list';
          const records = await product.readIkuKanbanBodies(scope, command.id);
          const bodyRecords = records.filter((record) => record.bodyPath);
          if (bodyRecords.length && !command.deleteFilesConfirmed)
            throw new Error('请再次确认：关联的本地笔记将移入回收站，不提供自动恢复。');
          let completed = 0;
          try {
            for (const record of bodyRecords) {
              await bodyFiles.trash(record);
              await product.mutateIkuKanban({
                type: 'card.delete',
                id: record.id,
                deleteFilesConfirmed: true,
              });
              completed++;
            }
          } catch (cause) {
            throw new Error(
              `删除未完成（已处理${completed}/${bodyRecords.length}份笔记），请重试；原目录中的其他文件未删除。`,
              { cause },
            );
          }
          if (scope === 'card' && bodyRecords.length) return { id: command.id, boardId: null };
        }
        if (
          (command.type === 'card.update' && command.patch.completed === true) ||
          command.type === 'card.move'
        ) {
          const detail = await product.getIkuKanbanCard(command.id, []);
          if (
            detail?.repeat &&
            (command.type !== 'card.move' || detail.listId !== command.toListId)
          ) {
            const record = (await product.readIkuKanbanBodies('card', command.id))[0];
            if (record?.bodyPath)
              return writeKanbanCommand(command, {
                [record.id]: (await labelTarget(record.id)).source,
              });
          }
        }
        return writeKanbanCommand(command);
      };
      const historyWithFiles = (action: 'undo' | 'redo', scope?: string) =>
        withLabelWrite(
          'history',
          async ({ resumeCardFileWrites, labelTarget: readLabelTarget, publishFileWork }) => {
            const pending = (await product.readIkuKanbanFileWork()).filter(
              (work) => !scope || work.boardId === scope,
            );
            for (const work of pending) await resumeCardFileWrites(work.effect.cardId);
            const next = await product.peekIkuKanbanFileHistory(action, scope);
            for (const work of next)
              if (work.effect.kind === 'body-create') {
                if (action === 'undo') {
                  const { source } = await readLabelTarget(work.effect.cardId);
                  await product.captureIkuKanbanCreatedBody(work.id, source);
                } else if (!work.effect.path || (await bodyFiles.pathExists(work.effect.path))) {
                  throw new Error('正文目标已被占用，已保留现有文件；无法重做创建。');
                }
              }
            const fileHistory = await product.prepareIkuKanbanFileHistory(
              action,
              scope,
              next.map((work) => work.id),
            );
            for (const work of fileHistory) await publishFileWork(work, false);
            const result = fileHistory.length
              ? { ...(await product.finishIkuKanbanFileWork(fileHistory[0]!.id)), applied: true }
              : await (action === 'undo'
                  ? product.undoIkuKanban(scope)
                  : product.redoIkuKanban(scope));
            for (const id of result.renamedCardIds ?? []) {
              const record = (await product.readIkuKanbanBodies('card', id))[0];
              if (!record?.bodyPath) continue;
              try {
                const file = await bodyFiles.rename(record, record.title);
                await bindRenamedBody(record, file);
              } catch (cause) {
                throw new Error(
                  '卡片标题已更新，但正文文件改名未完成；原笔记及关联保留，请检查文件后重试标题保存。',
                  { cause },
                );
              }
            }
            return result;
          },
        );

      const composed = {
        settleKanbanFileWrites: () =>
          files.withLabelWrite('settle', (publication) => publication.settleFileWrites()),
        withProjectFileWrite: files.withLabelWrite.bind(files),
        getPreviewSession: media.getPreviewSession.bind(media),
        hasPendingRebuild: () => runtime.hasPendingRebuild?.() ?? false,
        scanAll: async (signal: AbortSignal, progress?: WorkspaceTaskProgressAdmission) => {
          await jobs.run({
            name: LIBRARY_SCAN_JOB,
            data: progress ? { signal, progress } : signal,
          });
        },
        openSystemPath: (path: string) => sourceHost.openProductTarget(path, 'open'),
        kanban: {
          ...attachmentActions,
          async prepareAttachments(cardId, callerSignal, onPrepared, attachmentIds, body) {
            const signal = AbortSignal.any([callerSignal, generationSignal]);
            // The accepted Host promise witnesses both branches through actual completion.
            const results = await Promise.allSettled([
              attachmentActions.prepareAttachments(cardId, signal, onPrepared, attachmentIds, body),
              (async () => {
                if (!body?.missingItemIds?.length) return;
                const card = await product.getIkuKanbanCard(cardId, []);
                signal.throwIfAborted();
                if (!card?.bodyFileItemId) return;
                const itemId = parseItemId(card.bodyFileItemId);
                // Share in-flight repair only. A later visibility window must use current file facts.
                const client = (libraryQueryClient ??= getQueryClient());
                const items = [...new Set(body.missingItemIds)].toSorted();
                for (let offset = 0; offset < items.length; offset += 128) {
                  const batch = items.slice(offset, offset + 128);
                  await readQueryResource(
                    client,
                    [...IKU_KANBAN_QUERY_KEY, 'body-reference-repair', itemId, batch],
                    async (request) => {
                      const repaired = await runtime.repairMissingBodyReferences(
                        itemId,
                        AbortSignal.any([request, generationSignal]),
                        batch,
                      );
                      if (repaired && !generationSignal.aborted) {
                        support.cards(new Set([cardId]));
                        support.collection();
                      }
                    },
                    signal,
                  );
                  signal.throwIfAborted();
                }
              })(),
            ]);
            const failure = results.find((result) => result.status === 'rejected');
            if (failure) throw failure.reason;
          },
          async addAttachment(input, onPending, signal) {
            if (!input.asCover) {
              const attachment = await attachmentActions.addAttachment(input, onPending, signal);
              if (attachment && isIkuKanbanCoverAttachment(attachment)) support.collection();
              return attachment;
            }
            const itemId = input.itemId;
            if (!itemId || input.directory || input.purpose !== 'reference')
              throw new Error('KANBAN_COVER_LINK_REQUIRED');
            return registerLinkedCover(input.cardId, parseItemId(itemId), signal, onPending);
          },
          async serveAttachmentHtml(cardId, id, callerSignal, activityId) {
            const signal = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
            const path = await attachmentActions.resolveAttachmentPath(cardId, id, activityId);
            signal.throwIfAborted();
            const { serveNativeHtml } = await loadNativeWebViewer();
            return serveNativeHtml(path, signal);
          },
          async openBoardFolder(id: string) {
            const board = (await product.listIkuKanbanBoards()).find(
              (candidate) => candidate.id === id,
            );
            if (!board || board.bodyFolder === undefined)
              throw new Error('KANBAN_PROJECT_FOLDER_UNAVAILABLE');
            const path = await bodyFiles.projectFolderPath(board.bodyFolder);
            if (!path) throw new Error('项目文件夹不存在。');
            await sourceHost.openProductTarget(path);
          },
          recordAttachmentBatch: product.recordIkuKanbanAttachmentBatch.bind(product),
          async loadAttachmentPreview(cardId, id, callerSignal, activityId, purpose = 'cover') {
            const signal = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
            signal.throwIfAborted();
            const { attachment, file } = await attachmentActions.readMedia(cardId, id, activityId);
            const video = isLibraryVideoPath(file.sourcePath);
            const pdf = nativeDocumentFormat(file.sourcePath) === 'pdf';
            if (!video && !isIkuKanbanCoverAttachment(attachment)) return null;
            if (purpose === 'original') {
              signal.throwIfAborted();
              return video || pdf
                ? null
                : {
                    source: { path: file.sourcePath, size: file.size, mtimeMs: file.mtimeMs },
                    uri: file.uri,
                    animation: 'unavailable' as const,
                  };
            }
            const result = await loadCoverPreview({
              ...file,
              cacheRoot: mediaCacheRoot,
              purpose: 'attachment-cover',
              signal,
            });
            signal.throwIfAborted();
            return {
              source: { path: file.sourcePath, size: file.size, mtimeMs: file.mtimeMs },
              uri:
                result.status === 'ready'
                  ? bodyFiles.mediaUrl({ kind: 'derived', path: result.path }, file)
                  : null,
              animation: 'unavailable' as const,
              ...(result.status === 'unavailable' && result.reason !== 'unsupported'
                ? { unavailable: true as const }
                : {}),
            };
          },
          async mountAttachmentMedia(cardId, id, target, callerSignal, activityId, presentation) {
            const signal = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
            signal.throwIfAborted();
            const { file } = await attachmentActions.readMedia(cardId, id, activityId);
            if (presentation !== 'inline-audio' && !isLibraryVideoPath(file.sourcePath))
              throw new Error('MEDIA_ITEM_NOT_AVAILABLE');
            signal.throwIfAborted();
            return mountMedia(file, target, signal, presentation);
          },
          prepareBodyWebPreviews: (urls, publish, signal, visibleUrls) =>
            webPreviews.prepare(urls, publish, signal, false, visibleUrls),
          refreshBodyWebPreview: (url, signal) => webPreviews.refresh(url, signal),
          async offerReadyCover(id, candidate, readyObservedAt, callerSignal) {
            const signal = AbortSignal.any([callerSignal, generationSignal]);
            await submitAutoCover(id, candidate, signal, { readyObservedAt });
          },
          async setBodyWebCover(id, url, manualLink) {
            const preview = await webPreviews.get(url, generationSignal);
            generationSignal.throwIfAborted();
            if (!preview.cover) throw new Error('KANBAN_PREVIEW_IMAGE_MISSING');
            await saveCover(
              id,
              preview.cover,
              !manualLink,
              undefined,
              generationSignal,
              manualLink ? { manualWeb: true } : undefined,
            );
          },
          async saveReferenceLink(input, signal) {
            const combined = AbortSignal.any([signal, productSourceDisposalController.signal]);
            combined.throwIfAborted();
            const current = await product.getIkuKanbanCard(input.cardId, ['attachments']);
            if (!current) throw new Error('KANBAN_CARD_MISSING');
            const key = ikuKanbanWebUrlKey(input.url);
            if (
              current.referenceLinks?.some(
                (link) => !link.bodyWeb && ikuKanbanWebUrlKey(link.url) === key,
              )
            )
              return;
            let preview: Awaited<ReturnType<typeof webPreviews.get>> | null = null;
            try {
              preview = await webPreviews.get(input.url, combined, true);
            } catch {
              combined.throwIfAborted();
            }
            combined.throwIfAborted();
            const link = { ...input, title: preview?.title ?? input.url.slice(0, 300) };
            if (!preview?.cover) {
              await runtime.runCoverWrite(() => product.saveIkuKanbanWebLink(link), combined, true);
              return;
            }
            await attachmentActions.savePreview(
              input.cardId,
              preview.cover,
              async (metadata) => {
                combined.throwIfAborted();
                const result = await runtime.runCoverWrite(
                  () => product.saveIkuKanbanWebLink({ ...link, attachment: metadata }),
                  combined,
                  true,
                );
                if (!result.attachmentId) throw new Error('KANBAN_ATTACHMENT_MISSING');
                return { id: result.attachmentId };
              },
              combined,
            );
          },
          async addCoverFromFile(id: string) {
            const [path] = await sourceHost.pickProductFiles!(false);
            if (!path) return;
            productSourceDisposalController.signal.throwIfAborted();
            await saveCover(id, {
              bytes: ownVaultWriteSnapshot(await readFile(path)),
              filename: basename(path),
              mime: imagePreviewMimeType(path) ?? null,
              sourceUrl: null,
              sourceTitle: null,
            });
          },
          async addCoverFromUrl(
            id: string,
            url: string,
            signal: AbortSignal,
            onPhase: ((phase: IkuKanbanCoverPhase) => void) | undefined,
            commit: (save: () => Promise<void>) => Promise<void>,
          ) {
            if (!(await preferences.load()).kanbanLinkPreviews)
              throw new Error('KANBAN_PREVIEW_CONSENT_REQUIRED');
            const combined = AbortSignal.any([signal, productSourceDisposalController.signal]);
            const result = await webPreviews.fetchCover(url, combined, onPhase);
            combined.throwIfAborted();
            await commit(async () => {
              combined.throwIfAborted();
              onPhase?.('saving');
              await saveCover(id, result, false, undefined, combined);
            });
          },
          ensureCardBody: files.ensureCardBody.bind(files),
          replaceBoardTag: (boardId, from, to, color) =>
            withLabelWrite(boardId, async (publication) => {
              if (!isObsidianTagLabel(from) || !isObsidianTagLabel(to))
                throw new Error('INVALID_TAG_NAME');
              const sourceKey = normalizeTag(from);
              if (sourceKey === normalizeTag(to)) throw new Error('KANBAN_LABEL_SAME_NAME');
              let applied = false;
              const records = await product.readIkuKanbanBodies('board', boardId, sourceKey);
              for (const { id } of records) {
                await publication.resumeCardFileWrites(id);
                const { tags } = await publication.labelTarget(id);
                if (!tags.some((tag) => normalizeTag(tag) === sourceKey)) continue;
                const work = await product.prepareIkuKanbanLabelWrite(
                  {
                    type: 'card.setLabels',
                    id,
                    labelIds: [],
                    replaceLabel: { boardId, from, to, color },
                  },
                  tags,
                );
                await publication.publishFileWork(work, false);
                await product.finishIkuKanbanFileWork(work.id);
                applied = true;
              }
              if (!applied) throw new Error('KANBAN_LABEL_NOT_IN_BOARD');
              await publishGlobalTagColor(await product.setGlobalTagColor(to, color));
            }),
          listBoards: product.listIkuKanbanBoards.bind(product),
          getBoard: product.getIkuKanbanBoard.bind(product),
          async readCard(
            id: string,
            sections: readonly import('@/core/1ku-kanban/card-detail-contract').IkuKanbanDetailSection[],
          ) {
            if (
              (await product.readIkuKanbanFileWork(id)).some(
                (work) => !isPendingKanbanBodyCreation(work),
              )
            )
              await withLabelWrite(id, ({ resumeCardFileWrites }) =>
                resumeCardFileWrites(id),
              ).catch((cause) => runtimeDiagnostics.error('KANBAN_FILE_WRITE_PENDING', cause));
            const card = await product.getIkuKanbanCard(id, sections);
            if (!card) return null;
            // Display from the committed snapshot. Source observation and file actions qualify disk targets.
            const bodyAttachments = card.bodyAttachments?.map(
              ({ displayBinding, ...attachment }) => {
                if (!displayBinding) return attachment;
                const { kind, root, scope } = displayBinding;
                if (
                  kind === 'VAULT'
                    ? !(plugin.app.vault.adapter instanceof FileSystemAdapter)
                    : !isAbsolute(root)
                )
                  return attachment;
                try {
                  const { path } = projectProductDisplayLocation(kind, root, scope);
                  return { ...attachment, displayPath: bodyFiles.absoluteTargetPath(path) };
                } catch (cause) {
                  runtimeDiagnostics.error('KANBAN_ATTACHMENT_DISPLAY_LOCATION_FAILED', cause);
                  return attachment;
                }
              },
            );
            return {
              ...card,
              ...(bodyAttachments ? { bodyAttachments } : {}),
              attachments: card.attachments.map((attachment) => ({
                ...attachment,
                resourceUrl: bodyFiles.attachmentUrl(attachment),
              })),
            };
          },
          ensureFileDetails: (itemId) => product.ensureFileDetails(itemId),
          readFileMediaMetadata: (itemId) => product.readItemMediaMetadata(itemId),
          async loadCoverPreview(cover, callerSignal) {
            const signal = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
            signal.throwIfAborted();
            try {
              if ('urlKey' in cover) {
                const readSource = () =>
                  webPreviews.readCoverSource(cover.urlKey, cover.coverUri, signal, cover.kind);
                let source = await readSource();
                const load = (input: NonNullable<typeof source>) =>
                  loadCoverPreview(
                    {
                      ...input,
                      cacheRoot: mediaCacheRoot,
                      purpose: 'card-cover',
                      signal,
                    },
                    'prepare',
                    cover.kind ? undefined : true,
                  );
                let result = source && (await load(source));
                if (
                  !cover.kind &&
                  (!result || result.status === 'unavailable' || result.status === 'io-error')
                ) {
                  if (await webPreviews.repair(cover.urlKey, cover.coverUri, signal)) {
                    const repaired = await readSource();
                    if (repaired) {
                      source = repaired;
                      result = await load(source);
                    }
                  }
                }
                signal.throwIfAborted();
                return result?.status === 'ready'
                  ? bodyFiles.mediaUrl({ kind: 'derived', path: result.path }, source ?? undefined)
                  : null;
              }
              if (!cover.coverPath) return null;
              return await bodyFiles.coverPreviewUrl(
                cover.coverPath,
                mediaCacheRoot,
                loadCoverPreview,
                signal,
                cover.coverLinked === true,
              );
            } catch (cause) {
              signal.throwIfAborted();
              runtimeDiagnostics.error('KANBAN_COVER_PREVIEW_FAILED', cause);
              return null;
            }
          },
          getArchived: product.getIkuKanbanArchived.bind(product),
          async mutateBatch(commands) {
            // File actions cannot join a SQLite-only transaction; don't silently bypass their confirmation.
            for (const command of commands) {
              if (command.type === 'card.move') {
                const body = files.pendingBodyCompletion(command.id);
                if (body) await body;
              }
              if (command.type === 'card.setLabels')
                throw new Error('标签需要同步正文文件，请逐项操作。');
              if (command.type === 'attachment.delete') throw new Error('附件文件操作请逐项执行。');
              if (command.type === 'board.delete') throw new Error('项目目录操作请逐项执行。');
              const scope =
                command.type === 'list.delete'
                  ? 'list'
                  : command.type === 'card.delete' ||
                      (command.type === 'card.update' && command.patch.title !== undefined)
                    ? 'card'
                    : null;
              if (
                scope &&
                (await product.readIkuKanbanBodies(scope, (command as { id: string }).id)).some(
                  (record) => record.bodyPath,
                )
              )
                throw new Error('关联本地文件的删除或改名请逐项操作。');
            }
            const result = await product.mutateIkuKanbanBatch(commands, true);
            try {
              for (let index = 0; index < result.length; index++)
                await createBodyFiles([
                  ...(commands[index]!.type === 'card.create' ? [result[index]!.id] : []),
                  ...(result[index]!.createdCardIds ?? []),
                ]);
            } catch (cause) {
              await support.refresh(
                kanbanMutationQueryFilters(
                  result.map((entry) => entry.changes),
                  libraryQueryClient?.getQueryCache(),
                ),
              );
              throw cause;
            }
            if (commands.some(({ type }) => type === 'card.delete' || type === 'list.delete'))
              await runtime.refreshSourceConsumers();
            for (const command of commands)
              if (command.type === 'card.update' && command.patch.coverAttachmentId === null)
                await publishClearedCover(command.id);
            if (
              commands.some(
                (command) =>
                  command.type === 'card.update' &&
                  typeof command.patch.coverAttachmentId === 'string',
              )
            )
              support.collection();
            return result;
          },
          undoStatus: product.getIkuKanbanUndoStatus.bind(product),
          async undo(scope) {
            const result = await historyWithFiles('undo', scope);
            await runtime.refreshSourceConsumers();
            support.collection();
            return result;
          },
          async redo(scope) {
            const result = await historyWithFiles('redo', scope);
            await runtime.refreshSourceConsumers();
            support.collection();
            return result;
          },
          getAgenda: product.getIkuKanbanAgenda.bind(product),
          listTemplates: product.listIkuKanbanTemplates.bind(product),
          async saveTemplate(input) {
            const records = await product.readIkuKanbanBodies(input.kind, input.sourceId);
            const bodySources: Record<string, string> = {};
            for (const record of records)
              if (record.bodyPath) bodySources[record.id] = (await labelTarget(record.id)).source;
            return product.saveIkuKanbanTemplate(input, bodySources);
          },
          renameTemplate: product.renameIkuKanbanTemplate.bind(product),
          deleteTemplate: product.deleteIkuKanbanTemplate.bind(product),
          async instantiateTemplate(input) {
            const result = await product.instantiateIkuKanbanTemplate(input, true);
            try {
              await createBodyFiles(result.createdCardIds ?? []);
            } catch (cause) {
              await support.refresh(
                kanbanMutationQueryFilters(
                  [
                    {
                      kind: 'FULL',
                      scope: { kind: 'BOARD', id: result.boardId },
                      reason: 'template committed before body publication failed',
                    },
                  ],
                  libraryQueryClient?.getQueryCache(),
                ),
              );
              throw cause;
            }
            return result;
          },
          async mutate(input) {
            const result = await mutateKanban(input);
            if (input.type === 'card.update' && input.patch.coverAttachmentId === null)
              await publishClearedCover(input.id);
            if (
              input.type === 'card.update' &&
              (typeof input.patch.coverAttachmentId === 'string' ||
                input.patch.referenceLinks !== undefined) &&
              !('coverSelection' in result)
            )
              support.collection();
            if (
              ['attachment.delete', 'card.delete', 'list.delete', 'board.delete'].includes(
                input.type,
              ) ||
              (input.type === 'card.update' && input.patch.archived !== undefined) ||
              (input.type === 'list.update' && input.patch.closed !== undefined) ||
              (input.type === 'board.update' && input.patch.archived !== undefined)
            )
              await runtime.refreshSourceConsumers();
            return {
              ...result,
              changes: result.changes ?? {
                kind: 'FULL' as const,
                scope: result.boardId
                  ? { kind: 'BOARD' as const, id: result.boardId }
                  : { kind: 'DETAIL' as const, id: result.id },
                reason: 'Main file-journal compatibility commit',
              },
            };
          },
        } satisfies IkuKanbanCapability,
        ensureMetadataCoverCandidates: runtime.ensureMetadataCoverCandidates.bind(runtime),
        scanMediaCovers: async (
          progress?: WorkspaceTaskProgressAdmission,
          signal = generationSignal,
        ) => {
          const settle = progress?.start('covers');
          let succeeded = false;
          let failed = false;
          const observe =
            settle &&
            ((id: ItemId, status: JobStatus) => {
              if (status === JobStatus.Success) {
                succeeded = true;
                progress?.advance('covers', [id]);
              }
              if (status === JobStatus.Failed) failed = true;
            });
          try {
            await jobs.run({
              name: MEDIA_SCAN_JOB,
              data: { notify: true, ...(observe ? { observe } : {}) },
            });
          } catch (cause) {
            failed = true;
            throw cause;
          } finally {
            settle?.(signal.aborted ? 'skipped' : failed ? 'warn' : succeeded ? 'done' : 'skipped');
          }
        },
        scanMediaGeocode: async (signal: AbortSignal, observe?: (itemId: ItemId) => void) => {
          await jobs.run({
            name: METADATA_GEOCODE_SCAN_JOB,
            data: { signal, ...(observe ? { observe } : {}) },
          });
        },
        repairMediaCover: (id: ItemId) => media.generateItems([id], false, { notify: true }),
        refreshMediaFact: async (id: ItemId, revision: number, signal: AbortSignal) => {
          const [item] = await product.readItemsById([id]);
          signal.throwIfAborted();
          if (item?.continuity === 'PRESENT' && item.contentFactsRevision === revision)
            await runtime.refreshItems([id]);
          return true;
        },
        correctMediaDuration: async (...args: Parameters<MediaService['correctDuration']>) => {
          if (!(await media.correctDuration(...args))) return undefined;
          const [previous, , durationSeconds] = args;
          support.publishMediaDuration(previous, durationSeconds);
          return durationSeconds;
        },
        relatedItems: runtime.relatedItems,
        readRelatedItems: product.readRelatedItemReferences.bind(product),
        listGlobalTags: product.listGlobalTags.bind(product),
        listSearchableTags: product.listSearchableTags.bind(product),
        readExternalMarkdownTags: product.readExternalMarkdownTags.bind(product),
        readBoundFileLinks: product.readBoundFileLinks.bind(product),
        readLocalLinkCandidates: product.readLocalLinkCandidates.bind(product),
        readExternalMarkdownLinkTargets: runtime.readExternalMarkdownLinkTargets.bind(runtime),
        createGlobalTag: product.createGlobalTag.bind(product),
        setGlobalTagColor: product.setGlobalTagColor.bind(product),
        updateGlobalTag: product.updateGlobalTag.bind(product),
        removeSpaceRootMount: runtime.removeSpaceRootMount.bind(runtime),
        addSpaceMountExclusion: runtime.addSpaceMountExclusion.bind(runtime),
        readNavigationChildren: sourceHost.readChildren,
        readCommittedIdentity: async () => (await product.readDomainSnapshot('SPACE_NAMES')).spaces,
        readNavigationLkg: product.readNavigationLkg.bind(product),
        writeNavigationLkg: product.writeNavigationLkg.bind(product),
        async readCommittedSpaceState() {
          const snapshot = await product.readDomainSnapshot('MOUNT_TOPOLOGY');
          const device = await product.readDeviceSourceState();
          const resolveRoute =
            sourceHost.createRouteBatch?.() ?? sourceHost.resolveRuntimeRoute.bind(sourceHost);
          const currentRoutes = await Promise.all(
            snapshot.sources.map(async (source) => ({
              sourceId: source.sourceId,
              route: await resolveRoute(
                device.sources[source.sourceId]?.binding?.rootRealPath,
                source.targetKind,
                source,
              ),
            })),
          );
          const missingSources = (
            await Promise.all(
              snapshot.sources.map(async (source): Promise<ProductRecoverySource | null> => {
                const route = currentRoutes.find(
                  (entry) => entry.sourceId === source.sourceId,
                )!.route;
                if (
                  route.kind !== 'UNAVAILABLE' &&
                  (source.targetKind !== 'FILE' ||
                    (await sourceHost.resolveProductTarget(route, 'FILE')) !== null)
                )
                  return null;
                const path =
                  source.externalLocator ??
                  device.sources[source.sourceId]?.binding?.rootRealPath ??
                  source.vaultLocator;
                return {
                  sourceId: source.sourceId,
                  targetKind: source.targetKind,
                  name: (path && physicalRootDisplayName(path)) || source.sourceId,
                };
              }),
            )
          ).filter((source): source is ProductRecoverySource => source !== null);
          return {
            spaces: snapshot.spaces,
            sources: snapshot.sources,
            currentRoutes,
            missingSources,
            projection: await product.readSpaceMountProjection(),
          };
        },
        ensureInitialProductReady: (request?: KnowledgeQuery, signal?: AbortSignal) =>
          request && request.scope.kind !== 'GLOBAL'
            ? runtime.ensureQuerySourceReady(request, signal)
            : Promise.resolve(),
        async setObservationActive(active: boolean) {
          await runtime.setObservationActive(active);
          if (active) webPreviews.observe();
        },
        reconcileTransport: runtime.reconcileTransport.bind(runtime),
        reconcileEnabledSources: runtime.reconcileEnabledSources.bind(runtime),
        createSpace: (name: string, logoRef?: string) => runtime.createSpace(name, logoRef),
        updateSpaceProfile: (
          spaceId: Parameters<typeof runtime.updateSpaceProfile>[0],
          name: string,
          logoRef?: string,
        ) => runtime.updateSpaceProfile(spaceId, name, logoRef),
        deleteSpace: (spaceId: Parameters<typeof runtime.deleteSpace>[0]) =>
          runtime.deleteSpace(spaceId),
        addSpaceRootMounts: runtime.addSpaceRootMounts.bind(runtime),
        readFileFields: runtime.readFileFields.bind(runtime),
        markdownPropertyRecovery: product.markdownPropertyRecovery.bind(product),
        officeDocuments: bodyFiles.officeDocuments,
        writeOfficeDocument: files.withDocumentWrite.bind(files),
        refreshItems: runtime.refreshItems.bind(runtime),
        writeFileFields: runtime.writeFileFields.bind(runtime),
        queryProductTargetRecovery: runtime.queryProductTargetRecovery.bind(runtime),
        locateProductTarget: runtime.locateProductTarget.bind(runtime),
        relinkProductTargets: runtime.relinkProductTargets.bind(runtime),
        unlinkDirectorySource: runtime.unlinkDirectorySource.bind(runtime),
        openResolvedProductTarget: runtime.openResolvedProductTarget.bind(runtime),
        resolveVaultItem: runtime.resolveVaultItem.bind(runtime),
        resolveItemFile: runtime.resolveItemFile.bind(runtime),
        readItemDisplayLocations: runtime.readItemDisplayLocations.bind(runtime),
        previewPhysicalDelete: runtime.previewPhysicalDelete.bind(runtime),
        deletePhysicalTarget: runtime.deletePhysicalTarget.bind(runtime),
        search: search.search,
        dispose: () => app.close(),
      };

      generationSignal.throwIfAborted();
      knowledgeQueryRepository = product;
      app
        .get(DatabaseBackupService)
        .start(searchHostScheduling, () => !initialSourceReconcilePending && !terminal);
      return composed;
    } catch (cause) {
      if (!generationSignal.aborted) {
        enterUnhandledStartupError(cause, false);
        if (!databaseLifecycleInteraction.locked)
          databaseLifecycleInteraction.presentStartupFailure(
            { ...recoveryFailure(cause), directory: dirname(canonicalMainPath) },
            scheduleTerminalPresentation,
          );
      }
      await workspaceManagementPromise?.then((app) => app.close()).catch(() => undefined);
      return null;
    }
  };
  let productSourceRuntimePromise: ReturnType<typeof createProductSourceRuntime> | null = null;
  // Availability witness for this same instance, not a second runtime/cache. Closing must
  // not await an unfinished initializer before abort can settle its layout/recovery gates.
  let productSourceRuntime: Awaited<ReturnType<typeof createProductSourceRuntime>> = null;
  let initialSourceReconcileScheduled = false;
  let initialSourceReconcilePromise: Promise<void> | null = null;
  let viewObservationController: AbortController | null = null;
  const ensureProductSourceRuntime = async () => {
    const generationSignal = productSourceDisposalController.signal;
    generationSignal.throwIfAborted();
    if (disposed) return null;
    const openingSignal = viewObservationController?.signal;
    generationSignal.throwIfAborted();
    if (openingSignal?.aborted && !productSourceRuntimePromise) return null;
    if (terminal) {
      return null;
    }
    if (!productSourceRuntimePromise) {
      const attempt = createProductSourceRuntime();
      productSourceRuntimePromise = attempt;
      void attempt.catch((cause: unknown) => {
        if (!generationSignal.aborted)
          runtimeDiagnostics.error('IKU_P008_PRODUCT_SOURCE_RUNTIME_FAILED', cause);
      });
    }
    try {
      const runtime = await productSourceRuntimePromise;
      generationSignal.throwIfAborted();
      if (terminal) {
        return null;
      }
      productSourceRuntime = runtime;
      return runtime;
    } catch (cause) {
      if (terminal) return null;
      throw cause;
    }
  };
  let localFolderDialog: Promise<string | null> | undefined;
  const pickLocalDirectory = async (callerSignal: AbortSignal) => {
    const signal = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
    if (localFolderDialog || signal.aborted) return null;
    const runtime = await ensureProductSourceRuntime();
    if (!runtime || signal.aborted || localFolderDialog || !workspaceManagement) return null;
    const host =
      workspaceManagement.get<ReturnType<typeof createProductSourcePlatformCapabilities>>(
        WORKSPACE_SOURCE_HOST,
      );
    const dialog = host.pickProductTarget('DIRECTORY', undefined, signal);
    localFolderDialog = dialog;
    return new Promise<string | null>((settle, reject) => {
      const stopWaiting = () => settle(null);
      const finish = () => {
        signal.removeEventListener('abort', stopWaiting);
        if (localFolderDialog === dialog) localFolderDialog = undefined;
      };
      signal.addEventListener('abort', stopWaiting, { once: true });
      if (signal.aborted) stopWaiting();
      void dialog.then(
        (path) => {
          finish();
          settle(signal.aborted ? null : path);
        },
        (cause: unknown) => {
          finish();
          if (signal.aborted) settle(null);
          else reject(cause);
        },
      );
    });
  };
  const teardownGeneration = (releaseViewSession = false): Promise<void> => {
    if (teardownPromise) return teardownPromise;
    const runtimePromise = productSourceRuntimePromise;
    const repository = databaseRepository;
    const managementPromise = workspaceManagementPromise;
    databaseRepository = null;
    workspaceManagementPromise = null;
    workspaceManagement = null;
    const reconcilePromise = initialSourceReconcilePromise;
    // Capture dependencies before awaiting anything. Plugin disable during last-View
    // release must not add a View close promise that is itself awaiting this teardown.
    const consumerExits = releaseViewSession
      ? [spaceUiDisposalPromise]
      : [viewDisposalPromise, spaceUiDisposalPromise, preferenceDisposalPromise];
    productSourceRuntimePromise = null;
    productSourceRuntime = null;
    productSourceFoundationPromise = null;
    initialSourceReconcileScheduled = false;
    initialSourceReconcilePromise = null;
    viewObservationController?.abort();
    viewObservationController = null;
    productSourceDisposalController.abort();
    taskProgress.clear();
    // Fault recovery keeps live consumers. Terminal plugin exit releases the whole captured
    // client after their exit, rather than removing individual families underneath them.
    if (!disposed && !releaseViewSession) {
      void libraryQueryClient?.cancelQueries({ queryKey: IKU_KANBAN_QUERY_KEY });
      libraryQueryClient?.removeQueries({ queryKey: IKU_KANBAN_QUERY_KEY });
      void libraryQueryClient?.cancelQueries({ queryKey: LIBRARY_QUERY_KEY });
      libraryQueryClient?.removeQueries({ queryKey: LIBRARY_QUERY_KEY });
      void libraryQueryClient?.cancelQueries({ queryKey: LIBRARY_COVER_QUERY_KEY });
      libraryQueryClient?.removeQueries({ queryKey: LIBRARY_COVER_QUERY_KEY });
    }
    const attempt = (async () => {
      try {
        const exits = await Promise.allSettled([reconcilePromise, ...consumerExits]);
        // Direct Host queries, cover IO and recovery can outlive their cancelled query.
        // Their original promises, not the AbortSignal or Query state, are the exit witness.
        while (acceptedHostWork.size) await Promise.allSettled(acceptedHostWork);
        const runtime = await runtimePromise?.catch(() => null);
        exits.push(...(await Promise.allSettled([(async () => runtime?.dispose())()])));
        const failedExit = exits.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (failedExit) throw failedExit.reason;
      } finally {
        try {
          const management = await managementPromise?.catch(() => null);
          await management?.close();
        } finally {
          try {
            await repository?.shutdown();
          } finally {
            knowledgeQueryRepository = null;
          }
        }
      }
    })().finally(() => {
      if (teardownPromise === attempt && !disposed && !releaseViewSession) teardownPromise = null;
      markerWriter = null;
      terminal = null;
      if (!disposed && !releaseViewSession) productSourceDisposalController = new AbortController();
    });
    teardownPromise = attempt;
    return attempt;
  };
  const requestIkuKanban = <T>(
    operation: (capability: IkuKanbanCapability, signal: AbortSignal) => Promise<T>,
  ) =>
    acceptHostWork(async () => {
      const signal = productSourceDisposalController.signal;
      signal.throwIfAborted();
      libraryQueryClient ??= getQueryClient();
      const runtime = await ensureProductSourceRuntime();
      signal.throwIfAborted();
      if (!runtime) throw new Error('IKU_KANBAN_RUNTIME_UNAVAILABLE');
      return operation(runtime.kanban, signal);
    });
  // @hard-rule #53: movement completion includes the existing Query refresh before preview release.
  // Unrelated writes/refactors must preserve this ordering and original admission/drain;
  // changing drag completion requires explicit drag authorization (lifecycle §8.9.47.13).
  const writeIkuKanban = <T>(
    operation: (capability: IkuKanbanCapability) => Promise<T>,
    filters: InvalidateQueryFilters | ((result: T) => InvalidateQueryFilters),
    waitForRefresh = false,
  ) =>
    requestIkuKanban(async (capability, signal) => {
      const result = await operation(capability);
      if (!signal.aborted) {
        const refresh = workspaceManagement
          ?.get(NotificationSupport)
          .refresh(typeof filters === 'function' ? filters(result) : filters)
          .catch((cause) => runtimeDiagnostics.error('IKU_KANBAN_REFRESH_FAILED', cause));
        // Drag previews and the create input hand off to refreshed Query data before release.
        if (waitForRefresh) await refresh;
      }
      return result;
    });
  const queryKnowledge: KnowledgeQueryRepository['query'] = (request, callerSignal) =>
    acceptHostWork(async () => {
      const generationSignal = productSourceDisposalController.signal;
      const signal = callerSignal
        ? AbortSignal.any([generationSignal, callerSignal])
        : generationSignal;
      signal.throwIfAborted();
      const runtime = await ensureProductSourceRuntime();
      signal.throwIfAborted();
      if (!runtime || !knowledgeQueryRepository) {
        throw new Error('KNOWLEDGE_QUERY_RUNTIME_UNAVAILABLE');
      }
      await runtime.ensureInitialProductReady(request, signal);
      signal.throwIfAborted();
      const result = await knowledgeQueryRepository.query(request);
      signal.throwIfAborted();
      let enriched = result;
      if (result.kind === 'ROWS' && request.display?.host) {
        const hostProjection = request.display.host;
        const edges =
          hostProjection.links || hostProjection.backlinks
            ? await runtime.readBoundFileLinks(
                result.rows.map(({ reference }) => reference.itemId),
                hostProjection,
                'spaceId' in request.scope ? request.scope.spaceId : undefined,
              )
            : [];
        const references = result.rows.flatMap((row) => [
          row.reference,
          ...(row.display?.coverAttachment ? [row.display.coverAttachment.reference] : []),
          ...(row.display?.coverFileReferences?.map(({ reference }) => reference) ?? []),
        ]);
        for (const edge of edges) {
          references.push(
            {
              itemId: edge.ownerItemId,
              sourceId: edge.ownerSourceId,
              relativeLocator: edge.ownerRelativeLocator,
              assetKind: edge.ownerAssetKind,
              availability: 'PRESENT',
            },
            {
              itemId: edge.targetItemId,
              sourceId: edge.targetSourceId,
              relativeLocator: edge.targetRelativeLocator,
              assetKind: edge.targetAssetKind,
              availability: 'PRESENT',
            },
          );
        }
        const unique = [
          ...new Map(references.map((reference) => [reference.itemId, reference])).values(),
        ];
        const locations: Awaited<ReturnType<typeof runtime.readItemDisplayLocations>>[number][] =
          [];
        for (let offset = 0; offset < unique.length; offset += MAX_KNOWLEDGE_QUERY_LIMIT) {
          const batch = unique.slice(offset, offset + MAX_KNOWLEDGE_QUERY_LIMIT);
          locations.push(
            ...(await (request.display.coverCandidates
              ? runtime.readItemDisplayLocations(batch, true)
              : runtime.readItemDisplayLocations(batch))),
          );
          signal.throwIfAborted();
        }
        enriched = {
          ...result,
          rows: projectLibraryHostDisplay(
            plugin.app,
            result.rows,
            locations,
            hostProjection,
            projectCommittedFileLinks(edges, locations, hostProjection),
          ),
        };
      }
      if (result.kind === 'ROWS' && request.display?.coverCandidates) {
        const pending = result.rows.flatMap((row) =>
          row.display?.coverCandidates?.status === 'PENDING' ? [row.reference.itemId] : [],
        );
        if (pending.length)
          void runtime.ensureMetadataCoverCandidates(pending).catch(() => undefined);
      }
      return enriched;
    });
  const ensureSpaceUiRuntime = (): SpaceUiRuntime => {
    productSourceDisposalController.signal.throwIfAborted();
    if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
    // SpaceUi survives the existing fault-recovery cut. Capture the generation per call,
    // not when this shared facade is first created; entered IO still belongs to that call.
    const accept = <T>(operation: (signal: AbortSignal) => Promise<T>) => {
      const signal = productSourceDisposalController.signal;
      return acceptHostWork(() => operation(signal), signal);
    };
    libraryQueryClient ??= getQueryClient();
    return (spaceUiRuntime ??= createSpaceUiRuntime({
      preferences,
      pickLocalDirectory,
      readCommittedIdentity: () =>
        accept(async () => {
          const runtime = await ensureProductSourceRuntime();
          if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
          return runtime.readCommittedIdentity();
        }),
      readCommittedState: () =>
        accept(async () => {
          const runtime = await ensureProductSourceRuntime();
          if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
          return runtime.readCommittedSpaceState();
        }),
      product: () =>
        accept(async () => {
          const runtime = await ensureProductSourceRuntime();
          if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
          return runtime;
        }),
      queryKnowledge: (request) => accept(() => queryKnowledge(request)),
      publishLogoAsset: (bytes, extension) =>
        accept(async (signal) => {
          const foundation = await ensureProductSourceFoundation();
          signal.throwIfAborted();
          if (!foundation) throw new Error('PRODUCT_SOURCE_FOUNDATION_UNAVAILABLE');
          return foundation.portable.publishAsset(bytes, extension);
        }),
      readLogoAsset: (ref) =>
        accept(async (signal) => {
          const foundation = await ensureProductSourceFoundation();
          signal.throwIfAborted();
          if (!foundation) throw new Error('PRODUCT_SOURCE_FOUNDATION_UNAVAILABLE');
          return foundation.portable.readAsset(ref);
        }),
      readPickerChildren: (parent) =>
        accept(async () => ensureVaultFolderTree().readChildren(parent)),
      readPickerStats: (parent) => accept(() => ensureVaultFolderTree().readStats(parent)),
      subscribePhysicalTree: (listener) => {
        if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
        productSourceDisposalController.signal.throwIfAborted();
        return ensureVaultFolderTree().subscribe(listener);
      },
      readChildren: (route, parent) =>
        accept(async () => {
          const runtime = await ensureProductSourceRuntime();
          if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
          return runtime.readNavigationChildren(route, parent);
        }),
      readNavigationLkg: (key) =>
        accept(async () => {
          const runtime = await ensureProductSourceRuntime();
          if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
          return runtime.readNavigationLkg(key);
        }),
      writeNavigationLkg: (branch) =>
        accept(async () => {
          const runtime = await ensureProductSourceRuntime();
          if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
          return runtime.writeNavigationLkg(branch);
        }),
    }));
  };
  const startViewRuntime = () => {
    if (initialSourceReconcileScheduled) return;
    initialSourceReconcileScheduled = true;
    initialSourceReconcilePending = true;
    const viewController = new AbortController();
    viewObservationController = viewController;
    const viewSignal = viewController.signal;
    const generationSignal = productSourceDisposalController.signal;
    const previousReconcile = initialSourceReconcilePromise;
    const startVaultObservation = () => {
      if (!disposed && !generationSignal.aborted && !viewSignal.aborted)
        ensureVaultFolderTree().start();
    };
    // A frame followed by a task lets the neutral/retained React UI paint before catch-up IO.
    const afterPaint = new Promise<void>((resolvePaint) => {
      const hostWindow = ownerDocument.defaultView;
      if (!hostWindow) {
        resolvePaint();
        return;
      }
      let task: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        hostWindow.cancelAnimationFrame(frame);
        if (task !== null) clearTimeout(task);
        viewSignal.removeEventListener('abort', finish);
        resolvePaint();
      };
      const frame = hostWindow.requestAnimationFrame(() => {
        task = setTimeout(finish, 0);
      });
      viewSignal.addEventListener('abort', finish, { once: true });
    });
    initialSourceReconcilePromise = afterPaint
      .then(async () => {
        if (disposed || generationSignal.aborted || viewSignal.aborted) return;
        if (plugin.app.workspace.layoutReady) startVaultObservation();
        else plugin.app.workspace.onLayoutReady(startVaultObservation);
        const runtime = await ensureProductSourceRuntime();
        if (!runtime || disposed || generationSignal.aborted || viewSignal.aborted) return;
        const reconcileStartedAt = performance.now();
        let progress: WorkspaceTaskProgressAdmission | undefined;
        let releaseGeocodeFeed: (() => void) | undefined;
        let releaseCoversFeed: (() => void) | undefined;
        const runSignal = AbortSignal.any([generationSignal, viewSignal]);
        try {
          await runtime.setObservationActive(true);
          await previousReconcile;
          if (runSignal.aborted) return;
          if (runtime.hasPendingRebuild()) {
            progress = taskProgress.begin('rebuild');
            // Rebuild runs scanMediaCovers and scanMediaGeocode after scanAll;
            // hold content's geocode gate and covers' gate so neither flashes skipped
            // before starting, without blocking Step 4 relations.
            releaseGeocodeFeed = progress.holdFeed('geocode');
            releaseCoversFeed = progress.holdFeed('covers');
          }
          await runtime.scanAll(viewSignal, progress);
          if (generationSignal.aborted || viewSignal.aborted) return;
          // Existing DB-ready/after-paint admission, not a startup timer or Search index hook.
          const finishMetadata = progress?.start('covers');
          let metadataOutcome: 'done' | 'warn' | 'skipped' = 'skipped';
          void runtime
            .ensureMetadataCoverCandidates(
              undefined,
              finishMetadata &&
                ((result, itemId) => {
                  if (result === 'done') progress?.advance('covers', [itemId]);
                  if (metadataOutcome !== 'warn') metadataOutcome = result;
                }),
            )
            .then(
              () => finishMetadata?.(runSignal.aborted ? 'skipped' : metadataOutcome),
              () => finishMetadata?.(runSignal.aborted ? 'skipped' : 'warn'),
            );
          const coverScan = runtime.scanMediaCovers(progress, runSignal).catch((cause) => {
            if (!generationSignal.aborted && !viewSignal.aborted)
              runtimeDiagnostics.error('IKU_LIBRARY_COVER_SCAN_FAILED', cause);
          });
          releaseCoversFeed?.();
          await coverScan;
          if (generationSignal.aborted || viewSignal.aborted) return;
          const finishGeocode = progress?.start('content');
          let geocodeWorked = false;
          try {
            await runtime.scanMediaGeocode(
              runSignal,
              finishGeocode &&
                ((itemId) => {
                  geocodeWorked = true;
                  progress?.advance('content', [itemId]);
                }),
            );
            finishGeocode?.(runSignal.aborted || !geocodeWorked ? 'skipped' : 'done');
          } catch (cause) {
            finishGeocode?.(runSignal.aborted ? 'skipped' : 'warn');
            throw cause;
          } finally {
            releaseGeocodeFeed?.();
          }
          performance.measure('1KU startup: sources.reconcile-replay-required', {
            start: reconcileStartedAt,
            end: performance.now(),
          });
        } catch (cause) {
          if (!generationSignal.aborted && !viewSignal.aborted)
            runtimeDiagnostics.error('IKU_P008_PRODUCT_SOURCE_RECONCILE_FAILED', cause);
        } finally {
          releaseCoversFeed?.();
          releaseGeocodeFeed?.();
          progress?.finish();
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (viewObservationController === viewController || viewObservationController === null) {
          initialSourceReconcilePending = false;
        }
      });
  };

  const onViewOpen = () => {
    libraryLinksResolved ??= plugin.app.metadataCache.on('resolved', () =>
      workspaceManagement?.get(NotificationSupport).resolvedLinks(),
    );
    startViewRuntime();
    syncWorkspaceChrome();
  };
  const releaseViewSession = (): Promise<void> => {
    if (viewSessionDisposalPromise) return viewSessionDisposalPromise;
    // Native View reaches this handoff after unmount/opening settle. Do not wait its
    // onClose here: that close awaits this handoff. Preferences remain plugin-owned.
    const spaceUi = spaceUiRuntime;
    const client = libraryQueryClient;
    const release = (async () => {
      // A scoped mutation can already belong to the old View but still be waiting to enter Main.
      if (client?.isMutating()) await waitForQueryMutations(client);
      spaceUiDisposalPromise = (async () => spaceUi?.dispose())();
      const teardown = teardownGeneration(true);
      await (client ? releaseQueryClient(client, teardown) : teardown);
    })()
      .finally(() => {
        const tree = vaultFolderTree;
        vaultFolderTree = null;
        spaceUiRuntime = null;
        spaceUiDisposalPromise = null;
        libraryQueryClient = null;
        knowledgeQueryRepository = null;
        if (!disposed) {
          teardownPromise = null;
          productSourceDisposalController = new AbortController();
        }
        if (viewSessionDisposalPromise === release) viewSessionDisposalPromise = null;
        tree?.dispose();
      })
      .finally(releaseHeldMainSession);
    viewSessionDisposalPromise = release;
    return release;
  };
  const onViewClose = async () => {
    openViewCount = Math.max(0, openViewCount - 1);
    if (openViewCount === 0) {
      taskProgress.clear();
      const listener = libraryLinksResolved;
      const controller = viewObservationController;
      libraryLinksResolved = null;
      viewObservationController = null;
      initialSourceReconcileScheduled = false;
      const exits = [
        (async () => {
          if (listener) plugin.app.metadataCache.offref(listener);
        })(),
        (async () => controller?.abort())(),
        (async () => vaultFolderTree?.stop())(),
      ];
      if (!disposed) {
        const runtime = productSourceRuntime;
        // Before terminal fencing a new View can still attach the healthy session.
        // Stop the original Product observations before abort closes its admission.
        if (openViewCount === 0 && !disposed) {
          exits.push((async () => runtime?.setObservationActive(false))());
        }
      }
      const results = await Promise.allSettled(exits);
      if (openViewCount === 0 && !disposed)
        results.push(...(await Promise.allSettled([releaseViewSession()])));
      const failures = results.flatMap((exit) => (exit.status === 'rejected' ? [exit.reason] : []));
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, 'IKU_VIEW_SESSION_EXIT_FAILED');
    }
  };

  // @hard-rule Obsidian Host Chrome is PRESERVE by default.
  // Non-Host UI work (Sidebar, icons, hover, motion, layout, page content) must not add,
  // remove, or change Host selectors, body classes, workspace/leaf listeners, active-leaf
  // logic, or lifecycle cleanup. This boundary may change only when the user explicitly
  // requests an Obsidian Host behavior change. Reuse this Host owner/lifecycle; do not
  // create a parallel Runtime, Provider, Store, or state path.
  function syncWorkspaceChrome(): void {
    const active = !disposed && plugin.app.workspace.getActiveViewOfType(IkuWorkspaceView) !== null;
    ownerDocument.body.classList.toggle('iku-obsidian-workspace-active', active);
  }

  const relatedItems: RelatedItemCapability = {
    readItems: (spaceId) =>
      acceptHostWork(async () => {
        const signal = productSourceDisposalController.signal;
        const runtime = await ensureProductSourceRuntime();
        if (!runtime || !knowledgeQueryRepository || signal.aborted)
          throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
        const items: Awaited<ReturnType<RelatedItemCapability['readItems']>>[number][] = [];
        let cursor: string | undefined;
        do {
          const result = await knowledgeQueryRepository.query({
            scope: spaceId ? { kind: 'SPACE', spaceId } : { kind: 'GLOBAL' },
            filters: [],
            sort: [{ field: { kind: 'AVAILABILITY', valueKind: 'TEXT' }, direction: 'ASC' }],
            includeEmptyBuckets: false,
            limit: MAX_KNOWLEDGE_QUERY_LIMIT,
            ...(cursor ? { cursor } : {}),
          });
          if (signal.aborted) throw new Error('RELATED_ITEM_GENERATION_CHANGED');
          if (result.kind !== 'ROWS') throw new Error('RELATED_ITEM_READ_RESULT_INVALID');
          items.push(...result.rows.map((row) => row.reference));
          cursor = result.nextCursor;
        } while (cursor);
        return items;
      }),
    readRelatedItems: (itemId) =>
      acceptHostWork(async () => {
        const signal = productSourceDisposalController.signal;
        const runtime = await ensureProductSourceRuntime();
        if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
        const result = await runtime.readRelatedItems(itemId);
        if (signal.aborted) throw new Error('RELATED_ITEM_GENERATION_CHANGED');
        return result;
      }),
    readCollections: () =>
      acceptHostWork(async () => {
        const signal = productSourceDisposalController.signal;
        const runtime = await ensureProductSourceRuntime();
        if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
        const result = await runtime.readCommittedIdentity();
        if (signal.aborted) throw new Error('RELATED_ITEM_GENERATION_CHANGED');
        return result;
      }),
    addRelatedItems: (itemId, targetItemIds) =>
      acceptHostWork(async () => {
        const runtime = await ensureProductSourceRuntime();
        if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
        await runtime.ensureInitialProductReady();
        await runtime.relatedItems.addRelatedItems(itemId, targetItemIds);
      }),
    removeRelatedItem: (leftItemId, rightItemId) =>
      acceptHostWork(async () => {
        const runtime = await ensureProductSourceRuntime();
        if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
        await runtime.relatedItems.removeRelatedItem(leftItemId, rightItemId);
      }),
    addPhysicalRelatedItems: (itemId) =>
      acceptHostWork(async () => {
        const runtime = await ensureProductSourceRuntime();
        if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
        await runtime.ensureInitialProductReady();
        return runtime.relatedItems.addPhysicalRelatedItems(itemId);
      }),
  };

  const mountMedia = async (
    file: import('../view/media-player').HostVideoFile,
    target: HTMLElement,
    signal: AbortSignal,
    presentation?: 'inline-audio',
  ) => {
    const player = await (
      await getMediaHost()
    ).mount(file, target, signal, undefined, undefined, presentation ?? 'viewport');
    try {
      await player.play();
      signal.throwIfAborted();
    } catch (cause) {
      if (
        signal.aborted ||
        (presentation && !(cause instanceof DOMException && cause.name === 'NotAllowedError'))
      ) {
        await player.detach();
        throw cause;
      }
    }
    return {
      ...(player.subscribePlayback ? { subscribePlayback: player.subscribePlayback } : {}),
      dispose: () => player.detach(),
    };
  };
  const resolveIndexedOpenTarget = (
    reference: import('@/core/knowledge/knowledge-item-reference').KnowledgeItemReference,
    signal?: AbortSignal,
  ) =>
    acceptHostWork(async () => {
      signal?.throwIfAborted();
      const runtime = await ensureProductSourceRuntime();
      signal?.throwIfAborted();
      if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
      return runtime.resolveItemFile(reference.sourceId, reference.itemId, signal);
    }, signal);

  const findLocalCover = async (itemId: ItemId, target: string, signal: AbortSignal) => {
    const runtime = await ensureProductSourceRuntime();
    signal.throwIfAborted();
    if (!runtime) return undefined;
    const [candidate] = await runtime.readLocalLinkCandidates(itemId, [target]);
    signal.throwIfAborted();
    if (!candidate) return undefined;
    const [display] = await runtime.readItemDisplayLocations([candidate], true);
    signal.throwIfAborted();
    return display?.location;
  };

  const resolveOpenFile = async (
    reference: import('@/core/knowledge/native-file-open').NativeFileTarget,
    signal?: AbortSignal,
  ) => {
    signal?.throwIfAborted();
    if ('assetKind' in reference && reference.availability !== 'PRESENT')
      throw new Error('MEDIA_ITEM_NOT_AVAILABLE');
    const vault = plugin.app.vault;
    let sourcePath: string;
    let resource: MediaResourceTarget;
    let info: import('node:fs').Stats | undefined;
    if ('assetKind' in reference) {
      const indexed = await resolveIndexedOpenTarget(reference, signal);
      if (!indexed) throw new Error('MEDIA_ITEM_LOCATION_UNAVAILABLE');
      sourcePath = indexed.path;
      if (indexed.vaultLocator !== undefined) {
        const file = vault.getAbstractFileByPath(indexed.vaultLocator);
        if (!(file instanceof TFile)) throw new Error('MEDIA_ITEM_LOCATION_UNAVAILABLE');
        resource = { kind: 'vault', file, vault };
      } else resource = { kind: 'external', path: sourcePath };
    } else if (reference.kind === 'EXTERNAL_FILE') {
      const path = externalFilePath(reference.path);
      if (!path || !resolveHostExternalFile(vault, reference.path))
        throw new Error('MEDIA_ITEM_LOCATION_UNAVAILABLE');
      const qualified = await qualifyExternalFile(path, signal);
      if (!qualified) throw new Error('MEDIA_ITEM_LOCATION_UNAVAILABLE');
      ({ sourcePath, info } = qualified);
      resource = { kind: 'external', path: sourcePath };
    } else {
      const locator = parseRelativeLocatorKey(reference.path);
      const file = vault.getAbstractFileByPath(locator);
      if (!(file instanceof TFile) || !(vault.adapter instanceof FileSystemAdapter))
        throw new Error('MEDIA_ITEM_LOCATION_UNAVAILABLE');
      sourcePath = resolve(vault.adapter.getBasePath(), locator);
      resource = { kind: 'vault', file, vault };
    }
    signal?.throwIfAborted();
    info ??= await stat(sourcePath);
    signal?.throwIfAborted();
    if (!info.isFile()) throw new Error('MEDIA_ITEM_LOCATION_UNAVAILABLE');
    return { sourcePath, resource, info };
  };

  const markdownLinks: IkuWorkspaceSession['markdownLinks'] = {
    read: (path, targets, signal) =>
      acceptHostWork(async () => {
        if (openViewCount === 0) return undefined;
        const runtime = await ensureProductSourceRuntime();
        signal.throwIfAborted();
        if (openViewCount === 0 || !runtime) return undefined;
        return runtime.readExternalMarkdownLinkTargets(path, targets, signal);
      }, signal),
    subscribe: (listener) => {
      markdownLinkListeners.add(listener);
      return () => {
        markdownLinkListeners.delete(listener);
      };
    },
  };
  const bindView = (view: IkuWorkspaceView): IkuWorkspaceViewLifecycle => ({
    mediaAcceleration: {
      readStatus: () => systemFfmpeg?.readStatus() ?? { status: 'unchecked' },
      redetect: (callerSignal) => {
        const signal = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
        return acceptHostWork(async () => {
          const ffmpeg = await loadSystemFfmpeg();
          signal.throwIfAborted();
          return ffmpeg.redetect(signal);
        }, signal);
      },
    },
    markdownLinks,
    markdownPropertyRecovery: (request) =>
      acceptHostWork(async () => {
        const runtime = await ensureProductSourceRuntime();
        if (!runtime) throw new Error('MARKDOWN_PROPERTY_RECOVERY_UNAVAILABLE');
        return runtime.markdownPropertyRecovery(request);
      }),
    resolveActivityAttachmentFile: (cardId, activityId) =>
      acceptHostWork(async () => {
        const signal = productSourceDisposalController.signal;
        signal.throwIfAborted();
        const runtime = await ensureProductSourceRuntime();
        signal.throwIfAborted();
        if (!runtime) throw new Error('IKU_KANBAN_RUNTIME_UNAVAILABLE');
        return runtime.kanban.resolveActivityAttachmentFile(cardId, activityId);
      }),
    resolveNativeAttachmentFile: (format, cardId, attachmentId, callerSignal, activityId) =>
      acceptHostWork(async () => {
        const signal = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
        signal.throwIfAborted();
        const runtime = await ensureProductSourceRuntime();
        signal.throwIfAborted();
        if (!runtime) throw new Error('IKU_KANBAN_RUNTIME_UNAVAILABLE');
        return runtime.kanban.resolveNativeAttachmentFile(
          format,
          cardId,
          attachmentId,
          signal,
          activityId,
        );
      }),
    serveHtmlFile: (reference, callerSignal) =>
      acceptHostWork(async () => {
        const signal = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
        const file = await resolveOpenFile(reference, signal);
        signal.throwIfAborted();
        const { serveNativeHtml } = await loadNativeWebViewer();
        return serveNativeHtml(file.sourcePath, signal);
      }),
    imageUrl: (reference, callerSignal) =>
      acceptHostWork(async () => {
        const signal = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
        const { resource, info } = await resolveOpenFile(reference, signal);
        return mediaResourceUrl(resource, info);
      }, callerSignal),
    readOfficeDocument: (reference, callerSignal) =>
      acceptHostWork(async () => {
        const signal = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
        const file = await resolveOpenFile(reference, signal);
        signal.throwIfAborted();
        const runtime = await ensureProductSourceRuntime();
        if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
        return runtime.officeDocuments.read(
          file.sourcePath,
          file.sourcePath.replaceAll('\\', '/').split('/').at(-1)!,
          signal,
        );
      }),
    saveOfficeDocument: (reference, bytes, revision) =>
      acceptHostWork(async () => {
        const runtime = await ensureProductSourceRuntime();
        if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
        return runtime.writeOfficeDocument(async () => {
          const content = await bytes;
          const { sourcePath, resource } = await resolveOpenFile(reference);
          const target =
            resource.kind === 'vault' ? { sourcePath, vaultFile: resource.file } : { sourcePath };
          const identity = await runtime.officeDocuments.save(target, content, revision);
          if ('itemId' in reference) await runtime.refreshItems([reference.itemId]);
          return identity.contentSha256!;
        });
      }),
    openSystemFile: (reference) =>
      acceptHostWork(async () => {
        const file = await resolveOpenFile(reference);
        await openPhysicalTarget(file.sourcePath, 'open');
      }),
    mountMediaFile: async (reference, target, callerSignal, presentation) => {
      if (
        !isLibraryMediaReference(reference) ||
        ('assetKind' in reference && reference.availability !== 'PRESENT')
      )
        throw new Error('MEDIA_ITEM_NOT_AVAILABLE');
      const cancellation = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
      cancellation.throwIfAborted();
      const { sourcePath, resource, info } = await resolveOpenFile(reference, cancellation);
      cancellation.throwIfAborted();
      return mountMedia(
        {
          sourcePath,
          size: info.size,
          mtimeMs: info.mtimeMs,
          uri: mediaResourceUrl(resource, info),
        },
        target,
        cancellation,
        presentation,
      );
    },
    resolveNativeItem: async (reference, signal) => {
      const target = await resolveIndexedOpenTarget(reference, signal);
      return target ? (target.vaultLocator ?? externalFileLocator(target.path)) : null;
    },
    refreshFileMetadata: (reference) =>
      acceptHostWork(async () => {
        const runtime = await ensureProductSourceRuntime();
        if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
        await runtime.refreshItems([reference.itemId]);
      }),
    preferences,
    vaultName: plugin.app.vault.getName(),
    vaultPath:
      plugin.app.vault.adapter instanceof FileSystemAdapter
        ? plugin.app.vault.adapter.getBasePath()
        : '',
    get spaceUi() {
      return ensureSpaceUiRuntime().capability;
    },
    relatedItems,
    queryKnowledge,
    readVaultTags: (signal) =>
      acceptHostWork(async () => {
        const runtime = await ensureProductSourceRuntime();
        if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
        const [observed, registered, external] = await Promise.all([
          readVaultTagCatalog(plugin.app, signal),
          runtime.listGlobalTags(),
          runtime.readExternalMarkdownTags(),
        ]);
        signal.throwIfAborted();
        return mergeVaultTags([...observed, ...external], registered);
      }),
    globalTags: {
      listSearchable: (scope, locale, callerSignal) =>
        acceptHostWork(async () => {
          const signal = callerSignal
            ? AbortSignal.any([productSourceDisposalController.signal, callerSignal])
            : productSourceDisposalController.signal;
          signal.throwIfAborted();
          const runtime = await ensureProductSourceRuntime();
          if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
          await runtime.ensureInitialProductReady(
            {
              scope,
              filters: [],
              sort: [{ field: { kind: 'FILE_NAME', valueKind: 'TEXT' }, direction: 'ASC' }],
              includeEmptyBuckets: false,
              limit: 1,
            },
            signal,
          );
          signal.throwIfAborted();
          const tags = await runtime.listSearchableTags(scope, locale);
          signal.throwIfAborted();
          return tags;
        }),
      list: () =>
        acceptHostWork(async () => {
          const runtime = await ensureProductSourceRuntime();
          if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
          return runtime.listGlobalTags();
        }),
      create: (name, color) =>
        acceptHostWork(async () => {
          const runtime = await ensureProductSourceRuntime();
          if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
          const result = await runtime.createGlobalTag(name, color);
          await libraryQueryClient?.invalidateQueries({ queryKey: GLOBAL_TAG_QUERY_KEY });
          return result;
        }),
      setColor: (name, color) =>
        acceptHostWork(async () => {
          const runtime = await ensureProductSourceRuntime();
          if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
          const result = await runtime.setGlobalTagColor(name, color);
          await publishGlobalTagColor(result);
          void libraryQueryClient?.invalidateQueries(KANBAN_FACT_QUERY_FILTERS);
          return result;
        }),
      update: (id, patch) =>
        acceptHostWork(async () => {
          const runtime = await ensureProductSourceRuntime();
          if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
          if (patch.name === undefined) {
            const result = await runtime.updateGlobalTag(id, patch);
            await publishGlobalTagColor(result);
            void libraryQueryClient?.invalidateQueries(KANBAN_FACT_QUERY_FILTERS);
            return result;
          }
          const requestedName = patch.name;
          const rename = async () => {
            const signal = productSourceDisposalController.signal;
            if (!isObsidianTagLabel(requestedName)) throw new Error('INVALID_TAG_NAME');
            await runtime.settleKanbanFileWrites();
            signal.throwIfAborted();
            const directory = await runtime.listGlobalTags();
            const current = directory.find((tag) => tag.id === id);
            if (!current) throw new Error('GLOBAL_TAG_NOT_FOUND');
            if (requestedName !== current.name) {
              const nextKey = normalizeTag(requestedName);
              const target = directory.find((tag) => tag.id !== id && tag.canonicalKey === nextKey);
              if (target && !patch.reuseExisting) throw new Error('label name already exists');
              const name = target?.name ?? requestedName;
              const publish: (() => Promise<void>)[] = [];
              if (knowledgeQueryRepository) {
                // File Fields are authored in C01. Moving only their SQL projections would be reverted by replay.
                const { readCurrentMarkdownSource, processCurrentMarkdownSemanticOperation } =
                  await import('../markdown');
                const { applyMarkdownSemanticOperation } = await import('@/data/markdown');
                const operation = { type: 'RENAME_TAG', from: current.name, to: name } as const;
                let cursor: string | undefined;
                do {
                  signal.throwIfAborted();
                  const matching = await knowledgeQueryRepository.query({
                    scope: { kind: 'GLOBAL' },
                    filters: [{ kind: 'TAG', tag: current.name }],
                    sort: [],
                    includeEmptyBuckets: false,
                    limit: MAX_KNOWLEDGE_QUERY_LIMIT,
                    ...(cursor ? { cursor } : {}),
                  });
                  if (matching.kind !== 'ROWS') throw new Error('GLOBAL_TAG_ITEMS_UNAVAILABLE');
                  for (const { reference } of matching.rows) {
                    signal.throwIfAborted();
                    if (reference.assetKind === 'MARKDOWN') {
                      const location = (await runtime.readItemDisplayLocations([reference]))[0]
                        ?.location;
                      if (location?.kind !== 'EXTERNAL') continue;
                      const getViews = () => openMarkdownViews(externalFileLocator(location.path));
                      const source = await readCurrentMarkdownSource(
                        plugin.app.vault,
                        location.path,
                        getViews,
                        signal,
                      );
                      const guarded = { ...operation, sourceGuard: source };
                      const preview = applyMarkdownSemanticOperation(source, guarded);
                      if (preview.status === 'REJECTED') throw new Error(preview.reason);
                      if (preview.status === 'APPLIED')
                        publish.push(async () => {
                          const result = await processCurrentMarkdownSemanticOperation(
                            plugin.app.vault,
                            location.path,
                            () => openMarkdownViews(),
                            guarded,
                          );
                          if (result.status === 'REJECTED') throw new Error(result.reason);
                          if (result.status === 'APPLIED')
                            await runtime.refreshItems([reference.itemId]);
                        });
                      continue;
                    }
                    if (nextKey === current.canonicalKey) continue;
                    const item = { kind: 'ITEM' as const, itemId: reference.itemId };
                    const { tags } = await runtime.readFileFields(item);
                    if (!Array.isArray(tags)) continue;
                    const names = tags.filter((tag): tag is string => typeof tag === 'string');
                    if (!names.some((tag) => normalizeTag(tag) === current.canonicalKey)) continue;
                    const replacement = names.some((tag) => normalizeTag(tag) === nextKey)
                      ? names.filter((tag) => normalizeTag(tag) !== current.canonicalKey)
                      : names.map((tag) =>
                          normalizeTag(tag) === current.canonicalKey ? name : tag,
                        );
                    publish.push(() =>
                      runtime.writeFileFields(item, { tags: replacement }, { tags }),
                    );
                  }
                  cursor = matching.nextCursor;
                } while (cursor);
              }
              const { prepareVaultTagRename } = await import('../markdown/global-tag-rename');
              const applyVaultRename = await prepareVaultTagRename(
                plugin.app.vault,
                openMarkdownViews,
                current.name,
                name,
                signal,
                true,
              );
              // Discovery and semantic checks above never hold the document writer.
              return runtime.withProjectFileWrite('global-tag', async () => {
                signal.throwIfAborted();
                const latest = await runtime.listGlobalTags();
                if (
                  latest.find((tag) => tag.id === id)?.name !== current.name ||
                  latest.find((tag) => tag.id !== id && tag.canonicalKey === nextKey)?.id !==
                    target?.id
                )
                  throw new Error('STALE_CURRENT_SOURCE');
                for (const write of publish) {
                  signal.throwIfAborted();
                  await write();
                }
                await applyVaultRename();
                return runtime.updateGlobalTag(id, patch);
              });
            }
            // The name matched the current record. Avoid reapplying it if another rename commits.
            return runtime.updateGlobalTag(
              id,
              patch.color === undefined ? {} : { color: patch.color },
            );
          };
          const result = await rename();
          if (result.id !== id) {
            await preferences.update((value) =>
              value.tagShortcuts?.includes(id)
                ? {
                    ...value,
                    tagShortcuts: [
                      ...new Set(value.tagShortcuts.map((tag) => (tag === id ? result.id : tag))),
                    ],
                  }
                : value,
            );
          }
          await Promise.all([
            libraryQueryClient?.invalidateQueries(KANBAN_FACT_QUERY_FILTERS),
            libraryQueryClient?.invalidateQueries({ queryKey: GLOBAL_TAG_QUERY_KEY }),
          ]);
          return result;
        }),
    },
    kanban: {
      replaceBoardTag: (boardId, from, to, color) =>
        writeIkuKanban(
          (capability) => capability.replaceBoardTag!(boardId, from, to, color),
          KANBAN_FACT_QUERY_FILTERS,
        ),
      refreshAttachment: (cardId, id, signal) =>
        writeIkuKanban(
          (capability) => capability.refreshAttachment!(cardId, id, signal),
          kanbanDetailQueryFilters(cardId, ['attachments', 'media']),
        ),
      locateAttachment: (cardId, id, signal) =>
        writeIkuKanban(
          (capability) => capability.locateAttachment!(cardId, id, signal),
          kanbanDetailQueryFilters(cardId, ['attachments', 'media']),
        ),
      editAttachment: (input) =>
        writeIkuKanban(
          (capability) => capability.editAttachment!(input),
          kanbanDetailQueryFilters(
            input.cardId,
            input.kind === 'web' || input.name === undefined
              ? ['attachments', 'activity']
              : ['attachments', 'activity', 'media'],
          ),
        ),
      addAttachment: (input, onPending, signal) =>
        input.asCover
          ? requestIkuKanban((capability) => capability.addAttachment!(input, onPending, signal))
          : writeIkuKanban(
              (capability) => capability.addAttachment!(input, onPending, signal),
              kanbanDetailQueryFilters(input.cardId, ['attachments', 'activity', 'identity']),
            ),
      prepareAttachments: (cardId, signal, onPrepared, attachmentIds, body) =>
        requestIkuKanban((capability) =>
          capability.prepareAttachments!(cardId, signal, onPrepared, attachmentIds, body),
        ),
      openAttachment: (cardId, id, intent, activityId) =>
        requestIkuKanban((capability) =>
          capability.openAttachment!(cardId, id, intent, activityId),
        ),
      copyAttachment: (cardId, id) =>
        requestIkuKanban((capability) => capability.copyAttachment!(cardId, id)),
      readAttachmentOfficeDocument: (cardId, id, signal, activityId) =>
        requestIkuKanban((capability) =>
          capability.readAttachmentOfficeDocument!(cardId, id, signal, activityId),
        ),
      saveAttachmentOfficeDocument: (cardId, id, bytes, revision, activityId) =>
        writeIkuKanban(
          (capability) =>
            capability.saveAttachmentOfficeDocument!(cardId, id, bytes, revision, activityId),
          kanbanDetailQueryFilters(cardId, ['attachments', 'media']),
        ),
      serveAttachmentHtml: (cardId, id, signal, activityId) =>
        requestIkuKanban((capability) =>
          capability.serveAttachmentHtml!(cardId, id, signal, activityId),
        ),
      loadAttachmentPreview: (cardId, id, signal, activityId, purpose) =>
        requestIkuKanban((capability) =>
          capability.loadAttachmentPreview!(cardId, id, signal, activityId, purpose),
        ),
      loadCoverPreview: (cover, signal) =>
        requestIkuKanban((capability) => capability.loadCoverPreview!(cover, signal)),
      mountAttachmentMedia: (cardId, id, target, signal, activityId, presentation) =>
        requestIkuKanban((capability) =>
          capability.mountAttachmentMedia!(cardId, id, target, signal, activityId, presentation),
        ),
      exportAttachments: (input) =>
        requestIkuKanban((capability) => capability.exportAttachments!(input)),
      recordAttachmentBatch: (input) =>
        writeIkuKanban(
          (capability) => capability.recordAttachmentBatch!(input),
          (batch) =>
            kanbanMutationQueryFilters([batch.changes], libraryQueryClient?.getQueryCache()),
        ),
      saveReferenceLink: (input, signal) =>
        writeIkuKanban(
          (capability) => capability.saveReferenceLink!(input, signal),
          kanbanDetailQueryFilters(input.cardId, ['attachments', 'activity']),
        ),
      prepareBodyWebPreviews: (urls, publish, signal, visibleUrls) =>
        requestIkuKanban((capability) =>
          capability.prepareBodyWebPreviews!(urls, publish, signal, visibleUrls),
        ),
      refreshBodyWebPreview: (url, signal) =>
        requestIkuKanban((capability) => capability.refreshBodyWebPreview!(url, signal)),
      offerReadyCover: (id, target, observedAt, signal) =>
        requestIkuKanban((capability) =>
          capability.offerReadyCover!(id, target, observedAt, signal),
        ),
      setBodyWebCover: (id, url, manualLink) =>
        requestIkuKanban((capability) => capability.setBodyWebCover!(id, url, manualLink)),
      addCoverFromFile: (id) => requestIkuKanban((capability) => capability.addCoverFromFile!(id)),
      addCoverFromUrl: (id, url, signal, onPhase, commit) =>
        requestIkuKanban((capability) =>
          capability.addCoverFromUrl!(id, url, signal, onPhase, commit),
        ),
      coverLinkPreviewsEnabled: async () => (await preferences.load()).kanbanLinkPreviews === true,
      setCoverLinkPreviewsEnabled: async (enabled) => {
        await preferences.update((current) => ({ ...current, kanbanLinkPreviews: enabled }));
      },
      ensureCardBody: (id) =>
        requestIkuKanban((capability) => {
          if (!capability.ensureCardBody) throw new Error('KANBAN_NATIVE_BODY_UNAVAILABLE');
          return capability.ensureCardBody(id);
        }),
      listBoards: () => requestIkuKanban((capability) => capability.listBoards()),
      openBoardFolder: (id) => requestIkuKanban((capability) => capability.openBoardFolder!(id)),
      getBoard: (id) => requestIkuKanban((capability) => capability.getBoard(id)),
      readCard: (id, sections) =>
        requestIkuKanban((capability) => capability.readCard(id, sections)),
      ensureFileDetails: (itemId) =>
        requestIkuKanban((capability) => capability.ensureFileDetails!(itemId)),
      readFileMediaMetadata: (itemId) =>
        requestIkuKanban((capability) => capability.readFileMediaMetadata!(itemId)),
      getArchived: (id) => requestIkuKanban((capability) => capability.getArchived(id)),
      mutateBatch: async (input) => {
        const result = await writeIkuKanban(
          (capability) => capability.mutateBatch(input),
          (results) =>
            kanbanMutationQueryFilters(
              results.map((commitResult) => commitResult.changes),
              libraryQueryClient?.getQueryCache(),
            ),
        );
        if (
          input.some(
            (command) =>
              command.type.startsWith('label.') ||
              (command.type === 'card.setLabels' && command.toggleLabel?.kind === 'vault'),
          )
        )
          await libraryQueryClient?.invalidateQueries({ queryKey: GLOBAL_TAG_QUERY_KEY });
        return result;
      },
      undoStatus: (scope) => requestIkuKanban((capability) => capability.undoStatus(scope)),
      undo: async (scope) => {
        const result = await writeIkuKanban(
          (capability) => capability.undo(scope),
          (operationResult) =>
            kanbanMutationQueryFilters(
              [
                operationResult.changes ?? {
                  kind: 'FULL',
                  scope: scope ? { kind: 'BOARD', id: scope } : { kind: 'WORKSPACE' },
                  reason: 'Undo restores multiple related records',
                },
              ],
              libraryQueryClient?.getQueryCache(),
            ),
        );
        await libraryQueryClient?.invalidateQueries({ queryKey: GLOBAL_TAG_QUERY_KEY });
        return result;
      },
      redo: async (scope) => {
        const result = await writeIkuKanban(
          (capability) => capability.redo(scope),
          (commitOutcome) =>
            kanbanMutationQueryFilters(
              [
                commitOutcome.changes ?? {
                  kind: 'FULL',
                  scope: scope ? { kind: 'BOARD', id: scope } : { kind: 'WORKSPACE' },
                  reason: 'Redo restores multiple related records',
                },
              ],
              libraryQueryClient?.getQueryCache(),
            ),
        );
        await libraryQueryClient?.invalidateQueries({ queryKey: GLOBAL_TAG_QUERY_KEY });
        return result;
      },
      getAgenda: () => requestIkuKanban((capability) => capability.getAgenda()),
      listTemplates: () => requestIkuKanban((capability) => capability.listTemplates()),
      saveTemplate: (input) =>
        writeIkuKanban((capability) => capability.saveTemplate(input), {
          queryKey: IKU_KANBAN_TEMPLATES_QUERY_KEY,
        }),
      renameTemplate: (id, name) =>
        writeIkuKanban((capability) => capability.renameTemplate(id, name), {
          queryKey: IKU_KANBAN_TEMPLATES_QUERY_KEY,
        }),
      deleteTemplate: (id) =>
        writeIkuKanban((capability) => capability.deleteTemplate(id), {
          queryKey: IKU_KANBAN_TEMPLATES_QUERY_KEY,
        }),
      instantiateTemplate: async (input) => {
        const result = await writeIkuKanban(
          (capability) => capability.instantiateTemplate(input),
          kanbanMutationQueryFilters(
            [
              {
                kind: 'FULL',
                scope: { kind: 'WORKSPACE' },
                reason: 'Template creates a board and its related records',
              },
            ],
            libraryQueryClient?.getQueryCache(),
          ),
        );
        await libraryQueryClient?.invalidateQueries({ queryKey: GLOBAL_TAG_QUERY_KEY });
        return result;
      },
      mutate: async (input) => {
        const result = await writeIkuKanban(
          (capability) => capability.mutate(input),
          (mutationResult) =>
            kanbanMutationQueryFilters(
              [mutationResult.changes],
              libraryQueryClient?.getQueryCache(),
            ),
          input.type === 'card.create' ||
            input.type === 'card.move' ||
            input.type === 'list.move' ||
            input.type === 'board.move',
        );
        if (
          input.type.startsWith('label.') ||
          (input.type === 'card.setLabels' && input.toggleLabel?.kind === 'vault')
        )
          await libraryQueryClient?.invalidateQueries({ queryKey: GLOBAL_TAG_QUERY_KEY });
        return result;
      },
    },
    loadLibraryCover: Object.assign(
      (
        row: import('@/core/knowledge/query-contract').KnowledgeLibraryCoverInput,
        play: import('@/core/knowledge/query-contract').KnowledgeLibraryCoverSource | null,
        signal: AbortSignal,
        target?: import('@/core/knowledge/query-contract').KnowledgeLibraryCoverTarget,
        demand?: import('@/core/knowledge/query-contract').KnowledgeLibraryCoverDemand,
      ) =>
        acceptHostWork(async () => {
          const generationSignal = productSourceDisposalController.signal;
          signal.throwIfAborted();
          const foundation = await ensureProductSourceFoundation();
          signal.throwIfAborted();
          generationSignal.throwIfAborted();
          if (!foundation) return null;
          return createLibraryCoverLoader(
            plugin.app,
            libraryCoverCacheRoot(foundation.paths.cacheRoot, foundation.canonicalMainPath),
            () => generationSignal,
            loadCoverPreview,
            (input) =>
              acceptHostWork(async () => {
                const preview = await getPreviewSession();
                const request = {
                  ...input,
                  cacheRoot: join(foundation.paths.cacheRoot, 'media', 'audio'),
                };
                const cached = await preview.readAudioWaveform(request);
                input.signal?.throwIfAborted();
                if (cached) return cached;
                // Original Host drain owns repair; a static read never waits for decoding.
                void acceptHostWork(async () => {
                  const runtime = await ensureProductSourceRuntime();
                  await runtime?.repairMediaCover(row.reference.itemId);
                }).catch((cause) => {
                  if (!generationSignal.aborted)
                    runtimeDiagnostics.error('AUDIO_WAVEFORM_REPAIR_FAILED', cause);
                });
                return null;
              }, input.signal),
            refreshLibraryMedia,
            findLocalCover,
          )(row, play, signal, target, demand);
        }),
      {
        prepare: async (
          row: KnowledgeLibraryCoverInput,
          source: KnowledgeLibraryCoverSource,
          preparation: KnowledgeLibraryCoverPreparation,
          callerSignal: AbortSignal,
        ) => {
          const signal = AbortSignal.any([callerSignal, productSourceDisposalController.signal]);
          if (preparation.kind === 'refresh') {
            await refreshLibraryMedia(preparation.media, preparation.source, signal);
            return signal.aborted ? undefined : { settled: null };
          }
          return acceptHostWork<{ settled: KnowledgeLibraryCoverResource | null } | undefined>(
            async () => {
              const foundation = await ensureProductSourceFoundation();
              signal.throwIfAborted();
              if (!foundation) return;
              const cacheRoot = libraryCoverCacheRoot(
                foundation.paths.cacheRoot,
                foundation.canonicalMainPath,
              );
              let result: ImagePreviewResult;
              try {
                result = await loadCoverPreview(
                  {
                    sourcePath: source.path,
                    size: source.size,
                    mtimeMs: source.mtimeMs,
                    qualifiedSource: true,
                    cacheRoot,
                    purpose: 'card-cover',
                    ...(preparation.assetKind ? { assetKind: preparation.assetKind } : {}),
                    ...(preparation.videoCodec ? { videoCodec: preparation.videoCodec } : {}),
                    signal,
                  },
                  'prepare',
                  true,
                );
              } catch (cause) {
                signal.throwIfAborted();
                runtimeDiagnostics.error('LIBRARY_COVER_PREPARATION_FAILED', cause);
                result = {
                  status: 'io-error',
                  failure: cause instanceof Error ? cause.name : 'UNKNOWN_MEDIA_IO_ERROR',
                };
              }
              signal.throwIfAborted();
              if (result.status === 'ready') {
                workspaceManagement
                  ?.get(NotificationSupport)
                  .covers(new Set([row.reference.itemId]), source.path);
                return;
              }
              if (result.status === 'stale') return { settled: null };
              // Reuse the settled result with the original eligibility and candidate selection.
              const automatic =
                row.display?.coverCandidates?.status === 'READY' && !row.display.coverAttachment;
              const fallback = await createLibraryCoverLoader(
                plugin.app,
                cacheRoot,
                () => signal,
                async (input, mode) => {
                  if (input.sourcePath !== source.path && automatic)
                    return loadCoverPreview(input, mode, true);
                  if (
                    input.sourcePath !== source.path ||
                    input.size !== source.size ||
                    input.mtimeMs !== source.mtimeMs
                  )
                    return { status: 'stale' };
                  // A failed regeneration can still leave a valid poster for this source version.
                  if (imagePreviewAnimationMimeType(input.formatFilename ?? input.sourcePath)) {
                    try {
                      const poster = await loadCoverPreview(input, 'read');
                      if (poster?.status === 'ready' || poster?.status === 'stale') return poster;
                    } catch {
                      signal.throwIfAborted();
                    }
                  }
                  return result;
                },
                undefined,
                undefined,
                findLocalCover,
              )(row, null, signal, undefined, 'prepare');
              return { settled: fallback };
            },
            signal,
          ).catch((cause) => {
            if (signal.aborted) return;
            runtimeDiagnostics.error('LIBRARY_COVER_PREPARATION_FAILED', cause);
            // An unavailable Host cannot replace a poster already shown by this Query.
            return undefined;
          });
        },
        correctDuration: (...args: Parameters<MediaService['correctDuration']>) =>
          acceptHostWork(async () => {
            const runtime = await ensureProductSourceRuntime();
            return await runtime?.correctMediaDuration(...args);
          }, args[3]).catch((cause) => {
            if (!args[3].aborted)
              runtimeDiagnostics.error('MEDIA_DURATION_CORRECTION_FAILED', cause);
            return undefined;
          }),
        openVideo: async (
          source: import('@/core/knowledge/query-contract').KnowledgeLibraryCoverSource,
          document: Document,
          signal: AbortSignal,
          uri: string,
        ) => {
          const cancellation = AbortSignal.any([signal, productSourceDisposalController.signal]);
          cancellation.throwIfAborted();
          const host = await getMediaHost();
          cancellation.throwIfAborted();
          return host.openCard(source, document, cancellation, uri);
        },
      },
    ),
    databaseLifecycleInteraction,
    workspaceTaskProgress: taskProgress.capability,
    knowledgeSearch: (request, signal, onProgress) =>
      acceptHostWork(async () => {
        const runtime = await ensureProductSourceRuntime();
        if (!runtime) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
        return runtime.search(request, signal, onProgress);
      }),
    onOpen: onViewOpen,
    onClose: async () => {
      try {
        await onViewClose();
      } finally {
        sessionViews.delete(view);
        syncWorkspaceChrome();
      }
    },
    isRestartRequired: () => terminal !== null,
    admit: async () => {
      if (disposed) return 'STARTUP_ERROR';
      sessionViews.add(view);
      let signal = productSourceDisposalController.signal;
      let counted = false;
      try {
        // Release is monotonic once SpaceUi/generation are fenced. Never revive a
        // partly disposed session; other Views can share only the fresh admission.
        if (viewSessionDisposalPromise) await viewSessionDisposalPromise;
        if (disposed) {
          sessionViews.delete(view);
          return 'STARTUP_ERROR';
        }
        if (terminal) {
          sessionViews.delete(view);
          return 'RESTART_REQUIRED';
        }
        signal = productSourceDisposalController.signal;
        openViewCount += 1;
        counted = true;
        const foundation = await ensureProductSourceFoundation();
        signal.throwIfAborted();
        if (!foundation) throw new Error('PRODUCT_SOURCE_FOUNDATION_UNAVAILABLE');
        ensureSpaceUiRuntime();
        return 'HELD';
      } catch (cause) {
        sessionViews.delete(view);
        if (counted) openViewCount = Math.max(0, openViewCount - 1);
        if (counted && openViewCount === 0 && !disposed) {
          try {
            await releaseViewSession();
          } catch (cleanupCause) {
            runtimeDiagnostics.error('IKU_VIEW_ADMISSION_EXIT_FAILED', cleanupCause);
          }
        }
        if ((cause as Error).message === 'LIBRARY_MAIN_IN_USE') return 'DENIED';
        if (!signal.aborted) runtimeDiagnostics.error('IKU_VIEW_ADMISSION_FAILED', cause);
        return 'STARTUP_ERROR';
      }
    },
  });

  async function prepareReopen(): Promise<void> {
    if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
    if (terminal) {
      const spaceCut = spaceUiRuntime?.cutGeneration();
      await spaceCut;
      await teardownGeneration();
      databaseLifecycleInteraction.acknowledge();
    }
  }

  return {
    markdownLinks,
    get openViewCount() {
      return openViewCount;
    },
    prepareReopen,
    bindView,
    syncWorkspaceChrome,
    dispose() {
      if (disposed) return pluginDisposalPromise ?? teardownGeneration();
      disposed = true;
      // Like Zotero shutdown listeners, one synchronous failure must not skip siblings.
      const hostExits = [
        (async () => {
          const listener = libraryLinksResolved;
          libraryLinksResolved = null;
          if (listener) plugin.app.metadataCache.offref(listener);
        })(),
        (async () => viewObservationController?.abort())(),
        (async () => databaseLifecycleInteraction.dispose())(),
        (async () => taskProgress.dispose())(),
      ];
      // Native detach is void. Await the canonical View close promises as well, including
      // already-detached Views still finishing their opening/admission continuations.
      viewDisposalPromise = Promise.allSettled(
        [...sessionViews].map(async (view) => view.onClose()),
      ).then((results) => {
        sessionViews.clear();
        const failure = results.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (failure) throw failure.reason;
      });
      const spaceUi = spaceUiRuntime;
      spaceUiDisposalPromise = (async () => spaceUi?.dispose())();
      preferenceDisposalPromise = Promise.allSettled([
        viewDisposalPromise,
        spaceUiDisposalPromise,
      ]).then(async (results) => {
        // SpaceUi's accepted commands can still have legal Preference continuations.
        // Bootstrap disposes the shared Preference Owner after Workspace and media consumers exit.
        await preferences.whenIdle();
        const failure = results.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (failure) throw failure.reason;
      });
      const lastViewExit = viewSessionDisposalPromise;
      const teardown = lastViewExit ?? teardownGeneration();
      const consumersExited = Promise.allSettled([
        teardown,
        viewDisposalPromise,
        spaceUiDisposalPromise,
        preferenceDisposalPromise,
        ...hostExits,
      ]).then((results) => {
        const failure = results.find(
          (result): result is PromiseRejectedResult => result.status === 'rejected',
        );
        if (failure) throw failure.reason;
      });
      // A last-View release may already own this client's idempotent release Promise.
      // Plugin terminal exit must additionally wait its own Preference/View obligations.
      pluginDisposalPromise = Promise.allSettled([
        consumersExited,
        !lastViewExit && libraryQueryClient
          ? releaseQueryClient(libraryQueryClient, consumersExited)
          : undefined,
        (async () => {
          const tree = vaultFolderTree;
          vaultFolderTree = null;
          tree?.dispose();
        })(),
        (async () => ownerDocument.body.classList.remove('iku-obsidian-workspace-active'))(),
      ])
        .then((results) => {
          const failure = results.find(
            (result): result is PromiseRejectedResult => result.status === 'rejected',
          );
          if (failure) throw failure.reason;
        })
        .finally(() => {
          spaceUiRuntime = null;
          libraryQueryClient = null;
          knowledgeQueryRepository = null;
        })
        .finally(releaseHeldMainSession)
        .finally(() => {
          systemFfmpeg?.dispose();
          systemFfmpeg = undefined;
        });
      openViewCount = 0;
      return pluginDisposalPromise;
    },
  };
}
