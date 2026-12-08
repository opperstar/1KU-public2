/**
 * OWNER CONTRACT: Core Knowledge owns E01 query intent, legality, pagination, grouping,
 * aggregation, diagnostics, opt-in committed display coverage/catalog, and result-shape semantics.
 *
 * Does not own SQL, Drizzle, DatabasePort execution, Product Schema/materialization,
 * Markdown parsing/projection, UI caching, or timezone policy/conversion.
 * Data adapters consume this contract and must preserve these semantics through the
 * existing DatabasePort -> Dedicated DB Worker path.
 * @hard-rule Consumers extend this canonical query intent for approved scope differences;
 * renderer-local scope/query protocols and duplicate legality rules are forbidden.
 * Display preserves requested field order and missing-field slots; absence never filters Items.
 */
import {
  isRepresentedDate,
  isRepresentedDateTime,
  representedTemporalQueryKey,
  type MarkdownProjectedValue,
  type MarkdownBodyReference,
  type MarkdownReadCoverage,
} from '@/core/markdown';
import type { KnowledgeItemReference } from '@/core/knowledge/knowledge-item-reference';
import type { ItemId } from '@/core/items/item-id';
import { isAudioFilePath } from './audio-notes';
import {
  parseRelativeLocatorKey,
  parseRelativeLocatorScopeKey,
  relativeLocatorScopeContains,
  type RelativeLocatorScopeKey,
  type RelativeLocatorKey,
} from '@/core/sources/relative-locator-key';
import {
  parseAssetKind,
  parseContentSpaceId,
  parseProductAvailability,
  parseSourceId,
  type AssetKind,
  type ContentSpaceId,
  type ProductAvailability,
  type SourceId,
} from '@/core/knowledge/product-model';

export type QueryValueKind = 'TEXT' | 'NUMBER' | 'DATE' | 'DATETIME' | 'BOOLEAN' | 'TAG' | 'LIST';

/** Committed physical file facts for the selected media item, independent of authored fields. */
export interface ItemMediaMetadataFact {
  readonly itemId: ItemId;
  readonly sourceId: SourceId;
  readonly assetKind: Extract<AssetKind, 'IMAGE' | 'VIDEO' | 'AUDIO'>;
  readonly relativeLocator: string;
  readonly sizeBytes: number | null;
  readonly mtimeMs: number | null;
  readonly format: string | null;
  readonly codec: string | null;
  readonly mimeType: string | null;
  readonly durationSeconds: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly orientation: number | null;
  readonly rotation: number | null;
  readonly sampleRate: number | null;
  readonly channelCount: number | null;
  readonly capturedAt: string | null;
  readonly cameraMake: string | null;
  readonly cameraModel: string | null;
  readonly gpsLatitude: number | null;
  readonly gpsLongitude: number | null;
  readonly geoCity: string | null;
  readonly geoCityZh: string | null;
  readonly geoState: string | null;
  readonly geoStateZh: string | null;
  readonly geoCountry: string | null;
  readonly geoCountryCode: string | null;
  readonly isAnimated: boolean | null;
  readonly embeddedPreviewAvailable: boolean | null;
  readonly lensMake: string | null;
  readonly lensModel: string | null;
  readonly fNumber: number | null;
  readonly exposureTime: string | null;
  readonly iso: number | null;
  readonly focalLengthMm: number | null;
  readonly frameRate: number | null;
  readonly frameRateEstimated: boolean | null;
  readonly audioTitle: string | null;
  readonly audioArtist: string | null;
  readonly audioAlbum: string | null;
  readonly audioYear: number | null;
  readonly audioGenre: string | null;
}

type ScalarQueryValueKind = Exclude<QueryValueKind, 'LIST'>;
type ScalarPropertyGroupKind = Extract<
  QueryValueKind,
  'TEXT' | 'NUMBER' | 'DATE' | 'DATETIME' | 'BOOLEAN'
>;

export type KnowledgeQueryScope =
  | { readonly kind: 'GLOBAL' }
  | { readonly kind: 'SPACE'; readonly spaceId: ContentSpaceId }
  | { readonly kind: 'SOURCE'; readonly sourceId: SourceId }
  | {
      /** Current Space × clicked mount × selected Folder; descendants are included. */
      readonly kind: 'FOLDER';
      readonly spaceId: ContentSpaceId;
      readonly sourceId: SourceId;
      readonly mountRelativeScopeKey: RelativeLocatorScopeKey;
      readonly relativeScopeKey: RelativeLocatorScopeKey;
    }
  | {
      readonly kind: 'DIRECTORY';
      readonly sourceId: SourceId;
      readonly relativeDirectoryKey: RelativeLocatorKey;
    };

/** Each effective mount publishes its inclusion path and its own exclusions. */
export interface ProductSourceLinkObservationScope {
  readonly include: string;
  readonly excludes: readonly string[];
}

export type KnowledgeQueryPropertyField =
  | {
      readonly kind: 'PROPERTY';
      readonly propertyKey: string;
      readonly valueKind: ScalarQueryValueKind;
    }
  | {
      readonly kind: 'PROPERTY';
      readonly propertyKey: string;
      readonly valueKind: 'LIST';
      readonly elementKind: ScalarQueryValueKind;
    };

export type KnowledgeQueryField =
  | KnowledgeQueryPropertyField
  | { readonly kind: 'AVAILABILITY'; readonly valueKind: 'TEXT' }
  | { readonly kind: 'ASSET_KIND'; readonly valueKind: 'TEXT' };

