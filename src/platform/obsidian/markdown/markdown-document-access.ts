import type { MarkdownSemanticOperation, MarkdownSemanticResult } from '@/core/markdown';
import { applyMarkdownSemanticOperation, createMarkdownSourceEnvelope } from '@/data/markdown';
import {
  normalizeEol,
  toNormalized,
  toOriginal,
} from '@/data/markdown/markdown-source-coordinates';
import type { NativeInitialMatch } from '@/core/knowledge/native-file-open';
import { randomUUID, createHash } from 'node:crypto';
import { open, readFile, realpath, rename, stat, unlink } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { TFile, Vault, MarkdownView } from 'obsidian';
import { physicalPathKey } from '@/core/sources/physical-path';
import {
  externalFileLocator,
  externalFilePath,
  hostExternalFilePath,
  markdownDocumentIdentity,
} from '../external-file-locator';

const scopedEditorText = (value: string) => normalizeEol(value).text;

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
type MarkdownTransform = (source: string) => MarkdownSemanticResult;
const externalWrites = new Map<string, Promise<MarkdownSemanticResult>>();

const comparableDocument = (source: string) =>
  scopedEditorText(source.slice(createMarkdownSourceEnvelope(source).sourceOffsetBase));

const sameDocumentText = (first: string, second: string) =>
  first === second || comparableDocument(first) === comparableDocument(second);

const isPropertyEdit = (operation: MarkdownSemanticOperation) =>
  operation.frontmatterGuard !== undefined || operation.type === 'RESTORE_FRONTMATTER';

const guardInCurrentRepresentation = (operation: MarkdownSemanticOperation, source: string) =>
  operation.sourceGuard !== undefined && sameDocumentText(operation.sourceGuard, source)
    ? { ...operation, sourceGuard: source }
    : operation;

function currentViews(target: TFile | string, views: readonly MarkdownView[]) {
  const key = markdownDocumentIdentity(
    typeof target === 'string' ? externalFileLocator(target) : target,
  );
  return [...new Set(views)].filter(
    (view) => key !== undefined && view.file && markdownDocumentIdentity(view.file) === key,
  );
}

export function preferredMarkdownView(views: readonly MarkdownView[]): MarkdownView | undefined {
  return views.find((view) => view.getMode() === 'source') ?? views[0];
}

export async function readCurrentMarkdownSource(
  vault: Vault,
  target: TFile | string,
  getViews: () => readonly MarkdownView[],
  signal?: AbortSignal,
): Promise<string> {
  const views = currentViews(target, getViews());
  const external = typeof target === 'string' || externalFilePath(target.path) !== undefined;
  const source = (external ? preferredMarkdownView(views) : views[0])?.getViewData();
  if (source !== undefined) {
    if (
      views.some((view) => {
        const current = view.getViewData();
        return external ? !sameDocumentText(current, source) : current !== source;
      })
    )
      throw new Error('STALE_CURRENT_SOURCE');
    return source;
  }
  if (typeof target === 'string') return readExternalMarkdownSource(target, signal);
  if (externalFilePath(target.path) !== undefined) {
    const path = hostExternalFilePath(target);
    if (!path) throw new Error('D02_EXTERNAL_ABSOLUTE_PATH_REQUIRED');
    return readExternalMarkdownSource(path, signal);
  }
  return vault.read(target);
}

/** Native buffer and history stay authoritative; a stale search range never edits or saves text. */
export function selectNativeMarkdownSearchMatch(
  view: MarkdownView,
  source: string,
  match: NativeInitialMatch,
): void {
  const { start, end } = match.range;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > source.length ||
    createHash('sha256').update(source, 'utf8').digest('hex') !== match.sourceSha256
  )
    throw new Error('KNOWLEDGE_SEARCH_PUBLIC_NOT_CURRENT');
  const normalized = normalizeEol(source);
  const editorText = scopedEditorText(view.editor.getValue());
  const envelope = createMarkdownSourceEnvelope(source);
  const removedBom = editorText === normalized.text ? 0 : envelope.sourceOffsetBase;
  if (editorText !== scopedEditorText(source.slice(removedBom)) || start < removedBom)
    throw new Error('KNOWLEDGE_SEARCH_PUBLIC_NOT_CURRENT');
  const from = view.editor.offsetToPos(toNormalized(start, normalized.cuts) - removedBom);
  const to = view.editor.offsetToPos(toNormalized(end, normalized.cuts) - removedBom);
  view.setEphemeralState({ focus: true, cursor: { from, to }, scroll: from.line });
  view.editor.setSelection(from, to);
  view.editor.scrollIntoView({ from, to });
}

