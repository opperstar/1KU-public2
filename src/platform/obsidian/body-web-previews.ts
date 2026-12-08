import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import cacache from 'cacache';
import PQueue from 'p-queue';
import { onlineManager, type QueryClient } from '@tanstack/query-core';
import { ikuKanbanWebUrlKey } from '@/core/1ku-kanban/card-values';
import type { IkuBodyWebPreview } from '@/core/1ku-kanban/card-detail-contract';
import { IKU_KANBAN_QUERY_KEY, type IkuKanbanCoverPhase } from '@/core/1ku-kanban/kanban-contract';
import type { DatabasePort } from '@/core/database/database-port';
import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
import { ownVaultWriteSnapshot } from '@/core/knowledge/native-file-open';
import { readQueryResource } from '@/core/query/query-client';
import type {
  WebPreviewClaim,
  WebPreviewRecord,
  WebPreviewRequest,
  WebPreviewSeed,
} from '@/data/knowledge/web-preview-operation';
import {
  imagePreviewMimeType,
  MEDIA_CACHE_CONTENT_ALGORITHM,
  queueCoverDecode,
  verifyDerivedCacheDigest,
} from '@/sources/media';
import { mediaResourceUrl } from './kanban-attachment-files';

export const WEB_PREVIEW_CONCURRENCY = 3;
const hour = 3_600_000;
const cacheOptions: cacache.put.Options = {
  algorithms: [MEDIA_CACHE_CONTENT_ALGORITHM],
  memoize: false,
};
const revoked = new Error('WEB_PREVIEW_REFERENCE_REVOKED');

type Commit = { record: WebPreviewRecord; revision: number; oldKey: string | null };
type Activity = {
  users: number;
  tail: Promise<unknown>;
  committed: number;
  pending?: Commit | undefined;
};
type Running = {
  claim: WebPreviewClaim;
  controller: AbortController;
  deferred?: 'finish' | 'return' | 'publish' | undefined;
};
type Demand = { priority: number; signal: AbortSignal; job?: Running | undefined };
type PresentedRecord = WebPreviewRecord & { faviconUrl?: string | null };
type Cover = Awaited<ReturnType<typeof import('./kanban-link-preview').fetchKanbanCover>>;

class PreviewCommitDeferred extends Error {}
class PreviewDemandCheckFailed extends Error {}
class PreviewNetworkOffline extends Error {
  constructor() {
    super('KANBAN_PREVIEW_OFFLINE');
  }
}

function statusCode(cause: unknown): number | null {
  for (let error = cause; error instanceof Error; error = error.cause) {
    const match = /^KANBAN_PREVIEW_HTTP_(\d{3})$/u.exec(error.message);
    if (match) return Number(match[1]);
  }
  return null;
}

function unresolvedWrite(cause: unknown) {
  const code = (cause as { code?: string } | null)?.code;
  return (
    code === 'DATABASE_RUNTIME_NOT_READY' ||
    code === 'DATABASE_RUNTIME_CLOSED' ||
    code === 'DATABASE_WORKER_ERROR' ||
    code === 'DATABASE_WORKER_MESSAGE_ERROR' ||
    code === 'DATABASE_OPERATION_ABORTED_AFTER_RECOVERY'
  );
}

function maintenancePaused(cause: unknown) {
  return (cause as { code?: string } | null)?.code === 'DATABASE_RUNTIME_NOT_READY';
}

const fetcher = () => import('./kanban-link-preview');
const resource = (path: string) => mediaResourceUrl({ kind: 'derived', path });

