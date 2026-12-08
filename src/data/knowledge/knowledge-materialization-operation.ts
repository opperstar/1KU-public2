/**
 * OWNER CONTRACT — Product Knowledge materialization operation Owner.
 * Owns: Worker-local mapping of validated Product materialization DTOs into the rebuildable
 * Product schema within Main commit, plus derived committed Source topology in existing
 * Product Source rows. Materialization still owns revision admission, typed D02 projection, Tag
 * membership, D03 fact replacement/preservation and local-missing inference. Main owns commit.
 * Complete source values, ordered body references and representation coverage extend the same
 * Core DTO and owning transaction; typed admission remains distinct from full display capability.
 * Does not own: Source/path topology inference, D02/D03 parsing/providers, DatabasePort/Worker
 * lifecycle, Product database paths, E01 query translation, or independent business writes.
 * @hard-rule Mount scope materialization reuses space-mount-projection.ts coordinates/transforms;
 * consumers extend that contract and Main commit, never copy projection writes or Host path inference.
 */
import { ikuKanbanWebUrlKey } from '@/core/1ku-kanban/card-values';
import {
  isExplicitMarkdownLocalTarget,
  markdownLocalTargetName,
} from '@/data/markdown/markdown-local-file-url';
import { visibleItemSQL } from './product-asset-visibility';
import {
  markdownFileNameKey,
  markdownLocalLinkCandidates,
} from '@/core/markdown/markdown-contract';
import { isIkuKanbanCoverAttachment } from '@/core/1ku-kanban/attachment-contract';
import {
  isRepresentedDate,
  isRepresentedDateTime,
  representedDateTimeQueryKey,
  readMarkdownBodyRangeFacts,
  readMetadataCoverCandidateRepresentation,
  hasMarkdownRepresentation,
  isMarkdownBodyWebReference,
  MARKDOWN_CONTENT_REFERENCE_KINDS,
  METADATA_COVER_CANDIDATE_VERSION,
  type MarkdownContentReferenceKind,
  type MarkdownProjectedValue,
} from '@/core/markdown';
import {
  validateKnowledgeMaterializationBatch,
  sameKnowledgeSourceBinding,
  type KnowledgeSourceBindingSnapshot,
  type KnowledgeMarkdownProjectionSnapshot,
  type KnowledgeMaterializationItem,
  type KnowledgeMediaOutcome,
  type KnowledgeMaterializationResult,
} from '@/core/knowledge/materialization-contract';
import {
  parseSourceId,
  parseContentSpaceId,
  type AssetKind,
  type MetadataState,
  type SourceId,
} from '@/core/knowledge/product-model';
import { parseRelativeLocatorKey } from '@/core/sources/relative-locator-key';
import { isProductSourceDescendantOf } from '@/core/knowledge/product-source-contract';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import { TAG_CANONICAL_RECIPE_VERSION } from '@/core/tags/tag';
import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  inArray,
  lt,
  ne,
  or,
  sql,
  type SQLWrapper,
} from 'drizzle-orm';
import { mapProductRowToKnowledgeItemReference } from './product-row-reference-mapper';
import { fileNoteProjection } from './file-fields-operation';
import { clearedAttachmentCover } from './1ku-kanban/attachment-membership';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { alias } from 'drizzle-orm/sqlite-core';
import type { DatabaseSync } from 'node:sqlite';
import { posix } from 'node:path';
import {
  MATERIALIZATION_RECIPE_VERSION,
  folderReferenceFirstSeen,
  contentSpaces,
  itemMedia,
  itemProperties,
  itemBodyReferences,
  itemDetails,
  ikuKanbanAttachment,
  itemPropertyValues,
  itemTags,
  knowledgeItems,
  knowledgeMeta,
  knowledgeSources,
  sourceBindings,
  sourceMaterialization,
  spaceMounts,
  spaceMountScopes,
  relatedItemPairs,
} from './product-schema';
import {
  knowledgeSpaceMountProjectionSemanticFingerprint,
  SPACE_MOUNT_POSITIONS_META_KEY,
  parseKnowledgeSourcePositions,
  mergeKnowledgeSourcePositions,
  resolveKnowledgeSourcePositionScope,
  knowledgeVaultSourcePosition,
  type KnowledgeCommittedSourcePosition,
  productSourceHasGlobalVisibility,
  productVisibilityFingerprint,
  validateKnowledgeSpaceMountProjectionInput,
  type KnowledgeSpaceMountProjectionResult,
  type KnowledgeSpaceMountVisibilityState,
  type ProductSpaceMountVisibilityFact,
} from './space-mount-projection';
import {
  isLibraryCoverRawTargetAdmissible,
  type KnowledgeBodyAttachment,
} from '@/core/knowledge/query-contract';
import {
  bindFolderReferenceFirstSeen,
  classifyFolderFileAddition,
  folderFileLocationColumns,
  folderFileLocationChanged,
  rebindFolderReferenceFirstSeen,
  writeFolderFileChanges,
  writeFolderReferenceFirstSeen,
  type FolderFileChange,
  type FolderFileLocation,
} from './folder-file-activity-operation';

interface ExistingItemRow {
  readonly sourceId: string;
  readonly relativeLocator: string;
  readonly relativeLocatorKey: string;
  readonly presence: string;
  readonly sizeBytes: number | null;
  readonly mtimeMs: number | null;
  readonly birthtimeMs: number | null;
  readonly assetKind: AssetKind;
  readonly metadataState: MetadataState;
  readonly contentSha256: string | null;
  readonly contentFactsRevision: number | null;
  readonly lastSeenRevision: number;
  readonly metadataOrderJson: string | null;
  readonly metadataCoverCandidatesJson: string | null;
  readonly markdownBodyRangeFactsJson: string | null;
  readonly folderReferenceActivity: (typeof knowledgeItems.$inferSelect)['folderReferenceActivity'];
}

interface ExistingMediaRow {
  readonly mediaKind: Exclude<AssetKind, 'MARKDOWN' | 'OTHER_FILE'>;
}

type ScalarProjectedValue = Exclude<
  MarkdownProjectedValue,
  { readonly kind: 'List' | 'Opaque' | 'Null' }
>;

interface PropertyValueRow {
  readonly valueKind: 'BOOLEAN' | 'NUMBER' | 'DATE' | 'DATETIME' | 'TEXT' | 'TAG';
  readonly textValue: string | null;
  readonly numberValue: number | null;
  readonly booleanValue: number | null;
  readonly dateValue: string | null;
  readonly datetimeValue: string | null;
  readonly datetimeQueryKey: string | null;
  readonly tagCanonicalKey: string | null;
}

interface PropertyProjection {
  readonly propertyKey: string;
  readonly shape: 'NULL' | 'SCALAR' | 'LIST';
  readonly values: readonly PropertyValueRow[];
}

interface MarkdownMaterialization {
  readonly metadataState: MetadataState;
  readonly properties: readonly PropertyProjection[];
  readonly frontmatterTags: readonly string[];
  readonly inlineTags: readonly string[];
}

function fail(code: string): never {
  throw new Error(code);
}

function scalarValue(value: ScalarProjectedValue): PropertyValueRow {
  switch (value.kind) {
    case 'Boolean':
      return {
        valueKind: 'BOOLEAN',
        textValue: null,
        numberValue: null,
        booleanValue: value.value ? 1 : 0,
        dateValue: null,
        datetimeValue: null,
        datetimeQueryKey: null,
        tagCanonicalKey: null,
      };
    case 'Number':
      return {
        valueKind: 'NUMBER',
        textValue: null,
        numberValue: value.value,
        booleanValue: null,
        dateValue: null,
        datetimeValue: null,
        datetimeQueryKey: null,
        tagCanonicalKey: null,
      };
    case 'Date':
      if (!isRepresentedDate(value.value)) fail('PRODUCT_DATE_REPRESENTATION_INVALID');
      return {
        valueKind: 'DATE',
        textValue: null,
        numberValue: null,
        booleanValue: null,
        dateValue: value.value,
        datetimeValue: null,
        datetimeQueryKey: null,
        tagCanonicalKey: null,
      };
    case 'DateTime':
      if (!isRepresentedDateTime(value.value)) fail('PRODUCT_DATETIME_REPRESENTATION_INVALID');
      return {
        valueKind: 'DATETIME',
        textValue: null,
        numberValue: null,
        booleanValue: null,
        dateValue: null,
        datetimeValue: value.value,
        datetimeQueryKey: representedDateTimeQueryKey(value.value),
        tagCanonicalKey: null,
      };
    case 'Text':
      return {
        valueKind: 'TEXT',
        textValue: value.value,
        numberValue: null,
        booleanValue: null,
        dateValue: null,
        datetimeValue: null,
        datetimeQueryKey: null,
        tagCanonicalKey: null,
      };
    case 'Tag':
      return {
        valueKind: 'TAG',
        textValue: value.value,
        numberValue: null,
        booleanValue: null,
        dateValue: null,
        datetimeValue: null,
        datetimeQueryKey: null,
        tagCanonicalKey: value.canonicalKey,
      };
  }
}

function projectedProperty(
  propertyKey: string,
  value: MarkdownProjectedValue,
): PropertyProjection | null {
  if (value.kind === 'Null') {
    return { propertyKey, shape: 'NULL', values: [] };
  }
  if (value.kind === 'Opaque') return null;
  if (value.kind !== 'List') {
    return { propertyKey, shape: 'SCALAR', values: [scalarValue(value)] };
  }
  if (value.items.length === 0) {
    return { propertyKey, shape: 'LIST', values: [] };
  }
  const firstKind = value.items[0]?.kind;
  if (!firstKind || firstKind === 'Null' || firstKind === 'List' || firstKind === 'Opaque') {
    return null;
  }
  const scalarItems: ScalarProjectedValue[] = [];
  for (const item of value.items) {
    if (item.kind !== firstKind) return null;
    scalarItems.push(item as ScalarProjectedValue);
  }
  return { propertyKey, shape: 'LIST', values: scalarItems.map(scalarValue) };
}

function markdownMaterialization(
  markdown: KnowledgeMarkdownProjectionSnapshot | undefined,
): MarkdownMaterialization {
  if (!markdown) {
    return { metadataState: 'NONE', properties: [], frontmatterTags: [], inlineTags: [] };
  }
  const inlineTags = [...new Set(markdown.inlineTags.map((tag) => tag.canonicalKey))];
  if (markdown.status === 'NONE') {
    return { metadataState: 'NONE', properties: [], frontmatterTags: [], inlineTags };
  }
  if (markdown.status === 'MALFORMED') {
    return { metadataState: 'MALFORMED', properties: [], frontmatterTags: [], inlineTags };
  }

  const seenKeys = new Set<string>();
  const properties: PropertyProjection[] = [];
  const frontmatterTags = new Set<string>();
  for (const { value } of markdown.entries)
    for (const entry of value.kind === 'List' ? value.items : [value])
      if (entry.kind === 'Tag') frontmatterTags.add(entry.canonicalKey);
  for (const entry of markdown.entries) {
    if (seenKeys.has(entry.propertyKey)) {
      return {
        metadataState: 'INCOMPATIBLE',
        properties: [],
        frontmatterTags: [...frontmatterTags],
        inlineTags,
      };
    }
    seenKeys.add(entry.propertyKey);
    const property = projectedProperty(entry.propertyKey, entry.value);
    if (!property) {
      return {
        metadataState: 'INCOMPATIBLE',
        properties: [],
        frontmatterTags: [...frontmatterTags],
        inlineTags,
      };
    }
    properties.push(property);
  }

  return {
    metadataState: 'VALID',
    properties,
    frontmatterTags: [...frontmatterTags],
    inlineTags,
  };
}

function sameNullableNumber(
  left: number | null | undefined,
  right: number | null | undefined,
): boolean {
  return (left ?? null) === (right ?? null);
}

function shouldPreserveTransientMedia(
  oldItem: ExistingItemRow | undefined,
  oldMedia: ExistingMediaRow | undefined,
  item: KnowledgeMaterializationItem,
): oldMedia is ExistingMediaRow {
  if (!oldItem || !oldMedia) return false;
  if (item.media?.status !== 'stale' && item.media?.status !== 'io-error') return false;
  return (
    sameNullableNumber(oldItem.sizeBytes, item.sizeBytes) &&
    sameNullableNumber(oldItem.mtimeMs, item.mtimeMs)
  );
}

function persistedAssetKind(
  oldItem: ExistingItemRow | undefined,
  oldMedia: ExistingMediaRow | undefined,
  item: KnowledgeMaterializationItem,
): AssetKind {
  return shouldPreserveTransientMedia(oldItem, oldMedia, item)
    ? oldMedia.mediaKind
    : item.assetKind;
}

