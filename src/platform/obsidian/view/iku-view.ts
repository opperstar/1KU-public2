import type { IkuKanbanCapability } from '@/core/1ku-kanban/kanban-contract';
import type { ReadVaultTags, GlobalTagCapability } from '@/core/tags/tag';
import { msg, SOURCE_MESSAGES } from '@/i18n';
import type { PreferenceRepository } from '@/core/preferences/preferences';
import type { SpaceUiCapability } from '@/app/wiring/space-ui-runtime';
import type { RelatedItemCapability } from '@/core/knowledge/product-source-contract';
import type {
  KnowledgeQueryRepository,
  KnowledgeLibraryCoverLoader,
} from '@/core/knowledge/query-contract';
import { ItemView, getLanguage, type WorkspaceLeaf } from 'obsidian';
import type { KnowledgeItemReference } from '@/core/knowledge/knowledge-item-reference';
import type { MountedIkuView } from './view-contract';
import { externalFilePath } from '../external-file-locator';
import { resolveNativeVaultFile } from './native-file-open';
import { mountLibraryPropertyIcon } from '../property-presentation';
import type { KnowledgeSearchUiSearch } from '@/features/knowledge-search';
import type {
  DatabaseLifecycleInteractionRuntime,
  DatabaseLifecycleInteractionSnapshot,
} from '@/app/wiring/database-lifecycle-interaction-runtime';
import {
  MODAL_BLUR_OVERLAY_NATIVE_STYLE,
  MODAL_BLUR_OVERLAY_DURATION_MS,
  STARTUP_CARD_STYLE,
  STARTUP_TEXT_STYLE,
  STARTUP_PROGRESS_STYLE,
} from '@/ui/native';
import {
  loadWorkspaceView,
  loadNativeMarkdown,
  loadNativeWebViewer,
  loadNativePdfViewer,
} from '../workspace-code';
import type {
  MountNativeMarkdown,
  NativeMarkdownTarget,
} from '@/app/wiring/native-markdown-viewer';
import { mountOfficeDocumentViewer } from './office-document-viewer';
import { createNativeFileOpen } from './native-file-open';
import type { NativePresentationContext } from './native-markdown-surface';
import type { NativeFileOpen } from '@/core/knowledge/native-file-open';
import { IKU_RIBBON_ICON_ID } from '../iku-ribbon-icon';

export const IKU_WORKSPACE_VIEW_TYPE = '1ku-workspace';

