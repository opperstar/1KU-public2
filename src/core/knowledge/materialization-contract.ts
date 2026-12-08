/**
 * OWNER CONTRACT — Product Knowledge materialization contract Owner.
 * Owns: structured-clone-safe Product materialization DTOs, IPC validation, and repository intent.
 * Does not own: Source/path inference, Markdown/media parsing, SQL/Drizzle, database paths, or Host I/O.
 * Producers map already-approved D01/D02/D03 facts into this contract; consumers must not add
 * parallel persisted/public Product semantics outside the owning PLAN/domain model.
 */
import type { MarkdownProjectedValue, MarkdownReadFacts } from '@/core/markdown';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import { normalizeTag } from '@/core/tags/tag';
import {
  parseRelativeLocatorKey,
  parseRelativeLocatorScopeKey,
  type RelativeLocatorKey,
} from '@/core/sources/relative-locator-key';
import { parseLibraryId, type LibraryId } from './library-id';
import {
  parseAssetKind,
  parseItemPresence,
  parseSourceAvailability,
  parseSourceBindingKind,
  parseSourceId,
  type AssetKind,
  type ItemPresence,
  type SourceAvailability,
  type SourceBindingKind,
  type SourceId,
} from './product-model';

export const MATERIALIZATION_SCOPE_RESULTS = [
  'POSITIVE_ONLY',
  'COMPLETE_SUCCESS',
  'INCOMPLETE',
] as const;
export type MaterializationScopeResult = (typeof MATERIALIZATION_SCOPE_RESULTS)[number];

export type MaterializationStage = 'DISCOVERY' | 'CONTENT';
export const SOURCE_ACQUISITION_PAGE_LIMIT = 128;

export const MATERIALIZATION_NEGATIVE_ADMISSIONS = ['NONE', 'CONFIRMED_LOCAL_ABSENCE'] as const;
export type MaterializationNegativeAdmission = (typeof MATERIALIZATION_NEGATIVE_ADMISSIONS)[number];

export interface KnowledgeSourceBindingSnapshot {
  readonly targetKind?: 'DIRECTORY' | 'FILE';
  readonly kind: SourceBindingKind;
  readonly locator: string;
  readonly locatorKey: string;
  readonly rootRealPath?: string;
}

/** One binding equality for committed materialization and its Source handoff. */
export function sameKnowledgeSourceBinding(
  left: KnowledgeSourceBindingSnapshot | null | undefined,
  right: KnowledgeSourceBindingSnapshot | null | undefined,
): boolean {
  return (
    left?.kind === right?.kind &&
    left?.locator === right?.locator &&
    left?.locatorKey === right?.locatorKey &&
    (left?.rootRealPath ?? null) === (right?.rootRealPath ?? null)
  );
}

export type KnowledgeSourceSnapshot =
  | {
      readonly sourceId: SourceId;
      readonly availability: 'UNBOUND';
      readonly targetKind?: 'DIRECTORY' | 'FILE';
      readonly binding?: never;
    }
  | {
      readonly sourceId: SourceId;
      readonly availability: Exclude<SourceAvailability, 'UNBOUND'>;
      readonly targetKind?: 'DIRECTORY' | 'FILE';
      readonly binding: KnowledgeSourceBindingSnapshot;
    };

export interface KnowledgeMarkdownEntrySnapshot {
  readonly propertyKey: string;
  readonly value: MarkdownProjectedValue;
}

export interface KnowledgeMarkdownInlineTagSnapshot {
  readonly canonicalKey: string;
}

export type KnowledgeMarkdownProjectionSnapshot = { readonly facts?: MarkdownReadFacts } & (
  | {
      readonly status: 'NONE';
      readonly inlineTags: readonly KnowledgeMarkdownInlineTagSnapshot[];
    }
  | {
      readonly status: 'MALFORMED';
      readonly inlineTags: readonly KnowledgeMarkdownInlineTagSnapshot[];
    }
  | {
      readonly status: 'VALID';
      readonly entries: readonly KnowledgeMarkdownEntrySnapshot[];
      readonly inlineTags: readonly KnowledgeMarkdownInlineTagSnapshot[];
    }
);

