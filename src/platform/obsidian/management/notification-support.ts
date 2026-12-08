import type { InfiniteData, QueryClient } from '@tanstack/query-core';
import type { Query, InvalidateQueryFilters } from '@/core/query/query-client';
import {
  LIBRARY_QUERY_KEY,
  LIBRARY_COVER_QUERY_KEY,
  LIBRARY_POSTER_QUERY_KEY,
} from '@/features/library/query-keys';
import {
  applyLibraryCover,
  type LibraryCoverPublication,
} from '@/core/query/library-cover-publication';
import {
  IKU_KANBAN_FILE_MEDIA_METADATA_QUERY_KEY,
  IKU_KANBAN_QUERY_KEY,
} from '@/core/1ku-kanban/kanban-contract';
import type { IkuKanbanCardProjection } from '@/core/1ku-kanban/card-detail-contract';
import { GLOBAL_TAG_QUERY_KEY } from '@/core/tags/tag';
import type { SpaceUiRuntime } from '@/app/wiring/space-ui-runtime';
import type { ProductSourceActivitySnapshot } from '@/core/knowledge/product-source-contract';
import type {
  ItemMediaMetadataFact,
  KnowledgeItemDisplayLocation,
  KnowledgeLibraryMediaFact,
  KnowledgeQueryResult,
  KnowledgeQueryRow,
} from '@/core/knowledge/query-contract';
import * as diagnostics from '@/core/diagnostics/runtime-diagnostics';
import { OnEvent } from '@/app/runtime/management/decorators';
import {
  ikuKanbanQueryDomains,
  parseIkuKanbanChange,
  type IkuKanbanChange,
} from '@/core/1ku-kanban/mutation-contract';

/** Authored file fields change projections, never comments/checklists or physical media. */
export const KANBAN_FACT_QUERY_FILTERS: InvalidateQueryFilters = {
  queryKey: IKU_KANBAN_QUERY_KEY,
  predicate: (query) =>
    ikuKanbanQueryDomains(query.queryKey.slice(IKU_KANBAN_QUERY_KEY.length)).some(
      (domain) => domain === 'identity' || domain === 'properties' || domain === 'attachments',
    ),
};

export function kanbanMutationQueryFilters(
  inputs: readonly IkuKanbanChange[],
  cache: Pick<ReturnType<QueryClient['getQueryCache']>, 'getAll'> | undefined,
): InvalidateQueryFilters {
  const changes = inputs.flatMap((input): IkuKanbanChange[] => {
    const change = parseIkuKanbanChange(input);
    return change.kind === 'FULL' && change.related?.length
      ? [change, { kind: 'DOMAINS', scopes: change.related }]
      : [change];
  });
  // A short-lived identity projection, never another cache or a retained Query/renderer closure.
  const detailBoards = new Map<string, string | null>();
  if (changes.some((change) => change.kind === 'FULL' && change.scope.kind !== 'WORKSPACE')) {
    const queries = cache?.getAll() ?? [];
    const boards = new Set(
      changes.flatMap((change) =>
        change.kind === 'FULL' && change.scope.kind === 'BOARD' ? [change.scope.id] : [],
      ),
    );
    for (const query of queries) {
      if (query.queryKey[0] !== IKU_KANBAN_QUERY_KEY[0]) continue;
      const [kind, id] = query.queryKey.slice(IKU_KANBAN_QUERY_KEY.length);
      if (kind !== 'board' || !boards.has(String(id))) continue;
      const data = query.state.data as {
        lists?: readonly { cards: readonly { id: string }[] }[];
      } | null;
      for (const list of data?.lists ?? [])
        for (const card of list.cards) detailBoards.set(card.id, String(id));
    }
    for (const query of queries) {
      if (query.queryKey[0] !== IKU_KANBAN_QUERY_KEY[0]) continue;
      if (query.queryKey[IKU_KANBAN_QUERY_KEY.length] !== 'card') continue;
      const data = query.state.data as { id?: string; boardId?: string | null } | null;
      if (data?.id && data.boardId !== undefined) detailBoards.set(data.id, data.boardId);
    }
  }
  return {
    queryKey: IKU_KANBAN_QUERY_KEY,
    predicate: (query: Query) => {
      const key = query.queryKey.slice(IKU_KANBAN_QUERY_KEY.length);
      const [kind, id] = key;
      const domains = ikuKanbanQueryDomains(key);
      return changes.some((change) => {
        if (change.kind === 'NONE') return false;
        if (change.kind === 'FULL') {
          if (change.scope.kind === 'WORKSPACE') return true;
          if (change.scope.kind === 'DETAIL')
            return kind === 'board-cover'
              ? key[2] === change.scope.id
              : kind === 'board'
                ? id === detailBoards.get(change.scope.id)
                : [
                    'card',
                    'file-properties',
                    'attachment-state',
                    'attachment-preparation',
                    'attachment-preview',
                    'web-preview',
                  ].includes(String(kind)) && id === change.scope.id;
          const boardId = change.scope.id;
          if (kind === 'board')
            return (
              id === boardId ||
              !!(
                query.state.data as { lists?: readonly { cards: readonly unknown[] }[] } | undefined
              )?.lists?.some((list) => list.cards.some((card) => referencesBoard(card, boardId)))
            );
          if (kind === 'board-cover' || kind === 'archived') return id === change.scope.id;
          if (
            kind === 'card' &&
            key[2] === 'section' &&
            key[3] === 'dependencies' &&
            referencesBoard(query.state.data, change.scope.id)
          )
            return true;
          if (kind === 'boards' || kind === 'agenda') return true;
          if (kind === 'undo') return id === undefined || id === change.scope.id;
          return (
            [
              'card',
              'file-properties',
              'attachment-state',
              'attachment-preparation',
              'attachment-preview',
              'web-preview',
            ].includes(String(kind)) && detailBoards.get(String(id)) === change.scope.id
          );
        }
        return change.scopes.some((scope) => {
          if (!domains.some((domain) => scope.domains.includes(domain))) return false;
          if (kind === 'board-cover') return scope.detailIds.includes(String(key[2]));
          if (
            [
              'card',
              'file-properties',
              'attachment-state',
              'attachment-preparation',
              'attachment-preview',
              'web-preview',
            ].includes(String(kind))
          )
            return scope.detailIds.includes(String(id));
          if (kind === 'board')
            return (
              scope.boardIds.includes(String(id)) ||
              (scope.boardIds.length === 0 &&
                !!(
                  query.state.data as
                    | { lists?: readonly { cards: readonly { id: string }[] }[] }
                    | undefined
                )?.lists?.some((list) =>
                  list.cards.some((card) => scope.detailIds.includes(card.id)),
                ))
            );
          return true;
        });
      });
    },
  };
}