function supportedMediaRow(
  media: Extract<KnowledgeMediaOutcome, { readonly status: 'supported' }>,
) {
  const format = media.kind === 'image' ? media.facts.format : media.facts.container;
  const facts = media.facts;
  return {
    mediaKind: media.kind === 'image' ? 'IMAGE' : media.kind === 'video' ? 'VIDEO' : 'AUDIO',
    format,
    codec: 'codec' in facts ? (facts.codec ?? null) : null,
    mimeType: facts.mimeType ?? null,
    durationSeconds: 'durationSeconds' in facts ? (facts.durationSeconds ?? null) : null,
    width: 'width' in facts ? (facts.width ?? null) : null,
    height: 'height' in facts ? (facts.height ?? null) : null,
    orientation: 'orientation' in facts ? (facts.orientation ?? null) : null,
    rotation: 'rotation' in facts ? (facts.rotation ?? null) : null,
    sampleRate: 'sampleRate' in facts ? (facts.sampleRate ?? null) : null,
    channelCount: 'channelCount' in facts ? (facts.channelCount ?? null) : null,
    capturedAt: 'capturedAt' in facts ? (facts.capturedAt ?? null) : null,
    cameraMake: 'cameraMake' in facts ? (facts.cameraMake ?? null) : null,
    cameraModel: 'cameraModel' in facts ? (facts.cameraModel ?? null) : null,
    gpsLatitude: 'gpsLatitude' in facts ? (facts.gpsLatitude ?? null) : null,
    gpsLongitude: 'gpsLongitude' in facts ? (facts.gpsLongitude ?? null) : null,
    isAnimated: 'isAnimated' in facts ? (facts.isAnimated ? 1 : 0) : null,
    embeddedPreviewAvailable:
      'embeddedPreviewAvailable' in facts ? (facts.embeddedPreviewAvailable ? 1 : 0) : null,
    lensMake: 'lensMake' in facts ? (facts.lensMake ?? null) : null,
    lensModel: 'lensModel' in facts ? (facts.lensModel ?? null) : null,
    fNumber: 'fNumber' in facts ? (facts.fNumber ?? null) : null,
    exposureTime: 'exposureTime' in facts ? (facts.exposureTime ?? null) : null,
    iso: 'iso' in facts ? (facts.iso ?? null) : null,
    focalLengthMm: 'focalLengthMm' in facts ? (facts.focalLengthMm ?? null) : null,
    frameRate: 'frameRate' in facts ? (facts.frameRate ?? null) : null,
    frameRateEstimated:
      'frameRate' in facts &&
      facts.frameRate !== undefined &&
      facts.frameRateEstimated !== undefined
        ? Number(facts.frameRateEstimated)
        : null,
    audioTitle: media.kind === 'audio' ? (media.facts.title ?? null) : null,
    audioArtist: media.kind === 'audio' ? (media.facts.artist ?? null) : null,
    audioAlbum: media.kind === 'audio' ? (media.facts.album ?? null) : null,
    audioYear: media.kind === 'audio' ? (media.facts.year ?? null) : null,
    audioGenre: media.kind === 'audio' ? (media.facts.genre ?? null) : null,
  } as const;
}

export function readProductSpaceMountVisibilityFacts(
  database: DatabaseSync,
  sourceIdInput: SourceId,
): readonly ProductSpaceMountVisibilityFact[] {
  const sourceId = parseSourceId(sourceIdInput);
  const db = drizzle({ client: database });
  return db
    .select({
      owningSpaceId: spaceMountScopes.owningSpaceId,
      owningMountSourceId: spaceMountScopes.owningMountSourceId,
      owningMountRelativeScopeKey: spaceMountScopes.owningMountRelativeScopeKey,
      scopeEffect: spaceMountScopes.scopeEffect,
      resolvedSourceId: spaceMountScopes.resolvedSourceId,
      resolvedRelativeScopeKey: spaceMountScopes.resolvedRelativeScopeKey,
    })
    .from(spaceMountScopes)
    .where(eq(spaceMountScopes.resolvedSourceId, sourceId))
    .orderBy(
      asc(spaceMountScopes.owningSpaceId),
      asc(spaceMountScopes.owningMountSourceId),
      asc(spaceMountScopes.owningMountRelativeScopeKey),
      asc(spaceMountScopes.scopeEffect),
      asc(spaceMountScopes.resolvedRelativeScopeKey),
    )
    .all() as readonly ProductSpaceMountVisibilityFact[];
}

interface ResolvedSpaceMountScopeRow {
  readonly owningSpaceId: string;
  readonly owningMountSourceId: string;
  readonly owningMountRelativeScopeKey: string;
  readonly scopeEffect: 'INCLUDE' | 'EXCLUDE';
  readonly resolvedSourceId: string;
  readonly resolvedRelativeScopeKey: string;
}

export function runKnowledgeSpaceMountProjectionReadOperation(database: DatabaseSync): {
  readonly projectionRevision: number;
  readonly semanticFingerprint: string | null;
  readonly spaces: readonly { readonly spaceId: string }[];
  readonly mounts: readonly {
    readonly spaceId: string;
    readonly sourceId: string;
    readonly relativeScopeKey: string;
  }[];
  readonly scopes: readonly ResolvedSpaceMountScopeRow[];
} {
  const db = drizzle({ client: database });
  const projectionRevisionRow = db
    .select({ value: knowledgeMeta.value })
    .from(knowledgeMeta)
    .where(eq(knowledgeMeta.key, 'space_mount_projection_revision'))
    .get();
  const projectionRevision = Number(projectionRevisionRow?.value ?? '0');
  if (!Number.isSafeInteger(projectionRevision) || projectionRevision < 0) {
    fail('KNOWLEDGE_SPACE_MOUNT_PROJECTION_REVISION_INVALID');
  }
  const fingerprintRow = db
    .select({ value: knowledgeMeta.value })
    .from(knowledgeMeta)
    .where(eq(knowledgeMeta.key, 'space_mount_projection_fingerprint'))
    .get();
  const semanticFingerprint = fingerprintRow?.value ?? null;
  if (semanticFingerprint !== null && !/^[a-f0-9]{64}$/u.test(semanticFingerprint)) {
    fail('KNOWLEDGE_SPACE_MOUNT_PROJECTION_FINGERPRINT_INVALID');
  }
  return {
    projectionRevision,
    semanticFingerprint,
    spaces: db
      .select({ spaceId: contentSpaces.spaceId })
      .from(contentSpaces)
      .orderBy(asc(contentSpaces.spaceId))
      .all(),
    mounts: db
      .select({
        spaceId: spaceMounts.spaceId,
        sourceId: spaceMounts.sourceId,
        relativeScopeKey: spaceMounts.relativeScopeKey,
      })
      .from(spaceMounts)
      .orderBy(
        asc(spaceMounts.spaceId),
        asc(spaceMounts.sourceId),
        asc(spaceMounts.relativeScopeKey),
      )
      .all(),
    scopes: db
      .select({
        owningSpaceId: spaceMountScopes.owningSpaceId,
        owningMountSourceId: spaceMountScopes.owningMountSourceId,
        owningMountRelativeScopeKey: spaceMountScopes.owningMountRelativeScopeKey,
        scopeEffect: spaceMountScopes.scopeEffect,
        resolvedSourceId: spaceMountScopes.resolvedSourceId,
        resolvedRelativeScopeKey: spaceMountScopes.resolvedRelativeScopeKey,
      })
      .from(spaceMountScopes)
      .orderBy(
        asc(spaceMountScopes.owningSpaceId),
        asc(spaceMountScopes.owningMountSourceId),
        asc(spaceMountScopes.owningMountRelativeScopeKey),
        asc(spaceMountScopes.scopeEffect),
        asc(spaceMountScopes.resolvedSourceId),
        asc(spaceMountScopes.resolvedRelativeScopeKey),
      )
      .all() as readonly ResolvedSpaceMountScopeRow[],
  };
}

export function runKnowledgeSpaceMountVisibilityReadOperation(
  database: DatabaseSync,
  payload: unknown,
): readonly KnowledgeSpaceMountVisibilityState[] {
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('sourceIds' in payload) ||
    !Array.isArray(payload.sourceIds)
  ) {
    fail('KNOWLEDGE_SPACE_MOUNT_VISIBILITY_PAYLOAD_INVALID');
  }
  const sourceIds = [...new Set(payload.sourceIds.map(parseSourceId))].toSorted();
  return sourceIds.map((sourceId) => {
    const facts = readProductSpaceMountVisibilityFacts(database, sourceId);
    return {
      sourceId,
      visibilityFingerprint: productVisibilityFingerprint(facts),
      globallyVisible: productSourceHasGlobalVisibility(facts),
    };
  });
}

function resolvedRowsForPhysicalScope(
  snapshot: ReturnType<typeof validateKnowledgeSpaceMountProjectionInput>['snapshot'],
  owningSpaceId: string,
  owningMountSourceId: string,
  owningMountRelativeScopeKey: string,
  scopeEffect: 'INCLUDE' | 'EXCLUDE',
  requestedRelativeScopeKey: string,
  positions: readonly KnowledgeCommittedSourcePosition[],
): ResolvedSpaceMountScopeRow[] {
  const owner = snapshot.sources.find((source) => source.sourceId === owningMountSourceId);
  if (!owner) fail('SPACE_MOUNT_SOURCE_NOT_FOUND');
  const rows = new Map<string, ResolvedSpaceMountScopeRow>();
  const add = (resolvedSourceId: string, resolvedRelativeScopeKey: string) => {
    const row: ResolvedSpaceMountScopeRow = {
      owningSpaceId,
      owningMountSourceId,
      owningMountRelativeScopeKey,
      scopeEffect,
      resolvedSourceId,
      resolvedRelativeScopeKey,
    };
    rows.set(`${resolvedSourceId}\0${resolvedRelativeScopeKey}`, row);
  };

  // The owning Source is always a legal resolution target. Independent child Sources are added
  // below where canonical Vault locators prove the physical relationship.
  add(owningMountSourceId, requestedRelativeScopeKey);

  const positioned = new Set<string>();
  for (const position of positions) {
    if (position.owningSourceId !== owner.sourceId) continue;
    positioned.add(position.resolvedSourceId);
    const relativeScope = resolveKnowledgeSourcePositionScope(position, requestedRelativeScopeKey);
    if (relativeScope !== null) add(position.resolvedSourceId, relativeScope);
  }

  if (owner.vaultLocator !== undefined) {
    for (const candidate of snapshot.sources) {
      if (
        candidate.sourceId === owner.sourceId ||
        positioned.has(candidate.sourceId) ||
        candidate.vaultLocator === undefined
      )
        continue;
      const position = knowledgeVaultSourcePosition(owner, candidate);
      const relativeScope = position
        ? resolveKnowledgeSourcePositionScope(position, requestedRelativeScopeKey)
        : null;
      if (relativeScope !== null) add(candidate.sourceId, relativeScope);
    }
  } else if (requestedRelativeScopeKey === '') {
    // External topology has no Portable physical locator. Root mounts still reuse the canonical
    // Product Source topology Owner; non-root scopes stay owner-only.
    const byId = new Map(snapshot.sources.map((source) => [source.sourceId, source] as const));
    for (const candidate of snapshot.sources) {
      if (
        candidate.sourceId !== owningMountSourceId &&
        !positioned.has(candidate.sourceId) &&
        isProductSourceDescendantOf(candidate, owner.sourceId, byId)
      ) {
        add(candidate.sourceId, '');
      }
    }
  }
  return [...rows.values()];
}

function resolveSpaceMountProjection(
  snapshot: ReturnType<typeof validateKnowledgeSpaceMountProjectionInput>['snapshot'],
  positions: readonly KnowledgeCommittedSourcePosition[],
): readonly ResolvedSpaceMountScopeRow[] {
  const rows: ResolvedSpaceMountScopeRow[] = [];
  for (const mount of snapshot.mounts) {
    rows.push(
      ...resolvedRowsForPhysicalScope(
        snapshot,
        mount.spaceId,
        mount.sourceId,
        mount.relativeScopeKey,
        'INCLUDE',
        mount.relativeScopeKey,
        positions,
      ),
    );
    for (const exclusion of snapshot.exclusions) {
      if (
        exclusion.spaceId !== mount.spaceId ||
        exclusion.sourceId !== mount.sourceId ||
        exclusion.mountRelativeScopeKey !== mount.relativeScopeKey
      )
        continue;
      rows.push(
        ...resolvedRowsForPhysicalScope(
          snapshot,
          mount.spaceId,
          mount.sourceId,
          mount.relativeScopeKey,
          'EXCLUDE',
          exclusion.excludedRelativeScopeKey,
          positions,
        ),
      );
    }
  }
  const dedupe = new Map<string, ResolvedSpaceMountScopeRow>();
  for (const row of rows) {
    dedupe.set(
      [
        row.owningSpaceId,
        row.owningMountSourceId,
        row.owningMountRelativeScopeKey,
        row.scopeEffect,
        row.resolvedSourceId,
        row.resolvedRelativeScopeKey,
      ].join('\0'),
      row,
    );
  }
  return [...dedupe.values()];
}