export interface KnowledgeImageMediaFacts {
  readonly format: string;
  readonly mimeType?: string;
  readonly width?: number;
  readonly height?: number;
  readonly orientation?: number;
  readonly capturedAt?: string;
  readonly cameraMake?: string;
  readonly cameraModel?: string;
  readonly lensMake?: string;
  readonly lensModel?: string;
  readonly fNumber?: number;
  readonly exposureTime?: string;
  readonly iso?: number;
  readonly focalLengthMm?: number;
  readonly gpsLatitude?: number;
  readonly gpsLongitude?: number;
  readonly isAnimated: boolean;
  readonly embeddedPreviewAvailable: boolean;
}

export interface KnowledgeVideoMediaFacts {
  readonly container: string;
  readonly codec?: string;
  readonly mimeType?: string;
  readonly durationSeconds?: number;
  readonly width?: number;
  readonly height?: number;
  readonly rotation?: number;
  readonly frameRate?: number;
  readonly frameRateEstimated?: boolean;
}

export interface KnowledgeAudioMediaFacts {
  readonly container: string;
  readonly codec?: string;
  readonly mimeType?: string;
  readonly durationSeconds?: number;
  readonly sampleRate?: number;
  readonly channelCount?: number;
  readonly title?: string;
  readonly artist?: string;
  readonly album?: string;
  readonly year?: number;
  readonly genre?: string;
}

export type KnowledgeMediaOutcome =
  | {
      readonly status: 'supported';
      readonly kind: 'image';
      readonly facts: KnowledgeImageMediaFacts;
    }
  | {
      readonly status: 'supported';
      readonly kind: 'video';
      readonly facts: KnowledgeVideoMediaFacts;
    }
  | {
      readonly status: 'supported';
      readonly kind: 'audio';
      readonly facts: KnowledgeAudioMediaFacts;
    }
  | { readonly status: 'unsupported' | 'corrupt' | 'stale' }
  | { readonly status: 'io-error'; readonly failure: string };

export interface KnowledgeMaterializationItem {
  readonly itemId: ItemId;
  readonly relativeLocator: string;
  readonly relativeLocatorKey: RelativeLocatorKey;
  readonly presence: ItemPresence;
  readonly assetKind: AssetKind;
  readonly sizeBytes?: number | null;
  readonly mtimeMs?: number | null;
  readonly birthtimeMs?: number | null;
  readonly contentSha256?: string | null;
  readonly markdown?: KnowledgeMarkdownProjectionSnapshot;
  readonly media?: KnowledgeMediaOutcome;
  readonly contentChanged?: boolean;
  /** Discovery knows whether this path needs a later content projection, never codec support. */
  readonly contentRequired?: boolean;
  readonly expectedProductLocation?: {
    readonly sourceId: SourceId;
    readonly relativeLocatorKey: RelativeLocatorKey;
    readonly presence: ItemPresence;
    readonly lastSeenRevision?: number;
  };
}

export interface KnowledgeMaterializationBatch {
  /** Ordinary projection callers publish CONTENT; Source discovery explicitly selects DISCOVERY. */
  readonly stage?: MaterializationStage;
  readonly libraryId: LibraryId;
  readonly source: KnowledgeSourceSnapshot;
  readonly expectedBaseRevision: number;
  /** Lower bound inherited from retained DeviceState so post-rebuild revisions stay monotonic. */
  readonly revisionFloor?: number;
  readonly scopeResult: MaterializationScopeResult;
  readonly negativeAdmission: MaterializationNegativeAdmission;
  readonly items: readonly KnowledgeMaterializationItem[];
  readonly itemAbsences?: readonly {
    readonly itemId: ItemId;
    readonly relativeLocatorKey: RelativeLocatorKey;
  }[];
}

