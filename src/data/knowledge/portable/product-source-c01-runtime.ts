/**
 * OWNER CONTRACT — C01 convergence and exact publication on the existing Main/transport seams.
 * Owns epoch admission, staged Yjs algebra, one-time activation and committed outbox continuation.
 * One private committed Doc may be reused only after Main confirms its sequence. Failed or
 * unconfirmed candidates are destroyed; independent staging/admission Docs remain caller-owned.
 * Main remains the only business read/commit Owner; this runtime exposes no business Repository.
 * P008 supplies its existing writer lease/queue. No watcher, scheduler, timer or second queue lives here.
 * @hard-rule HR-U15: activation never reads/seeds from retired DeviceState SQL/JSON.
 * Consumers reuse prepareC01Activation for admission and activate for Main handoff; do not fork
 * witness/FULL/causal rules. Extend these canonical seams for an approved activation variant.
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  C01Publication,
  C01RuntimeState,
  KnowledgeMutationRequest,
} from '../product-commit-operation';
import {
  C01_V4_ACTIVATION_WITNESS_BYTES,
  PORTABLE_PRODUCT_SOURCE_MAPS,
  PORTABLE_PRODUCT_SOURCE_V1_MAPS,
  PORTABLE_PRODUCT_SOURCE_V2_DOMAIN_MAPS,
  PORTABLE_PRODUCT_SOURCE_V2_MAPS,
  PORTABLE_PRODUCT_SOURCE_V3_MAPS,
  createPortableSpaceMountExclusionIncarnationId,
  createPortableSpaceMountIncarnationId,
  decodePortableProductSourceV3ArtifactEnvelope,
  encodePortableProductSourceV3ArtifactEnvelope,
  normalizeSpaceName,
  parsePortableSpaceMountExclusionV3Record,
  parsePortableSpaceMountV3Record,
  parseProductSourceDomainOperation,
  applyProductSourceDomainOperations,
  productSourceDomainReadScope,
  sameProductSpaceMount,
  productSourceAncestors,
  validateProductSourceParentTopology,
  validatePortableProductSourceV2Snapshot,
  validateProductSourceDomainSnapshot,
  parseProductSourceTargetKind,
  canonicalRelatedItemPair,
  type RelatedItemPair,
  type ProductContentSpace,
  type ProductLogicalItem,
  type ProductPhysicalSource,
  type ProductSourceTargetKind,
  type PortableProductSourceArtifact,
  type ProductSourceDomainOperation,
  type ProductSourceDomainSnapshot,
  type PortableProductSourceV2Snapshot,
  type PortableProductSourceV2Meta,
  type PortableProductSourceV3Meta,
  type ProductRelativeScopeKey,
  type ProductSpaceMount,
  type ProductSpaceMountExclusion,
  type PortableSpaceMountExclusionV3Record,
  type PortableSpaceMountV3Record,
  type PortableUpdateObservationBatch,
} from '@/core/knowledge/product-source-contract';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import {
  fileFieldKey,
  compareAuthoredFileFields,
  parseFileFieldKey,
  parseAuthoredFileField,
  type AuthoredFileField,
} from '@/core/items/file-fields-contract';
import {
  parseContentSpaceId,
  parseSourceBindingKind,
  parseSourceId,
  type ContentSpaceId,
  type SourceId,
} from '@/core/knowledge/product-model';
import {
  parseRelativeLocatorKey,
  parseRelativeLocatorScopeKey,
} from '@/core/sources/relative-locator-key';
import {
  applyYjsUpdate,
  createYjsDocument,
  encodeYjsDelta,
  encodeYjsState,
  encodeYjsStateVector,
  compareYjsStateVectorRelation,
  decodeYjsStateVector,
  inspectYjsRawUpdateClosure,
  transactYjsDocument,
  yjsMap,
  type YjsDocument,
} from './yjs-runtime';

interface LegacyPortableProductSource extends ProductPhysicalSource {
  readonly contentSpaceId: ContentSpaceId;
}
interface LegacySnapshot {
  readonly sources: readonly LegacyPortableProductSource[];
  readonly items: readonly ProductLogicalItem[];
}

function fail(code: string): never {
  throw new Error(code);
}

function currentTopLevelNames(document: YjsDocument): readonly string[] {
  return [...document.share.keys()];
}

function assertKnownTopLevelNames(
  document: YjsDocument,
  allowedValues: Record<string, string>,
): void {
  const allowed = new Set<string>(Object.values(allowedValues));
  const unknown = currentTopLevelNames(document).filter((name) => !allowed.has(name));
  if (unknown.length > 0)
    fail(`PORTABLE_PRODUCT_SOURCE_UNKNOWN_DOMAIN:${unknown.toSorted().join(',')}`);
}

function entries<T>(map: ReturnType<typeof yjsMap<T>>): readonly [string, T][] {
  return [...map.entries()];
}

function mountKey(
  spaceId: ContentSpaceId,
  sourceId: SourceId,
  relativeScopeKey: ProductRelativeScopeKey,
): string {
  return JSON.stringify([spaceId, sourceId, relativeScopeKey]);
}

function parseMountKey(raw: string): ProductSpaceMount {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    fail('SPACE_MOUNT_KEY_INVALID');
  }
  if (!Array.isArray(value) || value.length !== 3) fail('SPACE_MOUNT_KEY_INVALID');
  return {
    spaceId: parseContentSpaceId(value[0]),
    sourceId: parseSourceId(value[1]),
    relativeScopeKey: value[2] === '' ? '' : parseRelativeLocatorKey(value[2]),
  };
}

function parseExclusionKey(raw: string): ProductSpaceMountExclusion {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    fail('SPACE_MOUNT_EXCLUSION_KEY_INVALID');
  }
  if (!Array.isArray(value) || value.length !== 4) fail('SPACE_MOUNT_EXCLUSION_KEY_INVALID');
  return {
    spaceId: parseContentSpaceId(value[0]),
    sourceId: parseSourceId(value[1]),
    mountRelativeScopeKey: value[2] === '' ? '' : parseRelativeLocatorKey(value[2]),
    excludedRelativeScopeKey: parseRelativeLocatorKey(value[3]),
  };
}

function readLegacySnapshot(document: YjsDocument): LegacySnapshot {
  assertKnownTopLevelNames(document, PORTABLE_PRODUCT_SOURCE_V1_MAPS);
  const meta = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V1_MAPS.meta);
  const topLevelNames = new Set(currentTopLevelNames(document));
  const anyDomain = Object.values(PORTABLE_PRODUCT_SOURCE_V1_MAPS).some(
    (name) => name !== PORTABLE_PRODUCT_SOURCE_V1_MAPS.meta && topLevelNames.has(name),
  );
  if (meta.get('schemaVersion') === undefined && !anyDomain) return { sources: [], items: [] };
  if (meta.get('schemaVersion') !== 1) fail('PORTABLE_PRODUCT_SOURCE_V1_SCHEMA_UNSUPPORTED');

  const sourceCore = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V1_MAPS.sourceCore);
  const ownership = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V1_MAPS.sourceOwnership);
  const topology = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V1_MAPS.sourceParentTopology);
  const vaultLocator = yjsMap<unknown>(
    document,
    PORTABLE_PRODUCT_SOURCE_V1_MAPS.sourceVaultLocator,
  );
  const itemCore = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V1_MAPS.itemCore);
  const itemLocator = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V1_MAPS.itemLocator);
  const sourceIds = new Set<string>([
    ...sourceCore.keys(),
    ...ownership.keys(),
    ...topology.keys(),
    ...vaultLocator.keys(),
  ]);
  const sources: LegacyPortableProductSource[] = [];
  for (const rawId of sourceIds) {
    const rawKind = sourceCore.get(rawId);
    const rawSpace = ownership.get(rawId);
    const rawParent = topology.get(rawId);
    if (rawKind === undefined || rawSpace === undefined || rawParent === undefined)
      fail('PORTABLE_PRODUCT_SOURCE_V1_REQUIRED_DOMAIN_MISSING');
    const bindingKind = parseSourceBindingKind(rawKind);
    const rawVault = vaultLocator.get(rawId);
    if (bindingKind === 'VAULT_RELATIVE' && rawVault === undefined)
      fail('PORTABLE_PRODUCT_SOURCE_VAULT_LOCATOR_REQUIRED');
    if (bindingKind === 'EXTERNAL_ABSOLUTE' && rawVault !== undefined)
      fail('PORTABLE_PRODUCT_SOURCE_EXTERNAL_LOCATOR_FORBIDDEN');
    sources.push({
      sourceId: parseSourceId(rawId),
      targetKind: 'DIRECTORY',
      bindingKind,
      contentSpaceId: parseContentSpaceId(rawSpace),
      parentSourceId: rawParent === null ? null : parseSourceId(rawParent),
      ...(rawVault === undefined ? {} : { vaultLocator: parseRelativeLocatorScopeKey(rawVault) }),
    });
  }
  const sourceSet = new Set(sources.map((source) => source.sourceId));
  validateProductSourceParentTopology(sources);
  const items: ProductLogicalItem[] = [];
  for (const rawId of new Set<string>([...itemCore.keys(), ...itemLocator.keys()])) {
    const rawSource = itemCore.get(rawId);
    const rawLocator = itemLocator.get(rawId);
    if (rawSource === undefined || rawLocator === undefined)
      fail('PORTABLE_PRODUCT_ITEM_REQUIRED_DOMAIN_MISSING');
    const sourceId = parseSourceId(rawSource);
    if (!sourceSet.has(sourceId)) fail('PORTABLE_PRODUCT_SOURCE_ITEM_SOURCE_NOT_FOUND');
    items.push({
      itemId: parseItemId(rawId),
      sourceId,
      relativeLocatorKey: parseRelativeLocatorKey(rawLocator),
    });
  }
  return { sources, items };
}

function readV2Meta(document: YjsDocument): PortableProductSourceV2Meta | undefined {
  const meta = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS.meta);
  if (entries(meta).length === 0) return undefined;
  const schemaVersion = meta.get('schemaVersion');
  const migratedFromSchemaVersion = meta.get('migratedFromSchemaVersion');
  const legacyArtifactSetFingerprint = meta.get('legacyArtifactSetFingerprint');
  const cutoverId = meta.get('cutoverId');
  if (
    schemaVersion !== 2 ||
    migratedFromSchemaVersion !== 1 ||
    typeof legacyArtifactSetFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(legacyArtifactSetFingerprint) ||
    typeof cutoverId !== 'string' ||
    cutoverId.length === 0 ||
    entries(meta).some(
      ([key]) =>
        ![
          'schemaVersion',
          'migratedFromSchemaVersion',
          'legacyArtifactSetFingerprint',
          'cutoverId',
        ].includes(key),
    )
  )
    fail('PORTABLE_PRODUCT_SOURCE_V2_META_INVALID');
  return {
    schemaVersion: 2,
    migratedFromSchemaVersion: 1,
    legacyArtifactSetFingerprint,
    cutoverId,
  };
}

function readPortableProductSourceV2Snapshot(
  document: YjsDocument,
): PortableProductSourceV2Snapshot {
  assertKnownTopLevelNames(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS);
  const meta = readV2Meta(document);
  const topLevelNames = new Set(currentTopLevelNames(document));
  const anyDomain = PORTABLE_PRODUCT_SOURCE_V2_DOMAIN_MAPS.some((name) => topLevelNames.has(name));
  if (!meta && !anyDomain)
    return { schemaVersion: 2, sources: [], items: [], spaces: [], mounts: [], exclusions: [] };
  if (!meta) fail('PORTABLE_PRODUCT_SOURCE_V2_META_REQUIRED');

  const sourceCore = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS.sourceCore);
  const topology = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS.sourceParentTopology);
  const vaultLocator = yjsMap<unknown>(
    document,
    PORTABLE_PRODUCT_SOURCE_V2_MAPS.sourceVaultLocator,
  );
  const itemLocation = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS.itemLocation);
  const spacesMap = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS.contentSpaces);
  const mountsMap = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS.spaceMounts);
  const exclusionsMap = yjsMap<unknown>(
    document,
    PORTABLE_PRODUCT_SOURCE_V2_MAPS.spaceMountExclusions,
  );

  const sources: ProductPhysicalSource[] = [];
  const sourceIds = new Set<string>([
    ...sourceCore.keys(),
    ...topology.keys(),
    ...vaultLocator.keys(),
  ]);
  for (const rawId of sourceIds) {
    const kind = sourceCore.get(rawId);
    const parent = topology.get(rawId);
    if (kind === undefined || parent === undefined)
      fail('PORTABLE_PRODUCT_SOURCE_REQUIRED_DOMAIN_MISSING');
    const bindingKind = parseSourceBindingKind(kind);
    const rawVault = vaultLocator.get(rawId);
    sources.push({
      sourceId: parseSourceId(rawId),
      targetKind: 'DIRECTORY',
      bindingKind,
      parentSourceId: parent === null ? null : parseSourceId(parent),
      ...(rawVault === undefined ? {} : { vaultLocator: parseRelativeLocatorScopeKey(rawVault) }),
    });
  }

  const items: ProductLogicalItem[] = [];
  for (const [rawId, rawLocation] of itemLocation.entries()) {
    if (!rawLocation || typeof rawLocation !== 'object' || Array.isArray(rawLocation))
      fail('PORTABLE_PRODUCT_ITEM_LOCATION_INVALID');
    const record = rawLocation as Record<string, unknown>;
    if (Object.keys(record).some((key) => !['sourceId', 'relativeLocatorKey'].includes(key)))
      fail('PORTABLE_PRODUCT_ITEM_LOCATION_INVALID');
    items.push({
      itemId: parseItemId(rawId),
      sourceId: parseSourceId(record.sourceId),
      relativeLocatorKey: parseRelativeLocatorKey(record.relativeLocatorKey),
    });
  }

  const spaces: ProductContentSpace[] = [];
  const spaceCreationOrders = new Map<ContentSpaceId, number>();
  for (const [rawId, rawSpace] of spacesMap.entries()) {
    if (!rawSpace || typeof rawSpace !== 'object' || Array.isArray(rawSpace))
      fail('PORTABLE_CONTENT_SPACE_INVALID');
    const record = rawSpace as Record<string, unknown>;
    if (
      typeof record.name !== 'string' ||
      (record.logoRef !== undefined && typeof record.logoRef !== 'string')
    )
      fail('PORTABLE_CONTENT_SPACE_INVALID');
    const spaceId = parseContentSpaceId(rawId);
    if (
      record.creationOrder !== undefined &&
      (!Number.isSafeInteger(record.creationOrder) || (record.creationOrder as number) < 1)
    )
      fail('PORTABLE_CONTENT_SPACE_CREATION_ORDER_INVALID');
    spaces.push({
      spaceId,
      name: normalizeSpaceName(record.name).displayName,
      ...(record.logoRef === undefined ? {} : { logoRef: record.logoRef }),
    });
    if (record.creationOrder !== undefined)
      spaceCreationOrders.set(spaceId, record.creationOrder as number);
  }
  spaces.sort((left, right) => {
    const leftOrder = spaceCreationOrders.get(left.spaceId);
    const rightOrder = spaceCreationOrders.get(right.spaceId);
    if (leftOrder === undefined || rightOrder === undefined) {
      if (leftOrder === rightOrder) return 0;
      return leftOrder === undefined ? -1 : 1;
    }
    return leftOrder - rightOrder || left.spaceId.localeCompare(right.spaceId);
  });
  const mounts = [...mountsMap.keys()].map(parseMountKey);
  const exclusions = [...exclusionsMap.keys()].map(parseExclusionKey);
  return validatePortableProductSourceV2Snapshot({
    schemaVersion: 2,
    sources,
    items,
    spaces,
    mounts,
    exclusions,
  });
}

function readV3Meta(document: YjsDocument): PortableProductSourceV3Meta | undefined {
  const meta = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.meta);
  if (entries(meta).length === 0) return undefined;
  if (
    meta.get('schemaVersion') !== 3 ||
    meta.get('seedKind') !== 'FULL' ||
    meta.get('migratedFromSchemaVersion') !== 2 ||
    (meta.get('productSourceSchemaVersion') !== undefined &&
      meta.get('productSourceSchemaVersion') !== 4 &&
      meta.get('productSourceSchemaVersion') !== 5 &&
      meta.get('productSourceSchemaVersion') !== 6) ||
    entries(meta).some(
      ([key]) =>
        ![
          'schemaVersion',
          'seedKind',
          'migratedFromSchemaVersion',
          'productSourceSchemaVersion',
        ].includes(key),
    )
  )
    fail('PORTABLE_PRODUCT_SOURCE_V3_META_INVALID');
  return {
    schemaVersion: 3,
    seedKind: 'FULL',
    migratedFromSchemaVersion: 2,
    ...(meta.get('productSourceSchemaVersion') === 4 ||
    meta.get('productSourceSchemaVersion') === 5 ||
    meta.get('productSourceSchemaVersion') === 6
      ? { productSourceSchemaVersion: meta.get('productSourceSchemaVersion') as 4 | 5 | 6 }
      : {}),
  };
}

function parseRetirementKey(raw: string): readonly unknown[] {
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    fail('PORTABLE_RETIREMENT_IDENTITY_INVALID');
  }
  if (!Array.isArray(value)) fail('PORTABLE_RETIREMENT_IDENTITY_INVALID');
  return value;
}

function relationSemanticKey(mount: ProductSpaceMount): string {
  return JSON.stringify([mount.spaceId, mount.sourceId, mount.relativeScopeKey]);
}

function readDocumentSpaces(
  document: YjsDocument,
  retiredSpaces?: ReadonlySet<ContentSpaceId>,
): ProductContentSpace[] {
  const spaces: ProductContentSpace[] = [];
  const orders = new Map<ContentSpaceId, number>();
  const retired = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.retiredIdentities);
  for (const [rawId, rawSpace] of yjsMap<unknown>(
    document,
    PORTABLE_PRODUCT_SOURCE_MAPS.contentSpaces,
  ).entries()) {
    const spaceId = parseContentSpaceId(rawId);
    if (
      retiredSpaces
        ? retiredSpaces.has(spaceId)
        : retired.get(retirementKey('SPACE', spaceId)) === 1
    )
      continue;
    if (!rawSpace || typeof rawSpace !== 'object' || Array.isArray(rawSpace))
      fail('PORTABLE_CONTENT_SPACE_INVALID');
    const record = rawSpace as Record<string, unknown>;
    if (
      typeof record.name !== 'string' ||
      (record.logoRef !== undefined && typeof record.logoRef !== 'string')
    )
      fail('PORTABLE_CONTENT_SPACE_INVALID');
    spaces.push({
      spaceId,
      name: normalizeSpaceName(record.name).displayName,
      ...(record.logoRef === undefined ? {} : { logoRef: record.logoRef }),
    });
    if (Number.isSafeInteger(record.creationOrder) && (record.creationOrder as number) > 0)
      orders.set(spaceId, record.creationOrder as number);
  }
  return spaces.toSorted(
    (left, right) =>
      (orders.get(left.spaceId) ?? 0) - (orders.get(right.spaceId) ?? 0) ||
      left.spaceId.localeCompare(right.spaceId),
  );
}

function readDocumentSources(
  document: YjsDocument,
  schemaVersion: number,
  retiredSources?: ReadonlySet<SourceId>,
): ProductPhysicalSource[] {
  const retired = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.retiredIdentities);
  const isRetired = (id: SourceId) =>
    retiredSources ? retiredSources.has(id) : retired.get(retirementKey('SOURCE', id)) === 1;
  const sourceCore = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_MAPS.sourceCore);
  const topology = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_MAPS.sourceParentTopology);
  const vaultLocator = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_MAPS.sourceVaultLocator);
  const sources: ProductPhysicalSource[] = [];
  for (const rawId of new Set([...sourceCore.keys(), ...topology.keys(), ...vaultLocator.keys()])) {
    const sourceId = parseSourceId(rawId);
    if (isRetired(sourceId)) continue;
    const kind = sourceCore.get(rawId);
    const parent = topology.get(rawId);
    if (kind === undefined || parent === undefined)
      fail('PORTABLE_PRODUCT_SOURCE_REQUIRED_DOMAIN_MISSING');
    const core =
      schemaVersion >= 4
        ? (kind as {
            readonly bindingKind: unknown;
            readonly targetKind: unknown;
            readonly externalLocator?: string;
          })
        : { bindingKind: kind, targetKind: 'DIRECTORY' };
    if (!core || typeof core !== 'object' || Array.isArray(core))
      fail('PORTABLE_PRODUCT_SOURCE_CORE_INVALID');
    if (
      Object.keys(core).some(
        (key) => key !== 'bindingKind' && key !== 'targetKind' && key !== 'externalLocator',
      )
    )
      fail('PORTABLE_PRODUCT_SOURCE_CORE_INVALID');
    const bindingKind = parseSourceBindingKind(core.bindingKind);
    const targetKind = parseProductSourceTargetKind(core.targetKind);
    const rawVault = vaultLocator.get(rawId);
    const parentSourceId = parent === null ? null : parseSourceId(parent);
    sources.push({
      sourceId,
      targetKind,
      bindingKind,
      parentSourceId: parentSourceId !== null && isRetired(parentSourceId) ? null : parentSourceId,
      ...(rawVault === undefined ? {} : { vaultLocator: parseRelativeLocatorScopeKey(rawVault) }),
      ...('externalLocator' in core && core.externalLocator !== undefined
        ? { externalLocator: core.externalLocator }
        : {}),
    });
  }
  return sources;
}

function readDocumentItems(
  document: YjsDocument,
  sourceSet: ReadonlySet<SourceId>,
  retiredItems?: ReadonlySet<ItemId>,
  selectedIds?: ReadonlySet<ItemId>,
): ProductLogicalItem[] {
  const retired = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.retiredIdentities);
  const itemLocation = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_MAPS.itemLocation);
  const selectedEntries = selectedIds
    ? [...selectedIds].flatMap((id): [string, unknown][] => {
        const value = itemLocation.get(id);
        return value === undefined ? [] : [[id, value]];
      })
    : itemLocation.entries();
  const items: ProductLogicalItem[] = [];
  for (const [rawId, rawLocation] of selectedEntries) {
    const itemId = parseItemId(rawId);
    if (retiredItems ? retiredItems.has(itemId) : retired.get(retirementKey('ITEM', itemId)) === 1)
      continue;
    if (!rawLocation || typeof rawLocation !== 'object' || Array.isArray(rawLocation))
      fail('PORTABLE_PRODUCT_ITEM_LOCATION_INVALID');
    const record = rawLocation as Record<string, unknown>;
    const sourceId = parseSourceId(record.sourceId);
    if (!sourceSet.has(sourceId)) continue;
    items.push({
      itemId,
      sourceId,
      relativeLocatorKey: parseRelativeLocatorKey(record.relativeLocatorKey),
    });
  }
  return items;
}

function readDocumentFields(
  document: YjsDocument,
  sources: readonly ProductPhysicalSource[],
  items: readonly ProductLogicalItem[],
  keys?: ReadonlySet<string>,
): AuthoredFileField[] {
  const sourceIds = new Set(
    sources
      .filter((source) => source.targetKind === 'DIRECTORY')
      .map((source) => source.sourceId as string),
  );
  const itemIds = new Set(items.map((item) => item.itemId as string));
  const fields = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_MAPS.authoredFileFields);
  const fieldEntries = keys
    ? [...keys].filter((key) => fields.has(key)).map((key) => [key, fields.get(key)] as const)
    : fields.entries();
  const result: AuthoredFileField[] = [];
  for (const [key, value] of fieldEntries) {
    const field = parseAuthoredFileField({ ...parseFileFieldKey(key), value });
    if (
      field.target.kind === 'ITEM'
        ? itemIds.has(field.target.itemId)
        : sourceIds.has(field.target.sourceId)
    )
      result.push(field);
  }
  return result.toSorted(compareAuthoredFileFields);
}

function readLocalMutationSnapshot(
  document: YjsDocument,
  scope: ReturnType<typeof productSourceDomainReadScope>,
  committed: ProductSourceDomainSnapshot,
  operations: readonly ProductSourceDomainOperation[],
): ProductSourceDomainSnapshot {
  if (scope === 'ITEM_REGISTRATION' || scope === 'FILE_FIELDS') {
    const sources = readDocumentSources(
      document,
      readV3Meta(document)?.productSourceSchemaVersion ?? 3,
    );
    const itemIds = new Set([
      ...committed.items.map((item) => item.itemId),
      ...operations.flatMap((operation) =>
        operation.kind === 'REGISTER_ITEM' ? [operation.itemId] : [],
      ),
    ]);
    const items = readDocumentItems(
      document,
      new Set(sources.map((source) => source.sourceId)),
      undefined,
      itemIds,
    );
    return validateProductSourceDomainSnapshot({
      schemaVersion: 6,
      sources,
      items,
      spaces: [],
      mounts: [],
      exclusions: [],
      relatedItemPairs: [],
      authoredFileFields:
        scope === 'FILE_FIELDS'
          ? readDocumentFields(
              document,
              sources,
              items,
              new Set(
                operations.flatMap((operation) =>
                  operation.kind === 'PATCH_FILE_FIELDS'
                    ? Object.keys(operation.fields).map((field) =>
                        fileFieldKey(operation.target, field),
                      )
                    : [],
                ),
              ),
            )
          : [],
    });
  }
  return scope === 'FULL'
    ? readPortableProductSourceSnapshot(document)
    : validateProductSourceDomainSnapshot({
        schemaVersion: 6,
        sources: [],
        items: [],
        spaces: readDocumentSpaces(document),
        mounts: [],
        exclusions: [],
        relatedItemPairs: [],
        authoredFileFields: [],
      });
}

export function readPortableProductSourceSnapshot(
  document: YjsDocument,
): ProductSourceDomainSnapshot {
  const allowed = new Set<string>([
    ...Object.values(PORTABLE_PRODUCT_SOURCE_MAPS),
    PORTABLE_PRODUCT_SOURCE_V2_MAPS.meta,
  ]);
  const unknown = currentTopLevelNames(document).filter((name) => !allowed.has(name));
  if (unknown.length > 0)
    fail(`PORTABLE_PRODUCT_SOURCE_UNKNOWN_DOMAIN:${unknown.toSorted().join(',')}`);
  const meta = readV3Meta(document);
  if (!meta) fail('PORTABLE_PRODUCT_SOURCE_V3_META_REQUIRED');

  const retired = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.retiredIdentities);
  const retiredSpaces = new Set<ContentSpaceId>();
  const retiredSources = new Set<SourceId>();
  const retiredItems = new Set<ItemId>();
  const retiredMountGenerations = new Map<string, number>();
  const retiredExclusionGenerations = new Map<string, number>();
  for (const [raw, marker] of retired.entries()) {
    if (marker !== 1) fail('PORTABLE_RETIREMENT_IDENTITY_INVALID');
    const value = parseRetirementKey(raw);
    if (value[0] === 'SPACE' && value.length === 2)
      retiredSpaces.add(parseContentSpaceId(value[1]));
    else if (value[0] === 'SOURCE' && value.length === 2)
      retiredSources.add(parseSourceId(value[1]));
    else if (value[0] === 'ITEM' && value.length === 2) retiredItems.add(parseItemId(value[1]));
    else if (value[0] === 'MOUNT' && value.length === 5) {
      const mount = parsePortableSpaceMountV3Record({
        spaceId: value[1],
        sourceId: value[2],
        relativeScopeKey: value[3],
        generation: value[4],
        incarnationId: JSON.stringify(value.slice(1)),
      });
      retiredMountGenerations.set(
        relationSemanticKey(mount),
        Math.max(retiredMountGenerations.get(relationSemanticKey(mount)) ?? 0, mount.generation),
      );
    } else if (value[0] === 'EXCLUSION' && value.length === 4) {
      const record = parsePortableSpaceMountExclusionV3Record({
        owningMountIncarnation: value[1],
        excludedRelativeScopeKey: value[2],
        generation: value[3],
        incarnationId: JSON.stringify(value.slice(1)),
      });
      const key = JSON.stringify([record.owningMountIncarnation, record.excludedRelativeScopeKey]);
      retiredExclusionGenerations.set(
        key,
        Math.max(retiredExclusionGenerations.get(key) ?? 0, record.generation),
      );
    } else fail('PORTABLE_RETIREMENT_IDENTITY_INVALID');
  }

  const mountsMap = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_MAPS.spaceMounts);
  const exclusionsMap = yjsMap<unknown>(
    document,
    PORTABLE_PRODUCT_SOURCE_MAPS.spaceMountExclusions,
  );

  const sources = readDocumentSources(
    document,
    meta.productSourceSchemaVersion ?? 3,
    retiredSources,
  );
  const sourceSet = new Set(sources.map((source) => source.sourceId));
  const items = readDocumentItems(document, sourceSet, retiredItems);
  const spaces = readDocumentSpaces(document, retiredSpaces);
  const spaceSet = new Set(spaces.map((space) => space.spaceId));

  const activeMounts = new Map<string, PortableSpaceMountV3Record>();
  for (const [rawKey, rawValue] of mountsMap.entries()) {
    if (!rawValue || typeof rawValue !== 'object') continue;
    const mount = parsePortableSpaceMountV3Record(rawValue);
    if (rawKey !== mount.incarnationId) fail('PORTABLE_MOUNT_INCARNATION_ID_INVALID');
    const key = relationSemanticKey(mount);
    if ((activeMounts.get(key)?.generation ?? 0) < mount.generation) activeMounts.set(key, mount);
  }
  const effectiveMountRecords = [...activeMounts.entries()]
    .filter(([key, mount]) => mount.generation > (retiredMountGenerations.get(key) ?? 0))
    .map(([, mount]) => mount)
    .filter((mount) => spaceSet.has(mount.spaceId) && sourceSet.has(mount.sourceId));
  const effectiveMountIds = new Set(effectiveMountRecords.map((mount) => mount.incarnationId));

  const activeExclusions = new Map<string, PortableSpaceMountExclusionV3Record>();
  for (const [rawKey, rawValue] of exclusionsMap.entries()) {
    if (!rawValue || typeof rawValue !== 'object') continue;
    const exclusion = parsePortableSpaceMountExclusionV3Record(rawValue);
    if (rawKey !== exclusion.incarnationId) fail('PORTABLE_EXCLUSION_INCARNATION_ID_INVALID');
    const key = JSON.stringify([
      exclusion.owningMountIncarnation,
      exclusion.excludedRelativeScopeKey,
    ]);
    if ((activeExclusions.get(key)?.generation ?? 0) < exclusion.generation)
      activeExclusions.set(key, exclusion);
  }
  const mountById = new Map(effectiveMountRecords.map((mount) => [mount.incarnationId, mount]));
  const exclusions: ProductSpaceMountExclusion[] = [...activeExclusions.entries()]
    .filter(
      ([key, exclusion]) =>
        exclusion.generation > (retiredExclusionGenerations.get(key) ?? 0) &&
        effectiveMountIds.has(exclusion.owningMountIncarnation),
    )
    .map(([, exclusion]) => {
      const mount = mountById.get(exclusion.owningMountIncarnation)!;
      return {
        spaceId: mount.spaceId,
        sourceId: mount.sourceId,
        mountRelativeScopeKey: mount.relativeScopeKey,
        excludedRelativeScopeKey: exclusion.excludedRelativeScopeKey,
      };
    });
  const itemIds = new Set(items.map((item) => item.itemId));
  const relatedItemPairs: RelatedItemPair[] = [];
  for (const [raw, marker] of yjsMap<unknown>(
    document,
    PORTABLE_PRODUCT_SOURCE_MAPS.relatedItemPairs,
  ).entries()) {
    const key = parseRetirementKey(raw);
    if (key.length !== 2 || (marker !== 0 && marker !== 1)) fail('RELATED_ITEM_PAIR_INVALID');
    const pair = canonicalRelatedItemPair(key[0], key[1]);
    if (JSON.stringify([pair.leftItemId, pair.rightItemId]) !== raw)
      fail('RELATED_ITEM_PAIR_NOT_CANONICAL');
    if (marker === 1 && itemIds.has(pair.leftItemId) && itemIds.has(pair.rightItemId))
      relatedItemPairs.push(pair);
  }
  return validateProductSourceDomainSnapshot({
    schemaVersion: 6,
    authoredFileFields: readDocumentFields(document, sources, items),
    relatedItemPairs: relatedItemPairs.toSorted((a, b) =>
      a.leftItemId < b.leftItemId
        ? -1
        : a.leftItemId > b.leftItemId
          ? 1
          : a.rightItemId < b.rightItemId
            ? -1
            : 1,
    ),
    sources,
    items,
    spaces,
    mounts: effectiveMountRecords.map(({ spaceId, sourceId, relativeScopeKey }) => ({
      spaceId,
      sourceId,
      relativeScopeKey,
    })),
    exclusions,
  });
}

function retirementKey(kind: 'SPACE' | 'SOURCE' | 'ITEM', id: string): string {
  return JSON.stringify([kind, id]);
}

function activeMountRecord(
  document: YjsDocument,
  target: ProductSpaceMount,
): { readonly record?: PortableSpaceMountV3Record; readonly head: number } {
  const mounts = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.spaceMounts);
  const retired = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.retiredIdentities);
  let record: PortableSpaceMountV3Record | undefined;
  let retiredHead = 0;
  for (const value of mounts.values()) {
    if (!value || typeof value !== 'object') continue;
    const candidate = parsePortableSpaceMountV3Record(value);
    if (
      sameProductSpaceMount(candidate, target) &&
      candidate.generation > (record?.generation ?? 0)
    )
      record = candidate;
  }
  for (const raw of retired.keys()) {
    const value = parseRetirementKey(raw);
    if (value[0] !== 'MOUNT' || value.length !== 5) continue;
    const candidate = parsePortableSpaceMountV3Record({
      spaceId: value[1],
      sourceId: value[2],
      relativeScopeKey: value[3],
      generation: value[4],
      incarnationId: JSON.stringify(value.slice(1)),
    });
    if (sameProductSpaceMount(candidate, target))
      retiredHead = Math.max(retiredHead, candidate.generation);
  }
  const head = Math.max(record?.generation ?? 0, retiredHead);
  return {
    ...(record && record.generation === head && head > retiredHead ? { record } : {}),
    head,
  };
}

function activeExclusionRecord(
  document: YjsDocument,
  owningMountIncarnation: string,
  excludedRelativeScopeKey: ProductSpaceMountExclusion['excludedRelativeScopeKey'],
): { readonly record?: PortableSpaceMountExclusionV3Record; readonly head: number } {
  const exclusions = yjsMap<unknown>(
    document,
    PORTABLE_PRODUCT_SOURCE_V3_MAPS.spaceMountExclusions,
  );
  const retired = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.retiredIdentities);
  let record: PortableSpaceMountExclusionV3Record | undefined;
  let retiredHead = 0;
  for (const value of exclusions.values()) {
    if (!value || typeof value !== 'object') continue;
    const candidate = parsePortableSpaceMountExclusionV3Record(value);
    if (
      candidate.owningMountIncarnation === owningMountIncarnation &&
      candidate.excludedRelativeScopeKey === excludedRelativeScopeKey &&
      candidate.generation > (record?.generation ?? 0)
    )
      record = candidate;
  }
  for (const raw of retired.keys()) {
    const value = parseRetirementKey(raw);
    if (value[0] !== 'EXCLUSION' || value.length !== 4) continue;
    if (value[1] === owningMountIncarnation && value[2] === excludedRelativeScopeKey)
      retiredHead = Math.max(retiredHead, Number(value[3]));
  }
  const head = Math.max(record?.generation ?? 0, retiredHead);
  return {
    ...(record && record.generation === head && head > retiredHead ? { record } : {}),
    head,
  };
}

function mutateV3Document(document: YjsDocument, operation: ProductSourceDomainOperation): void {
  const sourceCore = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.sourceCore);
  const topology = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.sourceParentTopology);
  const vaultLocator = yjsMap<unknown>(
    document,
    PORTABLE_PRODUCT_SOURCE_V3_MAPS.sourceVaultLocator,
  );
  const itemLocation = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.itemLocation);
  const spaces = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.contentSpaces);
  const mounts = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.spaceMounts);
  const exclusions = yjsMap<unknown>(
    document,
    PORTABLE_PRODUCT_SOURCE_V3_MAPS.spaceMountExclusions,
  );
  const retired = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.retiredIdentities);
  const pairs = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_MAPS.relatedItemPairs);
  const removeTouchingPairs = (itemIds: ReadonlySet<string>) => {
    for (const [key, marker] of pairs.entries()) {
      const endpoints = parseRetirementKey(key);
      if (marker === 1 && endpoints.some((id) => typeof id === 'string' && itemIds.has(id)))
        pairs.set(key, 0);
    }
  };
  switch (operation.kind) {
    case 'PATCH_FILE_FIELDS': {
      const fields = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_MAPS.authoredFileFields);
      for (const [field, value] of Object.entries(operation.fields)) {
        const key = fileFieldKey(operation.target, field);
        if (value === null) fields.delete(key);
        else if (!isDeepStrictEqual(fields.get(key), value)) fields.set(key, value);
      }
      return;
    }
    case 'MOVE_DIRECTORY_FIELDS': {
      const before = readPortableProductSourceSnapshot(document);
      const after = applyProductSourceDomainOperations(before, [operation]);
      const next = new Map(
        after.authoredFileFields.map((field) => [
          fileFieldKey(field.target, field.field),
          field.value,
        ]),
      );
      const fields = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_MAPS.authoredFileFields);
      for (const field of before.authoredFileFields) {
        const key = fileFieldKey(field.target, field.field);
        if (!next.has(key)) fields.delete(key);
      }
      for (const [key, value] of next)
        if (!isDeepStrictEqual(fields.get(key), value)) fields.set(key, value);
      return;
    }
    case 'ADD_RELATED_ITEM':
    case 'REMOVE_RELATED_ITEM': {
      const key = JSON.stringify([operation.leftItemId, operation.rightItemId]);
      const value = operation.kind === 'ADD_RELATED_ITEM' ? 1 : 0;
      if ((pairs.get(key) ?? 0) !== value) pairs.set(key, value);
      return;
    }
    case 'RETIRE_ITEM':
      if (!retired.has(retirementKey('ITEM', operation.itemId)))
        retired.set(retirementKey('ITEM', operation.itemId), 1);
      removeTouchingPairs(new Set([operation.itemId]));
      return;
    case 'REGISTER_SOURCE':
      if (retired.has(retirementKey('SOURCE', operation.sourceId)))
        fail('PORTABLE_PRODUCT_SOURCE_RETIRED');
      sourceCore.set(operation.sourceId, {
        bindingKind: operation.bindingKind,
        targetKind: operation.targetKind ?? 'DIRECTORY',
        ...(operation.externalLocator === undefined
          ? {}
          : { externalLocator: operation.externalLocator }),
      });
      topology.set(operation.sourceId, operation.parentSourceId);
      if (operation.vaultLocator === undefined) vaultLocator.delete(operation.sourceId);
      else vaultLocator.set(operation.sourceId, operation.vaultLocator);
      return;
    case 'SET_SOURCE_PARENT':
      topology.set(operation.sourceId, operation.parentSourceId);
      return;
    case 'SET_VAULT_LOCATOR':
      vaultLocator.set(operation.sourceId, operation.vaultLocator);
      return;
    case 'SET_EXTERNAL_LOCATOR':
      sourceCore.set(operation.sourceId, {
        ...(sourceCore.get(operation.sourceId) as Record<string, unknown>),
        externalLocator: operation.externalLocator,
      });
      return;
    case 'RETIRE_PHYSICAL_SOURCE':
      retired.set(retirementKey('SOURCE', operation.sourceId), 1);
      removeTouchingPairs(
        new Set(
          [...itemLocation.entries()]
            .filter(
              ([, value]) => (value as { sourceId?: unknown })?.sourceId === operation.sourceId,
            )
            .map(([id]) => id),
        ),
      );
      return;
    case 'REGISTER_ITEM':
    case 'SET_ITEM_LOCATION':
      if (retired.has(retirementKey('ITEM', operation.itemId)))
        fail('PORTABLE_PRODUCT_ITEM_RETIRED');
      itemLocation.set(operation.itemId, {
        sourceId: operation.sourceId,
        relativeLocatorKey: operation.relativeLocatorKey,
      });
      return;
    case 'CREATE_SPACE': {
      if (retired.has(retirementKey('SPACE', operation.spaceId)))
        fail('PORTABLE_CONTENT_SPACE_RETIRED');
      let creationOrder = 1;
      for (const value of spaces.values()) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const current = (value as Record<string, unknown>).creationOrder;
        if (Number.isSafeInteger(current) && (current as number) >= creationOrder)
          creationOrder = (current as number) + 1;
      }
      spaces.set(operation.spaceId, {
        name: operation.name,
        creationOrder,
        ...(operation.logoRef === undefined ? {} : { logoRef: operation.logoRef }),
      });
      return;
    }
    case 'SET_SPACE_NAME': {
      const current = spaces.get(operation.spaceId) as Record<string, unknown>;
      spaces.set(operation.spaceId, { ...current, name: operation.name });
      return;
    }
    case 'SET_SPACE_PROFILE': {
      const current = spaces.get(operation.spaceId) as Record<string, unknown>;
      spaces.set(operation.spaceId, {
        name: operation.name,
        ...(current?.creationOrder === undefined ? {} : { creationOrder: current.creationOrder }),
        ...(operation.logoRef === undefined ? {} : { logoRef: operation.logoRef }),
      });
      return;
    }
    case 'DELETE_SPACE':
      retired.set(retirementKey('SPACE', operation.spaceId), 1);
      return;
    case 'ADD_SPACE_ROOT_MOUNT': {
      const target = {
        spaceId: operation.spaceId,
        sourceId: operation.sourceId,
        relativeScopeKey: operation.relativeScopeKey,
      };
      const current = activeMountRecord(document, target);
      if (current.record) return;
      const generation = current.head + 1;
      const incarnationId = createPortableSpaceMountIncarnationId({ ...target, generation });
      mounts.set(incarnationId, { ...target, generation, incarnationId });
      return;
    }
    case 'REMOVE_SPACE_ROOT_MOUNT': {
      const current = activeMountRecord(document, {
        spaceId: operation.spaceId,
        sourceId: operation.sourceId,
        relativeScopeKey: operation.relativeScopeKey,
      });
      if (current.record)
        retired.set(
          JSON.stringify([
            'MOUNT',
            operation.spaceId,
            operation.sourceId,
            operation.relativeScopeKey,
            current.record.generation,
          ]),
          1,
        );
      return;
    }
    case 'ADD_SPACE_MOUNT_EXCLUSION': {
      const owner = activeMountRecord(document, {
        spaceId: operation.spaceId,
        sourceId: operation.sourceId,
        relativeScopeKey: operation.mountRelativeScopeKey,
      }).record;
      if (!owner) fail('SPACE_MOUNT_EXCLUSION_OWNER_NOT_FOUND');
      const current = activeExclusionRecord(
        document,
        owner.incarnationId,
        operation.excludedRelativeScopeKey,
      );
      if (current.record) return;
      const generation = current.head + 1;
      const incarnationId = createPortableSpaceMountExclusionIncarnationId({
        owningMountIncarnation: owner.incarnationId,
        excludedRelativeScopeKey: operation.excludedRelativeScopeKey,
        generation,
      });
      exclusions.set(incarnationId, {
        owningMountIncarnation: owner.incarnationId,
        excludedRelativeScopeKey: operation.excludedRelativeScopeKey,
        generation,
        incarnationId,
      });
      return;
    }
    case 'REMOVE_SPACE_MOUNT_EXCLUSION': {
      const owner = activeMountRecord(document, {
        spaceId: operation.spaceId,
        sourceId: operation.sourceId,
        relativeScopeKey: operation.mountRelativeScopeKey,
      }).record;
      if (!owner) return;
      const current = activeExclusionRecord(
        document,
        owner.incarnationId,
        operation.excludedRelativeScopeKey,
      );
      if (current.record)
        retired.set(
          JSON.stringify([
            'EXCLUSION',
            owner.incarnationId,
            operation.excludedRelativeScopeKey,
            current.record.generation,
          ]),
          1,
        );
      return;
    }
  }
  operation satisfies never;
  fail('PRODUCT_SOURCE_OPERATION_UNSUPPORTED');
}

function buildDocument(
  artifacts: readonly PortableProductSourceArtifact[],
  version: 1 | 2,
): YjsDocument {
  const document = createYjsDocument();
  try {
    for (const artifact of artifacts)
      if (artifact.version === version) applyYjsUpdate(document, artifact.bytes);
    return document;
  } catch (cause) {
    document.destroy();
    throw cause;
  }
}

function legacyFingerprint(artifacts: readonly PortableProductSourceArtifact[]): string {
  const identities = [
    ...new Set(
      artifacts
        .filter((artifact) => artifact.version === 1)
        .map((artifact) => `${artifact.writerId}/${artifact.hash}`),
    ),
  ].toSorted();
  return createHash('sha256').update(identities.join('\n')).digest('hex');
}

function assertLegacyFence(
  meta: PortableProductSourceV2Meta,
  artifacts: readonly PortableProductSourceArtifact[],
): void {
  if (meta.legacyArtifactSetFingerprint !== legacyFingerprint(artifacts))
    fail('PORTABLE_LEGACY_WRITER_AFTER_V2_CUTOVER');
}

function legacyCoveredBySameSpaceAncestor(
  source: LegacyPortableProductSource,
  byId: Map<SourceId, LegacyPortableProductSource>,
): boolean {
  return productSourceAncestors(source, byId).some(
    (parent) => parent.contentSpaceId === source.contentSpaceId,
  );
}

function migrationDocument(legacy: LegacySnapshot, fingerprint: string): YjsDocument {
  const document = createYjsDocument();
  try {
    const meta = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS.meta);
    const sourceCore = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS.sourceCore);
    const topology = yjsMap<unknown>(
      document,
      PORTABLE_PRODUCT_SOURCE_V2_MAPS.sourceParentTopology,
    );
    const vaultLocator = yjsMap<unknown>(
      document,
      PORTABLE_PRODUCT_SOURCE_V2_MAPS.sourceVaultLocator,
    );
    const itemLocation = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS.itemLocation);
    const spaces = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS.contentSpaces);
    const mounts = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V2_MAPS.spaceMounts);
    meta.set('schemaVersion', 2);
    meta.set('migratedFromSchemaVersion', 1);
    meta.set('legacyArtifactSetFingerprint', fingerprint);
    meta.set('cutoverId', globalThis.crypto.randomUUID());
    const spaceIds = [...new Set(legacy.sources.map((source) => source.contentSpaceId))].toSorted();
    spaceIds.forEach((spaceId, index) =>
      spaces.set(spaceId, { name: index === 0 ? '1KU Library' : `1KU Library ${index + 1}` }),
    );
    const byId = new Map(legacy.sources.map((source) => [source.sourceId, source]));
    for (const source of legacy.sources) {
      sourceCore.set(source.sourceId, source.bindingKind);
      topology.set(source.sourceId, source.parentSourceId);
      if (source.vaultLocator !== undefined) vaultLocator.set(source.sourceId, source.vaultLocator);
      if (!legacyCoveredBySameSpaceAncestor(source, byId))
        mounts.set(mountKey(source.contentSpaceId, source.sourceId, ''), 1);
    }
    for (const item of legacy.items)
      itemLocation.set(item.itemId, {
        sourceId: item.sourceId,
        relativeLocatorKey: item.relativeLocatorKey,
      });
    return document;
  } catch (cause) {
    document.destroy();
    throw cause;
  }
}

function seedLegacyRelationsAtGenerationOne(document: YjsDocument): void {
  const mounts = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.spaceMounts);
  const exclusions = yjsMap<unknown>(
    document,
    PORTABLE_PRODUCT_SOURCE_V3_MAPS.spaceMountExclusions,
  );
  for (const rawKey of mounts.keys()) {
    const rawValue = mounts.get(rawKey);
    if (rawValue && typeof rawValue === 'object') continue;
    const legacy = parseMountKey(rawKey);
    const generation = 1;
    const incarnationId = createPortableSpaceMountIncarnationId({ ...legacy, generation });
    mounts.set(incarnationId, { ...legacy, generation, incarnationId });
  }
  for (const rawKey of exclusions.keys()) {
    const rawValue = exclusions.get(rawKey);
    if (rawValue && typeof rawValue === 'object') continue;
    const legacy = parseExclusionKey(rawKey);
    const owningMountIncarnation = createPortableSpaceMountIncarnationId({
      spaceId: legacy.spaceId,
      sourceId: legacy.sourceId,
      relativeScopeKey: legacy.mountRelativeScopeKey,
      generation: 1,
    });
    const generation = 1;
    const incarnationId = createPortableSpaceMountExclusionIncarnationId({
      owningMountIncarnation,
      excludedRelativeScopeKey: legacy.excludedRelativeScopeKey,
      generation,
    });
    exclusions.set(incarnationId, {
      owningMountIncarnation,
      excludedRelativeScopeKey: legacy.excludedRelativeScopeKey,
      generation,
      incarnationId,
    });
  }
}

function authorV3Meta(document: YjsDocument): void {
  const meta = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.meta);
  meta.set('schemaVersion', 3);
  meta.set('seedKind', 'FULL');
  meta.set('migratedFromSchemaVersion', 2);
}

function vectorBytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength && left.every((value, index) => value === right[index])
  );
}

function rangesCover(
  base: ReadonlyMap<number, number>,
  spans: ReadonlyMap<number, readonly { readonly from: number; readonly to: number }[]>,
  client: number,
  from: number,
  to: number,
): boolean {
  const baseClock = base.get(client) ?? 0;
  let coveredThrough = from < baseClock ? Math.min(to, baseClock) : from;
  for (const span of spans.get(client) ?? []) {
    if (span.to <= coveredThrough) continue;
    if (span.from > coveredThrough) return false;
    coveredThrough = Math.max(coveredThrough, span.to);
    if (coveredThrough >= to) return true;
  }
  return coveredThrough >= to;
}

function assertFullEnvelope(raw: Uint8Array, postBytes: Uint8Array): void {
  if (postBytes.byteLength === 0) fail('PORTABLE_V3_FULL_POST_STATE_VECTOR_REQUIRED');
  const closure = inspectYjsRawUpdateClosure(raw);
  const post = decodeYjsStateVector(postBytes);
  if (!closure.contiguous || closure.hasSkip) fail('PORTABLE_V3_FULL_CAUSAL_CLOSURE_INVALID');
  for (const [client, clock] of post) {
    const spans = closure.spans.get(client) ?? [];
    if (clock === 0 || spans.length !== 1 || spans[0]!.from !== 0 || spans[0]!.to !== clock)
      fail('PORTABLE_V3_FULL_CAUSAL_CLOSURE_INVALID');
  }
  for (const [client, spans] of closure.spans)
    if (!post.has(client) || spans.length !== 1 || spans[0]!.to !== post.get(client))
      fail('PORTABLE_V3_FULL_CAUSAL_CLOSURE_INVALID');
  for (const [client, ranges] of closure.deleteRanges)
    for (const range of ranges)
      if (!rangesCover(new Map(), closure.spans, client, range.from, range.to))
        fail('PORTABLE_V3_FULL_DELETESET_CLOSURE_INVALID');
  const fresh = createYjsDocument();
  try {
    applyYjsUpdate(fresh, raw);
    if (!vectorBytesEqual(encodeYjsStateVector(fresh), postBytes))
      fail('PORTABLE_V3_FULL_STATE_VECTOR_MISMATCH');
    readPortableProductSourceSnapshot(fresh);
  } finally {
    fresh.destroy();
  }
}

function applyDeltaEnvelope(
  document: YjsDocument,
  raw: Uint8Array,
  baseBytes: Uint8Array,
): boolean {
  const base = decodeYjsStateVector(baseBytes);
  const current = decodeYjsStateVector(encodeYjsStateVector(document));
  if (compareYjsStateVectorRelation(current, base) === 'MISSING') return false;
  const closure = inspectYjsRawUpdateClosure(raw);
  if (!closure.contiguous || closure.hasSkip) fail('PORTABLE_V3_DELTA_CAUSAL_CLOSURE_INVALID');
  for (const [client, spans] of closure.spans) {
    if (spans.length !== 1 || spans[0]!.from !== (base.get(client) ?? 0))
      fail('PORTABLE_V3_DELTA_CAUSAL_CLOSURE_INVALID');
  }
  for (const [client, ranges] of closure.deleteRanges)
    for (const range of ranges)
      if (!rangesCover(base, closure.spans, client, range.from, range.to))
        fail('PORTABLE_V3_DELTA_DELETESET_CLOSURE_INVALID');
  applyYjsUpdate(document, raw);
  const after = decodeYjsStateVector(encodeYjsStateVector(document));
  for (const [client, spans] of closure.spans)
    if ((after.get(client) ?? 0) < spans[spans.length - 1]!.to)
      fail('PORTABLE_V3_DELTA_INTEGRATION_FAILED');
  return true;
}

function readReauthorEvidenceKey(raw: Uint8Array): string | null {
  const standalone = createYjsDocument();
  try {
    applyYjsUpdate(standalone, raw);
    const meta = readV2Meta(standalone);
    if (!meta || meta.legacyArtifactSetFingerprint === legacyFingerprint([])) return null;
    return `${meta.legacyArtifactSetFingerprint}:${meta.cutoverId}`;
  } finally {
    standalone.destroy();
  }
}

function readEnvelopeReauthorEvidenceKey(
  envelope: ReturnType<typeof decodePortableProductSourceV3ArtifactEnvelope>,
): string | null {
  const rawKey = readReauthorEvidenceKey(envelope.rawUpdate);
  const declaredKey = envelope.reauthorEvidence
    ? `${envelope.reauthorEvidence.legacyArtifactSetFingerprint}:${envelope.reauthorEvidence.cutoverId}`
    : null;
  if (declaredKey && (rawKey ? rawKey !== declaredKey : envelope.baseStateVector.byteLength === 0))
    fail('PORTABLE_V3_REAUTHOR_EVIDENCE_MISMATCH');
  return declaredKey ?? rawKey;
}

function assertReauthorEvidenceKeys(keys: readonly (string | null)[]): string | null {
  const distinct = new Set(keys.filter((key) => key !== null));
  if (distinct.size > 1) fail('PORTABLE_V3_REAUTHOR_HISTORY_INCOMPATIBLE');
  return distinct.values().next().value ?? null;
}

function assertReauthorCompatibility(rawUpdates: readonly Uint8Array[]): string | null {
  return assertReauthorEvidenceKeys(rawUpdates.map(readReauthorEvidenceKey));
}

function assertEnvelopeReauthorCompatibility(
  envelopes: readonly ReturnType<typeof decodePortableProductSourceV3ArtifactEnvelope>[],
): string | null {
  return assertReauthorEvidenceKeys(envelopes.map(readEnvelopeReauthorEvidenceKey));
}

function admitV3Artifacts(
  artifacts: readonly PortableProductSourceArtifact[],
  transportEpoch: 3 | 4 = 3,
): YjsDocument {
  const envelopes = artifacts
    .filter((artifact) => artifact.version === transportEpoch)
    .map((artifact) => {
      const envelope = decodePortableProductSourceV3ArtifactEnvelope(
        artifact.bytes,
        transportEpoch,
      );
      return {
        artifact,
        envelope,
        kind: envelope.baseStateVector.byteLength === 0 ? ('FULL' as const) : ('DELTA' as const),
      };
    })
    .map((entry) => {
      const { envelope } = entry;
      if (entry.kind === 'FULL') {
        if (envelope.postStateVector.byteLength === 0)
          fail('PORTABLE_V3_FULL_POST_STATE_VECTOR_REQUIRED');
      } else {
        if (envelope.postStateVector.byteLength > 0) fail('PORTABLE_V3_ENVELOPE_PROTOCOL_INVALID');
        if (decodeYjsStateVector(envelope.baseStateVector).size === 0)
          fail('PORTABLE_V3_DELTA_BASE_STATE_VECTOR_REQUIRED');
        const standalone = createYjsDocument();
        try {
          applyYjsUpdate(standalone, envelope.rawUpdate);
          if (readV3Meta(standalone)) fail('PORTABLE_V3_DELTA_META_WRITE_FORBIDDEN');
        } finally {
          standalone.destroy();
        }
      }
      return entry;
    });
  const full = envelopes.filter(({ kind }) => kind === 'FULL');
  if (full.length === 0) fail('PORTABLE_V3_INCOMPLETE_FULL_REQUIRED');
  const document = createYjsDocument();
  try {
    for (const { envelope } of full) {
      assertFullEnvelope(envelope.rawUpdate, envelope.postStateVector);
      applyYjsUpdate(document, envelope.rawUpdate);
    }
    let pending = envelopes.filter(({ kind }) => kind === 'DELTA');
    while (pending.length > 0) {
      const next = pending.filter(
        ({ envelope }) =>
          !applyDeltaEnvelope(document, envelope.rawUpdate, envelope.baseStateVector),
      );
      if (next.length === pending.length) fail('PORTABLE_V3_INCOMPLETE_DELTA_BASE');
      pending = next;
    }
    assertEnvelopeReauthorCompatibility(envelopes.map(({ envelope }) => envelope));
    readPortableProductSourceSnapshot(document);
    return document;
  } catch (cause) {
    document.destroy();
    throw cause;
  }
}

export function assertC01Observation(
  batch: PortableUpdateObservationBatch,
  legacyMayBeTruth: boolean,
  epoch: 3 | 4 = 3,
): void {
  const failure = batch.failures.find(
    (value) => value.epoch === 'FUTURE_UNKNOWN' || value.epoch === epoch || legacyMayBeTruth,
  );
  if (failure)
    fail(`PORTABLE_UPDATE_OBSERVATION_FAILED:${failure.origin}:${failure.epoch}:${failure.code}`);
}

function legacyMigrationInput(
  artifacts: readonly PortableProductSourceArtifact[],
  observedV1FenceEvidence: readonly PortableProductSourceArtifact[] = artifacts,
): YjsDocument {
  const v2 = artifacts.filter((artifact) => artifact.version === 2);
  if (v2.length > 0) {
    assertReauthorCompatibility(v2.map((artifact) => artifact.bytes));
    const document = buildDocument(artifacts, 2);
    try {
      const meta = readV2Meta(document);
      if (!meta) fail('PORTABLE_PRODUCT_SOURCE_V2_META_REQUIRED');
      assertLegacyFence(meta, observedV1FenceEvidence);
      readPortableProductSourceV2Snapshot(document);
      return document;
    } catch (cause) {
      document.destroy();
      throw cause;
    }
  }
  const document = buildDocument(artifacts, 1);
  try {
    const legacy = readLegacySnapshot(document);
    return migrationDocument(legacy, legacyFingerprint(artifacts));
  } finally {
    document.destroy();
  }
}

function duplicateNameRepairs(
  snapshot: ProductSourceDomainSnapshot,
): ProductSourceDomainOperation[] {
  const groups = new Map<string, ProductContentSpace[]>();
  for (const space of snapshot.spaces) {
    const key = normalizeSpaceName(space.name).comparisonKey;
    const group = groups.get(key) ?? [];
    group.push(space);
    groups.set(key, group);
  }
  const occupied = new Set(
    snapshot.spaces.map((space) => normalizeSpaceName(space.name).comparisonKey),
  );
  const repairs: ProductSourceDomainOperation[] = [];
  for (const group of [...groups.values()].filter((items) => items.length > 1)) {
    group.sort((a, b) => a.spaceId.localeCompare(b.spaceId));
    const base = normalizeSpaceName(group[0]!.name).displayName;
    for (const space of group.slice(1)) {
      occupied.delete(normalizeSpaceName(space.name).comparisonKey);
      let suffix = 2;
      let candidate = '';
      let key = '';
      do {
        candidate = `${base} ${suffix++}`;
        key = normalizeSpaceName(candidate).comparisonKey;
      } while (occupied.has(key));
      occupied.add(key);
      repairs.push({ kind: 'SET_SPACE_NAME', spaceId: space.spaceId, name: candidate });
    }
  }
  return repairs;
}

function domainComparison(snapshot: ProductSourceDomainSnapshot) {
  return {
    authoredFileFields: new Map(
      snapshot.authoredFileFields.map((field) => [
        fileFieldKey(field.target, field.field),
        field.value,
      ]),
    ),
    sources: new Map(snapshot.sources.map((source) => [source.sourceId, source])),
    items: new Map(snapshot.items.map((item) => [item.itemId, item])),
    spaces: snapshot.spaces,
    mounts: new Set(snapshot.mounts.map(relationSemanticKey)),
    exclusions: new Set(
      snapshot.exclusions.map((value) =>
        JSON.stringify([
          value.spaceId,
          value.sourceId,
          value.mountRelativeScopeKey,
          value.excludedRelativeScopeKey,
        ]),
      ),
    ),
    relatedItemPairs: new Set(
      snapshot.relatedItemPairs.map((pair) => JSON.stringify([pair.leftItemId, pair.rightItemId])),
    ),
  };
}

function readRetiredSourcesFromDocument(document: YjsDocument) {
  readPortableProductSourceSnapshot(document);
  const retired = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.retiredIdentities);
  const cores = yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_MAPS.sourceCore);
  const sources: { sourceId: SourceId; targetKind: ProductSourceTargetKind }[] = [];
  for (const raw of retired.keys()) {
    const key = parseRetirementKey(raw);
    if (key[0] !== 'SOURCE') continue;
    const sourceId = parseSourceId(key[1]);
    const core = cores.get(sourceId);
    const targetKind =
      typeof core === 'string'
        ? (parseSourceBindingKind(core), 'DIRECTORY' as const)
        : parseProductSourceTargetKind((core as { targetKind?: unknown } | undefined)?.targetKind);
    sources.push({ sourceId, targetKind });
  }
  return sources.toSorted((left, right) => left.sourceId.localeCompare(right.sourceId));
}

/** C01 reconstructs only Main-committed algebra. It never advances a live frontier before Main COMMIT. The caller owns document.destroy(). */
export function reconstructCommittedC01(state: C01RuntimeState): YjsDocument {
  assertFullEnvelope(state.checkpointUpdate, state.checkpointStateVector);
  const document = createYjsDocument();
  try {
    applyYjsUpdate(document, state.checkpointUpdate);
    let sequence = state.checkpointSequence;
    for (const delta of state.deltas) {
      if (delta.sequence !== ++sequence) fail('C01_COMMITTED_DELTA_SEQUENCE_GAP');
      applyYjsUpdate(document, delta.rawUpdate);
    }
    if (
      sequence !== state.lastDeltaSequence ||
      !vectorBytesEqual(encodeYjsStateVector(document), state.frontierStateVector)
    )
      fail('C01_COMMITTED_FRONTIER_INVALID');
    readPortableProductSourceSnapshot(document);
    return document;
  } catch (cause) {
    document.destroy();
    throw cause;
  }
}

