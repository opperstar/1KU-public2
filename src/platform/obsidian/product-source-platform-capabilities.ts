/**
 * OWNER CONTRACT — Obsidian Host capabilities for P008 Product Source registration/acquisition.
 * Owns: Vault canonical path/object facts, Source-neutral direct-child navigation, background
 * folder aggregates and explicit Picker enumeration, Host-event deepest enabled-Source routing,
 * External realpath/path-relative facts,
 * trusted rename witnesses, bounded Vault/External acquisition, D01 hosting, D02 projection calls,
 * D03 local-media calls, and native system Trash through the Host main-process shell.
 * Does not own: final parentSourceId/parentTopology/ContentSpace decisions, Source/Item identity,
 * Portable/Device state semantics, Product writes, revision ordering, App workflow, or Search.
 * @hard-rule Filesystem coordinate facts belong to this Host capability; extend its interface,
 * never infer OS paths in query/renderers or add a consumer-local filesystem resolver/watcher.
 */
import {
  filesystemRelation,
  physicalChild,
  physicalPathDepth,
  hasHiddenPathSegment,
} from '@/core/sources/physical-path';
import { vaultWriteBuffer } from '@/core/knowledge/native-file-open';
import type {
  ProductSourceHostCapabilities,
  ProductSourceRuntimeRoute,
  ProductSourceAcquisitionIntent,
  ProductSourceItemAcquisitionHint,
  ProductSourcePriorItemFact,
  ProductSourceHostDeviceInput,
  ProductSourceExternalObservationEvent,
  ProductSourceHostSourceInput,
  ProductSourceVaultObservationEvent,
  ProductSourceVaultObservationSourceInput,
} from '@/app/wiring/product-source-ingestion-runtime';
import type {
  ProductSourcePathComparison,
  ProductPhysicalSource,
  ProductSourceRegistrationBindingInput,
  ResolvedProductSourceRegistrationBinding,
  ProductSourceTargetKind,
} from '@/core/knowledge/product-source-contract';
import type { MarkdownProjection } from '@/core/markdown/markdown-contract';
import type { KnowledgeSourceBindingSnapshot } from '@/core/knowledge/materialization-contract';
import type {
  KnowledgeMediaOutcome,
  KnowledgeMarkdownProjectionSnapshot,
  MaterializationStage,
} from '@/core/knowledge/materialization-contract';
import { SOURCE_ACQUISITION_PAGE_LIMIT } from '@/core/knowledge/materialization-contract';
import type { SourceId } from '@/core/knowledge/product-model';
import {
  compareFolderNames,
  type ExternalNavigationChanges,
  type NavigationChild,
} from '@/core/sources/vault-folder-snapshot';
import {
  parseRelativeLocatorKey,
  parseFileLocatorKey,
  parseRelativeLocatorScopeKey,
  type RelativeLocatorKey,
} from '@/core/sources/relative-locator-key';
import { projectMarkdown } from '@/data/markdown';
import { readExternalMarkdownSource } from './markdown';
import { hasAsciiControlCharacter, openPhysicalTarget } from './external-file-locator';
import {
  qualifyMarkdownLocalTarget,
  resolveExplicitVaultFile,
  resolveMarkdownLocalFile,
  resolveMarkdownLocalTarget,
} from './markdown/local-link-host';
import {
  hiddenAsset,
  hiddenSelection,
  normalizeVaultScope,
  vaultPhysicalRoot,
  vaultSegments,
  visibleVaultLocatorForPhysicalRoot,
  type VaultRouteBatch,
} from './vault-file-coordinates';
import type { IkuKanbanBodyRecord } from '@/core/1ku-kanban/body-contract';
import type { App } from 'obsidian';
import { normalizeTag, type VaultTagSummary } from '@/core/tags/tag';
import type {
  ObservedProductSourceItem,
  ProductSourceAcquisitionOutcome,
} from '@/data/knowledge/product-source-admission';
import {
  createExternalSourceObservationRuntime,
  reconcileExternalSourceRoot,
  readExternalFileBirthtime,
  type ExternalSourceObservationRuntime,
} from '@/sources/local';
import {
  probeMediaFile,
  imagePreviewMimeType,
  type CoverPreviewInput,
  type ImagePreviewResult,
} from '@/sources/media';
import {
  isLibraryVideoPath,
  isLibraryCoverRawTargetAdmissible,
} from '@/core/knowledge/query-contract';
import { msg, SOURCE_MESSAGES } from '@/i18n';
import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
import { createHash } from 'node:crypto';
import { createKanbanAttachmentFiles } from './kanban-attachment-files';
import { createReadStream } from 'node:fs';
import { lstat, opendir, readFile, readdir, realpath, stat } from 'node:fs/promises';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  debounce,
  FileSystemAdapter,
  getAllTags,
  normalizePath,
  TFile,
  TFolder,
  type EventRef,
  type Vault,
} from 'obsidian';

