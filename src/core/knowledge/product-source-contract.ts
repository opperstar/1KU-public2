/**
 * OWNER CONTRACT — Product Source durable/admission contract Owner.
 * Owns: Product Source Domain schema/rules, legacy C01 migration contracts, epoch-3/4 artifact envelopes,
 * cross-domain validation, Source parent topology, operation intent, and provider-neutral path equivalence.
 * Does not own: Yjs, Portable artifact paths/I/O, OS paths, traversal, SQLite, Host I/O, App sequencing, or Search.
 *
 * @hard-rule PORTABLE_PRODUCT_SOURCE_SCHEMA_ADMISSION
 * Portable Product Source top-level Y.Map domains may exist only for approved durable semantic
 * conflict domains. Stable IDs/composite identities are keys and values are atomic scalar/JSON
 * values. Nested CRDTs, a second merge algorithm, consumer-local schemas, and future metadata maps
 * are forbidden without explicit developer approval.
 *
 * Current business schema V6 adds the approved flat authored-field conflict domain to V5.
 * Legacy V1/V2/V3/V4 inputs retain their original cutover rules. V5 retains the existing domains,
 * identity retirement and generation-keyed relations; Source core atomically carries bindingKind/targetKind.
 * Current writers publish only V4 envelopes; V1/V2/V3 are read-only cutover inputs.
 * Writers may not restore retired IDs or semantic-only mount keys.
 * Related Item pairs use one approved scalar conflict domain with canonical unordered ItemId keys.
 */
import { parseItemId, type ItemId } from '@/core/items/item-id';
import {
  fileFieldKey,
  parseAuthoredFileField,
  parseFileFieldTarget,
  parseFileFieldsPatch,
  type AuthoredFileField,
  type FileFieldTarget,
  type FileFields,
} from '@/core/items/file-fields-contract';
import { normalizeTag } from '@/core/tags/tag';
import { SOURCE_ACQUISITION_PAGE_LIMIT } from './materialization-contract';
import type { MarkdownBodyReference, MarkdownContentReferenceKind } from '@/core/markdown';

export interface ProductBodyReferenceRecord extends MarkdownBodyReference {
  readonly referenceKind: MarkdownContentReferenceKind;
  readonly propertyKey: string | null;
  readonly reference: import('./knowledge-item-reference').KnowledgeItemReference;
  readonly itemId: string;
  readonly sourceId: string;
  readonly relativeLocator: string;
  readonly ordinal: number;
  readonly contentSha256: string;
  readonly targetItemId: string | null;
  readonly targetMissing: boolean;
}
import {
  parseRelativeLocatorKey,
  parseFileLocatorKey,
  parseRelativeLocatorScopeKey,
  relativeLocatorContains,
  type RelativeLocatorKey,
  type RelativeLocatorScopeKey,
} from '@/core/sources/relative-locator-key';
import {
  parseContentSpaceId,
  parseSourceBindingKind,
  parseSourceId,
  type ContentSpaceId,
  type SourceBindingKind,
  type SourceId,
} from './product-model';

export const PORTABLE_PRODUCT_SOURCE_V2_SCHEMA_VERSION = 2 as const;
export const PORTABLE_PRODUCT_SOURCE_V3_SCHEMA_VERSION = 3 as const;
export const PORTABLE_PRODUCT_SOURCE_V4_SCHEMA_VERSION = 4 as const;
export const PORTABLE_PRODUCT_SOURCE_V5_SCHEMA_VERSION = 5 as const;
export const PORTABLE_PRODUCT_SOURCE_V6_SCHEMA_VERSION = 6 as const;

export const PORTABLE_PRODUCT_SOURCE_SCHEMA_VERSION = PORTABLE_PRODUCT_SOURCE_V6_SCHEMA_VERSION;

export type ProductSourceTargetKind = 'DIRECTORY' | 'FILE';

/** Transient action facts, never a Portable domain or a second path/identity truth. */
export interface ProductRecoverySource {
  readonly sourceId: SourceId;
  readonly targetKind: ProductSourceTargetKind;
  readonly name: string;
  readonly itemId?: ItemId;
}

export interface ProductTargetRecovery {
  readonly sourceId: SourceId;
  readonly targetKind: ProductSourceTargetKind;
  readonly itemId?: ItemId;
  readonly oldPath: string;
}

/** App commands; UI chooses a branch and never writes identity or starts a second scan. */
export interface ProductPhysicalDeleteTarget {
  readonly sourceId: SourceId;
  readonly relativeScopeKey?: string;
  readonly itemId?: ItemId;
}

/** Transient projection of the existing P008 single-flight work; never durable truth. */
export interface ProductSourceActivitySnapshot {
  readonly activeSourceIds: readonly SourceId[];
  readonly queuedSourceIds: readonly SourceId[];
  readonly lastTerminal: {
    readonly sourceId: SourceId;
    readonly status:
      | 'COMMITTED'
      | 'STALE_DISCARDED'
      | 'SKIPPED_DISABLED'
      | 'INITIAL_BASELINE_PENDING'
      | 'FAILED';
    readonly error?: unknown;
  } | null;
}

export interface ProductPhysicalDeletePreview {
  readonly targetPath: string;
  readonly affectedSpaceIds: readonly ContentSpaceId[];
  readonly affectedSourceIds: readonly SourceId[];
  readonly retiredSourceIds: readonly SourceId[];
  readonly affectedMountCount: number;
  readonly retiredItemCount: number;
}

export interface ProductTargetActions {
  previewPhysicalDelete(target: ProductPhysicalDeleteTarget): Promise<ProductPhysicalDeletePreview>;
  deletePhysicalTarget(target: ProductPhysicalDeleteTarget, confirmedPath: string): Promise<void>;
  queryProductTargetRecovery(sourceId: SourceId, itemId?: ItemId): Promise<ProductTargetRecovery>;
  locateProductTarget(
    target:
      | SourceId
      | {
          readonly recordedPath: string;
          readonly targetKind: ProductSourceTargetKind;
          /** Explicit directory recovery carries stable members; never infer a family from one file. */
          readonly items?: readonly {
            readonly itemId: ItemId;
            readonly relativeLocatorKey: string;
          }[];
        },
    itemId?: ItemId,
    signal?: AbortSignal,
  ): Promise<boolean | ProductRecoverySource>;
  relinkProductTargets(
    targets: readonly { readonly itemId: ItemId; readonly path: string }[],
    signal?: AbortSignal,
  ): Promise<void>;
  unlinkDirectorySource(sourceId: SourceId): Promise<void>;
  openResolvedProductTarget(
    sourceId: SourceId,
    relativeScopeKey?: string,
    itemId?: ItemId,
  ): Promise<boolean>;
}

export function parseProductSourceTargetKind(value: unknown): ProductSourceTargetKind {
  if (value !== 'DIRECTORY' && value !== 'FILE')
    throw new Error('PRODUCT_SOURCE_TARGET_KIND_INVALID');
  return value;
}

export const SPACE_LOGO_MAX_BYTES = 10 * 1024 * 1024;

export type SpaceLogoAssetExtension = 'png' | 'jpg' | 'jpeg' | 'webp';
export type SpaceLogoInput =
  | {
      readonly kind: 'asset';
      readonly bytes: Uint8Array;
      readonly extension: SpaceLogoAssetExtension;
    }
  | { readonly kind: 'tabler-icon'; readonly iconId: string }
  | { readonly kind: 'mascot'; readonly shape: SpaceMascotShape };

/** Devsloka fuzzy-mascot shape identities; Logo persistence and UI share this list. */
export const SPACE_MASCOT_SHAPES = [
  'devsloka',
  'circle',
  'square',
  'clover',
  'flower',
  'star',
  'sun',
  'hexagon',
  'triangle',
  'diamond',
  'pill',
  'bean',
  'heart',
  'cloud',
  'blob',
  'ghost',
  'orb',
  'bot',
  'strawberry',
  'mango',
] as const;
export type SpaceMascotShape = (typeof SPACE_MASCOT_SHAPES)[number];

export function parseSpaceMascotRef(ref: unknown): SpaceMascotShape | null {
  if (typeof ref !== 'string' || !ref.startsWith('mascot:')) return null;
  const shape = ref.slice('mascot:'.length);
  return SPACE_MASCOT_SHAPES.find((candidate) => candidate === shape) ?? null;
}

export function createSpaceMascotRef(shape: SpaceMascotShape): string {
  const ref = `mascot:${shape}`;
  if (!parseSpaceMascotRef(ref)) fail('SPACE_MASCOT_SHAPE_INVALID');
  return ref;
}

const SPACE_TABLER_ICON_REF = /^tabler-icon:([a-z0-9]+(?:-[a-z0-9]+)*)$/u;

export function createSpaceTablerIconRef(iconId: string): string {
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(iconId)) fail('SPACE_TABLER_ICON_ID_INVALID');
  return `tabler-icon:${iconId}`;
}

export function parseSpaceTablerIconRef(ref: unknown): string | null {
  return typeof ref === 'string' ? (SPACE_TABLER_ICON_REF.exec(ref)?.[1] ?? null) : null;
}

export const PORTABLE_PRODUCT_SOURCE_V1_MAPS = {
  meta: 'product-source-meta-v1',
  sourceCore: 'product-source-core-v1',
  sourceOwnership: 'product-source-ownership-v1',
  sourceParentTopology: 'product-source-parent-topology-v1',
  sourceVaultLocator: 'product-source-vault-locator-v1',
  itemCore: 'product-item-core-v1',
  itemLocator: 'product-item-locator-v1',
} as const;

export const PORTABLE_PRODUCT_SOURCE_V2_MAPS = {
  meta: 'product-source-meta-v2',
  sourceCore: 'product-source-core-v2',
  sourceParentTopology: 'product-source-parent-topology-v2',
  sourceVaultLocator: 'product-source-vault-locator-v2',
  itemLocation: 'product-item-location-v2',
  contentSpaces: 'content-spaces-v1',
  spaceMounts: 'space-mounts-v1',
  spaceMountExclusions: 'space-mount-exclusions-v1',
} as const;

export const PORTABLE_PRODUCT_SOURCE_V3_MAPS = {
  ...PORTABLE_PRODUCT_SOURCE_V2_MAPS,
  meta: 'product-source-meta-v3',
  retiredIdentities: 'retired-identities-v1',
} as const;

export const PORTABLE_PRODUCT_SOURCE_MAPS = {
  ...PORTABLE_PRODUCT_SOURCE_V3_MAPS,
  relatedItemPairs: 'related-item-pairs-v1',
  authoredFileFields: 'authored-file-fields-v1',
} as const;

export const PORTABLE_PRODUCT_SOURCE_V2_DOMAIN_MAPS = [
  PORTABLE_PRODUCT_SOURCE_V2_MAPS.sourceCore,
  PORTABLE_PRODUCT_SOURCE_V2_MAPS.sourceParentTopology,
  PORTABLE_PRODUCT_SOURCE_V2_MAPS.sourceVaultLocator,
  PORTABLE_PRODUCT_SOURCE_V2_MAPS.itemLocation,
  PORTABLE_PRODUCT_SOURCE_V2_MAPS.contentSpaces,
  PORTABLE_PRODUCT_SOURCE_V2_MAPS.spaceMounts,
  PORTABLE_PRODUCT_SOURCE_V2_MAPS.spaceMountExclusions,
] as const;