function referencesBoard(value: unknown, boardId: string): boolean {
  const card = value as {
    blockedBy?: readonly { boardId: string }[];
    blocking?: readonly { boardId: string }[];
  } | null;
  return (
    !!card &&
    [...(card.blockedBy ?? []), ...(card.blocking ?? [])].some((ref) => ref.boardId === boardId)
  );
}

export function kanbanDetailQueryFilters(
  id: string,
  domains: readonly import('@/core/1ku-kanban/mutation-contract').IkuKanbanReadDomain[],
): InvalidateQueryFilters {
  return kanbanMutationQueryFilters(
    [{ kind: 'DOMAINS', scopes: [{ detailIds: [id], boardIds: [], domains }] }],
    undefined,
  );
}

function kanbanCardsQueryFilters(ids: ReadonlySet<string>, attachmentsChanged: boolean) {
  return kanbanMutationQueryFilters(
    [
      {
        kind: 'DOMAINS',
        scopes: [
          {
            detailIds: [...ids],
            boardIds: [],
            domains: attachmentsChanged
              ? ['identity', 'properties', 'attachments', 'media']
              : ['identity', 'properties', 'attachments'],
          },
        ],
      },
    ],
    undefined,
  );
}

export interface NotificationView {
  readonly queryClient: QueryClient;
  readonly spaceUi?: Pick<
    SpaceUiRuntime,
    | 'notifyProductCommit'
    | 'notifySourceCommit'
    | 'notifyContentCommit'
    | 'captureSourceActivityPublisher'
  >;
}

function patchLibraryDuration(
  row: KnowledgeQueryRow,
  previous: KnowledgeLibraryMediaFact,
  durationSeconds: number,
): KnowledgeQueryRow {
  const display = row.hostDisplay;
  if (!display) return row;
  const patchLocation = (location: KnowledgeItemDisplayLocation | undefined) => {
    const media = location?.media;
    return location &&
      media &&
      media.itemId === previous.itemId &&
      media.revision === previous.revision &&
      media.sizeBytes === previous.sizeBytes &&
      media.mtimeMs === previous.mtimeMs &&
      media.durationSeconds === previous.durationSeconds &&
      media.durationSeconds !== durationSeconds
      ? { ...location, media: { ...media, durationSeconds } }
      : location;
  };
  const location = patchLocation(display.location);
  const coverLocation = patchLocation(display.coverLocation);
  let videos: Record<string, KnowledgeItemDisplayLocation> | undefined;
  for (const [target, current] of Object.entries(display.coverFileLocations ?? {})) {
    const next = patchLocation(current);
    if (next && next !== current) {
      videos ??= { ...display.coverFileLocations };
      videos[target] = next;
    }
  }
  if (location === display.location && coverLocation === display.coverLocation && !videos)
    return row;
  return {
    ...row,
    hostDisplay: {
      ...display,
      ...(location ? { location } : {}),
      ...(coverLocation ? { coverLocation } : {}),
      ...(videos ? { coverFileLocations: videos } : {}),
    },
  };
}

