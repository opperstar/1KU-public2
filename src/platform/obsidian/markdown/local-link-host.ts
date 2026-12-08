import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stat } from 'node:fs/promises';
import { FileSystemAdapter, parseLinktext, TFile, type App, type Vault } from 'obsidian';
import {
  filesystemRelation,
  hasHiddenPathSegment,
  physicalChildPrefix,
  physicalPathKey,
} from '@/core/sources/physical-path';
import type { KnowledgeItemDisplayLocation } from '@/core/knowledge/query-contract';
import {
  externalFilePath,
  hasAsciiControlCharacter,
  hostExternalFilePath,
  parseMarkdownLocalFileUrl,
  qualifyExternalFile,
} from '../external-file-locator';
import { hiddenMarkdownLocalAsset } from '../vault-file-coordinates';

/** Interpret the link before format filtering and filesystem qualification. */
export function resolveMarkdownLocalTarget(
  app: { vault: Vault; metadataCache?: App['metadataCache'] | undefined },
  origin: KnowledgeItemDisplayLocation,
  target: string,
  vaultLocatorOnly = false,
): { path: string; vaultFile?: TFile } | null {
  if (!target || target.startsWith('#')) return null;
  let linkpath: string;
  try {
    if (/^file:/iu.test(target)) {
      const path = parseMarkdownLocalFileUrl(target);
      if (!path) return null;
      linkpath = path;
    } else {
      linkpath = parseLinktext(target).path;
      try {
        linkpath = decodeURIComponent(linkpath);
      } catch {
        /* Literal percent in a filename. */
      }
    }
  } catch {
    return null;
  }
  if (
    !linkpath ||
    hasAsciiControlCharacter(linkpath) ||
    (/^[a-z][a-z0-9+.-]*:/iu.test(linkpath) && !/^[a-z]:[\\/]/iu.test(linkpath)) ||
    /^(?:\/\/|\\\\)/u.test(linkpath) ||
    (vaultLocatorOnly && (origin.kind !== 'VAULT' || isAbsolute(linkpath)))
  )
    return null;
  if (origin.kind === 'EXTERNAL')
    return { path: isAbsolute(linkpath) ? linkpath : resolve(origin.folder, linkpath) };
  const match = isAbsolute(linkpath)
    ? undefined
    : app.metadataCache?.getFirstLinkpathDest(linkpath, origin.path);
  const vaultFile = match instanceof TFile ? match : undefined;
  if (vaultLocatorOnly) return vaultFile ? { path: vaultFile.path, vaultFile } : null;
  if (!(app.vault.adapter instanceof FileSystemAdapter)) return null;
  const base = app.vault.adapter.getBasePath();
  if (vaultFile) return { path: resolve(base, vaultFile.path), vaultFile };
  return { path: isAbsolute(linkpath) ? linkpath : resolve(base, origin.folder, linkpath) };
}

export async function resolveMarkdownLocalFile(
  app: Parameters<typeof resolveMarkdownLocalTarget>[0],
  origin: KnowledgeItemDisplayLocation,
  target: string,
  vaultLocatorOnly = false,
  signal?: AbortSignal,
): Promise<string | null> {
  signal?.throwIfAborted();
  const resolved = resolveMarkdownLocalTarget(app, origin, target, vaultLocatorOnly);
  if (!resolved) return null;
  if (vaultLocatorOnly) return hasHiddenPathSegment(resolved.path) ? null : resolved.path;
  return (await qualifyMarkdownLocalTarget(app.vault, resolved, signal))?.sourcePath ?? null;
}

/** Check both the authored coordinate and the resolved file before handing it to a consumer. */
export async function qualifyMarkdownLocalTarget(
  vault: Vault,
  target: NonNullable<ReturnType<typeof resolveMarkdownLocalTarget>>,
  signal?: AbortSignal,
) {
  try {
    const file = await qualifyExternalFile(target.path, signal);
    if (!file) return null;
    const hidden = await hiddenMarkdownLocalAsset(
      vault,
      target.path,
      file.sourcePath,
      target.vaultFile,
    );
    signal?.throwIfAborted();
    return hidden ? null : file;
  } catch (cause) {
    signal?.throwIfAborted();
    if (
      ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((cause as NodeJS.ErrnoException).code ?? '')
    )
      return null;
    throw cause;
  }
}

/** Resolve an already-identified Host file without reclassifying its origin from its disk path. */
export async function resolveHostFileResource(vault: Vault, file: TFile, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const external = externalFilePath(file.path);
  if (external !== undefined) {
    const actual = hostExternalFilePath(file);
    if (!actual || filesystemRelation(actual, external) !== 'SAME') return null;
    const qualified = await qualifyExternalFile(actual, signal);
    return (
      qualified && {
        ...qualified,
        resource: { kind: 'external' as const, path: qualified.sourcePath },
      }
    );
  }
  if (!(vault.adapter instanceof FileSystemAdapter)) throw new Error('MEDIA_REQUIRES_DESKTOP');
  const sourcePath = resolve(vault.adapter.getBasePath(), file.path);
  const info = await stat(sourcePath);
  signal?.throwIfAborted();
  return info.isFile()
    ? { sourcePath, info, resource: { kind: 'vault' as const, file, vault } }
    : null;
}

/** The native resolver receives the original logical pathname, before any realpath. */
export function resolveExplicitVaultFile(vault: Vault, raw: string): TFile | null {
  const host = vault as Vault & { resolveFileUrl?: (url: string) => TFile | null };
  if (typeof host.resolveFileUrl === 'function') {
    const file = host.resolveFileUrl(pathToFileURL(raw).href);
    return file instanceof TFile ? file : null;
  }
  if (!(vault.adapter instanceof FileSystemAdapter)) return null;
  const base = vault.adapter.getBasePath();
  if (filesystemRelation(raw, base) !== 'CANDIDATE_CHILD_OF') return null;
  const locator = physicalPathKey(raw).slice(physicalChildPrefix(physicalPathKey(base)).length);
  const file = vault.getAbstractFileByPath(
    process.platform === 'win32' ? locator.replaceAll('\\', '/') : locator,
  );
  return file instanceof TFile ? file : null;
}