function c01OutboxArtifact(bytes: Uint8Array, kind: 'UPDATE' | 'FULL') {
  const artifactHash = createHash('sha256').update(bytes).digest('hex');
  return {
    publicationId: `${kind}:4:${artifactHash}`,
    artifactKind: kind,
    transportEpoch: 4 as const,
    artifactHash,
    artifactBytes: bytes,
  };
}

/** Existing Yjs domain semantics; staging has no I/O, publication, or durable side effects. */
export function stageCommittedC01Mutation(
  state: C01RuntimeState,
  committed: ProductSourceDomainSnapshot,
  operations: readonly ProductSourceDomainOperation[],
  publicationKind: 'UPDATE' | 'FULL' = 'UPDATE',
): Extract<KnowledgeMutationRequest['c01'], { mode: 'LOCAL' | 'REMOTE' }> {
  const document = reconstructCommittedC01(state);
  try {
    return stageLocalDocument(document, state, committed, operations, publicationKind);
  } finally {
    document.destroy();
  }
}

function stageLocalDocument(
  document: YjsDocument,
  state: Pick<C01RuntimeState, 'lastDeltaSequence' | 'frontierStateVector'>,
  committed: ProductSourceDomainSnapshot,
  operations: readonly ProductSourceDomainOperation[],
  publicationKind: 'UPDATE' | 'FULL',
  scope: ReturnType<typeof productSourceDomainReadScope> = 'FULL',
): Extract<KnowledgeMutationRequest['c01'], { mode: 'LOCAL' | 'REMOTE' }> {
  if (
    !isDeepStrictEqual(
      domainComparison(committed),
      domainComparison(readLocalMutationSnapshot(document, scope, committed, operations)),
    )
  )
    fail('C01_MAIN_DOMAIN_DIVERGED');
  const admittedOperations = operations.map(parseProductSourceDomainOperation);
  const expected = applyProductSourceDomainOperations(committed, admittedOperations);
  transactYjsDocument(document, () => {
    for (const operation of admittedOperations) mutateV3Document(document, operation);
  });
  const actual = readLocalMutationSnapshot(document, scope, expected, admittedOperations);
  if (!isDeepStrictEqual(domainComparison(expected), domainComparison(actual)))
    fail('C01_DOMAIN_OPERATION_DIVERGED');
  const rawUpdate = encodeYjsDelta(document, state.frontierStateVector);
  // Delete-only updates may leave the state vector equal: they still require an atomic Main delta/outbox.
  const bytes = encodePortableProductSourceV3ArtifactEnvelope(
    {
      baseStateVector: publicationKind === 'FULL' ? new Uint8Array() : state.frontierStateVector,
      postStateVector:
        publicationKind === 'FULL' ? encodeYjsStateVector(document) : new Uint8Array(),
      rawUpdate: publicationKind === 'FULL' ? encodeYjsState(document) : rawUpdate,
    },
    4,
  );
  return {
    mode: 'LOCAL',
    baseCommitSequence: state.lastDeltaSequence,
    baseStateVector: state.frontierStateVector,
    postStateVector: encodeYjsStateVector(document),
    rawUpdate,
    exactOutboxArtifacts: [c01OutboxArtifact(bytes, publicationKind)],
  };
}

