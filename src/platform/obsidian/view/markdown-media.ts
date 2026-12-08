/**
 * OWNER CONTRACT — native embeds and local audio LINKs at the original Platform Host seam.
 * Owns registration/delegation and native Component load/unload, not Markdown syntax or playback.
 * Audio uses its independent scope on attached MarkdownViews; video remains scoped to 1KU.
 * Extend this same Component lifecycle; disabled audio delegates and exit restores the current Host handler.
 */
import { Component, MarkdownRenderer, TFile, type Plugin, Notice } from 'obsidian';
import { stat } from 'node:fs/promises';
import { resolveHostFileResource } from '../markdown/local-link-host';
import type { createMediaPlaybackHost } from './media-player';
import { LIBRARY_VIDEO_EXTENSIONS } from '@/core/knowledge/query-contract';
import * as diagnostics from '@/core/diagnostics/runtime-diagnostics';
import {
  AUDIO_FILE_EXTENSIONS,
  EMPTY_AUDIO_NOTES,
  isAudioFilePath,
  type AudioNotes,
} from '@/core/knowledge/audio-notes';
import {
  loadMarkdownDocumentAccess,
  loadMediaResourceUrl,
  loadNativeAudioNotes,
  loadNativeNoteAdapter,
} from '../workspace-code';
import type { PreferenceRepository } from '@/core/preferences/preferences';
import type { NativeAudioLinkHost, NativeMarkdownHost } from './native-audio-notes';
import { msg, SOURCE_MESSAGES } from '@/i18n';
import {
  localAudioLinkPath,
  nativeMediaReferenceOffset,
  readNativeMediaReferences,
} from './native-audio-references';
import type { NativeMarkdownViews } from './native-markdown-views';
import { nativeContains } from './native-markdown-surface';
import {
  nativeFeatureApplies,
  nativeFeatureSelection,
  NATIVE_VIDEO_SELECTION,
} from '@/core/preferences/native-feature-selection';

type Host = ReturnType<typeof createMediaPlaybackHost>;

function markdownView(surfaces: NativeMarkdownViews, element: HTMLElement, sourcePath: string) {
  const view = surfaces.resolve(element)?.view;
  return view?.file?.path === sourcePath ? view : undefined;
}

export async function mountVaultVideo(
  plugin: Plugin,
  file: TFile,
  slot: HTMLElement,
  mount: () => Promise<Host>,
  signal: AbortSignal,
  onResize?: (width: number, height: number) => Promise<void>,
  annotations?: import('./media-player').AudioEmbedAnnotations,
) {
  const qualified = await resolveHostFileResource(plugin.app.vault, file, signal);
  if (!qualified) throw new Error('MEDIA_ITEM_LOCATION_UNAVAILABLE');
  const { sourcePath, resource, info } = qualified;
  signal.throwIfAborted();
  const host = await mount();
  const { mediaResourceUrl } = await loadMediaResourceUrl();
  signal.throwIfAborted();
  return host.mount(
    {
      sourcePath,
      size: info.size,
      mtimeMs: info.mtimeMs,
      uri: mediaResourceUrl(resource, info),
    },
    slot,
    signal,
    onResize,
    annotations,
  );
}