export interface KnowledgeMaterializationCommittedResult {
  readonly status: 'COMMITTED';
  readonly committedRevision: number;
  /** Presentation deltas; bookkeeping revisions alone do not invalidate consumers. */
  readonly changedItemIds?: readonly ItemId[];
  readonly sourceChanged?: boolean;
  readonly initialWebPreviewItemIds?: readonly ItemId[];
  readonly dailyWebCoverItems?: readonly {
    readonly itemId: ItemId;
    readonly bodySha256: string;
    readonly addedWebUrls: readonly string[];
    readonly observedAt: number;
  }[];
}

export interface KnowledgeMaterializationStaleResult {
  readonly status: 'STALE';
  readonly currentRevision: number;
}

export type KnowledgeMaterializationResult =
  | KnowledgeMaterializationCommittedResult
  | KnowledgeMaterializationStaleResult;

function fail(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown, code: string): Record<string, unknown> {
  if (!isRecord(value)) fail(code);
  return value;
}

function nonEmpty(value: unknown, code: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) fail(code);
  return value;
}

function optionalText(value: unknown, code: string): void {
  if (value !== undefined && (typeof value !== 'string' || value.length === 0)) fail(code);
}

function optionalFinite(
  value: unknown,
  code: string,
  minimum = 0,
  maximum = Number.POSITIVE_INFINITY,
): void {
  if (value !== undefined && value !== null) {
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < minimum ||
      value > maximum
    ) {
      fail(code);
    }
  }
}

function optionalPositive(value: unknown, code: string): void {
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
    fail(code);
  }
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], code: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) fail(code);
  return value as T;
}

export function validateProjectedValue(input: unknown): asserts input is MarkdownProjectedValue {
  const value = record(input, 'MATERIALIZATION_MARKDOWN_VALUE_INVALID');
  const kind = value.kind;
  if (typeof value.raw !== 'string') fail('MATERIALIZATION_MARKDOWN_RAW_INVALID');
  switch (kind) {
    case 'Null':
      return;
    case 'Boolean':
      if (typeof value.value !== 'boolean') fail('MATERIALIZATION_MARKDOWN_BOOLEAN_INVALID');
      return;
    case 'Number':
      if (typeof value.value !== 'number' || !Number.isFinite(value.value)) {
        fail('MATERIALIZATION_MARKDOWN_NUMBER_INVALID');
      }
      return;
    case 'Date':
    case 'DateTime':
    case 'Text':
      if (typeof value.value !== 'string') fail('MATERIALIZATION_MARKDOWN_TEXT_INVALID');
      return;
    case 'Tag': {
      if (typeof value.value !== 'string') fail('MATERIALIZATION_MARKDOWN_TAG_INVALID');
      const canonicalKey = nonEmpty(value.canonicalKey, 'MATERIALIZATION_MARKDOWN_TAG_KEY_INVALID');
      if (normalizeTag(value.value) !== canonicalKey) {
        fail('MATERIALIZATION_MARKDOWN_TAG_KEY_INVALID');
      }
      return;
    }
    case 'List':
      if (!Array.isArray(value.items)) fail('MATERIALIZATION_MARKDOWN_LIST_INVALID');
      for (const item of value.items) validateProjectedValue(item);
      return;
    case 'Opaque':
      return;
    default:
      fail('MATERIALIZATION_MARKDOWN_VALUE_INVALID');
  }
}