export type KnowledgeQueryComparisonOperator =
  | 'EQ'
  | 'NE'
  | 'LT'
  | 'LTE'
  | 'GT'
  | 'GTE'
  | 'IS_NULL'
  | 'IS_NOT_NULL'
  | 'CONTAINS';

export type KnowledgeQueryComparableValue = string | number | boolean | null;

export type KnowledgeQueryFilter =
  | {
      readonly kind: 'COMPARE';
      readonly field: KnowledgeQueryField;
      readonly operator: KnowledgeQueryComparisonOperator;
      readonly value?: KnowledgeQueryComparableValue;
    }
  | { readonly kind: 'TAG'; readonly tag: string }
  | { readonly kind: 'TEXT'; readonly query: string }
  | { readonly kind: 'AVAILABILITY'; readonly availability: ProductAvailability }
  | { readonly kind: 'ASSET_KIND'; readonly assetKind: AssetKind };

export interface KnowledgeQuerySort {
  /** File sort facts are separate from Markdown properties. */
  readonly field: KnowledgeQuerySortField;
  readonly direction: 'ASC' | 'DESC';
}

export type KnowledgeQuerySortField =
  | KnowledgeQueryField
  | { readonly kind: 'FILE_NAME'; readonly valueKind: 'TEXT' }
  | { readonly kind: 'FILE_TYPE'; readonly valueKind: 'NUMBER' }
  | { readonly kind: 'FILE_SIZE'; readonly valueKind: 'NUMBER' }
  | { readonly kind: 'FILE_MODIFIED_TIME'; readonly valueKind: 'NUMBER' }
  | { readonly kind: 'FILE_CREATED_TIME'; readonly valueKind: 'NUMBER' };

/** Presentation categories only: these do not change Product AssetKind or ingestion. */
export const FILE_SORT_CATEGORIES = ['DOCUMENT', 'AUDIO', 'IMAGE', 'OTHER', 'VIDEO'] as const;
// Approved document umbrella: text, PDF and Office documents, spreadsheets and presentations.
export const DOCUMENT_SORT_EXTENSIONS = [
  'md',
  'txt',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
] as const;

export type KnowledgeQueryGroupBy =
  | { readonly kind: 'DAY' | 'MONTH' | 'YEAR'; readonly field: KnowledgeQueryField }
  | { readonly kind: 'TAG' }
  | {
      readonly kind: 'SCALAR_PROPERTY';
      readonly propertyKey: string;
      readonly valueKind: ScalarPropertyGroupKind;
    };

export type KnowledgeQueryAggregate =
  | { readonly kind: 'COUNT' }
  | { readonly kind: 'SUM' | 'AVG' | 'MIN' | 'MAX'; readonly field: KnowledgeQueryField };

export interface KnowledgeQueryTimeRange {
  readonly field: KnowledgeQueryField;
  readonly start: string;
  readonly end: string;
}

// Cursor pagination keeps large result sets chunked at the Core contract boundary.
export const MAX_KNOWLEDGE_QUERY_LIMIT = 1_000;

/** Native Vault coordinate, including files never registered in 1KU; not a Product ItemId. */
export interface KnowledgeVaultFileLink {
  readonly kind: 'VAULT_FILE';
  readonly path: string;
  readonly name: string;
  readonly extension: string;
}
export type KnowledgeFileLink =
  | KnowledgeVaultFileLink
  | import('./native-file-open').NativeExternalFileLink;

export interface KnowledgeItemDisplayLocation {
  readonly kind: 'VAULT' | 'EXTERNAL';
  /** Vault-relative path or current-device qualified native absolute path. */
  readonly path: string;
  readonly folder: string;
  readonly media?: KnowledgeLibraryMediaFact;
}

export interface KnowledgeLibraryMediaFact {
  readonly itemId: KnowledgeItemReference['itemId'];
  readonly revision: number;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly durationSeconds: number | null;
  readonly videoCodec?: string;
}

export interface KnowledgeQueryHostProjection {
  readonly location: boolean;
  readonly links: boolean;
  readonly backlinks: boolean;
}

export interface KnowledgeQuery {
  readonly scope: KnowledgeQueryScope;
  /** Compact committed statistics for the selected folder's right sidebar. */
  readonly folderUsage?: true | 'URL_DETAILS';
  /** V1 applies every listed filter; at most one TAG membership filter is legal. */
  readonly filters: readonly KnowledgeQueryFilter[];
  /** The Data translator appends ItemId as the stable final tie-breaker. */
  readonly sort: readonly KnowledgeQuerySort[];
  readonly groupBy?: KnowledgeQueryGroupBy;
  readonly aggregate?: KnowledgeQueryAggregate;
  readonly timeRange?: KnowledgeQueryTimeRange;
  readonly includeEmptyBuckets: boolean;
  /** ROWS only. AGGREGATE requests fail closed when cursor is present. */
  readonly cursor?: string;
  /** ROWS page size (zero for a field catalog alone); AGGREGATE hard cap. */
  readonly limit: number;
  /** Opt-in committed display facts; existing references-only consumers remain unchanged. */
  readonly display?: {
    readonly tags: boolean;
    readonly propertyKeys: readonly string[];
    /** Scope-complete keys, independent of row filters, cursor and page size. */
    readonly propertyCatalog: boolean;
    /** Complete committed source values; legacy typed display remains unchanged without this flag. */
    readonly fullMarkdown?: boolean;
    readonly bodyReferences?: boolean;
    /** Ordered complete metadata for covers, independent of the selected field menu. */
    readonly orderedMetadata?: boolean;
    /** Compact committed candidate handoff; does not require complete Markdown display. */
    readonly coverCandidates?: boolean;
    /** Committed physical file facts, distinct from user Metadata such as created/updated. */
    readonly fileFacts?: boolean;
    /** App-injected Host read enrichment; Worker/Main do not produce native cache facts. */
    readonly host?: KnowledgeQueryHostProjection;
  };
}