export function createBodyWebPreviews(
  database: DatabasePort,
  cacheDbPath: string,
  cacheRoot: string,
  client: () => QueryClient,
  lifetime: AbortSignal,
  admit: <T>(operation: () => Promise<T>, signal?: AbortSignal) => Promise<T>,
) {
  const queue = new PQueue({ concurrency: WEB_PREVIEW_CONCURRENCY });
  const activities = new Map<string, Activity>();
  const demands = new Map<string, Set<Demand>>();
  const transfers = new Map<string, { promise: Promise<unknown>; keys: Set<string> }>();
  const queued = new Map<string, string>();
  const repairs = new Map<string, Promise<boolean>>();
  const pageListeners = new Map<string, Set<(phase: IkuKanbanCoverPhase) => void>>();
  const imageConsumers = new Map<string, Map<string, number>>();
  const running = new Set<Running>();
  const seeds: WebPreviewSeed[] = [];
  let revision = 0;
  let observed = false;
  let recovered = false;
  let pendingJobs = false;
  let requested = false;
  let drainStopped = false;
  let draining: Promise<void> | undefined;
  let unsubscribe: (() => void) | undefined;
  let offline = new AbortController();

  const request = <T>(operation: WebPreviewRequest) =>
    database.request<T>('webpreviews.operation', { cacheDbPath, request: operation });
  const read = async (key: string) =>
    (await request<WebPreviewRecord[]>({ action: 'read', urls: [key] }))[0];
  const report = (cause: unknown) => {
    if (!lifetime.aborted) runtimeDiagnostics.error('IKU_BODY_WEB_PREVIEW_WORK_FAILED', cause);
  };

  const releaseActivity = (key: string, activity: Activity) => {
    if (!activity.users && !activity.pending && activities.get(key) === activity)
      activities.delete(key);
  };
  const withCacheActivity = async <T>(key: string, work: (activity: Activity) => Promise<T>) => {
    const activity = activities.get(key) ?? { users: 0, tail: Promise.resolve(), committed: 0 };
    activities.set(key, activity);
    activity.users++;
    try {
      return await work(activity);
    } finally {
      activity.users--;
      releaseActivity(key, activity);
    }
  };
  const writeCache = <T>(activity: Activity, work: () => Promise<T>) => {
    const next = activity.tail.then(work);
    activity.tail = next.catch(() => undefined);
    return next;
  };

  const withDemand = async <T>(key: string, demand: Demand, work: () => Promise<T>) => {
    const current = demands.get(key) ?? new Set<Demand>();
    demands.set(key, current);
    current.add(demand);
    try {
      for (const [id, urlKey] of queued) {
        if (urlKey === key || imageConsumers.get(id)?.has(key)) prioritize(id, key);
      }
      return await work();
    } finally {
      current.delete(demand);
      if (!current.size) demands.delete(key);
    }
  };
  const active = (key: string) =>
    [...(demands.get(key) ?? [])].filter(({ signal }) => !signal.aborted);
  const priority = (key: string) => Math.max(0, ...active(key).map((entry) => entry.priority));
  const transferPriority = (id: string, key: string) =>
    Math.max(priority(key), ...Array.from(imageConsumers.get(id)?.keys() ?? [], priority));
  const prioritize = (id: string, key: string) => {
    if (!queued.has(id)) return;
    try {
      queue.setPriority(id, transferPriority(id, key));
    } catch (cause) {
      if (!(cause instanceof ReferenceError)) throw cause;
      queued.delete(id);
    }
  };

  async function checkDemand(key: string) {
    for (const entry of active(key)) {
      if (entry.job && !(await request<boolean>({ action: 'eligible', claim: entry.job.claim })))
        entry.job.controller.abort(revoked);
    }
    return active(key).length > 0;
  }

  const network = <T>(
    key: string,
    id: string,
    signal: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
  ) => {
    const connected = AbortSignal.any([signal, lifetime, offline.signal]);
    connected.throwIfAborted();
    queued.set(id, key);
    const task = queueCoverDecode(
      queue,
      connected,
      () =>
        admit(async () => {
          queued.delete(id);
          if (!onlineManager.isOnline()) throw new PreviewNetworkOffline();
          const consumers = [...(imageConsumers.get(id)?.keys() ?? [key])];
          let needed = false;
          for (const consumer of consumers) {
            try {
              if (await checkDemand(consumer)) needed = true;
            } catch (cause) {
              // Eligibility belongs to the claim, even when the HTTP transfer is shared.
              if (
                !maintenancePaused(cause) ||
                !consumers.some((url) => active(url).some(({ job }) => !job))
              )
                throw new PreviewDemandCheckFailed('WEB_PREVIEW_DEMAND_CHECK_FAILED', { cause });
              needed = true;
            }
          }
          connected.throwIfAborted();
          if (!needed) throw revoked;
          return work(connected);
        }, connected),
      transferPriority(id, key),
      id,
    );
    const transfer = { promise: task, keys: new Set(imageConsumers.get(id)?.keys() ?? [key]) };
    transfers.set(id, transfer);
    const finished = () => {
      if (transfers.get(id) !== transfer) return;
      transfers.delete(id);
      if (queued.get(id) === key) queued.delete(id);
    };
    void task.then(finished, finished);
    return task;
  };
  const transport = (key: string): import('./kanban-link-preview').KanbanPreviewTransport => ({
    async metadata(url, signal, onPhase) {
      onPhase?.('reading');
      const listeners = pageListeners.get(url) ?? new Set();
      if (onPhase) {
        listeners.add(onPhase);
        pageListeners.set(url, listeners);
      }
      try {
        return await readQueryResource(
          client(),
          ['body-web-page-transfer', cacheRoot, url],
          (requestSignal) =>
            network(key, `page:${key}`, requestSignal, async (connected) =>
              (await fetcher()).fetchKanbanMetadata(url, connected, (phase) => {
                if (phase !== 'reading') for (const listener of listeners) listener(phase);
              }),
            ),
          signal,
        );
      } finally {
        if (onPhase) listeners.delete(onPhase);
        if (!listeners.size) pageListeners.delete(url);
      }
    },
    async image(url, signal) {
      const asset = (await fetcher()).previewUrl(url).href;
      const id = `image:${asset}`;
      const consumers = imageConsumers.get(id) ?? new Map();
      imageConsumers.set(id, consumers);
      consumers.set(key, (consumers.get(key) ?? 0) + 1);
      try {
        transfers.get(id)?.keys.add(key);
        prioritize(id, key);
        return await readQueryResource(
          client(),
          ['body-web-image-transfer', cacheRoot, asset],
          (requestSignal) =>
            network(key, id, requestSignal, async (connected) =>
              (await fetcher()).fetchKanbanPreviewImage(asset, connected),
            ),
          signal,
        );
      } finally {
        const count = consumers.get(key)! - 1;
        if (count) consumers.set(key, count);
        else consumers.delete(key);
        if (!consumers.size) imageConsumers.delete(id);
      }
    },
  });

  async function coverInfo(record: WebPreviewRecord) {
    if (!record.coverKey) return;
    const entry = await cacache.get.info(cacheRoot, record.coverKey);
    if (!entry?.integrity.startsWith(`${MEDIA_CACHE_CONTENT_ALGORITHM}-`)) return;
    const info = await stat(entry.path).catch(() => null);
    if (info?.isFile() && info.size > 0) return { entry, info };
  }
  async function readSiteIcon(key: string) {
    const entry = await cacache.get.info(cacheRoot, `site-icon:${key}`);
    if (!entry) return;
    if (!entry.size) return Date.now() - entry.time < hour ? null : undefined;
    const filename: unknown = entry.metadata?.formatFilename;
    if (
      typeof filename !== 'string' ||
      (filename !== 'favicon.ico' && !imagePreviewMimeType(filename))
    )
      return;
    const info = await stat(entry.path).catch(() => null);
    if (info?.isFile() && info.size === entry.size)
      return {
        sourcePath: entry.path,
        formatFilename: filename,
        size: info.size,
        mtimeMs: info.mtimeMs,
      };
  }
  async function display(record: PresentedRecord, foreground?: Demand): Promise<IkuBodyWebPreview> {
    const cover = await coverInfo(record);
    let icon = cover ? null : await readSiteIcon(record.urlKey);
    if (
      foreground &&
      record.crawlStatus === 'success' &&
      !record.coverKey &&
      icon === undefined &&
      onlineManager.isOnline()
    ) {
      foreground.signal.throwIfAborted();
      subscribe();
      const url = record.faviconUrl ?? new URL('/favicon.ico', record.urlKey).href;
      await withDemand(record.urlKey, foreground, () =>
        fillSiteIcon(record.urlKey, url, foreground.signal),
      );
      icon = await readSiteIcon(record.urlKey);
    }
    return {
      urlKey: record.urlKey,
      title: record.title,
      coverFilename: record.coverFilename,
      coverUri: cover ? resource(cover.entry.path) : null,
      ...(record.crawlStatus === 'failure' ? { failed: true } : {}),
      ...(icon?.formatFilename === 'favicon.ico'
        ? { siteIconUri: resource(icon.sourcePath) }
        : icon
          ? { siteIconSourceUri: resource(icon.sourcePath) }
          : {}),
    };
  }
  async function publish(record: PresentedRecord, foreground?: Demand) {
    const view = await display(record, foreground);
    if (!lifetime.aborted)
      client().setQueriesData<IkuBodyWebPreview>(
        {
          queryKey: [...IKU_KANBAN_QUERY_KEY, 'web-preview'],
          predicate: (query) =>
            query.queryKey[3] === 'meta' &&
            query.queryKey[4] === record.urlKey &&
            query.getObserversCount() > 0,
        },
        view,
      );
    return view;
  }
  const retire = async (key: string | null | undefined) => {
    if (key) await cacache.rm.entry(cacheRoot, key).catch(report);
  };
  const complete = (record: WebPreviewRecord) =>
    record.crawlStatus === 'failure' || !record.coverKey || coverInfo(record).then(Boolean);

  async function retireCandidate(candidate: Commit) {
    const { coverKey, urlKey } = candidate.record;
    if (!coverKey || coverKey === candidate.oldKey) return;
    try {
      if ((await read(urlKey))?.coverKey !== coverKey) await retire(coverKey);
    } catch (cause) {
      if (!unresolvedWrite(cause)) report(cause);
    }
  }

  async function commit(activity: Activity, candidate: Commit) {
    const { record } = candidate;
    const current = await read(record.urlKey);
    if (activity.committed > candidate.revision) {
      if (record.coverKey !== current?.coverKey && record.coverKey !== candidate.oldKey)
        await retire(record.coverKey);
      if (!current) throw new Error('WEB_PREVIEW_COMMITTED_RESULT_MISSING');
      return current;
    }
    if (
      !record.coverKey ||
      record.coverKey === candidate.oldKey ||
      current?.coverKey !== record.coverKey
    ) {
      await request<void>({ action: 'publish', record });
      if (current?.coverKey && current.coverKey !== record.coverKey) await retire(current.coverKey);
    }
    activity.committed = candidate.revision;
    return record;
  }

  const related = (key: string) => active(key).flatMap(({ job }) => (job ? [job] : []));

  async function persist(
    key: string,
    activity: Activity,
    started: number,
    known: WebPreviewRecord | undefined,
    result: { title: string | null; cover: Cover | null; error?: unknown },
    signal: AbortSignal,
  ) {
    return writeCache(activity, async () => {
      signal.throwIfAborted();
      if (!active(key).length) throw revoked;
      if (activity.committed > started) return (await read(key))!;
      const previous = known && (await coverInfo(known));
      const coverKey = result.cover ? `cover:${randomUUID()}` : previous ? known!.coverKey : null;
      const record: WebPreviewRecord = {
        urlKey: key,
        title: result.title ?? known?.title ?? null,
        crawlStatus: result.error ? 'failure' : 'success',
        statusCode: statusCode(result.error),
        coverFilename: result.cover?.filename ?? (previous ? known!.coverFilename : null),
        coverKey,
        checkedAt: Date.now(),
      };
      if (result.cover) await cacache.put(cacheRoot, coverKey!, result.cover.bytes, cacheOptions);
      const candidate = { record, revision: started, oldKey: known?.coverKey ?? null };
      let committed;
      try {
        signal.throwIfAborted();
        if (!(await checkDemand(key))) throw revoked;
        committed = await commit(activity, candidate);
      } catch (cause) {
        const waiting = related(key);
        if (unresolvedWrite(cause) && waiting.length) {
          const parked = activity.pending;
          if (!parked || parked.revision <= started) {
            activity.pending = candidate;
            if (parked) await retireCandidate(parked);
          } else {
            await retireCandidate(candidate);
          }
          for (const job of waiting) job.deferred = 'publish';
          throw new PreviewCommitDeferred();
        }
        if (!unresolvedWrite(cause) && result.cover) await retire(coverKey);
        throw cause;
      }
      await publish(committed).catch(report);
      return committed;
    });
  }

  async function fillSiteIcon(key: string, url: string, signal: AbortSignal) {
    await readQueryResource(
      client(),
      ['site-icon', cacheRoot, key],
      (requestSignal) =>
        network(key, `icon:${key}`, requestSignal, async (connected) => {
          if ((await readSiteIcon(key)) !== undefined) return null;
          try {
            const icon = await (await fetcher()).fetchKanbanSiteIcon(url, connected);
            connected.throwIfAborted();
            await cacache.put(cacheRoot, `site-icon:${key}`, icon?.bytes ?? Buffer.alloc(0), {
              ...cacheOptions,
              metadata: { formatFilename: icon?.formatFilename },
            });
          } catch (cause) {
            connected.throwIfAborted();
            if (statusCode(cause) === 404 || statusCode(cause) === 410)
              await cacache.put(cacheRoot, `site-icon:${key}`, Buffer.alloc(0), cacheOptions);
          }
          return null;
        }),
      signal,
    );
  }

  async function resolvePreview(
    url: string,
    demand: Demand,
    refresh = false,
  ): Promise<PresentedRecord | undefined> {
    const key = ikuKanbanWebUrlKey(url);
    const known = await read(key);
    demand.signal.throwIfAborted();
    if (!refresh && known && !activities.get(key)?.pending && (await complete(known))) return known;
    if (!onlineManager.isOnline()) return;
    subscribe();
    return withDemand(key, demand, () =>
      readQueryResource(
        client(),
        [refresh ? 'body-web-preview-explicit' : 'body-web-preview', cacheRoot, key],
        (signal) =>
          admit(
            () =>
              withCacheActivity(key, async (activity) => {
                const connected = AbortSignal.any([signal, lifetime, offline.signal]);
                if (activity.pending) {
                  for (const job of related(key)) job.deferred = 'publish';
                  const stored = await flushActivity(key, activity);
                  if (stored && !refresh) return stored;
                }
                const latest = await read(key);
                if (!refresh && latest && (await complete(latest))) return latest;
                const started = ++revision;
                const fetch = await fetcher();
                let result: Awaited<ReturnType<typeof fetch.fetchKanbanLinkPreview>>;
                try {
                  result = await fetch.fetchKanbanLinkPreview(key, connected, transport(key));
                  if (result.imageError instanceof PreviewDemandCheckFailed)
                    throw result.imageError;
                } catch (cause) {
                  connected.throwIfAborted();
                  if (cause instanceof PreviewDemandCheckFailed) throw cause.cause;
                  if (
                    cause === revoked ||
                    cause instanceof PreviewNetworkOffline ||
                    unresolvedWrite(cause)
                  )
                    throw cause;
                  result = { title: null, cover: null, imageError: cause, faviconUrl: null };
                }
                const record = await persist(
                  key,
                  activity,
                  started,
                  latest,
                  {
                    title: result.title,
                    cover: result.cover,
                    error: result.imageError,
                  },
                  connected,
                );
                return { ...record, faviconUrl: result.faviconUrl };
              }),
            signal,
          ),
        demand.signal,
      ),
    );
  }

  async function settle(job: Running, action: 'finish' | 'return') {
    try {
      await request({ action, claim: job.claim });
      job.deferred = undefined;
      running.delete(job);
      if (action === 'return') pendingJobs = true;
    } catch (cause) {
      job.deferred = action;
      stopDrain();
      if (!unresolvedWrite(cause)) report(cause);
    }
  }
  function stopDrain() {
    drainStopped = true;
    requested = false;
  }
  async function consume(job: Running) {
    const disconnected = offline.signal;
    const signal = AbortSignal.any([job.controller.signal, lifetime, disconnected]);
    let action: 'finish' | 'return' = 'return';
    try {
      if (!(await request<boolean>({ action: 'eligible', claim: job.claim }))) action = 'finish';
      else if (await resolvePreview(job.claim.url, { signal, priority: 0, job })) action = 'finish';
    } catch (cause) {
      if (job.deferred === 'publish') return;
      if (job.controller.signal.reason === revoked || cause === revoked) action = 'finish';
      else if (!signal.aborted && !(cause instanceof PreviewNetworkOffline)) {
        stopDrain();
        if (!unresolvedWrite(cause)) report(cause);
      }
    }
    if (signal.aborted && (disconnected.aborted || lifetime.aborted))
      await Promise.allSettled(
        [...transfers.values()]
          .filter(({ keys }) => keys.has(job.claim.urlKey))
          .map(({ promise }) => promise),
      );
    await settle(job, action);
  }
  async function flushActivity(key: string, activity: Activity) {
    try {
      return await writeCache(activity, async () => {
        lifetime.throwIfAborted();
        const candidate = activity.pending;
        if (!candidate) return;
        const jobs = [...running].filter(
          (job) => job.claim.urlKey === key && job.deferred === 'publish',
        );
        let record: WebPreviewRecord | undefined;
        try {
          let needed = active(key).some(({ job }) => !job);
          for (const job of jobs)
            if (await request<boolean>({ action: 'eligible', claim: job.claim })) needed = true;
          if (needed) record = await commit(activity, candidate);
          else await retireCandidate(candidate);
        } catch (cause) {
          if (unresolvedWrite(cause) || lifetime.aborted) throw cause;
          stopDrain();
          await retireCandidate(candidate);
          activity.pending = undefined;
          for (const job of jobs) await settle(job, 'return');
          throw cause;
        }
        activity.pending = undefined;
        if (record) await publish(record).catch(report);
        for (const job of jobs) await settle(job, 'finish');
        return record;
      });
    } finally {
      releaseActivity(key, activity);
    }
  }
  async function flush() {
    for (const [key, activity] of activities) {
      if (drainStopped) return;
      if (activity.pending) await flushActivity(key, activity);
    }
    for (const job of running) {
      if (drainStopped) return;
      if (job.deferred && job.deferred !== 'publish') await settle(job, job.deferred);
    }
  }
  let after: { kind: string; ordinal: number } | undefined;
  async function drain() {
    do {
      requested = false;
      lifetime.throwIfAborted();
      if (!recovered) {
        pendingJobs = await request<boolean>({ action: 'recover' });
        if (pendingJobs) subscribe();
        recovered = true;
      }
      await flush();
      while (seeds.length) {
        if (drainStopped) break;
        lifetime.throwIfAborted();
        after = await request<typeof after>({
          action: 'enqueue',
          item: seeds[0]!,
          ...(after && { after }),
        });
        pendingJobs = true;
        if (!after) seeds.shift();
      }
      while (
        pendingJobs &&
        !lifetime.aborted &&
        onlineManager.isOnline() &&
        running.size < WEB_PREVIEW_CONCURRENCY &&
        ![...running].some(({ deferred }) => deferred) &&
        queue.pending + queue.size < WEB_PREVIEW_CONCURRENCY
      ) {
        if (drainStopped) break;
        const claim = await request<WebPreviewClaim | 'skipped' | null>({
          action: 'claim',
          allocationId: randomUUID(),
        });
        if (!claim) {
          if (!drainStopped) pendingJobs = false;
          break;
        }
        if (claim === 'skipped') continue;
        const job = { claim, controller: new AbortController() };
        running.add(job);
        if (lifetime.aborted || drainStopped) {
          await settle(job, 'return');
          break;
        }
        const work = admit(() => consume(job), lifetime);
        void work.then(() => {
          if (!running.has(job)) wake();
        }, report);
      }
    } while (requested && !lifetime.aborted && !drainStopped);
  }
  function wake() {
    if (lifetime.aborted || !observed || drainStopped) return;
    requested = true;
    if (draining) return;
    const work = admit(drain, lifetime);
    draining = work;
    void work.then(
      () => {
        draining = undefined;
        if (requested) wake();
      },
      (cause) => {
        draining = undefined;
        stopDrain();
        if (!unresolvedWrite(cause)) report(cause);
      },
    );
  }
  function subscribe() {
    if (unsubscribe || lifetime.aborted) return;
    if (!onlineManager.isOnline()) offline.abort(new PreviewNetworkOffline());
    unsubscribe = onlineManager.subscribe((online) => {
      if (!online) offline.abort(new PreviewNetworkOffline());
      else {
        offline = new AbortController();
        drainStopped = false;
        wake();
      }
    });
    queue.on('next', wake);
  }

  lifetime.addEventListener(
    'abort',
    () => {
      unsubscribe?.();
      queue.off('next', wake);
      offline.abort(lifetime.reason);
      seeds.length = 0;
      for (const job of running) if (job.deferred) running.delete(job);
      for (const [key, activity] of activities) {
        activity.pending = undefined;
        releaseActivity(key, activity);
      }
    },
    { once: true },
  );

  return {
    observe() {
      if (observed) return;
      observed = true;
      wake();
    },
    enqueue(items: readonly WebPreviewSeed[]) {
      if (lifetime.aborted || !items.length) return;
      subscribe();
      seeds.push(...items);
      drainStopped = false;
      wake();
    },
    async readTitle(url: string) {
      return (await read(ikuKanbanWebUrlKey(url)))?.title ?? null;
    },
    async refresh(url: string, signal: AbortSignal) {
      const demand = AbortSignal.any([signal, lifetime]);
      if (!onlineManager.isOnline()) return;
      try {
        const foreground = { signal: demand, priority: 2 };
        const record = await resolvePreview(url, foreground, true);
        if (record) await publish(record, foreground);
      } catch (cause) {
        if (
          !(cause instanceof PreviewNetworkOffline) &&
          !(cause instanceof PreviewCommitDeferred) &&
          !maintenancePaused(cause)
        )
          throw cause;
      }
    },
    async fetchCover(
      url: string,
      signal: AbortSignal,
      onPhase?: (phase: IkuKanbanCoverPhase) => void,
    ) {
      const key = ikuKanbanWebUrlKey(url);
      const combined = AbortSignal.any([signal, lifetime]);
      if (!onlineManager.isOnline()) throw new PreviewNetworkOffline();
      subscribe();
      return withDemand(key, { priority: 2, signal: combined }, () =>
        readQueryResource(
          client(),
          ['body-web-preview-explicit', cacheRoot, key, 'cover'],
          (requestSignal) =>
            admit(
              () =>
                withCacheActivity(key, async (activity) => {
                  const connected = AbortSignal.any([requestSignal, lifetime, offline.signal]);
                  const known = await read(key);
                  const started = ++revision;
                  const cover = await (
                    await fetcher()
                  ).fetchKanbanCover(key, connected, onPhase, transport(key));
                  await persist(
                    key,
                    activity,
                    started,
                    known,
                    { title: cover.sourceTitle, cover },
                    connected,
                  );
                  return cover;
                }),
              requestSignal,
            ),
          combined,
        ),
      );
    },
    async prepare(
      urls: readonly string[],
      show: (preview: IkuBodyWebPreview) => void | Promise<void>,
      signal: AbortSignal,
      background = false,
      visibleUrls?: ReadonlyMap<string, AbortSignal>,
      onImage?: (preview: IkuBodyWebPreview, path: string) => void | Promise<void>,
    ) {
      const batch = new AbortController();
      const combined = AbortSignal.any([signal, lifetime, batch.signal]);
      const remaining = urls.values();
      try {
        await Promise.all(
          Array.from({ length: Math.min(urls.length, WEB_PREVIEW_CONCURRENCY) }, async () => {
            for (const url of remaining) {
              combined.throwIfAborted();
              const key = ikuKanbanWebUrlKey(url);
              const visible = visibleUrls?.get(key);
              const demand = visible ? AbortSignal.any([combined, visible]) : combined;
              if (demand.aborted) continue;
              try {
                const demandRequest = { signal: demand, priority: background ? 0 : 1 };
                const record =
                  !background && !onlineManager.isOnline()
                    ? await read(key)
                    : await resolvePreview(url, demandRequest);
                if (!record || demand.aborted) continue;
                const view = await display(record, background ? undefined : demandRequest);
                demand.throwIfAborted();
                const cover = onImage && (await coverInfo(record));
                if (!demand.aborted) await (cover ? onImage!(view, cover.entry.path) : show(view));
              } catch (cause) {
                if (
                  combined.aborted ||
                  (!demand.aborted &&
                    !(cause instanceof PreviewCommitDeferred) &&
                    !(cause instanceof PreviewNetworkOffline) &&
                    !unresolvedWrite(cause))
                )
                  throw cause;
              }
            }
          }),
        );
      } finally {
        batch.abort();
      }
    },
    async readCoverSource(
      urlKey: string,
      coverUri: string,
      signal: AbortSignal,
      kind?: 'site-icon',
    ) {
      const key = ikuKanbanWebUrlKey(urlKey);
      const demand = AbortSignal.any([signal, lifetime]);
      if (kind === 'site-icon') {
        const icon = await readSiteIcon(key);
        demand.throwIfAborted();
        return icon &&
          imagePreviewMimeType(icon.formatFilename) &&
          resource(icon.sourcePath) === coverUri
          ? icon
          : null;
      }
      const record = await read(key);
      const cover = record && (await coverInfo(record));
      demand.throwIfAborted();
      return cover && record?.coverFilename && resource(cover.entry.path) === coverUri
        ? {
            sourcePath: cover.entry.path,
            size: cover.info.size,
            mtimeMs: cover.info.mtimeMs,
            formatFilename: record.coverFilename,
          }
        : null;
    },
    async repair(url: string, failedUri: string, signal: AbortSignal) {
      const key = ikuKanbanWebUrlKey(url);
      const combined = AbortSignal.any([signal, lifetime]);
      return admit(async () => {
        const record = await read(key);
        if (record?.crawlStatus !== 'success' || !record.coverKey || !onlineManager.isOnline())
          return false;
        const entry = await cacache.get.info(cacheRoot, record.coverKey);
        if (entry && resource(entry.path) !== failedUri) return false;
        const identity = entry?.integrity ?? record.coverKey;
        const previous = repairs.get(identity);
        const work = (previous ?? Promise.resolve(false))
          .catch(() => false)
          .then(async (restored) => {
            combined.throwIfAborted();
            const current = await read(key);
            if (current?.crawlStatus !== 'success') return false;
            if (current.coverKey !== record.coverKey) {
              const currentCover = restored && (await coverInfo(current));
              return !!currentCover && resource(currentCover.entry.path) === failedUri;
            }
            if (entry) {
              try {
                await verifyDerivedCacheDigest(entry, undefined, combined);
                return restored;
              } catch (cause) {
                combined.throwIfAborted();
                const code = (cause as NodeJS.ErrnoException).code;
                if (code === 'EINTEGRITY') await cacache.rm.content(cacheRoot, entry.integrity);
                else if (code !== 'ENOENT') throw cause;
              }
            }
            const updated = await resolvePreview(url, { signal: combined, priority: 1 });
            const repaired = updated && (await coverInfo(updated));
            if (repaired && resource(repaired.entry.path) === failedUri) {
              void client().invalidateQueries(
                {
                  queryKey: [...IKU_KANBAN_QUERY_KEY, 'web-preview'],
                  predicate: (query) =>
                    query.queryKey[3] !== 'meta' &&
                    query.queryKey[4] === failedUri &&
                    !(query.queryKey[7] as { kind?: string } | undefined)?.kind,
                },
                { cancelRefetch: false },
              );
              return true;
            }
            return false;
          });
        repairs.set(identity, work);
        try {
          return await work;
        } finally {
          if (repairs.get(identity) === work) repairs.delete(identity);
        }
      }, combined);
    },
    async get(url: string, signal: AbortSignal, manual = false, cachedOnly = false) {
      const demand = AbortSignal.any([signal, lifetime]);
      const key = ikuKanbanWebUrlKey(url);
      const record = cachedOnly
        ? await read(key)
        : ((await resolvePreview(url, { signal: demand, priority: manual ? 2 : 1 })) ??
          (await read(key)));
      const cover = record && (await coverInfo(record));
      const bytes =
        cover && (await readFile(cover.entry.path, { signal: demand }).catch(() => null));
      demand.throwIfAborted();
      return {
        title: record?.title ?? null,
        cover:
          bytes && record?.coverFilename
            ? {
                bytes: ownVaultWriteSnapshot(bytes),
                filename: record.coverFilename,
                mime: imagePreviewMimeType(record.coverFilename) ?? null,
                sourceUrl: key,
                sourceTitle: record.title,
              }
            : null,
      };
    },
  };
}
