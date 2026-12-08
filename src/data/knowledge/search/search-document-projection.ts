/**
 * OWNER CONTRACT — read-only Product/D02 -> SearchDocumentProjection builder.
 * Owns: bounded Search projection row/page/reader contracts and deterministic title/body projection from canonical Product facts plus a committed D02 projection.
 * Does not own: Product/Markdown parsing, Product reads/writes, Search membership/currentness, ZB calls, Host I/O, or UI.
 */
import type { MarkdownProjection, MarkdownSourceRange } from '@/core/markdown/markdown-contract';
import type { MarkdownBodyRanges } from '@/core/markdown';
import type { ItemId } from '@/core/items/item-id';
import type { KnowledgeSourceBindingSnapshot } from '@/core/knowledge/materialization-contract';
import type { SourceId } from '@/core/knowledge/product-model';
import type { RelativeLocatorKey } from '@/core/sources/relative-locator-key';
import type { KnowledgeItemReference } from '@/core/knowledge/knowledge-item-reference';
import type { SearchDocumentProjection } from '@/core/knowledge/search-contract';
import type {
  KnowledgeSearchBodyKeptSegment,
  KnowledgeSearchBodyReadProjection,
} from '@/core/knowledge/search-contract';
export type { KnowledgeSearchBodyKeptSegment } from '@/core/knowledge/search-contract';
import type {
  KnowledgeSearchKanbanHit,
  KnowledgeSearchHit,
} from '@/core/knowledge/search-contract';

export interface KnowledgeSearchProductProjectionRow {
  readonly reference: KnowledgeItemReference;
  readonly title: string;
  readonly tags: readonly string[];
  readonly metadataText: readonly string[];
  readonly libraryVisible?: boolean;
  readonly contentSearchable?: boolean;
  readonly businessHits?: readonly KnowledgeSearchKanbanHit[];
  readonly linkedFileHits?: readonly KnowledgeSearchHit[];
}

export interface KnowledgeSearchBoundedProductProjectionRow extends KnowledgeSearchProductProjectionRow {
  readonly relativeLocatorKey: RelativeLocatorKey;
  readonly lastSeenRevision: number;
  readonly contentSha256: string | null;
  readonly contentFactsRevision?: number | null;
  readonly markdownBodyRangeFactsJson?: string | null;
  readonly markdownReferencesCoverage?: string | null;
  readonly sizeBytes: number | null;
  readonly mtimeMs: number | null;
}

export const KNOWLEDGE_SEARCH_SOURCE_PAGE_LIMIT = 128;
export const KNOWLEDGE_SEARCH_RESOLVE_ITEMS_LIMIT = 1_024;

export interface KnowledgeSearchSourcePage {
  readonly binding?: KnowledgeSourceBindingSnapshot;
  readonly rows: readonly KnowledgeSearchBoundedProductProjectionRow[];
  readonly nextAfterItemId?: ItemId;
}

/** Text engine file handles: authorization/binding and existing D02 facts, no business hydration. */
export interface KnowledgeSearchTextFile {
  readonly reference: KnowledgeItemReference;
  readonly binding: KnowledgeSourceBindingSnapshot;
  readonly contentFactsRevision: number | null;
  readonly markdownBodyRangeFactsJson: string | null;
}

export interface KnowledgeSearchRevisionPage {
  readonly sourceId: SourceId;
  readonly revision: number;
  readonly binding?: KnowledgeSourceBindingSnapshot;
  readonly rows: readonly KnowledgeSearchBoundedProductProjectionRow[];
  readonly nextAfterItemId?: ItemId;
}

