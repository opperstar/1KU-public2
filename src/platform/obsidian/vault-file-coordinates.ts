import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { FileSystemAdapter, normalizePath, TFile, TFolder, type Vault } from 'obsidian';
import type { ProductSourceTargetKind } from '@/core/knowledge/product-source-contract';
import { filesystemRelation, hasHiddenPathSegment } from '@/core/sources/physical-path';

export function normalizeVaultScope(path: string): string {
  // Obsidian normalizes the Vault root to '/', while Product scope keys use ''.
  const normalized = normalizePath(path);
  return normalized === '/' ? '' : normalized;
}

export function vaultSegments(path: string): readonly string[] {
  return normalizeVaultScope(path).split('/').filter(Boolean);
}

export async function vaultPhysicalRoot(
  vaultBasePath: string | undefined,
  vaultLocator: string,
): Promise<string | null> {
  if (!vaultBasePath) return null;
  try {
    return await realpath(join(vaultBasePath, ...vaultSegments(vaultLocator)));
  } catch {
    return null;
  }
}

function vaultFolders(root: TFolder): readonly TFolder[] {
  const folders: TFolder[] = [];
  const pending = root.children.filter((child): child is TFolder => child instanceof TFolder);
  while (pending.length > 0) {
    const folder = pending.pop()!;
    folders.push(folder);
    pending.push(...folder.children.filter((child): child is TFolder => child instanceof TFolder));
  }
  return folders;
}

export interface VaultRouteBatch {
  folders?: readonly TFolder[];
  physical: Map<string, Promise<string | null>>;
}

export async function visibleVaultLocatorForPhysicalRoot(
  vault: Vault,
  candidateReal: string,
  targetKind: 'DIRECTORY' | 'FILE' = 'DIRECTORY',
  batch?: VaultRouteBatch,
): Promise<string | null> {
  const vaultBasePath =
    vault.adapter instanceof FileSystemAdapter ? vault.adapter.getBasePath() : undefined;
  if (!vaultBasePath) return null;
  function* candidates() {
    yield vault.getRoot();
    yield* batch
      ? (batch.folders ??= vaultFolders(vault.getRoot()))
      : vaultFolders(vault.getRoot());
  }
  for (const folder of candidates()) {
    let pending = batch?.physical.get(folder.path);
    if (!pending) {
      pending = vaultPhysicalRoot(vaultBasePath, folder.path);
      batch?.physical.set(folder.path, pending);
    }
    const folderReal = await pending;
    if (
      folderReal &&
      filesystemRelation(folderReal, candidateReal) === 'SAME' &&
      targetKind === 'DIRECTORY'
    ) {
      return folder === vault.getRoot() ? '' : normalizePath(folder.path);
    }
    if (
      targetKind === 'FILE' &&
      folderReal &&
      filesystemRelation(candidateReal, folderReal) === 'CANDIDATE_CHILD_OF'
    ) {
      const candidateLocator = normalizePath(
        [folder.path, relative(folderReal, candidateReal).split(sep).join('/')]
          .filter(Boolean)
          .join('/'),
      );
      if (vault.getAbstractFileByPath(candidateLocator) instanceof TFile) {
        const actual = await vaultPhysicalRoot(vaultBasePath, candidateLocator);
        if (actual && filesystemRelation(actual, candidateReal) === 'SAME') return candidateLocator;
      }
    }
  }
  return null;
}

function vaultScopeAt(path: string, root: string) {
  const relation = filesystemRelation(path, root);
  if (relation === 'SAME') return '';
  if (relation === 'CANDIDATE_CHILD_OF') return relative(root, path).split(sep).join('/');
}

async function selectedVaultScope(selected: string, base: string, realBase: string) {
  const direct = vaultScopeAt(selected, base) ?? vaultScopeAt(selected, realBase);
  if (direct !== undefined) return direct;
  if (process.platform !== 'win32') return undefined;
  for (const root of new Set([base, realBase])) {
    // Confirm the on-disk prefix before treating a case-insensitive spelling as inside the Vault.
    const suffix = relative(root, selected).split(sep);
    if (suffix[0] === '..' || isAbsolute(suffix.join(sep))) continue;
    const prefix = resolve(selected, ...suffix.filter(Boolean).map(() => '..'));
    if (filesystemRelation(await realpath(prefix), realBase) === 'SAME') return suffix.join('/');
  }
}

/** The existing point-segment rule serves registration, selection and Markdown links. */
export async function hiddenAsset(
  vault: Vault,
  selected: string,
  physical: string,
  locator: string | null,
  knownRealBase?: string,
) {
  if (
    !hasHiddenPathSegment(locator) &&
    !hasHiddenPathSegment(selected) &&
    !hasHiddenPathSegment(physical)
  )
    return false;
  if (locator === null) return hasHiddenPathSegment(selected) || hasHiddenPathSegment(physical);
  if (hasHiddenPathSegment(locator)) return true;
  if (!(vault.adapter instanceof FileSystemAdapter)) return false;
  const base = vault.adapter.getBasePath();
  const realBase = knownRealBase ?? (await realpath(base));
  if (hasHiddenPathSegment(vaultScopeAt(physical, realBase) ?? physical)) return true;
  if (selected === physical) return false;
  return hasHiddenPathSegment((await selectedVaultScope(selected, base, realBase)) ?? selected);
}

export async function hiddenSelection(
  vault: Vault,
  selected: string,
  physical: string,
  kind: ProductSourceTargetKind,
) {
  if (!hasHiddenPathSegment(selected) && !hasHiddenPathSegment(physical)) return false;
  return hiddenAsset(
    vault,
    selected,
    physical,
    await visibleVaultLocatorForPhysicalRoot(vault, physical, kind),
  );
}

/** A direct file link can address a Vault file before the Host has indexed it. */
export async function hiddenMarkdownLocalAsset(
  vault: Vault,
  selected: string,
  physical: string,
  file?: TFile,
) {
  const locator = file?.path;
  if (locator !== undefined) return hiddenAsset(vault, selected, physical, locator);
  if (!hasHiddenPathSegment(selected) && !hasHiddenPathSegment(physical)) return false;
  if (!(vault.adapter instanceof FileSystemAdapter)) return true;
  const base = vault.adapter.getBasePath();
  const realBase = await realpath(base);
  const scope = vaultScopeAt(physical, realBase);
  // A hidden physical path outside the Vault root is rejected even when a visible alias exists.
  if (scope === undefined && hasHiddenPathSegment(physical)) return true;
  if (scope !== undefined) return hiddenAsset(vault, selected, physical, scope, realBase);
  if (
    hasHiddenPathSegment(selected) &&
    hasHiddenPathSegment((await selectedVaultScope(selected, base, realBase)) ?? selected)
  )
    return true;
  return hiddenAsset(
    vault,
    selected,
    physical,
    await visibleVaultLocatorForPhysicalRoot(vault, physical, 'FILE'),
    realBase,
  );
}