export function runKnowledgeSpaceMountProjectionReconcileOperation(
  database: DatabaseSync,
  payload: unknown,
  transaction?: Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0],
): KnowledgeSpaceMountProjectionResult {
  const projection = validateKnowledgeSpaceMountProjectionInput(payload);
  const db = drizzle({ client: database });

  const reconcile = (
    tx: Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0],
  ): KnowledgeSpaceMountProjectionResult => {
    const currentProjectionRevision = Number(
      tx
        .select({ value: knowledgeMeta.value })
        .from(knowledgeMeta)
        .where(eq(knowledgeMeta.key, 'space_mount_projection_revision'))
        .get()?.value ?? '0',
    );
    if (!Number.isSafeInteger(currentProjectionRevision) || currentProjectionRevision < 0) {
      fail('KNOWLEDGE_SPACE_MOUNT_PROJECTION_REVISION_INVALID');
    }
    if (currentProjectionRevision !== projection.expectedProjectionRevision) {
      return { status: 'STALE', currentProjectionRevision };
    }

    const libraryRow = tx
      .select({ value: knowledgeMeta.value })
      .from(knowledgeMeta)
      .where(eq(knowledgeMeta.key, 'library_id'))
      .get();
    if (!libraryRow || libraryRow.value !== projection.libraryId) {
      fail('KNOWLEDGE_LIBRARY_ID_MISMATCH');
    }

    const previousResolved = new Set<SourceId>(
      tx
        .select({ sourceId: spaceMountScopes.resolvedSourceId })
        .from(spaceMountScopes)
        .all()
        .map((row) => parseSourceId(row.sourceId)),
    );
    const positions = mergeKnowledgeSourcePositions(
      projection.snapshot,
      parseKnowledgeSourcePositions(
        tx
          .select({ value: knowledgeMeta.value })
          .from(knowledgeMeta)
          .where(eq(knowledgeMeta.key, SPACE_MOUNT_POSITIONS_META_KEY))
          .get()?.value,
      ),
      projection.positions,
    );
    const semanticFingerprint = knowledgeSpaceMountProjectionSemanticFingerprint(
      projection.snapshot,
      positions,
    );
    const nextRows = resolveSpaceMountProjection(projection.snapshot, positions);
    const nextResolved = new Set<SourceId>(
      nextRows.map((row) => parseSourceId(row.resolvedSourceId)),
    );

    tx.delete(spaceMountScopes).run();
    for (const row of nextRows) tx.insert(spaceMountScopes).values(row).run();
    tx.insert(knowledgeMeta)
      .values({ key: SPACE_MOUNT_POSITIONS_META_KEY, value: JSON.stringify(positions) })
      .onConflictDoUpdate({ target: knowledgeMeta.key, set: { value: JSON.stringify(positions) } })
      .run();

    const projectionRevision =
      Math.max(
        projection.expectedProjectionRevision,
        projection.revisionFloor ?? projection.expectedProjectionRevision,
      ) + 1;
    tx.insert(knowledgeMeta)
      .values({ key: 'space_mount_projection_fingerprint', value: semanticFingerprint })
      .onConflictDoUpdate({ target: knowledgeMeta.key, set: { value: semanticFingerprint } })
      .run();
    tx.insert(knowledgeMeta)
      .values({ key: 'space_mount_projection_revision', value: String(projectionRevision) })
      .onConflictDoUpdate({
        target: knowledgeMeta.key,
        set: { value: String(projectionRevision) },
      })
      .run();

    const affected = new Set([...previousResolved, ...nextResolved]);
    const linkedSources = tx.all<{ sourceId: string }>(
      sql`SELECT DISTINCT t.source_id AS sourceId FROM item_body_references r JOIN items p ON p.item_id=r.item_id JOIN items t ON t.item_id=r.target_item_id WHERE ${inArray(sql`p.source_id`, [...affected])}`,
    );
    for (const row of linkedSources) affected.add(parseSourceId(row.sourceId));
    return {
      status: 'COMMITTED',
      projectionRevision,
      affectedResolvedSourceIds: [...affected].toSorted(),
    };
  };
  return transaction
    ? reconcile(transaction)
    : db.transaction(reconcile, { behavior: 'immediate' });
}

export function runRelatedItemsReadOperation(
  database: DatabaseSync,
  payload: unknown,
): readonly ItemId[] {
  const itemId = parseItemId(payload);
  const db = drizzle({ client: database });
  return db
    .select()
    .from(relatedItemPairs)
    .where(or(eq(relatedItemPairs.leftItemId, itemId), eq(relatedItemPairs.rightItemId, itemId)))
    .all()
    .map((pair) => parseItemId(pair.leftItemId === itemId ? pair.rightItemId : pair.leftItemId))
    .toSorted();
}