const usesNativeLinks = (query: Query) => query.meta?.libraryNativeLinks === true;

/** Immich WebsocketSupport's scoped consumer, using the existing Query owner instead of a timeline store.
 * The original Session's queued-tail refresh is migrated here; no throttle, timer or second cache.
 */
export class NotificationSupport {
  private view: NotificationView | undefined;
  private activity: ((snapshot: ProductSourceActivitySnapshot) => void) | undefined;
  private readonly refreshes = new Map<Query, { requested: boolean; work?: Promise<void> }>();

  connect(view: NotificationView): void {
    if (this.view) throw new Error('NOTIFICATION_CONSUMER_ALREADY_CONNECTED');
    this.view = view;
    this.activity = view.spaceUi?.captureSourceActivityPublisher();
  }
  get connected(): boolean {
    return !!this.view;
  }
  publishActivity(snapshot: ProductSourceActivitySnapshot): void {
    this.activity?.(snapshot);
  }

  refresh(filters: InvalidateQueryFilters): Promise<void> {
    const view = this.view;
    if (!view) return Promise.resolve();
    const client = view.queryClient;
    const work: Promise<void>[] = [];
    void client
      .invalidateQueries({ ...filters, refetchType: 'none' })
      .catch((cause) => diagnostics.error('IKU_LIBRARY_REFRESH_FAILED', cause));
    for (const query of client.getQueryCache().findAll(filters)) {
      const current = this.refreshes.get(query);
      if (current) {
        current.requested = true;
        if (current.work) work.push(current.work);
        continue;
      }
      const entry: { requested: boolean; work?: Promise<void> } = { requested: true };
      this.refreshes.set(query, entry);
      entry.work = (async () => {
        try {
          while (
            entry.requested &&
            this.view === view &&
            client.getQueryCache().get(query.queryHash) === query
          ) {
            // A read started before this commit can still return its pre-commit snapshot.
            if (query.state.fetchStatus === 'fetching') {
              await query.promise?.catch(() => undefined);
              continue;
            }
            entry.requested = false;
            await client.invalidateQueries(
              { queryKey: query.queryKey, exact: true },
              { cancelRefetch: false },
            );
          }
        } catch (cause) {
          diagnostics.error('IKU_LIBRARY_REFRESH_FAILED', cause);
        } finally {
          if (this.refreshes.get(query) === entry) this.refreshes.delete(query);
        }
      })();
      work.push(entry.work);
    }
    return Promise.all(work).then(() => {});
  }

  collection(): void {
    this.refresh({ queryKey: LIBRARY_QUERY_KEY });
  }
  publishLibraryCover(itemId: string, publication: LibraryCoverPublication): void {
    const cache = this.view?.queryClient.getQueryCache();
    if (!cache) return;
    for (const query of cache.findAll({ queryKey: LIBRARY_QUERY_KEY })) {
      const data = query.state.data as InfiniteData<KnowledgeQueryResult> | undefined;
      if (!Array.isArray(data?.pages)) {
        if (query.meta?.libraryRows === true && query.isActive())
          void this.refresh({ queryKey: query.queryKey, exact: true });
        continue;
      }
      const pending = query.state.fetchStatus !== 'idle' ? query.promise : undefined;
      const next = applyLibraryCover(data, itemId, publication, pending);
      if (next !== data) query.setState({ data: next });
    }
  }
  publishMediaDuration(previous: KnowledgeLibraryMediaFact, durationSeconds: number): void {
    const view = this.view;
    if (!view) return;
    this.mediaMetadata(new Set([previous.itemId]));
    const cache = view.queryClient.getQueryCache();
    for (const query of cache.findAll({ queryKey: LIBRARY_QUERY_KEY })) {
      const publish = () => {
        if (this.view !== view || cache.get(query.queryHash) !== query) return;
        // A newer read may have started before this continuation ran.
        const pending = query.state.fetchStatus !== 'idle' ? query.promise : undefined;
        if (pending) {
          void pending.then(publish, publish);
          return;
        }
        const data = query.state.data as InfiniteData<KnowledgeQueryResult> | undefined;
        if (!Array.isArray(data?.pages)) return;
        let changed = false;
        const pages = data.pages.map((page) => {
          if (page.kind !== 'ROWS') return page;
          const rows = page.rows.map((row) => patchLibraryDuration(row, previous, durationSeconds));
          if (rows.every((row, index) => row === page.rows[index])) return page;
          changed = true;
          return { ...page, rows };
        });
        if (changed) query.setState({ data: { ...data, pages } });
      };
      publish();
    }
  }
  mediaMetadata(itemIds?: ReadonlySet<string>, sourceIds?: ReadonlySet<string>): Promise<void> {
    const queryKey = IKU_KANBAN_FILE_MEDIA_METADATA_QUERY_KEY;
    if (itemIds === undefined && sourceIds === undefined) {
      return this.refresh({ queryKey });
    }
    if (!itemIds?.size && !sourceIds?.size) return Promise.resolve();
    return this.refresh({
      queryKey,
      predicate: (query) => {
        const itemId = query.queryKey[queryKey.length];
        if (typeof itemId === 'string' && itemIds?.has(itemId)) return true;
        const data = query.state.data as ItemMediaMetadataFact | null | undefined;
        return !!sourceIds?.size && (data == null || sourceIds.has(data.sourceId));
      },
    });
  }