/** Native embeds and D02 LINK facts share the original Editor/Vault write chain. */
async function readEmbedContext(
  plugin: Plugin,
  info: EmbedInfo,
  surfaces: NativeMarkdownViews,
  signal?: AbortSignal,
  audioNotes?: 'required' | 'reuse',
) {
  signal?.throwIfAborted();
  const app = plugin.app;
  const surface = surfaces.resolve(info.containerEl);
  const view = surface?.view;
  if (
    !view ||
    view.file?.path !== info.sourcePath ||
    !surface ||
    !nativeContains(surface.content, info.containerEl)
  )
    throw new Error('MEDIA_RESIZE_SOURCE_UNAVAILABLE', {
      cause: !view
        ? 'VIEW_UNAVAILABLE'
        : view.file?.path !== info.sourcePath
          ? 'DOCUMENT_CHANGED'
          : 'CONTENT_NOT_OWNED',
    });
  const source = view.getViewData();
  const file = view.file;
  const editor = view.editor;
  // Private native seams verified against Obsidian 1.14.4; no whole-note renderer replacement.
  const cm = (editor as unknown as { cm?: import('@codemirror/view').EditorView }).cm;
  const preview = view.previewMode as unknown as {
    containerEl: HTMLElement;
    renderer: { getSectionInfo(el: HTMLElement): { lineStart: number; lineEnd: number } | null };
  };
  // Obsidian retains both surfaces while their embeds finish loading across mode changes.
  const sourceSurface = !preview?.containerEl.contains(info.containerEl);
  const target = localAudioLinkPath(info.linktext);
  const matches = (link: string | null) =>
    link === info.linktext ||
    (link !== null && target !== undefined && localAudioLinkPath(link) === target);
  const audioDocument = audioNotes ? await surfaces.readAudioDocument(view, source) : undefined;
  if (audioNotes === 'required' && !audioDocument) throw new Error('MEDIA_RESIZE_SOURCE_CHANGED');
  const parsed = audioDocument?.parsed ?? (await readNativeMediaReferences(app, source));
  signal?.throwIfAborted();
  // Read the native Widget's current source even while its old DOM is still being reordered.
  const position = sourceSurface
    ? (info.containerEl.closest<NativeAudioLinkHost>('[data-iku-audio-link-source]')
        ?.ikuAudioReferenceOffset ??
      (cm && nativeMediaReferenceOffset(info.containerEl, cm)))
    : undefined;
  const section = sourceSurface ? undefined : preview.renderer.getSectionInfo(info.containerEl);
  const siblings = section
    ? [
        ...preview.containerEl.querySelectorAll<HTMLElement>(
          '.internal-embed, [data-iku-audio-link]',
        ),
      ].filter((el) => {
        const range = preview.renderer.getSectionInfo(el);
        return (
          matches(el.getAttribute('src')) &&
          range?.lineStart === section.lineStart &&
          range?.lineEnd === section.lineEnd
        );
      })
    : [];
  const references = parsed.references.filter((embed) => matches(embed.link));
  const sourceLine = position === undefined ? undefined : editor.offsetToPos(position).line;
  const sourceReferences = references.filter(
    (embed) =>
      sourceLine !== undefined &&
      embed.position.start.line <= sourceLine &&
      sourceLine <= embed.position.end.line,
  );
  const sourceBlock = info.containerEl.closest('.cm-line, .cm-embed-block');
  const sourceSiblings = sourceBlock
    ? [
        ...sourceBlock.querySelectorAll<HTMLElement>('.internal-embed, [data-iku-audio-link]'),
      ].filter((el) => matches(el.getAttribute('src')))
    : [];
  // Native block widgets may map their DOM to the range's end boundary.
  const reference = sourceSurface
    ? sourceReferences.length === 1
      ? sourceReferences[0]
      : sourceSiblings.length === sourceReferences.length
        ? sourceReferences[sourceSiblings.indexOf(info.containerEl)]
        : undefined
    : section
      ? references.filter(
          (embed) =>
            embed.position.start.line >= section.lineStart &&
            embed.position.end.line <= section.lineEnd,
        )[siblings.indexOf(info.containerEl)]
      : undefined;
  if (
    surfaces.resolve(info.containerEl)?.view !== view ||
    view.file !== file ||
    view.file?.path !== info.sourcePath ||
    view.getViewData() !== source ||
    (!reference && !info.containerEl.isConnected)
  )
    throw new Error('MEDIA_RESIZE_SOURCE_CHANGED');
  return {
    view,
    file,
    source,
    sourceMode: view.getMode() === 'source',
    cm,
    reference,
    parsed,
    audioBlock: reference && audioDocument?.readBlock(reference.position.end.offset),
  };
}
async function resolveEmbedContext(
  plugin: Plugin,
  info: EmbedInfo,
  surfaces: NativeMarkdownViews,
  audioNotes?: 'reuse',
) {
  const context = await readEmbedContext(plugin, info, surfaces, undefined, audioNotes);
  if (!context.reference) throw new Error('MEDIA_RESIZE_SOURCE_CHANGED');
  return { ...context, reference: context.reference };
}
async function persistEmbedSize(
  plugin: Plugin,
  info: EmbedInfo,
  width: number,
  height: number,
  surfaces: NativeMarkdownViews,
) {
  const { view, source, sourceMode, cm, reference } = await resolveEmbedContext(
    plugin,
    info,
    surfaces,
  );
  const { start, end } = reference.position;
  const raw = source.slice(start.offset, end.offset);
  // Native displayText defaults to the filename even when a wiki embed has no alias.
  const wiki = raw.startsWith('![[') && raw.endsWith(']]');
  const alias = wiki && !raw.includes('|') ? undefined : reference.displayText;
  if (alias && !/^\d+(?:x\d+)?$/.test(alias)) throw new Error('MEDIA_RESIZE_TEXT_ALIAS');
  const size = alias?.includes('x') ? `${width}x${height}` : String(width);
  let replacement: string;
  if (wiki) replacement = raw.replace(/(?:\|\d+(?:x\d+)?)?\]\]$/, `|${size}]]`);
  else if (raw.startsWith('![')) replacement = raw.replace(/^!\[(?:\d+(?:x\d+)?)?\]/, `![${size}]`);
  else throw new Error('MEDIA_RESIZE_EMBED_SYNTAX');
  if (replacement === raw) return;
  if (sourceMode) {
    // Obsidian replaceRange/transaction force-scroll to the old cursor, away from a resized embed.
    cm!.dispatch({
      changes: { from: start.offset, to: end.offset, insert: replacement },
      scrollIntoView: false,
    });
  } else {
    const file = view.file!;
    const { processCurrentMarkdownText } = await loadMarkdownDocumentAccess();
    if (view.file !== file) throw new Error('MEDIA_RESIZE_SOURCE_CHANGED');
    const result = await processCurrentMarkdownText(
      plugin.app.vault,
      file,
      () => surfaces.openViews(),
      source,
      source.slice(0, start.offset) + replacement + source.slice(end.offset),
    );
    if (result.status === 'REJECTED')
      throw new Error(
        result.reason === 'STALE_CURRENT_SOURCE'
          ? 'MEDIA_RESIZE_SOURCE_CHANGED'
          : (result.detail ?? result.reason),
      );
  }
}