const destination = (record: IkuKanbanBodyRecord, index: number, folder: string) => {
  let name = record.title
    .trim()
    // oxlint-disable-next-line no-control-regex -- Windows file names must remove the C0 range.
    .replace(/[\u0000-\u001f\\/:*?"<>|]/gu, ' ')
    .replace(/[. ]+$/u, '')
    .slice(0, 160);
  if (!name || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name))
    name = `卡片-${record.number ?? record.id}`;
  const suffix = index === 0 ? '' : `-${record.number ?? record.id}${index > 1 ? `-${index}` : ''}`;
  return parseRelativeLocatorKey(`${folder ? `${folder}/` : ''}${name}${suffix}.md`);
};

type MarkdownReadTrigger = NonNullable<ProductSourceHostDeviceInput['readTrigger']> | 'search';
let markdownReadMetrics:
  | Record<MarkdownReadTrigger | 'vaultFresh' | 'vaultCached' | 'external', number>
  | undefined;
/** Opt-in numeric totals on the existing diagnostic run; no file names, text or per-card logs. */
function countMarkdownRead(
  trigger: MarkdownReadTrigger,
  reader: 'vaultFresh' | 'vaultCached' | 'external',
) {
  runtimeDiagnostics.diagnosticRegisterMetrics('host.markdown', () => {
    const counters = {
      import: 0,
      reconcile: 0,
      interactive: 0,
      search: 0,
      vaultFresh: 0,
      vaultCached: 0,
      external: 0,
    };
    markdownReadMetrics = counters;
    return {
      read: () => ({ ...counters }),
      stop: () => {
        if (markdownReadMetrics === counters) markdownReadMetrics = undefined;
      },
    };
  });
  if (markdownReadMetrics) {
    markdownReadMetrics[trigger]++;
    markdownReadMetrics[reader]++;
  }
}

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Vault facts/actions for card bodies; Main association and accepted-work drain stay with the session. */
export function createKanbanBodyFiles(app: App) {
  const vault = app.vault;
  const fileAt = (path: string) => {
    const key = parseRelativeLocatorKey(path);
    if (key.includes('\\') || /^[a-z]:/iu.test(key))
      throw new Error('KANBAN_BODY_VAULT_PATH_REQUIRED');
    const file = vault.getAbstractFileByPath(key);
    return file instanceof TFile && file.extension.toLowerCase() === 'md' ? file : null;
  };
  const requireAssociated = (record: IkuKanbanBodyRecord) => {
    // Main owns the association; user frontmatter is never an internal identity store.
    const file = record.bodyPath ? fileAt(record.bodyPath) : null;
    if (!file) throw new Error('正文笔记不存在，请先恢复或重新关联文件。');
    return file;
  };

  const ensureFolder = async (folder: string) => {
    parseRelativeLocatorScopeKey(folder);
    if (!folder) return;
    const existing = vault.getAbstractFileByPath(folder);
    if (existing instanceof TFolder) return;
    if (existing) throw new Error('正文保存目录已被文件占用。');
    try {
      await vault.createFolder(folder);
    } catch (cause) {
      if (!(vault.getAbstractFileByPath(folder) instanceof TFolder)) throw cause;
    }
  };
  const attachmentFiles = createKanbanAttachmentFiles(app, ensureFolder, undefined, {
    file: fileSha256,
    bytes: contentSha256,
  });
  const projectFolderPath = async (folder: string): Promise<string | null> => {
    parseRelativeLocatorScopeKey(folder);
    if (folder.includes('\\') || /^[a-z]:/iu.test(folder))
      throw new Error('KANBAN_BODY_VAULT_PATH_REQUIRED');
    if (!(vault.adapter instanceof FileSystemAdapter))
      throw new Error('KANBAN_LOCAL_VAULT_REQUIRED');
    const root = await realpath(vault.adapter.getBasePath());
    let target: string;
    try {
      target = await realpath(resolve(root, folder));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw cause;
    }
    const relation = filesystemRelation(target, root);
    if (relation !== 'SAME' && relation !== 'CANDIDATE_CHILD_OF')
      throw new Error('KANBAN_PROJECT_FOLDER_OUTSIDE_VAULT');
    if (!(await stat(target)).isDirectory()) throw new Error('KANBAN_PROJECT_FOLDER_NOT_DIRECTORY');
    return target;
  };
  return {
    ...attachmentFiles,
    projectFolderPath,
    async projectTrashTarget(folder: string, protectedFolders: readonly string[]) {
      if (!folder) throw new Error('不能将Vault根目录移入回收站。');
      const target = await projectFolderPath(folder);
      if (
        target &&
        vault.adapter instanceof FileSystemAdapter &&
        filesystemRelation(target, await realpath(vault.adapter.getBasePath())) === 'SAME'
      )
        throw new Error('不能将Vault根目录移入回收站。');
      for (const other of protectedFolders) {
        const relation = vaultRelation(folder, other);
        if (relation === 'SAME' || relation === 'CANDIDATE_PARENT_OF')
          throw new Error('项目目录与其他项目共用或重叠，已停止删除。请先分离项目目录。');
        const physical = await projectFolderPath(other);
        const physicalRelation = target && physical ? filesystemRelation(target, physical) : null;
        if (physicalRelation === 'SAME' || physicalRelation === 'CANDIDATE_PARENT_OF')
          throw new Error('项目目录与其他项目共用或重叠，已停止删除。请先分离项目目录。');
      }
      return target;
    },
    async ensureProjectFolder(folder: string) {
      parseRelativeLocatorScopeKey(folder);
      if (folder.includes('\\') || /^[a-z]:/iu.test(folder))
        throw new Error('KANBAN_BODY_VAULT_PATH_REQUIRED');
      if (!(vault.adapter instanceof FileSystemAdapter))
        throw new Error('KANBAN_LOCAL_VAULT_REQUIRED');
      const root = await realpath(vault.adapter.getBasePath());
      let path = '';
      for (const segment of folder ? folder.split('/') : []) {
        path = path ? `${path}/${segment}` : segment;
        await ensureFolder(path);
        const relation = filesystemRelation(await realpath(resolve(root, path)), root);
        if (relation !== 'SAME' && relation !== 'CANDIDATE_CHILD_OF')
          throw new Error('KANBAN_PROJECT_FOLDER_OUTSIDE_VAULT');
      }
    },
    async saveCover(
      record: IkuKanbanBodyRecord,
      id: string,
      filename: string,
      bytes: Uint8Array,
      signal?: AbortSignal,
    ) {
      signal?.throwIfAborted();
      if (
        !/^[a-f0-9-]{36}$/iu.test(id) ||
        !filename ||
        /[\\/:*?"<>|]/u.test(filename) ||
        hasAsciiControlCharacter(filename) ||
        filename === '.' ||
        filename === '..'
      )
        throw new Error('KANBAN_COVER_FILENAME_INVALID');
      const folder = parseRelativeLocatorKey(
        `${record.bodyFolder ? `${record.bodyFolder}/` : ''}attachment/thumbnail`,
      );
      await ensureFolder(folder);
      const path = parseRelativeLocatorKey(`${folder}/${id}${extname(filename).toLowerCase()}`);
      signal?.throwIfAborted();
      return vault.createBinary(path, vaultWriteBuffer(bytes));
    },
    async coverPreviewUrl(
      path: string,
      cacheRoot: string,
      loadCover: (input: CoverPreviewInput) => Promise<ImagePreviewResult>,
      signal: AbortSignal,
      linked = false,
    ) {
      signal.throwIfAborted();
      if (linked && !isAbsolute(path)) throw new Error('KANBAN_LINK_ABSOLUTE_REQUIRED');
      if (!(vault.adapter instanceof FileSystemAdapter))
        throw new Error('KANBAN_LOCAL_VAULT_REQUIRED');
      const key = linked ? path : parseRelativeLocatorKey(path);
      const root = await realpath(vault.adapter.getBasePath());
      const sourcePath = await realpath(linked ? key : resolve(root, key));
      if (!linked && !physicalChild(root, sourcePath))
        throw new Error('KANBAN_COVER_PATH_OUTSIDE_VAULT');
      if (!isAbsolute(cacheRoot)) throw new Error('KANBAN_COVER_CACHE_ABSOLUTE_REQUIRED');
      const info = await stat(sourcePath);
      const result = await loadCover({
        sourcePath,
        size: info.size,
        mtimeMs: info.mtimeMs,
        qualifiedSource: true,
        cacheRoot,
        purpose: 'card-cover',
        signal,
      });
      signal.throwIfAborted();
      if (result.status !== 'ready') return null;
      const output = await realpath(result.path);
      if (!physicalChild(await realpath(cacheRoot), output))
        throw new Error('KANBAN_COVER_PREVIEW_OUTSIDE_ATTACHMENT');
      return attachmentFiles.mediaUrl({ kind: 'derived', path: output }, info);
    },
    async readCopy(record: IkuKanbanBodyRecord) {
      return vault.read(requireAssociated(record));
    },
    async planCreation(record: IkuKanbanBodyRecord, index: number) {
      await ensureFolder(record.bodyFolder);
      const path = destination(record, index, record.bodyFolder);
      return (await vault.adapter.exists(path)) ? null : path;
    },
    pathExists: (path: string) => vault.adapter.exists(parseRelativeLocatorKey(path)),
    async createReserved(path: string, source: string) {
      const key = parseRelativeLocatorKey(path);
      if (await vault.adapter.exists(key)) throw new Error('KANBAN_BODY_CREATE_PATH_OCCUPIED');
      return vault.create(key, source);
    },
    async ensure(record: IkuKanbanBodyRecord) {
      return requireAssociated(record);
    },
    async rename(record: IkuKanbanBodyRecord, title: string) {
      const file = requireAssociated(record);
      const folder = file.parent?.path === '/' ? '' : (file.parent?.path ?? '');
      for (let index = 0; index < 1000; index++) {
        const path = destination({ ...record, title }, index, folder);
        if (path === file.path) return file;
        if (await vault.adapter.exists(path)) continue;
        await app.fileManager.renameFile(file, path);
        return file;
      }
      throw new Error('正文文件重名过多，请调整卡片标题。');
    },
    async trash(record: IkuKanbanBodyRecord) {
      let file: TFile;
      try {
        file = requireAssociated(record);
      } catch (cause) {
        if (
          record.bodyPath &&
          !(await vault.adapter.exists(record.bodyPath)) &&
          cause instanceof Error &&
          cause.message.startsWith('正文笔记不存在')
        )
          return;
        throw cause;
      }
      await app.fileManager.trashFile(file);
    },
    observeRenames(listener: (from: string, to: string, directory: boolean) => void) {
      const event = vault.on('rename', (file, oldPath) =>
        listener(oldPath, file.path, file instanceof TFolder),
      );
      return () => vault.offref(event);
    },
  };
}
const ACQUISITION_YIELD_INTERVAL = 32;

function* walkVaultFiles(folder: TFolder, skip?: (path: string) => boolean): Generator<TFile> {
  for (const child of folder.children) {
    if (hasHiddenPathSegment(child.path) || skip?.(child.path)) continue;
    if (child instanceof TFile) yield child;
    else if (child instanceof TFolder) yield* walkVaultFiles(child, skip);
  }
}

function yieldToHost(): Promise<void> {
  const scheduler = (
    globalThis as typeof globalThis & { scheduler?: { yield?: () => Promise<void> } }
  ).scheduler;
  if (typeof scheduler?.yield === 'function') return scheduler.yield();
  return new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
}

/** Native cache only: includes Vault notes that were never registered as Product Items. */
export async function readVaultTagCatalog(
  app: App,
  signal: AbortSignal,
): Promise<readonly VaultTagSummary[]> {
  signal.throwIfAborted();
  await yieldToHost();
  const tags = new Map<string, VaultTagSummary>();
  const files = app.vault.getMarkdownFiles();
  for (const [index, file] of files.entries()) {
    signal.throwIfAborted();
    if (index > 0 && index % ACQUISITION_YIELD_INTERVAL === 0) await yieldToHost();
    const cache = app.metadataCache.getFileCache(file);
    if (!cache) continue;
    const seen = new Set<string>();
    for (const raw of getAllTags(cache) ?? []) {
      const id = normalizeTag(raw);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const previous = tags.get(id);
      tags.set(id, {
        id,
        label: previous?.label ?? raw.replace(/^#+/u, ''),
        count: (previous?.count ?? 0) + 1,
      });
    }
  }
  signal.throwIfAborted();
  return [...tags.values()].toSorted((a, b) => a.label.localeCompare(b.label));
}

// Shared Vault facts for Source navigation and Picker; neither consumer may scan or guess children.
function readVaultDirectoryChildren(
  vault: Vault,
  path: string,
  errorCode = 'VAULT_NAVIGATION_NOT_DIRECTORY',
) {
  if (hasHiddenPathSegment(path)) return [];
  const folder = path ? vault.getAbstractFileByPath(path) : vault.getRoot();
  if (!(folder instanceof TFolder)) fail(errorCode);
  return folder.children
    .filter(
      (entry): entry is TFolder => entry instanceof TFolder && !hasHiddenPathSegment(entry.path),
    )
    .toSorted(compareFolderNames)
    .map((entry) => ({
      path: normalizePath(entry.path),
      name: entry.name,
      hasChildren: entry.children.some(
        (nested) => nested instanceof TFolder && !hasHiddenPathSegment(nested.path),
      ),
      children: [],
    }));
}

export function createVaultFolderTreeReader(vault: Vault) {
  const rootFolder = vault.getRoot();
  const listeners = new Set<() => void>();
  const notify = debounce(() => listeners.forEach((listener) => listener()), 200, true);
  const refs: EventRef[] = [];
  let started = false;
  let disposed = false;

  const start = () => {
    if (started || disposed) return;
    started = true;
    refs.push(
      vault.on('create', (file) => {
        if (file instanceof TFolder) notify();
      }),
      vault.on('delete', (file) => {
        if (file instanceof TFolder) {
          notify();
        }
      }),
      vault.on('rename', (file) => {
        if (file instanceof TFolder) notify();
      }),
    );
  };

  return {
    start,
    stop() {
      started = false;
      notify.cancel();
      for (const ref of refs) vault.offref(ref);
      refs.length = 0;
    },
    readChildren(parentPath: string) {
      const path = parseRelativeLocatorScopeKey(parentPath);
      return readVaultDirectoryChildren(vault, path);
    },
    async readStats(parentPath: string) {
      const path = parseRelativeLocatorScopeKey(parentPath);
      const folder = path ? vault.getAbstractFileByPath(path) : rootFolder;
      if (!(folder instanceof TFolder)) fail('VAULT_NAVIGATION_NOT_DIRECTORY');
      const pending = [folder];
      let itemCount = 0,
        sizeBytes = 0,
        modifiedMs: number | null = null;
      while (pending.length) {
        if (disposed) fail('VAULT_NAVIGATION_DISPOSED');
        for (const child of pending.pop()!.children) {
          if (hasHiddenPathSegment(child.path)) continue;
          if (child instanceof TFolder) pending.push(child);
          else if (child instanceof TFile) {
            ++itemCount;
            sizeBytes += child.stat.size;
            modifiedMs = Math.max(modifiedMs ?? 0, child.stat.mtime);
          }
        }
        await yieldToHost();
      }
      return { itemCount, sizeBytes, modifiedMs };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
      notify.cancel();
      for (const ref of refs) vault.offref(ref);
      refs.length = 0;
      listeners.clear();
    },
  };
}

function fail(code: string): never {
  throw new Error(code);
}

function contentSha256(sourceText: string | Uint8Array): string {
  return createHash('sha256').update(sourceText, 'utf8').digest('hex');
}

async function fileSha256(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

function vaultRelation(
  candidate: string,
  existing: string,
): ProductSourcePathComparison['relation'] {
  const left = vaultSegments(candidate);
  const right = vaultSegments(existing);
  if (left.join('/') === right.join('/')) return 'SAME';
  if (right.length < left.length && right.every((segment, index) => segment === left[index])) {
    return 'CANDIDATE_CHILD_OF';
  }
  if (left.length < right.length && left.every((segment, index) => segment === right[index])) {
    return 'CANDIDATE_PARENT_OF';
  }
  return 'DISTINCT';
}

function markdownSnapshot(projection: MarkdownProjection): KnowledgeMarkdownProjectionSnapshot {
  const inlineTags = projection.inlineTags.map(({ canonicalKey }) => ({ canonicalKey }));
  const facts = projection.facts;
  if (projection.frontmatter.status === 'NONE')
    return { status: 'NONE', inlineTags, ...(facts ? { facts } : {}) };
  if (projection.frontmatter.status === 'MALFORMED')
    return { status: 'MALFORMED', inlineTags, ...(facts ? { facts } : {}) };
  return {
    status: 'VALID',
    entries: projection.frontmatter.entries.map(({ key, value }) => ({ propertyKey: key, value })),
    inlineTags,
    ...(facts ? { facts } : {}),
  };
}

const unavailablePathCodes = new Set([
  'ENOENT',
  'ENOTDIR',
  'EACCES',
  'EPERM',
  'ENODEV',
  'ENXIO',
  'EIO',
  'ESTALE',
]);

/** Qualify the existing part of a missing coordinate, retaining the spelling of its missing segments. */
async function physicalCoordinate(path: string): Promise<string> {
  let ancestor = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return join(await realpath(ancestor), ...missing.toReversed());
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
      const parent = dirname(ancestor);
      if (parent === ancestor) return resolve(path);
      missing.push(basename(ancestor));
      ancestor = parent;
    }
  }
}

function mediaOutcome(result: Awaited<ReturnType<typeof probeMediaFile>>): {
  readonly outcome: KnowledgeMediaOutcome;
  readonly assetKind: 'IMAGE' | 'VIDEO' | 'AUDIO' | 'OTHER_FILE';
  readonly incomplete: boolean;
} {
  if (result.status !== 'supported') {
    return {
      outcome:
        result.status === 'io-error'
          ? { status: 'io-error', failure: result.failure }
          : { status: result.status },
      assetKind: 'OTHER_FILE',
      incomplete: result.status === 'io-error',
    };
  }
  if (result.kind === 'image') {
    const { kind: _kind, ...facts } = result.image;
    return {
      outcome: { status: 'supported', kind: 'image', facts },
      assetKind: 'IMAGE',
      incomplete: false,
    };
  }
  if (result.kind === 'video') {
    const { kind: _kind, ...facts } = result.video;
    return {
      outcome: { status: 'supported', kind: 'video', facts },
      assetKind: 'VIDEO',
      incomplete: false,
    };
  }
  const { kind: _kind, ...facts } = result.audio;
  return {
    outcome: { status: 'supported', kind: 'audio', facts },
    assetKind: 'AUDIO',
    incomplete: false,
  };
}

type VaultPresentItemFact =
  | { readonly status: 'stale' }
  | {
      readonly status: 'current';
      readonly item: ObservedProductSourceItem | null;
      readonly incomplete: boolean;
    };

function priorCanReuseByMtime(
  prior: ProductSourcePriorItemFact | undefined,
): prior is ProductSourcePriorItemFact {
  return (
    prior?.continuity === 'PRESENT' &&
    prior.contentFactsRevision != null &&
    prior.trustedPortableRelocation !== true &&
    (prior.assetKind !== 'MARKDOWN' || prior.markdownProjectionComplete === true)
  );
}

function priorCanReuseByDigest(
  prior: ProductSourcePriorItemFact | undefined,
): prior is ProductSourcePriorItemFact {
  return (
    (prior?.continuity === 'PRESENT' || prior?.trustedPortableRelocation === true) &&
    prior.contentFactsRevision != null &&
    (prior.assetKind !== 'MARKDOWN' || prior.markdownProjectionComplete === true)
  );
}

type VaultRenameWitness = {
  readonly id: string;
  readonly sourceId: SourceId;
  readonly destination: string;
  previousPath: string;
  observed: boolean;
  readonly observedPredecessors: Map<string, string>;
};

async function acquireVaultPresentItem(
  vault: Vault,
  rootPath: string,
  file: TFile,
  isShadowed: (path: string) => boolean,
  witness: VaultRenameWitness | undefined,
  vaultBasePath: string | undefined,
  reliablePresentCandidate: boolean,
  priorItems: Readonly<Record<string, ProductSourcePriorItemFact>> | undefined,
  targetKind: 'DIRECTORY' | 'FILE' = 'DIRECTORY',
  stage: MaterializationStage = 'CONTENT',
  signal?: AbortSignal,
  project: typeof projectMarkdown = projectMarkdown,
  readTrigger: MarkdownReadTrigger = 'import',
): Promise<VaultPresentItemFact> {
  signal?.throwIfAborted();
  if (
    vaultRelation(file.path, rootPath) !==
      (targetKind === 'FILE' ? 'SAME' : 'CANDIDATE_CHILD_OF') ||
    isShadowed(file.path)
  ) {
    return { status: 'stale' };
  }
  const observedPath = file.path;
  const before = `${observedPath}\0${file.stat.size}\0${file.stat.mtime}\0${file.stat.ctime}`;
  const birthtimeMs =
    Number.isFinite(file.stat.ctime) && file.stat.ctime !== 0 ? file.stat.ctime : null;
  const relativeLocator =
    targetKind === 'FILE'
      ? basename(observedPath)
      : rootPath === ''
        ? observedPath
        : observedPath.slice(rootPath.length + 1);
  const relativeLocatorKey = parseRelativeLocatorKey(relativeLocator);
  const renameWitness =
    witness && witness.destination === normalizePath(observedPath) ? witness : undefined;
  const previousCanonical = renameWitness?.previousPath;
  const rootPrefix = rootPath === '' ? '' : `${rootPath}/`;
  const trustedPreviousLocatorKey =
    previousCanonical?.startsWith(rootPrefix) === true
      ? parseRelativeLocatorKey(previousCanonical.slice(rootPrefix.length))
      : undefined;
  const renameFacts =
    trustedPreviousLocatorKey === undefined
      ? {}
      : { trustedPreviousLocatorKey, trustedRenameWitnessId: renameWitness!.id };
  const prior =
    (trustedPreviousLocatorKey === undefined
      ? undefined
      : priorItems?.[trustedPreviousLocatorKey]) ?? priorItems?.[relativeLocatorKey];
  const current = (item: ObservedProductSourceItem | null, incomplete: boolean) => {
    if (
      vault.getAbstractFileByPath(observedPath) !== file ||
      `${file.path}\0${file.stat.size}\0${file.stat.mtime}\0${file.stat.ctime}` !== before
    ) {
      return { status: 'stale' } as const;
    }
    if (item?.trustedRenameWitnessId && renameWitness) renameWitness.observed = true;
    return { status: 'current', item, incomplete } as const;
  };
  const unchanged = () =>
    current(
      {
        relativeLocator,
        relativeLocatorKey,
        sizeBytes: file.stat.size,
        mtimeMs: file.stat.mtime,
        birthtimeMs,
        assetKind: prior!.assetKind,
        contentSha256: prior!.contentSha256,
        contentChanged: false,
        ...(stage === 'DISCOVERY' ? { contentRequired: true } : {}),
        ...renameFacts,
      },
      false,
    );

  if (
    priorCanReuseByMtime(prior) &&
    !reliablePresentCandidate &&
    prior.mtimeMs === file.stat.mtime &&
    prior.sizeBytes === file.stat.size &&
    (prior.birthtimeMs ?? null) === birthtimeMs
  ) {
    return unchanged();
  }
  if (stage === 'DISCOVERY')
    return current(
      {
        relativeLocator,
        relativeLocatorKey,
        sizeBytes: file.stat.size,
        mtimeMs: file.stat.mtime,
        birthtimeMs,
        assetKind: file.extension.toLowerCase() === 'md' ? 'MARKDOWN' : 'OTHER_FILE',
        contentRequired: true,
        ...(reliablePresentCandidate ? { contentChanged: true } : {}),
        ...renameFacts,
      },
      false,
    );

  if (file.extension.toLowerCase() === 'md') {
    let sourceText: string;
    try {
      countMarkdownRead(readTrigger, 'vaultFresh');
      sourceText = await vault.read(file);
    } catch {
      return current(null, true);
    }
    const digest = contentSha256(sourceText);
    signal?.throwIfAborted();
    if (
      priorCanReuseByDigest(prior) &&
      prior.assetKind === 'MARKDOWN' &&
      prior.contentSha256 !== null &&
      prior.contentSha256 === digest
    ) {
      return unchanged();
    }
    return current(
      {
        relativeLocator,
        relativeLocatorKey,
        sizeBytes: file.stat.size,
        mtimeMs: file.stat.mtime,
        birthtimeMs,
        assetKind: 'MARKDOWN',
        markdown: markdownSnapshot(project(sourceText)),
        contentSha256: digest,
        ...renameFacts,
      },
      false,
    );
  }
  if (!vaultBasePath) {
    return current(
      {
        relativeLocator,
        relativeLocatorKey,
        sizeBytes: file.stat.size,
        mtimeMs: file.stat.mtime,
        birthtimeMs,
        assetKind: 'OTHER_FILE',
        ...renameFacts,
      },
      true,
    );
  }
  const media = mediaOutcome(
    await probeMediaFile({
      sourcePath: join(vaultBasePath, ...observedPath.split('/')),
      size: file.stat.size,
      mtimeMs: file.stat.mtime,
      ...(signal ? { signal } : {}),
    }),
  );
  if (media.outcome.status === 'stale') return { status: 'stale' };
  return current(
    {
      relativeLocator,
      relativeLocatorKey,
      sizeBytes: file.stat.size,
      mtimeMs: file.stat.mtime,
      birthtimeMs,
      assetKind: media.assetKind,
      contentSha256: null,
      media: media.outcome,
      ...renameFacts,
    },
    media.incomplete,
  );
}

async function acquireVaultItems(
  vault: Vault,
  source: ProductPhysicalSource,
  shadowSources: readonly ProductSourceHostSourceInput[],
  trustedRenameWitnesses: ReadonlyMap<TFile, VaultRenameWitness>,
  intent: ProductSourceAcquisitionIntent,
  priorItems?: Readonly<Record<string, ProductSourcePriorItemFact>>,
  stage: MaterializationStage = 'CONTENT',
  signal?: AbortSignal,
  reliableChanges = true,
  project: typeof projectMarkdown = projectMarkdown,
  readTrigger: MarkdownReadTrigger = 'import',
  reconcileExisting = false,
): Promise<ProductSourceAcquisitionOutcome> {
  if (source.bindingKind !== 'VAULT_RELATIVE' || source.vaultLocator === undefined) {
    fail('P008_VAULT_SOURCE_INVALID');
  }
  if (intent.changes.length === 0) fail('P008_ITEM_HINTS_EMPTY');
  const rootPath = normalizeVaultScope(source.vaultLocator);
  const readRoot = () =>
    rootPath === '' ? vault.getRoot() : vault.getAbstractFileByPath(rootPath);
  const rootObject = readRoot();
  if (!(rootObject instanceof TFolder)) return { status: 'stale' };
  const shadowRoots = shadowSources.map(({ source: shadow }) => {
    if (shadow.bindingKind !== 'VAULT_RELATIVE' || shadow.vaultLocator === undefined) {
      fail('P008_VAULT_SHADOW_SOURCE_INVALID');
    }
    return normalizeVaultScope(shadow.vaultLocator);
  });
  const isShadowed = (path: string) =>
    shadowRoots.some((shadowRoot) => {
      const relation = vaultRelation(path, shadowRoot);
      return relation === 'SAME' || relation === 'CANDIDATE_CHILD_OF';
    });
  const fileSystemAdapter = vault.adapter instanceof FileSystemAdapter ? vault.adapter : null;
  const vaultBasePath = fileSystemAdapter?.getBasePath();
  const items: ObservedProductSourceItem[] = [];
  const confirmedAbsentLocatorKeys: RelativeLocatorKey[] = [];

  for (const change of intent.changes) {
    signal?.throwIfAborted();
    if (hasHiddenPathSegment(change.relativeLocatorKey)) continue;
    const targetPath = normalizePath(
      rootPath === '' ? change.relativeLocatorKey : `${rootPath}/${change.relativeLocatorKey}`,
    );
    if (vaultRelation(targetPath, rootPath) !== 'CANDIDATE_CHILD_OF' || isShadowed(targetPath)) {
      if (reconcileExisting) continue;
      return { status: 'stale' };
    }
    const target = vault.getAbstractFileByPath(targetPath);
    if (change.expectedPresence === 'ABSENT') {
      if (target !== null) return { status: 'stale' };
      confirmedAbsentLocatorKeys.push(change.relativeLocatorKey);
      continue;
    }
    if (target === null && change.expectedPresence === 'UNKNOWN') {
      if (!reconcileExisting || priorItems?.[change.relativeLocatorKey]?.continuity === 'PRESENT')
        confirmedAbsentLocatorKeys.push(change.relativeLocatorKey);
      continue;
    }
    if (!(target instanceof TFile)) {
      if (reconcileExisting) continue;
      return { status: 'stale' };
    }
    const witness = trustedRenameWitnesses.get(target);
    const result = await acquireVaultPresentItem(
      vault,
      rootPath,
      target,
      isShadowed,
      witness?.sourceId === source.sourceId ? witness : undefined,
      vaultBasePath,
      reliableChanges,
      priorItems,
      'DIRECTORY',
      stage,
      signal,
      project,
      readTrigger,
    );
    if (
      result.status === 'stale' ||
      result.incomplete ||
      result.item === null ||
      result.item.relativeLocatorKey !== change.relativeLocatorKey
    ) {
      return { status: 'stale' };
    }
    if (
      reconcileExisting &&
      result.item.contentChanged === false &&
      !result.item.trustedRenameWitnessId
    )
      continue;
    items.push(result.item);
  }
  if (reconcileExisting && readRoot() !== rootObject) return { status: 'stale' };
  return {
    status: 'candidate',
    candidate: {
      source,
      availability: 'AVAILABLE',
      binding: { kind: 'VAULT_RELATIVE', locator: rootPath, locatorKey: rootPath },
      scopeResult: 'POSITIVE_ONLY',
      negativeAdmission: 'NONE',
      items,
      ...(confirmedAbsentLocatorKeys.length === 0 ? {} : { confirmedAbsentLocatorKeys }),
    },
  };
}

async function resolveExternalShadowRoots(
  rootRealPath: string,
  shadowSources: readonly ProductSourceHostSourceInput[],
): Promise<readonly string[]> {
  const roots: string[] = [];
  for (const shadow of shadowSources) {
    const shadowBinding = shadow.devicePhysicalRoot;
    if (!shadowBinding) continue;
    if (!isAbsolute(shadowBinding)) fail('P008_EXTERNAL_SHADOW_BINDING_ABSOLUTE_REQUIRED');
    const shadowReal = await realpath(shadowBinding);
    if (filesystemRelation(shadowReal, rootRealPath) !== 'CANDIDATE_CHILD_OF') {
      fail('P008_EXTERNAL_NESTED_TOPOLOGY_STALE');
    }
    roots.push(shadowReal);
  }
  return roots.toSorted();
}

function externalPathIsShadowed(path: string, shadowRoots: readonly string[]): boolean {
  return shadowRoots.some((shadowRoot) => {
    const relation = filesystemRelation(path, shadowRoot);
    return relation === 'SAME' || relation === 'CANDIDATE_CHILD_OF';
  });
}

async function acquireExternalPresentItem(
  sourcePath: string,
  relativeLocator: string,
  relativeLocatorKey: ReturnType<typeof parseRelativeLocatorKey>,
  sizeBytes: number,
  mtimeMs: number,
  birthtimeMs: number | null,
  reliablePresentCandidate: boolean,
  prior: ProductSourcePriorItemFact | undefined,
  stage: MaterializationStage = 'CONTENT',
  signal?: AbortSignal,
  project: typeof projectMarkdown = projectMarkdown,
  readTrigger: MarkdownReadTrigger = 'import',
): Promise<VaultPresentItemFact> {
  signal?.throwIfAborted();
  const unchanged = (): VaultPresentItemFact => ({
    status: 'current',
    incomplete: false,
    item: {
      relativeLocator,
      relativeLocatorKey,
      sizeBytes,
      mtimeMs,
      birthtimeMs,
      assetKind: prior!.assetKind,
      contentSha256: prior!.contentSha256,
      contentChanged: false,
      ...(stage === 'DISCOVERY' ? { contentRequired: true } : {}),
    },
  });
  if (
    priorCanReuseByMtime(prior) &&
    !reliablePresentCandidate &&
    prior.mtimeMs === mtimeMs &&
    prior.sizeBytes === sizeBytes &&
    (prior.birthtimeMs ?? null) === birthtimeMs
  ) {
    return unchanged();
  }
  if (stage === 'DISCOVERY')
    return {
      status: 'current',
      incomplete: false,
      item: {
        relativeLocator,
        relativeLocatorKey,
        sizeBytes,
        mtimeMs,
        birthtimeMs,
        assetKind: relativeLocator.toLowerCase().endsWith('.md') ? 'MARKDOWN' : 'OTHER_FILE',
        contentRequired: true,
        ...(reliablePresentCandidate ? { contentChanged: true } : {}),
      },
    };
  if (relativeLocator.toLowerCase().endsWith('.md')) {
    let sourceText: string;
    try {
      countMarkdownRead(readTrigger, 'external');
      sourceText = UTF8_FATAL.decode(await readFile(sourcePath, { signal }));
    } catch {
      return { status: 'current', item: null, incomplete: true };
    }
    const digest = contentSha256(sourceText);
    if (
      priorCanReuseByDigest(prior) &&
      prior.assetKind === 'MARKDOWN' &&
      prior.contentSha256 !== null &&
      prior.contentSha256 === digest
    ) {
      return unchanged();
    }
    return {
      status: 'current',
      incomplete: false,
      item: {
        relativeLocator,
        relativeLocatorKey,
        sizeBytes,
        mtimeMs,
        birthtimeMs,
        assetKind: 'MARKDOWN',
        markdown: markdownSnapshot(project(sourceText)),
        contentSha256: digest,
      },
    };
  }
  const media = mediaOutcome(
    await probeMediaFile({
      sourcePath,
      size: sizeBytes,
      mtimeMs,
      ...(signal ? { signal } : {}),
    }),
  );
  if (media.outcome.status === 'stale') return { status: 'stale' };
  return {
    status: 'current',
    incomplete: media.incomplete,
    item: {
      relativeLocator,
      relativeLocatorKey,
      sizeBytes,
      mtimeMs,
      birthtimeMs,
      assetKind: media.assetKind,
      contentSha256: null,
      media: media.outcome,
    },
  };
}

async function hasMissingExternalSpelling(
  targetPath: string,
  canonical: string,
  root: string,
  signal?: AbortSignal,
) {
  if (filesystemRelation(canonical, root) !== 'CANDIDATE_CHILD_OF') return false;
  const expected = relative(root, targetPath).split(sep);
  const actual = relative(root, canonical).split(sep);
  const mismatch = expected.findIndex((part, index) => part !== actual[index]);
  if (
    mismatch < 0 ||
    expected.length !== actual.length ||
    !expected.every((part, index) => part.toLowerCase() === actual[index]!.toLowerCase())
  )
    return false;

  // realpath may follow a case-insensitive lookup through a symlink or Junction.
  for (let parent = dirname(targetPath); ; parent = dirname(parent)) {
    signal?.throwIfAborted();
    const entry = await lstat(parent);
    if (!entry.isDirectory() || entry.isSymbolicLink()) return false;
    if (filesystemRelation(parent, root) === 'SAME') break;
  }

  const names = await readdir(join(root, ...expected.slice(0, mismatch)));
  return names.includes(actual[mismatch]!) && !names.includes(expected[mismatch]!);
}

/** Exact directory entries establish absence even when a case-insensitive lookup still succeeds. */
async function confirmExternalAbsence(
  targetPath: string,
  root: string,
  signal?: AbortSignal,
  canonical?: string,
) {
  let path = targetPath;
  while (true) {
    signal?.throwIfAborted();
    try {
      const info = await lstat(path);
      if (path === targetPath) {
        return (
          info.isFile() &&
          (await hasMissingExternalSpelling(
            path,
            canonical ?? (await realpath(path)),
            root,
            signal,
          ))
        );
      }
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
      const pathReal = await realpath(path);
      return (
        filesystemRelation(pathReal, path) === 'SAME' ||
        (await hasMissingExternalSpelling(path, pathReal, root, signal))
      );
    } catch (cause) {
      signal?.throwIfAborted();
      const parent = dirname(path);
      if (
        (cause as NodeJS.ErrnoException).code !== 'ENOENT' ||
        filesystemRelation(path, root) === 'SAME' ||
        parent === path
      )
        return false;
      path = parent;
    }
  }
}

async function acquireExternalItems(
  source: ProductPhysicalSource,
  root: string,
  shadowSources: readonly ProductSourceHostSourceInput[],
  intent: ProductSourceAcquisitionIntent,
  priorItems?: Readonly<Record<string, ProductSourcePriorItemFact>>,
  stage: MaterializationStage = 'CONTENT',
  signal?: AbortSignal,
  reliableChanges = true,
  project: typeof projectMarkdown = projectMarkdown,
  readTrigger: MarkdownReadTrigger = 'import',
  discovery?: ProductSourceHostDeviceInput['discovery'],
): Promise<ProductSourceAcquisitionOutcome> {
  const reconcileExisting = discovery?.kind === 'RECONCILE_EXISTING';
  const readRoot = async () => {
    try {
      const path = await realpath(root);
      if (
        filesystemRelation(path, root) === 'SAME' &&
        (!reconcileExisting || (await stat(path)).isDirectory())
      )
        return path;
    } catch {
      signal?.throwIfAborted();
    }
    return null;
  };
  const rootRealPath = await readRoot();
  if (rootRealPath === null) return { status: 'stale' };
  const shadowRoots = await resolveExternalShadowRoots(rootRealPath, shadowSources);
  const items: ObservedProductSourceItem[] = [];
  const confirmedAbsentLocatorKeys: RelativeLocatorKey[] = [];
  let skippedFilesystemError = false;
  for (const change of intent.changes) {
    signal?.throwIfAborted();
    if (hasHiddenPathSegment(change.relativeLocatorKey)) continue;
    const targetPath = join(rootRealPath, ...change.relativeLocatorKey.split('/'));
    if (
      filesystemRelation(targetPath, rootRealPath) !== 'CANDIDATE_CHILD_OF' ||
      externalPathIsShadowed(targetPath, shadowRoots)
    ) {
      if (reconcileExisting) continue;
      return { status: 'stale' };
    }
    if (change.expectedPresence === 'ABSENT') {
      if (!(await confirmExternalAbsence(targetPath, rootRealPath, signal)))
        return { status: 'stale' };
      confirmedAbsentLocatorKeys.push(change.relativeLocatorKey);
      continue;
    }
    let canonical: string;
    let before: Awaited<ReturnType<typeof stat>>;
    const wasPresent = priorItems?.[change.relativeLocatorKey]?.continuity === 'PRESENT';
    try {
      canonical = await realpath(targetPath);
      before = await stat(canonical);
    } catch (cause) {
      if (
        change.expectedPresence === 'UNKNOWN' &&
        (cause as NodeJS.ErrnoException).code === 'ENOENT' &&
        (await confirmExternalAbsence(targetPath, rootRealPath, signal))
      ) {
        if (!reconcileExisting || wasPresent)
          confirmedAbsentLocatorKeys.push(change.relativeLocatorKey);
        continue;
      }
      if (!reconcileExisting) return { status: 'stale' };
      skippedFilesystemError = true;
      continue;
    }
    if (
      !before.isFile() ||
      filesystemRelation(canonical, rootRealPath) !== 'CANDIDATE_CHILD_OF' ||
      externalPathIsShadowed(canonical, shadowRoots)
    ) {
      if (reconcileExisting) continue;
      return { status: 'stale' };
    }
    if (filesystemRelation(canonical, targetPath) !== 'SAME') {
      if (!reconcileExisting) return { status: 'stale' };
      if (wasPresent && (await confirmExternalAbsence(targetPath, rootRealPath, signal, canonical)))
        confirmedAbsentLocatorKeys.push(change.relativeLocatorKey);
      continue;
    }
    if (hasHiddenPathSegment(relative(rootRealPath, canonical).split(sep).join('/'))) continue;
    const result = await acquireExternalPresentItem(
      canonical,
      change.relativeLocatorKey,
      change.relativeLocatorKey,
      before.size,
      before.mtimeMs,
      readExternalFileBirthtime(before),
      reliableChanges,
      priorItems?.[change.relativeLocatorKey],
      stage,
      signal,
      project,
      readTrigger,
    );
    if (result.status === 'stale' || result.incomplete || result.item === null) {
      return { status: 'stale' };
    }
    if (stage !== 'DISCOVERY' || !discovery) {
      try {
        const afterPath = await realpath(targetPath);
        const after = await stat(afterPath);
        if (
          filesystemRelation(afterPath, canonical) !== 'SAME' ||
          after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs ||
          readExternalFileBirthtime(after) !== readExternalFileBirthtime(before)
        )
          return { status: 'stale' };
      } catch {
        return { status: 'stale' };
      }
    }
    if (reconcileExisting && result.item.contentChanged === false) continue;
    items.push(result.item);
  }
  if (skippedFilesystemError && (await readRoot()) === null) return { status: 'stale' };
  return {
    status: 'candidate',
    candidate: {
      source,
      availability: 'AVAILABLE',
      binding: {
        kind: 'EXTERNAL_ABSOLUTE',
        locator: root,
        locatorKey: rootRealPath,
        rootRealPath,
      },
      scopeResult: 'POSITIVE_ONLY',
      negativeAdmission: 'NONE',
      items,
      ...(confirmedAbsentLocatorKeys.length === 0 ? {} : { confirmedAbsentLocatorKeys }),
    },
  };
}

function replaceVaultPrefix(path: string, oldPrefix: string, newPrefix: string): string | null {
  const pathSegments = vaultSegments(path);
  const oldSegments = vaultSegments(oldPrefix);
  if (oldSegments.length > pathSegments.length) return null;
  if (!oldSegments.every((segment, index) => segment === pathSegments[index])) return null;
  return normalizePath(
    [...vaultSegments(newPrefix), ...pathSegments.slice(oldSegments.length)].join('/'),
  );
}

async function vaultLayoutComparisons(
  sourceId: SourceId,
  sources: readonly ProductSourceVaultObservationSourceInput[],
  effectiveLocators: ReadonlyMap<SourceId, string>,
  vaultBasePath: string | undefined,
): Promise<readonly ProductSourcePathComparison[]> {
  const locator = effectiveLocators.get(sourceId);
  if (locator === undefined) fail('P008_VAULT_LAYOUT_SOURCE_MISSING');
  const candidatePhysical = await vaultPhysicalRoot(vaultBasePath, locator);
  const hasExternal = sources.some((source) => source.bindingKind === 'EXTERNAL_ABSOLUTE');
  const comparisons: ProductSourcePathComparison[] = [];
  for (const candidate of sources) {
    if (candidate.sourceId === sourceId) continue;
    if (candidate.bindingKind === 'VAULT_RELATIVE') {
      const existingLocator = effectiveLocators.get(candidate.sourceId);
      if (existingLocator === undefined) fail('P008_VAULT_LAYOUT_SOURCE_MISSING');
      if (hasExternal && candidatePhysical) {
        const existingPhysical = await vaultPhysicalRoot(vaultBasePath, existingLocator);
        if (!existingPhysical) {
          comparisons.push({ existingSourceId: candidate.sourceId, relation: 'AMBIGUOUS' });
          continue;
        }
        comparisons.push({
          existingSourceId: candidate.sourceId,
          relation: filesystemRelation(candidatePhysical, existingPhysical),
          existingDepth: physicalPathDepth(existingPhysical),
        });
        continue;
      }
      comparisons.push({
        existingSourceId: candidate.sourceId,
        relation: vaultRelation(locator, existingLocator),
        existingDepth: vaultSegments(existingLocator).length,
      });
      continue;
    }
    if (!candidatePhysical) {
      comparisons.push({ existingSourceId: candidate.sourceId, relation: 'AMBIGUOUS' });
      continue;
    }
    try {
      const existingPhysical = await realpath(candidate.externalDeviceLocator);
      comparisons.push({
        existingSourceId: candidate.sourceId,
        relation: filesystemRelation(candidatePhysical, existingPhysical),
        existingDepth: physicalPathDepth(existingPhysical),
      });
    } catch {
      comparisons.push({ existingSourceId: candidate.sourceId, relation: 'AMBIGUOUS' });
    }
  }
  return comparisons;
}

async function drainPendingWork(inFlight: Set<Promise<void>>): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled(inFlight);
}

/** Shared coordinate composition for display and the existing checked physical open path. */
function productTargetPath(rootRealPath: string, scope: string): string {
  const key = parseRelativeLocatorScopeKey(scope);
  if (key.includes('\\') || /^[a-z]:/iu.test(key)) fail('SOURCE_TARGET_SCOPE_INVALID');
  return key ? resolve(rootRealPath, ...key.split('/')) : rootRealPath;
}

/** Format coordinates for display only. File operations still qualify their own route. */
export function projectProductDisplayLocation(
  kind: 'VAULT' | 'EXTERNAL',
  root: string,
  scope: string,
) {
  if (kind === 'VAULT') {
    const path = parseRelativeLocatorKey([root, scope].filter(Boolean).join('/'));
    return { kind, path, folder: path.slice(0, Math.max(0, path.lastIndexOf('/'))) };
  }
  const path = productTargetPath(root, scope);
  return { kind, path, folder: dirname(path) };
}

export function projectProductItemDisplayLocation(
  route: ProductSourceRuntimeRoute,
  sourceTargetKind: ProductSourceTargetKind,
  relativeLocatorKey: string,
) {
  if (route.kind === 'UNAVAILABLE') return null;
  const scope = sourceTargetKind === 'FILE' ? '' : parseRelativeLocatorKey(relativeLocatorKey);
  return route.kind === 'VAULT_API'
    ? projectProductDisplayLocation('VAULT', route.currentVaultLocator, scope)
    : projectProductDisplayLocation('EXTERNAL', route.rootRealPath, scope);
}

interface SourceDialogOptions {
  defaultPath?: string;
  properties: readonly ('openFile' | 'openDirectory' | 'multiSelections' | 'noResolveAliases')[];
  filters?: readonly { name: string; extensions: readonly string[] }[];
}
export interface ProtectedSourceRoots {
  system: readonly string[];
  portable: string;
}

export function createProductSourcePlatformCapabilities(
  vault: Vault,
  nativeHost: () => {
    readonly remote: {
      getCurrentWindow?(): unknown;
      readonly shell: {
        trashItem(path: string): Promise<void>;
        showItemInFolder(path: string): void;
        openPath(path: string): Promise<string>;
      };
      readonly dialog: {
        showOpenDialog(
          optionsOrParent: unknown,
          options?: SourceDialogOptions,
        ): Promise<{ canceled: boolean; filePaths: readonly string[] }>;
      };
    };
  } = () => require('electron'),
  metadataCache?: App['metadataCache'],
  subscribeClipboardEdits?: import('./view/native-markdown-views').SubscribeMarkdownClipboard,
  protectedRoots?: ProtectedSourceRoots,
): ProductSourceHostCapabilities & {
  readChildren(
    route: ProductSourceRuntimeRoute,
    parentRelativeScopeKey: string,
  ): Promise<readonly NavigationChild[]>;
} {
  const trustedRenameWitnesses = new Map<TFile, VaultRenameWitness>();
  const trustedRenameFilesById = new Map<string, TFile>();
  let nextRenameWitnessId = 0;
  const clearRenameWitnesses = (file: TFile, witness: VaultRenameWitness) => {
    trustedRenameWitnesses.delete(file);
    trustedRenameFilesById.delete(witness.id);
    for (const id of witness.observedPredecessors.keys()) trustedRenameFilesById.delete(id);
  };
  const vaultObservationBarriers = new Set<() => Promise<void>>();

  async function readCommittedMarkdownSource(
    binding: KnowledgeSourceBindingSnapshot,
    relativeLocator: string,
  ) {
    if (!relativeLocator.toLowerCase().endsWith('.md')) return null;
    if (binding.kind === 'VAULT_RELATIVE') {
      const rootPath = normalizeVaultScope(binding.locator);
      const targetPath =
        binding.targetKind === 'FILE'
          ? rootPath
          : normalizePath(rootPath === '' ? relativeLocator : `${rootPath}/${relativeLocator}`);
      if (
        binding.targetKind === 'FILE'
          ? parseFileLocatorKey(relativeLocator) !== basename(rootPath)
          : vaultRelation(targetPath, rootPath) !== 'CANDIDATE_CHILD_OF'
      ) {
        fail('P008_COMMITTED_MARKDOWN_VAULT_CONTAINMENT_INVALID');
      }
      const file = vault.getAbstractFileByPath(targetPath);
      if (!(file instanceof TFile) || file.extension.toLowerCase() !== 'md') return null;
      // Read-only search: use Obsidian's native cache; write plans keep the fresh-read path.
      countMarkdownRead('search', 'vaultCached');
      const sourceText = await vault.cachedRead(file);
      return {
        observedContentSha256: contentSha256(sourceText),
        sourceText,
      };
    }

    const rootRealPath = binding.rootRealPath;
    if (!rootRealPath || !isAbsolute(rootRealPath)) {
      fail('P008_COMMITTED_MARKDOWN_EXTERNAL_ROOT_REQUIRED');
    }
    const target =
      binding.targetKind === 'FILE'
        ? rootRealPath
        : join(rootRealPath, ...relativeLocator.split('/'));
    if (
      binding.targetKind === 'FILE' &&
      parseFileLocatorKey(relativeLocator) !== basename(rootRealPath)
    )
      fail('P008_COMMITTED_MARKDOWN_FILE_LOCATOR_INVALID');
    let targetRealPath: string;
    try {
      targetRealPath = await realpath(target);
    } catch {
      return null;
    }
    if (
      filesystemRelation(targetRealPath, rootRealPath) !==
      (binding.targetKind === 'FILE' ? 'SAME' : 'CANDIDATE_CHILD_OF')
    ) {
      fail('P008_COMMITTED_MARKDOWN_EXTERNAL_CONTAINMENT_INVALID');
    }
    countMarkdownRead('search', 'external');
    const sourceText = await readExternalMarkdownSource(targetRealPath);
    return {
      observedContentSha256: contentSha256(sourceText),
      sourceText,
    };
  }

  function routeResolver(
    batch?: VaultRouteBatch,
  ): ProductSourceHostCapabilities['resolveRuntimeRoute'] {
    return async (devicePhysicalRoot, targetKind = 'DIRECTORY', source) => {
      if (source?.bindingKind === 'EXTERNAL_ABSOLUTE' && source.externalLocator)
        devicePhysicalRoot = source.externalLocator;
      else if (
        source?.bindingKind === 'VAULT_RELATIVE' &&
        source.vaultLocator !== undefined &&
        vault.adapter instanceof FileSystemAdapter
      )
        devicePhysicalRoot = resolve(vault.adapter.getBasePath(), source.vaultLocator);
      if (!devicePhysicalRoot || !isAbsolute(devicePhysicalRoot)) {
        return {
          kind: 'UNAVAILABLE',
          ...(devicePhysicalRoot ? { devicePhysicalRoot } : {}),
        } as const;
      }
      const unavailable = {
        kind: 'UNAVAILABLE' as const,
        devicePhysicalRoot,
        ...(targetKind === 'DIRECTORY' && source?.bindingKind === 'EXTERNAL_ABSOLUTE'
          ? { observationRoot: resolve(devicePhysicalRoot) }
          : {}),
      };
      try {
        const rootRealPath = await realpath(resolve(devicePhysicalRoot));
        const rootStats = await stat(rootRealPath);
        if (!(targetKind === 'FILE' ? rootStats.isFile() : rootStats.isDirectory()))
          return unavailable;
        const currentVaultLocator = await visibleVaultLocatorForPhysicalRoot(
          vault,
          rootRealPath,
          targetKind,
          batch,
        );
        return currentVaultLocator === null
          ? ({ kind: 'EXTERNAL_FS', rootRealPath } as const)
          : ({ kind: 'VAULT_API', rootRealPath, currentVaultLocator } as const);
      } catch (cause) {
        if (targetKind === 'FILE' && (cause as NodeJS.ErrnoException).code === 'ENOENT') {
          // Keep the exact registered target observable; acquisition qualifies absence.
          return { kind: 'EXTERNAL_FS', rootRealPath: resolve(devicePhysicalRoot) } as const;
        }
        return unavailable;
      }
    };
  }

  type DirectoryRoute = Exclude<ProductSourceRuntimeRoute, { kind: 'UNAVAILABLE' }>;

  async function qualifyDirectoryShadows(
    route: DirectoryRoute,
    shadows: readonly ProductSourceHostSourceInput[],
    signal?: AbortSignal,
  ): Promise<ProductSourceHostSourceInput[]> {
    const qualifiedShadows: ProductSourceHostSourceInput[] = [];
    const resolveShadow = routeResolver({ physical: new Map() });
    for (const shadow of shadows) {
      signal?.throwIfAborted();
      if (!shadow.devicePhysicalRoot) continue;
      if (route.kind === 'EXTERNAL_FS') {
        qualifiedShadows.push(shadow);
        continue;
      }
      const qualified = await resolveShadow(shadow.devicePhysicalRoot, shadow.source.targetKind);
      if (qualified.kind !== 'VAULT_API') continue;
      qualifiedShadows.push({
        source: {
          ...shadow.source,
          bindingKind: 'VAULT_RELATIVE',
          vaultLocator: parseRelativeLocatorScopeKey(qualified.currentVaultLocator),
        },
        devicePhysicalRoot: qualified.rootRealPath,
      });
    }
    return qualifiedShadows;
  }

  async function* enumerateDirectoryHints(
    route: DirectoryRoute,
    scope: string,
    shadows: readonly ProductSourceHostSourceInput[],
    signal?: AbortSignal,
  ): AsyncGenerator<ProductSourceItemAcquisitionHint[] | 'unavailable' | 'stale'> {
    signal?.throwIfAborted();
    if (hasHiddenPathSegment(scope)) return;
    if (route.kind === 'EXTERNAL_FS') {
      const root = route.rootRealPath;
      const directory = scope ? join(root, ...scope.split('/')) : root;
      if (scope) {
        const canonical = await realpath(directory);
        if (
          filesystemRelation(canonical, root) !== 'CANDIDATE_CHILD_OF' ||
          filesystemRelation(canonical, directory) !== 'SAME'
        )
          return;
      }
      const shadowRoots = await resolveExternalShadowRoots(root, shadows);
      if (externalPathIsShadowed(directory, shadowRoots)) return;
      for await (const page of reconcileExternalSourceRoot(
        directory,
        signal,
        SOURCE_ACQUISITION_PAGE_LIMIT,
      )) {
        if (page.status === 'incomplete') {
          yield 'unavailable';
          return;
        }
        const changes: ProductSourceItemAcquisitionHint[] = [];
        for (const entry of page.entries) {
          if (
            entry.kind !== 'file' ||
            externalPathIsShadowed(join(directory, entry.relativePath), shadowRoots)
          )
            continue;
          changes.push({
            relativeLocatorKey: scope
              ? parseRelativeLocatorKey(scope + '/' + entry.relativeLocatorKey)
              : entry.relativeLocatorKey,
            expectedPresence: 'PRESENT',
          });
        }
        if (changes.length) yield changes;
        await yieldToHost();
      }
      return;
    }

    const root = route.currentVaultLocator;
    const path = [root, scope].filter(Boolean).join('/');
    const readFolder = () => (path ? vault.getAbstractFileByPath(path) : vault.getRoot());
    const folder = readFolder();
    if (!(folder instanceof TFolder)) {
      yield 'unavailable';
      return;
    }
    const shadowRoots = shadows.map(({ source }) => source.vaultLocator!);
    const isShadowed = (locator: string) =>
      shadowRoots.some((shadow) => {
        const relation = vaultRelation(locator, shadow);
        return relation === 'SAME' || relation === 'CANDIDATE_CHILD_OF';
      });
    let page: ProductSourceItemAcquisitionHint[] = [];
    for (const file of walkVaultFiles(folder, isShadowed)) {
      signal?.throwIfAborted();
      page.push({
        relativeLocatorKey: parseRelativeLocatorKey(
          root ? file.path.slice(root.length + 1) : file.path,
        ),
        expectedPresence: 'PRESENT',
      });
      if (page.length < SOURCE_ACQUISITION_PAGE_LIMIT) continue;
      yield page;
      page = [];
      await yieldToHost();
    }
    if (page.length) yield page;
    if (readFolder() !== folder) yield 'stale';
  }

  function openDialog(options: SourceDialogOptions) {
    const { remote } = nativeHost();
    const parent = remote.getCurrentWindow?.();
    return parent
      ? remote.dialog.showOpenDialog(parent, options)
      : remote.dialog.showOpenDialog(options);
  }

  return {
    projectItemDisplayLocation: projectProductItemDisplayLocation,
    async resolveBodyAttachmentLocation(origin, target, signal) {
      const resolved = resolveMarkdownLocalTarget({ vault, metadataCache }, origin, target);
      if (!resolved) return null;
      const file = await qualifyMarkdownLocalTarget(vault, resolved, signal);
      if (!file) return null;
      const locator = (resolved.vaultFile ?? resolveExplicitVaultFile(vault, resolved.path))?.path;
      signal.throwIfAborted();
      return locator
        ? { kind: 'VAULT', path: locator, folder: posix.dirname(locator) }
        : { kind: 'EXTERNAL', path: file.sourcePath, folder: dirname(file.sourcePath) };
    },
    resolveBodyAttachment: async (origin, target, purpose, signal) => {
      if (purpose === 'cover' && !isLibraryCoverRawTargetAdmissible(target)) return null;
      const path = await resolveMarkdownLocalFile(
        { vault, metadataCache },
        origin,
        target,
        purpose === 'vault-locator',
        signal,
      );
      if (
        path &&
        (purpose === 'automatic' || purpose === 'cover') &&
        vault.adapter instanceof FileSystemAdapter
      ) {
        const root = await realpath(vault.adapter.getBasePath());
        signal?.throwIfAborted();
        if (
          filesystemRelation(path, root) === 'CANDIDATE_CHILD_OF' &&
          !(vault.getAbstractFileByPath(relative(root, path).split(sep).join('/')) instanceof TFile)
        )
          return null;
      }
      return purpose === 'cover' && path && !imagePreviewMimeType(path) && !isLibraryVideoPath(path)
        ? null
        : path;
    },
    async resolveProductTarget(route, targetKind, relativeLocatorKey = '', signal) {
      signal?.throwIfAborted();
      if (route.kind === 'UNAVAILABLE') return null;
      const scope = parseRelativeLocatorScopeKey(relativeLocatorKey);
      if (scope.includes('\\') || /^[a-z]:/iu.test(scope)) fail('SOURCE_TARGET_SCOPE_INVALID');
      const path = productTargetPath(route.rootRealPath, scope);
      try {
        const canonical = await realpath(path);
        signal?.throwIfAborted();
        if (
          scope &&
          !['SAME', 'CANDIDATE_CHILD_OF'].includes(
            filesystemRelation(canonical, route.rootRealPath),
          )
        )
          fail('SOURCE_TARGET_SCOPE_ESCAPED');
        const info = await stat(canonical);
        signal?.throwIfAborted();
        return (targetKind === 'FILE' ? info.isFile() : info.isDirectory()) ? canonical : null;
      } catch (cause) {
        signal?.throwIfAborted();
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw cause;
      }
    },
    async pickProductTarget(targetKind, oldPath, signal, purpose = 'asset') {
      let defaultPath = oldPath && isAbsolute(oldPath) ? oldPath : undefined;
      while (defaultPath) {
        try {
          if ((await stat(defaultPath)).isDirectory()) break;
        } catch (cause) {
          if (!['ENOENT', 'ENOTDIR'].includes((cause as NodeJS.ErrnoException).code ?? ''))
            throw cause;
        }
        const parent = dirname(defaultPath);
        defaultPath = parent === defaultPath ? undefined : parent;
      }
      while (true) {
        signal?.throwIfAborted();
        const result = await openDialog({
          ...(defaultPath ? { defaultPath } : {}),
          properties: [
            targetKind === 'FILE' ? 'openFile' : 'openDirectory',
            ...(process.platform === 'darwin' && purpose === 'asset'
              ? ['noResolveAliases' as const]
              : []),
          ],
          ...(targetKind === 'FILE'
            ? {
                filters: [
                  { name: msg(SOURCE_MESSAGES.nativeFileFilterAllFiles), extensions: ['*'] },
                ],
              }
            : {}),
        });
        signal?.throwIfAborted();
        if (result.canceled) return null;
        if (result.filePaths.length !== 1 || !isAbsolute(result.filePaths[0]!))
          fail('RELINK_SELECTION_INVALID');
        // Zotero's manual locate retries hidden files and Windows shortcuts before any write.
        if (targetKind === 'FILE' && extname(result.filePaths[0]!).toLowerCase() === '.lnk')
          continue;
        const path = await realpath(result.filePaths[0]!);
        const info = await stat(path);
        if (!(targetKind === 'FILE' ? info.isFile() : info.isDirectory()))
          fail('RELINK_SELECTION_INVALID');
        if (
          purpose === 'asset' &&
          (await hiddenSelection(vault, result.filePaths[0]!, path, targetKind))
        ) {
          if (targetKind === 'FILE') continue;
          fail('P008_HIDDEN_SOURCE');
        }
        return path;
      }
    },
    async pickProductFiles(multiple = true) {
      const result = await openDialog({
        properties: [
          'openFile',
          ...(multiple ? ['multiSelections' as const] : []),
          ...(process.platform === 'darwin' ? ['noResolveAliases' as const] : []),
        ],
        filters: [{ name: msg(SOURCE_MESSAGES.nativeFileFilterAllFiles), extensions: ['*'] }],
      });
      if (result.canceled) return [];
      const paths: string[] = [];
      for (const selected of result.filePaths) {
        if (!isAbsolute(selected)) fail('RELATED_FILE_SELECTION_INVALID');
        const path = await realpath(selected);
        if (!(await stat(path)).isFile()) fail('RELATED_FILE_SELECTION_INVALID');
        if (!(await hiddenSelection(vault, selected, path, 'FILE'))) paths.push(path);
      }
      return [...new Set(paths)];
    },
    openProductTarget: (path, intent) =>
      openPhysicalTarget(path, intent, () => nativeHost().remote.shell),
    async readChildren(route, parentInput) {
      const parent = parseRelativeLocatorScopeKey(parentInput);
      if (parent.includes('\\') || /^[a-z]:/iu.test(parent))
        fail('SOURCE_NAVIGATION_SCOPE_INVALID');
      if (route.kind === 'UNAVAILABLE') fail('SOURCE_NAVIGATION_UNAVAILABLE');
      const child = (name: string): NavigationChild => ({
        name,
        relativeScopeKey: parent ? `${parent}/${name}` : name,
      });
      if (route.kind === 'VAULT_API') {
        const path = [route.currentVaultLocator, parent].filter(Boolean).join('/');
        return readVaultDirectoryChildren(vault, path, 'SOURCE_NAVIGATION_NOT_DIRECTORY').map(
          (entry) => ({
            ...child(entry.name),
            hasChildren: entry.hasChildren,
          }),
        );
      }
      if (hasHiddenPathSegment(parent)) return [];
      const target = await realpath(resolve(route.rootRealPath, ...parent.split('/')));
      const relation = filesystemRelation(target, route.rootRealPath);
      if (relation !== 'SAME' && relation !== 'CANDIDATE_CHILD_OF')
        fail('SOURCE_NAVIGATION_OUTSIDE_ROOT');
      if (hasHiddenPathSegment(relative(route.rootRealPath, target).split(sep).join('/')))
        return [];
      const result: NavigationChild[] = [];
      for (const entry of await readdir(target, { withFileTypes: true })) {
        if (entry.isDirectory() && !hasHiddenPathSegment(entry.name))
          result.push(child(entry.name));
      }
      return result.toSorted(compareFolderNames);
    },
    async resolveRegistration(
      input: ProductSourceRegistrationBindingInput,
      existing: readonly ProductSourceHostSourceInput[],
    ): Promise<ResolvedProductSourceRegistrationBinding> {
      let kind: ResolvedProductSourceRegistrationBinding['kind'];
      let portableVaultLocator: ReturnType<typeof parseRelativeLocatorScopeKey> | undefined;
      let candidatePhysical: string;
      let targetKind: 'DIRECTORY' | 'FILE';

      if (input.kind === 'VAULT_RELATIVE') {
        const canonical = normalizeVaultScope(input.locator);
        const selected =
          canonical === '' ? vault.getRoot() : vault.getAbstractFileByPath(canonical);
        if (!(selected instanceof TFolder) && !(selected instanceof TFile)) {
          fail('P008_VAULT_SOURCE_ROOT_NOT_FOUND');
        }
        const vaultBasePath =
          vault.adapter instanceof FileSystemAdapter ? vault.adapter.getBasePath() : undefined;
        const resolved = await vaultPhysicalRoot(vaultBasePath, canonical);
        if (!resolved) fail('P008_VAULT_PHYSICAL_ROOT_UNAVAILABLE');
        candidatePhysical = resolved;
        const selectedStats = await stat(resolved);
        if (!selectedStats.isDirectory() && !selectedStats.isFile())
          fail('P008_SOURCE_REGULAR_TARGET_REQUIRED');
        targetKind = selectedStats.isFile() ? 'FILE' : 'DIRECTORY';
        kind = 'VAULT_RELATIVE';
        portableVaultLocator = parseRelativeLocatorScopeKey(canonical);
      } else {
        if (!isAbsolute(input.locator)) fail('P008_EXTERNAL_SOURCE_ABSOLUTE_REQUIRED');
        candidatePhysical = await realpath(resolve(input.locator));
        const candidateStats = await stat(candidatePhysical);
        if (!candidateStats.isDirectory() && !candidateStats.isFile())
          fail('P008_SOURCE_REGULAR_TARGET_REQUIRED');
        targetKind = candidateStats.isFile() ? 'FILE' : 'DIRECTORY';
        const visibleVaultLocator = await visibleVaultLocatorForPhysicalRoot(
          vault,
          candidatePhysical,
          targetKind,
        );
        if (visibleVaultLocator === null) {
          kind = 'EXTERNAL_ABSOLUTE';
        } else {
          kind = 'VAULT_RELATIVE';
          portableVaultLocator = parseRelativeLocatorScopeKey(visibleVaultLocator);
        }
      }

      if (
        await hiddenAsset(
          vault,
          input.kind === 'EXTERNAL_ABSOLUTE' ? resolve(input.locator) : candidatePhysical,
          candidatePhysical,
          portableVaultLocator ?? null,
        )
      )
        fail('P008_HIDDEN_SOURCE');
      for (const root of protectedRoots?.system ?? []) {
        if (filesystemRelation(candidatePhysical, await physicalCoordinate(root)) !== 'DISTINCT')
          fail('P008_PROTECTED_SOURCE');
      }
      const protectedDirectories = protectedRoots ? [protectedRoots.portable] : [];
      const vaultBase =
        vault.adapter instanceof FileSystemAdapter ? vault.adapter.getBasePath() : undefined;
      if (vaultBase && vault.configDir) protectedDirectories.push(join(vaultBase, vault.configDir));
      for (const root of protectedDirectories) {
        const relation = filesystemRelation(candidatePhysical, await physicalCoordinate(root));
        if (relation === 'SAME' || relation === 'CANDIDATE_CHILD_OF') fail('P008_PROTECTED_SOURCE');
      }
      if (targetKind === 'DIRECTORY') await (await opendir(candidatePhysical)).close();
      const comparisons: ProductSourcePathComparison[] = [];
      for (const candidate of existing) {
        let reference =
          candidate.deviceLocator ??
          candidate.devicePhysicalRoot ??
          candidate.source.externalLocator;
        if (
          candidate.source.bindingKind === 'VAULT_RELATIVE' &&
          candidate.source.vaultLocator !== undefined &&
          (candidate.source.vaultLocator === ''
            ? vault.getRoot()
            : vault.getAbstractFileByPath(candidate.source.vaultLocator))
        ) {
          const base =
            vault.adapter instanceof FileSystemAdapter ? vault.adapter.getBasePath() : undefined;
          reference = (await vaultPhysicalRoot(base, candidate.source.vaultLocator)) ?? reference;
        }
        if (!reference || !isAbsolute(reference)) continue;
        try {
          const existingPhysical = await realpath(reference);
          comparisons.push({
            existingSourceId: candidate.source.sourceId,
            relation: filesystemRelation(candidatePhysical, existingPhysical),
            existingDepth: physicalPathDepth(existingPhysical),
            existingDevicePhysicalRoot: existingPhysical,
            ...(candidate.source.targetKind === 'DIRECTORY' &&
            filesystemRelation(candidatePhysical, existingPhysical) === 'CANDIDATE_CHILD_OF'
              ? {
                  relativeLocatorKey: parseRelativeLocatorKey(
                    relative(existingPhysical, candidatePhysical).split(sep).join('/'),
                  ),
                }
              : {}),
          });
        } catch (cause) {
          const code = (cause as NodeJS.ErrnoException).code;
          if (!unavailablePathCodes.has(code ?? '')) {
            runtimeDiagnostics.error(
              'IKU_P008_SOURCE_PATH_COMPARISON_FAILED',
              candidate.source.sourceId,
              cause,
            );
            throw cause;
          }
          if (!candidate.devicePhysicalRoot) continue;
          // An unavailable old location reserves its coordinates, not every new LINK.
          const qualifyOffline = async (path: string) => {
            if (code !== 'ENOENT') return resolve(path);
            try {
              return await physicalCoordinate(path);
            } catch (qualificationError) {
              if (
                !unavailablePathCodes.has((qualificationError as NodeJS.ErrnoException).code ?? '')
              )
                throw qualificationError;
              return resolve(path);
            }
          };
          const existingPhysical = await qualifyOffline(reference);
          const distinct =
            isAbsolute(candidate.devicePhysicalRoot) &&
            filesystemRelation(candidatePhysical, existingPhysical) === 'DISTINCT' &&
            (candidate.devicePhysicalRoot === reference ||
              filesystemRelation(
                candidatePhysical,
                await qualifyOffline(candidate.devicePhysicalRoot),
              ) === 'DISTINCT');
          comparisons.push({
            existingSourceId: candidate.source.sourceId,
            relation: distinct ? 'DISTINCT' : 'AMBIGUOUS',
          });
        }
      }
      return {
        kind,
        targetKind,
        ...(targetKind === 'FILE'
          ? { fileLocatorKey: parseFileLocatorKey(basename(candidatePhysical)) }
          : {}),
        ...(portableVaultLocator === undefined ? {} : { portableVaultLocator }),
        ...(kind === 'EXTERNAL_ABSOLUTE' ? { externalLocator: resolve(input.locator) } : {}),
        devicePhysicalRoot: candidatePhysical,
        comparisons,
      };
    },

    compareResolvedSourceRoots(roots, owningSourceIds) {
      const positions = [];
      for (const owner of roots) {
        if (owner.targetKind !== 'DIRECTORY' || !owningSourceIds.includes(owner.sourceId)) continue;
        for (const candidate of roots) {
          if (owner.sourceId === candidate.sourceId) continue;
          const relation = filesystemRelation(candidate.rootRealPath, owner.rootRealPath);
          const base = { owningSourceId: owner.sourceId, resolvedSourceId: candidate.sourceId };
          if (relation === 'SAME' || relation === 'CANDIDATE_CHILD_OF') {
            positions.push({
              ...base,
              owningRelativeScopeKey: relative(owner.rootRealPath, candidate.rootRealPath)
                .split(sep)
                .join('/'),
              resolvedRelativeScopeKey:
                candidate.targetKind === 'FILE' ? basename(candidate.rootRealPath) : '',
            });
          } else if (relation === 'CANDIDATE_PARENT_OF' && candidate.targetKind === 'DIRECTORY') {
            positions.push({
              ...base,
              owningRelativeScopeKey: '',
              resolvedRelativeScopeKey: relative(candidate.rootRealPath, owner.rootRealPath)
                .split(sep)
                .join('/'),
            });
          } else {
            positions.push({
              ...base,
              owningRelativeScopeKey: '',
              resolvedRelativeScopeKey: '',
              disjoint: true as const,
            });
          }
        }
      }
      return positions;
    },
    resolveRuntimeRoute: routeResolver(),
    createRouteBatch: () => routeResolver({ physical: new Map() }),

    async *sourceMountHints(route, scope, shadows, signal, onIncomplete) {
      if (!scope || hasHiddenPathSegment(scope)) return;
      const qualified = await qualifyDirectoryShadows(route, shadows, signal);
      for await (const page of enumerateDirectoryHints(route, scope, qualified, signal)) {
        if (typeof page === 'string') {
          if (!signal?.aborted) onIncomplete?.(page);
          return;
        }
        yield page;
      }
    },

    async *acquire(
      source: ProductPhysicalSource,
      device: ProductSourceHostDeviceInput,
      shadowSources: readonly ProductSourceHostSourceInput[],
      intent?: ProductSourceAcquisitionIntent,
      priorItems?: Readonly<Record<string, ProductSourcePriorItemFact>>,
    ): AsyncGenerator<ProductSourceAcquisitionOutcome> {
      const { stage = 'CONTENT', signal, discovery } = device;
      signal?.throwIfAborted();
      const route = device.route ?? { kind: 'UNAVAILABLE' as const };
      if (route.kind === 'UNAVAILABLE') {
        const binding =
          source.bindingKind === 'VAULT_RELATIVE' && source.vaultLocator !== undefined
            ? {
                kind: 'VAULT_RELATIVE' as const,
                locator: source.vaultLocator,
                locatorKey: source.vaultLocator,
              }
            : route.devicePhysicalRoot
              ? {
                  kind: 'EXTERNAL_ABSOLUTE' as const,
                  locator: route.devicePhysicalRoot,
                  locatorKey: route.devicePhysicalRoot,
                }
              : null;
        if (!binding) fail('P008_SOURCE_PHYSICAL_BINDING_UNAVAILABLE');
        yield {
          status: 'candidate' as const,
          candidate: {
            source,
            stage,
            availability: 'SOURCE_UNAVAILABLE' as const,
            binding,
            scopeResult: 'INCOMPLETE' as const,
            negativeAdmission: 'NONE' as const,
            items: [],
          },
        };
        return;
      }

      if (source.targetKind === 'FILE') {
        const acquireFile = async (): Promise<ProductSourceAcquisitionOutcome> => {
          const path = route.kind === 'VAULT_API' ? route.currentVaultLocator : route.rootRealPath;
          const locator = parseFileLocatorKey(basename(path));
          const filePrior =
            discovery?.kind === 'ENUMERATE_NEW'
              ? await discovery.readFilePrior(locator)
              : priorItems?.[locator];
          const filePriorItems = filePrior ? { [locator]: filePrior } : undefined;
          const binding = {
            kind:
              route.kind === 'VAULT_API'
                ? ('VAULT_RELATIVE' as const)
                : ('EXTERNAL_ABSOLUTE' as const),
            targetKind: 'FILE' as const,
            locator: path,
            locatorKey: path,
            rootRealPath: route.rootRealPath,
          };
          if (
            intent &&
            (intent.changes.length !== 1 || intent.changes[0]!.relativeLocatorKey !== locator)
          )
            return { status: 'stale' as const };
          const absent = () => ({
            status: 'candidate' as const,
            candidate: {
              source,
              binding,
              availability: 'AVAILABLE' as const,
              scopeResult: intent ? ('POSITIVE_ONLY' as const) : ('COMPLETE_SUCCESS' as const),
              negativeAdmission: intent ? ('NONE' as const) : ('CONFIRMED_LOCAL_ABSENCE' as const),
              items: [],
              ...(discovery?.kind === 'ENUMERATE_NEW' && !filePrior
                ? {}
                : { confirmedAbsentLocatorKeys: [locator] }),
            },
          });
          let result: VaultPresentItemFact;
          if (route.kind === 'VAULT_API') {
            const file = vault.getAbstractFileByPath(path);
            if (file === null)
              return intent?.changes[0]?.expectedPresence === 'PRESENT'
                ? { status: 'stale' as const }
                : absent();
            if (!(file instanceof TFile) || intent?.changes[0]?.expectedPresence === 'ABSENT')
              return { status: 'stale' as const };
            result = await acquireVaultPresentItem(
              vault,
              path,
              file,
              () => false,
              undefined,
              vault.adapter instanceof FileSystemAdapter ? vault.adapter.getBasePath() : undefined,
              device.reliableChanges ?? intent !== undefined,
              filePriorItems,
              'FILE',
              stage,
              signal,
              projectMarkdown,
              device.readTrigger ?? (device.reliableChanges === false ? 'reconcile' : 'import'),
            );
          } else {
            let before: Awaited<ReturnType<typeof stat>>;
            try {
              if ((await realpath(path)) !== path) return { status: 'stale' as const };
              before = await stat(path);
            } catch (cause) {
              if ((cause as NodeJS.ErrnoException).code === 'ENOENT')
                return intent?.changes[0]?.expectedPresence === 'PRESENT'
                  ? { status: 'stale' as const }
                  : absent();
              return {
                status: 'candidate' as const,
                candidate: {
                  source,
                  binding,
                  availability: 'SOURCE_UNAVAILABLE' as const,
                  scopeResult: 'INCOMPLETE' as const,
                  negativeAdmission: 'NONE' as const,
                  items: [],
                },
              };
            }
            if (!before.isFile() || intent?.changes[0]?.expectedPresence === 'ABSENT')
              return { status: 'stale' as const };
            result = await acquireExternalPresentItem(
              path,
              locator,
              locator,
              before.size,
              before.mtimeMs,
              readExternalFileBirthtime(before),
              device.reliableChanges ?? intent !== undefined,
              filePrior,
              stage,
              signal,
              projectMarkdown,
              device.readTrigger ?? (device.reliableChanges === false ? 'reconcile' : 'import'),
            );
            if (stage !== 'DISCOVERY' || !discovery) {
              try {
                const after = await stat(path);
                if (
                  (await realpath(path)) !== path ||
                  !after.isFile() ||
                  after.size !== before.size ||
                  after.mtimeMs !== before.mtimeMs ||
                  readExternalFileBirthtime(after) !== readExternalFileBirthtime(before)
                )
                  return { status: 'stale' as const };
              } catch {
                return { status: 'stale' as const };
              }
            }
          }
          if (result.status === 'stale') return result;
          return {
            status: 'candidate' as const,
            candidate: {
              source,
              binding,
              availability: 'AVAILABLE' as const,
              scopeResult: result.incomplete
                ? ('INCOMPLETE' as const)
                : ('COMPLETE_SUCCESS' as const),
              negativeAdmission:
                result.incomplete || intent
                  ? ('NONE' as const)
                  : ('CONFIRMED_LOCAL_ABSENCE' as const),
              items: result.item ? [result.item] : [],
            },
          };
        };
        const outcome = await acquireFile();
        if (outcome.status === 'stale') {
          yield outcome;
          return;
        }
        const candidate = { ...outcome.candidate, stage, negativeAdmission: 'NONE' as const };
        if (discovery?.kind === 'ENUMERATE_NEW' && candidate.items.length) {
          discovery.onEnumeratedPage?.(candidate.items);
        }
        yield {
          status: 'candidate',
          candidate:
            discovery?.kind === 'ENUMERATE_NEW' && candidate.scopeResult === 'COMPLETE_SUCCESS'
              ? {
                  ...candidate,
                  items: candidate.items.filter((item) => item.contentChanged !== false),
                }
              : candidate,
        };
        return;
      }
      const root = route.kind === 'VAULT_API' ? route.currentVaultLocator : route.rootRealPath;
      const binding = {
        kind:
          route.kind === 'VAULT_API' ? ('VAULT_RELATIVE' as const) : ('EXTERNAL_ABSOLUTE' as const),
        locator: root,
        locatorKey: root,
        rootRealPath: route.rootRealPath,
      };
      const runtimeSource: ProductPhysicalSource =
        route.kind === 'VAULT_API'
          ? {
              ...source,
              bindingKind: 'VAULT_RELATIVE',
              vaultLocator: parseRelativeLocatorScopeKey(root),
            }
          : { ...source, bindingKind: 'EXTERNAL_ABSOLUTE' };
      const runtimeShadows = await qualifyDirectoryShadows(route, shadowSources, signal);
      const collect = (changes: ProductSourceAcquisitionIntent['changes']) =>
        route.kind === 'VAULT_API'
          ? acquireVaultItems(
              vault,
              runtimeSource,
              runtimeShadows,
              trustedRenameWitnesses,
              { kind: 'ITEM_HINTS', changes },
              priorItems,
              stage,
              signal,
              device.reliableChanges ?? intent !== undefined,
              projectMarkdown,
              device.readTrigger ?? (device.reliableChanges === false ? 'reconcile' : 'import'),
              discovery?.kind === 'RECONCILE_EXISTING',
            )
          : acquireExternalItems(
              runtimeSource,
              root,
              runtimeShadows,
              { kind: 'ITEM_HINTS', changes },
              priorItems,
              stage,
              signal,
              device.reliableChanges ?? intent !== undefined,
              projectMarkdown,
              device.readTrigger ?? (device.reliableChanges === false ? 'reconcile' : 'import'),
              discovery,
            );
      const wrap = (outcome: ProductSourceAcquisitionOutcome): ProductSourceAcquisitionOutcome =>
        outcome.status === 'stale'
          ? outcome
          : {
              status: 'candidate',
              candidate: {
                ...outcome.candidate,
                stage,
                source,
                binding,
                ...(!intent &&
                stage === 'DISCOVERY' &&
                outcome.candidate.scopeResult === 'POSITIVE_ONLY'
                  ? { scopeResult: 'INCOMPLETE' as const }
                  : {}),
              },
            };
      if (intent) {
        if (discovery?.kind === 'RECONCILE_EXISTING') await yieldToHost();
        for (
          let offset = 0;
          offset < intent.changes.length;
          offset += stage === 'CONTENT' ? 1 : SOURCE_ACQUISITION_PAGE_LIMIT
        ) {
          signal?.throwIfAborted();
          const outcome = wrap(
            await collect(
              intent.changes.slice(
                offset,
                offset + (stage === 'CONTENT' ? 1 : SOURCE_ACQUISITION_PAGE_LIMIT),
              ),
            ),
          );
          yield outcome;
          if (outcome.status === 'stale') return;
        }
        return;
      }
      const unavailable = (): ProductSourceAcquisitionOutcome => ({
        status: 'candidate',
        candidate: {
          stage,
          source,
          binding,
          availability: 'SOURCE_UNAVAILABLE',
          scopeResult: 'INCOMPLETE',
          negativeAdmission: 'NONE',
          items: [],
        },
      });
      for await (const page of enumerateDirectoryHints(route, '', runtimeShadows, signal)) {
        if (page === 'unavailable') {
          yield unavailable();
          return;
        }
        if (page === 'stale') {
          yield { status: 'stale' };
          return;
        }
        if (discovery?.kind === 'ENUMERATE_NEW') {
          discovery.onEnumeratedPage?.(page);
        }
        let changes = page;
        if (discovery?.kind === 'ENUMERATE_NEW') {
          const existing = new Set(
            await discovery.readPresentLocators(
              page.map(({ relativeLocatorKey }) => relativeLocatorKey),
            ),
          );
          signal?.throwIfAborted();
          changes = page.filter(({ relativeLocatorKey }) => {
            if (!existing.has(relativeLocatorKey)) return true;
            if (route.kind !== 'VAULT_API') return false;
            const path = [root, relativeLocatorKey].filter(Boolean).join('/');
            const file = vault.getAbstractFileByPath(path);
            return (
              file instanceof TFile &&
              trustedRenameWitnesses.get(file)?.sourceId === source.sourceId
            );
          });
        }
        if (!changes.length) continue;
        const outcome = wrap(await collect(changes));
        yield outcome;
        if (outcome.status === 'stale') return;
      }
      signal?.throwIfAborted();
      yield {
        status: 'candidate',
        candidate: {
          stage,
          source,
          binding,
          availability: 'AVAILABLE',
          scopeResult: 'COMPLETE_SUCCESS',
          negativeAdmission: 'NONE',
          items: [],
        },
      };
    },

    readCommittedMarkdownSource,

    acknowledgeRenameWitnesses(witnessIds) {
      for (const witnessId of witnessIds) {
        const file = trustedRenameFilesById.get(witnessId);
        if (!file) continue;
        const witness = trustedRenameWitnesses.get(file);
        if (!witness) continue;
        if (witness.id === witnessId) {
          clearRenameWitnesses(file, witness);
          continue;
        }
        const witnessDestination = witness.observedPredecessors.get(witnessId);
        if (witnessDestination === undefined) continue;
        witness.previousPath = witnessDestination;
        for (const id of witness.observedPredecessors.keys()) {
          witness.observedPredecessors.delete(id);
          trustedRenameFilesById.delete(id);
          if (id === witnessId) break;
        }
      }
    },

    async systemTrashTarget(nativeAbsolutePath) {
      if (!isAbsolute(nativeAbsolutePath)) fail('SOURCE_TARGET_ABSOLUTE_REQUIRED');
      const path = resolve(nativeAbsolutePath);
      if ((await realpath(path)) !== path) fail('SYSTEM_TRASH_TARGET_CHANGED');
      await stat(path);
      // Obsidian routes Trash through its main process; renderer COM fails on Windows.
      // Native OS Trash only. Observation must not deadlock the P008 writer.
      await nativeHost().remote.shell.trashItem(path);
    },

    createVaultObservation(
      onEvent: (event: ProductSourceVaultObservationEvent) => void | Promise<void>,
    ) {
      let sources: readonly ProductSourceVaultObservationSourceInput[] = [];
      let disposed = false;
      let fatalCause: unknown = null;
      const inFlightDispatches = new Set<Promise<void>>();
      const inFlightPreparations = new Set<Promise<void>>();
      const trackWork = (inFlight: Set<Promise<void>>, work: Promise<void>): void => {
        let execution: Promise<void>;
        execution = work
          .catch((cause: unknown) => {
            fatalCause = cause;
          })
          .finally(() => inFlight.delete(execution));
        inFlight.add(execution);
      };
      const drainObservationWork = async () => {
        while (inFlightPreparations.size > 0 || inFlightDispatches.size > 0) {
          await Promise.allSettled([...inFlightPreparations, ...inFlightDispatches]);
        }
      };
      vaultObservationBarriers.add(drainObservationWork);
      const throwIfFailed = () => {
        if (fatalCause !== null) throw fatalCause;
      };
      const dispatchEvent = (event: ProductSourceVaultObservationEvent) => {
        if (disposed || fatalCause !== null) return;
        trackWork(
          inFlightDispatches,
          Promise.resolve().then(() => onEvent(event)),
        );
      };
      const ownerForPath = (path: string) => {
        if (disposed || fatalCause !== null || hasHiddenPathSegment(path)) return;
        const matched = sources
          .filter(
            (
              source,
            ): source is Extract<
              ProductSourceVaultObservationSourceInput,
              { readonly bindingKind: 'VAULT_RELATIVE' }
            > => source.bindingKind === 'VAULT_RELATIVE',
          )
          .filter(({ vaultLocator, enabled, targetKind }) => {
            if (!enabled) return false;
            const relation = vaultRelation(path, vaultLocator);
            return (
              relation === 'SAME' || (targetKind !== 'FILE' && relation === 'CANDIDATE_CHILD_OF')
            );
          })
          .toSorted(
            (left, right) =>
              vaultSegments(right.vaultLocator).length - vaultSegments(left.vaultLocator).length,
          );
        const owner = matched[0];
        return owner;
      };
      const notifyPath = (path: string) => {
        const owner = ownerForPath(path);
        if (owner) dispatchEvent({ kind: 'DIRTY', sourceId: owner.sourceId });
      };
      const notifyUnregisteredFile = (file: TFile) => {
        if (hasHiddenPathSegment(file.path) || ownerForPath(file.path)) return;
        const base =
          vault.adapter instanceof FileSystemAdapter ? vault.adapter.getBasePath() : undefined;
        const locator = parseRelativeLocatorKey(file.path);
        trackWork(
          inFlightPreparations,
          (async () => {
            const physicalPath = await vaultPhysicalRoot(base, locator);
            if (physicalPath && file.path === locator && !ownerForPath(file.path))
              dispatchEvent({ kind: 'FILE_AVAILABLE', locator, physicalPath });
          })(),
        );
      };
      const itemHint = (path: string, expectedPresence: 'PRESENT' | 'ABSENT') => {
        const owner = ownerForPath(path);
        if (!owner) return null;
        const root = normalizeVaultScope(owner.vaultLocator);
        return {
          owner,
          hint: {
            relativeLocatorKey:
              owner.targetKind === 'FILE'
                ? parseFileLocatorKey(basename(normalizePath(path)))
                : parseRelativeLocatorKey(
                    root === '' ? normalizePath(path) : normalizePath(path).slice(root.length + 1),
                  ),
            expectedPresence,
          },
        };
      };
      const presentEvent = (
        file: TFile,
      ): Extract<ProductSourceVaultObservationEvent, { kind: 'DIRTY' }> | undefined => {
        const observed = itemHint(file.path, 'PRESENT');
        return observed
          ? {
              kind: 'DIRTY',
              sourceId: observed.owner.sourceId,
              itemHints: [observed.hint],
            }
          : undefined;
      };
      let cut:
        | {
            source: TFile;
            clipboard: string;
            targets: readonly string[];
            destination?: TFile;
          }
        | undefined;
      const settleCut = () => {
        const previous = cut;
        cut = undefined;
        const event = previous && presentEvent(previous.source);
        if (event) dispatchEvent(event);
      };
      const unsubscribeClipboard = subscribeClipboardEdits?.((edit) => {
        if (edit.kind === 'copy') {
          if (!cut?.destination) settleCut();
          return;
        }
        const file = vault.getAbstractFileByPath(edit.path);
        if (!(file instanceof TFile)) return;
        if (edit.kind === 'change') {
          if (cut?.source === file && !cut.destination) settleCut();
          else if (cut?.source === file && cut.destination === file) cut = undefined;
          return;
        }
        const clipboard = contentSha256(edit.text.trim());
        if (edit.kind === 'cut') {
          if (cut?.source !== file) settleCut();
          const targets = projectMarkdown(edit.text).facts?.references.map(({ target }) => target);
          if (presentEvent(file) && targets?.length) cut = { source: file, clipboard, targets };
          else settleCut();
        } else if (cut?.clipboard === clipboard && presentEvent(file)) {
          cut.destination = file;
        } else settleCut();
      });
      const notifySourceRename = async (target: TFolder | TFile, oldPath: string) => {
        const vaultSources = sources.filter(
          (
            source,
          ): source is Extract<
            ProductSourceVaultObservationSourceInput,
            { readonly bindingKind: 'VAULT_RELATIVE' }
          > => source.bindingKind === 'VAULT_RELATIVE',
        );
        const effectiveLocators = new Map<SourceId, string>();
        let locatorChanged = false;
        for (const source of vaultSources) {
          const moved = replaceVaultPrefix(source.vaultLocator, oldPath, target.path);
          const locator = moved ?? normalizeVaultScope(source.vaultLocator);
          effectiveLocators.set(source.sourceId, locator);
          if (moved !== null && moved !== normalizeVaultScope(source.vaultLocator))
            locatorChanged = true;
        }
        const vaultBasePath =
          vault.adapter instanceof FileSystemAdapter ? vault.adapter.getBasePath() : undefined;
        const updates = locatorChanged
          ? await Promise.all(
              vaultSources.map(async (source) => {
                const locator = effectiveLocators.get(source.sourceId);
                if (locator === undefined) fail('P008_VAULT_LAYOUT_SOURCE_MISSING');
                const devicePhysicalRoot = await vaultPhysicalRoot(vaultBasePath, locator);
                if (!devicePhysicalRoot) fail('P008_TRUSTED_RENAME_PHYSICAL_ROOT_UNAVAILABLE');
                return {
                  sourceId: source.sourceId,
                  vaultLocator: parseRelativeLocatorScopeKey(locator),
                  devicePhysicalRoot,
                  comparisons: await vaultLayoutComparisons(
                    source.sourceId,
                    sources,
                    effectiveLocators,
                    vaultBasePath,
                  ),
                };
              }),
            )
          : [];
        dispatchEvent({
          kind: 'SOURCE_LAYOUT_RENAMED',
          updates,
          trustedMove: {
            oldPath: parseRelativeLocatorKey(normalizePath(oldPath)),
            newPath: parseRelativeLocatorKey(normalizePath(target.path)),
          },
        });
      };
      const refs = [
        vault.on('create', (file) => {
          const observed = file instanceof TFile ? itemHint(file.path, 'PRESENT') : null;
          if (observed) {
            dispatchEvent({
              kind: 'DIRTY',
              sourceId: observed.owner.sourceId,
              itemHints: [observed.hint],
            });
          } else if (file instanceof TFile) notifyUnregisteredFile(file);
          else notifyPath(file.path);
        }),
        vault.on('modify', (file) => {
          if (!(file instanceof TFile)) return;
          const event = presentEvent(file);
          if (!event) return;
          const transfer = cut;
          const transferDestination = transfer?.destination;
          if (transfer && transferDestination === file) {
            trackWork(
              inFlightDispatches,
              (async () => {
                const saved = await vault.read(file).catch(() => null);
                if (cut !== transfer || transfer.destination !== transferDestination || disposed)
                  return;
                const facts = saved === null ? null : projectMarkdown(saved).facts;
                const targets = new Set(facts?.references.map(({ target }) => target));
                const moved =
                  facts?.referencesCoverage === 'COMPLETE' &&
                  transfer.targets.every((target) => targets.has(target));
                if (!moved && transfer.source === file) return;
                let committed = false;
                await onEvent(
                  moved
                    ? {
                        ...event,
                        onCommit: () => {
                          committed = true;
                        },
                      }
                    : event,
                );
                if (
                  !committed ||
                  cut !== transfer ||
                  transfer.destination !== transferDestination ||
                  disposed
                )
                  return;
                if (transfer.source === file) cut = undefined;
                else settleCut();
              })(),
            );
          } else if (transfer?.source !== file) dispatchEvent(event);
        }),
        vault.on('delete', (file) => {
          if (file instanceof TFile) {
            const witness = trustedRenameWitnesses.get(file);
            if (witness) clearRenameWitnesses(file, witness);
          }
          const observed = file instanceof TFile ? itemHint(file.path, 'ABSENT') : null;
          if (observed) {
            dispatchEvent({
              kind: 'DIRTY',
              sourceId: observed.owner.sourceId,
              itemHints: [observed.hint],
            });
          } else notifyPath(file.path);
        }),
        vault.on('rename', (file, oldPath) => {
          if (hasHiddenPathSegment(file.path)) {
            if (hasHiddenPathSegment(oldPath)) return;
            if (file instanceof TFile) {
              const previous = trustedRenameWitnesses.get(file);
              if (previous) clearRenameWitnesses(file, previous);
              const old = itemHint(oldPath, 'ABSENT');
              if (old)
                dispatchEvent({
                  kind: 'DIRTY',
                  sourceId: old.owner.sourceId,
                  itemHints: [old.hint],
                });
            } else if (file instanceof TFolder) {
              const affected = new Set(
                sources
                  .filter((source) => {
                    if (
                      source.bindingKind !== 'VAULT_RELATIVE' ||
                      !source.enabled ||
                      hasHiddenPathSegment(source.vaultLocator)
                    )
                      return false;
                    const relation = vaultRelation(source.vaultLocator, oldPath);
                    return relation === 'SAME' || relation === 'CANDIDATE_CHILD_OF';
                  })
                  .map((source) => source.sourceId),
              );
              const owner = ownerForPath(oldPath);
              if (owner) affected.add(owner.sourceId);
              for (const sourceId of affected) dispatchEvent({ kind: 'DIRTY', sourceId });
            }
            return;
          }
          if (hasHiddenPathSegment(oldPath)) {
            if (file instanceof TFile) {
              const event = presentEvent(file);
              if (event) dispatchEvent(event);
              else notifyUnregisteredFile(file);
            } else notifyPath(file.path);
            return;
          }
          if (file instanceof TFile) {
            const previous = trustedRenameWitnesses.get(file);
            if (ownerForPath(oldPath)?.targetKind === 'FILE') {
              if (previous) clearRenameWitnesses(file, previous);
              trackWork(inFlightPreparations, notifySourceRename(file, oldPath));
              return;
            }
            const oldObserved = itemHint(oldPath, 'ABSENT');
            const newObserved = itemHint(file.path, 'PRESENT');
            const previousPath = normalizePath(oldPath);
            const continued =
              previous &&
              oldObserved?.owner.sourceId === previous.sourceId &&
              newObserved?.owner.sourceId === previous.sourceId &&
              previous.destination === previousPath
                ? previous
                : undefined;
            if (previous && !continued) clearRenameWitnesses(file, previous);
            if (oldObserved && oldObserved.owner.sourceId !== newObserved?.owner.sourceId) {
              dispatchEvent({
                kind: 'SOURCE_LAYOUT_RENAMED',
                updates: [],
                trustedMove: {
                  oldPath: parseRelativeLocatorKey(normalizePath(oldPath)),
                  newPath: parseRelativeLocatorKey(normalizePath(file.path)),
                },
                fileMove: {
                  previousSourceId: oldObserved.owner.sourceId,
                  previousLocator: oldObserved.hint.relativeLocatorKey,
                  ...(newObserved
                    ? {
                        destination: {
                          sourceId: newObserved.owner.sourceId,
                          locator: newObserved.hint.relativeLocatorKey,
                        },
                      }
                    : {}),
                },
              });
              return;
            }
            if (!newObserved) {
              notifyUnregisteredFile(file);
              return;
            }
            if (oldObserved) {
              const observedPredecessors =
                continued?.observedPredecessors ?? new Map<string, string>();
              // An unobserved intermediate path cannot have a commit acknowledgement.
              if (continued?.observed)
                observedPredecessors.set(continued.id, continued.destination);
              else if (continued) trustedRenameFilesById.delete(continued.id);
              const witness: VaultRenameWitness = {
                id: `vault-rename-${++nextRenameWitnessId}`,
                sourceId: newObserved.owner.sourceId,
                previousPath: continued?.previousPath ?? previousPath,
                destination: normalizePath(file.path),
                observed: false,
                observedPredecessors,
              };
              trustedRenameWitnesses.set(file, witness);
              trustedRenameFilesById.set(witness.id, file);
            }
            dispatchEvent({
              kind: 'DIRTY',
              sourceId: newObserved.owner.sourceId,
              itemHints: oldObserved ? [oldObserved.hint, newObserved.hint] : [newObserved.hint],
            });
            return;
          }
          if (file instanceof TFolder) {
            trackWork(inFlightPreparations, notifySourceRename(file, oldPath));
          }
        }),
      ];
      return {
        async replaceSources(nextSources: readonly ProductSourceVaultObservationSourceInput[]) {
          if (disposed) throw new Error('P008_VAULT_OBSERVATION_DISPOSED');
          throwIfFailed();
          await drainPendingWork(inFlightPreparations);
          throwIfFailed();
          sources = [...nextSources];
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          unsubscribeClipboard?.();
          cut = undefined;
          vaultObservationBarriers.delete(drainObservationWork);
          for (const ref of refs) vault.offref(ref);
          sources = [];
          trustedRenameWitnesses.clear();
          trustedRenameFilesById.clear();
        },
      };
    },

    createExternalObservation(
      onEvent: (event: ProductSourceExternalObservationEvent) => void | Promise<void>,
      onTreeChange?: (root: string, changes: ExternalNavigationChanges) => void,
    ): ExternalSourceObservationRuntime {
      let observedRoots: readonly string[] = [];
      let observedFiles: ReadonlySet<string> = new Set();
      let wakeOnlyRoots: ReadonlySet<string> = new Set();
      const runtime = createExternalSourceObservationRuntime({
        onTraversalResult: async (result) => {
          if (wakeOnlyRoots.has(result.root)) {
            await onEvent({ kind: 'RECONCILE', root: result.root });
            return;
          }
          if (result.status === 'exact' && observedFiles.has(result.root)) {
            const locator = parseFileLocatorKey(basename(result.root));
            await onEvent({
              kind: 'EXACT',
              root: result.root,
              changedLocatorKeys: result.changedPaths.some(
                (path) => filesystemRelation(path, result.root) === 'SAME',
              )
                ? [locator]
                : [],
              removedLocatorKeys: result.removedPaths.some(
                (path) => filesystemRelation(path, result.root) === 'SAME',
              )
                ? [locator]
                : [],
            });
            return;
          }
          if (result.status !== 'exact') {
            if (!observedFiles.has(result.root)) onTreeChange?.(result.root, null);
            await onEvent({ kind: 'RECONCILE', root: result.root });
            return;
          }
          const ownsPath = (path: string) =>
            !hasHiddenPathSegment(relative(result.root, path).split(sep).join('/')) &&
            !observedRoots.some(
              (candidate) =>
                candidate !== result.root &&
                (filesystemRelation(path, candidate) === 'CANDIDATE_CHILD_OF' ||
                  (observedFiles.has(candidate) &&
                    filesystemRelation(path, candidate) === 'SAME')) &&
                filesystemRelation(candidate, result.root) === 'CANDIDATE_CHILD_OF',
            );
          const toLocator = (path: string) =>
            parseRelativeLocatorKey(relative(result.root, path).split(sep).join('/'));
          const knownFiles = new Set<string>();
          const notifyTree = async () => {
            if (!onTreeChange) return;
            const paths = [...result.removedPaths, ...result.changedPaths];
            if (
              !paths.length ||
              paths.some((path) => filesystemRelation(path, result.root) === 'SAME')
            ) {
              onTreeChange(result.root, null);
              return;
            }
            const changes = new Map<string, boolean>();
            for (const path of result.removedPaths)
              if (ownsPath(path)) changes.set(toLocator(path), false);
            for (const path of result.changedPaths) {
              if (!ownsPath(path)) continue;
              let directory = false;
              try {
                if (!knownFiles.has(path)) directory = (await lstat(path)).isDirectory();
              } catch (cause) {
                const code = (cause as NodeJS.ErrnoException).code;
                if (code !== 'ENOENT' && code !== 'ENOTDIR') {
                  onTreeChange(result.root, null);
                  return;
                }
              }
              changes.set(toLocator(path), directory);
            }
            if (changes.size)
              onTreeChange(
                result.root,
                [...changes].map(([relativeScopeKey, directory]) => ({
                  relativeScopeKey,
                  directory,
                })),
              );
          };
          const reconcile = async () => {
            await notifyTree();
            await onEvent({ kind: 'RECONCILE', root: result.root });
          };
          if (result.requiresReconcile) {
            await reconcile();
            return;
          }
          const changedLocatorKeys: RelativeLocatorKey[] = [];
          for (const path of result.changedPaths) {
            if (!ownsPath(path)) continue;
            try {
              const facts = await stat(path);
              const canonical = await realpath(path);
              if (
                !facts.isFile() ||
                filesystemRelation(canonical, result.root) !== 'CANDIDATE_CHILD_OF'
              ) {
                await reconcile();
                return;
              }
              if (hasHiddenPathSegment(relative(result.root, canonical).split(sep).join('/')))
                continue;
              knownFiles.add(path);
              changedLocatorKeys.push(
                parseRelativeLocatorKey(relative(result.root, canonical).split(sep).join('/')),
              );
            } catch {
              await reconcile();
              return;
            }
          }
          const removedLocatorKeys = result.removedPaths
            .filter(ownsPath)
            .map((path) =>
              parseRelativeLocatorKey(relative(result.root, path).split(sep).join('/')),
            );
          await notifyTree();
          await onEvent({
            kind: 'EXACT',
            root: result.root,
            changedLocatorKeys,
            removedLocatorKeys,
          });
        },
      });
      return {
        waitForPendingLinks: runtime.waitForPendingLinks,
        async replaceRoots(roots, options) {
          observedRoots = [...roots].map((root) => resolve(root));
          observedFiles = new Set([...(options?.files ?? [])].map((file) => resolve(file)));
          wakeOnlyRoots = new Set([...(options?.wakeOnlyRoots ?? [])].map((root) => resolve(root)));
          await runtime.replaceRoots(observedRoots, { ...options, files: observedFiles });
        },
        dispose() {
          observedRoots = [];
          observedFiles = new Set();
          runtime.dispose();
        },
      };
    },
  };
}