  async publishMediaGeocode(itemIds: readonly string[]): Promise<void> {
    await Promise.all([
      this.mediaMetadata(new Set(itemIds)),
      this.refresh({
        queryKey: LIBRARY_QUERY_KEY,
        type: 'active',
        predicate: (query) => query.meta?.libraryUsesLocationSearch === true,
      }),
    ]);
  }

  refreshSearchableTags(): Promise<void> {
    return this.refresh({
      queryKey: LIBRARY_QUERY_KEY,
      predicate: (query) => query.meta?.librarySearchableTags === true,
    });
  }
  resolvedLinks(): void {
    this.refresh({ queryKey: LIBRARY_QUERY_KEY, predicate: usesNativeLinks });
    this.refresh({ queryKey: LIBRARY_POSTER_QUERY_KEY, predicate: usesNativeLinks });
    this.refresh({
      queryKey: [...IKU_KANBAN_QUERY_KEY, 'card'],
      predicate: (query) =>
        query.isActive() &&
        ((query.state.data as IkuKanbanCardProjection | null | undefined)?.bodyAttachments?.some(
          (attachment) => attachment.reference.availability === 'MISSING_ON_DEVICE',
        ) ??
          false),
    });
  }
  covers(
    itemIds?: ReadonlySet<string>,
    path?: string,
    sourceId?: string,
    relatedCards?: ReadonlySet<string>,
  ): void {
    const matches = (value: unknown): boolean => {
      if (!value || typeof value !== 'object') return false;
      return (
        ('itemId' in value && !!itemIds?.has(String(value.itemId))) ||
        (!!sourceId && 'sourceId' in value && value.sourceId === sourceId) ||
        (!!path && 'path' in value && value.path === path) ||
        ('reference' in value && matches(value.reference))
      );
    };
    const affected = (query: Query) =>
      query.queryKey.some(matches) ||
      (!!path &&
        (query.queryKey.includes(path) ||
          (query.state.data as { source?: { path?: string } } | null)?.source?.path === path));
    this.refresh({
      queryKey: LIBRARY_COVER_QUERY_KEY,
      ...(itemIds
        ? {
            predicate: affected,
          }
        : {}),
    });
    const cardMatches = relatedCards?.size
      ? kanbanCardsQueryFilters(relatedCards, true).predicate
      : undefined;
    if (path || itemIds || sourceId || cardMatches)
      this.refresh({
        queryKey: IKU_KANBAN_QUERY_KEY,
        predicate: (query) => {
          if (cardMatches?.(query)) return true;
          const kind = query.queryKey[IKU_KANBAN_QUERY_KEY.length];
          return (
            (kind === 'attachment-preview' || kind === 'web-preview' || kind === 'board-cover') &&
            affected(query)
          );
        },
      });
  }
  cards(ids: ReadonlySet<string>, attachmentsChanged = false): void {
    if (ids.size) void this.refresh(kanbanCardsQueryFilters(ids, attachmentsChanged));
  }
  allCards(attachmentsChanged: boolean, reason: string): void {
    parseIkuKanbanChange({ kind: 'FULL', scope: { kind: 'WORKSPACE' }, reason });
    this.refresh(
      attachmentsChanged ? { queryKey: IKU_KANBAN_QUERY_KEY } : KANBAN_FACT_QUERY_FILTERS,
    );
  }
  tags(): void {
    this.refresh({ queryKey: GLOBAL_TAG_QUERY_KEY });
  }
  topology(): void {
    this.collection();
    this.covers();
    this.view?.spaceUi?.notifyProductCommit();
  }
  source(): void {
    this.view?.spaceUi?.notifySourceCommit();
  }
  content(): void {
    this.view?.spaceUi?.notifyContentCommit();
  }

  async close(): Promise<void> {
    this.view = undefined;
    this.activity = undefined;
    await Promise.allSettled([...this.refreshes.values()].map((entry) => entry.work));
  }
}
OnEvent({ name: 'AppShutdown' })(
  NotificationSupport.prototype,
  'close',
  Object.getOwnPropertyDescriptor(NotificationSupport.prototype, 'close')!,
);