async function audioAnnotations(
  plugin: Plugin,
  info: EmbedInfo,
  filename: string,
  surfaces: NativeMarkdownViews,
  signal: AbortSignal,
): Promise<import('./media-player').AudioEmbedAnnotations | undefined> {
  type Context = Awaited<ReturnType<typeof resolveEmbedContext>>;
  const audioOnLine = (value: Pick<Context, 'parsed' | 'reference'>) =>
    value.parsed.references
      .filter(
        (embed) =>
          (isAudioFilePath(embed.link) || !!localAudioLinkPath(embed.link)) &&
          embed.position.start.line <= value.reference.position.end.line &&
          embed.position.end.line >= value.reference.position.start.line,
      )
      .toSorted((a, b) => a.position.start.offset - b.position.start.offset);
  const checkpoint = ({ view, file, source, sourceMode, cm, reference }: Context) => ({
    view,
    file,
    sourceMode,
    cm,
    link: reference.link,
    from: reference.position.start.offset,
    to: reference.position.end.offset,
    version: surfaces.audioSourceVersion(view, source),
  });
  let baseline: ReturnType<typeof checkpoint>;
  let accepted: AudioNotes;
  let hadBlock: boolean;
  let codec: Awaited<ReturnType<typeof loadNativeAudioNotes>>;
  let adapter: Awaited<ReturnType<typeof loadNativeNoteAdapter>>;
  {
    const initial = await readEmbedContext(plugin, info, surfaces, signal, 'required');
    if (!initial.reference || !initial.audioBlock) return;
    // The native owner can change while the two cold capabilities are loading.
    codec = await loadNativeAudioNotes();
    signal.throwIfAborted();
    adapter = await loadNativeNoteAdapter();
    signal.throwIfAborted();
    if (
      surfaces.resolve(info.containerEl)?.view !== initial.view ||
      initial.view.file !== initial.file ||
      initial.view.getViewData() !== initial.source
    )
      return;
    const fresh = { ...initial, reference: initial.reference };
    const ownsLast = !audioOnLine(fresh).some(
      (embed) => embed.position.start.offset > fresh.reference.position.start.offset,
    );
    const block = initial.audioBlock;
    if (ownsLast && !block.managed) throw new Error('AUDIO_NOTES_UNMANAGED_SOURCE');
    accepted = ownsLast ? block.notes : EMPTY_AUDIO_NOTES;
    hadBlock = ownsLast && block.to > block.from;
    baseline = checkpoint(fresh);
  }
  const { readAudioNotesBlock, writeAudioNotesBlock, audioNotesMarkdownCodec } = codec;
  const { nativeAudioMarkdownEditor, nativeAudioNotesWritten } = adapter;
  let pendingSave = false;
  let writing = Promise.resolve();
  const connectedContext = async () => {
    const context = await resolveEmbedContext(plugin, info, surfaces, 'reuse');
    baseline = checkpoint(context);
    return context;
  };
  const detachedContext = async (): Promise<Context> => {
    const { view, file, sourceMode, cm, link, from, to, version } = baseline;
    if (view.file !== file || file.path !== info.sourcePath)
      throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
    const source = view.getViewData();
    if (surfaces.audioSourceVersion(view, source) !== version)
      throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
    const shared = surfaces.readAudioDocument(view, source);
    const parsed = shared
      ? (await shared).parsed
      : await readNativeMediaReferences(plugin.app, source);
    const reference = parsed.references.find(
      (embed) =>
        embed.link === link &&
        embed.position.start.offset === from &&
        embed.position.end.offset === to,
    );
    if (!reference || view.file !== file || view.getViewData() !== source)
      throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
    return { view, file, sourceMode, cm, source, parsed, reference, audioBlock: undefined };
  };
  const save = async (notes: AudioNotes) => {
    const unchanged = JSON.stringify(notes) === JSON.stringify(accepted);
    if (unchanged && !pendingSave) return;
    const context = await (info.containerEl.isConnected ? connectedContext() : detachedContext());
    if (
      context.view.file !== context.file ||
      context.file.path !== info.sourcePath ||
      context.view.getViewData() !== context.source
    )
      throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
    const { view, sourceMode, cm } = context;
    if (sourceMode && cm!.state.readOnly) throw new Error('AUDIO_NOTES_READ_ONLY');
    const originalSource = context.source;
    let { source, reference, parsed } = context;
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const peers = audioOnLine(context);
    let normalizedRange: { from: number; to: number } | undefined;
    if (peers.length > 1) {
      // Native multi-file insertion can share a line. Split references before assigning any callout.
      normalizedRange = {
        from: source.lastIndexOf('\n', peers[0]!.position.start.offset - 1) + 1,
        to: readAudioNotesBlock(source, peers.at(-1)!.position.end.offset).to,
      };
      const index = peers.indexOf(reference);
      if (index < 0) throw new Error('AUDIO_NOTES_SHARED_LINE');
      const expectedStart = reference.position.start.offset + index * newline.length * 2;
      for (const peer of peers.slice(1).toReversed()) {
        const at = peer.position.start.offset;
        source = source.slice(0, at) + newline + newline + source.slice(at);
      }
      parsed = await readNativeMediaReferences(plugin.app, source);
      const isolated = parsed.references.find(
        (embed) => embed.link === reference.link && embed.position.start.offset === expectedStart,
      );
      if (!isolated || audioOnLine({ ...context, parsed, reference: isolated }).length !== 1)
        throw new Error('AUDIO_NOTES_SHARED_LINE');
      reference = isolated;
    }
    const block = readAudioNotesBlock(source, reference.position.end.offset);
    if (
      !block.managed ||
      (hadBlock && block.to === block.from) ||
      JSON.stringify(block.notes) !== JSON.stringify(accepted)
    )
      throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
    const replacement = writeAudioNotesBlock(notes, newline, filename);
    const tail = source.slice(block.to);
    // A blank line ends the callout; otherwise following prose is a lazy continuation.
    const separator =
      tail && !/^(?:\r?\n[\t ]*){2}/.test(tail)
        ? /^\r?\n/.test(tail)
          ? newline
          : newline + newline
        : '';
    const next = source.slice(0, block.from) + replacement + separator + tail;
    if (view.file !== context.file || view.getViewData() !== originalSource)
      throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
    if (next === originalSource) {
      // An accepted editor transaction is not yet a disk acknowledgement.
      if (pendingSave) {
        await view.save();
        pendingSave = false;
      }
      return context;
    }
    if (sourceMode && cm!.state.readOnly) throw new Error('AUDIO_NOTES_READ_ONLY');
    if (sourceMode) {
      cm!.dispatch({
        effects: nativeAudioNotesWritten.of({
          reference: { from: reference.position.start.offset, to: reference.position.end.offset },
          notes: { from: block.from, to: block.from + replacement.length },
        }),
        changes: normalizedRange
          ? {
              ...normalizedRange,
              insert: next.slice(
                normalizedRange.from,
                next.length - (originalSource.length - normalizedRange.to),
              ),
            }
          : { from: block.from, to: block.to, insert: replacement + separator },
        scrollIntoView: false,
      });
      if (view.getViewData() !== next) throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
    } else {
      const { processCurrentMarkdownText } = await loadMarkdownDocumentAccess();
      if (view.file !== context.file) throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
      const result = await processCurrentMarkdownText(
        plugin.app.vault,
        context.file,
        () => surfaces.openViews(),
        originalSource,
        next,
      );
      if (result.status === 'REJECTED')
        throw new Error(
          result.reason === 'STALE_CURRENT_SOURCE'
            ? 'AUDIO_NOTES_SOURCE_CHANGED'
            : (result.detail ?? result.reason),
        );
    }
    const updated = { ...context, source: next, parsed, reference };
    baseline = checkpoint(updated);
    accepted = readAudioNotesBlock(next, reference.position.end.offset).notes;
    hadBlock = true;
    if (sourceMode) {
      // Advance the concurrency baseline on dispatch, independently of disk acknowledgement.
      pendingSave = true;
      await view.save();
    }
    pendingSave = false;
    return updated;
  };
  const changeBlock = (notes: AudioNotes, action: 'copy' | 'cut' | 'delete') => {
    const work = writing.then(async () => {
      const saved =
        action !== 'delete' && (pendingSave || JSON.stringify(notes) !== JSON.stringify(accepted))
          ? await save(notes)
          : undefined;
      const context = saved ?? (await connectedContext());
      const { view, source, sourceMode, cm, reference } = context;
      const ownsNotes = !audioOnLine(context).some(
        (embed) => embed.position.start.offset > reference.position.start.offset,
      );
      const block = ownsNotes
        ? readAudioNotesBlock(source, reference.position.end.offset)
        : undefined;
      if (
        block &&
        (!block.managed ||
          (hadBlock && block.to === block.from) ||
          JSON.stringify(block.notes) !== JSON.stringify(accepted))
      )
        throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
      if (action !== 'copy' && sourceMode && cm!.state.readOnly)
        throw new Error('AUDIO_NOTES_READ_ONLY');
      const { start, end } = reference.position;
      const hasNotes = block && block.to > block.from;
      if (action !== 'delete') {
        const newline = source.includes('\r\n') ? '\r\n' : '\n';
        const noteSource = hasNotes ? writeAudioNotesBlock(block.notes, newline, filename) : '';
        await info.containerEl.ownerDocument.defaultView!.navigator.clipboard.writeText(
          source.slice(start.offset, end.offset) + noteSource + newline + newline,
        );
      }
      if (action === 'copy') return;
      // Resolve/clipboard IO may yield; never remove a newer source snapshot.
      if (
        view.file !== context.file ||
        context.file.path !== info.sourcePath ||
        view.getViewData() !== source ||
        (view.getMode() === 'source') !== sourceMode ||
        (sourceMode && cm!.state.readOnly)
      )
        throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
      const next =
        source.slice(0, start.offset) +
        (hasNotes
          ? source.slice(end.offset, block.from) + source.slice(block.to)
          : source.slice(end.offset));
      if (sourceMode) {
        cm!.dispatch({
          changes: [
            { from: start.offset, to: end.offset, insert: '' },
            ...(hasNotes ? [{ from: block.from, to: block.to, insert: '' }] : []),
          ],
          scrollIntoView: false,
          userEvent: action === 'delete' ? 'delete.selection' : 'delete.cut',
        });
        if (action === 'delete') {
          if (view.getViewData() !== next) throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
          await view.save();
          pendingSave = false;
        }
      } else {
        const { processCurrentMarkdownText } = await loadMarkdownDocumentAccess();
        if (view.file !== context.file) throw new Error('AUDIO_NOTES_SOURCE_CHANGED');
        const result = await processCurrentMarkdownText(
          plugin.app.vault,
          context.file,
          () => surfaces.openViews(),
          source,
          next,
        );
        if (result.status === 'REJECTED')
          throw new Error(
            result.reason === 'STALE_CURRENT_SOURCE'
              ? 'AUDIO_NOTES_SOURCE_CHANGED'
              : (result.detail ?? result.reason),
          );
      }
    });
    writing = work.catch(() => {});
    return work;
  };
  return {
    notes: accepted,
    scope: baseline.view.contentEl,
    disclosure: info.containerEl.closest<NativeAudioLinkHost>('[data-iku-audio-link-source]')
      ?.ikuAudioDisclosure,
    search: info.containerEl.closest<NativeAudioLinkHost>('[data-iku-audio-link-source]')
      ?.ikuAudioSearch,
    markdownEditor: {
      mount: (...args) => nativeAudioMarkdownEditor(baseline.view).mount(...args),
    },
    markdown: {
      ...audioNotesMarkdownCodec,
      format: (notes) => writeAudioNotesBlock(notes, '\n', filename).trimStart(),
    },
    save(notes: AudioNotes) {
      // Each reference reads its next snapshot only after its preceding accepted write settles.
      const work = writing.then(async () => {
        await save(notes);
      });
      writing = work.catch(() => {});
      return work;
    },
    transfer(notes: AudioNotes, cut: boolean) {
      return changeBlock(notes, cut ? 'cut' : 'copy');
    },
    remove() {
      return changeBlock(accepted, 'delete');
    },
  };
}