/** One-time legacy input or qualified new-device FULL; ordinary business reads never call this. */
export function stageC01Activation(
  artifacts: readonly PortableProductSourceArtifact[],
  writerId: string,
  seedOperations: readonly ProductSourceDomainOperation[] = [],
): Extract<KnowledgeMutationRequest['c01'], { mode: 'LOCAL' | 'REMOTE' }> {
  const epoch = artifacts.some((artifact) => artifact.version === 4) ? 4 : 3;
  const current = artifacts.filter((artifact) => artifact.version === epoch);
  const document = current.length
    ? admitV3Artifacts(current, epoch)
    : legacyMigrationInput(artifacts);
  try {
    if (!current.length)
      transactYjsDocument(document, () => {
        seedLegacyRelationsAtGenerationOne(document);
        authorV3Meta(document);
      });
    if (epoch === 4 && readV3Meta(document)?.productSourceSchemaVersion !== 6)
      fail('C01_EPOCH4_DOMAIN_SCHEMA_INVALID');
    if ((readV3Meta(document)?.productSourceSchemaVersion ?? 3) < 4) {
      const sources = readPortableProductSourceSnapshot(document).sources;
      transactYjsDocument(document, () => {
        for (const source of sources)
          yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.sourceCore).set(
            source.sourceId,
            {
              bindingKind: source.bindingKind,
              targetKind: 'DIRECTORY',
            },
          );
      });
    }
    transactYjsDocument(document, () => {
      yjsMap<unknown>(document, PORTABLE_PRODUCT_SOURCE_V3_MAPS.meta).set(
        'productSourceSchemaVersion',
        6,
      );
      for (const operation of duplicateNameRepairs(readPortableProductSourceSnapshot(document)))
        mutateV3Document(document, operation);
      const snapshot = readPortableProductSourceSnapshot(document);
      applyProductSourceDomainOperations(snapshot, seedOperations);
      for (const operation of seedOperations) mutateV3Document(document, operation);
    });
    const rawUpdate = encodeYjsState(document);
    const postStateVector = encodeYjsStateVector(document);
    const bytes = encodePortableProductSourceV3ArtifactEnvelope(
      {
        baseStateVector: new Uint8Array(),
        postStateVector,
        rawUpdate,
      },
      4,
    );
    return {
      mode: 'LOCAL',
      baseCommitSequence: null,
      baseStateVector: new Uint8Array(),
      postStateVector,
      rawUpdate,
      exactOutboxArtifacts: [c01OutboxArtifact(bytes, 'FULL')],
      initialize: {
        writerId,
        checkpointUpdate: rawUpdate,
        snapshot: readPortableProductSourceSnapshot(document),
        retiredSources: readRetiredSourcesFromDocument(document),
      },
    };
  } finally {
    document.destroy();
  }
}