export const PORTABLE_PRODUCT_SOURCE_V3_DOMAIN_MAPS = [
  PORTABLE_PRODUCT_SOURCE_V3_MAPS.sourceCore,
  PORTABLE_PRODUCT_SOURCE_V3_MAPS.sourceParentTopology,
  PORTABLE_PRODUCT_SOURCE_V3_MAPS.sourceVaultLocator,
  PORTABLE_PRODUCT_SOURCE_V3_MAPS.itemLocation,
  PORTABLE_PRODUCT_SOURCE_V3_MAPS.contentSpaces,
  PORTABLE_PRODUCT_SOURCE_V3_MAPS.spaceMounts,
  PORTABLE_PRODUCT_SOURCE_V3_MAPS.spaceMountExclusions,
  PORTABLE_PRODUCT_SOURCE_V3_MAPS.retiredIdentities,
] as const;

export const PORTABLE_PRODUCT_SOURCE_DOMAIN_MAPS = [
  ...PORTABLE_PRODUCT_SOURCE_V3_DOMAIN_MAPS,
  PORTABLE_PRODUCT_SOURCE_MAPS.relatedItemPairs,
  PORTABLE_PRODUCT_SOURCE_MAPS.authoredFileFields,
] as const;

export type PortableProductSourceDomainMap = (typeof PORTABLE_PRODUCT_SOURCE_DOMAIN_MAPS)[number];
export type PortableArtifactVersion = 1 | 2 | 3 | 4;
export const C01_V4_ACTIVATION_WITNESS_BYTES = new TextEncoder().encode(
  '{"schemaVersion":1,"portableEpoch":4,"productSourceSchemaVersion":6}\n',
);

export interface PortableProductSourceArtifact {
  readonly version: PortableArtifactVersion;
  readonly writerId: string;
  readonly hash: string;
  readonly bytes: Uint8Array;
  /** Host-local stat witness, usable only after this artifact is accepted by Main. */
  readonly fileStamp?: string;
}

export interface PortableArtifactReceipt {
  readonly epoch: 4;
  readonly writerId: string;
  readonly artifactHash: string;
  readonly fileStamp: string;
  readonly isFull: boolean;
}

export function parsePortableArtifactReceipt(
  value: PortableArtifactReceipt,
): PortableArtifactReceipt {
  if (
    !value ||
    value.epoch !== 4 ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
      value.writerId,
    ) ||
    !/^[0-9a-f]{64}$/u.test(value.artifactHash) ||
    typeof value.fileStamp !== 'string' ||
    !value.fileStamp ||
    typeof value.isFull !== 'boolean'
  )
    fail('C01_ARTIFACT_RECEIPT_INVALID');
  return {
    epoch: 4,
    writerId: value.writerId,
    artifactHash: value.artifactHash,
    fileStamp: value.fileStamp,
    isFull: value.isFull,
  };
}

/** Host-qualified relative coordinates between already resolved physical Source roots. */
export interface ProductSourcePositionMapping {
  readonly owningSourceId: SourceId;
  readonly resolvedSourceId: SourceId;
  readonly owningRelativeScopeKey: string;
  readonly resolvedRelativeScopeKey: string;
  readonly disjoint?: true;
}

export interface ProductPhysicalSource {
  readonly sourceId: SourceId;
  readonly targetKind: ProductSourceTargetKind;
  readonly bindingKind: SourceBindingKind;
  readonly parentSourceId: SourceId | null;
  readonly vaultLocator?: RelativeLocatorScopeKey;
  /** User-selected external path; physical realpath and availability remain device-local. */
  readonly externalLocator?: string;
}

export interface ProductLogicalItem {
  readonly itemId: ItemId;
  readonly sourceId: SourceId;
  readonly relativeLocatorKey: RelativeLocatorKey;
}

/** Main-committed device facts; Item continuity is read from Main, never persisted again here. */
export interface ProductDeviceSourceState {
  readonly sources: Readonly<
    Record<
      string,
      {
        readonly enabled: boolean;
        readonly binding?: import('./materialization-contract').KnowledgeSourceBindingSnapshot;
        readonly lastSuccessfulFullAt?: number;
      }
    >
  >;
  readonly pendingTrashCleanup?: PendingTrashCleanup;
}

/** Transient Related UI ports: Product owns reads; App owns commands. No durable state here. */
export interface RelatedItemCapability {
  readItems(
    spaceId?: ContentSpaceId,
  ): Promise<readonly import('./knowledge-item-reference').KnowledgeItemReference[]>;
  readRelatedItems(
    itemId: ItemId,
  ): Promise<readonly import('./knowledge-item-reference').KnowledgeItemReference[]>;
  readCollections(): Promise<readonly ProductContentSpace[]>;
  addRelatedItems(itemId: ItemId, targetItemIds: readonly ItemId[]): Promise<void>;
  removeRelatedItem(leftItemId: ItemId, rightItemId: ItemId): Promise<void>;
  addPhysicalRelatedItems(itemId: ItemId): Promise<boolean>;
}

export interface ProductContentSpace {
  readonly spaceId: ContentSpaceId;
  readonly name: string;
  readonly logoRef?: string;
}

export type ProductRelativeScopeKey = RelativeLocatorScopeKey;

export interface ProductSpaceMount {
  readonly spaceId: ContentSpaceId;
  readonly sourceId: SourceId;
  readonly relativeScopeKey: ProductRelativeScopeKey;
}

export interface ProductSpaceMountExclusion {
  readonly spaceId: ContentSpaceId;
  readonly sourceId: SourceId;
  readonly mountRelativeScopeKey: ProductRelativeScopeKey;
  readonly excludedRelativeScopeKey: RelativeLocatorKey;
}

interface PortableProductSourceSnapshotShape {
  readonly sources: readonly ProductPhysicalSource[];
  readonly items: readonly ProductLogicalItem[];
  readonly spaces: readonly ProductContentSpace[];
  readonly mounts: readonly ProductSpaceMount[];
  readonly exclusions: readonly ProductSpaceMountExclusion[];
}

export interface PortableProductSourceV2Snapshot extends PortableProductSourceSnapshotShape {
  readonly schemaVersion: typeof PORTABLE_PRODUCT_SOURCE_V2_SCHEMA_VERSION;
}

export interface PortableProductSourceV3Snapshot extends PortableProductSourceSnapshotShape {
  readonly schemaVersion: typeof PORTABLE_PRODUCT_SOURCE_V3_SCHEMA_VERSION;
}

export interface PortableProductSourceV4Snapshot extends PortableProductSourceSnapshotShape {
  readonly schemaVersion: typeof PORTABLE_PRODUCT_SOURCE_V4_SCHEMA_VERSION;
}

export interface RelatedItemPair {
  readonly leftItemId: ItemId;
  readonly rightItemId: ItemId;
}

export function canonicalRelatedItemPair(left: unknown, right: unknown): RelatedItemPair {
  const a = parseItemId(left);
  const b = parseItemId(right);
  if (a === b) fail('RELATED_ITEM_SELF_LINK_FORBIDDEN');
  return a < b ? { leftItemId: a, rightItemId: b } : { leftItemId: b, rightItemId: a };
}

export interface PortableProductSourceV5Snapshot extends PortableProductSourceSnapshotShape {
  readonly schemaVersion: typeof PORTABLE_PRODUCT_SOURCE_V5_SCHEMA_VERSION;
  readonly relatedItemPairs: readonly RelatedItemPair[];
}

export interface PortableProductSourceV6Snapshot extends PortableProductSourceSnapshotShape {
  readonly schemaVersion: typeof PORTABLE_PRODUCT_SOURCE_V6_SCHEMA_VERSION;
  readonly relatedItemPairs: readonly RelatedItemPair[];
  readonly authoredFileFields: readonly AuthoredFileField[];
}

export type ProductSourceDomainSnapshot = PortableProductSourceV6Snapshot;

export interface PortableProductSourceV2Meta {
  readonly schemaVersion: 2;
  readonly migratedFromSchemaVersion: 1;
  readonly legacyArtifactSetFingerprint: string;
  readonly cutoverId: string;
}

export interface PortableProductSourceV3Meta {
  readonly schemaVersion: 3;
  readonly seedKind: 'FULL';
  readonly migratedFromSchemaVersion: 2;
  /** Business schema is independent of the immutable epoch-3 artifact protocol. */
  readonly productSourceSchemaVersion?: 4 | 5 | 6;
}

export interface PortableSpaceMountV3Record extends ProductSpaceMount {
  readonly generation: number;
  readonly incarnationId: string;
}

export interface PortableSpaceMountExclusionV3Record {
  readonly owningMountIncarnation: string;
  readonly excludedRelativeScopeKey: RelativeLocatorKey;
  readonly generation: number;
  readonly incarnationId: string;
}

export type PortableProductSourceRetirementIdentity =
  | { readonly kind: 'ITEM'; readonly itemId: ItemId }
  | { readonly kind: 'SPACE'; readonly spaceId: ContentSpaceId }
  | { readonly kind: 'SOURCE'; readonly sourceId: SourceId }
  | ({ readonly kind: 'MOUNT' } & PortableSpaceMountV3Record)
  | {
      readonly kind: 'EXCLUSION';
      readonly owningMountIncarnation: string;
      readonly excludedRelativeScopeKey: RelativeLocatorKey;
      readonly generation: number;
    };

export type PortableUpdateObservationOrigin = 'HOST_LOCAL' | 'TRANSPORT';
export type PortableUpdateObservedEpoch = PortableArtifactVersion | 'FUTURE_UNKNOWN';
export type PortableUpdatePhysicalFailureCode =
  | 'VERSION_UNSUPPORTED'
  | 'WRITER_NAMESPACE_INVALID'
  | 'ARTIFACT_NAME_INVALID'
  | 'ARTIFACT_HASH_MISMATCH'
  | 'ARTIFACT_READ_FAILED';

export interface PortableUpdatePhysicalFailure {
  readonly origin: PortableUpdateObservationOrigin;
  readonly epoch: PortableUpdateObservedEpoch;
  readonly code: PortableUpdatePhysicalFailureCode;
}

export interface PortableUpdateObservationBatch {
  readonly origin: PortableUpdateObservationOrigin;
  readonly artifacts: readonly PortableProductSourceArtifact[];
  readonly failures: readonly PortableUpdatePhysicalFailure[];
  /** Still physically present and unchanged, backed by the caller's committed Main receipts. */
  readonly unchangedArtifacts?: readonly PortableArtifactReceipt[];
}