function validateMarkdown(input: unknown): asserts input is KnowledgeMarkdownProjectionSnapshot {
  const markdown = record(input, 'MATERIALIZATION_MARKDOWN_INVALID');
  const status = oneOf(
    markdown.status,
    ['NONE', 'MALFORMED', 'VALID'] as const,
    'MATERIALIZATION_MARKDOWN_STATUS_INVALID',
  );
  if (!Array.isArray(markdown.inlineTags)) fail('MATERIALIZATION_INLINE_TAGS_INVALID');
  for (const tagInput of markdown.inlineTags) {
    const tag = record(tagInput, 'MATERIALIZATION_INLINE_TAG_INVALID');
    const canonicalKey = nonEmpty(tag.canonicalKey, 'MATERIALIZATION_INLINE_TAG_KEY_INVALID');
    if (normalizeTag(canonicalKey) !== canonicalKey) {
      fail('MATERIALIZATION_INLINE_TAG_KEY_INVALID');
    }
  }
  if (status === 'VALID') {
    if (!Array.isArray(markdown.entries)) fail('MATERIALIZATION_MARKDOWN_ENTRIES_INVALID');
    for (const entryInput of markdown.entries) {
      const entry = record(entryInput, 'MATERIALIZATION_MARKDOWN_ENTRY_INVALID');
      nonEmpty(entry.propertyKey, 'MATERIALIZATION_PROPERTY_KEY_INVALID');
      validateProjectedValue(entry.value);
    }
  } else if (markdown.entries !== undefined) {
    fail('MATERIALIZATION_MARKDOWN_ENTRIES_FORBIDDEN');
  }
  if (markdown.facts !== undefined) {
    const facts = record(markdown.facts, 'MATERIALIZATION_MARKDOWN_FACTS_INVALID');
    if (facts.version !== 1) fail('MATERIALIZATION_MARKDOWN_FACTS_VERSION_INVALID');
    oneOf(
      facts.propertiesCoverage,
      ['COMPLETE', 'PARTIAL', 'FAILED'] as const,
      'MATERIALIZATION_MARKDOWN_COVERAGE_INVALID',
    );
    oneOf(
      facts.referencesCoverage,
      ['COMPLETE', 'PARTIAL', 'FAILED'] as const,
      'MATERIALIZATION_MARKDOWN_COVERAGE_INVALID',
    );
    if (!Array.isArray(facts.references)) fail('MATERIALIZATION_MARKDOWN_REFERENCES_INVALID');
    const propertyReferences = facts.propertyReferences ?? [];
    if (!Array.isArray(propertyReferences)) fail('MATERIALIZATION_MARKDOWN_REFERENCES_INVALID');
    for (const reference of propertyReferences)
      nonEmpty(
        record(reference, 'MATERIALIZATION_MARKDOWN_REFERENCE_INVALID').propertyKey,
        'MATERIALIZATION_PROPERTY_KEY_INVALID',
      );
    for (const referenceInput of [...facts.references, ...propertyReferences]) {
      const reference = record(referenceInput, 'MATERIALIZATION_MARKDOWN_REFERENCE_INVALID');
      oneOf(
        reference.syntax,
        [
          'MARKDOWN_LINK',
          'MARKDOWN_IMAGE',
          'WIKI_LINK',
          'WIKI_EMBED',
          'AUTOLINK',
          'BARE_URL',
          'HTML_WEB_URL',
        ] as const,
        'MATERIALIZATION_MARKDOWN_REFERENCE_SYNTAX_INVALID',
      );
      nonEmpty(reference.target, 'MATERIALIZATION_MARKDOWN_REFERENCE_TARGET_INVALID');
      if (
        typeof reference.raw !== 'string' ||
        typeof reference.isEmbed !== 'boolean' ||
        (reference.label !== null && typeof reference.label !== 'string')
      )
        fail('MATERIALIZATION_MARKDOWN_REFERENCE_INVALID');
    }
    if (status === 'MALFORMED' && facts.propertiesCoverage === 'COMPLETE')
      fail('MATERIALIZATION_MARKDOWN_COVERAGE_INVALID');
  }
}