/** Remote artifacts are fully admitted in a staged Doc; acceptance is the subsequent Main transaction. */
export function stageRemoteCommittedC01(
  state: C01RuntimeState,
  artifacts: readonly PortableProductSourceArtifact[],
): KnowledgeMutationRequest['c01'] {
  const committed = reconstructCommittedC01(state);
  try {
    const localFull = encodePortableProductSourceV3ArtifactEnvelope(
      {
        baseStateVector: new Uint8Array(),
        postStateVector: state.frontierStateVector,
        rawUpdate: encodeYjsState(committed),
      },
      4,
    );
    const document = admitV3Artifacts(
      [
        {
          version: 4,
          writerId: state.writerId,
          hash: createHash('sha256').update(localFull).digest('hex'),
          bytes: localFull,
        },
        ...artifacts.filter((artifact) => artifact.version === 4),
      ],
      4,
    );
    try {
      if (readV3Meta(document)?.productSourceSchemaVersion !== 6)
        fail('C01_EPOCH4_DOMAIN_SCHEMA_INVALID');
      const repairs = duplicateNameRepairs(readPortableProductSourceSnapshot(document));
      transactYjsDocument(document, () => {
        for (const operation of repairs) mutateV3Document(document, operation);
      });
      if (vectorBytesEqual(encodeYjsState(document), encodeYjsState(committed)))
        return { mode: 'NONE' };
      const rawUpdate = encodeYjsDelta(document, state.frontierStateVector);
      return {
        mode: 'REMOTE',
        baseCommitSequence: state.lastDeltaSequence,
        baseStateVector: state.frontierStateVector,
        postStateVector: encodeYjsStateVector(document),
        rawUpdate,
        exactOutboxArtifacts: repairs.length
          ? [
              c01OutboxArtifact(
                encodePortableProductSourceV3ArtifactEnvelope(
                  {
                    baseStateVector: state.frontierStateVector,
                    postStateVector: new Uint8Array(),
                    rawUpdate,
                  },
                  4,
                ),
                'UPDATE',
              ),
            ]
          : [],
        remoteSnapshot: readPortableProductSourceSnapshot(document),
        retiredSources: readRetiredSourcesFromDocument(document),
      };
    } finally {
      document.destroy();
    }
  } finally {
    committed.destroy();
  }
}

