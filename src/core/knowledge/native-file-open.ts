import type { KnowledgeItemReference } from './knowledge-item-reference';
import { isLibraryVideoPath, type KnowledgeVaultFileLink } from './query-contract';
import { isAudioFilePath } from './audio-notes';
import type { IkuKanbanAttachment } from '../1ku-kanban/card-detail-contract';
import type { MarkdownSourceRange } from '../markdown/markdown-contract';

export interface NativeInitialMatch {
  readonly sourceSha256: string;
  readonly range: MarkdownSourceRange;
}

/** Existing Product identity or an observed Vault link; never a renderer-derived file path. */
export type NativeExternalFileLink = Omit<KnowledgeVaultFileLink, 'kind'> & {
  readonly kind: 'EXTERNAL_FILE';
};
export type NativeFileTarget =
  | KnowledgeItemReference
  | KnowledgeVaultFileLink
  | NativeExternalFileLink;
export function nativeFileTargetKey(target: NativeFileTarget): string {
  return 'kind' in target
    ? (target.kind === 'EXTERNAL_FILE' ? 'external:' : 'vault:') + target.path
    : `item:${target.sourceId}:${target.itemId}:${target.relativeLocator}`;
}
export type FileActivation = (target: NativeFileTarget, event?: MouseEvent) => void;

export type FileOpenDestination = 'component' | 'system';
/** Host-created, request-scoped local HTML resource; no physical path reaches the UI. */
export interface NativeHtmlDocument {
  readonly url: string;
  dispose(): Promise<void>;
}
/** UI right-pane hosts mark the stable page/card scope; presentation suspension is not exit. */
export const FILE_OPEN_SCOPE_ATTRIBUTE = 'data-iku-file-open-scope';
export const FILE_OPEN_PLACEMENT_ATTRIBUTE = 'data-iku-file-open-placement';
export const INLINE_AUDIO_SLOT_ATTRIBUTE = 'data-iku-inline-audio-slot';
export type NativeViewerPlacement = 'main' | 'sidebar';
/** Overlay is the existing media surface, not another document position. */
export interface NativeFileOpenContext {
  readonly placement: NativeViewerPlacement | 'overlay';
  readonly id: number;
}
export interface NativeFileOpenChange extends NativeFileOpenContext {
  readonly request: ComponentFileOpen | null;
}
export type FileActivationTarget =
  | NativeFileTarget
  | ActivityFileActivation
  | { readonly kind: 'URL'; readonly url: string }
  | { readonly kind: 'IMAGE_URL'; readonly url: string; readonly title: string }
  | {
      readonly kind: 'ATTACHMENT';
      readonly cardId: string;
      readonly attachment: IkuKanbanAttachment;
      readonly imagePreview?: true;
      readonly activityId?: string;
    };

export type ActivityFileActivation = {
  readonly kind: 'ACTIVITY_FILE';
  readonly cardId: string;
  readonly activityId: string;
  readonly filename: string;
};
export type NativeAttachmentTarget = Extract<FileActivationTarget, { kind: 'ATTACHMENT' }>;
export type NativeFileResourceTarget = NativeFileTarget | NativeAttachmentTarget;
type AttachmentFileOpen<
  Kind extends 'spreadsheet' | 'word' | 'presentation' | 'markdown' | 'pdf' | 'file',
> = {
  readonly kind: Kind;
  readonly source: Node | null;
  readonly mount: (slot: HTMLElement, signal: AbortSignal) => Promise<NativeFileViewer>;
} & (
  | { readonly cardId: string; readonly attachmentId: string; readonly activityId?: string }
  | { readonly target: NativeFileTarget }
);

export type OfficeDocumentFormat = 'docx' | 'xlsx' | 'ppt' | 'pptx';
export function isNativeVaultImage(link: Pick<KnowledgeVaultFileLink, 'extension'>): boolean {
  return /^(png|jpe?g|gif|webp|avif|bmp|svg|ico)$/i.test(link.extension);
}

export function canOpenVaultFileLink(
  link: Pick<KnowledgeVaultFileLink, 'path' | 'extension'>,
): boolean {
  const { previewKind } = fileFormatCapabilities(link.path, undefined, link.extension);
  return previewKind !== 'none' && previewKind !== 'html' && previewKind !== 'excalidraw';
}