function validateImageFacts(input: unknown): void {
  const facts = record(input, 'MATERIALIZATION_MEDIA_FACTS_INVALID');
  nonEmpty(facts.format, 'MATERIALIZATION_MEDIA_FORMAT_INVALID');
  optionalText(facts.mimeType, 'MATERIALIZATION_MEDIA_MIME_INVALID');
  optionalPositive(facts.width, 'MATERIALIZATION_MEDIA_WIDTH_INVALID');
  optionalPositive(facts.height, 'MATERIALIZATION_MEDIA_HEIGHT_INVALID');
  if (
    facts.orientation !== undefined &&
    (!Number.isInteger(facts.orientation) ||
      Number(facts.orientation) < 1 ||
      Number(facts.orientation) > 8)
  ) {
    fail('MATERIALIZATION_MEDIA_ORIENTATION_INVALID');
  }
  optionalText(facts.capturedAt, 'MATERIALIZATION_MEDIA_CAPTURED_AT_INVALID');
  optionalText(facts.cameraMake, 'MATERIALIZATION_MEDIA_CAMERA_MAKE_INVALID');
  optionalText(facts.cameraModel, 'MATERIALIZATION_MEDIA_CAMERA_MODEL_INVALID');
  optionalText(facts.lensMake, 'MATERIALIZATION_MEDIA_LENS_MAKE_INVALID');
  optionalText(facts.lensModel, 'MATERIALIZATION_MEDIA_LENS_MODEL_INVALID');
  optionalPositive(facts.fNumber, 'MATERIALIZATION_MEDIA_F_NUMBER_INVALID');
  optionalPositive(facts.focalLengthMm, 'MATERIALIZATION_MEDIA_FOCAL_LENGTH_INVALID');
  if (facts.iso !== undefined && (!Number.isInteger(facts.iso) || Number(facts.iso) <= 0))
    fail('MATERIALIZATION_MEDIA_ISO_INVALID');
  if (
    facts.exposureTime !== undefined &&
    (typeof facts.exposureTime !== 'string' ||
      !/^[1-9]\d*(?:\/[1-9]\d*)?$/u.test(facts.exposureTime))
  )
    fail('MATERIALIZATION_MEDIA_EXPOSURE_TIME_INVALID');
  optionalFinite(facts.gpsLatitude, 'MATERIALIZATION_MEDIA_GPS_LATITUDE_INVALID', -90, 90);
  optionalFinite(facts.gpsLongitude, 'MATERIALIZATION_MEDIA_GPS_LONGITUDE_INVALID', -180, 180);
  if (typeof facts.isAnimated !== 'boolean') fail('MATERIALIZATION_MEDIA_ANIMATED_INVALID');
  if (typeof facts.embeddedPreviewAvailable !== 'boolean') {
    fail('MATERIALIZATION_MEDIA_EMBEDDED_PREVIEW_INVALID');
  }
}

function validateVideoFacts(input: unknown): void {
  const facts = record(input, 'MATERIALIZATION_MEDIA_FACTS_INVALID');
  nonEmpty(facts.container, 'MATERIALIZATION_MEDIA_FORMAT_INVALID');
  optionalText(facts.codec, 'MATERIALIZATION_MEDIA_CODEC_INVALID');
  optionalText(facts.mimeType, 'MATERIALIZATION_MEDIA_MIME_INVALID');
  optionalPositive(facts.durationSeconds, 'MATERIALIZATION_MEDIA_DURATION_INVALID');
  optionalPositive(facts.width, 'MATERIALIZATION_MEDIA_WIDTH_INVALID');
  optionalPositive(facts.height, 'MATERIALIZATION_MEDIA_HEIGHT_INVALID');
  optionalFinite(facts.rotation, 'MATERIALIZATION_MEDIA_ROTATION_INVALID');
  optionalPositive(facts.frameRate, 'MATERIALIZATION_MEDIA_FRAME_RATE_INVALID');
  if (
    facts.frameRateEstimated !== undefined &&
    (typeof facts.frameRateEstimated !== 'boolean' || facts.frameRate === undefined)
  )
    fail('MATERIALIZATION_MEDIA_FRAME_RATE_ESTIMATED_INVALID');
}