export interface ProductSearchProjectionReader {
  readTextFiles(): Promise<readonly KnowledgeSearchTextFile[]>;
  readTaskSourceIds(): Promise<readonly SourceId[]>;
  readSourcePage(
    sourceId: SourceId,
    afterItemId?: ItemId,
    limit?: number,
  ): Promise<KnowledgeSearchSourcePage>;
  readDeltaPage(
    sourceId: SourceId,
    revision: number,
    afterItemId?: ItemId,
    limit?: number,
  ): Promise<KnowledgeSearchRevisionPage>;
  readSnapshotPage(
    sourceId: SourceId,
    revision: number,
    afterItemId?: ItemId,
    limit?: number,
  ): Promise<KnowledgeSearchRevisionPage>;
  resolveBoundedItems(
    sourceId: SourceId,
    revision: number,
    itemIds: readonly ItemId[],
  ): Promise<KnowledgeSearchRevisionPage>;
  resolveItems(itemIds: readonly ItemId[]): Promise<readonly KnowledgeSearchProductProjectionRow[]>;
}

export interface KnowledgeSearchMarkdownBodyProjection {
  readonly body: string;
  readonly keptSegments: readonly KnowledgeSearchBodyKeptSegment[];
}

export interface KnowledgeSearchSourceRangeMapping {
  readonly range: MarkdownSourceRange;
  readonly segment: KnowledgeSearchBodyKeptSegment;
}

function fail(code: string): never {
  throw new Error(code);
}

export function deriveKnowledgeSearchTitle(relativeLocator: string): string {
  const segments = relativeLocator.split('/');
  const title = segments[segments.length - 1] ?? '';
  if (title.length === 0) fail('KNOWLEDGE_SEARCH_TITLE_INVALID');
  return title;
}

function validateRange(range: MarkdownSourceRange, sourceLength: number): void {
  if (
    !Number.isInteger(range.start) ||
    !Number.isInteger(range.end) ||
    range.start < 0 ||
    range.end < range.start ||
    range.end > sourceLength
  ) {
    fail('KNOWLEDGE_SEARCH_MARKDOWN_RANGE_INVALID');
  }
}

export function projectKnowledgeSearchMarkdownBody(
  projection: MarkdownProjection,
): KnowledgeSearchMarkdownBodyProjection {
  const facts = projection.facts?.bodyRanges;
  if (!facts) fail('KNOWLEDGE_SEARCH_BODY_RANGE_FACTS_REQUIRED');
  return projectKnowledgeSearchMarkdownBodyFromRanges(projection.envelope.originalSource, facts);
}

export function deriveKnowledgeSearchMarkdownBody(projection: MarkdownProjection): string {
  return projectKnowledgeSearchMarkdownBody(projection).body;
}

/** Slicing consumes D02 facts; no Markdown grammar or full projection crosses this boundary. */
export function projectKnowledgeSearchMarkdownBodyFromRanges(
  source: string,
  facts: MarkdownBodyRanges,
): KnowledgeSearchMarkdownBodyProjection {
  return restoreKnowledgeSearchMarkdownBody(
    source,
    createKnowledgeSearchBodyReadProjection(source, facts),
  );
}

export function createKnowledgeSearchBodyReadProjection(
  sourceText: string,
  body: KnowledgeSearchMarkdownBodyProjection | MarkdownBodyRanges,
): KnowledgeSearchBodyReadProjection {
  if ('keptSegments' in body)
    return { version: 1, sourceLength: sourceText.length, keptSegments: body.keptSegments };
  let sourceEnd = 0;
  let bodyEnd = 0;
  const keptSegments = body.keptRanges.map((range) => {
    validateRange(range, sourceText.length);
    if (range.start < sourceEnd || range.end <= range.start)
      fail('KNOWLEDGE_SEARCH_MARKDOWN_RANGE_OVERLAP');
    const segment = {
      bodyStart: bodyEnd,
      bodyEnd: bodyEnd + range.end - range.start,
      sourceStart: range.start,
      sourceEnd: range.end,
    };
    sourceEnd = range.end;
    bodyEnd = segment.bodyEnd;
    return segment;
  });
  return { version: 1, sourceLength: sourceText.length, keptSegments };
}

