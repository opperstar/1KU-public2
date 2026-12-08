import type { ProductSourceAcquisitionOutcome } from '@/data/knowledge/product-source-admission';
import type { ExternalSourceTraversalResult } from '@/sources/local';

/** Small existing fixtures may collect pages; production consumers must commit each page. */
export async function collectAcquisition(
  pages: AsyncIterable<ProductSourceAcquisitionOutcome>,
): Promise<ProductSourceAcquisitionOutcome> {
  let result: ProductSourceAcquisitionOutcome | undefined;
  for await (const page of pages) {
    if (page.status === 'stale') return page;
    const previous = result?.status === 'candidate' ? result.candidate : undefined;
    result = {
      ...page,
      candidate: {
        ...page.candidate,
        items: [...(previous?.items ?? []), ...page.candidate.items],
        confirmedAbsentLocatorKeys: [
          ...(previous?.confirmedAbsentLocatorKeys ?? []),
          ...(page.candidate.confirmedAbsentLocatorKeys ?? []),
        ],
      },
    };
  }
  if (!result) throw new Error('TEST_ACQUISITION_PAGE_REQUIRED');
  return result;
}

export async function collectTraversal(pages: AsyncIterable<ExternalSourceTraversalResult>) {
  let result: ExternalSourceTraversalResult | undefined;
  for await (const page of pages) {
    if (page.status === 'incomplete') return page;
    result = {
      ...page,
      entries: [
        ...(result && result.status !== 'incomplete' ? result.entries : []),
        ...page.entries,
      ],
    };
  }
  if (!result) throw new Error('TEST_TRAVERSAL_PAGE_REQUIRED');
  if (result.status === 'partial') throw new Error('TEST_TRAVERSAL_TERMINAL_REQUIRED');
  return result;
}
