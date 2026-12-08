/**
 * @hard-rule Core Query owns demand creation, renderer sharing and instance release.
 * Query Core owns caches/cancellation; React Query pairs Provider mount/unmount on the same client.
 * Does not own business tasks, durable truth or Host admission/drain.
 * Mounted consumers use their Provider/callback client, not a global getter after async work.
 * Host extends lifecycle through this interface, after fencing old consumers and starting drain.
 */
import {
  QueryClient,
  QueryObserver,
  defaultShouldDehydrateQuery,
  hashKey,
  isServer,
  type Query,
  type QueryKey,
  type QueryObserverOptions,
} from '@tanstack/query-core';
export type { Query, InvalidateQueryFilters } from '@tanstack/query-core';

export const PAGE_MUTATION_META = { releaseWhenUnused: true } as const;

const queryScopes = new WeakMap<QueryClient, Map<string, () => () => void>>();

/** Release the captured queries when the last consumer of a scope leaves. */
export function observeQueryScope(
  client: QueryClient,
  key: QueryKey,
  belongs: (key: QueryKey) => boolean,
) {
  const scopeKey = hashKey(key);
  let scopes = queryScopes.get(client);
  if (!scopes) queryScopes.set(client, (scopes = new Map()));
  const existing = scopes.get(scopeKey);
  if (existing) return existing();

  const cache = client.getQueryCache();
  let users = 0;
  const retiring = new Set<Query>();
  const stopIfReturned = () => {
    if (users || retiring.size || scopes.get(scopeKey) !== retain) return;
    scopes.delete(scopeKey);
    unsubscribe();
  };
  const unsubscribe = cache.subscribe((event) => {
    if (event.type === 'removed') {
      if (retiring.delete(event.query)) stopIfReturned();
    } else if (
      event.type === 'observerRemoved' &&
      event.query.getObserversCount() === 0 &&
      retiring.has(event.query) &&
      cache.get(event.query.queryHash) === event.query
    ) {
      cache.remove(event.query);
    }
  });
  const retain = () => {
    if (users === 0) retiring.clear();
    users++;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (--users !== 0) return;
      const queries = cache.findAll({ predicate: (query) => belongs(query.queryKey) });
      // Observer teardown may come after the Page release. Track these exact instances only.
      for (const query of queries) retiring.add(query);
      for (const query of queries) {
        if (query.getObserversCount() === 0) cache.remove(query);
      }
      stopIfReturned();
    };
  };
  scopes.set(scopeKey, retain);
  return retain();
}

function makeQueryClient() {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        networkMode: 'always',
        staleTime: 60 * 1000,
      },
      mutations: { networkMode: 'always' },
      dehydrate: {
        shouldDehydrateQuery: (query) =>
          defaultShouldDehydrateQuery(query) || query.state.status === 'pending',
      },
    },
  });
  const mutations = client.getMutationCache();
  const observers = new WeakMap<object, number>();
  mutations.subscribe((event) => {
    const mutation = event.mutation;
    if (!mutation || mutation.meta?.releaseWhenUnused !== true || event.type === 'removed') return;
    if (event.type === 'observerAdded') observers.set(mutation, (observers.get(mutation) ?? 0) + 1);
    else if (event.type === 'observerRemoved')
      observers.set(mutation, Math.max(0, (observers.get(mutation) ?? 0) - 1));
    // Match native optionalRemove: never interrupt pending/scoped writes or an active error consumer.
    if (
      (event.type === 'observerRemoved' || event.type === 'updated') &&
      (observers.get(mutation) ?? 0) === 0 &&
      (mutation.state.status === 'success' || mutation.state.status === 'error')
    ) {
      mutation.destroy();
      mutations.remove(mutation);
    }
  });
  return client;
}

let browserQueryClient: QueryClient | undefined = undefined;
const releases = new WeakMap<QueryClient, Promise<void>>();

export function getQueryClient() {
  if (isServer) {
    return makeQueryClient();
  } else {
    if (!browserQueryClient) browserQueryClient = makeQueryClient();
    return browserQueryClient;
  }
}

export function waitForQueryMutations(client: QueryClient): Promise<void> {
  if (client.isMutating() === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const unsubscribe = client.getMutationCache().subscribe(() => {
      if (client.isMutating() !== 0) return;
      unsubscribe();
      resolve();
    });
  });
}

/**
 * Fence and detach the captured instance now, then clear it after legal consumer/task exit.
 * The caller owns that exit obligation; abort or View count alone does not prove it.
 * Never reacquires a client. Repeated old cleanup cannot detach or clear a newer client.
 */
export function releaseQueryClient(
  expectedClient: QueryClient,
  consumersExited: Promise<void>,
): Promise<void> {
  const pending = releases.get(expectedClient);
  if (pending) return pending;
  if (browserQueryClient === expectedClient) browserQueryClient = undefined;
  // Native mutations are not query-cancellable. Keep their original execution/callback
  // lifecycle until TanStack publishes a terminal state; no second command queue.
  const release = Promise.allSettled([
    consumersExited,
    expectedClient.cancelQueries(),
    waitForQueryMutations(expectedClient),
  ]).then((results) => {
    // Native cache.clear removes membership but leaves Mutation GC timers alive.
    // Consumers and accepted callbacks have exited; release their public timer lifecycle too.
    for (const mutation of expectedClient.getMutationCache().getAll()) mutation.destroy();
    expectedClient.clear();
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }
  });
  releases.set(expectedClient, release);
  return release;
}

/** Share in-flight demand, with explicit retention for owners that cache completed outcomes. */
export function readQueryResource<T>(
  client: QueryClient,
  queryKey: QueryKey,
  load: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  options?: Pick<QueryObserverOptions<T>, 'gcTime' | 'staleTime' | 'meta' | 'networkMode'>,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const observer = new QueryObserver<T>(client, {
      queryKey,
      queryFn: ({ signal: requestSignal }) => load(requestSignal),
      staleTime: 0,
      gcTime: 0,
      retry: false,
      ...options,
    });
    let done = false;
    let unsubscribe = () => observer.destroy();
    const finish = (error: unknown, data?: T) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', abort);
      unsubscribe();
      if (error !== undefined) reject(error);
      else resolve(data!);
    };
    const abort = () => finish(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
    unsubscribe = observer.subscribe((result) => {
      if (result.isSuccess && !result.isFetching) finish(undefined, result.data);
      else if (result.isError && !result.isFetching) finish(result.error);
    });
    if (done) unsubscribe();
    else {
      const current = observer.getCurrentResult();
      if (current.isSuccess && !current.isFetching) finish(undefined, current.data);
      else if (current.isError && !current.isFetching) finish(current.error);
    }
  });
}