function reject(
  reason: Extract<MarkdownSemanticResult, { status: 'REJECTED' }>['reason'],
  detail?: string,
): MarkdownSemanticResult {
  return detail === undefined
    ? { status: 'REJECTED', reason }
    : { status: 'REJECTED', reason, detail };
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
}

/**
 * @hard-rule D02 Host document-access Owner.
 * Owns Vault.process current-source publication and bounded external UTF-8/temp/compare/rename publication.
 * External compare-before-publish is best-effort stale detection, not strong CAS or cross-process locking.
 * Does not own Markdown/YAML semantics, target authorization, Source identity, retry persistence, DB state, or UI state.
 * Product callers must route semantic edits through this adapter and the canonical Data Writer; no platform-local parser/patch fork is allowed.
 */
export async function processVaultMarkdownSemanticOperation(
  vault: Vault,
  file: TFile,
  operation: MarkdownSemanticOperation,
): Promise<MarkdownSemanticResult> {
  return processVaultText(vault, file, (source) =>
    applyMarkdownSemanticOperation(source, operation),
  );
}

async function processVaultText(vault: Vault, file: TFile, transform: MarkdownTransform) {
  if (externalFilePath(file.path) !== undefined)
    return reject('IO_FAILURE', 'D02_VAULT_FILE_REQUIRED');
  let captured: MarkdownSemanticResult = { status: 'NO_CHANGE' };
  try {
    await vault.process(file, (currentSource) => {
      captured = transform(currentSource);
      return captured.status === 'APPLIED' ? captured.nextSource : currentSource;
    });
    return captured;
  } catch (cause) {
    return reject('IO_FAILURE', errorMessage(cause));
  }
}

/** The open source editor owns its buffer/history; D02 still owns every semantic transform. */
export async function processNativeMarkdownSemanticOperation(
  view: MarkdownView,
  operation: MarkdownSemanticOperation,
): Promise<MarkdownSemanticResult> {
  const reading = view.getMode() !== 'source';
  if (reading && !isPropertyEdit(operation)) {
    const file = view.file!;
    if (externalFilePath(file.path) !== undefined)
      return processCurrentMarkdownSemanticOperation(view.app.vault, file, () => [view], operation);
    await view.save();
    return processVaultMarkdownSemanticOperation(view.app.vault, file, operation);
  }
  return processNativeText(view, (source) => applyMarkdownSemanticOperation(source, operation));
}

function textChange(source: string, next: string) {
  let start = 0;
  let tail = 0;
  while (start < source.length && start < next.length && source[start] === next[start]) start++;
  while (
    tail < source.length - start &&
    tail < next.length - start &&
    source[source.length - tail - 1] === next[next.length - tail - 1]
  )
    tail++;
  return { start, end: source.length - tail, replacement: next.slice(start, next.length - tail) };
}

async function processNativeText(view: MarkdownView, transform: MarkdownTransform) {
  const reading = view.getMode() !== 'source';
  const source = view.getViewData();

  if (reading && scopedEditorText(view.editor.getValue()) !== scopedEditorText(source))
    return reject('STALE_CURRENT_SOURCE');
  const result = transform(source);
  if (result.status !== 'APPLIED') return result;
  const next = result.nextSource;
  const { start, end, replacement } = textChange(source, next);
  const sourceEol = reading ? normalizeEol(source) : undefined;
  const position = (offset: number) =>
    view.editor.offsetToPos(sourceEol ? toNormalized(offset, sourceEol.cuts) : offset);
  // Native property protection admits programmatic edits with the same origin as editMode.set.
  view.editor.transaction(
    {
      changes: [
        {
          from: position(start),
          to: position(end),
          text: replacement,
        },
      ],
    },
    'set',
  );
  if (scopedEditorText(view.editor.getValue()) !== scopedEditorText(next))
    return reject('STALE_CURRENT_SOURCE');
  // Set-origin transactions skip native change callbacks; refresh the same View's metadata too.
  view.setViewData(next, false);
  await view.save();
  return result;
}

/** Publish to the live native buffer when present; divergent views must not be overwritten. */
export async function processCurrentMarkdownSemanticOperation(
  vault: Vault,
  target: TFile | string,
  candidates: readonly MarkdownView[] | (() => readonly MarkdownView[]),
  operation: MarkdownSemanticOperation,
): Promise<MarkdownSemanticResult> {
  if (typeof target === 'string' || externalFilePath(target.path) !== undefined) {
    return processCurrentExternalText(
      typeof target === 'string' ? target : hostExternalFilePath(target),
      candidates,
      (source) =>
        applyMarkdownSemanticOperation(source, guardInCurrentRepresentation(operation, source)),
      isPropertyEdit(operation),
    );
  }
  const getViews = () =>
    currentViews(target, typeof candidates === 'function' ? candidates() : candidates);
  const views = getViews();
  const view = views[0];
  const source = view?.getViewData();
  if (source !== undefined && views.some((candidate) => candidate.getViewData() !== source))
    return reject('STALE_CURRENT_SOURCE');
  return view
    ? processNativeMarkdownSemanticOperation(view, operation)
    : processVaultMarkdownSemanticOperation(vault, target, operation);
}