export interface IkuWorkspaceViewLifecycle {
  readonly mediaAcceleration?: import('@/sources/media').SystemFfmpegSettingsPort;
  readonly markdownPropertyRecovery?: import('@/core/markdown').MarkdownPropertyRecovery;
  readonly serveHtmlFile?: (
    target: import('@/core/knowledge/native-file-open').NativeFileTarget,
    signal: AbortSignal,
  ) => Promise<import('@/core/knowledge/native-file-open').NativeHtmlDocument>;
  readonly openSystemFile?: (
    target: import('@/core/knowledge/native-file-open').NativeFileTarget,
  ) => Promise<void>;
  readonly imageUrl?: (
    target: import('@/core/knowledge/native-file-open').NativeFileTarget,
    signal: AbortSignal,
  ) => Promise<string | null>;
  readonly readOfficeDocument?: (
    target: import('@/core/knowledge/native-file-open').NativeFileTarget,
    signal: AbortSignal,
  ) => Promise<import('@/core/knowledge/native-file-open').NativeOfficeSource>;
  readonly saveOfficeDocument?: (
    target: import('@/core/knowledge/native-file-open').NativeFileTarget,
    bytes: Uint8Array | Promise<Uint8Array>,
    revision: string,
  ) => Promise<string>;
  readonly mountMediaFile?: (
    reference: import('@/core/knowledge/native-file-open').NativeFileTarget,
    target: HTMLElement,
    signal: AbortSignal,
    presentation?: 'inline-audio',
  ) => Promise<import('@/core/knowledge/native-file-open').NativeMediaViewer>;
  readonly resolveNativeItem: (
    reference: KnowledgeItemReference,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  readonly markdownLinks?: import('./native-markdown-links').NativeMarkdownLinkPort;
  readonly refreshFileMetadata?: (reference: KnowledgeItemReference) => Promise<void>;
  readonly resolveNativeAttachmentFile?: (
    format: 'md' | 'pdf',
    cardId: string,
    attachmentId: string,
    signal: AbortSignal,
    activityId?: string,
  ) => Promise<import('obsidian').TFile>;
  readonly resolveActivityAttachmentFile?: (
    cardId: string,
    activityId: string,
  ) => Promise<import('@/core/1ku-kanban/card-detail-contract').IkuKanbanAttachment>;
  readonly preferences: PreferenceRepository;
  readonly vaultName: string;
  readonly vaultPath: string;
  readonly spaceUi: SpaceUiCapability;
  readonly relatedItems?: RelatedItemCapability | undefined;
  readonly queryKnowledge?: KnowledgeQueryRepository['query'] | undefined;
  readonly readVaultTags?: ReadVaultTags | undefined;
  readonly globalTags?: GlobalTagCapability | undefined;
  readonly kanban?: IkuKanbanCapability | undefined;
  readonly loadLibraryCover?: KnowledgeLibraryCoverLoader | undefined;
  readonly knowledgeSearch?: KnowledgeSearchUiSearch;
  readonly databaseLifecycleInteraction: DatabaseLifecycleInteractionRuntime;
  readonly workspaceTaskProgress?:
    | import('@/core/knowledge/workspace-task-progress-contract').WorkspaceTaskProgressCapability
    | undefined;
  readonly admit: () => Promise<'HELD' | 'DENIED' | 'STARTUP_ERROR' | 'RESTART_REQUIRED'>;
  readonly isRestartRequired: () => boolean;
  readonly onOpen?: () => void;
  readonly onClose?: () => Promise<void>;
}

/**
 * OWNER CONTRACT — Native Workspace View admission and mounting lifecycle.
 * Owns native startup before session preparation, then admission/render and release on close.
 * Does not own App rendering, Product truth, or native editor behavior.
 * Consumers enter through this ItemView; keep heavy render imports inside onOpen.
 * @hard-rule Closing fences this View synchronously, then waits its opening continuation
 * before releasing admission. Preparation is fenced on close; late factories cannot bind.
 * Host awaits the same close promise; no second View lifecycle.
 * Startup DOM belongs to this View. Only the original App's initial content commit removes
 * it on success. DB progress temporarily owns this same layer; decisions/results hand
 * control to the original modal. Close/error remove it directly. No readiness polling.
 */
export class IkuWorkspaceView extends ItemView {
  private lifecycle: IkuWorkspaceViewLifecycle | null = null;
  private viewController: AbortController | null = null;
  private mountedView: MountedIkuView | null = null;
  private opened = false;
  private admitted = false;
  private closed = false;
  private opening: Promise<void> | null = null;
  private readonly nativeOpenings = new Set<Promise<unknown>>();
  private readonly presentationExits = new Set<Promise<void>>();
  private readonly presentationExitFailures: unknown[] = [];
  private closing: Promise<void> | null = null;
  private admissionRelease: Promise<void> | null = null;
  private registrationRelease: Promise<void> | null = null;
  private firstFrame: number | null = null;
  private startupElement: HTMLDivElement | null = null;
  private startupAnimation: Animation | null = null;
  private initialContentCommitted = false;
  private databaseProgress = false;
  private previousStartupText: { message: string; stage: string } | null = null;
  private stopDatabasePresentation: (() => void) | null = null;
  private stopActiveViewPresentation: (() => void) | null = null;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly prepareLifecycle: (
      view: IkuWorkspaceView,
      signal: AbortSignal,
    ) => IkuWorkspaceViewLifecycle | Promise<IkuWorkspaceViewLifecycle>,
    private readonly afterClose?: (view: IkuWorkspaceView) => Promise<void>,
    private readonly nativePresentation?: NativePresentationContext,
    private readonly globalSearchCommandId?: string,
  ) {
    super(leaf);
  }

  canToggleKnowledgeSearch(): boolean {
    return !this.closed && this.mountedView !== null;
  }

  toggleKnowledgeSearch(): void {
    if (!this.closed) this.mountedView?.toggleKnowledgeSearch();
  }

  override getViewType(): string {
    return IKU_WORKSPACE_VIEW_TYPE;
  }

  override getDisplayText(): string {
    return msg(SOURCE_MESSAGES.navigationProductName);
  }

  override getIcon(): string {
    return IKU_RIBBON_ICON_ID;
  }

  presentRestartRequired(): void {
    if (this.closed) return;
    this.releasePresentation();
    this.contentEl.setText(
      `${msg(SOURCE_MESSAGES.appViewRestartRequiredTitle)}。${msg(SOURCE_MESSAGES.appViewStartupFailureDescription)}`,
    );
  }

  override onOpen(): Promise<void> {
    if (this.closing) {
      return this.closing.then(() => {
        this.closing = null;
        return this.onOpen();
      });
    }
    if (this.opening) return this.opening;
    this.closed = false;
    this.initialContentCommitted = false;
    this.admissionRelease = null;
    this.registrationRelease = null;
    const opening = this.openView();
    this.opening = opening;
    const settled = () => {
      if (this.opening === opening) this.opening = null;
    };
    void opening.then(settled, settled);
    return opening;
  }