/** Direct related endpoint read, independent of Space membership and Search visibility. */
export function runRelatedItemReferencesReadOperation(database: DatabaseSync, payload: unknown) {
  const ids = runRelatedItemsReadOperation(database, payload);
  if (ids.length === 0) return [];
  const db = drizzle({ client: database });
  return db
    .select({
      itemId: knowledgeItems.itemId,
      sourceId: knowledgeItems.sourceId,
      relativeLocator: knowledgeItems.relativeLocator,
      assetKind: knowledgeItems.assetKind,
      sourceAvailability: knowledgeSources.availability,
      itemPresence: knowledgeItems.presence,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .where(inArray(knowledgeItems.itemId, [...ids]))
    .all()
    .map(mapProductRowToKnowledgeItemReference);
}

export function runKnowledgeMaterializationOperation(
  database: DatabaseSync,
  payload: unknown,
  transaction?: Parameters<Parameters<ReturnType<typeof drizzle>['transaction']>[0]>[0],
  movedFrom?: ReadonlyMap<string, FolderFileLocation>,
): KnowledgeMaterializationResult {
  const batch = validateKnowledgeMaterializationBatch(payload);
  const db = transaction ?? drizzle({ client: database });

  let result: KnowledgeMaterializationResult | undefined;

  db.transaction(
    (tx) => {
      const libraryRow = tx
        .select({ value: knowledgeMeta.value })
        .from(knowledgeMeta)
        .where(eq(knowledgeMeta.key, 'library_id'))
        .get();
      if (!libraryRow || libraryRow.value !== batch.libraryId) {
        fail('KNOWLEDGE_LIBRARY_ID_MISMATCH');
      }

      const previousMaterialization = tx
        .select({
          revision: sourceMaterialization.revision,
          completedDiscoveryRevision: sourceMaterialization.completedDiscoveryRevision,
          folderActivityBaselined: sourceMaterialization.folderActivityBaselined,
        })
        .from(sourceMaterialization)
        .where(eq(sourceMaterialization.sourceId, batch.source.sourceId))
        .get();
      const currentRevision = previousMaterialization?.revision ?? 0;
      if (currentRevision !== batch.expectedBaseRevision) {
        result = { status: 'STALE', currentRevision };
        return;
      }
      const currentItems = new Map<string, ExistingItemRow>();
      const committedRevision =
        Math.max(currentRevision, batch.revisionFloor ?? currentRevision) + 1;
      const completedDiscoveryRevision =
        batch.stage === 'DISCOVERY' && batch.scopeResult !== 'POSITIVE_ONLY'
          ? batch.scopeResult === 'COMPLETE_SUCCESS' && batch.source.availability === 'AVAILABLE'
            ? committedRevision
            : null
          : (previousMaterialization?.completedDiscoveryRevision ?? null);
      const changedItemIds = new Set<ItemId>();
      const initialWebPreviewItemIds: ItemId[] = [];
      const dailyWebCoverItems: NonNullable<
        Extract<KnowledgeMaterializationResult, { status: 'COMMITTED' }>['dailyWebCoverItems']
      >[number][] = [];
      const fileChanges: FolderFileChange[] = [];
      const sourceAvailable = batch.source.availability === 'AVAILABLE';
      const trackActivity = sourceAvailable && previousMaterialization?.folderActivityBaselined;
      const observedMs = Date.now();
      const previousSource = tx
        .select({
          availability: knowledgeSources.availability,
          targetKind: knowledgeSources.targetKind,
          kind: sourceBindings.bindingKind,
          locator: sourceBindings.locator,
          locatorKey: sourceBindings.locatorKey,
          rootRealPath: sourceBindings.rootRealPath,
        })
        .from(knowledgeSources)
        .leftJoin(sourceBindings, eq(knowledgeSources.sourceId, sourceBindings.sourceId))
        .where(eq(knowledgeSources.sourceId, batch.source.sourceId))
        .get();
      const sourceChanged =
        !previousSource ||
        (previousMaterialization?.completedDiscoveryRevision != null) !==
          (completedDiscoveryRevision !== null) ||
        previousSource.availability !== batch.source.availability ||
        previousSource.targetKind !== (batch.source.targetKind ?? 'DIRECTORY') ||
        !sameKnowledgeSourceBinding(
          previousSource.kind
            ? {
                kind: previousSource.kind as KnowledgeSourceBindingSnapshot['kind'],
                locator: previousSource.locator!,
                locatorKey: previousSource.locatorKey!,
                ...(previousSource.rootRealPath === null
                  ? {}
                  : { rootRealPath: previousSource.rootRealPath }),
              }
            : undefined,
          batch.source.binding,
        );
      for (const item of batch.items) {
        const currentItem = tx
          .select({
            sourceId: knowledgeItems.sourceId,
            relativeLocator: knowledgeItems.relativeLocator,
            sizeBytes: knowledgeItems.sizeBytes,
            mtimeMs: knowledgeItems.mtimeMs,
            birthtimeMs: knowledgeItems.birthtimeMs,
            assetKind: knowledgeItems.assetKind,
            metadataState: knowledgeItems.metadataState,
            contentSha256: knowledgeItems.contentSha256,
            contentFactsRevision: knowledgeItems.contentFactsRevision,
            metadataOrderJson: knowledgeItems.metadataOrderJson,
            metadataCoverCandidatesJson: knowledgeItems.metadataCoverCandidatesJson,
            markdownBodyRangeFactsJson: knowledgeItems.markdownBodyRangeFactsJson,
            folderReferenceActivity: knowledgeItems.folderReferenceActivity,
            lastSeenRevision: knowledgeItems.lastSeenRevision,
            relativeLocatorKey: knowledgeItems.relativeLocatorKey,
            presence: knowledgeItems.presence,
          })
          .from(knowledgeItems)
          .where(eq(knowledgeItems.itemId, item.itemId))
          .get() as ExistingItemRow | undefined;
        if (!currentItem) continue;
        currentItems.set(item.itemId, currentItem);
        if (currentItem.sourceId === batch.source.sourceId) continue;
        const expected = item.expectedProductLocation;
        if (
          expected?.sourceId !== currentItem.sourceId ||
          expected.relativeLocatorKey !== currentItem.relativeLocatorKey ||
          expected.presence !== currentItem.presence ||
          (expected.lastSeenRevision !== undefined &&
            expected.lastSeenRevision !== currentItem.lastSeenRevision)
        ) {
          result = { status: 'STALE', currentRevision };
          return;
        }
      }
      tx.insert(knowledgeSources)
        .values({
          sourceId: batch.source.sourceId,
          parentSourceId: null,
          targetKind: batch.source.targetKind ?? 'DIRECTORY',
          availability: batch.source.availability,
        })
        .onConflictDoUpdate({
          target: knowledgeSources.sourceId,
          set: {
            availability: batch.source.availability,
            targetKind: batch.source.targetKind ?? 'DIRECTORY',
          },
        })
        .run();

      if (batch.source.binding) {
        tx.insert(sourceBindings)
          .values({
            sourceId: batch.source.sourceId,
            bindingKind: batch.source.binding.kind,
            locator: batch.source.binding.locator,
            locatorKey: batch.source.binding.locatorKey,
            rootRealPath: batch.source.binding.rootRealPath ?? null,
          })
          .onConflictDoUpdate({
            target: sourceBindings.sourceId,
            set: {
              bindingKind: batch.source.binding.kind,
              locator: batch.source.binding.locator,
              locatorKey: batch.source.binding.locatorKey,
              rootRealPath: batch.source.binding.rootRealPath ?? null,
            },
          })
          .run();
      } else {
        tx.delete(sourceBindings).where(eq(sourceBindings.sourceId, batch.source.sourceId)).run();
      }

      for (const absence of batch.itemAbsences ?? []) {
        const missing = tx
          .update(knowledgeItems)
          .set({ presence: 'MISSING_ON_DEVICE', lastSeenRevision: committedRevision })
          .where(
            and(
              eq(knowledgeItems.itemId, absence.itemId),
              eq(knowledgeItems.sourceId, batch.source.sourceId),
              eq(knowledgeItems.relativeLocatorKey, absence.relativeLocatorKey),
              eq(knowledgeItems.presence, 'PRESENT'),
            ),
          )
          .returning({ itemId: knowledgeItems.itemId, ...folderFileLocationColumns })
          .all();
        for (const row of missing) {
          changedItemIds.add(parseItemId(row.itemId));
          if (trackActivity) fileChanges.push({ itemId: row.itemId, before: row });
        }
      }

      for (const item of batch.items) {
        const oldItem = currentItems.get(item.itemId);
        const oldMedia = tx
          .select({ mediaKind: itemMedia.mediaKind })
          .from(itemMedia)
          .where(eq(itemMedia.itemId, item.itemId))
          .get() as ExistingMediaRow | undefined;
        const preserveContent =
          item.contentChanged === false ||
          (batch.stage === 'DISCOVERY' &&
            item.contentChanged !== true &&
            oldItem?.contentFactsRevision != null &&
            (oldItem.assetKind !== 'MARKDOWN' || hasMarkdownRepresentation(oldItem)) &&
            oldItem.sizeBytes !== null &&
            oldItem.mtimeMs !== null &&
            oldItem.presence === 'PRESENT' &&
            oldItem.sourceId === batch.source.sourceId &&
            oldItem.relativeLocatorKey === item.relativeLocatorKey &&
            sameNullableNumber(oldItem.sizeBytes, item.sizeBytes) &&
            sameNullableNumber(oldItem.mtimeMs, item.mtimeMs) &&
            sameNullableNumber(oldItem.birthtimeMs, item.birthtimeMs));
        if (
          item.contentChanged === false &&
          (!oldItem || oldItem.contentSha256 !== (item.contentSha256 ?? null))
        ) {
          fail('PRODUCT_UNCHANGED_CONTENT_BASELINE_INVALID');
        }
        const markdown = preserveContent ? null : markdownMaterialization(item.markdown);
        const preserveTransient =
          !preserveContent && shouldPreserveTransientMedia(oldItem, oldMedia, item);
        const contentFactsRevision =
          preserveContent || preserveTransient
            ? oldItem!.contentFactsRevision
            : batch.stage === 'DISCOVERY'
              ? item.contentRequired === false
                ? committedRevision
                : null
              : item.media?.status === 'io-error' || item.media?.status === 'stale'
                ? null
                : committedRevision;
        const effectiveAssetKind = preserveContent
          ? oldItem!.assetKind
          : persistedAssetKind(oldItem, oldMedia, item);
        const metadataState = preserveContent ? oldItem!.metadataState : markdown!.metadataState;
        const contentSha256 = preserveContent
          ? oldItem!.contentSha256
          : (item.contentSha256 ?? null);
        if (
          !oldItem ||
          oldItem.sourceId !== batch.source.sourceId ||
          oldItem.relativeLocator !== item.relativeLocator ||
          oldItem.relativeLocatorKey !== item.relativeLocatorKey ||
          oldItem.presence !== item.presence ||
          oldItem.assetKind !== effectiveAssetKind ||
          oldItem.metadataState !== metadataState ||
          oldItem.contentSha256 !== contentSha256 ||
          oldItem.contentFactsRevision !== contentFactsRevision ||
          !sameNullableNumber(oldItem.sizeBytes, item.sizeBytes) ||
          !sameNullableNumber(oldItem.mtimeMs, item.mtimeMs) ||
          !sameNullableNumber(oldItem.birthtimeMs, item.birthtimeMs)
        )
          changedItemIds.add(item.itemId);
        const facts = item.markdown?.facts;
        const retainBodyReferences =
          oldItem?.assetKind === 'MARKDOWN' &&
          effectiveAssetKind === 'MARKDOWN' &&
          item.presence === 'PRESENT' &&
          facts?.referencesCoverage !== 'COMPLETE';
        const retainPropertyReferences =
          oldItem?.assetKind === 'MARKDOWN' &&
          effectiveAssetKind === 'MARKDOWN' &&
          item.presence === 'PRESENT' &&
          facts?.propertiesCoverage !== 'COMPLETE';
        const retainInlineTags = retainBodyReferences && facts?.referencesCoverage === 'FAILED';
        const bodyRanges = facts?.bodyRanges;
        const bodyRangeFactsJson =
          bodyRanges && contentSha256 && contentFactsRevision != null
            ? JSON.stringify({
                d02RuleVersion: bodyRanges.d02RuleVersion,
                keptRanges: bodyRanges.keptRanges.map(({ start, end }) => ({ start, end })),
                headingRanges: bodyRanges.headingRanges.map(({ start, end }) => ({ start, end })),
                sourceSha256: contentSha256,
                revision: contentFactsRevision,
              })
            : null;
        if (
          bodyRangeFactsJson &&
          !readMarkdownBodyRangeFacts(bodyRangeFactsJson, contentSha256, contentFactsRevision)
        )
          fail('MATERIALIZATION_MARKDOWN_BODY_RANGES_INVALID');
        const coverage = preserveContent
          ? {}
          : {
              markdownProjectionVersion: facts?.version ?? null,
              metadataOrderJson:
                item.markdown?.status === 'VALID'
                  ? JSON.stringify(item.markdown.entries.map((entry) => entry.propertyKey))
                  : facts
                    ? '[]'
                    : null,
              markdownPropertiesCoverage: facts?.propertiesCoverage ?? null,
              markdownReferencesCoverage: facts?.referencesCoverage ?? null,
              markdownBodyRangeFactsJson: bodyRangeFactsJson,
              metadataCoverCandidatesJson: retainPropertyReferences
                ? (oldItem.metadataCoverCandidatesJson ??
                  JSON.stringify({
                    version: METADATA_COVER_CANDIDATE_VERSION,
                    targets: null,
                  }))
                : facts?.propertiesCoverage === 'FAILED'
                  ? JSON.stringify({ version: METADATA_COVER_CANDIDATE_VERSION, targets: null })
                  : null,
            };

        if (item.presence === 'PRESENT') {
          const displaced = tx
            .update(knowledgeItems)
            .set({ presence: 'MISSING_ON_DEVICE', lastSeenRevision: committedRevision })
            .where(
              and(
                eq(knowledgeItems.sourceId, batch.source.sourceId),
                eq(knowledgeItems.relativeLocatorKey, item.relativeLocatorKey),
                ne(knowledgeItems.itemId, item.itemId),
                eq(knowledgeItems.presence, 'PRESENT'),
              ),
            )
            .returning({ itemId: knowledgeItems.itemId, ...folderFileLocationColumns })
            .all();
          for (const row of displaced) {
            changedItemIds.add(parseItemId(row.itemId));
            if (trackActivity) fileChanges.push({ itemId: row.itemId, before: row });
          }
        }

        let folderReferenceActivity = oldItem?.folderReferenceActivity ?? 'AWAITING_BASELINE';
        const previousLocation = movedFrom?.get(item.itemId);
        if (trackActivity && item.presence !== 'UNKNOWN') {
          const before =
            previousLocation ?? (oldItem?.presence === 'PRESENT' ? oldItem : undefined);
          const after =
            item.presence === 'PRESENT'
              ? {
                  sourceId: batch.source.sourceId,
                  relativeLocatorKey: item.relativeLocatorKey,
                  assetKind: effectiveAssetKind,
                }
              : undefined;
          if (folderFileLocationChanged(before, after)) {
            fileChanges.push({ itemId: item.itemId, before, after });
            if (
              !before &&
              after &&
              oldItem?.presence !== 'MISSING_ON_DEVICE' &&
              folderReferenceActivity === 'AWAITING_BASELINE'
            )
              folderReferenceActivity = 'AWAITING_NEW_FILE';
          } else if (
            after &&
            oldItem?.assetKind === 'OTHER_FILE' &&
            after.assetKind !== 'OTHER_FILE'
          )
            classifyFolderFileAddition(tx, item.itemId, after);
        }

        const referenceLocation = {
          sourceId: batch.source.sourceId,
          relativeLocatorKey: item.relativeLocatorKey,
        };
        const canObserveReferences =
          sourceAvailable && item.presence === 'PRESENT' && effectiveAssetKind === 'MARKDOWN';
        const observeReferenceSnapshot =
          canObserveReferences && facts?.referencesCoverage === 'COMPLETE';
        if (
          batch.stage === 'CONTENT' &&
          observeReferenceSnapshot &&
          oldItem?.folderReferenceActivity !== 'BASELINED' &&
          oldItem?.presence !== 'MISSING_ON_DEVICE' &&
          projectBodyWebLinks([...facts.references, ...(facts.propertyReferences ?? [])]).length
        )
          initialWebPreviewItemIds.push(item.itemId);
        const addedMs =
          trackActivity && folderReferenceActivity !== 'AWAITING_BASELINE' ? observedMs : null;
        if (observeReferenceSnapshot) folderReferenceActivity = 'BASELINED';

        tx.insert(knowledgeItems)
          .values({
            itemId: item.itemId,
            sourceId: batch.source.sourceId,
            relativeLocator: item.relativeLocator,
            relativeLocatorKey: item.relativeLocatorKey,
            fileNameKey: markdownFileNameKey(item.relativeLocatorKey),
            presence: item.presence,
            assetKind: effectiveAssetKind,
            metadataState,
            sizeBytes: item.sizeBytes ?? null,
            mtimeMs: item.mtimeMs ?? null,
            birthtimeMs: item.birthtimeMs ?? null,
            contentSha256,
            folderReferenceActivity,
            ...coverage,
            lastSeenRevision: committedRevision,
            contentFactsRevision,
          })
          .onConflictDoUpdate({
            target: knowledgeItems.itemId,
            set: {
              sourceId: batch.source.sourceId,
              relativeLocator: item.relativeLocator,
              relativeLocatorKey: item.relativeLocatorKey,
              fileNameKey: markdownFileNameKey(item.relativeLocatorKey),
              presence: item.presence,
              assetKind: effectiveAssetKind,
              metadataState,
              sizeBytes: item.sizeBytes ?? null,
              mtimeMs: item.mtimeMs ?? null,
              birthtimeMs: item.birthtimeMs ?? null,
              contentSha256,
              folderReferenceActivity,
              ...coverage,
              lastSeenRevision: committedRevision,
              contentFactsRevision,
            },
          })
          .run();

        const contextChanged =
          oldItem &&
          (oldItem.sourceId !== batch.source.sourceId ||
            oldItem.relativeLocatorKey !== item.relativeLocatorKey);
        if (contextChanged) {
          tx.update(itemBodyReferences)
            .set({ targetItemId: null })
            .where(eq(itemBodyReferences.itemId, item.itemId))
            .run();
          tx.update(knowledgeItems)
            .set({ metadataCoverCandidatesJson: null })
            .where(eq(knowledgeItems.itemId, item.itemId))
            .run();
        }
        if (preserveContent) {
          if (contextChanged && canObserveReferences && folderReferenceActivity === 'BASELINED')
            writeFolderReferenceFirstSeen(tx, item.itemId, referenceLocation, observedMs, addedMs);
          continue;
        }

        if (
          batch.stage === 'CONTENT' &&
          observeReferenceSnapshot &&
          contentSha256 &&
          !contextChanged &&
          oldItem?.presence === 'PRESENT' &&
          oldItem.assetKind === 'MARKDOWN' &&
          oldItem.folderReferenceActivity === 'BASELINED'
        ) {
          const webLinks = projectBodyWebLinks([
            ...facts.references,
            ...(facts.propertyReferences ?? []),
          ]);
          if (webLinks.length) {
            // Discovery can discard the previous projection before the new body is committed.
            const observations = tx
              .select({ target: folderReferenceFirstSeen.target })
              .from(folderReferenceFirstSeen)
              .where(
                and(
                  eq(folderReferenceFirstSeen.sourceId, referenceLocation.sourceId),
                  eq(
                    folderReferenceFirstSeen.relativeLocatorKey,
                    referenceLocation.relativeLocatorKey,
                  ),
                  eq(folderReferenceFirstSeen.targetKind, 'URL'),
                ),
              )
              .all();
            const previous = new Set(
              projectBodyWebLinks(observations.map(({ target }) => ({ target, syntax: null }))).map(
                ({ url }) => ikuKanbanWebUrlKey(url),
              ),
            );
            const addedWebUrls = webLinks
              .map(({ url }) => url)
              .filter((url) => !previous.has(ikuKanbanWebUrlKey(url)));
            if (addedWebUrls.length)
              dailyWebCoverItems.push({
                itemId: item.itemId,
                bodySha256: contentSha256,
                addedWebUrls,
                observedAt: observedMs,
              });
          }
        }

        tx.delete(itemProperties).where(eq(itemProperties.itemId, item.itemId)).run();
        tx.delete(itemTags)
          .where(
            and(
              eq(itemTags.itemId, item.itemId),
              inArray(itemTags.origin, [
                ...(retainPropertyReferences ? [] : (['FRONTMATTER'] as const)),
                ...(retainInlineTags ? [] : (['INLINE'] as const)),
              ]),
            ),
          )
          .run();
        const previousReferences = readBodyAttachmentTargets(tx, item.itemId);
        if (!retainPropertyReferences)
          tx.delete(itemBodyReferences)
            .where(
              and(
                eq(itemBodyReferences.itemId, item.itemId),
                eq(itemBodyReferences.referenceKind, 'PROPERTY_COVER'),
              ),
            )
            .run();

        const completeValues = new Map<string, MarkdownProjectedValue[]>();
        if (facts && item.markdown?.status === 'VALID') {
          for (const entry of item.markdown.entries) {
            const values = completeValues.get(entry.propertyKey) ?? [];
            values.push(entry.value);
            completeValues.set(entry.propertyKey, values);
          }
        }
        const typedKeys = new Set(markdown!.properties.map((property) => property.propertyKey));
        for (const [propertyKey, values] of completeValues) {
          if (typedKeys.has(propertyKey)) continue;
          tx.insert(itemProperties)
            .values({
              itemId: item.itemId,
              propertyKey,
              shape: 'DISPLAY_ONLY',
              projectedEntriesJson: JSON.stringify(values),
            })
            .run();
        }

        for (const property of markdown!.properties) {
          tx.insert(itemProperties)
            .values({
              itemId: item.itemId,
              propertyKey: property.propertyKey,
              shape: property.shape,
              projectedEntriesJson: completeValues.has(property.propertyKey)
                ? JSON.stringify(completeValues.get(property.propertyKey))
                : null,
            })
            .run();
          property.values.forEach((value, ordinal) => {
            tx.insert(itemPropertyValues)
              .values({
                itemId: item.itemId,
                propertyKey: property.propertyKey,
                ordinal,
                valueKind: value.valueKind,
                textValue: value.textValue,
                numberValue: value.numberValue,
                booleanValue: value.booleanValue,
                dateValue: value.dateValue,
                datetimeValue: value.datetimeValue,
                datetimeQueryKey: value.datetimeQueryKey,
                tagCanonicalKey: value.tagCanonicalKey,
              })
              .run();
          });
        }

        for (const canonicalKey of markdown!.frontmatterTags) {
          tx.insert(itemTags)
            .values({ itemId: item.itemId, canonicalKey, origin: 'FRONTMATTER' })
            .onConflictDoNothing()
            .run();
        }
        for (const canonicalKey of markdown!.inlineTags) {
          tx.insert(itemTags)
            .values({ itemId: item.itemId, canonicalKey, origin: 'INLINE' })
            .onConflictDoNothing()
            .run();
        }
        for (const [referenceKind, retain, nextReferences] of [
          ['BODY', retainBodyReferences, facts?.references ?? []],
          ['PROPERTY', retainPropertyReferences, facts?.propertyReferences ?? []],
        ] as const) {
          if (retain) continue;
          const previous = previousReferences.filter(
            (reference) => reference.referenceKind === referenceKind,
          );
          if (
            previous.length === nextReferences.length &&
            nextReferences.every((next, index) => {
              const prior = previous[index]!;
              return (
                prior.target === next.target &&
                prior.syntax === next.syntax &&
                prior.isEmbed === next.isEmbed &&
                prior.label === next.label &&
                prior.raw === next.raw &&
                prior.propertyKey === ('propertyKey' in next ? next.propertyKey : null)
              );
            })
          )
            continue;
          tx.delete(itemBodyReferences)
            .where(
              and(
                eq(itemBodyReferences.itemId, item.itemId),
                eq(itemBodyReferences.referenceKind, referenceKind),
              ),
            )
            .run();
          const boundItems = new Map(
            previousReferences.flatMap(({ target, targetItemId }) =>
              targetItemId ? [[target, targetItemId] as const] : [],
            ),
          );
          for (const [ordinal, reference] of nextReferences.entries()) {
            tx.insert(itemBodyReferences)
              .values({
                itemId: item.itemId,
                referenceKind,
                ordinal,
                ...reference,
                targetNameKey: markdownLocalTargetName(reference.target).toLowerCase() || null,
                targetItemId: boundItems.get(reference.target) ?? null,
              })
              .run();
          }
        }
        if (observeReferenceSnapshot)
          writeFolderReferenceFirstSeen(tx, item.itemId, referenceLocation, observedMs, addedMs);

        if (item.media?.status === 'supported') {
          const probeFacts = supportedMediaRow(item.media);
          tx.insert(itemMedia)
            .values({ itemId: item.itemId, ...probeFacts })
            .onConflictDoUpdate({
              target: itemMedia.itemId,
              // Only the probe owns these columns. Cover derivations have a separate writer.
              set: {
                ...probeFacts,
                geoCity: null,
                geoCityZh: null,
                geoState: null,
                geoStateZh: null,
                geoCountry: null,
                geoCountryCode: null,
                geoVersion: null,
              },
            })
            .run();
        } else if (!preserveTransient) {
          tx.delete(itemMedia).where(eq(itemMedia.itemId, item.itemId)).run();
        }
        if (item.media?.status === 'supported' || !preserveTransient)
          tx.delete(itemTags)
            .where(and(eq(itemTags.itemId, item.itemId), eq(itemTags.origin, 'MEDIA_GEO')))
            .run();
      }

      if (
        batch.stage !== 'DISCOVERY' &&
        batch.scopeResult === 'COMPLETE_SUCCESS' &&
        batch.negativeAdmission === 'CONFIRMED_LOCAL_ABSENCE' &&
        batch.source.availability === 'AVAILABLE'
      ) {
        const unseen = and(
          eq(knowledgeItems.sourceId, batch.source.sourceId),
          lt(knowledgeItems.lastSeenRevision, committedRevision),
        );
        if (trackActivity)
          for (const row of tx
            .select({ itemId: knowledgeItems.itemId, ...folderFileLocationColumns })
            .from(knowledgeItems)
            .where(and(unseen, eq(knowledgeItems.presence, 'PRESENT')))
            .all())
            fileChanges.push({ itemId: row.itemId, before: row });
        const missing = tx
          .update(knowledgeItems)
          .set({ presence: 'MISSING_ON_DEVICE', lastSeenRevision: committedRevision })
          .where(and(unseen, ne(knowledgeItems.presence, 'MISSING_ON_DEVICE')))
          .returning({ itemId: knowledgeItems.itemId })
          .all();
        for (const row of missing) changedItemIds.add(parseItemId(row.itemId));
      }

      const discovery =
        batch.stage === 'DISCOVERY' && batch.scopeResult !== 'POSITIVE_ONLY'
          ? {
              completedDiscoveryRevision,
              ...(completedDiscoveryRevision !== null
                ? { folderActivityBaselined: true as const }
                : {}),
            }
          : {};
      tx.insert(sourceMaterialization)
        .values({ sourceId: batch.source.sourceId, revision: committedRevision, ...discovery })
        .onConflictDoUpdate({
          target: sourceMaterialization.sourceId,
          set: { revision: committedRevision, ...discovery },
        })
        .run();

      writeFolderFileChanges(tx, fileChanges);

      result = {
        status: 'COMMITTED',
        committedRevision,
        changedItemIds: [...changedItemIds],
        sourceChanged,
        ...(initialWebPreviewItemIds.length ? { initialWebPreviewItemIds } : {}),
        ...(dailyWebCoverItems.length ? { dailyWebCoverItems } : {}),
      };
    },
    { behavior: 'immediate' },
  );

  if (!result) fail('MATERIALIZATION_RESULT_MISSING');
  return result;
}

export const PRODUCT_MATERIALIZATION_RECIPE = {
  version: MATERIALIZATION_RECIPE_VERSION,
  tagCanonicalRecipeVersion: TAG_CANONICAL_RECIPE_VERSION,
} as const;

function readBodyAttachmentTargets(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  ownerItemId: string,
  targetItemId?: string,
) {
  return db
    .select({
      referenceKind: itemBodyReferences.referenceKind,
      propertyKey: itemBodyReferences.propertyKey,
      targetItemId: itemBodyReferences.targetItemId,
      target: itemBodyReferences.target,
      syntax: itemBodyReferences.syntax,
      isEmbed: itemBodyReferences.isEmbed,
      label: itemBodyReferences.label,
      raw: itemBodyReferences.raw,
    })
    .from(itemBodyReferences)
    .where(
      and(
        eq(itemBodyReferences.itemId, parseItemId(ownerItemId)),
        inArray(itemBodyReferences.referenceKind, MARKDOWN_CONTENT_REFERENCE_KINDS),
        targetItemId ? eq(itemBodyReferences.targetItemId, parseItemId(targetItemId)) : undefined,
      ),
    )
    .orderBy(asc(itemBodyReferences.referenceKind), asc(itemBodyReferences.ordinal))
    .all();
}

function projectBoundBodyAttachments(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  references: ReturnType<typeof readBodyAttachmentTargets>,
): KnowledgeBodyAttachment[] {
  const ids = [
    ...new Set(
      references.flatMap((reference) => (reference.targetItemId ? [reference.targetItemId] : [])),
    ),
  ];
  if (!ids.length) return [];
  const rows = db
    .select({
      note: fileNoteProjection(knowledgeItems),
      mtimeMs: knowledgeItems.mtimeMs,
      itemId: knowledgeItems.itemId,
      sourceId: knowledgeItems.sourceId,
      relativeLocator: knowledgeItems.relativeLocator,
      relativeLocatorKey: knowledgeItems.relativeLocatorKey,
      sourceTargetKind: knowledgeSources.targetKind,
      sourceBindingKind: knowledgeSources.bindingKind,
      vaultLocator: knowledgeSources.vaultLocator,
      externalLocator: knowledgeSources.externalLocator,
      assetKind: knowledgeItems.assetKind,
      itemPresence: knowledgeItems.presence,
      sourceAvailability: knowledgeSources.availability,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .where(inArray(knowledgeItems.itemId, ids))
    .all();
  const byId = new Map(rows.map((row) => [row.itemId, row]));
  const targets = new Map(
    references.map((reference) => [reference.targetItemId, reference.target]),
  );
  const allTargets = new Map<string, Set<string>>();
  for (const reference of references) {
    if (!reference.targetItemId) continue;
    const values = allTargets.get(reference.targetItemId) ?? new Set<string>();
    values.add(reference.target);
    allTargets.set(reference.targetItemId, values);
  }
  return ids.flatMap((id) => {
    const row = byId.get(id);
    if (!row) return [];
    const vaultBound = row.sourceBindingKind === 'VAULT_RELATIVE';
    const root = vaultBound ? row.vaultLocator : row.externalLocator;
    return [
      {
        reference: mapProductRowToKnowledgeItemReference(row),
        filename: row.relativeLocator.split('/').at(-1)!,
        ...(row.mtimeMs === null ? {} : { modifiedAt: row.mtimeMs }),
        ...(root === null
          ? {}
          : {
              displayBinding: {
                kind: vaultBound ? ('VAULT' as const) : ('EXTERNAL' as const),
                root,
                scope: row.sourceTargetKind === 'FILE' ? '' : row.relativeLocatorKey,
              },
            }),
        target: targets.get(id)!,
        targets: [...allTargets.get(id)!],
        note: row.note,
      },
    ];
  });
}

export function projectBodyWebLinks(
  references: readonly { target: string; syntax: string | null; targetItemId?: string | null }[],
) {
  const webUrls = new Map<string, Set<string>>();
  for (const { target, targetItemId, syntax } of references) {
    if (targetItemId || !isMarkdownBodyWebReference(target, syntax)) continue;
    try {
      const key = ikuKanbanWebUrlKey(target);
      let group = webUrls.get(key);
      if (!group) webUrls.set(key, (group = new Set()));
      group.add(target);
    } catch {
      // This shared projection also contains ordinary Markdown file references.
    }
  }
  return [...webUrls.values()].map((group) => {
    const targets = [...group];
    return { url: targets[0]!, targets };
  });
}

export function readKnowledgeBodyWebUrls(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  ownerItemId: string,
) {
  return projectBodyWebLinks(readBodyAttachmentTargets(db, ownerItemId)).map(({ url }) => url);
}

export function readKnowledgeBodyAttachmentProjection(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  ownerItemId: string,
) {
  const references = readBodyAttachmentTargets(db, ownerItemId);
  const bound = new Set(
    references.flatMap(({ targetItemId, target }) => (targetItemId ? [target] : [])),
  );
  const unbound = new Map<string, { target: string; filename: string; observedAt?: number }>();
  for (const { target } of references) {
    if (
      bound.has(target) ||
      !(isLibraryCoverRawTargetAdmissible(target) || target.toLowerCase().startsWith('file://'))
    )
      continue;
    const filename = markdownLocalTargetName(target);
    if (/\.[a-z0-9]+$/iu.test(filename)) unbound.set(target, { target, filename });
  }
  const links = projectBodyWebLinks(references);
  const webTimes = new Map<string, number>();
  const fileLinkTimes = new Map<string, number>();
  const boundFileTimes = new Map<string, number>();
  if (references.length) {
    const observations = db
      .select({
        target: folderReferenceFirstSeen.target,
        targetKind: folderReferenceFirstSeen.targetKind,
        observedAt: folderReferenceFirstSeen.observedMs,
      })
      .from(knowledgeItems)
      .innerJoin(
        folderReferenceFirstSeen,
        and(
          eq(knowledgeItems.sourceId, folderReferenceFirstSeen.sourceId),
          eq(knowledgeItems.relativeLocatorKey, folderReferenceFirstSeen.relativeLocatorKey),
        ),
      )
      .where(eq(knowledgeItems.itemId, ownerItemId))
      .all();
    for (const { target, targetKind, observedAt } of observations) {
      if (targetKind === 'FILE_LINK') {
        fileLinkTimes.set(target, observedAt);
        continue;
      }
      if (targetKind === 'FILE') {
        boundFileTimes.set(target, observedAt);
        continue;
      }
      try {
        const key = ikuKanbanWebUrlKey(target);
        webTimes.set(key, Math.min(webTimes.get(key) ?? observedAt, observedAt));
      } catch {
        // The observation table also records URL-like text excluded from attachment previews.
      }
    }
  }
  return {
    bodyAttachments: projectBoundBodyAttachments(db, references).map((attachment) => {
      const observedAt =
        boundFileTimes.get(attachment.reference.itemId) ?? fileLinkTimes.get(attachment.target);
      return observedAt === undefined ? attachment : { ...attachment, observedAt };
    }),
    bodyWebLinks: links.map((link) => {
      const observedAt = webTimes.get(ikuKanbanWebUrlKey(link.url));
      return observedAt === undefined ? link : { ...link, observedAt };
    }),
    ...(unbound.size
      ? {
          bodyUnboundFiles: [...unbound.values()].map((file) => {
            const observedAt = fileLinkTimes.get(file.target);
            return observedAt === undefined ? file : { ...file, observedAt };
          }),
        }
      : {}),
  };
}

export function isInitialFolderCoverAvailable(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  itemId: string,
  bodySha256?: string,
  dailyObservedAt?: number,
) {
  const item = db
    .select({
      presence: knowledgeItems.presence,
      sha: knowledgeItems.contentSha256,
      referencesCoverage: knowledgeItems.markdownReferencesCoverage,
      properties: knowledgeItems.metadataCoverCandidatesJson,
      cover: itemDetails.coverAttachmentId,
      cleared: itemDetails.coverClearedAt,
      sourceId: knowledgeItems.sourceId,
      relativeLocatorKey: knowledgeItems.relativeLocatorKey,
    })
    .from(knowledgeItems)
    .leftJoin(itemDetails, eq(itemDetails.bodyFileItemId, knowledgeItems.itemId))
    .where(eq(knowledgeItems.itemId, itemId))
    .get();
  if (
    item?.presence !== 'PRESENT' ||
    (bodySha256 !== undefined && item.sha !== bodySha256) ||
    (dailyObservedAt !== undefined && item.referencesCoverage !== 'COMPLETE') ||
    !readMetadataCoverCandidateRepresentation(item.properties)?.targets ||
    !hasAvailableCoverSlot(db, { ...item, body: itemId }, dailyObservedAt)
  )
    return false;
  if (dailyObservedAt !== undefined) {
    const localPreviews = readKnowledgeBodyAttachments(db, itemId).filter(
      ({ reference, filename }) =>
        reference.availability === 'PRESENT' &&
        isIkuKanbanCoverAttachment({ filename, mime: null }),
    );
    if (localPreviews.length) {
      if (item.cleared === null) return false;
      if (
        db
          .select({ target: folderReferenceFirstSeen.target })
          .from(folderReferenceFirstSeen)
          .where(
            and(
              eq(folderReferenceFirstSeen.sourceId, item.sourceId),
              eq(folderReferenceFirstSeen.relativeLocatorKey, item.relativeLocatorKey),
              eq(folderReferenceFirstSeen.targetKind, 'FILE'),
              inArray(
                folderReferenceFirstSeen.target,
                localPreviews.map(({ reference }) => reference.itemId),
              ),
              gt(folderReferenceFirstSeen.observedMs, item.cleared),
            ),
          )
          .get()
      )
        return false;
    }
  }
  return true;
}

function hasBoundPropertyCover(db: Pick<ReturnType<typeof drizzle>, 'select'>, itemId: string) {
  // Metadata projects every text property. Only an actual bound cover reserves the slot.
  return db
    .select({ target: itemBodyReferences.target })
    .from(itemBodyReferences)
    .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemBodyReferences.targetItemId))
    .where(
      and(
        eq(itemBodyReferences.itemId, itemId),
        inArray(itemBodyReferences.referenceKind, ['PROPERTY_COVER', 'PROPERTY']),
        inArray(knowledgeItems.assetKind, ['IMAGE', 'VIDEO']),
        eq(knowledgeItems.presence, 'PRESENT'),
      ),
    )
    .all()
    .some(({ target }) => isLibraryCoverRawTargetAdmissible(target));
}

function hasAvailableCoverSlot(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  card: { cover: string | null; cleared: number | null; body: string | null },
  observedAt?: number,
) {
  return (
    card.cover === null &&
    (card.cleared === null || (observedAt !== undefined && card.cleared < observedAt)) &&
    (!card.body || !hasBoundPropertyCover(db, card.body))
  );
}

/** A ready preview only fills a slot that stayed empty and was not cleared during this handoff. */
export function canAcceptReadyCardCover(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  cardId: string,
  observedAt: number,
) {
  const card = db
    .select({
      cover: itemDetails.coverAttachmentId,
      cleared: itemDetails.coverClearedAt,
      body: itemDetails.bodyFileItemId,
    })
    .from(itemDetails)
    .where(eq(itemDetails.id, cardId))
    .get();
  return !!card && hasAvailableCoverSlot(db, card, observedAt);
}

export function readKnowledgeBodyAttachments(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  ownerItemId: string,
  targetItemId?: string,
): KnowledgeBodyAttachment[] {
  return projectBoundBodyAttachments(db, readBodyAttachmentTargets(db, ownerItemId, targetItemId));
}

/** Resolve only committed, directly-used Markdown; attachment-only MD does not recursively crawl a graph. */
export function runKnowledgeBodyReferenceOperation(database: DatabaseSync, input: unknown) {
  if (!input || typeof input !== 'object') fail('BODY_REFERENCE_REQUEST_INVALID');
  const request = input as {
    action?: unknown;
    itemId?: unknown;
    afterOrdinal?: unknown;
    targets?: unknown;
    missingItemIds?: unknown;
    lateFileNameKeys?: unknown;
    afterReferenceKind?: unknown;
    bindings?: unknown;
    itemIds?: unknown;
    afterItemId?: unknown;
    targetItemId?: unknown;
    bodySha256?: unknown;
    dailyObservedAt?: unknown;
    expectedRevision?: unknown;
    expectedOwner?: { sourceId: string; relativeLocator: string };
    directions?: { readonly links?: boolean; readonly backlinks?: boolean };
    spaceId?: unknown;
  };
  const db = drizzle({ client: database });
  if (request.action === 'late-local-links') {
    if (!Array.isArray(request.itemIds) || request.itemIds.length > 128)
      fail('BODY_REFERENCE_ITEMS_INVALID');
    const ids = request.itemIds.map(parseItemId);
    const fresh = db
      .select({
        sourceId: knowledgeItems.sourceId,
        key: knowledgeItems.fileNameKey,
        kind: knowledgeItems.assetKind,
      })
      .from(knowledgeItems)
      .where(
        and(
          inArray(knowledgeItems.itemId, ids),
          eq(knowledgeItems.presence, 'PRESENT'),
          visibleItemSQL(),
        ),
      )
      .all();
    if (
      request.lateFileNameKeys !== undefined &&
      (!Array.isArray(request.lateFileNameKeys) ||
        request.lateFileNameKeys.length > 2 ||
        request.lateFileNameKeys.some((key) => typeof key !== 'string' || !key))
    )
      fail('BODY_REFERENCE_ITEMS_INVALID');
    const keys = [
      ...new Set([
        ...((request.lateFileNameKeys as readonly string[] | undefined) ?? []),
        ...fresh.flatMap(({ key, kind }) =>
          key ? (kind === 'MARKDOWN' && key.endsWith('.md') ? [key, key.slice(0, -3)] : [key]) : [],
        ),
      ]),
    ];
    if (!keys.length) return [];
    let after = request.afterItemId === undefined ? undefined : parseItemId(request.afterItemId);
    const sources = new Set(fresh.map(({ sourceId }) => sourceId));
    const pending: ItemId[] = [];
    while (pending.length < 128) {
      const owners = db
        .selectDistinct({ itemId: knowledgeItems.itemId, sourceId: knowledgeItems.sourceId })
        .from(itemBodyReferences)
        .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemBodyReferences.itemId))
        .where(
          and(
            sql`${itemBodyReferences.targetItemId} is null`,
            visibleItemSQL(),
            productBodyReferenceOwnerSQL(),
            after && gt(knowledgeItems.itemId, after),
            inArray(itemBodyReferences.targetNameKey, keys),
          ),
        )
        .orderBy(asc(knowledgeItems.itemId))
        .limit(128)
        .all();
      if (!owners.length) break;
      const crossSource = owners
        .filter(({ sourceId }) => !sources.has(sourceId))
        .map(({ itemId }) => itemId);
      const explicitOwners = new Set(
        crossSource.length
          ? db
              .select({ itemId: itemBodyReferences.itemId, target: itemBodyReferences.target })
              .from(itemBodyReferences)
              .where(
                and(
                  inArray(itemBodyReferences.itemId, crossSource),
                  inArray(itemBodyReferences.targetNameKey, keys),
                  sql`${itemBodyReferences.targetItemId} is null`,
                ),
              )
              .all()
              .filter(({ target }) => isExplicitMarkdownLocalTarget(target))
              .map(({ itemId }) => itemId)
          : [],
      );
      for (const { itemId, sourceId } of owners)
        if (sources.has(sourceId) || explicitOwners.has(itemId)) pending.push(parseItemId(itemId));
      if (owners.length < 128) break;
      after = parseItemId(owners.at(-1)!.itemId);
    }
    return pending.slice(0, 128);
  }
  if (request.action === 'read-unbound-cover') {
    const itemId = parseItemId(request.itemId);
    const after = request.afterOrdinal ?? -1;
    if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < -1)
      fail('BODY_REFERENCE_CURSOR_INVALID');
    return db
      .select({
        ordinal: itemBodyReferences.ordinal,
        target: itemBodyReferences.target,
        contentSha256: knowledgeItems.contentSha256,
      })
      .from(itemBodyReferences)
      .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemBodyReferences.itemId))
      .where(
        and(
          eq(itemBodyReferences.itemId, itemId),
          eq(itemBodyReferences.referenceKind, 'PROPERTY_COVER'),
          gt(itemBodyReferences.ordinal, after),
          sql`${itemBodyReferences.targetItemId} is null`,
        ),
      )
      .orderBy(asc(itemBodyReferences.ordinal))
      .limit(128)
      .all();
  }
  if (request.action === 'bound-file-links') {
    if (!Array.isArray(request.itemIds) || request.itemIds.length > 1000)
      fail('BODY_REFERENCE_ITEMS_INVALID');
    const ids = request.itemIds.map(parseItemId);
    const target = alias(knowledgeItems, 'linked_file');
    const space =
      request.spaceId === undefined ? undefined : sql`${parseContentSpaceId(request.spaceId)}`;
    const edges = db
      .selectDistinct({
        ownerItemId: knowledgeItems.itemId,
        ownerSourceId: knowledgeItems.sourceId,
        ownerRelativeLocator: knowledgeItems.relativeLocator,
        ownerAssetKind: knowledgeItems.assetKind,
        targetItemId: target.itemId,
        targetSourceId: target.sourceId,
        targetRelativeLocator: target.relativeLocator,
        targetAssetKind: target.assetKind,
      })
      .from(itemBodyReferences)
      .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemBodyReferences.itemId))
      .innerJoin(target, eq(target.itemId, itemBodyReferences.targetItemId))
      .where(
        and(
          inArray(itemBodyReferences.referenceKind, MARKDOWN_CONTENT_REFERENCE_KINDS),
          eq(knowledgeItems.presence, 'PRESENT'),
          eq(target.presence, 'PRESENT'),
          visibleItemSQL(),
          visibleItemSQL(target.relativeLocatorKey, target.sourceId),
          or(
            request.directions?.links
              ? and(
                  inArray(knowledgeItems.itemId, ids),
                  space && productItemLibraryVisibilitySQL(target, space),
                )
              : undefined,
            request.directions?.backlinks
              ? and(
                  inArray(target.itemId, ids),
                  space && productItemLibraryVisibilitySQL(knowledgeItems, space),
                )
              : undefined,
          ) ?? sql`0`,
        ),
      )
      .all();
    return edges;
  }
  if (request.action === 'local-link-candidates') {
    const itemId = parseItemId(request.itemId);
    if (
      !Array.isArray(request.targets) ||
      request.targets.length > 128 ||
      request.targets.some((target) => typeof target !== 'string')
    )
      fail('BODY_REFERENCE_ITEMS_INVALID');
    return readLocalLinkCandidates(db, itemId, request.targets as string[]);
  }
  if (request.action === 'local-link-scopes') {
    const itemId = parseItemId(request.itemId);
    const owner = db
      .select({
        sourceId: knowledgeItems.sourceId,
        relativeLocatorKey: knowledgeItems.relativeLocatorKey,
      })
      .from(knowledgeItems)
      .where(
        and(eq(knowledgeItems.itemId, itemId), visibleItemSQL(), productBodyReferenceOwnerSQL()),
      )
      .get();
    if (!owner) return [];
    const scopes = db
      .select({
        space: spaceMountScopes.owningSpaceId,
        mount: spaceMountScopes.owningMountSourceId,
        mountScope: spaceMountScopes.owningMountRelativeScopeKey,
        effect: spaceMountScopes.scopeEffect,
        path: spaceMountScopes.resolvedRelativeScopeKey,
      })
      .from(spaceMountScopes)
      .where(
        and(
          eq(spaceMountScopes.resolvedSourceId, owner.sourceId),
          productItemLibraryVisibilitySQL(
            {
              sourceId: sql`${owner.sourceId}`,
              relativeLocatorKey: sql`${owner.relativeLocatorKey}`,
            },
            spaceMountScopes.owningSpaceId,
          ),
        ),
      )
      .all();
    const mountKey = ({ space, mount, mountScope }: (typeof scopes)[number]) =>
      JSON.stringify([space, mount, mountScope]);
    const excludes = new Map<string, string[]>();
    for (const scope of scopes) {
      if (scope.effect !== 'EXCLUDE') continue;
      const key = mountKey(scope);
      const excluded = excludes.get(key) ?? [];
      excluded.push(scope.path);
      excludes.set(key, excluded);
    }
    return scopes.flatMap((scope) =>
      scope.effect === 'INCLUDE'
        ? [{ include: scope.path, excludes: excludes.get(mountKey(scope)) ?? [] }]
        : [],
    );
  }
  if (request.action === 'reconcile-covers') {
    if (
      !Array.isArray(request.itemIds) ||
      request.itemIds.length > 128 ||
      typeof request.expectedRevision !== 'number' ||
      !Number.isSafeInteger(request.expectedRevision)
    )
      fail('BODY_REFERENCE_COVER_REQUEST_INVALID');
    const ids = request.itemIds.map(parseItemId);
    const revision = request.expectedRevision;
    return db.transaction((tx) => {
      const selected = tx
        .select({
          cardId: itemDetails.id,
          attachmentId: ikuKanbanAttachment.id,
          itemId: ikuKanbanAttachment.itemId,
          url: ikuKanbanAttachment.sourceUrl,
          links: itemDetails.referenceLinks,
          bodyId: knowledgeItems.itemId,
          sourceId: knowledgeItems.sourceId,
          locator: knowledgeItems.relativeLocatorKey,
        })
        .from(knowledgeItems)
        .innerJoin(itemDetails, eq(itemDetails.bodyFileItemId, knowledgeItems.itemId))
        .innerJoin(ikuKanbanAttachment, eq(ikuKanbanAttachment.id, itemDetails.coverAttachmentId))
        .where(
          and(
            inArray(knowledgeItems.itemId, ids),
            eq(knowledgeItems.lastSeenRevision, revision),
            eq(knowledgeItems.presence, 'PRESENT'),
            eq(knowledgeItems.markdownReferencesCoverage, 'COMPLETE'),
          ),
        )
        .all();
      const cleared = new Set<ItemId>();
      for (const cover of selected) {
        const key = cover.url && ikuKanbanWebUrlKey(cover.url);
        if (
          key &&
          (cover.links?.some((link) => !link.bodyWeb && ikuKanbanWebUrlKey(link.url) === key) ||
            readKnowledgeBodyWebUrls(tx, cover.bodyId).some(
              (url) => ikuKanbanWebUrlKey(url) === key,
            ))
        )
          continue;
        if (
          !key &&
          (!cover.itemId || readBodyAttachmentTargets(tx, cover.bodyId, cover.itemId).length)
        )
          continue;
        // Discovery may have discarded the previous projection before this complete body commit.
        const history = tx
          .select({ target: folderReferenceFirstSeen.target })
          .from(folderReferenceFirstSeen)
          .where(
            and(
              eq(folderReferenceFirstSeen.sourceId, cover.sourceId),
              eq(folderReferenceFirstSeen.relativeLocatorKey, cover.locator),
              eq(folderReferenceFirstSeen.targetKind, key ? 'URL' : 'FILE'),
              key ? undefined : eq(folderReferenceFirstSeen.target, cover.itemId!),
            ),
          );
        if (
          !(key
            ? projectBodyWebLinks(
                history.all().map(({ target }) => ({ target, syntax: null })),
              ).some(({ url }) => ikuKanbanWebUrlKey(url) === key)
            : history.get())
        )
          continue;
        tx.update(itemDetails)
          .set(clearedAttachmentCover())
          .where(
            and(
              eq(itemDetails.id, cover.cardId),
              eq(itemDetails.coverAttachmentId, cover.attachmentId),
            ),
          )
          .run();
        cleared.add(parseItemId(cover.bodyId));
      }
      return [...cleared];
    });
  }
  if (request.action === 'consumers') {
    if (!Array.isArray(request.itemIds) || request.itemIds.length > 128)
      fail('BODY_REFERENCE_ITEMS_INVALID');
    const ids = request.itemIds.map(parseItemId);
    if (!ids.length) return { items: [] };
    const after = request.afterItemId === undefined ? undefined : parseItemId(request.afterItemId);
    const rows = db
      .selectDistinct({ itemId: knowledgeItems.itemId, sourceId: knowledgeItems.sourceId })
      .from(itemBodyReferences)
      .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemBodyReferences.itemId))
      .where(
        and(
          inArray(itemBodyReferences.targetItemId, ids),
          eq(knowledgeItems.presence, 'PRESENT'),
          after ? gt(knowledgeItems.itemId, after) : undefined,
        ),
      )
      .orderBy(asc(knowledgeItems.itemId))
      .limit(129)
      .all();
    const items = rows
      .slice(0, 128)
      .map((row) => ({ itemId: parseItemId(row.itemId), sourceId: parseSourceId(row.sourceId) }));
    return { items, ...(rows.length > 128 ? { nextAfterItemId: items.at(-1)!.itemId } : {}) };
  }
  if (request.action === 'sources' || request.action === 'invalidate') {
    if (!Array.isArray(request.itemIds) || request.itemIds.length > 128)
      fail('BODY_REFERENCE_ITEMS_INVALID');
    const ids = request.itemIds.map(parseItemId);
    const sources = db
      .selectDistinct({ sourceId: knowledgeItems.sourceId })
      .from(itemBodyReferences)
      .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemBodyReferences.targetItemId))
      .where(inArray(itemBodyReferences.itemId, ids))
      .all()
      .map((row) => parseSourceId(row.sourceId));
    if (request.action === 'invalidate')
      db.transaction(() => {
        db.update(itemBodyReferences)
          .set({ targetItemId: null })
          .where(inArray(itemBodyReferences.itemId, ids))
          .run();
        db.update(knowledgeItems)
          .set({ metadataCoverCandidatesJson: null })
          .where(inArray(knowledgeItems.itemId, ids))
          .run();
      });
    return sources;
  }
  const itemId = parseItemId(request.itemId);
  if (request.action === 'attachment-targets') {
    if (
      !Array.isArray(request.targets) ||
      request.targets.length > 128 ||
      request.targets.some((target) => typeof target !== 'string')
    )
      fail('BODY_REFERENCE_TARGETS_INVALID');
    if (!request.targets.length) return [];
    return db
      .selectDistinct({ target: itemBodyReferences.target })
      .from(itemBodyReferences)
      .where(
        and(
          eq(itemBodyReferences.itemId, itemId),
          inArray(itemBodyReferences.referenceKind, MARKDOWN_CONTENT_REFERENCE_KINDS),
          inArray(itemBodyReferences.target, request.targets),
        ),
      )
      .all()
      .map(({ target }) => target);
  }
  if (request.action === 'initial-cover-candidates') {
    if (
      typeof request.bodySha256 !== 'string' ||
      (request.dailyObservedAt !== undefined &&
        (typeof request.dailyObservedAt !== 'number' ||
          !Number.isSafeInteger(request.dailyObservedAt) ||
          request.dailyObservedAt < 0))
    )
      fail('BODY_REFERENCE_REQUEST_INVALID');
    return isInitialFolderCoverAvailable(
      db,
      itemId,
      request.dailyObservedAt === undefined ? request.bodySha256 : undefined,
      request.dailyObservedAt,
    )
      ? readKnowledgeBodyAttachmentProjection(db, itemId)
      : null;
  }
  if (request.action === 'attachments')
    return readKnowledgeBodyAttachments(
      db,
      itemId,
      request.targetItemId === undefined ? undefined : parseItemId(request.targetItemId),
    );
  const owner = db.select().from(knowledgeItems).where(eq(knowledgeItems.itemId, itemId)).get();
  if (request.action === 'read') {
    const after = request.afterOrdinal ?? -1;
    const kind = request.afterReferenceKind ?? 'BODY';
    if (kind !== 'BODY' && kind !== 'PROPERTY') fail('BODY_REFERENCE_CURSOR_INVALID');
    const ids = request.missingItemIds;
    if (ids !== undefined && (!Array.isArray(ids) || ids.length > 128))
      fail('BODY_REFERENCE_ITEMS_INVALID');
    const targets = Array.isArray(ids) ? ids.map(parseItemId) : undefined;
    if (targets?.length === 0) return [];
    if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < -1)
      fail('BODY_REFERENCE_CURSOR_INVALID');
    if (
      !owner ||
      owner.assetKind !== 'MARKDOWN' ||
      !owner.contentSha256 ||
      owner.markdownReferencesCoverage !== 'COMPLETE'
    )
      return [];
    if (
      !db
        .select({ id: knowledgeItems.itemId })
        .from(knowledgeItems)
        .where(and(eq(knowledgeItems.itemId, itemId), productBodyReferenceOwnerSQL()))
        .get()
    )
      return [];
    const source = db
      .select()
      .from(knowledgeSources)
      .where(eq(knowledgeSources.sourceId, owner.sourceId))
      .get()!;
    const reference = mapProductRowToKnowledgeItemReference({
      ...owner,
      itemPresence: owner.presence,
      sourceAvailability: source.availability,
    });
    return db
      .select({
        ...getTableColumns(itemBodyReferences),
        targetMissing:
          sql`EXISTS (SELECT 1 FROM items WHERE items.item_id = ${itemBodyReferences.targetItemId}
          AND items.presence = 'MISSING_ON_DEVICE')`.mapWith(Boolean),
      })
      .from(itemBodyReferences)
      .where(
        and(
          eq(itemBodyReferences.itemId, itemId),
          inArray(itemBodyReferences.referenceKind, MARKDOWN_CONTENT_REFERENCE_KINDS),
          or(
            gt(itemBodyReferences.referenceKind, kind),
            and(eq(itemBodyReferences.referenceKind, kind), gt(itemBodyReferences.ordinal, after)),
          ),
          targets ? inArray(itemBodyReferences.targetItemId, targets) : undefined,
        ),
      )
      .orderBy(asc(itemBodyReferences.referenceKind), asc(itemBodyReferences.ordinal))
      .limit(128)
      .all()
      .map(({ referenceKind, ...entry }) => ({
        ...entry,
        referenceKind: referenceKind === 'PROPERTY' ? 'PROPERTY' : 'BODY',
        reference,
        sourceId: owner.sourceId,
        relativeLocator: owner.relativeLocator,
        contentSha256: owner.contentSha256,
      }));
  }
  if (
    request.action !== 'bind' ||
    !Array.isArray(request.bindings) ||
    request.bindings.length > 128
  )
    fail('BODY_REFERENCE_BINDINGS_INVALID');
  const bindings = request.bindings;
  return db.transaction((tx) => {
    const current = tx
      .select({
        sha: knowledgeItems.contentSha256,
        sourceId: knowledgeItems.sourceId,
        relativeLocator: knowledgeItems.relativeLocator,
        relativeLocatorKey: knowledgeItems.relativeLocatorKey,
      })
      .from(knowledgeItems)
      .where(and(eq(knowledgeItems.itemId, itemId), productBodyReferenceOwnerSQL()))
      .get();
    if (
      !current ||
      (request.expectedOwner &&
        (request.expectedOwner.sourceId !== current.sourceId ||
          request.expectedOwner.relativeLocator !== current.relativeLocator))
    )
      return bindings.map(() => false);
    const repairedTargets = new Map<ItemId, ItemId>();
    const observedOrdinals: { referenceKind: MarkdownContentReferenceKind; ordinal: number }[] = [];
    const results = bindings.map((bindingInput: unknown) => {
      if (!bindingInput || typeof bindingInput !== 'object') fail('BODY_REFERENCE_BINDING_INVALID');
      const binding = bindingInput as {
        referenceKind?: MarkdownContentReferenceKind | 'PROPERTY_COVER';
        ordinal?: unknown;
        target?: unknown;
        contentSha256?: unknown;
        targetItemId?: unknown;
        expectedTargetItemId?: unknown;
      };
      if (
        !Number.isSafeInteger(binding.ordinal) ||
        typeof binding.target !== 'string' ||
        typeof binding.contentSha256 !== 'string'
      )
        fail('BODY_REFERENCE_BINDING_INVALID');
      const targetItemId = parseItemId(binding.targetItemId);
      const referenceKind = binding.referenceKind ?? 'BODY';
      if (
        referenceKind !== 'BODY' &&
        referenceKind !== 'PROPERTY' &&
        referenceKind !== 'PROPERTY_COVER'
      )
        fail('BODY_REFERENCE_BINDING_INVALID');
      if (current.sha !== binding.contentSha256) return false;
      const reference = tx
        .select()
        .from(itemBodyReferences)
        .where(
          and(
            eq(itemBodyReferences.itemId, itemId),
            eq(itemBodyReferences.referenceKind, referenceKind),
            eq(itemBodyReferences.ordinal, binding.ordinal as number),
          ),
        )
        .get();
      if (!reference || reference.target !== binding.target) return false;
      if (
        referenceKind === 'PROPERTY_COVER' &&
        !tx
          .select({ id: knowledgeItems.itemId })
          .from(knowledgeItems)
          .where(
            and(
              eq(knowledgeItems.itemId, targetItemId),
              eq(knowledgeItems.presence, 'PRESENT'),
              inArray(knowledgeItems.assetKind, ['IMAGE', 'VIDEO']),
              visibleItemSQL(),
            ),
          )
          .get()
      )
        return false;
      if (binding.expectedTargetItemId !== undefined) {
        const expected = parseItemId(binding.expectedTargetItemId);
        if (
          reference.targetItemId !== expected ||
          expected === targetItemId ||
          !tx
            .select({ id: knowledgeItems.itemId })
            .from(knowledgeItems)
            .where(
              and(
                eq(knowledgeItems.itemId, expected),
                eq(knowledgeItems.presence, 'MISSING_ON_DEVICE'),
              ),
            )
            .get() ||
          !tx
            .select({ id: knowledgeItems.itemId })
            .from(knowledgeItems)
            .where(
              and(eq(knowledgeItems.itemId, targetItemId), eq(knowledgeItems.presence, 'PRESENT')),
            )
            .get()
        )
          return false;
        const replacement = repairedTargets.get(expected);
        if (replacement && replacement !== targetItemId)
          fail('BODY_REFERENCE_REPAIR_TARGET_CONFLICT');
        repairedTargets.set(expected, targetItemId);
      } else if (reference.targetItemId && reference.targetItemId !== targetItemId) return false;
      if (reference.targetItemId === targetItemId) return true;
      tx.update(itemBodyReferences)
        .set({ targetItemId })
        .where(
          and(
            eq(itemBodyReferences.itemId, itemId),
            eq(itemBodyReferences.referenceKind, referenceKind),
            eq(itemBodyReferences.ordinal, reference.ordinal),
          ),
        )
        .run();
      if (referenceKind !== 'PROPERTY_COVER')
        observedOrdinals.push({ referenceKind, ordinal: reference.ordinal });
      return true;
    });
    bindFolderReferenceFirstSeen(tx, itemId, current, observedOrdinals);
    for (const [previousId, targetId] of repairedTargets)
      rebindFolderReferenceFirstSeen(tx, current, previousId, targetId);
    if (repairedTargets.size)
      tx.update(knowledgeItems)
        .set({ metadataCoverCandidatesJson: null })
        .where(eq(knowledgeItems.itemId, itemId))
        .run();
    return results;
  });
}