export interface FormatCapabilities {
  readonly previewKind:
    | 'markdown'
    | 'excalidraw'
    | 'pdf'
    | OfficeDocumentFormat
    | 'html'
    | 'image'
    | 'video'
    | 'audio'
    | 'none';
  readonly documentFormat: OfficeDocumentFormat | 'pdf' | null;
  readonly canInlineAudio: boolean;
  readonly canSplit: boolean;
  readonly canOpenSystem: boolean;
}

/** Select a handler from existing format facts. Entry-specific restrictions remain with the opener. */
export function fileFormatCapabilities(
  name: string,
  assetKind?: KnowledgeItemReference['assetKind'],
  observedExtension?: string,
  attachmentImage?: boolean,
): FormatCapabilities {
  const dot = name.lastIndexOf('.');
  const extension = (observedExtension ?? (dot < 0 ? '' : name.slice(dot + 1))).toLowerCase();
  const documentFormat =
    extension === 'docx' ||
    extension === 'xlsx' ||
    extension === 'ppt' ||
    extension === 'pptx' ||
    extension === 'pdf'
      ? extension
      : null;
  let previewKind: FormatCapabilities['previewKind'] = documentFormat ?? 'none';
  if (extension === 'html' || extension === 'htm') previewKind = 'html';
  else if (!documentFormat) {
    if (assetKind === 'MARKDOWN' || extension === 'md') previewKind = 'markdown';
    else if (extension === 'excalidraw') previewKind = 'excalidraw';
    else if (assetKind === 'VIDEO' || isLibraryVideoPath(name)) previewKind = 'video';
    else if (assetKind === 'AUDIO' || (assetKind === undefined && isAudioFilePath(name)))
      previewKind = 'audio';
    else if (
      attachmentImage ??
      (assetKind === undefined ? isNativeVaultImage({ extension }) : assetKind === 'IMAGE')
    )
      previewKind = 'image';
  }
  return {
    previewKind,
    documentFormat,
    canInlineAudio: previewKind === 'audio' && isAudioFilePath(name),
    // HTML uses WebViewer. Other extensions retain the Host's existing split handling.
    canSplit: previewKind !== 'html',
    canOpenSystem: name.length > 0,
  };
}

export function nativeDocumentFormat(name: string): OfficeDocumentFormat | 'pdf' | null {
  return fileFormatCapabilities(name).documentFormat;
}
export function officeDocumentKind(format: OfficeDocumentFormat) {
  return format === 'docx'
    ? ('word' as const)
    : format === 'xlsx'
      ? ('spreadsheet' as const)
      : ('presentation' as const);
}
export type ComponentFileOpen =
  | {
      readonly kind: 'inline-audio';
      readonly slot: HTMLElement;
      readonly mount: (target: HTMLElement, signal: AbortSignal) => Promise<NativeMediaViewer>;
    }
  | {
      readonly kind: 'media';
      readonly target: NativeFileTarget;
      readonly title: string;
      readonly mount: (target: HTMLElement, signal: AbortSignal) => Promise<NativeMediaViewer>;
    }
  | {
      readonly kind: 'native';
      readonly target: NativeFileTarget;
      readonly initialMatch?: NativeInitialMatch;
    }
  | {
      readonly kind: 'web';
      readonly url: string;
      readonly source: Node | null;
      /** Request-scoped Host lease; consumers never construct native leaves. */
      readonly mount: (slot: HTMLElement, signal: AbortSignal) => Promise<NativeWebViewer>;
    }
  | AttachmentFileOpen<'spreadsheet'>
  | AttachmentFileOpen<'word'>
  | AttachmentFileOpen<'presentation'>
  | AttachmentFileOpen<'markdown'>
  | AttachmentFileOpen<'pdf'>
  | AttachmentFileOpen<'file'>
  | {
      readonly kind: 'image';
      readonly url: string;
      readonly title: string;
      readonly target: FileActivationTarget;
    }
  | Extract<FileActivationTarget, { readonly kind: 'ATTACHMENT' }>;