export interface PortableProductSourceV3ArtifactEnvelope {
  readonly baseStateVector: Uint8Array;
  readonly postStateVector: Uint8Array;
  readonly rawUpdate: Uint8Array;
  readonly reauthorEvidence?: {
    readonly legacyArtifactSetFingerprint: string;
    readonly cutoverId: string;
  };
}

const PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_MAGIC = new Uint8Array([
  0x31, 0x4b, 0x55, 0x2d, 0x50, 0x56, 0x33, 0x0a,
]);
const PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_VERSION_V1 = 0x01;
const PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_VERSION_V2 = 0x02;
const PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_V1_HEADER_BYTES = 17;
const PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_V2_HEADER_BYTES = 21;
const PORTABLE_PRODUCT_SOURCE_V3_FINGERPRINT_BYTES = 64;

function encodePortableV3ReauthorEvidence(
  evidence: NonNullable<PortableProductSourceV3ArtifactEnvelope['reauthorEvidence']>,
): Uint8Array {
  if (!/^[a-f0-9]{64}$/u.test(evidence.legacyArtifactSetFingerprint))
    fail('PORTABLE_V3_REAUTHOR_EVIDENCE_INVALID');
  const cutover = new TextEncoder().encode(evidence.cutoverId);
  if (cutover.byteLength === 0) fail('PORTABLE_V3_REAUTHOR_EVIDENCE_INVALID');
  const encoded = new Uint8Array(PORTABLE_PRODUCT_SOURCE_V3_FINGERPRINT_BYTES + cutover.byteLength);
  encoded.set(new TextEncoder().encode(evidence.legacyArtifactSetFingerprint));
  encoded.set(cutover, PORTABLE_PRODUCT_SOURCE_V3_FINGERPRINT_BYTES);
  return encoded;
}

function decodePortableV3ReauthorEvidence(
  bytes: Uint8Array,
): NonNullable<PortableProductSourceV3ArtifactEnvelope['reauthorEvidence']> {
  if (bytes.byteLength <= PORTABLE_PRODUCT_SOURCE_V3_FINGERPRINT_BYTES)
    fail('PORTABLE_V3_REAUTHOR_EVIDENCE_INVALID');
  let legacyArtifactSetFingerprint: string;
  let cutoverId: string;
  try {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    legacyArtifactSetFingerprint = decoder.decode(
      bytes.slice(0, PORTABLE_PRODUCT_SOURCE_V3_FINGERPRINT_BYTES),
    );
    cutoverId = decoder.decode(bytes.slice(PORTABLE_PRODUCT_SOURCE_V3_FINGERPRINT_BYTES));
  } catch {
    fail('PORTABLE_V3_REAUTHOR_EVIDENCE_INVALID');
  }
  if (!/^[a-f0-9]{64}$/u.test(legacyArtifactSetFingerprint) || cutoverId.length === 0)
    fail('PORTABLE_V3_REAUTHOR_EVIDENCE_INVALID');
  return { legacyArtifactSetFingerprint, cutoverId };
}

export function encodePortableProductSourceV3ArtifactEnvelope(
  envelope: PortableProductSourceV3ArtifactEnvelope,
  transportEpoch: 3 | 4 = 3,
): Uint8Array {
  if (envelope.rawUpdate.byteLength === 0) fail('PORTABLE_V3_ENVELOPE_RAW_UPDATE_REQUIRED');
  const evidence = envelope.reauthorEvidence
    ? encodePortableV3ReauthorEvidence(envelope.reauthorEvidence)
    : new Uint8Array();
  const headerBytes = envelope.reauthorEvidence
    ? PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_V2_HEADER_BYTES
    : PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_V1_HEADER_BYTES;
  const totalLength =
    headerBytes +
    envelope.baseStateVector.byteLength +
    envelope.postStateVector.byteLength +
    evidence.byteLength +
    envelope.rawUpdate.byteLength;
  if (!Number.isSafeInteger(totalLength) || totalLength > 0xffffffff)
    fail('PORTABLE_V3_ENVELOPE_LENGTH_INVALID');
  const encoded = new Uint8Array(totalLength);
  encoded.set(PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_MAGIC, 0);
  encoded[6] = 0x30 + transportEpoch;
  encoded[8] = envelope.reauthorEvidence
    ? PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_VERSION_V2
    : PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_VERSION_V1;
  const view = new DataView(encoded.buffer);
  view.setUint32(9, envelope.baseStateVector.byteLength, false);
  view.setUint32(13, envelope.postStateVector.byteLength, false);
  if (envelope.reauthorEvidence) view.setUint32(17, evidence.byteLength, false);
  let offset = headerBytes;
  encoded.set(envelope.baseStateVector, offset);
  offset += envelope.baseStateVector.byteLength;
  encoded.set(envelope.postStateVector, offset);
  offset += envelope.postStateVector.byteLength;
  encoded.set(evidence, offset);
  offset += evidence.byteLength;
  encoded.set(envelope.rawUpdate, offset);
  return encoded;
}

export function decodePortableProductSourceV3ArtifactEnvelope(
  bytes: Uint8Array,
  transportEpoch: 3 | 4 = 3,
): PortableProductSourceV3ArtifactEnvelope {
  if (bytes.byteLength <= PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_V1_HEADER_BYTES)
    fail('PORTABLE_V3_ENVELOPE_TRUNCATED');
  for (let index = 0; index < PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_MAGIC.byteLength; index += 1) {
    const expected =
      index === 6 ? 0x30 + transportEpoch : PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_MAGIC[index];
    if (bytes[index] !== expected) fail('PORTABLE_V3_ENVELOPE_MAGIC_INVALID');
  }
  const version = bytes[8];
  if (
    version !== PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_VERSION_V1 &&
    version !== PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_VERSION_V2
  )
    fail('PORTABLE_V3_ENVELOPE_VERSION_UNSUPPORTED');
  const headerBytes =
    version === PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_VERSION_V2
      ? PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_V2_HEADER_BYTES
      : PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_V1_HEADER_BYTES;
  if (bytes.byteLength <= headerBytes) fail('PORTABLE_V3_ENVELOPE_TRUNCATED');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const baseLength = view.getUint32(9, false);
  const postLength = view.getUint32(13, false);
  const evidenceLength =
    version === PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_VERSION_V2 ? view.getUint32(17, false) : 0;
  if (version === PORTABLE_PRODUCT_SOURCE_V3_ENVELOPE_VERSION_V2 && evidenceLength === 0)
    fail('PORTABLE_V3_REAUTHOR_EVIDENCE_REQUIRED');
  const prefixLength = baseLength + postLength + evidenceLength;
  const rawOffset = headerBytes + prefixLength;
  if (prefixLength > bytes.byteLength - headerBytes) fail('PORTABLE_V3_ENVELOPE_LENGTH_INVALID');
  if (rawOffset >= bytes.byteLength) fail('PORTABLE_V3_ENVELOPE_RAW_UPDATE_REQUIRED');
  const evidenceOffset = headerBytes + baseLength + postLength;
  return {
    baseStateVector: bytes.slice(headerBytes, headerBytes + baseLength),
    postStateVector: bytes.slice(headerBytes + baseLength, evidenceOffset),
    rawUpdate: bytes.slice(rawOffset),
    ...(evidenceLength === 0
      ? {}
      : {
          reauthorEvidence: decodePortableV3ReauthorEvidence(
            bytes.slice(evidenceOffset, rawOffset),
          ),
        }),
  };
}

export interface NormalizedSpaceName {
  readonly displayName: string;
  readonly comparisonKey: string;
}

export type SpaceNameGateResult =
  | { readonly ok: true; readonly value: NormalizedSpaceName }
  | { readonly ok: false; readonly code: 'SPACE_NAME_REQUIRED' | 'SPACE_NAME_DUPLICATE' };

export function normalizeSpaceName(input: string): NormalizedSpaceName {
  const displayName = input.trim().normalize('NFC');
  if (displayName.length === 0) throw new Error('SPACE_NAME_REQUIRED');
  return { displayName, comparisonKey: displayName.toLowerCase() };
}

export function spaceNameUniquenessGate(
  spaces: readonly ProductContentSpace[],
  candidateName: string,
  exceptSpaceId?: ContentSpaceId,
): SpaceNameGateResult {
  let normalized: NormalizedSpaceName;
  try {
    normalized = normalizeSpaceName(candidateName);
  } catch {
    return { ok: false, code: 'SPACE_NAME_REQUIRED' };
  }
  const duplicate = spaces.some(
    (space) =>
      space.spaceId !== exceptSpaceId &&
      normalizeSpaceName(space.name).comparisonKey === normalized.comparisonKey,
  );
  return duplicate ? { ok: false, code: 'SPACE_NAME_DUPLICATE' } : { ok: true, value: normalized };
}

export type ProductSourceDomainOperation =
  | {
      readonly kind: 'PATCH_FILE_FIELDS';
      readonly target: FileFieldTarget;
      readonly fields: FileFields;
      readonly expected?: FileFields;
    }
  | {
      readonly kind: 'MOVE_DIRECTORY_FIELDS';
      readonly from: Extract<FileFieldTarget, { kind: 'DIRECTORY' }>;
      readonly to: Extract<FileFieldTarget, { kind: 'DIRECTORY' }>;
    }
  | ({ readonly kind: 'ADD_RELATED_ITEM' | 'REMOVE_RELATED_ITEM' } & RelatedItemPair)
  | { readonly kind: 'RETIRE_ITEM'; readonly itemId: ItemId }
  | {
      readonly kind: 'REGISTER_SOURCE';
      readonly sourceId: SourceId;
      readonly targetKind?: ProductSourceTargetKind;
      readonly bindingKind: SourceBindingKind;
      readonly parentSourceId: SourceId | null;
      readonly vaultLocator?: RelativeLocatorScopeKey;
      readonly externalLocator?: string;
    }
  | {
      readonly kind: 'SET_SOURCE_PARENT';
      readonly sourceId: SourceId;
      readonly parentSourceId: SourceId | null;
    }
  | {
      readonly kind: 'SET_VAULT_LOCATOR';
      readonly sourceId: SourceId;
      readonly vaultLocator: RelativeLocatorScopeKey;
    }
  | {
      readonly kind: 'SET_EXTERNAL_LOCATOR';
      readonly sourceId: SourceId;
      readonly externalLocator: string;
    }
  | {
      readonly kind: 'RETIRE_PHYSICAL_SOURCE';
      readonly sourceId: SourceId;
    }
  | {
      readonly kind: 'REGISTER_ITEM';
      readonly itemId: ItemId;
      readonly sourceId: SourceId;
      readonly relativeLocatorKey: RelativeLocatorKey;
    }
  | {
      readonly kind: 'SET_ITEM_LOCATION';
      readonly itemId: ItemId;
      readonly sourceId: SourceId;
      readonly relativeLocatorKey: RelativeLocatorKey;
    }
  | {
      readonly kind: 'CREATE_SPACE';
      readonly spaceId: ContentSpaceId;
      readonly name: string;
      readonly logoRef?: string;
    }
  | {
      readonly kind: 'SET_SPACE_NAME';
      readonly spaceId: ContentSpaceId;
      readonly name: string;
    }
  | {
      readonly kind: 'SET_SPACE_PROFILE';
      readonly spaceId: ContentSpaceId;
      readonly name: string;
      readonly logoRef?: string;
    }
  | {
      readonly kind: 'DELETE_SPACE';
      readonly spaceId: ContentSpaceId;
    }
  | {
      readonly kind: 'ADD_SPACE_ROOT_MOUNT';
      readonly spaceId: ContentSpaceId;
      readonly sourceId: SourceId;
      readonly relativeScopeKey: ProductRelativeScopeKey;
    }
  | {
      readonly kind: 'REMOVE_SPACE_ROOT_MOUNT';
      readonly spaceId: ContentSpaceId;
      readonly sourceId: SourceId;
      readonly relativeScopeKey: ProductRelativeScopeKey;
    }
  | {
      readonly kind: 'ADD_SPACE_MOUNT_EXCLUSION';
      readonly spaceId: ContentSpaceId;
      readonly sourceId: SourceId;
      readonly mountRelativeScopeKey: ProductRelativeScopeKey;
      readonly excludedRelativeScopeKey: RelativeLocatorKey;
    }
  | {
      readonly kind: 'REMOVE_SPACE_MOUNT_EXCLUSION';
      readonly spaceId: ContentSpaceId;
      readonly sourceId: SourceId;
      readonly mountRelativeScopeKey: ProductRelativeScopeKey;
      readonly excludedRelativeScopeKey: RelativeLocatorKey;
    };