export async function processCurrentMarkdownText(
  vault: Vault,
  file: TFile,
  candidates: () => readonly MarkdownView[],
  expected: string,
  next: string,
): Promise<MarkdownSemanticResult> {
  if (externalFilePath(file.path) === undefined)
    return processVaultText(vault, file, (source) =>
      source === expected
        ? { status: 'APPLIED', nextSource: next }
        : reject('STALE_CURRENT_SOURCE'),
    );

  const change = textChange(comparableDocument(expected), comparableDocument(next));
  return processCurrentExternalText(hostExternalFilePath(file), candidates, (source) => {
    if (!sameDocumentText(source, expected)) return reject('STALE_CURRENT_SOURCE');
    const envelope = createMarkdownSourceEnvelope(source);
    const normalized = normalizeEol(source.slice(envelope.sourceOffsetBase));
    const start = envelope.sourceOffsetBase + toOriginal(change.start, normalized.cuts);
    const end = envelope.sourceOffsetBase + toOriginal(change.end, normalized.cuts);
    const insert = change.replacement.replaceAll('\n', envelope.firstEol ?? '\n');
    return { status: 'APPLIED', nextSource: source.slice(0, start) + insert + source.slice(end) };
  });
}

async function withExternalWrite(
  path: string | undefined,
  work: (canonical: string) => Promise<MarkdownSemanticResult>,
) {
  let canonical: string;
  try {
    canonical = await realpath(requiredAbsolutePath(path ?? ''));
  } catch (cause) {
    return reject('IO_FAILURE', errorMessage(cause));
  }
  const key = physicalPathKey(canonical);
  const tail = Promise.resolve(externalWrites.get(key)).then(
    () => work(canonical),
    () => work(canonical),
  );
  externalWrites.set(key, tail);
  try {
    return await tail;
  } catch (cause) {
    return reject('IO_FAILURE', errorMessage(cause));
  } finally {
    if (externalWrites.get(key) === tail) externalWrites.delete(key);
  }
}

