/**
 * OWNER CONTRACT — one global SearchService and its E04 worker lifetime.
 * Main supplies authorized files; query execution never initializes or waits for an FTS index.
 */
import type {
  KnowledgeSearchRepository,
  KnowledgeSearchMatchExecutor,
  KnowledgeSearchCommittedMarkdownReader,
} from '@/core/knowledge/search-contract';
import type { ProductWorkerBridge } from '@/data/knowledge/product-worker-bridge';
import { createKnowledgeSearchRepository } from '@/data/knowledge/search/knowledge-search-repository';
import { SearchService } from './knowledge-search/searchService';

export type KnowledgeSearchBackgroundAdmissionResult = 'ELIGIBLE' | 'DEFERRED';

export interface KnowledgeSearchHostSchedulingCapabilities {
  /** REGULAR_BACKUP subscribes to native five-minute idle transitions until cancelled;
   * other purposes are one-shot admissions. The DB owns the 24-hour backup interval. */
  scheduleBackgroundAdmission(
    request: {
      readonly delayMs: number;
      readonly yieldIfActive?: boolean;
      readonly purpose: 'SOURCE_CONTENT' | 'C01_MAINTENANCE' | 'INITIALIZATION' | 'REGULAR_BACKUP';
    },
    onResult: (result: KnowledgeSearchBackgroundAdmissionResult) => void,
  ): () => void;
}

export interface KnowledgeSearchRuntime {
  readonly repository: KnowledgeSearchRepository;
  quiesce(): Promise<void>;
  dispose(): Promise<void>;
}

export function createKnowledgeSearchRuntime(options: {
  readonly product: Pick<ProductWorkerBridge, 'readTextFiles'> &
    Partial<Pick<ProductWorkerBridge, 'searchMediaLocationHits'>>;
  readonly committedMarkdown: KnowledgeSearchCommittedMarkdownReader;
  readonly matchExecutor: KnowledgeSearchMatchExecutor;
}): KnowledgeSearchRuntime {
  const provider = createKnowledgeSearchRepository({
    projections: options.product,
    committedMarkdown: options.committedMarkdown,
    ...(options.product.searchMediaLocationHits
      ? { searchMediaLocationHits: options.product.searchMediaLocationHits.bind(options.product) }
      : {}),
  });
  const service = new SearchService(provider, options.matchExecutor);
  const cancellation = new AbortController();
  const accepted = new Set<Promise<unknown>>();
  let quiescence: Promise<void> | undefined;
  const quiesce = () => {
    cancellation.abort();
    return (quiescence ??= (async () => {
      const [executor] = await Promise.allSettled([
        Promise.resolve().then(() => options.matchExecutor.dispose()),
        ...accepted,
      ]);
      if (executor?.status === 'rejected') throw executor.reason;
    })());
  };
  return {
    repository: {
      search(request, signal, progress) {
        if (cancellation.signal.aborted)
          return Promise.reject(new Error('KNOWLEDGE_SEARCH_RUNTIME_DISPOSED'));
        const work = service.search(
          request,
          AbortSignal.any([cancellation.signal, ...(signal ? [signal] : [])]),
          progress,
        );
        accepted.add(work);
        const settled = () => accepted.delete(work);
        void work.then(settled, settled);
        return work;
      },
      suggest: service.suggest,
    },
    quiesce,
    dispose: quiesce,
  };
}