export const PRODUCT_SOURCE_PATH_RELATIONS = [
  'SAME',
  'CANDIDATE_CHILD_OF',
  'CANDIDATE_PARENT_OF',
  'DISTINCT',
  'AMBIGUOUS',
] as const;
export type ProductSourcePathRelation = (typeof PRODUCT_SOURCE_PATH_RELATIONS)[number];

export interface ProductSourcePathComparison {
  readonly existingSourceId: SourceId;
  readonly relation: ProductSourcePathRelation;
  readonly existingDepth?: number;
  /** Host-resolved selected target locator under this existing DIRECTORY Source. */
  readonly relativeLocatorKey?: RelativeLocatorKey;
  readonly existingDevicePhysicalRoot?: string;
}

export interface ProductSourceRegistrationBindingInput {
  readonly kind: SourceBindingKind;
  readonly locator: string;
}

export interface ResolvedProductSourceRegistrationBinding {
  readonly kind: SourceBindingKind;
  readonly targetKind?: ProductSourceTargetKind;
  readonly fileLocatorKey?: RelativeLocatorKey;
  readonly portableVaultLocator?: RelativeLocatorScopeKey;
  readonly externalLocator?: string;
  /** Current-device canonical absolute physical root from the Host path owner. */
  readonly devicePhysicalRoot: string;
  readonly comparisons: readonly ProductSourcePathComparison[];
}

function fail(code: string): never {
  throw new Error(code);
}

/** Paths are opaque cross-device references here; only the receiving Host resolves them. */
export function parseExternalSourceLocator(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    fail('PRODUCT_SOURCE_EXTERNAL_LOCATOR_INVALID');
  return value;
}

type ProductSourceParentLink = Pick<ProductPhysicalSource, 'sourceId' | 'parentSourceId'>;

export type ProductSourceParentTopologyIssue =
  | {
      readonly kind: 'SELF';
      readonly sourceId: SourceId;
      readonly parentSourceId: SourceId;
    }
  | {
      readonly kind: 'NOT_FOUND';
      readonly sourceId: SourceId;
      readonly parentSourceId: SourceId;
    }
  | {
      readonly kind: 'CYCLE';
      readonly sourceId: SourceId;
      readonly parentSourceId: SourceId;
    };

export function inspectProductSourceParentTopology(
  sources: readonly ProductSourceParentLink[],
): ProductSourceParentTopologyIssue | null {
  const byId = new Map<SourceId, ProductSourceParentLink>(
    sources.map((source) => [source.sourceId, source] as const),
  );
  for (const source of sources) {
    const parentSourceId = source.parentSourceId;
    if (parentSourceId === null) continue;
    if (parentSourceId === source.sourceId) {
      return { kind: 'SELF', sourceId: source.sourceId, parentSourceId };
    }
    if (!byId.has(parentSourceId)) {
      return { kind: 'NOT_FOUND', sourceId: source.sourceId, parentSourceId };
    }
    const seen = new Set<SourceId>([source.sourceId]);
    let cursor: SourceId | null = parentSourceId;
    while (cursor !== null) {
      if (seen.has(cursor)) {
        return { kind: 'CYCLE', sourceId: source.sourceId, parentSourceId: cursor };
      }
      seen.add(cursor);
      const parent = byId.get(cursor);
      if (!parent) {
        return { kind: 'NOT_FOUND', sourceId: source.sourceId, parentSourceId: cursor };
      }
      cursor = parent.parentSourceId;
    }
  }
  return null;
}

export function validateProductSourceParentTopology(
  sources: readonly ProductSourceParentLink[],
): void {
  const issue = inspectProductSourceParentTopology(sources);
  if (!issue) return;
  switch (issue.kind) {
    case 'SELF':
      fail('PORTABLE_PRODUCT_SOURCE_PARENT_SELF');
    case 'NOT_FOUND':
      fail('PORTABLE_PRODUCT_SOURCE_PARENT_NOT_FOUND');
    case 'CYCLE':
      fail('PORTABLE_PRODUCT_SOURCE_PARENT_CYCLE');
  }
}

export function productSourceAncestors<T extends ProductSourceParentLink>(
  source: T,
  byId: ReadonlyMap<SourceId, T>,
): readonly T[] {
  const ancestors: T[] = [];
  const seen = new Set<SourceId>([source.sourceId]);
  let parentSourceId = source.parentSourceId;
  while (parentSourceId !== null) {
    if (seen.has(parentSourceId)) fail('PORTABLE_PRODUCT_SOURCE_PARENT_CYCLE');
    seen.add(parentSourceId);
    const parent = byId.get(parentSourceId);
    if (!parent) fail('PORTABLE_PRODUCT_SOURCE_PARENT_NOT_FOUND');
    ancestors.push(parent);
    parentSourceId = parent.parentSourceId;
  }
  return ancestors;
}

export function isProductSourceDescendantOf(
  source: ProductSourceParentLink,
  ancestorSourceId: SourceId,
  byId: ReadonlyMap<SourceId, ProductSourceParentLink>,
): boolean {
  return productSourceAncestors(source, byId).some(
    (ancestor) => ancestor.sourceId === ancestorSourceId,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseNullableSourceId(value: unknown): SourceId | null {
  return value === null ? null : parseSourceId(value);
}

function parseRelativeScopeKey(value: unknown): ProductRelativeScopeKey {
  return parseRelativeLocatorScopeKey(value);
}

function parseGeneration(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0)
    fail('PORTABLE_RELATION_GENERATION_INVALID');
  return value as number;
}

export function createPortableSpaceMountIncarnationId(input: {
  readonly spaceId: ContentSpaceId;
  readonly sourceId: SourceId;
  readonly relativeScopeKey: ProductRelativeScopeKey;
  readonly generation: number;
}): string {
  return JSON.stringify([
    parseContentSpaceId(input.spaceId),
    parseSourceId(input.sourceId),
    parseRelativeScopeKey(input.relativeScopeKey),
    parseGeneration(input.generation),
  ]);
}

export function createPortableSpaceMountExclusionIncarnationId(input: {
  readonly owningMountIncarnation: string;
  readonly excludedRelativeScopeKey: RelativeLocatorKey;
  readonly generation: number;
}): string {
  if (input.owningMountIncarnation.length === 0) fail('PORTABLE_MOUNT_INCARNATION_ID_INVALID');
  return JSON.stringify([
    input.owningMountIncarnation,
    parseRelativeLocatorKey(input.excludedRelativeScopeKey),
    parseGeneration(input.generation),
  ]);
}

export function parsePortableSpaceMountV3Record(value: unknown): PortableSpaceMountV3Record {
  if (!isRecord(value)) fail('PORTABLE_SPACE_MOUNT_V3_INVALID');
  assertNoUnknownKeys(
    value,
    ['spaceId', 'sourceId', 'relativeScopeKey', 'generation', 'incarnationId'],
    'PORTABLE_SPACE_MOUNT_V3_INVALID',
  );
  const record = {
    spaceId: parseContentSpaceId(value.spaceId),
    sourceId: parseSourceId(value.sourceId),
    relativeScopeKey: parseRelativeScopeKey(value.relativeScopeKey),
    generation: parseGeneration(value.generation),
    incarnationId: value.incarnationId,
  };
  if (
    typeof record.incarnationId !== 'string' ||
    record.incarnationId !== createPortableSpaceMountIncarnationId(record)
  )
    fail('PORTABLE_MOUNT_INCARNATION_ID_INVALID');
  return record as PortableSpaceMountV3Record;
}

export function parsePortableSpaceMountExclusionV3Record(
  value: unknown,
): PortableSpaceMountExclusionV3Record {
  if (!isRecord(value)) fail('PORTABLE_SPACE_MOUNT_EXCLUSION_V3_INVALID');
  assertNoUnknownKeys(
    value,
    ['owningMountIncarnation', 'excludedRelativeScopeKey', 'generation', 'incarnationId'],
    'PORTABLE_SPACE_MOUNT_EXCLUSION_V3_INVALID',
  );
  if (typeof value.owningMountIncarnation !== 'string')
    fail('PORTABLE_MOUNT_INCARNATION_ID_INVALID');
  const record = {
    owningMountIncarnation: value.owningMountIncarnation,
    excludedRelativeScopeKey: parseRelativeLocatorKey(value.excludedRelativeScopeKey),
    generation: parseGeneration(value.generation),
    incarnationId: value.incarnationId,
  };
  if (
    typeof record.incarnationId !== 'string' ||
    record.incarnationId !== createPortableSpaceMountExclusionIncarnationId(record)
  )
    fail('PORTABLE_EXCLUSION_INCARNATION_ID_INVALID');
  return record as PortableSpaceMountExclusionV3Record;
}

function parseSpaceName(value: unknown): string {
  if (typeof value !== 'string') fail('SPACE_NAME_INVALID');
  return normalizeSpaceName(value).displayName;
}

function parseLogoRef(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length === 0) fail('SPACE_LOGO_REF_INVALID');
  if (value.startsWith('mascot:') && !parseSpaceMascotRef(value)) fail('SPACE_LOGO_REF_INVALID');
  return value;
}

function assertNoUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  code: string,
) {
  if (Object.keys(record).some((key) => !allowed.includes(key))) fail(code);
}