import { type LibraryId } from '@/core/knowledge/library-id';
import type { PortableArtifactReceipt } from '@/core/knowledge/product-source-contract';
import type { ProductWorkerBridge } from '../product-worker-bridge';
export interface ProductSourceC01Transport {
  readonly transportRoot?: string;
  readonly writerId: string;
  readLocalUpdateObservation(): Promise<PortableUpdateObservationBatch>;
  observeTransportUpdateArtifacts(
    known?: readonly PortableArtifactReceipt[],
  ): Promise<PortableUpdateObservationBatch>;
  readC01ActivationWitness(): Promise<boolean>;
  publishC01Artifact(
    input: Pick<C01Publication, 'artifactKind' | 'artifactHash' | 'artifactBytes'> & {
      readonly writerId: string;
    },
  ): Promise<void>;
}

/** One C01 admission path for activation and Host's missing-Main preflight; no Main I/O. */
export async function prepareC01Activation(
  transport: ProductSourceC01Transport,
  requireCurrentEpoch = false,
) {
  const witness = await transport.readC01ActivationWitness();
  if (requireCurrentEpoch && !witness) throw new Error('C01_BOOTSTRAP_WITNESS_REQUIRED');
  const observation = await transport.observeTransportUpdateArtifacts();
  assertC01Observation(observation, !witness, 4);
  if (!witness && observation.artifacts.some((artifact) => artifact.version === 4))
    throw new Error('PORTABLE_V3_INCOMPLETE_DELTA_BASE');
  const local = witness ? null : await transport.readLocalUpdateObservation();
  if (local) assertC01Observation(local, true, 4);
  const artifacts = witness
    ? observation.artifacts.filter((artifact) => artifact.version === 4)
    : [...(local?.artifacts ?? []), ...observation.artifacts];
  if (witness && artifacts.length === 0) throw new Error('PORTABLE_V3_INCOMPLETE_DELTA_BASE');
  return {
    ...stageC01Activation(artifacts, transport.writerId),
    receivedArtifacts: artifactReceipts(artifacts),
  };
}

