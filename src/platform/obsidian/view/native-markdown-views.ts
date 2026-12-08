/**
 * OWNER CONTRACT — native Markdown Component attachment, replacing audio-only discovery.
 * Owns source/root transport and capability demand. Preferences, editor, media and feature
 * resources retain their original Owners. Bootstrap supplies this same instance to cold code.
 * @hard-rule Native property presentation -> NativeMarkdownViews -> configured scope and
 * collapsed/hidden policy apply once per target; manual folds and borrowed styles survive exit.
 */
import { Component, Notice, editorInfoField, type MarkdownView, type Plugin } from 'obsidian';
import { EditorView } from '@codemirror/view';
import { createHash } from 'node:crypto';
import type { AppPreferences, PreferenceRepository } from '@/core/preferences/preferences';
import {
  nativeFeatureApplies,
  nativeFeatureScopeApplies,
  nativeFeatureSelection,
  type NativeFeatureSource,
} from '@/core/preferences/native-feature-selection';
import { isAudioFilePath } from '@/core/knowledge/audio-notes';
import * as diagnostics from '@/core/diagnostics/runtime-diagnostics';
import { msg, SOURCE_MESSAGES } from '@/i18n';
import { loadNativeNoteAdapter } from '../workspace-code';
import { markdownDocumentIdentity } from '../external-file-locator';
import { mountNativeMarkdownScroll } from './native-markdown-scroll';
import type { mountPrivateMarkdownLinks } from './native-markdown-links';
import { localAudioLinkPath, readNativeAudioDocument } from './native-audio-references';
import type {
  NativeMarkdownStyleTarget,
  createNativeMarkdownPresentation,
} from './native-markdown-presentation';
import {
  nativeParent,
  nativeContains,
  type NativeMarkdownSurfaceHost,
} from './native-markdown-surface';
const reportNativeViewFailure = (cause: unknown) =>
  diagnostics.error('NATIVE_MARKDOWN_ATTACHMENT_FAILED', cause);

export type NativeMarkdownClipboardEdit =
  | { kind: 'copy' }
  | { kind: 'change'; path: string }
  | { kind: 'cut'; path: string; text: string }
  | { kind: 'paste'; path: string; text: string };

export type SubscribeMarkdownClipboard = (
  listener: (edit: NativeMarkdownClipboardEdit) => void,
) => () => void;

type Styles = ReturnType<typeof createNativeMarkdownPresentation>;
type StyleHandle = ReturnType<Styles['mount']>;
type Notes = import('./native-audio-notes').NativeAudioNotes;
type AudioDocumentRead = {
  file: MarkdownView['file'];
  source: string;
  version?: string;
  work: ReturnType<typeof readNativeAudioDocument>;
};
type NativePropertiesEditor = {
  readonly collapsed: boolean;
  readonly containerEl?: HTMLElement;
  setCollapse(collapsed: boolean, animateAndPersist: boolean): void;
};
interface Options {
  readonly appearanceRoot?: HTMLElement | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly restored?: (() => void) | undefined;
  readonly subscribeMode?: ((listener: () => void) => () => void) | undefined;
  readonly isReady?: (() => boolean) | undefined;
  readonly trackExit?: ((completion: Promise<void>) => void) | undefined;
}
interface Origin {
  source: NativeFeatureSource;
  options: Options;
  getView(): MarkdownView | undefined;
}
interface Entry {
  splitLinks?:
    | {
        readonly links: ReturnType<typeof mountPrivateMarkdownLinks>;
        release(): void;
      }
    | undefined;
  propertyDocument?: Awaited<
    ReturnType<typeof import('./native-markdown-properties').createFileProperties>
  >;
  view: MarkdownView;
  source: NativeFeatureSource;
  target: NativeMarkdownStyleTarget;
  options: Options;
  closed: boolean;
  deferClose: boolean;
  field: boolean;
  dirty: boolean;
  style?: StyleHandle | undefined;
  styleController?: AbortController | undefined;
  styleWork?: Promise<void> | undefined;
  audioWork?: Promise<Notes | undefined> | undefined;
  notes?: Notes | undefined;
  audioDocument?: AudioDocumentRead | undefined;
  remove(): void;
  scroll?: ReturnType<typeof mountNativeMarkdownScroll> | undefined;
  audioDemands?: Map<AbortSignal, () => void> | undefined;
  audioDemand?: boolean | undefined;
  audioDemandFile?: MarkdownView['file'] | undefined;
  properties?:
    | {
        file: MarkdownView['file'];
        editor: NativePropertiesEditor;
        original: boolean;
        mode: AppPreferences['noteProperties']['mode'];
        scope: AppPreferences['noteProperties']['scope'];
        container?: HTMLElement | undefined;
        display?: string | undefined;
        displayPriority?: string | undefined;
      }
    | undefined;
}

