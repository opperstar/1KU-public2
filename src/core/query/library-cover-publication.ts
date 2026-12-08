import { replaceEqualDeep, type InfiniteData } from '@tanstack/query-core';
import type { KnowledgeQueryResult, KnowledgeQueryRow } from '@/core/knowledge/query-contract';

type Pages = InfiniteData<KnowledgeQueryResult>;
export type LibraryCoverPublication =
  | {
      cover: NonNullable<NonNullable<KnowledgeQueryRow['display']>['coverAttachment']>;
      location: NonNullable<NonNullable<KnowledgeQueryRow['hostDisplay']>['coverLocation']>;
    }
  | { cover: null; clearedAt: number };

const pendingCovers = new WeakMap<
  object,
  { fetch: Promise<unknown> | undefined; covers: Map<string, LibraryCoverPublication> }
>();

function patchCovers(data: Pages, covers: ReadonlyMap<string, LibraryCoverPublication>): Pages {
  let changed = false;
  const pages = data.pages.map((page) => {
    if (page.kind !== 'ROWS') return page;
    let pageChanged = false;
    const rows = page.rows.map((row) => {
      const change = covers.get(row.reference.itemId);
      if (!change || !row.display) return row;
      const { coverAttachment: _oldCover, ...display } = row.display;
      const { coverLocation: _oldLocation, ...hostDisplay } = row.hostDisplay ?? {};
      pageChanged = true;
      return change.cover
        ? {
            ...row,
            display: { ...display, coverAttachment: change.cover },
            hostDisplay: { ...hostDisplay, coverLocation: change.location },
          }
        : {
            ...row,
            display: {
              ...display,
              ...(display.coverCandidates && {
                coverCandidates: {
                  status: 'READY' as const,
                  properties: [],
                  body: [],
                  clearedAt: change.clearedAt,
                },
              }),
            },
            hostDisplay,
          };
    });
    changed ||= pageChanged;
    return pageChanged ? { ...page, rows } : page;
  });
  return changed ? { ...data, pages } : data;
}

export function applyLibraryCover(
  data: Pages,
  itemId: string,
  cover: LibraryCoverPublication,
  fetch?: Promise<unknown>,
): Pages {
  const change = new Map([[itemId, cover]]);
  const next = patchCovers(data, change);
  if (fetch) {
    // TanStack captures the previous pages at fetch start. Merge before it publishes the result.
    const active = pendingCovers.get(data);
    if (active?.fetch === fetch) {
      active.covers.set(itemId, cover);
      pendingCovers.set(next, active);
    } else {
      const entry = { fetch: fetch as Promise<unknown> | undefined, covers: change };
      pendingCovers.set(next, entry);
      const release = () => {
        entry.fetch = undefined;
        change.clear();
      };
      void fetch.then(release, release);
    }
  }
  return next;
}

export function shareLibraryPages(previous: unknown, next: unknown): unknown {
  const covers =
    previous && typeof previous === 'object' ? pendingCovers.get(previous)?.covers : undefined;
  return replaceEqualDeep(previous, covers?.size ? patchCovers(next as Pages, covers) : next);
}