export function parseKnowledgeSearchBodyReadProjection(
  value: unknown,
): KnowledgeSearchBodyReadProjection {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    fail('KNOWLEDGE_SEARCH_BODY_READ_PROJECTION_INVALID');
  const input = value as Partial<KnowledgeSearchBodyReadProjection> | null;
  if (
    !input ||
    input.version !== 1 ||
    !Number.isSafeInteger(input.sourceLength) ||
    input.sourceLength! < 0 ||
    !Array.isArray(input.keptSegments)
  )
    fail('KNOWLEDGE_SEARCH_BODY_READ_PROJECTION_INVALID');
  let bodyEnd = 0,
    sourceEnd = 0;
  for (const segment of input.keptSegments!) {
    if (
      !segment ||
      ![segment.bodyStart, segment.bodyEnd, segment.sourceStart, segment.sourceEnd].every(
        Number.isSafeInteger,
      ) ||
      segment.bodyStart !== bodyEnd ||
      segment.bodyEnd <= segment.bodyStart ||
      segment.sourceStart < sourceEnd ||
      segment.sourceEnd <= segment.sourceStart ||
      segment.sourceEnd > input.sourceLength! ||
      segment.bodyEnd - segment.bodyStart !== segment.sourceEnd - segment.sourceStart
    )
      fail('KNOWLEDGE_SEARCH_BODY_READ_PROJECTION_INVALID');
    bodyEnd = segment.bodyEnd;
    sourceEnd = segment.sourceEnd;
  }
  return input as KnowledgeSearchBodyReadProjection;
}

/** Missing/corrupt derived data is repaired by the existing index Writer, never by a reader. */
export function readKnowledgeSearchBodyReadProjection(
  serialized: string | null | undefined,
  sourceLength?: number,
): KnowledgeSearchBodyReadProjection | null {
  if (!serialized) return null;
  try {
    const projection = parseKnowledgeSearchBodyReadProjection(JSON.parse(serialized));
    return sourceLength === undefined || projection.sourceLength === sourceLength
      ? projection
      : null;
  } catch {
    return null;
  }
}

export function restoreKnowledgeSearchMarkdownBody(
  sourceText: string,
  value: KnowledgeSearchBodyReadProjection,
): KnowledgeSearchMarkdownBodyProjection {
  const projection = parseKnowledgeSearchBodyReadProjection(value);
  if (projection.sourceLength !== sourceText.length)
    fail('KNOWLEDGE_SEARCH_BODY_READ_PROJECTION_STALE');
  return {
    body: projection.keptSegments
      .map((segment) => sourceText.slice(segment.sourceStart, segment.sourceEnd))
      .join(''),
    keptSegments: projection.keptSegments,
  };
}

export function mapKnowledgeSearchBodyRangeToOriginalSource(
  bodyProjection: KnowledgeSearchMarkdownBodyProjection,
  bodyRange: MarkdownSourceRange,
): KnowledgeSearchSourceRangeMapping | undefined {
  if (
    !Number.isInteger(bodyRange.start) ||
    !Number.isInteger(bodyRange.end) ||
    bodyRange.start < 0 ||
    bodyRange.end <= bodyRange.start ||
    bodyRange.end > bodyProjection.body.length
  ) {
    return undefined;
  }

  const segment = bodyProjection.keptSegments.find(
    (candidate) => bodyRange.start >= candidate.bodyStart && bodyRange.end <= candidate.bodyEnd,
  );
  if (!segment) return undefined;

  const sourceStart = segment.sourceStart + (bodyRange.start - segment.bodyStart);
  return {
    range: {
      start: sourceStart,
      end: sourceStart + (bodyRange.end - bodyRange.start),
    },
    segment,
  };
}

export function buildSearchDocumentProjection(
  row: KnowledgeSearchProductProjectionRow,
  markdownProjection?: MarkdownProjection,
): SearchDocumentProjection {
  if (row.reference.assetKind === 'MARKDOWN') {
    if (!markdownProjection) fail('KNOWLEDGE_SEARCH_MARKDOWN_PROJECTION_REQUIRED');
    return {
      reference: row.reference,
      title: row.title,
      body: projectKnowledgeSearchMarkdownBody(markdownProjection).body,
      tags: [...row.tags],
      metadataText: [...row.metadataText],
    };
  }
  return {
    reference: row.reference,
    title: row.title,
    tags: [...row.tags],
    metadataText: [...row.metadataText],
  };
}