export interface KnowledgeQueryDiagnostics {
  readonly validRowsUsed: number;
  readonly excludedMalformed: number;
  readonly excludedIncompatible: number;
  readonly processing?: boolean;
}

export type KnowledgeFolderUsageKind =
  | 'MD'
  | 'TEXT'
  | 'IMAGE'
  | 'AUDIO'
  | 'VIDEO'
  | 'OTHER'
  | 'URL';

export interface KnowledgeFolderUsageGroup {
  readonly kind: KnowledgeFolderUsageKind;
  readonly count: number;
  readonly sizeBytes: number;
  /** Today and the six preceding local calendar days, oldest first. */
  readonly week: readonly number[];
  readonly removedWeek: readonly number[];
  readonly weekEndingOn: string;
  readonly latest: Readonly<{
    reference: KnowledgeItemReference;
    name: string;
    sizeBytes: number | null;
    addedMs: number;
  }> | null;
}

export const FOLDER_USAGE_WEEK_DAYS = 7;

export interface KnowledgeFolderUrlUsage {
  readonly kind: 'URL';
  /** First appearances of distinct HTTP(S) targets in scope per local day, oldest first. */
  readonly week: readonly number[];
  readonly weekEndingOn: string;
  readonly latest: Readonly<{ url: string; modifiedMs: number }> | null;
}

/** Only semantic content conditions wait for extraction; file sort facts exist at discovery. */
export function knowledgeQueryContentRequirement(
  query: KnowledgeQuery,
): 'NONE' | 'MARKDOWN' | 'ALL' {
  if (
    query.filters.some(
      (filter) =>
        filter.kind === 'ASSET_KIND' ||
        (filter.kind === 'COMPARE' && filter.field.kind === 'ASSET_KIND'),
    ) ||
    (!query.aggregate && query.sort.some(({ field }) => field.kind === 'ASSET_KIND'))
  )
    return 'ALL';
  return query.folderUsage !== undefined ||
    query.filters.some(
      (filter) =>
        filter.kind === 'TAG' || (filter.kind === 'COMPARE' && filter.field.kind === 'PROPERTY'),
    ) ||
    (!query.aggregate && query.sort.some(({ field }) => field.kind === 'PROPERTY')) ||
    query.groupBy !== undefined ||
    query.timeRange !== undefined ||
    (query.aggregate !== undefined && query.aggregate.kind !== 'COUNT')
    ? 'MARKDOWN'
    : 'NONE';
}

/** Host-injected, read-only local cover capability for MD candidates and image files.
 * Native-decodable OTHER_FILE candidates do not change their Product classification.
 * Videos use the approved first-frame poster and original native playback URI in this handoff.
 * Query retains static display resources and disposable playback qualification, never file bytes or video frames.
 * The visible consumer owns native image/video attachment/detachment; temporary processing stays in D03.
 * Main/D02 own persisted property candidates; E01 hands off compact raw-admitted targets.
 * Host resolves/qualifies current files; D03 owns derived media.
 * No source writes, registration, remote requests, scanning or persistent tasks.
 */