function artifactReceipts(
  artifacts: readonly PortableProductSourceArtifact[],
): PortableArtifactReceipt[] {
  return artifacts.flatMap((artifact) =>
    artifact.version === 4 && artifact.fileStamp
      ? [
          {
            epoch: 4 as const,
            writerId: artifact.writerId,
            artifactHash: artifact.hash,
            fileStamp: artifact.fileStamp,
            isFull:
              decodePortableProductSourceV3ArtifactEnvelope(artifact.bytes, 4).baseStateVector
                .byteLength === 0,
          },
        ]
      : [],
  );
}

function activationFence(): Omit<C01Publication, 'commitSequence'> {
  const artifactHash = createHash('sha256').update(C01_V4_ACTIVATION_WITNESS_BYTES).digest('hex');
  return {
    publicationId: `EPOCH_FENCE:4:${artifactHash}`,
    artifactKind: 'EPOCH_FENCE',
    transportEpoch: 4,
    artifactHash,
    artifactBytes: C01_V4_ACTIVATION_WITNESS_BYTES,
  };
}

type C01MainContinuation = <T>(operation: () => Promise<T>) => Promise<T>;
const directC01Main: C01MainContinuation = (operation) => operation();

export class ProductSourceC01Runtime {
  private activeSyncOperations = 0;
  private disposed = false;
  private localDocument:
    | { readonly document: YjsDocument; readonly writerId: string; sequence: number }
    | undefined;
  private stagedLocal:
    | Extract<KnowledgeMutationRequest['c01'], { mode: 'LOCAL' | 'REMOTE' }>
    | undefined;