export interface NativeFileViewer {
  /** Editable formats update their existing SDK instance; language changes never discard edits. */
  setLanguage?(locale: string): void | Promise<void>;
  /** Read-only presentation position survives a language-driven remount. The SDK owns navigation. */
  getPresentationPage?(): number;
  setPresentationPage?(index: number): void;
  /** Existing right-slot gesture facts only; a format may suspend its own fit work. */
  setResizing?(resizing: boolean): void;
  /** A format may refuse a user close while edits or an accepted save remain unresolved. */
  confirmClose?(): Promise<boolean>;
  subscribeCloseRequested(listener: () => void): () => void;
  subscribeClosed(listener: () => void): () => void;
  dispose(): void;
}

export interface NativeMediaViewer {
  subscribePlayback?(listener: (paused: boolean) => void): () => void;
  dispose(): Promise<void>;
}
export interface NativeWebViewer extends NativeFileViewer {
  navigate(url: string): Promise<void>;
}

/** Host-resolved attachment snapshot; all writes return to the original accepted-work Owner. */
export interface NativeOfficeSource {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly revision: string;
}

/** Host IO owns the limit; consumers display this refusal without repeating its format table. */
export class NativeOfficeFileSizeLimitError extends Error {
  constructor(readonly limitMB: number) {
    super('OFFICE_FILE_SIZE_LIMIT');
    this.name = 'NativeOfficeFileSizeLimitError';
  }
}

export class NativeFileUnavailableError extends Error {
  constructor() {
    super('NATIVE_FILE_UNAVAILABLE');
    this.name = 'NativeFileUnavailableError';
  }
}

export interface NativeOfficeDocument extends NativeOfficeSource {
  /** Async format exports enter the same accepted write/drain as synchronous ones. */
  save(bytes: Uint8Array | Promise<Uint8Array>, revision: string): Promise<string>;
}

// Only producers with an exclusive write snapshot can opt into borrowing its buffer at Vault IO.
const vaultWriteSnapshots = new WeakMap<Uint8Array, ArrayBuffer>();

export function ownVaultWriteSnapshot<T extends Uint8Array>(bytes: T): T {
  const buffer = bytes.buffer;
  if (
    buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === buffer.byteLength
  ) {
    vaultWriteSnapshots.set(bytes, buffer);
  }
  return bytes;
}

export function copyOfficeSaveSnapshot(bytes: Uint8Array) {
  return ownVaultWriteSnapshot(Uint8Array.from(bytes));
}

export function vaultWriteBuffer(bytes: Uint8Array): ArrayBuffer {
  return vaultWriteSnapshots.get(bytes) ?? Uint8Array.from(bytes).buffer;
}

/** OWNER CONTRACT — View-scoped file/link activation; Preferences owns the default.
 * UI emits identities/events and consumes component requests; it never repeats modifier policy.
 * Host owns target validation/system/browser calls; existing viewers retain resources and exit.
 * Explicit split/reveal actions remain separate. No ordinary Obsidian document interception.
 */
export interface NativeFileOpen {
  openInSplit(target: NativeFileTarget): Promise<void>;
  activate(
    target: FileActivationTarget,
    event?: MouseEvent,
    initialMatch?: NativeInitialMatch,
    destination?: 'split' | 'mod-split',
    placement?: NativeViewerPlacement,
    /** Stable source scope for links rendered outside their page's DOM ancestry. */
    sourceScope?: HTMLElement,
  ): void;
  /** Current page's existing default, snapshotted before an activation starts. */
  setDefaultPlacement(placement: NativeViewerPlacement): void;
  confirmClose?(root?: Node): boolean | Promise<boolean>;
  /** Prepare the published viewers associated with the global sidebar. */
  prepareSidebarClose?(
    root: HTMLElement | null,
    readSidebarOwnership: () => boolean | undefined,
  ): Promise<(() => boolean) | null>;
  /** Page-external native editor; unregistering an old instance cannot clear its replacement. */
  registerCloseGuard?(
    guard: { confirmClose(): Promise<boolean> },
    context: NativeFileOpenContext,
  ): () => void;
  subscribeComponent(listener: (change: NativeFileOpenChange) => void): () => void;
  cancelPending(context?: NativeFileOpenContext): void;
  deactivate(root: HTMLElement): void;
  bind(root: HTMLElement): () => void;
}