function missingCandidate(cause: unknown): boolean {
  const code = (cause as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function processCurrentExternalText(
  path: string | undefined,
  candidates: readonly MarkdownView[] | (() => readonly MarkdownView[]),
  transform: MarkdownTransform,
  propertyEdit = false,
) {
  const active = () => [...new Set(typeof candidates === 'function' ? candidates() : candidates)];
  return withExternalWrite(path, async (canonical) => {
    const key = physicalPathKey(canonical);
    const initial = active().map((view) => ({ view, file: view.file }));
    const identity = new Map<string, string | null>();
    const paths = new Set(
      initial.flatMap(({ file }) => {
        const candidate = file && hostExternalFilePath(file);
        return candidate ? [candidate] : [];
      }),
    );
    try {
      await Promise.all(
        [...paths].map(async (locator) => {
          try {
            identity.set(locator, physicalPathKey(await realpath(locator)));
          } catch (cause) {
            if (!missingCandidate(cause)) throw cause;
            identity.set(locator, null);
          }
        }),
      );
    } catch {
      return reject('STALE_CURRENT_SOURCE');
    }
    // Each handoff rechecks the currently open paths. Alias targets may have changed.
    const matching = (
      views: readonly MarkdownView[],
      identities = new Map<string, string | null>(),
    ) =>
      views.filter((view) => {
        const candidate = view.file && hostExternalFilePath(view.file);
        if (!candidate) return false;
        if (!identities.has(candidate)) {
          try {
            identities.set(candidate, physicalPathKey(realpathSync.native(candidate)));
          } catch (cause) {
            if (!missingCandidate(cause)) throw cause;
            identities.set(candidate, null);
          }
        }
        return identities.get(candidate) === key;
      });
    let views: MarkdownView[];
    try {
      views = matching(
        initial.filter(({ view, file }) => view.file === file).map(({ view }) => view),
        identity,
      );
    } catch {
      return reject('STALE_CURRENT_SOURCE');
    }
    const view = preferredMarkdownView(views);
    const source = view?.getViewData();
    if (
      source !== undefined &&
      views.some((candidate) => !sameDocumentText(source, candidate.getViewData()))
    )
      return reject('STALE_CURRENT_SOURCE');
    if (view && (view.getMode() === 'source' || propertyEdit)) {
      try {
        const current = matching(active());
        if (!current.includes(view) || current.some((candidate) => !views.includes(candidate)))
          return reject('STALE_CURRENT_SOURCE');
      } catch {
        return reject('STALE_CURRENT_SOURCE');
      }
      return processNativeText(view, transform);
    }
    const handoff = new Map(
      views.map((candidate) => [
        candidate,
        { file: candidate.file, text: candidate.getViewData() },
      ]),
    );
    await view?.save();
    return publishExternalText(canonical, transform, {
      ...(source === undefined ? {} : { handoffSource: source }),
      viewsStillCurrent: () => {
        try {
          return matching(active()).every((candidate) => {
            const snapshot = handoff.get(candidate);
            return (
              snapshot &&
              snapshot.file === candidate.file &&
              candidate.getMode() !== 'source' &&
              snapshot.text === candidate.getViewData()
            );
          });
        } catch {
          return false;
        }
      },
    });
  });
}

export interface ExternalMarkdownSemanticOperationOptions {
  /** Qualification/test seam only. Product callers omit this hook. */
  readonly beforePublishCompare?: () => void | Promise<void>;
  readonly handoffSource?: string;
  readonly viewsStillCurrent?: () => boolean;
}

function requiredAbsolutePath(value: string): string {
  if (!value || !isAbsolute(value)) throw new Error('D02_EXTERNAL_ABSOLUTE_PATH_REQUIRED');
  return resolve(value);
}

/** Read-only external property consumers share this UTF-8 boundary with document publication. */
export async function readExternalMarkdownSource(
  absolutePath: string,
  signal?: AbortSignal,
): Promise<string> {
  return UTF8_FATAL.decode(await readFile(requiredAbsolutePath(absolutePath), { signal }));
}

function operationTempPath(targetPath: string): string {
  const directory = dirname(targetPath);
  const name = basename(targetPath).replace(/[^A-Za-z0-9._-]/gu, '_');
  return join(directory, `.1ku-d02-${name}-${process.pid}-${randomUUID()}.tmp`);
}

async function removeOwnedTemp(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw cause;
  }
}

export async function processExternalMarkdownSemanticOperation(
  absolutePath: string,
  operation: MarkdownSemanticOperation,
  options: ExternalMarkdownSemanticOperationOptions = {},
): Promise<MarkdownSemanticResult> {
  return withExternalWrite(absolutePath, (canonical) =>
    publishExternalText(
      canonical,
      (source) =>
        applyMarkdownSemanticOperation(
          source,
          options.viewsStillCurrent ? guardInCurrentRepresentation(operation, source) : operation,
        ),
      options,
    ),
  );
}

async function publishExternalText(
  targetPath: string,
  transform: MarkdownTransform,
  options: ExternalMarkdownSemanticOperationOptions,
): Promise<MarkdownSemanticResult> {
  let originalBytes: Buffer;
  let mode = 0o600;
  try {
    originalBytes = await readFile(targetPath);
    mode = (await stat(targetPath)).mode & 0o777;
  } catch (cause) {
    return reject('IO_FAILURE', errorMessage(cause));
  }

  let source: string;
  try {
    source = UTF8_FATAL.decode(originalBytes);
  } catch {
    return reject('INVALID_UTF8');
  }

  if (options.handoffSource !== undefined && !sameDocumentText(options.handoffSource, source))
    return reject('STALE_CURRENT_SOURCE');
  const result = transform(source);
  if (result.status !== 'APPLIED') return result;

  const tempPath = operationTempPath(targetPath);
  let published = false;
  try {
    const handle = await open(tempPath, 'wx', mode);
    try {
      await handle.writeFile(Buffer.from(result.nextSource, 'utf8'));
      await handle.sync();
    } finally {
      await handle.close();
    }

    await options.beforePublishCompare?.();
    const currentBytes = await readFile(targetPath);
    if (!currentBytes.equals(originalBytes) || options.viewsStillCurrent?.() === false) {
      await removeOwnedTemp(tempPath);
      return reject('STALE_CURRENT_SOURCE');
    }

    await rename(tempPath, targetPath);
    published = true;
    return result;
  } catch (cause) {
    if (!published) {
      try {
        await removeOwnedTemp(tempPath);
      } catch {
        // The operation never broad-cleans sibling files; an unremovable owned temp is left for diagnostics.
      }
    }
    return reject('IO_FAILURE', errorMessage(cause));
  }
}