  private async openView(): Promise<void> {
    const openStartedAt = performance.now();
    let startup: HTMLDivElement | null = this.showStartup();
    const controller = new AbortController();
    this.viewController = controller;
    try {
      const lifecycle = await this.prepareLifecycle(this, controller.signal);
      if (this.closed) return;
      this.lifecycle = lifecycle;
      this.stopDatabasePresentation = lifecycle.databaseLifecycleInteraction.observe((snapshot) =>
        this.presentDatabaseLifecycle(snapshot),
      );
      const activeViewEvent = this.app.workspace?.on('active-leaf-change', () =>
        lifecycle.databaseLifecycleInteraction.refreshPresenters(),
      );
      this.stopActiveViewPresentation = activeViewEvent
        ? () => this.app.workspace.offref(activeViewEvent)
        : null;
      const admission = await lifecycle.admit();
      performance.measure('1KU startup: admission', {
        start: openStartedAt,
        end: performance.now(),
      });
      if (admission === 'HELD') this.admitted = true;
      if (this.closed) return;
      if (admission === 'DENIED') {
        await this.showStaticStartupFailure(msg(SOURCE_MESSAGES.databaseMainInUse));
        return;
      }
      if (admission === 'STARTUP_ERROR') {
        await this.showStaticStartupFailure(msg(SOURCE_MESSAGES.appViewStartupFailureDescription));
        return;
      }
      if (admission === 'RESTART_REQUIRED') {
        this.presentRestartRequired();
        return;
      }
      this.updateStartup(
        msg(SOURCE_MESSAGES.appViewStartupMoment),
        msg(SOURCE_MESSAGES.appViewStartupPreferences),
      );
      let initialPreferences;
      const preferencesStartedAt = performance.now();
      try {
        initialPreferences = await lifecycle.preferences.load();
      } catch (error) {
        throw new Error('IKU_PREFERENCES_LOAD_FAILED', { cause: error });
      }
      if (this.closed) return;
      performance.measure('1KU startup: preferences.load', {
        start: preferencesStartedAt,
        end: performance.now(),
      });
      if (lifecycle.isRestartRequired()) {
        this.presentRestartRequired();
        return;
      }
      const mountStartedAt = performance.now();
      this.updateStartup(
        msg(SOURCE_MESSAGES.appViewStartupAlmostReady),
        msg(SOURCE_MESSAGES.appViewStartupPage),
      );
      // Prepare the one official dependency identity before any heavy UI evaluation.
      await IKU_PREPARE_UI_DEPENDENCIES();
      if (this.closed) return;
      const { mountIkuView, createObsidianCommandHotkeyPort } = await loadWorkspaceView();
      if (this.closed) return;
      if (lifecycle.isRestartRequired()) {
        this.presentRestartRequired();
        return;
      }
      this.releaseMountedView();
      await this.drainPresentationExits(true);
      if (this.closed) return;
      const nativeMarkdown: MountNativeMarkdown | undefined = lifecycle.resolveNativeItem
        ? (reference, slot, onAppearance, signal, presentation, initialMatch) =>
            this.trackNativeOpening(async () => {
              controller.signal.throwIfAborted();
              if (!this.nativePresentation) throw new Error('NATIVE_MD_HOST_REQUIRED');
              const cancellation = signal
                ? AbortSignal.any([controller.signal, signal])
                : controller.signal;
              const preparation = this.nativePresentation.controls.reserve(
                slot,
                this.leaf,
                cancellation,
              );
              try {
                const target = typeof reference === 'function' ? await reference() : reference;
                cancellation.throwIfAborted();
                const { mountNativeMarkdown } = await loadNativeMarkdown();
                cancellation.throwIfAborted();
                const file =
                  'attachmentId' in target
                    ? await lifecycle.resolveNativeAttachmentFile!(
                        'md',
                        target.cardId,
                        target.attachmentId,
                        cancellation,
                        ...(target.activityId ? [target.activityId] : []),
                      )
                    : target;
                cancellation.throwIfAborted();
                const mounted = await mountNativeMarkdown(
                  preparation,
                  this.nativePresentation.views,
                  this.app,
                  lifecycle.resolveNativeItem!,
                  file,
                  slot,
                  this.leaf,
                  onAppearance,
                  cancellation,
                  presentation,
                  {
                    recovery: lifecycle.markdownPropertyRecovery,
                    readVaultTags: lifecycle.readVaultTags,
                    repairEnabled: () =>
                      this.nativePresentation?.views.propertyRepairEnabled ?? true,
                  },
                  initialMatch,
                  (completion) => this.trackPresentationExit(completion),
                  lifecycle.markdownLinks && {
                    ...lifecycle.markdownLinks,
                    track: (work) => this.trackNativeOpening(work),
                  },
                );
                if (presentation === undefined || presentation === 'document') {
                  const flush = mounted.flush;
                  mounted.flush = () =>
                    this.trackNativeOpening(() => flush?.() ?? Promise.resolve());
                }
                return mounted;
              } catch (cause) {
                preparation.dispose();
                throw cause;
              }
            })
        : undefined;
      const mountSidebarMarkdown = async (
        target: NativeMarkdownTarget,
        slot: HTMLElement,
        signal: AbortSignal,
      ) => {
        if (!nativeMarkdown) throw new Error('NATIVE_MD_ATTACHMENT_UNAVAILABLE');
        const mounted = await nativeMarkdown(target, slot, undefined, signal, 'sidebar');
        return {
          ...mounted,
          confirmClose: () =>
            this.trackNativeOpening(async () => {
              await mounted.flush!();
              return true;
            }),
        };
      };
      if (!this.nativePresentation) throw new Error('IKU_STYLE_OWNER_REQUIRED');
      const mountPdf = async (
        file: import('obsidian').TFile | null,
        slot: HTMLElement,
        signal: AbortSignal,
      ) => {
        signal.throwIfAborted();
        const { mountNativePdfViewer } = await loadNativePdfViewer();
        return mountNativePdfViewer(this.app, file, slot, signal);
      };
      const nativePresentation = this.nativePresentation;
      const splitMarkdown = nativePresentation?.splitMarkdownLinks
        ? {
            port: nativePresentation.splitMarkdownLinks,
            adopt: nativePresentation.views.adoptSplitMarkdown,
          }
        : undefined;
      const fileOpen: NativeFileOpen | undefined = lifecycle.resolveNativeItem
        ? createNativeFileOpen(
            this.app,
            lifecycle.resolveNativeItem,
            this.leaf,
            controller.signal,
            {
              trackOpening: (open) => this.trackNativeOpening(open),
              splitMarkdown,
              preferences: lifecycle.preferences,
              initialPreferences,
              resolveActivityAttachmentFile: (cardId, activityId) =>
                this.trackNativeOpening(async () => {
                  controller.signal.throwIfAborted();
                  if (!lifecycle.resolveActivityAttachmentFile)
                    throw new Error('ACTIVITY_FILE_OPEN_UNAVAILABLE');
                  return lifecycle.resolveActivityAttachmentFile(cardId, activityId);
                }),
              mountDocument: (format, target, slot, signal) =>
                this.trackNativeOpening(async () => {
                  const cancellation = AbortSignal.any([controller.signal, signal]);
                  cancellation.throwIfAborted();
                  const attachment =
                    'kind' in target && target.kind === 'ATTACHMENT' ? target : undefined;
                  const reference =
                    'kind' in target && target.kind === 'ATTACHMENT' ? undefined : target;
                  const cardId = attachment?.cardId;
                  const id = attachment?.attachment.id;
                  const activityId = attachment?.activityId;
                  if (format === 'md') {
                    if (!attachment) return mountSidebarMarkdown(reference!, slot, cancellation);
                    if (!lifecycle.resolveNativeAttachmentFile)
                      throw new Error('NATIVE_MD_ATTACHMENT_UNAVAILABLE');
                    return mountSidebarMarkdown(
                      {
                        kind: 'ATTACHMENT',
                        cardId: attachment.cardId,
                        attachmentId: attachment.attachment.id,
                        ...(activityId ? { activityId } : {}),
                      },
                      slot,
                      cancellation,
                    );
                  }
                  if (format === 'pdf') {
                    const file = attachment
                      ? await lifecycle.resolveNativeAttachmentFile?.(
                          format,
                          attachment.cardId,
                          attachment.attachment.id,
                          cancellation,
                          activityId,
                        )
                      : await resolveNativeVaultFile(
                          this.app,
                          lifecycle.resolveNativeItem,
                          reference!,
                          cancellation,
                        );
                    if (file === undefined) throw new Error('NATIVE_PDF_ATTACHMENT_UNAVAILABLE');
                    return mountPdf(file, slot, cancellation);
                  }
                  const capability = lifecycle.kanban;
                  let read: () => Promise<
                    import('@/core/knowledge/native-file-open').NativeOfficeSource
                  >;
                  let write: (
                    bytes: Uint8Array | Promise<Uint8Array>,
                    revision: string,
                  ) => Promise<string>;
                  if (cardId !== undefined && id !== undefined) {
                    const readAttachment = capability?.readAttachmentOfficeDocument;
                    const saveAttachment = capability?.saveAttachmentOfficeDocument;
                    if (
                      !readAttachment ||
                      ((format === 'xlsx' || format === 'docx') && !saveAttachment)
                    )
                      throw new Error('SPREADSHEET_IO_UNAVAILABLE');
                    read = () => readAttachment(cardId, id, cancellation, activityId);
                    write = (bytes, revision) =>
                      saveAttachment!(cardId, id, bytes, revision, activityId);
                  } else {
                    const readFile = lifecycle.readOfficeDocument;
                    const saveFile = lifecycle.saveOfficeDocument;
                    if (!readFile || !saveFile) throw new Error('OFFICE_IO_UNAVAILABLE');
                    read = () => readFile(reference!, cancellation);
                    write = (bytes, revision) => saveFile(reference!, bytes, revision);
                  }
                  if (!this.nativePresentation) throw new Error('IKU_STYLE_OWNER_REQUIRED');
                  return mountOfficeDocumentViewer(
                    this.app,
                    slot,
                    format,
                    read,
                    (bytes, revision) => this.trackNativeOpening(() => write(bytes, revision)),
                    this.nativePresentation.styles,
                    cancellation,
                    (...args) => fileOpen?.activate(...args),
                    (completion) => this.trackPresentationExit(completion),
                  );
                }),
              mountMedia: (reference, slot, signal, presentation) =>
                this.trackNativeOpening(async () => {
                  const cancellation = AbortSignal.any([controller.signal, signal]);
                  cancellation.throwIfAborted();
                  if (
                    'kind' in reference && reference.kind === 'ATTACHMENT'
                      ? !lifecycle.kanban?.mountAttachmentMedia
                      : !lifecycle.mountMediaFile
                  )
                    throw new Error('MEDIA_IO_UNAVAILABLE');
                  const player =
                    'kind' in reference && reference.kind === 'ATTACHMENT'
                      ? await lifecycle.kanban!.mountAttachmentMedia!(
                          reference.cardId,
                          reference.attachment.id,
                          slot,
                          cancellation,
                          reference.activityId,
                          presentation,
                        )
                      : await lifecycle.mountMediaFile!(
                          reference,
                          slot,
                          cancellation,
                          presentation,
                        );
                  return {
                    ...player,
                    dispose: () => this.trackNativeOpening(() => player.dispose()),
                  };
                }),
              mountWeb: (url, slot, signal) =>
                this.trackNativeOpening(async () => {
                  const cancellation = AbortSignal.any([controller.signal, signal]);
                  cancellation.throwIfAborted();
                  const { mountNativeWebViewer } = await loadNativeWebViewer();
                  cancellation.throwIfAborted();
                  return mountNativeWebViewer(
                    this.app,
                    url,
                    slot,
                    this.leaf,
                    cancellation,
                    controller.signal,
                    msg(SOURCE_MESSAGES.libraryViewerClose),
                    (completion) => this.trackPresentationExit(completion),
                  );
                }),
              serveHtml: (target, signal) =>
                this.trackNativeOpening(async () => {
                  const cancellation = AbortSignal.any([controller.signal, signal]);
                  cancellation.throwIfAborted();
                  const document =
                    'kind' in target && target.kind === 'ATTACHMENT'
                      ? await lifecycle.kanban?.serveAttachmentHtml?.(
                          target.cardId,
                          target.attachment.id,
                          cancellation,
                          target.activityId,
                        )
                      : await lifecycle.serveHtmlFile?.(target, cancellation);
                  if (!document) throw new Error('NATIVE_HTML_UNAVAILABLE');
                  if (cancellation.aborted) {
                    await document.dispose();
                    cancellation.throwIfAborted();
                  }
                  return {
                    url: document.url,
                    dispose: () => this.trackNativeOpening(() => document.dispose()),
                  };
                }),
              openSystem: async (target) => {
                if ('kind' in target && target.kind === 'ATTACHMENT') {
                  if (!lifecycle.kanban?.openAttachment)
                    throw new Error('NATIVE_ATTACHMENT_OPEN_UNAVAILABLE');
                  await lifecycle.kanban.openAttachment(
                    target.cardId,
                    target.attachment.id,
                    undefined,
                    target.activityId,
                  );
                  return;
                }
                if (!lifecycle.openSystemFile) throw new Error('NATIVE_SYSTEM_OPEN_UNAVAILABLE');
                await lifecycle.openSystemFile(target);
              },
              ...(lifecycle.imageUrl
                ? {
                    imageUrl: (target, signal) =>
                      this.trackNativeOpening(() => lifecycle.imageUrl!(target, signal)),
                  }
                : {}),
            },
          )
        : undefined;
      this.mountedView = mountIkuView(this.contentEl, {
        hostLanguage: getLanguage(),
        styleSheets: this.nativePresentation.styles,
        onInitialContentCommitted: () => {
          if (this.closed || this.viewController !== controller || controller.signal.aborted)
            return;
          this.initialContentCommitted = true;
          if (!this.databaseProgress && this.startupElement)
            this.finishStartup(this.startupElement);
          startup = null;
        },
        mountNativeMarkdown: nativeMarkdown,
        openFileProperties: lifecycle.resolveNativeItem
          ? (reference, fields, signal) =>
              this.trackNativeOpening(async () => {
                const cancellation = AbortSignal.any([controller.signal, signal]);
                cancellation.throwIfAborted();
                if (!this.nativePresentation) throw new Error('NATIVE_MD_HOST_REQUIRED');
                const native = await loadNativeMarkdown();
                const locator = await lifecycle.resolveNativeItem!(reference, cancellation);
                if (!locator) throw new Error('FILE_PROPERTIES_ITEM_UNAVAILABLE');
                const externalPath =
                  reference.assetKind === 'MARKDOWN' ? externalFilePath(locator) : null;
                const file =
                  reference.assetKind === 'MARKDOWN' && !externalPath
                    ? await resolveNativeVaultFile(
                        this.app,
                        async () => locator,
                        reference,
                        cancellation,
                      )
                    : null;
                if (reference.assetKind === 'MARKDOWN' && !file && !externalPath)
                  throw new Error('NATIVE_MD_FILE_REQUIRED');
                cancellation.throwIfAborted();
                const properties = await native.createFileProperties(
                  this.app,
                  {
                    itemId: reference.itemId,
                    markdownFile: file,
                    ...(externalPath ? { externalPath } : {}),
                    validate: async () => {
                      if (
                        (await lifecycle.resolveNativeItem!(reference, cancellation)) !== locator ||
                        (file && this.app.vault.getAbstractFileByPath(locator) !== file)
                      )
                        throw new Error('STALE_CURRENT_SOURCE');
                    },
                  },
                  fields,
                  (forWrite) =>
                    file || externalPath
                      ? this.nativePresentation!.views.openViews(
                          forWrite && externalPath ? undefined : (file?.path ?? locator),
                        )
                      : [],
                  cancellation,
                  {
                    recovery: lifecycle.markdownPropertyRecovery,
                    readVaultTags: lifecycle.readVaultTags,
                    repairEnabled: () =>
                      this.nativePresentation?.views.propertyRepairEnabled ?? true,
                    observeOpenViews: this.nativePresentation.views.observeOpenViews,
                  },
                );
                return {
                  ...properties,
                  properties: {
                    ...properties.properties,
                    get canRestore() {
                      return properties.properties.canRestore === true;
                    },
                    write: (...args) =>
                      this.trackNativeOpening(async () => {
                        const result = await properties.properties.write(...args);
                        if (externalPath) await lifecycle.refreshFileMetadata!(reference);
                        return result;
                      }),
                    restore: () =>
                      this.trackNativeOpening(async () => {
                        await properties.properties.restore!();
                        if (externalPath) await lifecycle.refreshFileMetadata!(reference);
                      }),
                  },
                  refresh: () => this.trackNativeOpening(() => properties.refresh()),
                };
              })
          : undefined,
        nativeFileOpen: fileOpen,
        preferences: lifecycle.preferences,
        initialPreferences,
        vaultName: lifecycle.vaultName,
        vaultPath: lifecycle.vaultPath,
        spaceUi: lifecycle.spaceUi,
        relatedItems: lifecycle.relatedItems,
        queryKnowledge: lifecycle.queryKnowledge,
        readVaultTags: lifecycle.readVaultTags,
        globalTags: lifecycle.globalTags,
        kanban: lifecycle.kanban && fileOpen ? { ...lifecycle.kanban, fileOpen } : lifecycle.kanban,
        loadLibraryCover: lifecycle.loadLibraryCover,
        mountLibraryFieldIcon: (element, id) => mountLibraryPropertyIcon(this.app, element, id),
        databaseLifecycleInteraction: lifecycle.databaseLifecycleInteraction,
        workspaceTaskProgress: lifecycle.workspaceTaskProgress,
        isActiveView: () => this.app.workspace?.activeLeaf === this.leaf,
        mediaAcceleration: lifecycle.mediaAcceleration,
        globalSearchHotkey: this.globalSearchCommandId
          ? createObsidianCommandHotkeyPort(this.app, this.globalSearchCommandId)
          : undefined,
        ...(lifecycle.knowledgeSearch ? { knowledgeSearch: lifecycle.knowledgeSearch } : {}),
      });
      // The mount Owner replaces its container. Reattach the same native layer in this
      // synchronous turn; React's eventual content commit, not render(), ends startup.
      if (startup && this.startupElement === startup && !this.closed) {
        this.placeStartup(startup);
      }
      performance.measure('1KU startup: mountIkuView', {
        start: mountStartedAt,
        end: performance.now(),
      });
      if (lifecycle.isRestartRequired()) {
        this.presentRestartRequired();
        return;
      }
      if (!this.opened) {
        this.opened = true;
        lifecycle.onOpen?.();
      }
      this.firstFrame = requestAnimationFrame(() => {
        this.firstFrame = null;
        if (this.closed) return;
        performance.measure('1KU startup: first-frame', {
          start: openStartedAt,
          end: performance.now(),
        });
      });
    } catch (cause) {
      const failures: unknown[] = [];
      try {
        this.releasePresentation();
      } catch (error) {
        failures.push(error);
      }
      // onClose owns drain/admission while closing; never wait on that close from opening.
      if (!this.closed) {
        try {
          await this.drainPresentationExits();
        } catch (error) {
          failures.push(error);
        }
        try {
          await this.releaseAdmission();
        } catch (error) {
          failures.push(error);
        }
        if (!this.closed) {
          this.lifecycle = null;
          try {
            await this.releaseRegistration();
          } catch (error) {
            failures.push(error);
          }
        }
      }
      if (this.closed && cause === controller.signal.reason && !failures.length) return;
      if (!this.closed) {
        this.contentEl.setText(msg(SOURCE_MESSAGES.appViewStartupFailureDescription));
      }
      const cleanupFailures = [...new Set(failures)].filter((failure) => failure !== cause);
      if (cleanupFailures.length)
        throw new AggregateError([cause, ...cleanupFailures], 'IKU_VIEW_STARTUP_EXIT_FAILED', {
          cause,
        });
      throw cause;
    }
  }