function validateAudioFacts(input: unknown): void {
  const facts = record(input, 'MATERIALIZATION_MEDIA_FACTS_INVALID');
  nonEmpty(facts.container, 'MATERIALIZATION_MEDIA_FORMAT_INVALID');
  optionalText(facts.codec, 'MATERIALIZATION_MEDIA_CODEC_INVALID');
  optionalText(facts.mimeType, 'MATERIALIZATION_MEDIA_MIME_INVALID');
  optionalPositive(facts.durationSeconds, 'MATERIALIZATION_MEDIA_DURATION_INVALID');
  optionalPositive(facts.sampleRate, 'MATERIALIZATION_MEDIA_SAMPLE_RATE_INVALID');
  optionalPositive(facts.channelCount, 'MATERIALIZATION_MEDIA_CHANNEL_COUNT_INVALID');
  optionalText(facts.title, 'MATERIALIZATION_MEDIA_AUDIO_TITLE_INVALID');
  optionalText(facts.artist, 'MATERIALIZATION_MEDIA_AUDIO_ARTIST_INVALID');
  optionalText(facts.album, 'MATERIALIZATION_MEDIA_AUDIO_ALBUM_INVALID');
  optionalText(facts.genre, 'MATERIALIZATION_MEDIA_AUDIO_GENRE_INVALID');
  if (
    facts.year !== undefined &&
    (!Number.isInteger(facts.year) || Number(facts.year) < 1000 || Number(facts.year) > 9999)
  )
    fail('MATERIALIZATION_MEDIA_AUDIO_YEAR_INVALID');
}

function validateMedia(input: unknown): asserts input is KnowledgeMediaOutcome {
  const media = record(input, 'MATERIALIZATION_MEDIA_INVALID');
  const status = oneOf(
    media.status,
    ['supported', 'unsupported', 'corrupt', 'io-error', 'stale'] as const,
    'MATERIALIZATION_MEDIA_STATUS_INVALID',
  );
  if (status === 'io-error') {
    nonEmpty(media.failure, 'MATERIALIZATION_MEDIA_FAILURE_INVALID');
    return;
  }
  if (status !== 'supported') return;
  const kind = oneOf(
    media.kind,
    ['image', 'video', 'audio'] as const,
    'MATERIALIZATION_MEDIA_KIND_INVALID',
  );
  if (kind === 'image') validateImageFacts(media.facts);
  if (kind === 'video') validateVideoFacts(media.facts);
  if (kind === 'audio') validateAudioFacts(media.facts);
}

function validateAssetEvidence(item: Record<string, unknown>, stage: MaterializationStage): void {
  const assetKind = parseAssetKind(item.assetKind);
  if (stage === 'DISCOVERY') {
    if (item.contentChanged !== undefined && typeof item.contentChanged !== 'boolean')
      fail('MATERIALIZATION_CONTENT_CHANGED_INVALID');
    if (item.markdown !== undefined || item.media !== undefined)
      fail('MATERIALIZATION_DISCOVERY_CONTENT_FORBIDDEN');
    if (typeof item.contentRequired !== 'boolean')
      fail('MATERIALIZATION_DISCOVERY_CONTENT_REQUIRED_INVALID');
    if (item.contentChanged !== false && assetKind !== 'MARKDOWN' && assetKind !== 'OTHER_FILE')
      fail('MATERIALIZATION_DISCOVERY_ASSET_KIND_INVALID');
    return;
  }
  if (item.contentRequired !== undefined) fail('MATERIALIZATION_CONTENT_REQUIRED_STAGE_INVALID');
  if (item.contentChanged === false) {
    if (item.markdown !== undefined || item.media !== undefined) {
      fail('MATERIALIZATION_UNCHANGED_CONTENT_EVIDENCE_FORBIDDEN');
    }
    return;
  }
  if (item.contentChanged !== undefined) fail('MATERIALIZATION_CONTENT_CHANGED_INVALID');
  const hasMarkdown = item.markdown !== undefined;
  const media = item.media;
  const supportedKind =
    isRecord(media) && media.status === 'supported' && typeof media.kind === 'string'
      ? media.kind
      : undefined;
  if (hasMarkdown && supportedKind !== undefined) fail('MATERIALIZATION_ASSET_KIND_CONFLICT');
  const expected: AssetKind = hasMarkdown
    ? 'MARKDOWN'
    : supportedKind === 'image'
      ? 'IMAGE'
      : supportedKind === 'video'
        ? 'VIDEO'
        : supportedKind === 'audio'
          ? 'AUDIO'
          : 'OTHER_FILE';
  if (assetKind !== expected) fail('MATERIALIZATION_ASSET_KIND_CONFLICT');
}