export function createNativeMarkdownViews(
  plugin: Plugin,
  getPreferences: () => Promise<PreferenceRepository>,
  releasePreferences: () => Promise<void>,
  getStyles: () => Promise<Styles>,
) {
  const clipboardListeners = new Set<Parameters<SubscribeMarkdownClipboard>[0]>();
  let clipboardExtensionRegistered = false;
  const subscribeClipboardEdits: SubscribeMarkdownClipboard = (listener) => {
    if (!clipboardExtensionRegistered && plugin.registerEditorExtension) {
      const publish = (edit: NativeMarkdownClipboardEdit) => {
        for (const consume of clipboardListeners) consume(edit);
      };
      plugin.registerEditorExtension([
        EditorView.domEventObservers({ copy: () => publish({ kind: 'copy' }) }),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged || !clipboardListeners.size) return;
          const path = update.state.field(editorInfoField, false)?.file?.path;
          if (!path) return;
          for (const transaction of update.transactions) {
            if (!transaction.docChanged) continue;
            if (!transaction.isUserEvent('delete.cut') && !transaction.isUserEvent('input.paste')) {
              publish({ kind: 'change', path });
              continue;
            }
            const cut = transaction.isUserEvent('delete.cut');
            const parts: string[] = [];
            transaction.changes.iterChanges((from, to, _newFrom, _newTo, inserted) => {
              parts.push(cut ? transaction.startState.sliceDoc(from, to) : inserted.toString());
            });
            const text = parts.join('\n');
            publish({ kind: cut ? 'cut' : 'paste', path, text });
          }
        }),
      ]);
      clipboardExtensionRegistered = true;
    }
    clipboardListeners.add(listener);
    return () => void clipboardListeners.delete(listener);
  };
  const views = new Map<MarkdownView, Entry>();
  const audioReads = new Set<Promise<void>>();
  const entries = new Set<Entry>();
  const openViewListeners = new Set<() => void>();
  const notifyOpenViews = () => {
    for (const listener of openViewListeners) listener();
  };
  const nodes = new WeakMap<Node, Entry | Origin>();
  let preferences: PreferenceRepository | undefined;
  let snapshot: AppPreferences | undefined;
  let preferenceWork: Promise<void> | undefined;
  let stopPreferences: (() => void) | undefined;
  let closing = false;
  let disposal: Promise<void> | undefined;
  const find = (element: Node) => {
    for (let node: Node | null = element; node; node = nativeParent(node)) {
      const found = nodes.get(node);
      if (found) return found;
    }
  };
  const hasAudioDemand = (view: MarkdownView) => {
    if (!view.file) return false;
    const metadata = plugin.app.metadataCache.getFileCache(view.file);
    if (
      metadata?.embeds?.some((embed) => isAudioFilePath(embed.link)) ||
      metadata?.links?.some((link) => localAudioLinkPath(link.link))
    )
      return true;
    const source = view.getViewData();
    // Metadata can lag editing/fenced content; the original URI validator qualifies candidates.
    for (const [candidate] of source.matchAll(/\bfile:[^\s<>]+/gi))
      if (localAudioLinkPath(candidate.replace(/\)+$/, ''))) return true;
    if (/`{3}|~{3}/.test(source))
      for (const candidate of source.matchAll(/(?:^|\n) {0,3}!\[\[([^\]\r\n]+)\]\]/g))
        if (isAudioFilePath(candidate[1]!.split(/[|#]/, 1)[0]!)) return true;
    return false;
  };
  // Empty native editors remain valid drop targets while a real audio context exists.
  const audioContext = (entry: Entry) => {
    if (entry.audioDemands?.size) return true;
    if (entry.audioDemand === undefined || entry.audioDemandFile !== entry.view.file) {
      entry.audioDemand = hasAudioDemand(entry.view);
      entry.audioDemandFile = entry.view.file;
    }
    return entry.audioDemand;
  };
  const audioAllowed = (entry: Entry) =>
    !!snapshot && nativeFeatureApplies(nativeFeatureSelection(snapshot, 'audio'), entry.source);
  const needsNotes = (force: boolean) =>
    force || [...views.values()].some((entry) => audioAllowed(entry) && audioContext(entry));
  const valid = (entry: Entry) =>
    !closing &&
    !entry.closed &&
    !entry.deferClose &&
    !entry.options.signal?.aborted &&
    entry.target.contentEl.isConnected;
  const forgetStaleAudioDocument = (entry: Entry) => {
    const read = entry.audioDocument;
    if (read && (read.file !== entry.view.file || read.source !== entry.view.getViewData()))
      entry.audioDocument = undefined;
  };
  const styleReady = (entry: Entry) => valid(entry) && (entry.options.isReady?.() ?? true);
  const propertiesEditor = (entry: Entry) =>
    (entry.view as MarkdownView & { metadataEditor?: NativePropertiesEditor }).metadataEditor;
  const restoreProperties = (entry: Entry) => {
    const previous = entry.properties;
    entry.properties = undefined;
    if (
      previous?.mode === 'hidden' &&
      previous.container?.style.getPropertyValue('display') === 'none' &&
      previous.container.style.getPropertyPriority('display') === 'important'
    ) {
      if (previous.display)
        previous.container.style.setProperty('display', previous.display, previous.displayPriority);
      else previous.container.style.removeProperty('display');
    }
    if (
      previous &&
      entry.view.file === previous.file &&
      propertiesEditor(entry) === previous.editor &&
      previous.mode === 'collapsed' &&
      previous.editor.collapsed
    )
      previous.editor.setCollapse(previous.original, false);
  };
  const applyProperties = (entry: Entry) => {
    if (entry.field || !styleReady(entry) || !snapshot || !entry.view.file) return;
    const preference = snapshot.noteProperties;
    if (!preference.enabled || !nativeFeatureScopeApplies(preference.scope, entry.source)) {
      restoreProperties(entry);
      return;
    }
    const editor = propertiesEditor(entry);
    if (!editor || typeof editor.setCollapse !== 'function') return;
    const container = editor.containerEl;
    if (preference.mode === 'hidden' && !container) return;
    const previous = entry.properties;
    const sameTarget = previous?.file === entry.view.file && previous?.editor === editor;
    if (
      sameTarget &&
      previous.mode === preference.mode &&
      previous.container === container &&
      previous.scope === preference.scope
    )
      return;
    restoreProperties(entry);
    entry.properties = {
      file: entry.view.file,
      editor,
      original: editor.collapsed,
      mode: preference.mode,
      scope: preference.scope,
      container,
      display: container?.style.getPropertyValue('display'),
      displayPriority: container?.style.getPropertyPriority('display'),
    };
    // The native false flag suppresses animation and fold persistence; manual toggles stay native.
    if (preference.mode === 'hidden') container!.style.setProperty('display', 'none', 'important');
    else editor.setCollapse(true, false);
  };
  const resolvedMode = (entry: Entry): 'light' | 'dark' =>
    entry.options.appearanceRoot?.dataset.ikuThemeMode === 'dark'
      ? 'dark'
      : entry.options.appearanceRoot?.dataset.ikuThemeMode === 'light'
        ? 'light'
        : entry.target.contentEl.ownerDocument.body.classList.contains('theme-dark')
          ? 'dark'
          : 'light';
  const ensurePreferences = () => {
    if (preferenceWork) return preferenceWork;
    let work!: Promise<void>;
    work = (async () => {
      const repository = await getPreferences();
      if (closing || preferenceWork !== work) return;
      let received = false;
      const unsubscribe = repository.subscribe((value) => {
        received = true;
        const previous = snapshot;
        const repairChanged =
          snapshot?.noteProperties.repairFormatting !== value.noteProperties.repairFormatting;
        snapshot = value;
        if (repairChanged)
          for (const entry of views.values()) entry.propertyDocument?.notifyChanged();
        const cssChanged =
          !previous ||
          previous.editorCss.enabled !== value.editorCss.enabled ||
          previous.editorCss.scope !== value.editorCss.scope;
        const audioChanged =
          !previous ||
          previous.audioPlayerEnabled !== value.audioPlayerEnabled ||
          previous.audioPlayerScope !== value.audioPlayerScope;
        const propertiesChanged =
          !previous ||
          previous.noteProperties.enabled !== value.noteProperties.enabled ||
          previous.noteProperties.mode !== value.noteProperties.mode ||
          previous.noteProperties.scope !== value.noteProperties.scope;
        for (const entry of entries) {
          if (propertiesChanged) applyProperties(entry);
          if (cssChanged) requestStyle(entry);
          if (audioChanged && !entry.field) void ensureNotes(entry).catch(reportNativeViewFailure);
        }
      });
      stopPreferences = unsubscribe;
      const value = await repository.load();
      if (closing || preferenceWork !== work) return;
      preferences = repository;
      if (!received) snapshot = value;
    })().catch((cause) => {
      if (preferenceWork === work) {
        stopPreferences?.();
        stopPreferences = undefined;
        preferenceWork = undefined;
      }
      throw cause;
    });
    preferenceWork = work;
    return work;
  };

  const requestStyle = (entry: Entry) => {
    applyProperties(entry);
    entry.dirty = true;
    if (snapshot && !nativeFeatureApplies(snapshot.editorCss, entry.source))
      entry.styleController?.abort();
    if (entry.styleWork || !styleReady(entry)) return;
    entry.styleWork = (async () => {
      await ensurePreferences();
      applyProperties(entry);
      while (entry.dirty && styleReady(entry)) {
        entry.dirty = false;
        if (!snapshot || !nativeFeatureApplies(snapshot.editorCss, entry.source)) {
          const wasStyled = !!entry.style;
          entry.styleController?.abort();
          entry.style?.dispose();
          entry.style = undefined;
          entry.styleController = undefined;
          if (wasStyled) entry.options.restored?.();
          continue;
        }
        if (entry.styleController?.signal.aborted) {
          entry.style = undefined;
          entry.styleController = undefined;
        }
        if (!entry.style) {
          const controller = new AbortController();
          entry.styleController = controller;
          const factory = await getStyles();
          if (!styleReady(entry) || controller.signal.aborted) continue;
          entry.style = factory.mount(entry.target, resolvedMode(entry), controller.signal);
          await entry.style.ready;
        } else await entry.style.updateMode(resolvedMode(entry), entry.styleController!.signal);
        if (styleReady(entry)) entry.style.synchronize();
      }
    })()
      .catch((cause) => {
        if (!entry.closed && !entry.styleController?.signal.aborted) {
          reportNativeViewFailure(cause);
          void new Notice(msg(SOURCE_MESSAGES.settingsEditorCssApplyFailed));
        }
        entry.style?.dispose();
        entry.style = undefined;
        entry.styleController = undefined;
      })
      .finally(() => {
        entry.styleWork = undefined;
        if (entry.dirty && styleReady(entry)) requestStyle(entry);
      });
  };
  const ensureNotes = (entry: Entry, force = false): Promise<Notes | undefined> => {
    if (!valid(entry) || entry.field) return Promise.resolve(undefined);
    if (entry.audioWork)
      return force
        ? entry.audioWork.then((notes) => notes ?? ensureNotes(entry, true))
        : entry.audioWork;
    let admitted: boolean | undefined;
    return (entry.audioWork = (async () => {
      await ensurePreferences();
      if (!valid(entry) || !snapshot) return;
      admitted = audioAllowed(entry);
      if (!admitted || !needsNotes(force)) {
        const notes = entry.notes;
        if (notes) {
          await notes.setEnabled(false);
          if (!valid(entry) || !snapshot) return;
          if ((!audioAllowed(entry) || !needsNotes(force)) && entry.notes === notes) {
            notes.dispose();
            entry.notes = undefined;
            entry.audioDocument = undefined;
            if (entry.source === 'obsidian') {
              entry.scroll?.dispose();
              entry.scroll = undefined;
            }
          }
        }
        return;
      }
      if (!entry.notes) {
        if (typeof IKU_PREPARE_UI_DEPENDENCIES === 'function') await IKU_PREPARE_UI_DEPENDENCIES();
        const adapter = await loadNativeNoteAdapter();
        if (!valid(entry) || !audioAllowed(entry) || !needsNotes(force)) return;
        entry.scroll ??= mountNativeMarkdownScroll(entry.view);
        entry.notes = adapter.mountNativeAudioNotes(
          { surfaces: api, scroll: entry.scroll },
          entry.view,
          plugin.app,
          true,
          preferences,
        );
        if (audioContext(entry)) scanViews();
      }
      if (entry.notes) {
        await entry.notes.setEnabled(true);
        await entry.notes.synchronize();
      }
      if (!valid(entry) || !snapshot) return;
      if ((!audioAllowed(entry) || !needsNotes(force)) && entry.notes) {
        await entry.notes.setEnabled(false);
        if (!valid(entry) || !snapshot) return;
        if (!audioAllowed(entry) || !needsNotes(force)) {
          entry.notes.dispose();
          entry.notes = undefined;
          entry.audioDocument = undefined;
          if (entry.source === 'obsidian') {
            entry.scroll?.dispose();
            entry.scroll = undefined;
          }
        }
      }
      return entry.notes;
    })().finally(() => {
      entry.audioWork = undefined;
      if (admitted !== undefined && valid(entry) && admitted !== audioAllowed(entry))
        void ensureNotes(entry).catch(reportNativeViewFailure);
      if (!entry.notes) void releasePreferences().catch(reportNativeViewFailure);
    }));
  };
  const forget = (entry: Entry) => {
    if (entry.closed) return;
    entry.closed = true;
    entry.audioDocument = undefined;
    const failures: unknown[] = [];
    for (const cleanup of [
      () => entry.splitLinks?.release(),
      () => restoreProperties(entry),
      () => entry.styleController?.abort(),
      () => entry.style?.dispose(),
      () => entry.notes?.dispose(),
      () => entry.scroll?.dispose(),
    ])
      try {
        cleanup();
      } catch (cause) {
        failures.push(cause);
      }
    entry.style = undefined;
    entry.notes = undefined;
    entry.splitLinks = undefined;
    for (const [signal, release] of entry.audioDemands ?? [])
      signal.removeEventListener('abort', release);
    entry.audioDemands?.clear();
    entries.delete(entry);
    nodes.delete(entry.target.contentEl);
    if (!entry.field) {
      views.delete(entry.view);
      nodes.delete(entry.view.containerEl);
      if (!closing) {
        notifyOpenViews();
        for (const remaining of views.values())
          void ensureNotes(remaining).catch(reportNativeViewFailure);
      }
    }
    if (!entries.size) {
      stopPreferences?.();
      stopPreferences = undefined;
      snapshot = undefined;
      preferences = undefined;
      preferenceWork = undefined;
    }
    void Promise.allSettled([entry.styleWork, entry.audioWork])
      .then(releasePreferences)
      .catch(reportNativeViewFailure);
    if (failures.length)
      throw new AggregateError(failures, 'NATIVE_MARKDOWN_ATTACHMENT_EXIT_FAILED');
  };
  const attach = (view: MarkdownView, source: NativeFeatureSource, options: Options = {}) => {
    if (typeof view.getMode !== 'function') throw new Error('NATIVE_MD_VIEW_REQUIRED');
    const existing = views.get(view);
    if (existing) return existing;
    if (closing) throw new Error('NATIVE_MARKDOWN_ATTACHMENTS_CLOSED');
    const child = new (class extends Component {
      override onunload() {
        if (!entry.deferClose) forget(entry);
      }
    })();
    const target: NativeMarkdownStyleTarget = {
      contentEl: view.contentEl,
      getMode: () => view.getMode(),
      onResize: () => view.onResize(),
    };
    const entry: Entry = {
      view,
      source,
      target,
      options,
      closed: false,
      deferClose: false,
      field: false,
      dirty: false,
      remove() {
        entry.deferClose = false;
        try {
          view.removeChild(child);
        } finally {
          forget(entry);
        }
      },
    };
    views.set(view, entry);
    entries.add(entry);
    nodes.set(view.containerEl, entry);
    nodes.set(view.contentEl, entry);
    notifyOpenViews();
    if (source === '1ku') {
      entry.scroll = mountNativeMarkdownScroll(view);
      entry.scroll.synchronize();
    }
    view.addChild(child);
    if (options.subscribeMode)
      child.register(
        options.subscribeMode(() => {
          for (const related of entries) if (related.view === view) requestStyle(related);
        }),
      );
    const abort = () => {
      entry.audioDocument = undefined;
      entry.styleController?.abort();
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    child.register(() => options.signal?.removeEventListener('abort', abort));
    requestStyle(entry);
    void ensureNotes(entry).catch(reportNativeViewFailure);
    return entry;
  };
  const synchronizeSplitMarkdown = (entry: Entry) => {
    if (!entry.splitLinks || entry.splitLinks.links.retain(entry.view.file)) return;
    const previous = entry.splitLinks;
    entry.splitLinks = undefined;
    previous.release();
  };
  const scanViews = () => {
    if (closing) return;
    for (const leaf of plugin.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view as MarkdownView;
      if (
        !view.file ||
        !view.containerEl.isConnected ||
        view.containerEl.closest('[data-iku-native-md]')
      )
        continue;
      attach(view, 'obsidian');
    }
    for (const entry of views.values()) {
      synchronizeSplitMarkdown(entry);
      if (entry.audioDocument?.file !== entry.view.file) entry.audioDocument = undefined;
      requestStyle(entry);
      void ensureNotes(entry).catch(reportNativeViewFailure);
    }
    notifyOpenViews();
  };
  plugin.registerEvent(plugin.app.workspace.on('layout-change', scanViews));
  plugin.registerEvent(plugin.app.workspace.on('file-open', scanViews));
  plugin.registerEvent(
    plugin.app.workspace.on('editor-change', (_editor, info) => {
      const view = info as MarkdownView;
      if (typeof view.getViewData !== 'function') return;
      const entry = views.get(view);
      if (entry) {
        forgetStaleAudioDocument(entry);
        entry.propertyDocument?.notifyChanged();
        entry.audioDemand = undefined;
        if (!entry.notes && audioAllowed(entry) && audioContext(entry))
          void ensureNotes(entry).catch(reportNativeViewFailure);
      } else if (view.file && view.containerEl.isConnected) scanViews();
    }),
  );
  plugin.registerEvent(
    plugin.app.metadataCache.on('changed', (file) => {
      if (closing) return;
      const affected = [...views.values()].filter((entry) => entry.view.file === file);
      if (!affected.length) return;
      const needed = [...views.values()].some((entry) => !!entry.notes);
      for (const entry of affected) {
        forgetStaleAudioDocument(entry);
        entry.propertyDocument?.notifyChanged();
        entry.audioDemand = undefined;
        requestStyle(entry);
      }
      // A real audio context also admits empty drop targets; retain that shared admission rule.
      const targets = needed !== needsNotes(false) ? views.values() : affected;
      for (const entry of targets) void ensureNotes(entry).catch(reportNativeViewFailure);
    }),
  );
  plugin.registerEvent(
    plugin.app.workspace.on('css-change', () => {
      for (const entry of entries) requestStyle(entry);
    }),
  );
  plugin.app.workspace.onLayoutReady(scanViews);
  const api = {
    subscribeClipboardEdits,
    audioSourceVersion(view: MarkdownView, source: string) {
      const read = views.get(view)?.audioDocument;
      const version = () => createHash('sha256').update(source, 'utf16le').digest('hex');
      return read && read.file === view.file && read.source === source
        ? (read.version ??= version())
        : version();
    },
    readAudioDocument(view: MarkdownView, source: string) {
      const entry = views.get(view);
      if (!entry || !valid(entry)) return;
      const previous = entry.audioDocument;
      if (previous && previous.file === view.file && previous.source === source)
        return previous.work;
      const read: AudioDocumentRead = {
        file: view.file,
        source,
        work: readNativeAudioDocument(plugin.app, source),
      };
      entry.audioDocument = read;
      // Obsidian's metadata parse cannot be cancelled. Let the original exit await its settlement.
      const discard = () => {
        if (entry.audioDocument === read) entry.audioDocument = undefined;
      };
      const completion = read.work
        .then(() => {
          if (!valid(entry) || view.file !== read.file) discard();
        }, discard)
        .finally(() => {
          audioReads.delete(completion);
        });
      audioReads.add(completion);
      entry.options.trackExit?.(completion);
      return read.work;
    },
    openViews(path?: string): readonly MarkdownView[] {
      const identity = path === undefined ? undefined : markdownDocumentIdentity(path);
      if (path !== undefined && identity === undefined) return [];
      const matches = (view: MarkdownView) =>
        view.file && (path === undefined || markdownDocumentIdentity(view.file) === identity);
      const result = new Set<MarkdownView>();
      for (const entry of entries)
        if (!entry.field && !entry.closed && !entry.deferClose && matches(entry.view))
          result.add(entry.view);
      for (const leaf of plugin.app.workspace.getLeavesOfType('markdown')) {
        const view = leaf.view as MarkdownView;
        if (!views.get(view)?.deferClose && matches(view) && typeof view.getViewData === 'function')
          result.add(view);
      }
      return [...result];
    },
    observeOpenViews(listener: () => void) {
      openViewListeners.add(listener);
      return () => {
        openViewListeners.delete(listener);
      };
    },
    get propertyRepairEnabled() {
      return snapshot?.noteProperties.repairFormatting ?? true;
    },
    registerProperties(view: MarkdownView, document: NonNullable<Entry['propertyDocument']>) {
      const entry = views.get(view);
      if (!entry) throw new Error('NATIVE_MARKDOWN_PROPERTIES_OWNER_REQUIRED');
      entry.propertyDocument = document;
      return () => {
        if (entry.propertyDocument === document) delete entry.propertyDocument;
      };
    },
    restoreProperties(checking: boolean) {
      const active = plugin.app.workspace.activeLeaf?.view;
      const entry =
        views.get(active as MarkdownView) ??
        [...views.values()].find(
          (candidate) =>
            active &&
            !candidate.closed &&
            !candidate.deferClose &&
            candidate.propertyDocument &&
            nativeContains(active.containerEl, candidate.target.contentEl),
        );
      const properties = entry?.propertyDocument?.properties;
      if (!properties?.canRestore) return false;
      if (!checking)
        void properties.restore!().catch((cause) =>
          diagnostics.error('MARKDOWN_PROPERTY_RESTORE_FAILED', cause),
        );
      return true;
    },
    resolve(element: Element) {
      let found = find(element);
      if (!found && !closing) {
        const leaf = plugin.app.workspace
          .getLeavesOfType('markdown')
          .find(
            (candidateLeaf) =>
              typeof (candidateLeaf.view as MarkdownView).getMode === 'function' &&
              nativeContains(candidateLeaf.view.containerEl, element),
          );
        if (leaf) found = attach(leaf.view as MarkdownView, 'obsidian');
      }
      if (!found) return;
      const view = 'view' in found ? found.view : found.getView();
      if (view)
        return {
          view,
          source: found.source,
          content: 'target' in found ? found.target.contentEl : view.contentEl,
          signal: found.options.signal,
          trackExit: found.options.trackExit,
        };
    },
    prepare(
      element: HTMLElement,
      source: NativeFeatureSource,
      getView: Origin['getView'],
      options: Options,
    ) {
      const origin = { source, getView, options };
      nodes.set(element, origin);
      return () => {
        if (nodes.get(element) === origin) nodes.delete(element);
      };
    },
    attach(view: MarkdownView, source: NativeFeatureSource, options: Options = {}) {
      const entry = attach(view, source, options);
      return {
        get notes() {
          return entry.notes;
        },
        ready: ensureNotes(entry),
        beginClose() {
          entry.deferClose = true;
          entry.audioDocument = undefined;
          entry.styleController?.abort();
          if (!closing) notifyOpenViews();
        },
        synchronize() {
          entry.scroll?.synchronize();
          requestStyle(entry);
          return Promise.all([entry.styleWork, ensureNotes(entry)]).then(([, notes]) => notes);
        },
        dispose: () => entry.remove(),
      };
    },
    ensure(view: MarkdownView, signal?: AbortSignal) {
      if (closing || signal?.aborted) return Promise.resolve(undefined);
      const origin = find(view.containerEl);
      const entry = views.get(view) ?? attach(view, origin?.source ?? 'obsidian', origin?.options);
      if (signal && !entry.audioDemands?.has(signal)) {
        const release = () => {
          entry.audioDemands?.delete(signal);
          if (!closing)
            for (const current of views.values())
              void ensureNotes(current).catch(reportNativeViewFailure);
        };
        (entry.audioDemands ??= new Map()).set(signal, release);
        signal.addEventListener('abort', release, { once: true });
      }
      return ensureNotes(entry, true);
    },
    attachField(view: MarkdownView, target: NativeMarkdownStyleTarget) {
      const parent = views.get(view);
      if (!parent) throw new Error('NATIVE_MARKDOWN_FIELD_OWNER_REQUIRED');
      const entry: Entry = {
        view,
        source: parent.source,
        target,
        options: parent.options,
        closed: false,
        deferClose: false,
        field: true,
        dirty: false,
        remove: () => forget(entry),
      };
      entries.add(entry);
      nodes.set(target.contentEl, entry);
      requestStyle(entry);
      return { synchronize: () => requestStyle(entry), dispose: () => forget(entry) };
    },
    adoptSplitMarkdown(
      view: MarkdownView,
      links: ReturnType<typeof mountPrivateMarkdownLinks>,
      bind: (
        signal: AbortSignal,
        preference: () => 'component' | 'system',
        synchronize: () => void,
      ) => () => void,
    ) {
      const entry = attach(view, 'obsidian');
      const cancellation = new AbortController();
      entry.splitLinks?.release();
      const unbind = bind(
        cancellation.signal,
        () => snapshot?.fileOpenDefault ?? 'component',
        () => synchronizeSplitMarkdown(entry),
      );
      entry.splitLinks = {
        links,
        release() {
          cancellation.abort();
          try {
            unbind();
          } finally {
            links.dispose();
          }
        },
      };
    },
    synchronize: scanViews,
    prepareTargets: scanViews,
    get consumerCount() {
      return entries.size;
    },
    get workspaceConsumerCount() {
      return [...views.values()].filter((entry) => entry.notes || entry.audioWork).length;
    },
    dispose() {
      if (disposal) return disposal;
      closing = true;
      clipboardListeners.clear();
      openViewListeners.clear();
      const closingEntries = [...entries];
      const pending = [
        ...audioReads,
        ...closingEntries.flatMap((entry) => [entry.audioWork, entry.styleWork]),
      ];
      const failures: unknown[] = [];
      for (const entry of closingEntries)
        try {
          entry.remove();
        } catch (cause) {
          failures.push(cause);
        }
      stopPreferences?.();
      return (disposal = Promise.allSettled(pending).then(() => {
        if (failures.length)
          throw new AggregateError(failures, 'NATIVE_MARKDOWN_ATTACHMENTS_EXIT_FAILED');
      }));
    },
  } satisfies NativeMarkdownSurfaceHost & Record<string, unknown>;
  return api;
}
export type NativeMarkdownViews = ReturnType<typeof createNativeMarkdownViews>;