  private assertOpen(): void {
    if (this.disposed) fail('C01_RUNTIME_DISPOSED');
  }

  private async runActive<T>(operation: () => Promise<T>): Promise<T> {
    this.assertOpen();
    this.activeSyncOperations += 1;
    try {
      return await operation();
    } finally {
      this.activeSyncOperations -= 1;
    }
  }

  discardLocalMutation(): void {
    this.localDocument?.document.destroy();
    this.localDocument = undefined;
    this.stagedLocal = undefined;
  }

  confirmLocalCommit(staged: KnowledgeMutationRequest['c01'], sequence: number): void {
    if (
      staged.mode === 'NONE' ||
      !this.localDocument ||
      staged !== this.stagedLocal ||
      staged.baseCommitSequence === null ||
      sequence !== staged.baseCommitSequence + 1
    ) {
      this.discardLocalMutation();
      return;
    }
    this.localDocument.sequence = sequence;
    this.stagedLocal = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.discardLocalMutation();
  }

  get isSyncInProgress(): boolean {
    return this.activeSyncOperations > 0;
  }
  constructor(
    private readonly libraryId: LibraryId,
    private readonly product: ProductWorkerBridge,
    private readonly transport: ProductSourceC01Transport,
  ) {}

  /** HR-U15: activation consumes C01 artifacts only; no retired DeviceState donor or seed seam. */
  async activate(requireCurrentEpoch = false): Promise<void> {
    this.assertOpen();
    if (await this.product.readC01RuntimeState()) return;
    const staged = await prepareC01Activation(this.transport, requireCurrentEpoch);
    await this.product.commitKnowledgeMutation({
      libraryId: this.libraryId,
      domainOperations: [],
      materializationBatches: [],
      c01: { ...staged, exactOutboxArtifacts: [...staged.exactOutboxArtifacts, activationFence()] },
    });
  }