function validateItem(
  input: unknown,
  stage: MaterializationStage,
): asserts input is KnowledgeMaterializationItem {
  const item = record(input, 'MATERIALIZATION_ITEM_INVALID');
  parseItemId(item.itemId);
  nonEmpty(item.relativeLocator, 'MATERIALIZATION_RELATIVE_LOCATOR_INVALID');
  parseRelativeLocatorKey(item.relativeLocatorKey);
  parseItemPresence(item.presence);
  parseAssetKind(item.assetKind);
  if (item.sizeBytes !== undefined && item.sizeBytes !== null) {
    if (!Number.isSafeInteger(item.sizeBytes) || Number(item.sizeBytes) < 0) {
      fail('MATERIALIZATION_SIZE_INVALID');
    }
  }
  optionalFinite(item.mtimeMs, 'MATERIALIZATION_MTIME_INVALID', Number.NEGATIVE_INFINITY);
  optionalFinite(item.birthtimeMs, 'MATERIALIZATION_BIRTHTIME_INVALID', Number.NEGATIVE_INFINITY);
  if (
    item.contentSha256 !== undefined &&
    item.contentSha256 !== null &&
    (typeof item.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(item.contentSha256))
  ) {
    fail('MATERIALIZATION_CONTENT_SHA256_INVALID');
  }
  if (item.markdown !== undefined) validateMarkdown(item.markdown);
  if (item.media !== undefined) validateMedia(item.media);
  if (item.expectedProductLocation !== undefined) {
    const expected = record(
      item.expectedProductLocation,
      'MATERIALIZATION_EXPECTED_PRODUCT_LOCATION_INVALID',
    );
    parseSourceId(expected.sourceId);
    parseRelativeLocatorKey(expected.relativeLocatorKey);
    parseItemPresence(expected.presence);
    if (
      expected.lastSeenRevision !== undefined &&
      (!Number.isSafeInteger(expected.lastSeenRevision) || Number(expected.lastSeenRevision) < 1)
    )
      fail('MATERIALIZATION_EXPECTED_ITEM_REVISION_INVALID');
  }
  validateAssetEvidence(item, stage);
}

function validateSource(input: unknown): asserts input is KnowledgeSourceSnapshot {
  const source = record(input, 'MATERIALIZATION_SOURCE_INVALID');
  const sourceId = parseSourceId(source.sourceId);
  if (
    source.targetKind !== undefined &&
    source.targetKind !== 'DIRECTORY' &&
    source.targetKind !== 'FILE'
  )
    fail('MATERIALIZATION_SOURCE_TARGET_KIND_INVALID');
  if (source.parentSourceId !== undefined) {
    const parent = parseSourceId(source.parentSourceId);
    if (parent === sourceId) fail('SOURCE_PARENT_CYCLE');
  }
  const availability = parseSourceAvailability(source.availability);
  if (availability === 'UNBOUND' && source.binding !== undefined) {
    fail('MATERIALIZATION_UNBOUND_BINDING_FORBIDDEN');
  }
  if (availability !== 'UNBOUND' && source.binding === undefined) {
    fail('MATERIALIZATION_SOURCE_BINDING_REQUIRED');
  }
  if (source.binding !== undefined) {
    const binding = record(source.binding, 'MATERIALIZATION_SOURCE_BINDING_INVALID');
    if (
      binding.targetKind !== undefined &&
      binding.targetKind !== 'DIRECTORY' &&
      binding.targetKind !== 'FILE'
    )
      fail('MATERIALIZATION_SOURCE_BINDING_TARGET_KIND_INVALID');
    parseSourceBindingKind(binding.kind);
    if (
      binding.kind === 'VAULT_RELATIVE' &&
      (source.targetKind ?? binding.targetKind ?? 'DIRECTORY') === 'DIRECTORY'
    ) {
      parseRelativeLocatorScopeKey(binding.locator);
      parseRelativeLocatorScopeKey(binding.locatorKey);
    } else {
      nonEmpty(binding.locator, 'MATERIALIZATION_SOURCE_LOCATOR_INVALID');
      nonEmpty(binding.locatorKey, 'MATERIALIZATION_SOURCE_LOCATOR_KEY_INVALID');
    }
    optionalText(binding.rootRealPath, 'MATERIALIZATION_SOURCE_ROOT_REAL_PATH_INVALID');
  }
}