// Private Host interface verified against Obsidian 1.14.4 and Media Extended v3.
interface EmbedInfo {
  readonly containerEl: HTMLElement;
  readonly linktext: string;
  readonly sourcePath: string;
  readonly localLink?: HTMLAnchorElement;
}
interface LocalAudioFile {
  readonly path: string;
  readonly name: string;
  readonly extension: string;
  readonly localUri: string;
}
type FileEmbed = Component & { loadFile(): unknown };
type EmbedCreator = (info: EmbedInfo, file: TFile, subpath: string) => FileEmbed | null;
interface EmbedRegistry {
  readonly embedByExtension: Record<string, EmbedCreator | undefined>;
  registerExtension(extension: string, creator: EmbedCreator): void;
  unregisterExtension(extension: string): void;
}

export function registerNativeMediaEmbeds(
  plugin: Plugin,
  mount: () => Promise<Host>,
  getPreferences: () => Promise<PreferenceRepository>,
  surfaces: NativeMarkdownViews,
) {
  const registry = (plugin.app as unknown as { embedRegistry?: EmbedRegistry }).embedRegistry;
  if (!registry?.registerExtension || !registry.unregisterExtension) {
    diagnostics.error('MEDIA_EMBED_REGISTRY_UNAVAILABLE', new Error('MEDIA_HOST_UNSUPPORTED'));
    return;
  }
  const disabled = new AbortController();
  const disableWork: Promise<void>[] = [];
  let disposal: Promise<void> | undefined;
  let restartNoticeShown = false;
  const previous = new Map<string, EmbedCreator | undefined>();
  const delegateAttribute = 'data-1ku-native-media-delegate';
  class MediaEmbed extends Component {
    readonly containerEl: HTMLElement;
    private cancellation = new AbortController();
    private observer: MutationObserver | undefined;
    private player: Awaited<ReturnType<Host['mount']>> | undefined;
    private started = false;
    private active = false;
    private requested = false;
    private closed = false;
    private native: false | 'suppressed' | 'delegated' = false;
    private nativeChild: FileEmbed | undefined;
    private owner: NativeMarkdownHost | undefined;
    private opening: Promise<void> | undefined;
    private changing = Promise.resolve();
    private restoration: Promise<void> | undefined;
    private stopPreferences: (() => void) | undefined;
    private trackExit: ((completion: Promise<void>) => void) | undefined;
    constructor(
      readonly info: EmbedInfo,
      readonly file: TFile | LocalAudioFile,
      readonly subpath: string,
    ) {
      super();
      this.containerEl = info.containerEl;
      if (isAudioFilePath(file.path))
        Object.defineProperty(this.containerEl, 'ikuAudioLayout', {
          configurable: true,
          get: this.audioLayout,
        });
    }
    // The original native slot publishes presentation geometry, not async decode completion.
    private readonly audioLayout = () =>
      this.native || this.closed ? undefined : (this.player?.getAudioLayout?.() ?? null);
    private notifyLayout() {
      this.containerEl.dispatchEvent(
        new this.containerEl.ownerDocument.defaultView!.CustomEvent('iku-audio-layout', {
          bubbles: true,
          composed: true,
        }),
      );
    }
    override onload() {
      this.active = true;
      const restore = () => {
        this.stopPreferences?.();
        this.stopPreferences = undefined;
        this.cancelOpening();
        disableWork.push(
          Promise.allSettled([this.opening, this.changing]).then(async (results) => {
            await this.restoreNative();
            const failure = results.find((result) => result.status === 'rejected');
            if (failure) throw failure.reason;
          }),
        );
      };
      disabled.signal.addEventListener('abort', restore, { once: true });
      this.register(() => disabled.signal.removeEventListener('abort', restore));
      if (this.requested) this.loadFile();
    }
    loadFile() {
      this.requested = true;
      if (!this.active) return;
      // Native LP constructs embeds before inserting their DOM. Do not infer ownership from the file path.
      queueMicrotask(() => {
        if (!this.active || this.closed || this.started || this.native || this.observer) return;
        if (disabled.signal.aborted && this.cancellation.signal.aborted) return;
        if (this.info.containerEl.isConnected) this.attach();
        else {
          this.observer = new this.info.containerEl.ownerDocument.defaultView!.MutationObserver(
            () => this.attach(),
          );
          this.observer.observe(this.info.containerEl.ownerDocument, {
            childList: true,
            subtree: true,
          });
        }
      });
    }
    private attach() {
      const slot = this.info.containerEl;
      if (!this.active || this.closed || this.started || !slot.isConnected) return;
      this.started = true;
      this.observer?.disconnect();
      this.observer = undefined;
      const surface = surfaces.resolve(slot);
      const cancellation = surface?.signal
        ? { signal: AbortSignal.any([this.cancellation.signal, surface.signal]) }
        : this.cancellation;
      this.trackExit = surface?.trackExit;
      this.opening = (async () => {
        if (disabled.signal.aborted) {
          await this.restoreNative();
          return;
        }
        const audio = isAudioFilePath(this.file.path);
        let audioEnabled = true;
        if (audio) {
          const preferences = await getPreferences();
          let value = await preferences.load();
          if (cancellation.signal.aborted || this.closed || !this.active) return;
          this.bindOwner(true);
          if (!this.stopPreferences) {
            this.stopPreferences = preferences.subscribe((next) => {
              const changed =
                value.audioPlayerEnabled !== next.audioPlayerEnabled ||
                value.audioPlayerScope !== next.audioPlayerScope;
              value = next;
              if (changed)
                this.changeAudioEnabled(
                  nativeFeatureApplies(
                    nativeFeatureSelection(next, 'audio'),
                    surfaces.resolve(slot)?.source ?? 'obsidian',
                  ),
                );
            });
            this.register(() => this.stopPreferences?.());
          }
          audioEnabled = nativeFeatureApplies(
            nativeFeatureSelection(value, 'audio'),
            surfaces.resolve(slot)?.source ?? 'obsidian',
          );
          const view = markdownView(surfaces, slot, this.info.sourcePath);
          if (audioEnabled && view) await surfaces.ensure(view, cancellation.signal);
          value = await preferences.load();
          audioEnabled = nativeFeatureApplies(
            nativeFeatureSelection(value, 'audio'),
            surfaces.resolve(slot)?.source ?? 'obsidian',
          );
          if (cancellation.signal.aborted || this.closed || !this.active) return;
        } else this.bindOwner(false);
        if (
          disabled.signal.aborted ||
          !audioEnabled ||
          !this.owner ||
          (isAudioFilePath(this.file.path) && this.owner.ikuAudioPlayerEnabled === false)
        ) {
          await this.restoreNative();
          return;
        }
        const adapter = audio ? await loadNativeNoteAdapter() : undefined;
        if (cancellation.signal.aborted || this.closed || !this.active) return;
        if (adapter?.isNativeAudioSourceOwned(slot)) {
          await this.restoreNative(false);
          return;
        }
        if (audio) surfaces.prepareTargets();
        if (this.info.localLink) slot.replaceChildren();
        slot.removeAttribute('data-media-unavailable');
        slot.setAttribute('data-1ku-media', '');
        // Obsidian's widget click handler skips interactive-child instead of selecting/scrolling source.
        slot.classList.add('media-embed', 'interactive-child');
        const annotations = isAudioFilePath(this.file.path)
          ? await audioAnnotations(plugin, this.info, this.file.name, surfaces, cancellation.signal)
          : undefined;
        cancellation.signal.throwIfAborted();
        if (audio && (!annotations || adapter!.isNativeAudioSourceOwned(slot))) {
          await this.restoreNative(false);
          return;
        }
        if ('localUri' in this.file) {
          const info = await stat(this.file.path);
          if (!info.isFile()) throw new Error('AUDIO_LINK_FILE_REQUIRED');
          cancellation.signal.throwIfAborted();
          const host = await mount();
          const { mediaResourceUrl } = await loadMediaResourceUrl();
          cancellation.signal.throwIfAborted();
          return host.mount(
            {
              sourcePath: this.file.path,
              size: info.size,
              mtimeMs: info.mtimeMs,
              uri: mediaResourceUrl({ kind: 'external', path: this.file.path }, info),
            },
            slot,
            cancellation.signal,
            undefined,
            annotations,
          );
        }
        return mountVaultVideo(
          plugin,
          this.file,
          slot,
          mount,
          cancellation.signal,
          this.info.sourcePath && !isAudioFilePath(this.file.path)
            ? (width, height) =>
                persistEmbedSize(plugin, this.info, width, height, surfaces).catch((error) => {
                  diagnostics.error('MEDIA_RESIZE_SAVE_FAILED', error);
                  throw error;
                })
            : undefined,
          annotations,
        );
      })()
        .then(async (player) => {
          if (!player) return;
          if (cancellation.signal.aborted) await player.detach();
          else {
            this.player = player;
            this.notifyLayout();
          }
        })
        .catch(async (error) => {
          if (cancellation.signal.aborted) return;
          if (
            isAudioFilePath(this.file.path) &&
            !markdownView(surfaces, slot, this.info.sourcePath)
          ) {
            await this.restoreNative(false);
            return;
          }
          if (
            error instanceof Error &&
            error.message === 'MEDIA_RESIZE_SOURCE_CHANGED' &&
            !slot.isConnected
          ) {
            this.started = false;
            this.loadFile();
            return;
          }
          diagnostics.error('MEDIA_EMBED_OPEN_FAILED', error);
          if (error?.message === 'MEDIA_DEPENDENCY_RESTART_REQUIRED' && !restartNoticeShown) {
            // Multiple embeds share the same window-scoped dependency update.
            restartNoticeShown = true;
            void new Notice(msg(SOURCE_MESSAGES.mediaRestartRequired));
          }
          await this.restoreNative().catch((cause) =>
            diagnostics.error('MEDIA_EMBED_CLOSE_FAILED', cause),
          );
          slot.setAttribute('data-media-unavailable', '');
        });
    }
    private bindOwner(audio: boolean) {
      const surface = surfaces.resolve(this.info.containerEl);
      this.trackExit = surface?.trackExit ?? this.trackExit;
      const owner =
        surface && (audio || surface.source === '1ku')
          ? (surface.view.containerEl as NativeMarkdownHost)
          : undefined;
      if (audio && owner && this.owner !== owner) {
        owner.addEventListener('iku-audio-player-change', this.audioPreferenceChanged);
        this.register(() =>
          owner.removeEventListener('iku-audio-player-change', this.audioPreferenceChanged),
        );
      }
      this.owner = owner;
    }
    private audioPreferenceChanged = (event: Event) => {
      this.owner =
        this.info.containerEl.closest<NativeMarkdownHost>(
          '[data-iku-audio-host], [data-iku-native-md]',
        ) ?? this.owner;
      const enabled = this.owner?.ikuAudioPlayerEnabled !== false;
      const work = this.changeAudioEnabled(enabled);
      (event as CustomEvent<{ pending?: Promise<void>[] }>).detail?.pending?.push(work);
    };
    private changeAudioEnabled(enabled: boolean) {
      if (enabled) claimAudioExtensions();
      if (!enabled && !this.player) this.cancellation.abort();
      const work = this.changing.then(async () => {
        if (this.closed || !this.active || disabled.signal.aborted) return;
        if (!enabled) {
          if (this.native === 'delegated') return;
          const slot = this.info.containerEl;
          slot.inert = true;
          try {
            // Preserve the live draft on save failure; do not dispose before the accepted writes settle.
            await this.player?.prepareDetach?.();
            if (!disabled.signal.aborted) await this.restoreNative();
          } finally {
            slot.inert = false;
          }
        } else if (this.native) {
          await this.opening;
          if (
            this.closed ||
            !this.active ||
            disabled.signal.aborted ||
            this.owner?.ikuAudioPlayerEnabled === false
          )
            return;
          if (this.nativeChild) this.removeChild(this.nativeChild);
          this.nativeChild = undefined;
          this.info.containerEl.replaceChildren();
          this.info.containerEl.removeAttribute(delegateAttribute);
          this.native = this.started = false;
          this.cancellation = new AbortController();
          this.attach();
        }
      });
      this.changing = work.catch((error) => {
        diagnostics.error('AUDIO_TAKEOVER_CHANGE_FAILED', error);
        if (!this.closed) void new Notice(msg(SOURCE_MESSAGES.settingsAudioApplyFailed));
      });
      return work;
    }
    private cancelOpening() {
      this.observer?.disconnect();
      this.observer = undefined;
      this.cancellation.abort();
    }
    private restoreNative(delegate = true): Promise<void> {
      if (this.closed || this.native === 'delegated' || (this.native && !delegate))
        return this.restoration ?? Promise.resolve();
      this.native = delegate ? 'delegated' : 'suppressed';
      this.cancelOpening();
      const completion = (this.restoration ?? Promise.resolve())
        .then(() => this.applyNativeRestore(delegate))
        .finally(() => {
          if (this.restoration === completion) this.restoration = undefined;
        });
      this.restoration = completion;
      return completion;
    }
    private async applyNativeRestore(delegate: boolean) {
      if (this.closed) return;
      const player = this.player;
      this.player = undefined;
      await player?.detach();
      if (this.closed) return;
      const slot = this.info.containerEl;
      slot.replaceChildren();
      slot.removeAttribute('data-1ku-media');
      slot.classList.remove('interactive-child');
      this.notifyLayout();
      // A projected or retired source must not load a second, native audio element.
      if (!delegate) return;
      if (this.info.localLink) {
        slot.classList.remove('media-embed');
        slot.append(this.info.localLink);
        if (!this.owner) slot.replaceWith(this.info.localLink);
        return;
      }
      const current = registry!.embedByExtension[this.file.extension.toLowerCase()];
      const original =
        current === creator ? previous.get(this.file.extension.toLowerCase()) : current;
      slot.setAttribute(delegateAttribute, '');
      const child = original?.(this.info, this.file as TFile, this.subpath);
      this.nativeChild = child ?? undefined;
      const work = child
        ? this.addChild(child).loadFile()
        : (() => {
            // Use the Host's own generic file embed when no original video creator exists.
            slot.setAttribute(delegateAttribute, '');
            return MarkdownRenderer.render(
              plugin.app,
              `![[${this.info.linktext}]]`,
              slot,
              this.info.sourcePath,
              this,
            );
          })();
      await Promise.resolve(work).catch((error) =>
        diagnostics.error('MEDIA_NATIVE_EMBED_FAILED', error),
      );
    }
    override onunload() {
      this.active = false;
      this.closed = true;
      this.cancelOpening();
      const completion = Promise.allSettled([
        this.opening,
        this.changing,
        this.restoration,
        this.player?.detach(),
      ]).then((results) => {
        const failures = results.filter((result) => result.status === 'rejected');
        if (failures.length)
          throw new AggregateError(
            failures.map((result) => result.reason),
            'MEDIA_EMBED_CLOSE_FAILED',
          );
      });
      if (this.trackExit) this.trackExit(completion);
      else void completion.catch((error) => diagnostics.error('MEDIA_EMBED_CLOSE_FAILED', error));
      this.trackExit = undefined;
      this.player = undefined;
      this.opening = undefined;
      this.changing = Promise.resolve();
      this.nativeChild = undefined;
      this.owner = undefined;
      if (
        Object.getOwnPropertyDescriptor(this.containerEl, 'ikuAudioLayout')?.get ===
        this.audioLayout
      )
        Reflect.deleteProperty(this.containerEl, 'ikuAudioLayout');
    }
  }
  const creator: EmbedCreator = (info, file, subpath) => {
    const original = previous.get(file.extension.toLowerCase());
    if (
      disabled.signal.aborted ||
      info.containerEl.closest(`[${delegateAttribute}]`) ||
      (!isAudioFilePath(file.path) &&
        info.containerEl.isConnected &&
        !nativeFeatureApplies(
          NATIVE_VIDEO_SELECTION,
          surfaces.resolve(info.containerEl)?.source ?? 'obsidian',
        ))
    )
      return original?.(info, file, subpath) ?? null;
    return new MediaEmbed(info, file, subpath);
  };
  plugin.registerMarkdownPostProcessor((element, context) => {
    if (disabled.signal.aborted || element.closest(`[${delegateAttribute}]`)) return;
    if (
      element.isConnected &&
      !element.closest('[data-iku-native-md]') &&
      !markdownView(surfaces, element, context.sourcePath)
    )
      return;
    for (const link of element.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      if (link.closest('[data-iku-audio-link]')) continue;
      const href = link.getAttribute('href')!;
      const path = localAudioLinkPath(href);
      if (!path) continue;
      const slot = element.ownerDocument.createElement('span');
      slot.dataset.ikuAudioLink = '';
      slot.setAttribute('src', href);
      link.replaceWith(slot);
      slot.append(link);
      const child = new MediaEmbed(
        {
          containerEl: slot,
          linktext: href,
          sourcePath: context.sourcePath,
          localLink: link,
        },
        {
          path,
          name: path.split(/[\\/]/).at(-1)!,
          extension: path.split('.').at(-1)!,
          localUri: href,
        },
        '',
      );
      context.addChild(child);
      child.loadFile();
    }
  });
  for (const extension of [...LIBRARY_VIDEO_EXTENSIONS, ...AUDIO_FILE_EXTENSIONS]) {
    previous.set(extension, registry.embedByExtension[extension]);
    registry.unregisterExtension(extension);
    registry.registerExtension(extension, creator);
  }
  const claimAudioExtensions = () => {
    if (disabled.signal.aborted) return;
    for (const extension of AUDIO_FILE_EXTENSIONS) {
      const current = registry.embedByExtension[extension];
      if (current === creator) continue;
      previous.set(extension, current);
      registry.unregisterExtension(extension);
      registry.registerExtension(extension, creator);
    }
  };
  plugin.app.workspace.onLayoutReady(claimAudioExtensions);
  const dispose = () => {
    if (disposal) return disposal;
    for (const [extension, original] of previous) {
      // Another plugin may have replaced our creator; never unregister its current owner.
      if (registry.embedByExtension[extension] !== creator) continue;
      registry.unregisterExtension(extension);
      if (original) registry.registerExtension(extension, original);
    }
    disabled.abort();
    return (disposal = Promise.allSettled(disableWork.splice(0)).then((results) => {
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    }));
  };
  plugin.register(() => {
    void dispose().catch((error) => diagnostics.error('AUDIO_VIEW_CLOSE_FAILED', error));
  });
  return {
    dispose,
  };
}
