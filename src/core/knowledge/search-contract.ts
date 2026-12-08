/**
 * OWNER CONTRACT — provider-neutral Knowledge Search product contract.
 * Owns: E02/E03 request/result/suggest semantics and rebuildable Search document projection shape.
 * Does not own: ZBSearch options/APIs, SQL, Product truth, Markdown parsing, UI, result activation, or Viewer behavior.
 * Data/Search implementations consume this contract; consumers must not fork Search semantics around the canonical repository.
 * New Search product behavior extends this Core contract before provider or UI adoption.
 */
import type { KnowledgeItemReference } from '@/core/knowledge/knowledge-item-reference';
import type { MarkdownSourceRange } from '@/core/markdown/markdown-contract';
import type { KnowledgeSourceBindingSnapshot } from '@/core/knowledge/materialization-contract';
import { ASSET_KINDS, parseAssetKind, type AssetKind } from '@/core/knowledge/product-model';

export const KNOWLEDGE_SEARCH_MODES = ['DEFAULT', 'EXACT'] as const;
export type KnowledgeSearchMode = (typeof KNOWLEDGE_SEARCH_MODES)[number];

export const KNOWLEDGE_SEARCH_FIELDS = ['path', 'file', 'tag', 'property'] as const;
export type KnowledgeSearchField = (typeof KNOWLEDGE_SEARCH_FIELDS)[number];

export const KNOWLEDGE_SEARCH_BODY_OCCURRENCE_SEMANTICS = ['LEXICAL', 'SUBSTRING'] as const;
export type KnowledgeSearchBodyOccurrenceSemantic =
  (typeof KNOWLEDGE_SEARCH_BODY_OCCURRENCE_SEMANTICS)[number];

export const MAX_KNOWLEDGE_SEARCH_QUERY_LENGTH = 1_024;
export const MAX_KNOWLEDGE_SEARCH_LIMIT = 100;
/** VS Code DEFAULT_MAX_SEARCH_RESULTS; text units are ranges, entity units are targets. */
export const DEFAULT_KNOWLEDGE_SEARCH_MAX_RESULTS = 20_000;

/** Authorized source read capability; independent of the retired FTS writer. */
export interface KnowledgeSearchCommittedMarkdownReader {
  readCommittedMarkdownSource?(
    binding: KnowledgeSourceBindingSnapshot,
    relativeLocator: string,
  ): Promise<{ readonly observedContentSha256: string; readonly sourceText: string } | null>;
}

export interface KnowledgeSearchRequest {
  readonly domain?: 'kanban';
  readonly query: string;
  readonly locale?: string;
  readonly mode: KnowledgeSearchMode;
  readonly field?: KnowledgeSearchField;
  readonly assetKinds?: readonly AssetKind[];
  readonly maxResults?: number;
  readonly primaryLabelId?: string;
  readonly relatedLabelIds?: readonly string[];
}

export interface KnowledgeSearchHit {
  readonly entryId?: string;
  readonly target?: never;
  readonly reference: KnowledgeItemReference;
  readonly title: string;
  readonly tags: readonly string[];
  readonly metadataText: readonly string[];
  /** Selects the existing E04 candidate semantics; it does not own matching. */
  readonly bodyOccurrenceSemantic?: KnowledgeSearchBodyOccurrenceSemantic;
  readonly fieldMatch?: KnowledgeSearchFieldMatchEvidence;
  readonly matchKind?: 'POSSIBLE_MATCH';
  readonly bodyMatches?: KnowledgeSearchMatchLocatorResult & { readonly sourceSha256: string };
}

/** Non-file targets never enter the Markdown reader or file-open callback. */
export interface KnowledgeSearchKanbanHit {
  readonly target: {
    readonly kind: 'kanban-card';
    readonly boardId: string;
    readonly cardId: string;
    readonly attachmentId?: string;
    readonly linkedItemId?: string;
    readonly requirementNumber?: number;
  };
  readonly reference?: never;
  readonly fieldMatch?: never;
  readonly bodyOccurrenceSemantic?: never;
  readonly title: string;
  readonly number: number;
  readonly boardName: string;
  readonly listName: string;
  readonly tags: readonly string[];
  readonly metadataText: readonly string[];
  readonly descriptionSnippet: string | null;
  readonly commentSnippet?: string;
  readonly matchKind: 'number' | 'title' | 'label' | 'description' | 'comment';
  readonly updatedAt: number;
}

export interface KnowledgeSearchFieldMatchEvidence {
  readonly field: KnowledgeSearchField;
  readonly value: string;
  readonly ranges: readonly MarkdownSourceRange[];
}

