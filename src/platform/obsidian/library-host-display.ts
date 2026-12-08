/**
 * @hard-rule Obsidian owns native Vault link observations; this adapter only projects a query page.
 * Main/E01 retain membership and committed facts. Product Source Host owns qualified coordinates.
 * No parsing, filesystem reads, registration, persistent graph, watcher or query lifecycle here.
 * Consumers use the injected E01 Host projection; never resolve links inside a Card.
 */
import { TFile, type App } from 'obsidian';
import { basename, extname } from 'node:path';
import { externalFileLocator } from './external-file-locator';
import { nativeFileTargetKey } from '@/core/knowledge/native-file-open';
import type { ItemId } from '@/core/items/item-id';
import type {
  KnowledgeItemDisplayLocation,
  KnowledgeQueryHostProjection,
  KnowledgeQueryRow,
  KnowledgeVaultFileLink,
  KnowledgeFileLink,
} from '@/core/knowledge/query-contract';

export function projectCommittedFileLinks(
  edges: readonly { readonly ownerItemId: ItemId; readonly targetItemId: ItemId }[],
  locations: readonly {
    readonly itemId: ItemId;
    readonly location: KnowledgeItemDisplayLocation;
  }[],
  projection: KnowledgeQueryHostProjection,
) {
  const byItem = new Map(locations.map(({ itemId, location }) => [itemId, location]));
  const result = new Map<ItemId, { links: KnowledgeFileLink[]; backlinks: KnowledgeFileLink[] }>();
  const add = (owner: ItemId, target: ItemId, direction: 'links' | 'backlinks') => {
    const location = byItem.get(target);
    if (!location) return;
    const filename =
      location.kind === 'VAULT' ? location.path.split('/').at(-1)! : basename(location.path);
    const suffix = extname(filename);
    const entry = result.get(owner) ?? { links: [], backlinks: [] };
    entry[direction].push({
      kind: location.kind === 'VAULT' ? 'VAULT_FILE' : 'EXTERNAL_FILE',
      path: location.kind === 'VAULT' ? location.path : externalFileLocator(location.path),
      name: suffix ? filename.slice(0, -suffix.length) : filename,
      extension: suffix.slice(1),
    });
    result.set(owner, entry);
  };
  for (const { ownerItemId, targetItemId } of edges) {
    if (projection.links) add(ownerItemId, targetItemId, 'links');
    if (projection.backlinks) add(targetItemId, ownerItemId, 'backlinks');
  }
  return result;
}

function mergeFileLinks(links: readonly KnowledgeFileLink[]) {
  return [...new Map(links.map((link) => [nativeFileTargetKey(link), link])).values()];
}

export function projectLibraryHostDisplay(
  app: App,
  rows: readonly KnowledgeQueryRow[],
  locations: readonly {
    readonly itemId: ItemId;
    readonly location: KnowledgeItemDisplayLocation;
  }[],
  projection: KnowledgeQueryHostProjection,
  boundLinks: ReadonlyMap<
    ItemId,
    { links: readonly KnowledgeFileLink[]; backlinks: readonly KnowledgeFileLink[] }
  > = new Map(),
): readonly KnowledgeQueryRow[] {
  const byItem = new Map(locations.map(({ itemId, location }) => [itemId, location]));
  const backlinks = new Map<string, KnowledgeVaultFileLink[]>();
  const link = (path: string): KnowledgeVaultFileLink | null => {
    const file = app.vault.getAbstractFileByPath(path);
    return file instanceof TFile
      ? { kind: 'VAULT_FILE', path: file.path, name: file.basename, extension: file.extension }
      : null;
  };
  if (projection.backlinks) {
    for (const row of rows) {
      const location = byItem.get(row.reference.itemId);
      if (location?.kind === 'VAULT') backlinks.set(location.path, []);
    }
  }
  if (backlinks.size > 0) {
    // One pass over the existing native graph for this page, never a stored reverse index.
    for (const [source, targets] of Object.entries(app.metadataCache.resolvedLinks)) {
      let sourceLink: KnowledgeVaultFileLink | null | undefined;
      for (const [target, count] of Object.entries(targets)) {
        const list = backlinks.get(target);
        if (!list || count <= 0) continue;
        sourceLink ??= link(source);
        if (sourceLink) list.push(sourceLink);
      }
    }
  }
  return rows.map((row) => {
    const location = byItem.get(row.reference.itemId);
    const coverLocation =
      row.display?.coverAttachment && byItem.get(row.display.coverAttachment.reference.itemId);
    const coverFiles = row.display?.coverFileReferences?.flatMap(({ target, reference }) => {
      const file = byItem.get(reference.itemId);
      return file ? [[target, file] as const] : [];
    });
    const file =
      (projection.links || projection.backlinks) && location?.kind === 'VAULT'
        ? app.vault.getAbstractFileByPath(location.path)
        : null;
    const bound = boundLinks.get(row.reference.itemId);
    const nativeLinks =
      projection.links && file instanceof TFile && app.metadataCache.getFileCache(file)
        ? Object.entries(app.metadataCache.resolvedLinks[file.path] ?? {}).flatMap(
            ([path, count]) => {
              const target = count > 0 ? link(path) : null;
              return target ? [target] : [];
            },
          )
        : undefined;
    return {
      ...row,
      hostDisplay: {
        ...(projection.location && location ? { location } : {}),
        ...(projection.location && coverLocation
          ? {
              coverLocation,
            }
          : {}),
        ...(projection.location && coverFiles?.length
          ? { coverFileLocations: Object.fromEntries(coverFiles) }
          : {}),
        ...(projection.links && (nativeLinks || bound?.links.length)
          ? { links: mergeFileLinks([...(nativeLinks ?? []), ...(bound?.links ?? [])]) }
          : {}),
        ...(projection.backlinks && (file instanceof TFile || bound?.backlinks.length)
          ? {
              backlinks: mergeFileLinks([
                ...(file instanceof TFile ? (backlinks.get(file.path) ?? []) : []),
                ...(bound?.backlinks ?? []),
              ]),
            }
          : {}),
      },
    };
  });
}