export function parseProductSourceDomainOperation(value: unknown): ProductSourceDomainOperation {
  if (!isRecord(value) || typeof value.kind !== 'string') fail('PRODUCT_SOURCE_OPERATION_INVALID');
  switch (value.kind) {
    case 'PATCH_FILE_FIELDS': {
      assertNoUnknownKeys(
        value,
        ['kind', 'target', 'fields', 'expected'],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      const target = parseFileFieldTarget(value.target);
      return {
        kind: value.kind,
        target,
        fields: parseFileFieldsPatch(target, value.fields),
        ...(value.expected === undefined
          ? {}
          : { expected: parseFileFieldsPatch(target, value.expected) }),
      };
    }
    case 'MOVE_DIRECTORY_FIELDS': {
      assertNoUnknownKeys(value, ['kind', 'from', 'to'], 'PRODUCT_SOURCE_OPERATION_INVALID');
      const from = parseFileFieldTarget(value.from),
        to = parseFileFieldTarget(value.to);
      if (from.kind !== 'DIRECTORY' || to.kind !== 'DIRECTORY')
        fail('FILE_FIELD_DIRECTORY_REQUIRED');
      return { kind: value.kind, from, to };
    }
    case 'ADD_RELATED_ITEM':
    case 'REMOVE_RELATED_ITEM':
      assertNoUnknownKeys(
        value,
        ['kind', 'leftItemId', 'rightItemId'],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      return { kind: value.kind, ...canonicalRelatedItemPair(value.leftItemId, value.rightItemId) };
    case 'RETIRE_ITEM':
      assertNoUnknownKeys(value, ['kind', 'itemId'], 'PRODUCT_SOURCE_OPERATION_INVALID');
      return { kind: value.kind, itemId: parseItemId(value.itemId) };
    case 'REGISTER_SOURCE': {
      assertNoUnknownKeys(
        value,
        [
          'kind',
          'sourceId',
          'targetKind',
          'bindingKind',
          'parentSourceId',
          'vaultLocator',
          'externalLocator',
        ],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      const bindingKind = parseSourceBindingKind(value.bindingKind);
      const vaultLocator =
        value.vaultLocator === undefined
          ? undefined
          : parseRelativeLocatorScopeKey(value.vaultLocator);
      if (bindingKind === 'VAULT_RELATIVE' && vaultLocator === undefined)
        fail('PRODUCT_SOURCE_VAULT_LOCATOR_REQUIRED');
      if (value.targetKind === 'FILE' && vaultLocator === '')
        fail('PRODUCT_SOURCE_FILE_VAULT_ROOT_FORBIDDEN');
      if (bindingKind === 'EXTERNAL_ABSOLUTE' && vaultLocator !== undefined)
        fail('PRODUCT_SOURCE_EXTERNAL_PORTABLE_LOCATOR_FORBIDDEN');
      const externalLocator =
        value.externalLocator === undefined
          ? undefined
          : parseExternalSourceLocator(value.externalLocator);
      if (bindingKind === 'VAULT_RELATIVE' && externalLocator !== undefined)
        fail('PRODUCT_SOURCE_VAULT_EXTERNAL_LOCATOR_FORBIDDEN');
      return {
        kind: 'REGISTER_SOURCE',
        sourceId: parseSourceId(value.sourceId),
        targetKind: parseProductSourceTargetKind(value.targetKind ?? 'DIRECTORY'),
        bindingKind,
        parentSourceId: parseNullableSourceId(value.parentSourceId),
        ...(vaultLocator === undefined ? {} : { vaultLocator }),
        ...(externalLocator === undefined ? {} : { externalLocator }),
      };
    }
    case 'SET_SOURCE_PARENT':
      assertNoUnknownKeys(
        value,
        ['kind', 'sourceId', 'parentSourceId'],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      return {
        kind: 'SET_SOURCE_PARENT',
        sourceId: parseSourceId(value.sourceId),
        parentSourceId: parseNullableSourceId(value.parentSourceId),
      };
    case 'SET_VAULT_LOCATOR':
      assertNoUnknownKeys(
        value,
        ['kind', 'sourceId', 'vaultLocator'],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      return {
        kind: 'SET_VAULT_LOCATOR',
        sourceId: parseSourceId(value.sourceId),
        vaultLocator: parseRelativeLocatorScopeKey(value.vaultLocator),
      };
    case 'SET_EXTERNAL_LOCATOR':
      assertNoUnknownKeys(
        value,
        ['kind', 'sourceId', 'externalLocator'],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      return {
        kind: value.kind,
        sourceId: parseSourceId(value.sourceId),
        externalLocator: parseExternalSourceLocator(value.externalLocator),
      };
    case 'RETIRE_PHYSICAL_SOURCE':
      assertNoUnknownKeys(value, ['kind', 'sourceId'], 'PRODUCT_SOURCE_OPERATION_INVALID');
      return { kind: 'RETIRE_PHYSICAL_SOURCE', sourceId: parseSourceId(value.sourceId) };
    case 'REGISTER_ITEM':
      assertNoUnknownKeys(
        value,
        ['kind', 'itemId', 'sourceId', 'relativeLocatorKey'],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      return {
        kind: 'REGISTER_ITEM',
        itemId: parseItemId(value.itemId),
        sourceId: parseSourceId(value.sourceId),
        relativeLocatorKey: parseRelativeLocatorKey(value.relativeLocatorKey),
      };
    case 'SET_ITEM_LOCATION':
      assertNoUnknownKeys(
        value,
        ['kind', 'itemId', 'sourceId', 'relativeLocatorKey'],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      return {
        kind: 'SET_ITEM_LOCATION',
        itemId: parseItemId(value.itemId),
        sourceId: parseSourceId(value.sourceId),
        relativeLocatorKey: parseRelativeLocatorKey(value.relativeLocatorKey),
      };
    case 'CREATE_SPACE': {
      assertNoUnknownKeys(
        value,
        ['kind', 'spaceId', 'name', 'logoRef'],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      const logoRef = parseLogoRef(value.logoRef);
      return {
        kind: 'CREATE_SPACE',
        spaceId: parseContentSpaceId(value.spaceId),
        name: parseSpaceName(value.name),
        ...(logoRef === undefined ? {} : { logoRef }),
      };
    }
    case 'SET_SPACE_NAME':
      assertNoUnknownKeys(value, ['kind', 'spaceId', 'name'], 'PRODUCT_SOURCE_OPERATION_INVALID');
      return {
        kind: 'SET_SPACE_NAME',
        spaceId: parseContentSpaceId(value.spaceId),
        name: parseSpaceName(value.name),
      };
    case 'SET_SPACE_PROFILE': {
      assertNoUnknownKeys(
        value,
        ['kind', 'spaceId', 'name', 'logoRef'],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      const logoRef = parseLogoRef(value.logoRef);
      return {
        kind: 'SET_SPACE_PROFILE',
        spaceId: parseContentSpaceId(value.spaceId),
        name: parseSpaceName(value.name),
        ...(logoRef === undefined ? {} : { logoRef }),
      };
    }
    case 'DELETE_SPACE':
      assertNoUnknownKeys(value, ['kind', 'spaceId'], 'PRODUCT_SOURCE_OPERATION_INVALID');
      return { kind: 'DELETE_SPACE', spaceId: parseContentSpaceId(value.spaceId) };
    case 'ADD_SPACE_ROOT_MOUNT':
    case 'REMOVE_SPACE_ROOT_MOUNT':
      assertNoUnknownKeys(
        value,
        ['kind', 'spaceId', 'sourceId', 'relativeScopeKey'],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      return {
        kind: value.kind,
        spaceId: parseContentSpaceId(value.spaceId),
        sourceId: parseSourceId(value.sourceId),
        relativeScopeKey: parseRelativeScopeKey(value.relativeScopeKey),
      };
    case 'ADD_SPACE_MOUNT_EXCLUSION':
    case 'REMOVE_SPACE_MOUNT_EXCLUSION':
      assertNoUnknownKeys(
        value,
        ['kind', 'spaceId', 'sourceId', 'mountRelativeScopeKey', 'excludedRelativeScopeKey'],
        'PRODUCT_SOURCE_OPERATION_INVALID',
      );
      return {
        kind: value.kind,
        spaceId: parseContentSpaceId(value.spaceId),
        sourceId: parseSourceId(value.sourceId),
        mountRelativeScopeKey: parseRelativeScopeKey(value.mountRelativeScopeKey),
        excludedRelativeScopeKey: parseRelativeLocatorKey(value.excludedRelativeScopeKey),
      };
    default:
      fail('PRODUCT_SOURCE_OPERATION_UNSUPPORTED');
  }
}

export function parseProductSourcePathComparison(value: unknown): ProductSourcePathComparison {
  if (!isRecord(value)) fail('PRODUCT_SOURCE_PATH_COMPARISON_INVALID');
  assertNoUnknownKeys(
    value,
    [
      'existingSourceId',
      'relation',
      'existingDepth',
      'relativeLocatorKey',
      'existingDevicePhysicalRoot',
    ],
    'PRODUCT_SOURCE_PATH_COMPARISON_INVALID',
  );
  if (
    typeof value.relation !== 'string' ||
    !(PRODUCT_SOURCE_PATH_RELATIONS as readonly string[]).includes(value.relation)
  )
    fail('PRODUCT_SOURCE_PATH_RELATION_INVALID');
  if (
    value.existingDepth !== undefined &&
    (!Number.isSafeInteger(value.existingDepth) || (value.existingDepth as number) < 0)
  )
    fail('PRODUCT_SOURCE_PATH_DEPTH_INVALID');
  if (
    value.existingDevicePhysicalRoot !== undefined &&
    (typeof value.existingDevicePhysicalRoot !== 'string' ||
      !value.existingDevicePhysicalRoot.trim() ||
      value.existingDevicePhysicalRoot.includes('\0'))
  )
    fail('PRODUCT_SOURCE_PATH_PHYSICAL_ROOT_INVALID');
  return {
    existingSourceId: parseSourceId(value.existingSourceId),
    relation: value.relation as ProductSourcePathRelation,
    ...(value.existingDepth === undefined ? {} : { existingDepth: value.existingDepth as number }),
    ...(value.relativeLocatorKey === undefined
      ? {}
      : { relativeLocatorKey: parseRelativeLocatorKey(value.relativeLocatorKey) }),
    ...(value.existingDevicePhysicalRoot === undefined
      ? {}
      : { existingDevicePhysicalRoot: value.existingDevicePhysicalRoot as string }),
  };
}

function validatePortableProductSourceSnapshotContents<
  T extends
    | PortableProductSourceV2Snapshot
    | PortableProductSourceV3Snapshot
    | PortableProductSourceV4Snapshot
    | PortableProductSourceV5Snapshot
    | PortableProductSourceV6Snapshot,
>(snapshot: T): T {
  const sources = new Map<SourceId, ProductPhysicalSource>();
  for (const raw of snapshot.sources) {
    const sourceId = parseSourceId(raw.sourceId);
    if (sources.has(sourceId)) fail('PORTABLE_PRODUCT_SOURCE_DUPLICATE_SOURCE');
    const bindingKind = parseSourceBindingKind(raw.bindingKind);
    const targetKind = parseProductSourceTargetKind(
      snapshot.schemaVersion < 4 ? 'DIRECTORY' : raw.targetKind,
    );
    const parentSourceId = parseNullableSourceId(raw.parentSourceId);
    if (parentSourceId === sourceId) fail('PORTABLE_PRODUCT_SOURCE_PARENT_SELF');
    const vaultLocator =
      raw.vaultLocator === undefined ? undefined : parseRelativeLocatorScopeKey(raw.vaultLocator);
    if (bindingKind === 'VAULT_RELATIVE' && vaultLocator === undefined)
      fail('PORTABLE_PRODUCT_SOURCE_VAULT_LOCATOR_REQUIRED');
    if (targetKind === 'FILE' && vaultLocator === '')
      fail('PRODUCT_SOURCE_FILE_VAULT_ROOT_FORBIDDEN');
    if (bindingKind === 'EXTERNAL_ABSOLUTE' && vaultLocator !== undefined)
      fail('PORTABLE_PRODUCT_SOURCE_EXTERNAL_LOCATOR_FORBIDDEN');
    const externalLocator =
      raw.externalLocator === undefined
        ? undefined
        : parseExternalSourceLocator(raw.externalLocator);
    if (bindingKind === 'VAULT_RELATIVE' && externalLocator !== undefined)
      fail('PRODUCT_SOURCE_VAULT_EXTERNAL_LOCATOR_FORBIDDEN');
    sources.set(sourceId, {
      sourceId,
      targetKind,
      bindingKind,
      parentSourceId,
      ...(vaultLocator === undefined ? {} : { vaultLocator }),
      ...(externalLocator === undefined ? {} : { externalLocator }),
    });
  }
  validateProductSourceParentTopology([...sources.values()]);
  for (const source of sources.values()) {
    if (source.parentSourceId && sources.get(source.parentSourceId)?.targetKind === 'FILE')
      fail('PORTABLE_FILE_SOURCE_CHILD_FORBIDDEN');
  }

  const items = new Set<ItemId>();
  const itemRecords = new Map(snapshot.items.map((item) => [item.itemId, item]));
  for (const raw of snapshot.items) {
    const itemId = parseItemId(raw.itemId);
    if (items.has(itemId)) fail('PORTABLE_PRODUCT_SOURCE_DUPLICATE_ITEM');
    items.add(itemId);
    const sourceId = parseSourceId(raw.sourceId);
    if (!sources.has(sourceId)) fail('PORTABLE_PRODUCT_SOURCE_ITEM_SOURCE_NOT_FOUND');
    if (sources.get(sourceId)!.targetKind === 'FILE') parseFileLocatorKey(raw.relativeLocatorKey);
    else parseRelativeLocatorKey(raw.relativeLocatorKey);
  }
  for (const source of sources.values()) {
    if (source.targetKind !== 'FILE') continue;
    if (source.parentSourceId !== null) fail('PORTABLE_FILE_SOURCE_PARENT_FORBIDDEN');
    if (snapshot.items.filter((item) => item.sourceId === source.sourceId).length > 1)
      fail('PORTABLE_FILE_SOURCE_MULTIPLE_ITEMS');
  }

  if (snapshot.schemaVersion === 5 || snapshot.schemaVersion === 6) {
    if (!Array.isArray(snapshot.relatedItemPairs)) fail('RELATED_ITEM_PAIRS_REQUIRED');
    const pairKeys = new Set<string>();
    for (const pair of snapshot.relatedItemPairs) {
      const canonical = canonicalRelatedItemPair(pair.leftItemId, pair.rightItemId);
      if (canonical.leftItemId !== pair.leftItemId) fail('RELATED_ITEM_PAIR_NOT_CANONICAL');
      if (!items.has(pair.leftItemId) || !items.has(pair.rightItemId))
        fail('RELATED_ITEM_ENDPOINT_NOT_FOUND');
      const key = JSON.stringify([pair.leftItemId, pair.rightItemId]);
      if (pairKeys.has(key)) fail('RELATED_ITEM_PAIR_DUPLICATE');
      pairKeys.add(key);
    }
  }

  if (snapshot.schemaVersion === 6) {
    const fieldKeys = new Set<string>();
    for (const input of snapshot.authoredFileFields) {
      const field = parseAuthoredFileField(input);
      const target = field.target;
      const item = target.kind === 'ITEM' ? itemRecords.get(parseItemId(target.itemId)) : undefined;
      if (
        target.kind === 'ITEM'
          ? !item
          : sources.get(parseSourceId(target.sourceId))?.targetKind !== 'DIRECTORY'
      )
        fail('FILE_FIELD_TARGET_MISSING');
      if (
        target.kind === 'ITEM' &&
        field.field === 'tags' &&
        item!.relativeLocatorKey.toLowerCase().endsWith('.md')
      )
        fail('FILE_TAGS_USE_MARKDOWN_WRITER');
      const key = fileFieldKey(target, field.field);
      if (fieldKeys.has(key)) fail('FILE_FIELD_DUPLICATE');
      fieldKeys.add(key);
    }
  }

  const spaces = new Set<ContentSpaceId>();
  for (const raw of snapshot.spaces) {
    const spaceId = parseContentSpaceId(raw.spaceId);
    if (spaces.has(spaceId)) fail('PORTABLE_CONTENT_SPACE_DUPLICATE');
    normalizeSpaceName(raw.name);
    spaces.add(spaceId);
    parseLogoRef(raw.logoRef);
  }

  const mountKeys = new Set<string>();
  for (const raw of snapshot.mounts) {
    const spaceId = parseContentSpaceId(raw.spaceId);
    const sourceId = parseSourceId(raw.sourceId);
    const relativeScopeKey = parseRelativeScopeKey(raw.relativeScopeKey);
    if (!spaces.has(spaceId)) fail('SPACE_MOUNT_SPACE_NOT_FOUND');
    if (!sources.has(sourceId)) fail('SPACE_MOUNT_SOURCE_NOT_FOUND');
    if (sources.get(sourceId)!.targetKind === 'FILE' && relativeScopeKey !== '')
      fail('SPACE_MOUNT_FILE_SCOPE_INVALID');
    const key = `${spaceId}\0${sourceId}\0${relativeScopeKey}`;
    if (mountKeys.has(key)) fail('SPACE_MOUNT_DUPLICATE');
    mountKeys.add(key);
  }

  const exclusionKeys = new Set<string>();
  for (const raw of snapshot.exclusions) {
    const spaceId = parseContentSpaceId(raw.spaceId);
    const sourceId = parseSourceId(raw.sourceId);
    const mountRelativeScopeKey = parseRelativeScopeKey(raw.mountRelativeScopeKey);
    const excludedRelativeScopeKey = parseRelativeLocatorKey(raw.excludedRelativeScopeKey);
    const mountKey = `${spaceId}\0${sourceId}\0${mountRelativeScopeKey}`;
    if (!mountKeys.has(mountKey)) fail('SPACE_MOUNT_EXCLUSION_OWNER_NOT_FOUND');
    if (!relativeLocatorContains(mountRelativeScopeKey, excludedRelativeScopeKey)) {
      fail('SPACE_MOUNT_EXCLUSION_OUTSIDE_OWNER');
    }
    const key = `${mountKey}\0${excludedRelativeScopeKey}`;
    if (exclusionKeys.has(key)) fail('SPACE_MOUNT_EXCLUSION_DUPLICATE');
    exclusionKeys.add(key);
  }
  return snapshot;
}

export function validateProductSourceDomainSnapshot(input: unknown): ProductSourceDomainSnapshot {
  if (typeof input !== 'object' || input === null) fail('PRODUCT_DOMAIN_SNAPSHOT_INVALID');
  const snapshot = input as ProductSourceDomainSnapshot;
  for (const key of [
    'sources',
    'items',
    'spaces',
    'mounts',
    'exclusions',
    'relatedItemPairs',
    'authoredFileFields',
  ] as const)
    if (!Array.isArray(snapshot[key])) fail('PRODUCT_DOMAIN_SNAPSHOT_INVALID');
  if (snapshot.schemaVersion !== PORTABLE_PRODUCT_SOURCE_SCHEMA_VERSION)
    fail('PORTABLE_PRODUCT_SOURCE_SCHEMA_UNSUPPORTED');
  return validatePortableProductSourceSnapshotContents(snapshot);
}

export function validatePortableProductSourceV2Snapshot(
  snapshot: PortableProductSourceV2Snapshot,
): PortableProductSourceV2Snapshot {
  if (snapshot.schemaVersion !== PORTABLE_PRODUCT_SOURCE_V2_SCHEMA_VERSION)
    fail('PORTABLE_PRODUCT_SOURCE_SCHEMA_UNSUPPORTED');
  return validatePortableProductSourceSnapshotContents(snapshot);
}

export function validatePortableProductSourceV3Snapshot(
  snapshot: PortableProductSourceV3Snapshot,
): PortableProductSourceV3Snapshot {
  if (snapshot.schemaVersion !== PORTABLE_PRODUCT_SOURCE_V3_SCHEMA_VERSION)
    fail('PORTABLE_PRODUCT_SOURCE_SCHEMA_UNSUPPORTED');
  return validatePortableProductSourceSnapshotContents(snapshot);
}

interface ProspectiveState {
  authoredFileFields: AuthoredFileField[];
  readonly relatedItemPairs: RelatedItemPair[];
  readonly sources: ProductPhysicalSource[];
  readonly items: ProductLogicalItem[];
  readonly spaces: ProductContentSpace[];
  readonly mounts: ProductSpaceMount[];
  readonly exclusions: ProductSpaceMountExclusion[];
  readonly sourceIndex: Map<SourceId, number>;
  readonly itemIndex: Map<ItemId, number>;
  readonly spaceIndex: Map<ContentSpaceId, number>;
}

function createProspectiveState(snapshot: ProductSourceDomainSnapshot): ProspectiveState {
  return {
    authoredFileFields: [...snapshot.authoredFileFields],
    relatedItemPairs: [...snapshot.relatedItemPairs],
    sources: [...snapshot.sources],
    items: [...snapshot.items],
    spaces: [...snapshot.spaces],
    mounts: [...snapshot.mounts],
    exclusions: [...snapshot.exclusions],
    sourceIndex: new Map(snapshot.sources.map((source, index) => [source.sourceId, index])),
    itemIndex: new Map(snapshot.items.map((item, index) => [item.itemId, index])),
    spaceIndex: new Map(snapshot.spaces.map((space, index) => [space.spaceId, index])),
  };
}
function sourceInState(state: ProspectiveState, sourceId: SourceId) {
  const index = state.sourceIndex.get(sourceId);
  return index === undefined ? undefined : state.sources[index];
}
function itemInState(state: ProspectiveState, itemId: ItemId) {
  const index = state.itemIndex.get(itemId);
  return index === undefined ? undefined : state.items[index];
}
function spaceInState(state: ProspectiveState, spaceId: ContentSpaceId) {
  const index = state.spaceIndex.get(spaceId);
  return index === undefined ? undefined : state.spaces[index];
}
function replaceSource(
  state: ProspectiveState,
  sourceId: SourceId,
  update: (source: ProductPhysicalSource) => ProductPhysicalSource,
) {
  const i = state.sourceIndex.get(sourceId);
  if (i === undefined) fail('PORTABLE_PRODUCT_SOURCE_NOT_FOUND');
  state.sources[i] = update(state.sources[i]!);
}
export function sameProductSpaceMount(left: ProductSpaceMount, right: ProductSpaceMount) {
  return (
    left.spaceId === right.spaceId &&
    left.sourceId === right.sourceId &&
    left.relativeScopeKey === right.relativeScopeKey
  );
}
function sameExclusion(left: ProductSpaceMountExclusion, right: ProductSpaceMountExclusion) {
  return (
    left.spaceId === right.spaceId &&
    left.sourceId === right.sourceId &&
    left.mountRelativeScopeKey === right.mountRelativeScopeKey &&
    left.excludedRelativeScopeKey === right.excludedRelativeScopeKey
  );
}

function applyProspectiveOperation(
  state: ProspectiveState,
  operation: ProductSourceDomainOperation,
): void {
  switch (operation.kind) {
    case 'PATCH_FILE_FIELDS': {
      const { target, fields } = operation;
      if (
        target.kind === 'ITEM' &&
        Object.hasOwn(fields, 'tags') &&
        itemInState(state, parseItemId(target.itemId))
          ?.relativeLocatorKey.toLowerCase()
          .endsWith('.md')
      )
        fail('FILE_TAGS_USE_MARKDOWN_WRITER');
      if (
        target.kind === 'ITEM'
          ? !itemInState(state, parseItemId(target.itemId))
          : sourceInState(state, parseSourceId(target.sourceId))?.targetKind !== 'DIRECTORY'
      )
        fail('FILE_FIELD_TARGET_MISSING');
      const next = new Map(
        state.authoredFileFields.map((field) => [fileFieldKey(field.target, field.field), field]),
      );
      for (const [field, value] of Object.entries(fields)) {
        const key = fileFieldKey(target, field);
        if (operation.expected && Object.hasOwn(operation.expected, field)) {
          const previous = next.get(key)?.value ?? null;
          const expected = operation.expected[field];
          const tagField = target.kind === 'ITEM' && field === 'tags';
          const comparable = (candidate: typeof previous | undefined) =>
            tagField && Array.isArray(candidate)
              ? candidate.map((tag) => (typeof tag === 'string' ? normalizeTag(tag) : tag))
              : candidate;
          if (JSON.stringify(comparable(previous)) !== JSON.stringify(comparable(expected)))
            fail('STALE_CURRENT_SOURCE');
        }
        if (value === null) next.delete(key);
        else next.set(key, { target, field, value });
      }
      state.authoredFileFields = [...next.values()];
      return;
    }
    case 'MOVE_DIRECTORY_FIELDS': {
      if (
        [operation.from, operation.to].some(
          (target) =>
            sourceInState(state, parseSourceId(target.sourceId))?.targetKind !== 'DIRECTORY',
        )
      )
        fail('FILE_FIELD_TARGET_MISSING');
      const moved = state.authoredFileFields.filter(
        ({ target }) =>
          target.kind === 'DIRECTORY' &&
          target.sourceId === operation.from.sourceId &&
          (target.relativeScopeKey === operation.from.relativeScopeKey ||
            target.relativeScopeKey.startsWith(
              operation.from.relativeScopeKey ? operation.from.relativeScopeKey + '/' : '',
            )),
      );
      const moving = new Set(moved);
      const next = new Map(
        state.authoredFileFields
          .filter((field) => !moving.has(field))
          .map((field) => [fileFieldKey(field.target, field.field), field]),
      );
      for (const field of moved) {
        const target = field.target as Extract<FileFieldTarget, { kind: 'DIRECTORY' }>;
        const suffix = target.relativeScopeKey.slice(
          operation.from.relativeScopeKey ? operation.from.relativeScopeKey.length + 1 : 0,
        );
        const to = {
          ...operation.to,
          relativeScopeKey: [operation.to.relativeScopeKey, suffix].filter(Boolean).join('/'),
        };
        next.set(fileFieldKey(to, field.field), { ...field, target: to });
      }
      state.authoredFileFields = [...next.values()];
      return;
    }
    case 'ADD_RELATED_ITEM': {
      if (!itemInState(state, operation.leftItemId) || !itemInState(state, operation.rightItemId))
        fail('RELATED_ITEM_ENDPOINT_NOT_FOUND');
      if (
        !state.relatedItemPairs.some(
          (pair) =>
            pair.leftItemId === operation.leftItemId && pair.rightItemId === operation.rightItemId,
        )
      )
        state.relatedItemPairs.push({
          leftItemId: operation.leftItemId,
          rightItemId: operation.rightItemId,
        });
      return;
    }
    case 'REMOVE_RELATED_ITEM':
      state.relatedItemPairs.splice(
        0,
        state.relatedItemPairs.length,
        ...state.relatedItemPairs.filter(
          (pair) =>
            pair.leftItemId !== operation.leftItemId || pair.rightItemId !== operation.rightItemId,
        ),
      );
      return;
    case 'RETIRE_ITEM':
      state.items.splice(
        0,
        state.items.length,
        ...state.items.filter((item) => item.itemId !== operation.itemId),
      );
      state.itemIndex.clear();
      state.items.forEach((item, i) => state.itemIndex.set(item.itemId, i));
      state.relatedItemPairs.splice(
        0,
        state.relatedItemPairs.length,
        ...state.relatedItemPairs.filter(
          (pair) => pair.leftItemId !== operation.itemId && pair.rightItemId !== operation.itemId,
        ),
      );
      return;
    case 'REGISTER_SOURCE': {
      const existing = sourceInState(state, operation.sourceId);
      if (existing) {
        const same =
          existing.bindingKind === operation.bindingKind &&
          existing.targetKind === (operation.targetKind ?? 'DIRECTORY') &&
          existing.parentSourceId === operation.parentSourceId &&
          existing.vaultLocator === operation.vaultLocator &&
          existing.externalLocator === operation.externalLocator;
        if (!same) fail('PORTABLE_PRODUCT_SOURCE_IMMUTABLE_CREATE_CONFLICT');
        return;
      }
      const source: ProductPhysicalSource = {
        sourceId: operation.sourceId,
        targetKind: operation.targetKind ?? 'DIRECTORY',
        bindingKind: operation.bindingKind,
        parentSourceId: operation.parentSourceId,
        ...(operation.vaultLocator === undefined ? {} : { vaultLocator: operation.vaultLocator }),
        ...(operation.externalLocator === undefined
          ? {}
          : { externalLocator: operation.externalLocator }),
      };
      validateProductSourceParentTopology([...state.sources, source]);
      state.sourceIndex.set(source.sourceId, state.sources.length);
      state.sources.push(source);
      return;
    }
    case 'SET_SOURCE_PARENT': {
      if (!sourceInState(state, operation.sourceId)) fail('PORTABLE_PRODUCT_SOURCE_NOT_FOUND');
      const proposedSources = state.sources.map((source) =>
        source.sourceId === operation.sourceId
          ? { ...source, parentSourceId: operation.parentSourceId }
          : source,
      );
      validateProductSourceParentTopology(proposedSources);
      replaceSource(state, operation.sourceId, (source) => ({
        ...source,
        parentSourceId: operation.parentSourceId,
      }));
      return;
    }
    case 'SET_VAULT_LOCATOR':
      replaceSource(state, operation.sourceId, (source) => {
        if (source.bindingKind !== 'VAULT_RELATIVE') fail('PORTABLE_PRODUCT_SOURCE_NOT_VAULT');
        if (source.targetKind === 'FILE' && operation.vaultLocator === '')
          fail('PRODUCT_SOURCE_FILE_VAULT_ROOT_FORBIDDEN');
        return { ...source, vaultLocator: operation.vaultLocator };
      });
      return;
    case 'SET_EXTERNAL_LOCATOR':
      replaceSource(state, operation.sourceId, (source) => {
        if (source.bindingKind !== 'EXTERNAL_ABSOLUTE') fail('PRODUCT_SOURCE_NOT_EXTERNAL');
        return { ...source, externalLocator: operation.externalLocator };
      });
      return;
    case 'RETIRE_PHYSICAL_SOURCE': {
      const ownedItems = new Set(
        state.items
          .filter((item) => item.sourceId === operation.sourceId)
          .map((item) => item.itemId),
      );
      state.relatedItemPairs.splice(
        0,
        state.relatedItemPairs.length,
        ...state.relatedItemPairs.filter(
          (pair) => !ownedItems.has(pair.leftItemId) && !ownedItems.has(pair.rightItemId),
        ),
      );
      if (!sourceInState(state, operation.sourceId)) return;
      state.sources.splice(
        0,
        state.sources.length,
        ...state.sources
          .filter((source) => source.sourceId !== operation.sourceId)
          .map((source) =>
            source.parentSourceId === operation.sourceId
              ? { ...source, parentSourceId: null }
              : source,
          ),
      );
      state.sourceIndex.clear();
      state.sources.forEach((source, index) => state.sourceIndex.set(source.sourceId, index));
      state.items.splice(
        0,
        state.items.length,
        ...state.items.filter((item) => item.sourceId !== operation.sourceId),
      );
      state.itemIndex.clear();
      state.items.forEach((item, index) => state.itemIndex.set(item.itemId, index));
      state.mounts.splice(
        0,
        state.mounts.length,
        ...state.mounts.filter((mount) => mount.sourceId !== operation.sourceId),
      );
      state.exclusions.splice(
        0,
        state.exclusions.length,
        ...state.exclusions.filter((exclusion) => exclusion.sourceId !== operation.sourceId),
      );
      return;
    }
    case 'REGISTER_ITEM': {
      const existing = itemInState(state, operation.itemId);
      if (existing) {
        if (
          existing.sourceId !== operation.sourceId ||
          existing.relativeLocatorKey !== operation.relativeLocatorKey
        )
          fail('PORTABLE_PRODUCT_ITEM_IMMUTABLE_CREATE_CONFLICT');
        return;
      }
      if (!sourceInState(state, operation.sourceId))
        fail('PORTABLE_PRODUCT_SOURCE_ITEM_SOURCE_NOT_FOUND');
      const item = {
        itemId: operation.itemId,
        sourceId: operation.sourceId,
        relativeLocatorKey: operation.relativeLocatorKey,
      };
      state.itemIndex.set(item.itemId, state.items.length);
      state.items.push(item);
      return;
    }
    case 'SET_ITEM_LOCATION': {
      const i = state.itemIndex.get(operation.itemId);
      if (i === undefined) fail('PORTABLE_PRODUCT_ITEM_NOT_FOUND');
      if (!sourceInState(state, operation.sourceId))
        fail('PORTABLE_PRODUCT_SOURCE_ITEM_SOURCE_NOT_FOUND');
      state.items[i] = {
        itemId: operation.itemId,
        sourceId: operation.sourceId,
        relativeLocatorKey: operation.relativeLocatorKey,
      };
      return;
    }
    case 'CREATE_SPACE': {
      if (spaceInState(state, operation.spaceId))
        fail('PORTABLE_CONTENT_SPACE_IMMUTABLE_CREATE_CONFLICT');
      const gate = spaceNameUniquenessGate(state.spaces, operation.name);
      if (!gate.ok) fail(gate.code);
      const space = {
        spaceId: operation.spaceId,
        name: gate.value.displayName,
        ...(operation.logoRef === undefined ? {} : { logoRef: operation.logoRef }),
      };
      state.spaceIndex.set(space.spaceId, state.spaces.length);
      state.spaces.push(space);
      return;
    }
    case 'SET_SPACE_NAME': {
      const i = state.spaceIndex.get(operation.spaceId);
      if (i === undefined) fail('PORTABLE_CONTENT_SPACE_NOT_FOUND');
      const gate = spaceNameUniquenessGate(state.spaces, operation.name, operation.spaceId);
      if (!gate.ok) fail(gate.code);
      state.spaces[i] = { ...state.spaces[i]!, name: gate.value.displayName };
      return;
    }
    case 'SET_SPACE_PROFILE': {
      const i = state.spaceIndex.get(operation.spaceId);
      if (i === undefined) fail('PORTABLE_CONTENT_SPACE_NOT_FOUND');
      const gate = spaceNameUniquenessGate(state.spaces, operation.name, operation.spaceId);
      if (!gate.ok) fail(gate.code);
      state.spaces[i] = {
        spaceId: operation.spaceId,
        name: gate.value.displayName,
        ...(operation.logoRef === undefined ? {} : { logoRef: operation.logoRef }),
      };
      return;
    }
    case 'DELETE_SPACE': {
      const i = state.spaceIndex.get(operation.spaceId);
      if (i === undefined) return;
      state.spaces.splice(i, 1);
      state.spaceIndex.clear();
      state.spaces.forEach((space, index) => state.spaceIndex.set(space.spaceId, index));
      state.mounts.splice(
        0,
        state.mounts.length,
        ...state.mounts.filter((mount) => mount.spaceId !== operation.spaceId),
      );
      state.exclusions.splice(
        0,
        state.exclusions.length,
        ...state.exclusions.filter((e) => e.spaceId !== operation.spaceId),
      );
      return;
    }
    case 'ADD_SPACE_ROOT_MOUNT': {
      if (!spaceInState(state, operation.spaceId)) fail('SPACE_MOUNT_SPACE_NOT_FOUND');
      if (!sourceInState(state, operation.sourceId)) fail('SPACE_MOUNT_SOURCE_NOT_FOUND');
      const mount = {
        spaceId: operation.spaceId,
        sourceId: operation.sourceId,
        relativeScopeKey: operation.relativeScopeKey,
      };
      if (!state.mounts.some((value) => sameProductSpaceMount(value, mount)))
        state.mounts.push(mount);
      return;
    }
    case 'REMOVE_SPACE_ROOT_MOUNT': {
      const mount = {
        spaceId: operation.spaceId,
        sourceId: operation.sourceId,
        relativeScopeKey: operation.relativeScopeKey,
      };
      state.mounts.splice(
        0,
        state.mounts.length,
        ...state.mounts.filter((value) => !sameProductSpaceMount(value, mount)),
      );
      state.exclusions.splice(
        0,
        state.exclusions.length,
        ...state.exclusions.filter(
          (e) =>
            !(
              e.spaceId === operation.spaceId &&
              e.sourceId === operation.sourceId &&
              e.mountRelativeScopeKey === operation.relativeScopeKey
            ),
        ),
      );
      return;
    }
    case 'ADD_SPACE_MOUNT_EXCLUSION': {
      const owner = {
        spaceId: operation.spaceId,
        sourceId: operation.sourceId,
        relativeScopeKey: operation.mountRelativeScopeKey,
      };
      if (!state.mounts.some((value) => sameProductSpaceMount(value, owner)))
        fail('SPACE_MOUNT_EXCLUSION_OWNER_NOT_FOUND');
      if (
        !relativeLocatorContains(
          operation.mountRelativeScopeKey,
          operation.excludedRelativeScopeKey,
        )
      )
        fail('SPACE_MOUNT_EXCLUSION_OUTSIDE_OWNER');
      const exclusion = {
        spaceId: operation.spaceId,
        sourceId: operation.sourceId,
        mountRelativeScopeKey: operation.mountRelativeScopeKey,
        excludedRelativeScopeKey: operation.excludedRelativeScopeKey,
      };
      if (!state.exclusions.some((value) => sameExclusion(value, exclusion)))
        state.exclusions.push(exclusion);
      return;
    }
    case 'REMOVE_SPACE_MOUNT_EXCLUSION': {
      const exclusion = {
        spaceId: operation.spaceId,
        sourceId: operation.sourceId,
        mountRelativeScopeKey: operation.mountRelativeScopeKey,
        excludedRelativeScopeKey: operation.excludedRelativeScopeKey,
      };
      state.exclusions.splice(
        0,
        state.exclusions.length,
        ...state.exclusions.filter((value) => !sameExclusion(value, exclusion)),
      );
      return;
    }
  }
  operation satisfies never;
  fail('PRODUCT_SOURCE_OPERATION_UNSUPPORTED');
}

/** Optimization scope only; unqualified operations retain the full Domain checks. */
export function productSourceDomainReadScope(
  operations: readonly ProductSourceDomainOperation[],
): 'FULL' | 'SPACE_NAMES' | 'ITEM_REGISTRATION' | 'FILE_FIELDS' {
  if (!operations.length) return 'FULL';
  if (
    operations.length <= SOURCE_ACQUISITION_PAGE_LIMIT &&
    operations.every((operation) => operation.kind === 'PATCH_FILE_FIELDS')
  )
    return 'FILE_FIELDS';
  if (operations.every((operation) => operation.kind === 'SET_SPACE_NAME')) return 'SPACE_NAMES';
  return operations.length <= SOURCE_ACQUISITION_PAGE_LIMIT &&
    operations.every((operation) => operation.kind === 'REGISTER_ITEM')
    ? 'ITEM_REGISTRATION'
    : 'FULL';
}

/** One pure Domain reducer, reused by prevalidation and the Main transaction. */
export function applyProductSourceDomainOperations(
  snapshot: ProductSourceDomainSnapshot,
  inputs: readonly ProductSourceDomainOperation[],
): ProductSourceDomainSnapshot {
  const state = createProspectiveState(snapshot);
  for (const input of inputs)
    applyProspectiveOperation(state, parseProductSourceDomainOperation(input));
  const itemIds = new Set(state.items.map((item) => item.itemId as string));
  const sourceIds = new Set(state.sources.map((source) => source.sourceId as string));
  return validateProductSourceDomainSnapshot({
    schemaVersion: 6,
    sources: state.sources,
    items: state.items,
    spaces: state.spaces,
    mounts: state.mounts,
    exclusions: state.exclusions,
    relatedItemPairs: state.relatedItemPairs,
    authoredFileFields: state.authoredFileFields.filter(({ target }) =>
      target.kind === 'ITEM' ? itemIds.has(target.itemId) : sourceIds.has(target.sourceId),
    ),
  });
}

export interface PendingTrashCleanup {
  readonly operationId: string;
  readonly targetBindingKind: 'VAULT_RELATIVE' | 'EXTERNAL_ABSOLUTE';
  readonly targetCanonicalLocator: string;
  readonly nativeAbsolutePath: string;
  readonly target: ProductPhysicalDeleteTarget;
  readonly affectedSourceIds: readonly SourceId[];
  /** Frozen, confirmed logical scope; never re-derived from paths after physical deletion. */
  readonly retirementOperations: readonly ProductSourceDomainOperation[];
  readonly phase: 'PREPARED' | 'TRASH_CONFIRMED' | 'FINALIZED';
}

function parseStringArray(value: unknown, code: string): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) fail(code);
  return [...new Set(value)].toSorted();
}

export function parsePendingTrashCleanup(value: unknown): PendingTrashCleanup {
  if (!isRecord(value)) fail('DEVICE_SOURCE_PENDING_TRASH_INVALID');
  if (typeof value.operationId !== 'string' || value.operationId.length === 0) {
    fail('DEVICE_SOURCE_PENDING_TRASH_OPERATION_INVALID');
  }
  if (
    value.targetBindingKind !== 'VAULT_RELATIVE' &&
    value.targetBindingKind !== 'EXTERNAL_ABSOLUTE'
  ) {
    fail('DEVICE_SOURCE_PENDING_TRASH_BINDING_INVALID');
  }
  if (
    typeof value.targetCanonicalLocator !== 'string' ||
    value.targetCanonicalLocator.length === 0
  ) {
    fail('DEVICE_SOURCE_PENDING_TRASH_LOCATOR_INVALID');
  }
  if (typeof value.nativeAbsolutePath !== 'string' || value.nativeAbsolutePath.length === 0) {
    fail('DEVICE_SOURCE_PENDING_TRASH_SCOPE_INVALID');
  }
  if (!['PREPARED', 'TRASH_CONFIRMED', 'FINALIZED'].includes(String(value.phase))) {
    fail('DEVICE_SOURCE_PENDING_TRASH_PHASE_INVALID');
  }
  if (!Array.isArray(value.retirementOperations)) fail('DEVICE_SOURCE_PENDING_TRASH_SCOPE_INVALID');
  const retirementOperations = value.retirementOperations.map(parseProductSourceDomainOperation);
  if (
    retirementOperations.some(
      (operation) =>
        ![
          'RETIRE_ITEM',
          'RETIRE_PHYSICAL_SOURCE',
          'REMOVE_SPACE_ROOT_MOUNT',
          'REMOVE_SPACE_MOUNT_EXCLUSION',
        ].includes(operation.kind),
    )
  )
    fail('DEVICE_SOURCE_PENDING_TRASH_SCOPE_INVALID');
  if (!isRecord(value.target)) fail('DEVICE_SOURCE_PENDING_TRASH_SCOPE_INVALID');
  const target: ProductPhysicalDeleteTarget = {
    sourceId: parseSourceId(value.target.sourceId),
    relativeScopeKey:
      value.target.relativeScopeKey === undefined
        ? ''
        : value.target.relativeScopeKey === ''
          ? ''
          : parseRelativeLocatorKey(value.target.relativeScopeKey),
    ...(value.target.itemId === undefined ? {} : { itemId: parseItemId(value.target.itemId) }),
  };
  return {
    operationId: value.operationId,
    targetBindingKind: value.targetBindingKind,
    targetCanonicalLocator: value.targetCanonicalLocator,
    nativeAbsolutePath: value.nativeAbsolutePath,
    target,
    affectedSourceIds: parseStringArray(
      value.affectedSourceIds,
      'DEVICE_SOURCE_PENDING_TRASH_SOURCES_INVALID',
    ).map(parseSourceId),
    retirementOperations,
    phase: value.phase as PendingTrashCleanup['phase'],
  };
}