  private async showStaticStartupFailure(message: string): Promise<void> {
    this.releasePresentation();
    this.lifecycle = null;
    this.contentEl.setText(message);
    await this.releaseRegistration();
  }

  private showStartup(): HTMLDivElement {
    this.clearStartup();
    const document = this.contentEl.ownerDocument;
    const element = document.createElement('div');
    element.dataset.ikuViewStartup = '';
    element.className = 'absolute inset-0 z-10 grid place-items-center isolate';
    element.setAttribute('role', 'status');
    element.setAttribute('aria-live', 'polite');
    element.setAttribute('aria-atomic', 'true');
    Object.assign(element.style, MODAL_BLUR_OVERLAY_NATIVE_STYLE);
    const card = document.createElement('div');
    card.className = 'iku-startup-card';
    Object.assign(card.style, STARTUP_CARD_STYLE);
    const message = document.createElement('p');
    message.dataset.ikuStartupMessage = '';
    Object.assign(message.style, STARTUP_TEXT_STYLE);
    message.textContent = msg(SOURCE_MESSAGES.appViewStartupMoment);
    const stage = document.createElement('p');
    stage.dataset.ikuStartupStage = '';
    Object.assign(stage.style, STARTUP_TEXT_STYLE);
    stage.textContent = msg(SOURCE_MESSAGES.appViewStartupAdmission);
    const progress = document.createElement('progress');
    Object.assign(progress.style, STARTUP_PROGRESS_STYLE);
    // Omitted value is the native indeterminate primitive; no invented work total.
    progress.setAttribute('aria-label', stage.textContent);
    card.append(message, stage, progress);
    element.append(card);
    this.placeStartup(element);
    this.startupElement = element;
    return element;
  }