export interface KnowledgeLibraryCoverSource {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

/** Only a playback candidate; D03/native decoding validates it, without changing Main kind. */
export const LIBRARY_VIDEO_EXTENSIONS = [
  'mp4',
  'm4v',
  'mov',
  'mkv',
  'ogv',
  'webm',
  'avi',
  'flv',
] as const;
const libraryVideoPath = new RegExp(`\\.(${LIBRARY_VIDEO_EXTENSIONS.join('|')})$`, 'i');
export function isLibraryVideoPath(path: string): boolean {
  return libraryVideoPath.test(path);
}
export function isLibraryVideoReference(
  reference: KnowledgeItemReference | Pick<KnowledgeVaultFileLink, 'path'>,
): boolean {
  return 'assetKind' in reference
    ? reference.assetKind === 'VIDEO' || isLibraryVideoPath(reference.relativeLocator)
    : isLibraryVideoPath(reference.path);
}

/** Click-to-open media uses the shared Host player, independently of hover previews. */
export function isLibraryMediaReference(
  reference: KnowledgeItemReference | Pick<KnowledgeVaultFileLink, 'path'>,
): boolean {
  return (
    isLibraryVideoReference(reference) ||
    ('assetKind' in reference ? reference.assetKind === 'AUDIO' : isAudioFilePath(reference.path))
  );
}

/** Physical display pixels, shared by image/animation/video poster consumers. */
export interface KnowledgeLibraryCoverTarget {
  readonly width: number;
  readonly height: number;
  readonly fit: 'cover' | 'contain';
}

export interface KnowledgeLibraryAutomaticCover {
  readonly target: string;
  readonly path: string;
}

export type KnowledgeLibraryCoverPreparation =
  | {
      readonly kind: 'refresh';
      readonly media: Pick<KnowledgeLibraryMediaFact, 'itemId' | 'revision'>;
      readonly source: KnowledgeLibraryCoverSource;
    }
  | { readonly kind: 'local'; readonly assetKind?: 'VIDEO'; readonly videoCodec?: string };

export interface KnowledgeLibraryCoverResource {
  readonly source: KnowledgeLibraryCoverSource;
  readonly uri: string | null;
  readonly automaticTarget?: string;
  /** A read-only demand found a qualified source that still needs visible preparation. */
  readonly pendingPreparation?: KnowledgeLibraryCoverPreparation;
  /** Existing preview work failed; distinct from an empty cover or an unsupported candidate. */
  readonly unavailable?: true;
  /** Native playback qualification, not Product/EXIF truth. */
  readonly animation: 'available' | 'unavailable';
  /** D03 whole-track statistics; presentation fits all bins to the current cover width. */
  readonly waveform?: { readonly rms: Float32Array; readonly durationSeconds: number };
  /** Descriptor only; the visible Card owns video buffers and playback. */
  readonly playback?: {
    readonly kind: 'video' | 'audio';
    readonly uri: string;
    readonly source?: KnowledgeLibraryCoverSource;
    readonly media?: KnowledgeLibraryMediaFact;
  };
}

/** null selects a poster; a selected source requests only that image's animation.
 * An unavailable animation is distinct from an unreadable cover and cannot advance MD selection.
 */
export interface KnowledgeLibraryVideoLease {
  readonly element: HTMLElement &
    Pick<
      HTMLVideoElement,
      'duration' | 'currentTime' | 'seeking' | 'muted' | 'volume' | 'play' | 'pause'
    >;
  dispose(): Promise<void>;
}
export type KnowledgeLibraryVideoLoader = (
  source: KnowledgeLibraryCoverSource,
  document: Document,
  signal: AbortSignal,
  uri: string,
) => Promise<KnowledgeLibraryVideoLease>;

export type KnowledgeLibraryCoverInput = Pick<KnowledgeQueryRow, 'reference'> & {
  readonly hostDisplay?: Pick<
    NonNullable<KnowledgeQueryRow['hostDisplay']>,
    'location' | 'coverLocation' | 'coverFileLocations'
  >;
  readonly display?: Pick<
    NonNullable<KnowledgeQueryRow['display']>,
    'coverCandidates' | 'coverAttachment'
  >;
};

export type KnowledgeLibraryCoverDemand = 'read' | 'prepare';

export type KnowledgeLibraryCoverLoader = ((
  row: KnowledgeLibraryCoverInput,
  selectedSource: KnowledgeLibraryCoverSource | null,
  signal: AbortSignal,
  target?: KnowledgeLibraryCoverTarget,
  demand?: KnowledgeLibraryCoverDemand,
) => Promise<KnowledgeLibraryCoverResource | null>) & {
  readonly prepare?: (
    row: KnowledgeLibraryCoverInput,
    source: KnowledgeLibraryCoverSource,
    preparation: KnowledgeLibraryCoverPreparation,
    signal: AbortSignal,
  ) => Promise<
    | {
        readonly settled: KnowledgeLibraryCoverResource | null;
      }
    | undefined
  >;
  readonly openVideo?: KnowledgeLibraryVideoLoader;
  readonly correctDuration?: (
    media: KnowledgeLibraryMediaFact,
    source: KnowledgeLibraryCoverSource,
    durationSeconds: number,
    signal: AbortSignal,
  ) => Promise<number | undefined>;
};

/** The original Host raw guard, shared without trimming, decoding or image qualification. */
export function isLibraryCoverRawTargetAdmissible(target: string): boolean {
  return (
    !!target &&
    !(/^(?:[a-z][a-z0-9+.-]*:|\/\/|\\\\)/i.test(target) && !/^[a-z]:[\\/]/i.test(target))
  );
}

export type KnowledgeCoverCandidates =
  | { readonly status: 'PENDING' }
  | { readonly status: 'SUPPRESSED' }
  | {
      readonly status: 'READY';
      /** null preserves truly unknown property order; [] permits body fallback. */
      readonly properties: readonly string[] | null;
      readonly body: readonly string[];
      readonly chronological?: true;
      readonly clearedAt?: number;
    };

export interface KnowledgeQueryRow {
  readonly reference: KnowledgeItemReference;
  /** Disposable current Host observation; never changes E01 membership or committed facts. */
  readonly hostDisplay?: {
    readonly location?: KnowledgeItemDisplayLocation;
    readonly coverLocation?: KnowledgeItemDisplayLocation;
    readonly coverFileLocations?: Readonly<Record<string, KnowledgeItemDisplayLocation>>;
    readonly links?: readonly KnowledgeFileLink[];
    readonly backlinks?: readonly KnowledgeFileLink[];
  };
  readonly display?: {
    readonly tags: readonly string[];
    readonly fileFacts?: {
      readonly sizeBytes: number | null;
      readonly mtimeMs: number | null;
      readonly birthtimeMs: number | null;
    };
    readonly propertyKeys: readonly string[];
    /** Physical version of the card source, independent of the selected visible file fields. */
    readonly coverVersion?: { readonly sizeBytes: number | null; readonly mtimeMs: number | null };
    readonly coverCandidates?: KnowledgeCoverCandidates;
    readonly coverFileReferences?: readonly {
      readonly target: string;
      readonly reference: KnowledgeItemReference;
    }[];
    /** Explicit shared file-detail selection takes precedence over inferred candidates. */
    readonly coverAttachment?: {
      readonly reference: KnowledgeItemReference;
      readonly sizeBytes: number | null;
      readonly mtimeMs: number | null;
    };
    readonly markdown?: {
      readonly version: number | null;
      readonly propertiesCoverage: MarkdownReadCoverage | null;
      readonly referencesCoverage: MarkdownReadCoverage | null;
      readonly references?: readonly MarkdownBodyReference[];
      /** Null denotes legacy/unavailable order; [] is a known empty property region. */
      readonly orderedMetadata?: readonly MarkdownProjectedValue[] | null;
    };
    readonly properties: readonly {
      readonly propertyKey: string;
      /** One entry per requested key, in selection order; MISSING keeps an empty display slot. */
      readonly shape: 'MISSING' | 'NULL' | 'SCALAR' | 'LIST' | 'DISPLAY_ONLY';
      readonly projectedValues?: readonly MarkdownProjectedValue[];
      readonly values: readonly {
        readonly valueKind: Exclude<QueryValueKind, 'LIST'>;
        readonly value: string | number | boolean;
      }[];
    }[];
  };
}

/** File identity and source link only; bytes, preview and player remain with the public file Owners. */
export interface KnowledgeBodyAttachment {
  readonly reference: KnowledgeItemReference;
  readonly filename: string;
  readonly modifiedAt?: number;
  readonly observedAt?: number;
  /** Committed coordinates for display. Operations resolve the current file by reference. */
  readonly displayBinding?: {
    readonly kind: 'VAULT' | 'EXTERNAL';
    readonly root: string;
    readonly scope: string;
  };
  readonly target: string;
  /** All committed spellings of this public file in the owning Markdown body. */
  readonly targets?: readonly string[];
  readonly note?: string | null;
}

export interface KnowledgeQueryAggregateRow {
  readonly key: string | number | boolean | null;
  readonly value: string | number | boolean | null;
  readonly rowCount: number;
}

export type KnowledgeQueryResult =
  | {
      readonly kind: 'ROWS';
      readonly rows: readonly KnowledgeQueryRow[];
      readonly nextCursor?: string;
      readonly propertyCatalog?: readonly string[];
      readonly diagnostics: KnowledgeQueryDiagnostics;
    }
  | {
      readonly kind: 'AGGREGATE';
      readonly rows: readonly KnowledgeQueryAggregateRow[];
      readonly folderUsage?: readonly KnowledgeFolderUsageGroup[];
      readonly folderUrlUsage?: KnowledgeFolderUrlUsage;
      readonly diagnostics: KnowledgeQueryDiagnostics;
    };

export interface KnowledgeQueryRepository {
  query(request: KnowledgeQuery, signal?: AbortSignal): Promise<KnowledgeQueryResult>;
}

function fail(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertRecord(value: unknown, code: string): asserts value is Record<string, unknown> {
  if (!isRecord(value)) fail(code);
}

function assertNonEmpty(value: unknown, code: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) fail(code);
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

const QUERY_VALUE_KINDS = ['TEXT', 'NUMBER', 'DATE', 'DATETIME', 'BOOLEAN', 'TAG', 'LIST'] as const;

const SCALAR_QUERY_VALUE_KINDS = ['TEXT', 'NUMBER', 'DATE', 'DATETIME', 'BOOLEAN', 'TAG'] as const;

const SCALAR_PROPERTY_GROUP_KINDS = ['TEXT', 'NUMBER', 'DATE', 'DATETIME', 'BOOLEAN'] as const;

const COMPARISON_OPERATORS = [
  'EQ',
  'NE',
  'LT',
  'LTE',
  'GT',
  'GTE',
  'IS_NULL',
  'IS_NOT_NULL',
  'CONTAINS',
] as const;

/** Scope-only validation for canonical consumers such as durable Folder presentation settings. */
export function validateKnowledgeQueryScope(scope: unknown): asserts scope is KnowledgeQueryScope {
  assertRecord(scope, 'KNOWLEDGE_QUERY_SCOPE_INVALID');
  switch (scope.kind) {
    case 'GLOBAL':
      return;
    case 'SPACE':
      parseContentSpaceId(scope.spaceId);
      return;
    case 'SOURCE':
      parseSourceId(scope.sourceId);
      return;
    case 'FOLDER': {
      parseContentSpaceId(scope.spaceId);
      parseSourceId(scope.sourceId);
      const mount = parseRelativeLocatorScopeKey(scope.mountRelativeScopeKey);
      const folder = parseRelativeLocatorScopeKey(scope.relativeScopeKey);
      if (!relativeLocatorScopeContains(mount, folder))
        fail('KNOWLEDGE_QUERY_FOLDER_OUTSIDE_MOUNT');
      return;
    }
    case 'DIRECTORY':
      parseSourceId(scope.sourceId);
      parseRelativeLocatorKey(scope.relativeDirectoryKey);
      return;
    default:
      fail('KNOWLEDGE_QUERY_SCOPE_INVALID');
  }
}

function validatePropertyField(
  field: Record<string, unknown>,
): asserts field is Record<string, unknown> & KnowledgeQueryPropertyField {
  assertNonEmpty(field.propertyKey, 'KNOWLEDGE_QUERY_PROPERTY_KEY_EMPTY');
  if (!isOneOf(field.valueKind, QUERY_VALUE_KINDS)) fail('KNOWLEDGE_QUERY_VALUE_KIND_INVALID');
  if (field.valueKind === 'LIST') {
    if (!isOneOf(field.elementKind, SCALAR_QUERY_VALUE_KINDS)) {
      fail('KNOWLEDGE_QUERY_LIST_ELEMENT_KIND_INVALID');
    }
  }
}

function validateField(field: unknown): asserts field is KnowledgeQueryField {
  assertRecord(field, 'KNOWLEDGE_QUERY_FIELD_INVALID');
  switch (field.kind) {
    case 'PROPERTY':
      validatePropertyField(field);
      return;
    case 'AVAILABILITY':
    case 'ASSET_KIND':
      if (field.valueKind !== 'TEXT') fail('KNOWLEDGE_QUERY_FIELD_VALUE_KIND_INVALID');
      return;
    default:
      fail('KNOWLEDGE_QUERY_FIELD_INVALID');
  }
}

function valueMatchesKind(value: unknown, kind: ScalarQueryValueKind): boolean {
  switch (kind) {
    case 'NUMBER':
      return typeof value === 'number' && Number.isFinite(value);
    case 'BOOLEAN':
      return typeof value === 'boolean';
    case 'TEXT':
    case 'TAG':
      return typeof value === 'string';
    case 'DATE':
      return isRepresentedDate(value);
    case 'DATETIME':
      return isRepresentedDateTime(value);
  }
}

function validateComparisonFilter(
  filter: Record<string, unknown>,
): asserts filter is Record<string, unknown> & Extract<KnowledgeQueryFilter, { kind: 'COMPARE' }> {
  validateField(filter.field);
  if (!isOneOf(filter.operator, COMPARISON_OPERATORS)) {
    fail('KNOWLEDGE_QUERY_COMPARISON_OPERATOR_INVALID');
  }

  const valueKind = filter.field.valueKind;
  const operator = filter.operator;
  if (operator === 'IS_NULL' || operator === 'IS_NOT_NULL') {
    if (filter.value !== undefined) fail('KNOWLEDGE_QUERY_NULL_OPERATOR_VALUE_FORBIDDEN');
    return;
  }

  if (filter.value === undefined || filter.value === null) {
    fail('KNOWLEDGE_QUERY_COMPARISON_VALUE_REQUIRED');
  }

  if (valueKind === 'LIST') {
    if (operator !== 'CONTAINS') fail('KNOWLEDGE_QUERY_LIST_OPERATOR_INVALID');
    if (!valueMatchesKind(filter.value, filter.field.elementKind)) {
      fail('KNOWLEDGE_QUERY_COMPARISON_VALUE_KIND_INVALID');
    }
    return;
  }

  if (operator === 'CONTAINS') fail('KNOWLEDGE_QUERY_SCALAR_CONTAINS_INVALID');

  const ordered =
    operator === 'LT' || operator === 'LTE' || operator === 'GT' || operator === 'GTE';
  if (ordered && !isOneOf(valueKind, ['NUMBER', 'DATE', 'DATETIME'] as const)) {
    fail('KNOWLEDGE_QUERY_ORDERED_OPERATOR_KIND_INVALID');
  }
  if (!valueMatchesKind(filter.value, valueKind)) {
    fail('KNOWLEDGE_QUERY_COMPARISON_VALUE_KIND_INVALID');
  }
  if (filter.field.kind === 'AVAILABILITY') {
    parseProductAvailability(filter.value);
  }
  if (filter.field.kind === 'ASSET_KIND') {
    parseAssetKind(filter.value);
  }
}

function validateFilter(filter: unknown): asserts filter is KnowledgeQueryFilter {
  assertRecord(filter, 'KNOWLEDGE_QUERY_FILTER_INVALID');
  switch (filter.kind) {
    case 'COMPARE':
      validateComparisonFilter(filter);
      return;
    case 'TAG':
      assertNonEmpty(filter.tag, 'KNOWLEDGE_QUERY_TAG_EMPTY');
      return;
    case 'TEXT':
      assertNonEmpty(filter.query, 'KNOWLEDGE_QUERY_TEXT_EMPTY');
      return;
    case 'AVAILABILITY':
      parseProductAvailability(filter.availability);
      return;
    case 'ASSET_KIND':
      parseAssetKind(filter.assetKind);
      return;
    default:
      fail('KNOWLEDGE_QUERY_FILTER_INVALID');
  }
}

function validateSort(sort: unknown): asserts sort is readonly KnowledgeQuerySort[] {
  if (!Array.isArray(sort)) fail('KNOWLEDGE_QUERY_SORT_INVALID');
  for (const entry of sort) {
    assertRecord(entry, 'KNOWLEDGE_QUERY_SORT_ENTRY_INVALID');
    if (
      isRecord(entry.field) &&
      ['FILE_MODIFIED_TIME', 'FILE_CREATED_TIME', 'FILE_SIZE', 'FILE_TYPE', 'FILE_NAME'].includes(
        String(entry.field.kind),
      )
    ) {
      const expected = entry.field.kind === 'FILE_NAME' ? 'TEXT' : 'NUMBER';
      if (entry.field.valueKind !== expected) fail('KNOWLEDGE_QUERY_FIELD_VALUE_KIND_INVALID');
    } else {
      validateField(entry.field);
    }
    if (entry.field.valueKind === 'LIST') fail('KNOWLEDGE_QUERY_LIST_SORT_INVALID');
    if (entry.direction !== 'ASC' && entry.direction !== 'DESC') {
      fail('KNOWLEDGE_QUERY_SORT_DIRECTION_INVALID');
    }
  }
}

function validateGroupBy(groupBy: unknown): asserts groupBy is KnowledgeQueryGroupBy | undefined {
  if (groupBy === undefined) return;
  assertRecord(groupBy, 'KNOWLEDGE_QUERY_GROUP_INVALID');
  switch (groupBy.kind) {
    case 'DAY':
    case 'MONTH':
    case 'YEAR':
      validateField(groupBy.field);
      if (groupBy.field.valueKind !== 'DATE' && groupBy.field.valueKind !== 'DATETIME') {
        fail('KNOWLEDGE_QUERY_TIME_GROUP_KIND_INVALID');
      }
      return;
    case 'TAG':
      return;
    case 'SCALAR_PROPERTY':
      assertNonEmpty(groupBy.propertyKey, 'KNOWLEDGE_QUERY_GROUP_PROPERTY_KEY_EMPTY');
      if (!isOneOf(groupBy.valueKind, SCALAR_PROPERTY_GROUP_KINDS)) {
        fail('KNOWLEDGE_QUERY_SCALAR_GROUP_KIND_INVALID');
      }
      return;
    default:
      fail('KNOWLEDGE_QUERY_GROUP_INVALID');
  }
}

function validateAggregate(
  aggregate: unknown,
): asserts aggregate is KnowledgeQueryAggregate | undefined {
  if (aggregate === undefined) return;
  assertRecord(aggregate, 'KNOWLEDGE_QUERY_AGGREGATE_INVALID');
  if (!isOneOf(aggregate.kind, ['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'] as const)) {
    fail('KNOWLEDGE_QUERY_AGGREGATE_INVALID');
  }
  if (aggregate.kind === 'COUNT') return;

  validateField(aggregate.field);
  const valueKind = aggregate.field.valueKind;
  if (aggregate.kind === 'SUM' || aggregate.kind === 'AVG') {
    if (valueKind !== 'NUMBER') fail('KNOWLEDGE_QUERY_NUMERIC_AGGREGATE_KIND_INVALID');
    return;
  }
  if (!isOneOf(valueKind, ['NUMBER', 'DATE', 'DATETIME'] as const)) {
    fail('KNOWLEDGE_QUERY_ORDERED_AGGREGATE_KIND_INVALID');
  }
}

function validateTimeRange(
  timeRange: unknown,
): asserts timeRange is KnowledgeQueryTimeRange | undefined {
  if (timeRange === undefined) return;
  assertRecord(timeRange, 'KNOWLEDGE_QUERY_TIME_RANGE_INVALID');
  validateField(timeRange.field);
  if (timeRange.field.valueKind !== 'DATE' && timeRange.field.valueKind !== 'DATETIME') {
    fail('KNOWLEDGE_QUERY_TIME_RANGE_KIND_INVALID');
  }
  assertNonEmpty(timeRange.start, 'KNOWLEDGE_QUERY_TIME_RANGE_START_EMPTY');
  assertNonEmpty(timeRange.end, 'KNOWLEDGE_QUERY_TIME_RANGE_END_EMPTY');
  const timeKind = timeRange.field.valueKind;
  if (!valueMatchesKind(timeRange.start, timeKind))
    fail('KNOWLEDGE_QUERY_TIME_RANGE_START_INVALID');
  if (!valueMatchesKind(timeRange.end, timeKind)) fail('KNOWLEDGE_QUERY_TIME_RANGE_END_INVALID');
  if (
    representedTemporalQueryKey(timeKind, timeRange.start) >
    representedTemporalQueryKey(timeKind, timeRange.end)
  ) {
    fail('KNOWLEDGE_QUERY_TIME_RANGE_ORDER_INVALID');
  }
}

function sameQueryField(left: KnowledgeQueryField, right: KnowledgeQueryField): boolean {
  if (left.kind !== right.kind || left.valueKind !== right.valueKind) return false;
  if (left.kind !== 'PROPERTY' || right.kind !== 'PROPERTY') return true;
  if (left.propertyKey !== right.propertyKey) return false;
  if (left.valueKind === 'LIST' || right.valueKind === 'LIST') {
    return (
      left.valueKind === 'LIST' &&
      right.valueKind === 'LIST' &&
      left.elementKind === right.elementKind
    );
  }
  return true;
}

function hasForbiddenTimezoneField(value: Record<string, unknown>): boolean {
  return (
    Object.prototype.hasOwnProperty.call(value, 'timezone') ||
    Object.prototype.hasOwnProperty.call(value, 'resolvedTimezone') ||
    Object.prototype.hasOwnProperty.call(value, 'timeZone')
  );
}

export function validateKnowledgeQuery(input: unknown): KnowledgeQuery {
  assertRecord(input, 'KNOWLEDGE_QUERY_INVALID');
  if (hasForbiddenTimezoneField(input)) fail('KNOWLEDGE_QUERY_TIMEZONE_FORBIDDEN');

  validateKnowledgeQueryScope(input.scope);

  if (!Array.isArray(input.filters)) fail('KNOWLEDGE_QUERY_FILTERS_INVALID');
  let tagFilterCount = 0;
  for (const filter of input.filters) {
    validateFilter(filter);
    if (filter.kind === 'TAG') tagFilterCount += 1;
  }
  if (tagFilterCount > 1) fail('KNOWLEDGE_QUERY_MULTI_TAG_OPERATOR_REQUIRED');

  validateSort(input.sort);
  if (input.folderUsage === undefined && input.sort.length === 0) {
    fail('KNOWLEDGE_QUERY_SORT_REQUIRED');
  }
  validateGroupBy(input.groupBy);
  validateAggregate(input.aggregate);
  validateTimeRange(input.timeRange);

  if (
    input.folderUsage !== undefined &&
    ((input.folderUsage !== true && input.folderUsage !== 'URL_DETAILS') ||
      input.scope.kind !== 'FOLDER' ||
      input.filters.length !== 0 ||
      input.sort.length !== 0 ||
      input.groupBy !== undefined ||
      input.aggregate !== undefined ||
      input.timeRange !== undefined ||
      input.cursor !== undefined ||
      input.display !== undefined)
  ) {
    fail('KNOWLEDGE_QUERY_FOLDER_USAGE_INVALID');
  }

  if (input.groupBy !== undefined && input.aggregate === undefined) {
    fail('KNOWLEDGE_QUERY_GROUP_REQUIRES_AGGREGATE');
  }

  if (typeof input.includeEmptyBuckets !== 'boolean') {
    fail('KNOWLEDGE_QUERY_INCLUDE_EMPTY_BUCKETS_INVALID');
  }
  if (input.includeEmptyBuckets) {
    const groupBy = input.groupBy;
    if (
      groupBy === undefined ||
      (groupBy.kind !== 'DAY' && groupBy.kind !== 'MONTH' && groupBy.kind !== 'YEAR')
    ) {
      fail('KNOWLEDGE_QUERY_EMPTY_BUCKET_TIME_GROUP_REQUIRED');
    }
    if (input.timeRange === undefined) fail('KNOWLEDGE_QUERY_EMPTY_BUCKET_RANGE_REQUIRED');
    if (!sameQueryField(input.timeRange.field, groupBy.field)) {
      fail('KNOWLEDGE_QUERY_EMPTY_BUCKET_FIELD_MISMATCH');
    }
  }

  if (
    typeof input.limit !== 'number' ||
    !Number.isSafeInteger(input.limit) ||
    input.limit < 0 ||
    input.limit > MAX_KNOWLEDGE_QUERY_LIMIT
  ) {
    fail('KNOWLEDGE_QUERY_LIMIT_INVALID');
  }

  if (input.aggregate !== undefined && input.cursor !== undefined) {
    fail('KNOWLEDGE_QUERY_AGGREGATE_CURSOR_FORBIDDEN');
  }
  if (input.cursor !== undefined) assertNonEmpty(input.cursor, 'KNOWLEDGE_QUERY_CURSOR_EMPTY');
  if (input.display !== undefined) {
    assertRecord(input.display, 'KNOWLEDGE_QUERY_DISPLAY_INVALID');
    if (input.aggregate !== undefined) fail('KNOWLEDGE_QUERY_DISPLAY_ROWS_ONLY');
    if (
      typeof input.display.tags !== 'boolean' ||
      typeof input.display.propertyCatalog !== 'boolean' ||
      !Array.isArray(input.display.propertyKeys)
    )
      fail('KNOWLEDGE_QUERY_DISPLAY_INVALID');
    for (const key of input.display.propertyKeys)
      assertNonEmpty(key, 'KNOWLEDGE_QUERY_PROPERTY_KEY_EMPTY');
    if (new Set(input.display.propertyKeys).size !== input.display.propertyKeys.length)
      fail('KNOWLEDGE_QUERY_DISPLAY_PROPERTY_DUPLICATE');
    for (const option of [
      'fullMarkdown',
      'bodyReferences',
      'fileFacts',
      'orderedMetadata',
      'coverCandidates',
    ]) {
      if (input.display[option] !== undefined && typeof input.display[option] !== 'boolean')
        fail('KNOWLEDGE_QUERY_DISPLAY_INVALID');
    }
    if (input.display.bodyReferences && input.display.fullMarkdown !== true)
      fail('KNOWLEDGE_QUERY_DISPLAY_REFERENCES_REQUIRE_FULL_MARKDOWN');
    if (input.display.orderedMetadata && input.display.fullMarkdown !== true)
      fail('KNOWLEDGE_QUERY_DISPLAY_ORDER_REQUIRE_FULL_MARKDOWN');
    if (input.display.host !== undefined) {
      assertRecord(input.display.host, 'KNOWLEDGE_QUERY_HOST_DISPLAY_INVALID');
      for (const field of ['location', 'links', 'backlinks']) {
        if (typeof input.display.host[field] !== 'boolean')
          fail('KNOWLEDGE_QUERY_HOST_DISPLAY_INVALID');
      }
    }
  }

  const query = input as unknown as KnowledgeQuery;
  if (query.limit === 0) {
    const display = query.display;
    if (
      !display?.propertyCatalog ||
      query.cursor !== undefined ||
      display.propertyKeys.length ||
      display.tags ||
      display.fullMarkdown ||
      display.bodyReferences ||
      display.fileFacts ||
      display.orderedMetadata ||
      display.coverCandidates ||
      display.host
    )
      fail('KNOWLEDGE_QUERY_LIMIT_INVALID');
  }
  return query;
}
