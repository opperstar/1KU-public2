/** VS Code LocalFileSearchWorkerClient: query cancellation reuses the worker; owner exit releases it. */
import { releaseProxy, wrap, type Remote } from 'comlink';
import type {
  KnowledgeSearchMatchExecutor,
  KnowledgeSearchMatchWorkerApi,
} from '@/core/knowledge/search-contract';

export function createKnowledgeSearchMatchWorkerRuntime(
  loadWorkerSource: () => Promise<string>,
): KnowledgeSearchMatchExecutor {
  let worker: Worker | undefined;
  let remote: Remote<KnowledgeSearchMatchWorkerApi> | undefined;
  let url: string | undefined;
  let creation: Promise<void> | undefined;
  let disposed = false;
  let nextQueryId = 0;
  const pending = new Set<(error: unknown) => void>();
  const releaseSourceUrl = () => {
    const sourceUrl = url;
    url = undefined;
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
  };
  const release = (error: unknown) => {
    const active = remote;
    remote = undefined;
    for (const reject of Array.from(pending)) reject(error);
    pending.clear();
    try {
      active?.[releaseProxy]();
    } catch {
      /* Termination below owns release. */
    }
    worker?.terminate();
    worker = undefined;
    releaseSourceUrl();
  };
  const ensure = async () => {
    if (disposed) throw new Error('KNOWLEDGE_SEARCH_MATCH_WORKER_DISPOSED');
    if (remote) return;
    creation ??= (async () => {
      let source = await loadWorkerSource();
      try {
        if (disposed) throw new Error('KNOWLEDGE_SEARCH_MATCH_WORKER_DISPOSED');
        if (!source.trim()) throw new Error('KNOWLEDGE_SEARCH_MATCH_WORKER_SOURCE_EMPTY');
        url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        const current = (worker = new Worker(url, { name: '1ku-search-matches' }));
        remote = wrap<KnowledgeSearchMatchWorkerApi>(current);
        current.addEventListener('error', (event) => {
          if (worker === current)
            release(new Error(event.message || 'KNOWLEDGE_SEARCH_MATCH_WORKER_FAILED'));
        });
        current.addEventListener('messageerror', () => {
          if (worker === current) release(new Error('KNOWLEDGE_SEARCH_MATCH_WORKER_MESSAGE_ERROR'));
        });
      } catch (error) {
        release(error);
        throw error;
      } finally {
        source = '';
      }
    })().finally(() => {
      creation = undefined;
    });
    await creation;
  };
  const call = <T>(
    api: Remote<KnowledgeSearchMatchWorkerApi>,
    operation: (api: Remote<KnowledgeSearchMatchWorkerApi>) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    if (disposed || remote !== api)
      return Promise.reject(new Error('KNOWLEDGE_SEARCH_MATCH_WORKER_DISPOSED'));
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown) => {
        if (settled) return false;
        settled = true;
        pending.delete(fail);
        signal?.removeEventListener('abort', abort);
        if (error !== undefined) reject(error);
        return true;
      };
      const fail = (error: unknown) => {
        finish(error);
      };
      const abort = () => {
        finish(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
      };
      pending.add(fail);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      void operation(api).then((value) => {
        if (finish()) resolve(value);
      }, fail);
    });
  };
  return {
    async startQuery(query, signal, maxResults) {
      const queryId = nextQueryId++;
      let api: Remote<KnowledgeSearchMatchWorkerApi> | undefined;
      let cancellation: Promise<void> | undefined;
      const cancel = (): Promise<void> => {
        if (cancellation) return cancellation;
        signal.removeEventListener('abort', abort);
        return (cancellation =
          api && remote === api
            ? call(api, (current) => current.cancelQuery(queryId))
            : Promise.resolve());
      };
      const abort = () => {
        void cancel().catch(() => undefined);
      };
      signal.addEventListener('abort', abort, { once: true });
      try {
        signal.throwIfAborted();
        await ensure();
        signal.throwIfAborted();
        api = remote;
        if (!api) throw new Error('KNOWLEDGE_SEARCH_MATCH_WORKER_DISPOSED');
        const active = api;
        await call(active, (current) => current.startQuery(queryId, query, maxResults), signal);
        if (remote === active) releaseSourceUrl();
        signal.throwIfAborted();
        return {
          locate: (request) => {
            if (cancellation) return Promise.reject(new Error('KNOWLEDGE_SEARCH_QUERY_CANCELLED'));
            return call(active, (current) => current.locate(queryId, request), signal);
          },
          dispose: cancel,
        };
      } catch (cause) {
        await cancel().catch(() => undefined);
        throw cause;
      }
    },
    async dispose() {
      disposed = true;
      release(new Error('KNOWLEDGE_SEARCH_MATCH_WORKER_DISPOSED'));
      await creation?.catch(() => undefined);
    },
  };
}