/** SQL execution of the original Space/Mount visibility semantics; also used for relation demand. */
export function productItemLibraryVisibilitySQL(
  item: { sourceId: SQLWrapper; relativeLocatorKey: SQLWrapper } = knowledgeItems,
  owningSpace?: SQLWrapper,
) {
  return sql`EXISTS (SELECT 1 FROM space_mount_scopes inc WHERE ${owningSpace ? sql`inc.owning_space_id=${owningSpace} AND` : sql.empty()} inc.resolved_source_id=${item.sourceId} AND inc.scope_effect='INCLUDE' AND (inc.resolved_relative_scope_key='' OR ${item.relativeLocatorKey}=inc.resolved_relative_scope_key OR substr(${item.relativeLocatorKey},1,length(inc.resolved_relative_scope_key)+1)=inc.resolved_relative_scope_key||'/') AND NOT EXISTS (SELECT 1 FROM space_mount_scopes exc WHERE exc.owning_space_id=inc.owning_space_id AND exc.owning_mount_source_id=inc.owning_mount_source_id AND exc.owning_mount_relative_scope_key=inc.owning_mount_relative_scope_key AND exc.resolved_source_id=${item.sourceId} AND exc.scope_effect='EXCLUDE' AND (exc.resolved_relative_scope_key='' OR ${item.relativeLocatorKey}=exc.resolved_relative_scope_key OR substr(${item.relativeLocatorKey},1,length(exc.resolved_relative_scope_key)+1)=exc.resolved_relative_scope_key||'/')))`;
}