export function validateKnowledgeMaterializationBatch(
  input: unknown,
): KnowledgeMaterializationBatch {
  const batch = record(input, 'MATERIALIZATION_BATCH_INVALID');
  const stage = oneOf(
    batch.stage ?? 'CONTENT',
    ['DISCOVERY', 'CONTENT'] as const,
    'MATERIALIZATION_STAGE_INVALID',
  );
  parseLibraryId(batch.libraryId);
  validateSource(batch.source);
  if (!Number.isSafeInteger(batch.expectedBaseRevision) || Number(batch.expectedBaseRevision) < 0) {
    fail('MATERIALIZATION_EXPECTED_BASE_REVISION_INVALID');
  }
  if (batch.revisionFloor !== undefined) {
    if (!Number.isSafeInteger(batch.revisionFloor) || Number(batch.revisionFloor) < 0) {
      fail('MATERIALIZATION_REVISION_FLOOR_INVALID');
    }
    if (Number(batch.revisionFloor) < Number(batch.expectedBaseRevision)) {
      fail('MATERIALIZATION_REVISION_FLOOR_BELOW_BASE');
    }
  }
  const scopeResult = oneOf(
    batch.scopeResult,
    MATERIALIZATION_SCOPE_RESULTS,
    'MATERIALIZATION_SCOPE_RESULT_INVALID',
  );
  const negativeAdmission = oneOf(
    batch.negativeAdmission,
    MATERIALIZATION_NEGATIVE_ADMISSIONS,
    'MATERIALIZATION_NEGATIVE_ADMISSION_INVALID',
  );
  if (negativeAdmission === 'CONFIRMED_LOCAL_ABSENCE' && scopeResult !== 'COMPLETE_SUCCESS') {
    fail('MATERIALIZATION_NEGATIVE_ADMISSION_SCOPE_INVALID');
  }
  if (stage === 'DISCOVERY' && negativeAdmission !== 'NONE')
    fail('MATERIALIZATION_DISCOVERY_NEGATIVE_SCOPE_FORBIDDEN');
  if (!Array.isArray(batch.items)) fail('MATERIALIZATION_ITEMS_INVALID');
  const seenItems = new Set<string>();
  const seenPresentLocators = new Set<string>();
  for (const item of batch.items) {
    validateItem(item, stage);
    if (seenItems.has(item.itemId)) fail('MATERIALIZATION_DUPLICATE_ITEM_ID');
    seenItems.add(item.itemId);
    if (item.presence === 'PRESENT') {
      if (seenPresentLocators.has(item.relativeLocatorKey)) {
        fail('MATERIALIZATION_DUPLICATE_PRESENT_LOCATOR');
      }
      seenPresentLocators.add(item.relativeLocatorKey);
    }
  }
  if (batch.itemAbsences !== undefined) {
    if (scopeResult !== 'POSITIVE_ONLY' || negativeAdmission !== 'NONE') {
      fail('MATERIALIZATION_ITEM_ABSENCE_SCOPE_INVALID');
    }
    if (!Array.isArray(batch.itemAbsences)) fail('MATERIALIZATION_ITEM_ABSENCES_INVALID');
    const seenAbsences = new Set<string>();
    for (const absenceInput of batch.itemAbsences) {
      const absence = record(absenceInput, 'MATERIALIZATION_ITEM_ABSENCE_INVALID');
      const itemId = parseItemId(absence.itemId);
      parseRelativeLocatorKey(absence.relativeLocatorKey);
      if (seenAbsences.has(itemId)) fail('MATERIALIZATION_DUPLICATE_ITEM_ABSENCE');
      seenAbsences.add(itemId);
      if (seenItems.has(itemId)) fail('MATERIALIZATION_PRESENT_ABSENT_CONFLICT');
    }
  }
  return input as KnowledgeMaterializationBatch;
}
