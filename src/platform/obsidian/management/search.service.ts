import { OnEvent } from '@/app/runtime/management/decorators';
import {
  createKnowledgeSearchRuntime,
  type KnowledgeSearchRuntime,
} from '@/app/wiring/knowledge-search-runtime';
import type {
  KnowledgeSearchCommittedMarkdownReader,
  KnowledgeSearchRepository,
} from '@/core/knowledge/search-contract';
import { createKnowledgeSearchMatchWorkerRuntime } from '../knowledge-search-match-worker-runtime';
import { DatabaseService } from './database.service';
import * as diagnostics from '@/core/diagnostics/runtime-diagnostics';

/** Nest owns service admission/exit; the existing VS Code runtime owns queries and its lazy Worker.
 * Source's beforeWriterLeaseRelease calls close after its committed handoffs have drained.
 */
export class SearchService implements KnowledgeSearchRepository {
  private readonly stopping = new AbortController();
  private readonly signal: AbortSignal;
  private opening: Promise<KnowledgeSearchRuntime> | undefined;
  private runtime: KnowledgeSearchRuntime | undefined;
  private closing: Promise<void> | undefined;
  private quiescence: Promise<void> | undefined;
  private readonly onAbort = () => {
    void this.quiesce().catch((cause) => diagnostics.error('IKU_SEARCH_QUIESCE_FAILED', cause));
  };

  constructor(
    private readonly database: DatabaseService,
    private readonly reader: KnowledgeSearchCommittedMarkdownReader,
    private readonly parentSignal: AbortSignal,
  ) {
    this.signal = AbortSignal.any([parentSignal, this.stopping.signal]);
    parentSignal.addEventListener('abort', this.onAbort, { once: true });
    if (parentSignal.aborted) this.onAbort();
  }

  private getRuntime(): Promise<KnowledgeSearchRuntime> {
    this.signal.throwIfAborted();
    return (this.opening ??= (async () => {
      const main = await this.database.getReady();
      this.signal.throwIfAborted();
      if (!main) throw new Error('PRODUCT_SOURCE_RUNTIME_UNAVAILABLE');
      return (this.runtime = createKnowledgeSearchRuntime({
        product: main.product,
        committedMarkdown: this.reader,
        matchExecutor: createKnowledgeSearchMatchWorkerRuntime(
          IKU_READ_KNOWLEDGE_SEARCH_MATCH_WORKER_SOURCE,
        ),
      }));
    })());
  }

  readonly search: KnowledgeSearchRepository['search'] = async (request, signal, progress) => {
    signal?.throwIfAborted();
    const runtime = await this.getRuntime();
    return runtime.repository.search(
      request,
      AbortSignal.any([this.signal, ...(signal ? [signal] : [])]),
      progress,
    );
  };

  readonly suggest: KnowledgeSearchRepository['suggest'] = async (request) =>
    (await this.getRuntime()).repository.suggest(request);

  quiesce(): Promise<void> {
    if (this.quiescence) return this.quiescence;
    this.stopping.abort();
    return (this.quiescence = (async () => {
      await this.opening?.catch(() => undefined);
      await this.runtime?.quiesce();
    })());
  }

  close(): Promise<void> {
    return (this.closing ??= (async () => {
      const settled = await Promise.allSettled([this.quiesce()]);
      try {
        await this.runtime?.dispose();
      } finally {
        this.parentSignal.removeEventListener('abort', this.onAbort);
        this.runtime = undefined;
        this.opening = undefined;
      }
      if (settled[0]?.status === 'rejected') throw settled[0].reason;
    })());
  }
}

OnEvent({ name: 'AppShutdown' })(
  SearchService.prototype,
  'quiesce',
  Object.getOwnPropertyDescriptor(SearchService.prototype, 'quiesce')!,
);