export interface KnowledgeSearchKanbanBoardHit {
  readonly target: {
    readonly kind: 'kanban-board';
    readonly boardId: string;
    readonly cardId?: never;
    readonly requirementNumber?: never;
  };
  readonly reference?: never;
  readonly fieldMatch?: never;
  readonly bodyOccurrenceSemantic?: never;
  readonly matchKind?: never;
  readonly title: string;
  readonly color: string | null;
  readonly cardCount: number;
  readonly tags: readonly string[];
  readonly metadataText: readonly string[];
}

export interface KnowledgeSearchResult {
  readonly hits: readonly (
    | KnowledgeSearchHit
    | KnowledgeSearchKanbanHit
    | KnowledgeSearchKanbanBoardHit
  )[];
  readonly limitHit: boolean;
}

/** One identity shared by collection and presentation; display text never determines deduplication. */
export function knowledgeSearchEntryId(hit: KnowledgeSearchResult['hits'][number]): string {
  if (!hit.target) return hit.entryId ?? hit.reference.itemId;
  if (hit.target.kind === 'kanban-board') return `board:${hit.target.boardId}`;
  return `card:${hit.target.cardId}${hit.target.attachmentId ? `:attachment:${hit.target.attachmentId}` : hit.target.linkedItemId ? `:linked:${hit.target.linkedItemId}` : ''}`;
}

export interface KnowledgeSearchSuggestRequest {
  readonly query: string;
  readonly assetKinds?: readonly AssetKind[];
  readonly limit: number;
}

export interface KnowledgeSearchSuggestion {
  readonly text: string;
}

export interface KnowledgeSearchRepository {
  search(
    request: KnowledgeSearchRequest,
    signal?: AbortSignal,
    onProgress?: (entry: KnowledgeSearchResult['hits'][number]) => void,
  ): Promise<KnowledgeSearchResult>;
  suggest(request: KnowledgeSearchSuggestRequest): Promise<readonly KnowledgeSearchSuggestion[]>;
}

export interface SearchDocumentProjection {
  readonly reference: KnowledgeItemReference;
  readonly title: string;
  readonly body?: string;
  readonly tags: readonly string[];
  readonly metadataText: readonly string[];
}

export interface KnowledgeSearchMatchLocatorRequest {
  readonly reference: KnowledgeItemReference;
  readonly query: string;
  readonly mode: KnowledgeSearchMode;
  readonly bodyOccurrenceSemantic?: KnowledgeSearchBodyOccurrenceSemantic;
  readonly contextLimit?: number;
  readonly maxResults?: number;
  readonly sourceText: string;
  readonly bodyReadProjection?: KnowledgeSearchBodyReadProjection;
}

export interface KnowledgeSearchBodyKeptSegment {
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly sourceStart: number;
  readonly sourceEnd: number;
}

/** Rebuildable Search recipe output, never authority to read or modify a source. */
export interface KnowledgeSearchBodyReadProjection {
  readonly version: 1;
  readonly sourceLength: number;
  readonly keptSegments: readonly KnowledgeSearchBodyKeptSegment[];
}

export interface KnowledgeSearchMatchOccurrence {
  readonly range: MarkdownSourceRange;
}

/** One preview shared by all ranges on this source context, as in VS Code TextSearchMatch. */
export interface KnowledgeSearchMatchContext {
  readonly contextRange: MarkdownSourceRange;
  readonly contextText: string;
  readonly lineNumber: number;
  readonly occurrences: readonly KnowledgeSearchMatchOccurrence[];
}

export interface KnowledgeSearchMatchLocatorResult {
  readonly reference: KnowledgeItemReference;
  readonly matchCount: number;
  readonly contextCount: number;
  readonly contexts: readonly KnowledgeSearchMatchContext[];
  readonly queryMatched: boolean;
}

export interface KnowledgeSearchMatchLocator {
  locate(
    request: KnowledgeSearchMatchLocatorRequest & {
      readonly bodyReadProjection: KnowledgeSearchBodyReadProjection;
    },
    pattern?: RegExp,
  ): KnowledgeSearchMatchLocatorResult;
}

/** Worker composition prepares D02 input before calling the pure E04 locator. */
export interface KnowledgeSearchMatchWorkerApi {
  startQuery(queryId: number, query: string, maxResults: number): void;
  cancelQuery(queryId: number): void;
  locate(
    queryId: number,
    request: KnowledgeSearchMatchLocatorRequest,
  ): KnowledgeSearchMatchLocatorResult;
}

export interface KnowledgeSearchMatchSession {
  locate(request: KnowledgeSearchMatchLocatorRequest): Promise<KnowledgeSearchMatchLocatorResult>;
  dispose(): Promise<void>;
}

export interface KnowledgeSearchMatchExecutor {
  startQuery(
    query: string,
    signal: AbortSignal,
    maxResults: number,
  ): Promise<KnowledgeSearchMatchSession>;
  dispose(): Promise<void>;
}