  private placeStartup(element: HTMLDivElement): void {
    const target = this.databaseProgress
      ? (this.mountedView?.portalElement ?? this.contentEl)
      : this.contentEl;
    element.toggleAttribute('data-iku-recovery-popup', this.databaseProgress);
    if (element.parentElement !== target) target.append(element);
  }

  private presentDatabaseLifecycle(snapshot: DatabaseLifecycleInteractionSnapshot): void {
    if (this.closed) return;
    const wasProgress = this.databaseProgress;
    this.databaseProgress = snapshot.state === 'PROGRESS';
    if (this.databaseProgress) {
      if (!wasProgress && this.startupElement)
        this.previousStartupText = {
          message:
            this.startupElement.querySelector('[data-iku-startup-message]')!.textContent ?? '',
          stage: this.startupElement.querySelector('[data-iku-startup-stage]')!.textContent ?? '',
        };
      if (this.startupAnimation) this.clearStartup();
      if (!this.startupElement) this.showStartup();
      this.startupElement!.style.zIndex = '50';
      this.placeStartup(this.startupElement!);
      this.updateStartup(
        '',
        msg(
          snapshot.state === 'PROGRESS' && snapshot.upgrading
            ? SOURCE_MESSAGES.databaseUpgradeProgress
            : snapshot.state === 'PROGRESS' && snapshot.repairing
              ? SOURCE_MESSAGES.databaseRepairProgress
              : SOURCE_MESSAGES.databaseRecoveryProgressDescription,
        ),
      );
    } else if (snapshot.state !== 'IDLE') {
      this.clearStartup();
    } else if (wasProgress) {
      this.startupElement?.style.removeProperty('z-index');
      if (this.initialContentCommitted && this.startupElement)
        this.finishStartup(this.startupElement);
      else
        this.updateStartup(
          this.previousStartupText?.message ?? msg(SOURCE_MESSAGES.appViewStartupMoment),
          this.previousStartupText?.stage ?? msg(SOURCE_MESSAGES.appViewStartupAdmission),
        );
    }
  }