  async stageLocal(
    snapshot: ProductSourceDomainSnapshot,
    operations: readonly ProductSourceDomainOperation[],
    scope: ReturnType<typeof productSourceDomainReadScope> = 'FULL',
  ) {
    this.assertOpen();
    this.activeSyncOperations += 1;
    try {
      let state =
        this.localDocument && !this.stagedLocal
          ? await this.product.readC01RuntimeState({
              writerId: this.localDocument.writerId,
              sequence: this.localDocument.sequence,
            })
          : await this.product.readC01RuntimeState();
      this.assertOpen();
      if (!state) throw new Error('MAIN_FIRST_CONTINUATION_PENDING');
      if (scope !== 'FULL' && scope !== productSourceDomainReadScope(operations))
        fail('C01_MUTATION_SCOPE_INVALID');
      if (
        this.stagedLocal ||
        this.localDocument?.writerId !== state.writerId ||
        this.localDocument.sequence !== state.lastDeltaSequence ||
        !vectorBytesEqual(
          encodeYjsStateVector(this.localDocument.document),
          state.frontierStateVector,
        )
      )
        this.discardLocalMutation();
      if (!this.localDocument) {
        if ('kind' in state) {
          state = await this.product.readC01RuntimeState();
          this.assertOpen();
          if (!state) throw new Error('MAIN_FIRST_CONTINUATION_PENDING');
        }
        this.localDocument = {
          document: reconstructCommittedC01(state),
          writerId: state.writerId,
          sequence: state.lastDeltaSequence,
        };
        if (
          scope !== 'FULL' &&
          !isDeepStrictEqual(
            domainComparison(await this.product.readDomainSnapshot()),
            domainComparison(readPortableProductSourceSnapshot(this.localDocument.document)),
          )
        )
          fail('C01_MAIN_DOMAIN_DIVERGED');
      }
      this.stagedLocal = stageLocalDocument(
        this.localDocument.document,
        state,
        snapshot,
        operations,
        'UPDATE',
        scope,
      );
      return this.stagedLocal;
    } catch (cause) {
      this.discardLocalMutation();
      throw cause;
    } finally {
      this.activeSyncOperations -= 1;
    }
  }

  /** Remote bytes become business facts only through the one Main reconciliation transaction. */
  async reconcile(
    signal?: AbortSignal,
    withMain: C01MainContinuation = directC01Main,
  ): Promise<boolean> {
    const known = await this.runActive(() => this.product.readC01ReceivedArtifacts());
    const { witness, observation } = await this.runActive(async () => {
      signal?.throwIfAborted();
      const observedWitness = await this.transport.readC01ActivationWitness();
      const observedBatch = await this.transport.observeTransportUpdateArtifacts(known);
      signal?.throwIfAborted();
      assertC01Observation(observedBatch, false, 4);
      const committed = new Map(
        known.map((entry) => [`${entry.writerId}/${entry.artifactHash}`, entry]),
      );
      for (const entry of observedBatch.unchangedArtifacts ?? []) {
        const prior = committed.get(`${entry.writerId}/${entry.artifactHash}`);
        if (
          !prior ||
          prior.fileStamp !== entry.fileStamp ||
          prior.isFull !== entry.isFull ||
          entry.epoch !== 4
        )
          fail('C01_ARTIFACT_RECEIPT_UNCOMMITTED');
      }
      return { witness: observedWitness, observation: observedBatch };
    });
    const receivedArtifacts = artifactReceipts(observation.artifacts);
    const hasFull =
      receivedArtifacts.some((entry) => entry.isFull) ||
      (observation.unchangedArtifacts ?? []).some((entry) => entry.isFull) ||
      observation.artifacts.some(
        (artifact) =>
          artifact.version === 4 &&
          decodePortableProductSourceV3ArtifactEnvelope(artifact.bytes, 4).baseStateVector
            .byteLength === 0,
      );
    if (!observation.artifacts.length && witness && hasFull) return false;
    return withMain(() =>
      this.runActive(async () => {
        this.discardLocalMutation();
        signal?.throwIfAborted();
        const state = await this.product.readC01RuntimeState();
        if (!state) throw new Error('MAIN_FIRST_CONTINUATION_PENDING');
        const staged = stageRemoteCommittedC01(state, observation.artifacts);
        if (staged.mode !== 'NONE' || receivedArtifacts.length) {
          signal?.throwIfAborted();
          await this.product.commitKnowledgeMutation({
            libraryId: this.libraryId,
            domainOperations: [],
            materializationBatches: [],
            c01: { ...staged, baseCommitSequence: state.lastDeltaSequence, receivedArtifacts },
          });
        }
        // A copied LibraryRoot/transport gap is rebuilt only from healthy Main-committed algebra.
        if (!witness || !hasFull) {
          const current = await this.product.readC01RuntimeState();
          if (!current) throw new Error('MAIN_FIRST_CONTINUATION_PENDING');
          const full = stageCommittedC01Mutation(
            current,
            await this.product.readDomainSnapshot(),
            [],
            'FULL',
          );
          signal?.throwIfAborted();
          await this.product.commitKnowledgeMutation({
            libraryId: this.libraryId,
            domainOperations: [],
            materializationBatches: [],
            c01: {
              ...full,
              exactOutboxArtifacts: [...full.exactOutboxArtifacts, activationFence()],
            },
          });
        }
        return staged.mode !== 'NONE';
      }),
    );
  }

  /** P008 supplies the one Main lane for capture/ack; transport I/O never holds it. */
  async publishPending(
    signal?: AbortSignal,
    withMain: C01MainContinuation = directC01Main,
  ): Promise<void> {
    const captured = await withMain(() =>
      this.runActive(async () => {
        const publications = (await this.product.readPendingC01Publications()).toSorted(
          (left, right) =>
            Number(left.artifactKind === 'EPOCH_FENCE') -
              Number(right.artifactKind === 'EPOCH_FENCE') ||
            left.commitSequence - right.commitSequence ||
            left.publicationId.localeCompare(right.publicationId),
        );
        if (!publications.length) return null;
        const state =
          this.localDocument && !this.stagedLocal
            ? await this.product.readC01RuntimeState({
                writerId: this.localDocument.writerId,
                sequence: this.localDocument.sequence,
              })
            : await this.product.readC01RuntimeState();
        if (!state) throw new Error('MAIN_FIRST_CONTINUATION_PENDING');
        return { writerId: state.writerId, publications };
      }),
    );
    if (!captured) return;
    const { writerId, publications } = captured;
    for (const publication of publications) {
      signal?.throwIfAborted();
      await this.runActive(() => this.transport.publishC01Artifact({ ...publication, writerId }));
      await withMain(() =>
        this.runActive(() =>
          this.product.completeC01Publication(
            publication.publicationId,
            publication.commitSequence,
          ),
        ),
      );
    }
  }

  /** y-indexeddb's soft 500-record trigger; Host admission and cancellation remain P008-owned. */
  async compactIfNeeded(withMain: C01MainContinuation = directC01Main): Promise<void> {
    const state = await this.runActive(() => this.product.readC01CheckpointStatus());
    if (state && state.lastDeltaSequence - state.checkpointSequence >= 500)
      await this.compact(withMain);
  }

  /** Existing qualified continuation, outside the business COMMIT; no independent scheduling. */
  async compact(withMain: C01MainContinuation = directC01Main): Promise<void> {
    return withMain(() =>
      this.runActive(async () => {
        const state = await this.product.readC01RuntimeState();
        if (!state || state.checkpointSequence === state.lastDeltaSequence) return;
        const reusable =
          !this.stagedLocal &&
          this.localDocument?.writerId === state.writerId &&
          this.localDocument.sequence === state.lastDeltaSequence;
        const document = reusable ? this.localDocument!.document : reconstructCommittedC01(state);
        try {
          await this.product.compactC01Checkpoint({
            libraryId: this.libraryId,
            throughSequence: state.lastDeltaSequence,
            checkpointUpdate: encodeYjsState(document),
            checkpointStateVector: encodeYjsStateVector(document),
          });
        } finally {
          if (!reusable) document.destroy();
        }
      }),
    );
  }
}
