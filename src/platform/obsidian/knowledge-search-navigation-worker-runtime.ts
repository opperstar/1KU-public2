/**
 * OWNER CONTRACT — lifecycle and mature RPC transport for the single embedded Navigation Worker.
 * Owns: demand source acquisition, Blob URL, session replacement, termination, and loss notification.
 * Does not own: Search semantics, Frizbee configuration, scheduling, readiness, or Product truth.
 * Extension: use loadWorkerSource; consumers must not retain expanded text or create a second Worker.
 */
import { releaseProxy, wrap, type Remote } from 'comlink';
import {
  type KnowledgeSearchNavigationFeedRow,
  type KnowledgeSearchNavigationMatchHandle,
  type KnowledgeSearchNavigationMembershipPage,
  type KnowledgeSearchNavigationRankWindow,
  type KnowledgeSearchNavigationWorkerApi,
  type KnowledgeSearchNavigationWorkerClient,
} from '@/data/knowledge/search/frizbee-navigation-provider';

export function createKnowledgeSearchNavigationWorkerRuntime(options: {
  readonly loadWorkerSource: () => Promise<string>;
}): KnowledgeSearchNavigationWorkerClient {
  const lossListeners = new Set<() => void>();
  let worker: Worker | null = null;
  let remote: Remote<KnowledgeSearchNavigationWorkerApi> | null = null;
  let workerUrl: string | null = null;
  let sessionError: Error | null = null;
  const sessionRequests = new Set<(error: Error) => void>();
  let disposed = false;
  let closing = false;
  let creation: Promise<Remote<KnowledgeSearchNavigationWorkerApi>> | null = null;
  let disposal: Promise<void> | null = null;

  const releaseSession = (error?: Error) => {
    if (error) {
      sessionError = error;
      for (const reject of sessionRequests) reject(error);
    }
    sessionRequests.clear();
    if (remote) {
      try {
        remote[releaseProxy]();
      } catch {
        // Worker termination below is authoritative.
      }
    }
    worker?.terminate();
    if (workerUrl) URL.revokeObjectURL(workerUrl);
    worker = null;
    remote = null;
    workerUrl = null;
  };

  const failSession = (activeWorker: Worker, message: string) => {
    if (worker !== activeWorker || disposed) return;
    releaseSession(new Error(message));
    for (const listener of lossListeners) listener();
  };

  const acquireUrl = async (): Promise<string> => {
    let source = await options.loadWorkerSource();
    try {
      if (closing || disposed) throw new Error('KNOWLEDGE_SEARCH_NAVIGATION_WORKER_DISPOSED');
      if (!source.trim()) throw new Error('KNOWLEDGE_SEARCH_NAVIGATION_WORKER_SOURCE_EMPTY');
      return URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
    } finally {
      source = '';
    }
  };

  const ensureRemote = async (): Promise<Remote<KnowledgeSearchNavigationWorkerApi>> => {
    if (closing || disposed) throw new Error('KNOWLEDGE_SEARCH_NAVIGATION_WORKER_DISPOSED');
    if (remote) return remote;
    if (creation) return creation;
    const attempt = (async () => {
      const url = await acquireUrl();
      if (closing || disposed) {
        URL.revokeObjectURL(url);
        throw new Error('KNOWLEDGE_SEARCH_NAVIGATION_WORKER_DISPOSED');
      }
      workerUrl = url;
      let nextWorker: Worker;
      try {
        nextWorker = new Worker(url, { name: '1ku-knowledge-search-navigation' });
      } catch (cause) {
        URL.revokeObjectURL(url);
        workerUrl = null;
        throw cause;
      }
      worker = nextWorker;
      remote = wrap<KnowledgeSearchNavigationWorkerApi>(nextWorker);
      sessionError = null;
      nextWorker.addEventListener('error', (event) => failSession(nextWorker, event.message));
      nextWorker.addEventListener('messageerror', () =>
        failSession(nextWorker, 'KNOWLEDGE_SEARCH_NAVIGATION_WORKER_MESSAGE_ERROR'),
      );
      return remote;
    })();
    creation = attempt;
    try {
      return await attempt;
    } finally {
      if (creation === attempt) creation = null;
    }
  };

  const withSession = <T>(operation: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      // Match the existing RPC lifetime: forget each waiter as soon as its request settles.
      if (sessionError) reject(sessionError);
      else sessionRequests.add(reject);
      void operation.then(
        (value) => {
          sessionRequests.delete(reject);
          resolve(value);
        },
        (cause) => {
          sessionRequests.delete(reject);
          reject(cause);
        },
      );
    });

  const invoke = async <T>(
    operation: (api: Remote<KnowledgeSearchNavigationWorkerApi>) => Promise<T>,
    onRequestPosted?: () => void,
  ) => {
    const api = await ensureRemote();
    if (closing || disposed) throw new Error('KNOWLEDGE_SEARCH_NAVIGATION_WORKER_DISPOSED');
    const result = operation(api);
    onRequestPosted?.();
    return withSession(result);
  };

  return {
    onSessionLoss(listener) {
      lossListeners.add(listener);
      return () => lossListeners.delete(listener);
    },
    initialize: () => invoke((api) => api.initialize()),
    beginRebuild: () => invoke((api) => api.beginRebuild()),
    appendRebuildPage: (rows: readonly KnowledgeSearchNavigationFeedRow[]) =>
      invoke((api) => api.appendRebuildPage(rows)),
    commitRebuild: () => invoke((api) => api.commitRebuild()),
    abortRebuild: () => (remote ? invoke((api) => api.abortRebuild()) : Promise.resolve()),
    beginMatch: (input, onRequestPosted) =>
      invoke<KnowledgeSearchNavigationMatchHandle>((api) => api.beginMatch(input), onRequestPosted),
    readMembershipPage: (matchId, afterIndex, limit) =>
      invoke<KnowledgeSearchNavigationMembershipPage>((api) =>
        api.readMembershipPage(matchId, afterIndex, limit),
      ),
    readRankWindow: (matchId, rankKind, start, limit, includeTitle) =>
      invoke<KnowledgeSearchNavigationRankWindow>((api) =>
        api.readRankWindow(matchId, rankKind, start, limit, includeTitle),
      ),
    releaseMatch: (matchId) =>
      remote ? invoke((api) => api.releaseMatch(matchId)) : Promise.resolve(),
    dispose() {
      if (disposal) return disposal;
      closing = true;
      disposal = (async () => {
        try {
          await creation?.catch(() => undefined);
          if (remote) {
            const result = remote.dispose();
            await withSession(result);
          }
        } finally {
          disposed = true;
          releaseSession();
          lossListeners.clear();
        }
      })();
      return disposal;
    },
  };
}