  private updateStartup(message: string, stage: string): void {
    const element = this.startupElement;
    if (!element) return;
    element.querySelector('[data-iku-startup-message]')!.textContent = message;
    element.querySelector('[data-iku-startup-stage]')!.textContent = stage;
    element.querySelector('progress')!.setAttribute('aria-label', stage);
  }

  private finishStartup(expected: HTMLDivElement): void {
    if (this.closed || this.startupElement !== expected) return;
    if (typeof expected.animate !== 'function') {
      this.clearStartup();
      return;
    }
    const animation = expected.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: MODAL_BLUR_OVERLAY_DURATION_MS,
      fill: 'forwards',
    });
    this.startupAnimation = animation;
    const finished = () => {
      if (this.startupElement === expected) this.clearStartup();
    };
    void animation.finished.then(finished, finished);
  }

  private clearStartup(): void {
    const animation = this.startupAnimation;
    const element = this.startupElement;
    this.startupAnimation = null;
    this.startupElement = null;
    try {
      animation?.cancel();
    } finally {
      element?.remove();
    }
  }

  private releasePresentation(): void {
    const frame = this.firstFrame;
    this.firstFrame = null;
    const stopDatabasePresentation = this.stopDatabasePresentation;
    const stopActiveViewPresentation = this.stopActiveViewPresentation;
    this.stopDatabasePresentation = null;
    this.stopActiveViewPresentation = null;
    this.databaseProgress = false;
    this.previousStartupText = null;
    const failures: unknown[] = [];
    for (const release of [
      () => stopDatabasePresentation?.(),
      () => stopActiveViewPresentation?.(),
      () => this.clearStartup(),
      () => {
        if (frame !== null) cancelAnimationFrame(frame);
      },
      () => this.releaseMountedView(),
      () => this.contentEl.replaceChildren(),
    ]) {
      try {
        release();
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'IKU_NATIVE_VIEW_EXIT_FAILED');
  }

  private releaseMountedView(): void {
    const mounted = this.mountedView;
    this.mountedView = null;
    if (!mounted) return;
    const completion = mounted.whenDisposed();
    this.trackPresentationExit(completion);
    mounted.dispose();
  }

  private trackPresentationExit(completion: Promise<void>): void {
    this.presentationExits.add(completion);
    void completion.then(
      () => this.presentationExits.delete(completion),
      (cause) => {
        this.presentationExits.delete(completion);
        this.presentationExitFailures.push(cause);
      },
    );
  }

  private async drainPresentationExits(retainFailures = false): Promise<void> {
    while (this.presentationExits.size) await Promise.allSettled(this.presentationExits);
    // Replacement may be interrupted by close; close still owns those failure results.
    const failures = retainFailures
      ? [...this.presentationExitFailures]
      : this.presentationExitFailures.splice(0);
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'IKU_NATIVE_UI_EXIT_FAILED');
  }

  private releaseAdmission(): Promise<void> {
    if (this.admissionRelease) return this.admissionRelease;
    if (!this.admitted) return Promise.resolve();
    this.admitted = false;
    this.opened = false;
    const lifecycle = this.lifecycle;
    return (this.admissionRelease = Promise.resolve().then(() => lifecycle?.onClose?.()));
  }

  private releaseRegistration(): Promise<void> {
    return (this.registrationRelease ??= Promise.resolve().then(() => this.afterClose?.(this)));
  }

  private trackNativeOpening<T>(open: () => Promise<T>): Promise<T> {
    const task = open();
    this.nativeOpenings.add(task);
    const settled = () => this.nativeOpenings.delete(task);
    void task.then(settled, settled);
    return task;
  }

  override onClose(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    return (this.closing = (async () => {
      const failures: unknown[] = [];
      try {
        const prepared = this.mountedView?.prepareLeave() ?? true;
        if (!(typeof prepared === 'boolean' ? prepared : await prepared))
          throw new Error('IKU_PAGE_LEAVE_FAILED');
      } catch (cause) {
        failures.push(cause);
      }
      for (const release of [
        () => this.viewController?.abort(),
        () => this.releasePresentation(),
      ]) {
        try {
          release();
        } catch (cause) {
          failures.push(cause);
        }
      }
      await Promise.allSettled([this.opening]);
      await Promise.allSettled(this.nativeOpenings);
      try {
        await this.drainPresentationExits();
      } catch (cause) {
        failures.push(cause);
      }
      try {
        await this.releaseAdmission();
      } catch (cause) {
        failures.push(cause);
      } finally {
        this.lifecycle = null;
      }
      try {
        await this.releaseRegistration();
      } catch (cause) {
        failures.push(cause);
      }
      const uniqueFailures = [...new Set(failures)];
      if (uniqueFailures.length === 1) throw uniqueFailures[0];
      if (uniqueFailures.length)
        throw new AggregateError(uniqueFailures, 'IKU_NATIVE_VIEW_EXIT_FAILED');
    })());
  }
}
