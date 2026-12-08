import { hasHiddenPathSegment } from '@/core/sources/physical-path';
import { lstat, opendir, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { Stats } from 'node:fs';
import {
  parseRelativeLocatorKey,
  type RelativeLocatorKey,
} from '@/core/sources/relative-locator-key';

/**
 * D01 filesystem traversal collects bounded Source-root facts only.
 * It never grants Product Source identity, durable missing/delete semantics, or atomic-snapshot authority.
 */

export type ExternalSourceEntryKind = 'file' | 'directory' | 'symlink';

export interface ExternalSourceFilesystemEntry {
  readonly relativePath: string;
  readonly relativeLocatorKey: RelativeLocatorKey;
  readonly kind: ExternalSourceEntryKind;
}

export interface CompleteExternalSourceTraversal {
  readonly status: 'complete';
  readonly root: string;
  readonly rootRealPath: string;
  readonly entries: readonly ExternalSourceFilesystemEntry[];
}
export interface PartialExternalSourceTraversal {
  readonly status: 'partial';
  readonly root: string;
  readonly rootRealPath: string;
  readonly entries: readonly ExternalSourceFilesystemEntry[];
}

export interface IncompleteExternalSourceTraversal {
  readonly status: 'incomplete';
  readonly root: string;
  readonly failure: string;
}

export type ExternalSourceTraversalResult =
  | CompleteExternalSourceTraversal
  | PartialExternalSourceTraversal
  | IncompleteExternalSourceTraversal;

function diagnosticFailure(cause: unknown): string {
  if (cause && typeof cause === 'object' && 'code' in cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code) return code;
  }
  return cause instanceof Error ? cause.name : 'UNKNOWN_FILESYSTEM_ERROR';
}

function entryKind(stats: Awaited<ReturnType<typeof lstat>>): ExternalSourceEntryKind {
  if (stats.isSymbolicLink()) return 'symlink';
  if (stats.isDirectory()) return 'directory';
  return 'file';
}

/**
 * @hard-rule D01 owns the Node stat creation-time interpretation shared by External acquisition.
 * Node may substitute ctime or zero when birthtime is unavailable; ambiguous values stay unknown.
 * This does not read files, mutate times or establish Product truth. Consumers reuse this seam.
 * Extend this stat-fact contract for proven Host capabilities, not a renderer-local fallback.
 */
export function readExternalFileBirthtime(
  stats: Pick<Stats, 'birthtimeMs' | 'ctimeMs'>,
): number | null {
  return Number.isFinite(stats.birthtimeMs) &&
    Number.isFinite(stats.ctimeMs) &&
    stats.birthtimeMs !== 0 &&
    stats.birthtimeMs !== stats.ctimeMs
    ? stats.birthtimeMs
    : null;
}

export async function* reconcileExternalSourceRoot(
  root: string,
  signal?: AbortSignal,
  pageSize = 128,
): AsyncGenerator<ExternalSourceTraversalResult> {
  let entries: ExternalSourceFilesystemEntry[] = [];
  try {
    signal?.throwIfAborted();
    const rootRealPath = await realpath(root);
    async function* walk(directory: string): AsyncGenerator<ExternalSourceTraversalResult> {
      const handle = await opendir(directory);
      // for-await closes the native directory on normal completion, throw and iterator.return().
      for await (const dirent of handle) {
        signal?.throwIfAborted();
        if (hasHiddenPathSegment(dirent.name)) continue;
        const path = join(directory, dirent.name);
        const kind =
          dirent.isFile() && !dirent.isSymbolicLink() ? 'file' : entryKind(await lstat(path));
        const relativePath = relative(root, path);
        const base = {
          relativePath,
          relativeLocatorKey: parseRelativeLocatorKey(relativePath.split(sep).join('/')),
          kind,
        };
        entries.push(base);
        if (entries.length >= pageSize) {
          yield { status: 'partial', root, rootRealPath, entries };
          entries = [];
        }
        if (kind === 'directory') yield* walk(path);
      }
    }
    yield* walk(root);
    signal?.throwIfAborted();
    if ((await realpath(root)) !== rootRealPath) throw new Error('SOURCE_ROOT_CHANGED');
    await lstat(root);
    yield {
      status: 'complete',
      root,
      rootRealPath,
      entries,
    };
  } catch (cause) {
    if (signal?.aborted) throw cause;
    yield {
      status: 'incomplete',
      root,
      failure: diagnosticFailure(cause),
    };
  }
}