function readLocalLinkCandidates(
  db: ReturnType<typeof drizzle>,
  itemId: ItemId,
  targets: readonly string[],
) {
  const owner = db
    .select({
      sourceId: knowledgeItems.sourceId,
      relativeLocatorKey: knowledgeItems.relativeLocatorKey,
    })
    .from(knowledgeItems)
    .where(and(eq(knowledgeItems.itemId, itemId), visibleItemSQL(), productBodyReferenceOwnerSQL()))
    .get();
  if (!owner) return [];
  const links = targets.map((target) => ({ target, names: markdownLocalLinkCandidates(target) }));
  const keys = [...new Set(links.flatMap(({ names }) => names.map(({ key }) => key)))];
  if (!keys.length) return [];
  const space = sql.raw('note_scope.space_id');
  const candidates = db
    .select({
      itemId: knowledgeItems.itemId,
      path: knowledgeItems.relativeLocatorKey,
      fileNameKey: knowledgeItems.fileNameKey,
      assetKind: knowledgeItems.assetKind,
    })
    .from(knowledgeItems)
    .where(
      and(
        eq(knowledgeItems.sourceId, owner.sourceId),
        sql`${knowledgeItems.presence} = 'PRESENT'`,
        inArray(knowledgeItems.fileNameKey, keys),
        ne(knowledgeItems.itemId, itemId),
        visibleItemSQL(),
        sql`EXISTS (SELECT 1 FROM content_spaces note_scope WHERE
        ${productItemLibraryVisibilitySQL({ sourceId: sql`${owner.sourceId}`, relativeLocatorKey: sql`${owner.relativeLocatorKey}` }, space)}
        AND ${productItemLibraryVisibilitySQL(knowledgeItems, space)})`,
      ),
    )
    .all();
  const originalFolder = posix.dirname(owner.relativeLocatorKey);
  const folder = originalFolder.toLowerCase();
  return links.flatMap(({ target, names }) => {
    let match: (typeof candidates)[number] | undefined;
    for (const { path, key } of names) {
      const originalLink = posix.normalize(path);
      const originalNearby = posix.join(originalFolder, originalLink);
      const link = originalLink.toLowerCase();
      const nearby = originalNearby.toLowerCase();
      if (nearby === '..' || nearby.startsWith('../')) continue;
      const explicit = path.startsWith('./') || path.startsWith('../');
      const rank = (locator: string) => {
        const candidate = locator.toLowerCase();
        if (candidate === nearby) return 0;
        if (explicit) return 4;
        if (candidate === link) return 1;
        if (!candidate.endsWith('/' + link)) return 4;
        return folder === '.' || candidate.startsWith(folder + '/') ? 2 : 3;
      };
      match = candidates
        .filter((candidate) => candidate.fileNameKey === key)
        .map((candidate) => {
          const order = rank(candidate.path);
          const exact =
            order === 0
              ? candidate.path === originalNearby
              : order === 1
                ? candidate.path === originalLink
                : candidate.path.endsWith('/' + originalLink);
          return { candidate, rank: order, exact };
        })
        .filter((entry) => entry.rank < 4)
        .toSorted(
          (a, b) =>
            a.rank - b.rank ||
            Number(b.exact) - Number(a.exact) ||
            a.candidate.path.length - b.candidate.path.length ||
            (a.candidate.path < b.candidate.path
              ? -1
              : a.candidate.path > b.candidate.path
                ? 1
                : 0),
        )[0]?.candidate;
      if (match) break;
    }
    return match
      ? [
          {
            target,
            itemId: parseItemId(match.itemId),
            assetKind: match.assetKind as AssetKind,
            sourceId: parseSourceId(owner.sourceId),
            relativeLocator: parseRelativeLocatorKey(match.path),
            availability: 'PRESENT' as const,
          },
        ]
      : [];
  });
}
export function productBodyReferenceOwnerSQL(
  item: {
    itemId: SQLWrapper;
    sourceId: SQLWrapper;
    relativeLocatorKey: SQLWrapper;
    presence: SQLWrapper;
  } = knowledgeItems,
) {
  return and(
    eq(item.presence, 'PRESENT'),
    or(
      productItemLibraryVisibilitySQL(item),
      sql`EXISTS (SELECT 1 FROM item_details c JOIN iku_kanban_list l ON l.id=c.list_id JOIN iku_kanban_board b ON b.id=l.board_id WHERE c.body_file_item_id=${item.itemId} AND c.archived=0 AND l.closed=0 AND b.archived=0)`,
      sql`EXISTS (SELECT 1 FROM iku_kanban_attachment a JOIN item_details c ON c.id=a.card_id JOIN iku_kanban_list l ON l.id=c.list_id JOIN iku_kanban_board b ON b.id=l.board_id WHERE a.item_id=${item.itemId} AND (a.direct_link=1 OR EXISTS (SELECT 1 FROM iku_kanban_attachment_member m WHERE m.attachment_id=a.id AND m.included=1)) AND c.archived=0 AND l.closed=0 AND b.archived=0)`,
    ),
  )!;
}