function fail(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

export function normalizeKnowledgeSearchQuery(value: unknown): string {
  if (typeof value !== 'string') fail('KNOWLEDGE_SEARCH_QUERY_INVALID');
  const query = value;
  if (query.length === 0) {
    fail('KNOWLEDGE_SEARCH_QUERY_INVALID');
  }
  return query;
}

export function normalizeFileNameSearchTerm(value: string): string {
  return value.trim().normalize('NFC').toLowerCase();
}

function parseAssetKinds(value: unknown): readonly AssetKind[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) fail('KNOWLEDGE_SEARCH_ASSET_KINDS_INVALID');
  const parsed = value.map((assetKind) => parseAssetKind(assetKind));
  return [...new Set(parsed)];
}

function parseLimit(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_KNOWLEDGE_SEARCH_LIMIT
  ) {
    fail('KNOWLEDGE_SEARCH_LIMIT_INVALID');
  }
  return value;
}

function parseMaxResults(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value + 1) || value < 1)
    fail('KNOWLEDGE_SEARCH_LIMIT_INVALID');
  return value;
}

export function parseKnowledgeSearchRequest(value: unknown): KnowledgeSearchRequest {
  if (!isRecord(value)) fail('KNOWLEDGE_SEARCH_REQUEST_INVALID');
  if (value.domain !== undefined && value.domain !== 'kanban')
    fail('KNOWLEDGE_SEARCH_DOMAIN_INVALID');
  if (!isOneOf(value.mode, KNOWLEDGE_SEARCH_MODES)) fail('KNOWLEDGE_SEARCH_MODE_INVALID');
  if (value.field !== undefined && !isOneOf(value.field, KNOWLEDGE_SEARCH_FIELDS)) {
    fail('KNOWLEDGE_SEARCH_FIELD_INVALID');
  }
  if (value.field !== undefined && value.mode !== 'DEFAULT') {
    fail('KNOWLEDGE_SEARCH_FIELD_MODE_INVALID');
  }
  const assetKinds = parseAssetKinds(value.assetKinds);
  if (
    value.domain === 'kanban' &&
    (value.field !== undefined || assetKinds !== undefined || value.mode !== 'DEFAULT')
  ) {
    fail('KNOWLEDGE_SEARCH_KANBAN_OPTIONS_INVALID');
  }
  if (
    value.domain !== 'kanban' &&
    (value.primaryLabelId !== undefined || value.relatedLabelIds !== undefined)
  ) {
    fail('KNOWLEDGE_SEARCH_KANBAN_OPTIONS_INVALID');
  }
  const labelId = (id: unknown): string => {
    if (typeof id !== 'string' || id.trim().length === 0 || id.length > 128)
      fail('KNOWLEDGE_SEARCH_LABEL_INVALID');
    return id;
  };
  if (
    value.relatedLabelIds !== undefined &&
    (!Array.isArray(value.relatedLabelIds) || value.relatedLabelIds.length > 100)
  )
    fail('KNOWLEDGE_SEARCH_LABEL_INVALID');
  let query: string;
  if (value.domain === 'kanban') {
    if (
      typeof value.query !== 'string' ||
      value.query.trim().length > MAX_KNOWLEDGE_SEARCH_QUERY_LENGTH
    )
      fail('KNOWLEDGE_SEARCH_QUERY_INVALID');
    query = value.query.trim();
  } else query = normalizeKnowledgeSearchQuery(value.query);
  return {
    ...(value.domain === undefined ? {} : { domain: value.domain }),
    query,
    mode: value.mode,
    ...(typeof value.locale === 'string' ? { locale: value.locale } : {}),
    ...(value.field === undefined ? {} : { field: value.field }),
    ...(assetKinds === undefined ? {} : { assetKinds }),
    ...(value.maxResults === undefined ? {} : { maxResults: parseMaxResults(value.maxResults) }),
    ...(value.primaryLabelId === undefined
      ? {}
      : { primaryLabelId: labelId(value.primaryLabelId) }),
    ...(value.relatedLabelIds === undefined
      ? {}
      : { relatedLabelIds: [...new Set((value.relatedLabelIds as unknown[]).map(labelId))] }),
  };
}

export function parseKnowledgeSearchSuggestRequest(value: unknown): KnowledgeSearchSuggestRequest {
  if (!isRecord(value)) fail('KNOWLEDGE_SEARCH_SUGGEST_REQUEST_INVALID');
  const assetKinds = parseAssetKinds(value.assetKinds);
  return {
    query: normalizeKnowledgeSearchQuery(value.query),
    ...(assetKinds === undefined ? {} : { assetKinds }),
    limit: parseLimit(value.limit),
  };
}

export function isAssetKind(value: string): value is AssetKind {
  return (ASSET_KINDS as readonly string[]).includes(value);
}
