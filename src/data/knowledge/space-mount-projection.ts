/**
 * OWNER CONTRACT — Product Space/Mount projection semantics shared by App and Worker data paths.
 * Owns: canonical Space/Mount visibility semantics, projection input/result shapes, validation, and deterministic semantic fingerprinting.
 * Does not own: DatabasePort transport, SQLite/Drizzle execution, Product lifecycle, or Host paths.
 * @hard-rule Canonical projection semantics: consumers reuse these contracts/transforms;
 * extend this interface for approved differences, never a leaf-local resolver or position Store.
 * Local positions are derived Main projection metadata, not Portable Source truth.
 */
import { createHash } from 'node:crypto';
import { parseLibraryId, type LibraryId } from '@/core/knowledge/library-id';
import {
  validateProductSourceDomainSnapshot,
  type ProductSourceDomainSnapshot,
  type ProductSourcePositionMapping,
  type ProductPhysicalSource,
} from '@/core/knowledge/product-source-contract';
import { parseSourceId, type SourceId } from '@/core/knowledge/product-model';
import {
  parseRelativeLocatorKey,
  parseRelativeLocatorScopeKey,
  relativeLocatorContains,
  relativeLocatorScopeContains,
  relativeLocatorRelativeTo,
} from '@/core/sources/relative-locator-key';

export interface KnowledgeSpaceMountProjectionInput {
  readonly libraryId: LibraryId;
  readonly snapshot: ProductSourceDomainSnapshot;
  readonly expectedProjectionRevision: number;
  /** Lower bound inherited from retained DeviceState on Product hard-cut rebuild. */
  readonly revisionFloor?: number;
  /** Host-qualified local coordinates; never included in C01/Portable state. */
  readonly positions?: KnowledgeSourcePositionObservation;
}

export type KnowledgeSourcePositionMapping = ProductSourcePositionMapping;

export interface KnowledgeSourcePositionObservation {
  readonly sourceFingerprint: string;
  readonly knownSourceIds: readonly SourceId[];
  readonly mappings: readonly KnowledgeSourcePositionMapping[];
}

export type KnowledgeCommittedSourcePosition = KnowledgeSourcePositionMapping & {
  readonly sourceIdentity: string;
};

export const SPACE_MOUNT_POSITIONS_META_KEY = 'space_mount_projection_positions';

/** Vault locators already express canonical relative coordinates without Host qualification. */
export function knowledgeVaultSourcePosition(
  owner: Pick<ProductPhysicalSource, 'sourceId' | 'vaultLocator'>,
  candidate: Pick<ProductPhysicalSource, 'sourceId' | 'vaultLocator' | 'targetKind'>,
): KnowledgeSourcePositionMapping | null {
  if (owner.vaultLocator === undefined || candidate.vaultLocator === undefined) return null;
  const owning = relativeLocatorRelativeTo(
    parseRelativeLocatorScopeKey(owner.vaultLocator),
    parseRelativeLocatorScopeKey(candidate.vaultLocator),
  );
  const resolved = relativeLocatorRelativeTo(
    parseRelativeLocatorScopeKey(candidate.vaultLocator),
    parseRelativeLocatorScopeKey(owner.vaultLocator),
  );
  const base = { owningSourceId: owner.sourceId, resolvedSourceId: candidate.sourceId };
  if (owning !== null)
    return {
      ...base,
      owningRelativeScopeKey: owning,
      resolvedRelativeScopeKey:
        candidate.targetKind === 'FILE' ? candidate.vaultLocator.split('/').at(-1)! : '',
    };
  if (resolved !== null && candidate.targetKind === 'DIRECTORY')
    return { ...base, owningRelativeScopeKey: '', resolvedRelativeScopeKey: resolved };
  return { ...base, owningRelativeScopeKey: '', resolvedRelativeScopeKey: '', disjoint: true };
}

export function knowledgeSourcePositionFingerprint(snapshot: ProductSourceDomainSnapshot): string {
  return createHash('sha256')
    .update(
      JSON.stringify(snapshot.sources.toSorted((a, b) => a.sourceId.localeCompare(b.sourceId))),
    )
    .digest('hex');
}

function positionIdentity(
  snapshot: ProductSourceDomainSnapshot,
  mapping: KnowledgeSourcePositionMapping,
): string {
  return knowledgeSourcePositionFingerprint({
    ...snapshot,
    sources: snapshot.sources.filter(
      (source) =>
        source.sourceId === mapping.owningSourceId || source.sourceId === mapping.resolvedSourceId,
    ),
  });
}

function sourcePositionPairKey(mapping: KnowledgeSourcePositionMapping): string {
  return JSON.stringify([mapping.owningSourceId, mapping.resolvedSourceId]);
}

/** Same projection Owner retains unavailable pairs and retires stale/rebound coordinates. */
export function mergeKnowledgeSourcePositions(
  snapshot: ProductSourceDomainSnapshot,
  previous: readonly KnowledgeCommittedSourcePosition[],
  observation?: KnowledgeSourcePositionObservation,
): readonly KnowledgeCommittedSourcePosition[] {
  if (
    observation &&
    (!isRecord(observation) ||
      !Array.isArray(observation.knownSourceIds) ||
      !Array.isArray(observation.mappings))
  )
    fail('KNOWLEDGE_SOURCE_POSITIONS_INVALID');
  if (observation && observation.sourceFingerprint !== knowledgeSourcePositionFingerprint(snapshot))
    fail('KNOWLEDGE_SOURCE_POSITIONS_STALE');
  const sources = new Set(snapshot.sources.map((source) => source.sourceId));
  const known = new Set((observation?.knownSourceIds ?? []).map(parseSourceId));
  if ([...known].some((id) => !sources.has(id))) fail('KNOWLEDGE_SOURCE_POSITIONS_SOURCE_INVALID');
  const pairs = new Map<string, KnowledgeCommittedSourcePosition>();
  for (const mapping of previous) {
    if (
      sources.has(mapping.owningSourceId) &&
      sources.has(mapping.resolvedSourceId) &&
      mapping.sourceIdentity === positionIdentity(snapshot, mapping) &&
      !(known.has(mapping.owningSourceId) && known.has(mapping.resolvedSourceId))
    )
      pairs.set(sourcePositionPairKey(mapping), mapping);
  }
  for (const mapping of observation?.mappings ?? []) {
    parseSourceId(mapping.owningSourceId);
    parseSourceId(mapping.resolvedSourceId);
    parseRelativeLocatorScopeKey(mapping.owningRelativeScopeKey);
    parseRelativeLocatorScopeKey(mapping.resolvedRelativeScopeKey);
    if (!known.has(mapping.owningSourceId) || !known.has(mapping.resolvedSourceId))
      fail('KNOWLEDGE_SOURCE_POSITIONS_SOURCE_INVALID');
    pairs.set(sourcePositionPairKey(mapping), {
      ...mapping,
      sourceIdentity: positionIdentity(snapshot, mapping),
    });
  }
  return [...pairs.values()].toSorted((a, b) =>
    sourcePositionPairKey(a).localeCompare(sourcePositionPairKey(b)),
  );
}

/** Prefix-coordinate translation, shared by mount materialization and E01 Folder selection. */
export function resolveKnowledgeSourcePositionScope(
  mapping: KnowledgeSourcePositionMapping,
  selected: string,
): string | null {
  if (mapping.disjoint) return null;
  const owning = parseRelativeLocatorScopeKey(mapping.owningRelativeScopeKey);
  const scope = parseRelativeLocatorScopeKey(selected);
  if (relativeLocatorScopeContains(owning, scope)) {
    const suffix = owning === '' ? scope : scope.slice(owning.length).replace(/^\//u, '');
    return [mapping.resolvedRelativeScopeKey, suffix].filter(Boolean).join('/');
  }
  return relativeLocatorScopeContains(scope, owning) ? mapping.resolvedRelativeScopeKey : null;
}

export function parseKnowledgeSourcePositions(
  value: string | undefined,
): readonly KnowledgeCommittedSourcePosition[] {
  if (value === undefined) return [];
  const mappings: unknown = JSON.parse(value);
  if (!Array.isArray(mappings)) fail('KNOWLEDGE_SOURCE_POSITIONS_INVALID');
  return mappings.map((mapping: unknown) => {
    if (
      !isRecord(mapping) ||
      typeof mapping.sourceIdentity !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(mapping.sourceIdentity)
    )
      fail('KNOWLEDGE_SOURCE_POSITIONS_INVALID');
    return {
      owningSourceId: parseSourceId(mapping.owningSourceId),
      resolvedSourceId: parseSourceId(mapping.resolvedSourceId),
      owningRelativeScopeKey: parseRelativeLocatorScopeKey(mapping.owningRelativeScopeKey),
      resolvedRelativeScopeKey: parseRelativeLocatorScopeKey(mapping.resolvedRelativeScopeKey),
      sourceIdentity: mapping.sourceIdentity,
      ...(mapping.disjoint === true ? { disjoint: true as const } : {}),
    };
  });
}

export type KnowledgeSpaceMountProjectionResult =
  | {
      readonly status: 'COMMITTED';
      readonly projectionRevision: number;
      readonly affectedResolvedSourceIds: readonly SourceId[];
    }
  | {
      readonly status: 'STALE';
      readonly currentProjectionRevision: number;
    };

export interface KnowledgeSpaceMountProjectionSnapshot {
  readonly projectionRevision: number;
  readonly semanticFingerprint: string | null;
  readonly spaces: readonly { readonly spaceId: string }[];
  readonly mounts: readonly {
    readonly spaceId: string;
    readonly sourceId: SourceId;
    readonly relativeScopeKey: string;
  }[];
  readonly scopes: readonly {
    readonly owningSpaceId: string;
    readonly owningMountSourceId: SourceId;
    readonly owningMountRelativeScopeKey: string;
    readonly scopeEffect: 'INCLUDE' | 'EXCLUDE';
    readonly resolvedSourceId: SourceId;
    readonly resolvedRelativeScopeKey: string;
  }[];
}

export interface KnowledgeSpaceMountVisibilityState {
  readonly sourceId: SourceId;
  readonly visibilityFingerprint: string;
  readonly globallyVisible: boolean;
}

/** Canonical Product Space/Mount visibility fact consumed by TS and SQL execution adapters. */
export interface ProductSpaceMountVisibilityFact {
  readonly owningSpaceId: string;
  readonly owningMountSourceId: string;
  readonly owningMountRelativeScopeKey: string;
  readonly scopeEffect: 'INCLUDE' | 'EXCLUDE';
  readonly resolvedSourceId: string;
  readonly resolvedRelativeScopeKey: string;
}

function visibilityGroupKey(fact: ProductSpaceMountVisibilityFact): string {
  return JSON.stringify([
    fact.owningSpaceId,
    fact.owningMountSourceId,
    fact.owningMountRelativeScopeKey,
  ]);
}

function visibilityItemScopeContains(scopeKey: string, relativeLocatorKey: string): boolean {
  return relativeLocatorContains(
    parseRelativeLocatorScopeKey(scopeKey),
    parseRelativeLocatorKey(relativeLocatorKey),
  );
}

function visibilityScopeContains(parentScopeKey: string, childScopeKey: string): boolean {
  return relativeLocatorScopeContains(
    parseRelativeLocatorScopeKey(parentScopeKey),
    parseRelativeLocatorScopeKey(childScopeKey),
  );
}

/** Canonical item visibility semantic. SQL adapters must prove equivalent behavior. */
export function isProductItemGloballyVisible(
  facts: readonly ProductSpaceMountVisibilityFact[],
  relativeLocatorKey: string,
): boolean {
  const groups = new Map<string, ProductSpaceMountVisibilityFact[]>();
  for (const fact of facts) {
    const key = visibilityGroupKey(fact);
    const group = groups.get(key) ?? [];
    group.push(fact);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const included = group.some(
      (fact) =>
        fact.scopeEffect === 'INCLUDE' &&
        visibilityItemScopeContains(fact.resolvedRelativeScopeKey, relativeLocatorKey),
    );
    if (!included) continue;
    const excluded = group.some(
      (fact) =>
        fact.scopeEffect === 'EXCLUDE' &&
        visibilityItemScopeContains(fact.resolvedRelativeScopeKey, relativeLocatorKey),
    );
    if (!excluded) return true;
  }
  return false;
}

/** Canonical Source-level visibility semantic used for DeviceSource enablement. */
export function productSourceHasGlobalVisibility(
  facts: readonly ProductSpaceMountVisibilityFact[],
): boolean {
  const groups = new Map<string, ProductSpaceMountVisibilityFact[]>();
  for (const fact of facts) {
    const key = visibilityGroupKey(fact);
    const group = groups.get(key) ?? [];
    group.push(fact);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    for (const include of group.filter((fact) => fact.scopeEffect === 'INCLUDE')) {
      const fullyExcluded = group.some(
        (fact) =>
          fact.scopeEffect === 'EXCLUDE' &&
          visibilityScopeContains(fact.resolvedRelativeScopeKey, include.resolvedRelativeScopeKey),
      );
      if (!fullyExcluded) return true;
    }
  }
  return false;
}

export function productVisibilityFingerprint(
  facts: readonly ProductSpaceMountVisibilityFact[],
): string {
  const normalized = facts
    .map((fact) => [
      fact.owningSpaceId,
      fact.owningMountSourceId,
      fact.owningMountRelativeScopeKey,
      fact.scopeEffect,
      fact.resolvedSourceId,
      fact.resolvedRelativeScopeKey,
    ])
    .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function fail(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function knowledgeSpaceMountProjectionSemanticFingerprint(
  snapshotInput: ProductSourceDomainSnapshot,
  positions: readonly KnowledgeCommittedSourcePosition[] = [],
): string {
  const snapshot = validateProductSourceDomainSnapshot(snapshotInput);
  const normalized = {
    sources: snapshot.sources
      .map((source) => [
        source.sourceId,
        source.parentSourceId,
        source.bindingKind,
        source.vaultLocator ?? null,
        source.externalLocator ?? null,
        source.targetKind,
      ])
      .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    spaces: snapshot.spaces
      .map((space) => space.spaceId)
      .toSorted((left, right) => left.localeCompare(right)),
    mounts: snapshot.mounts
      .map((mount) => [mount.spaceId, mount.sourceId, mount.relativeScopeKey])
      .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    exclusions: snapshot.exclusions
      .map((exclusion) => [
        exclusion.spaceId,
        exclusion.sourceId,
        exclusion.mountRelativeScopeKey,
        exclusion.excludedRelativeScopeKey,
      ])
      .toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    positions,
  };
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

export function validateKnowledgeSpaceMountProjectionInput(
  input: unknown,
): KnowledgeSpaceMountProjectionInput {
  if (!isRecord(input)) fail('KNOWLEDGE_SPACE_MOUNT_PROJECTION_INVALID');
  if (
    !Number.isSafeInteger(input.expectedProjectionRevision) ||
    Number(input.expectedProjectionRevision) < 0
  ) {
    fail('KNOWLEDGE_SPACE_MOUNT_PROJECTION_REVISION_INVALID');
  }
  if (input.revisionFloor !== undefined) {
    if (!Number.isSafeInteger(input.revisionFloor) || Number(input.revisionFloor) < 0) {
      fail('KNOWLEDGE_SPACE_MOUNT_PROJECTION_REVISION_FLOOR_INVALID');
    }
    if (Number(input.revisionFloor) < Number(input.expectedProjectionRevision)) {
      fail('KNOWLEDGE_SPACE_MOUNT_PROJECTION_REVISION_FLOOR_BELOW_BASE');
    }
  }
  return {
    libraryId: parseLibraryId(input.libraryId),
    snapshot: validateProductSourceDomainSnapshot(input.snapshot as ProductSourceDomainSnapshot),
    expectedProjectionRevision: Number(input.expectedProjectionRevision),
    ...(input.revisionFloor === undefined ? {} : { revisionFloor: Number(input.revisionFloor) }),
    ...(input.positions === undefined
      ? {}
      : { positions: input.positions as KnowledgeSourcePositionObservation }),
  };
}

export function validateKnowledgeSpaceMountProjectionResult(
  input: unknown,
): KnowledgeSpaceMountProjectionResult {
  if (!isRecord(input) || (input.status !== 'COMMITTED' && input.status !== 'STALE')) {
    fail('KNOWLEDGE_SPACE_MOUNT_PROJECTION_RESULT_INVALID');
  }
  if (input.status === 'STALE') {
    if (
      !Number.isSafeInteger(input.currentProjectionRevision) ||
      Number(input.currentProjectionRevision) < 0
    ) {
      fail('KNOWLEDGE_SPACE_MOUNT_PROJECTION_RESULT_INVALID');
    }
    return {
      status: 'STALE',
      currentProjectionRevision: Number(input.currentProjectionRevision),
    };
  }
  if (
    !Number.isSafeInteger(input.projectionRevision) ||
    Number(input.projectionRevision) < 1 ||
    !Array.isArray(input.affectedResolvedSourceIds)
  ) {
    fail('KNOWLEDGE_SPACE_MOUNT_PROJECTION_RESULT_INVALID');
  }
  return {
    status: 'COMMITTED',
    projectionRevision: Number(input.projectionRevision),
    affectedResolvedSourceIds: input.affectedResolvedSourceIds.map(parseSourceId),
  };
}

export function validateKnowledgeSpaceMountVisibilityState(
  input: unknown,
): KnowledgeSpaceMountVisibilityState {
  if (!isRecord(input)) fail('KNOWLEDGE_SPACE_MOUNT_VISIBILITY_STATE_INVALID');
  if (
    typeof input.visibilityFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(input.visibilityFingerprint) ||
    typeof input.globallyVisible !== 'boolean'
  ) {
    fail('KNOWLEDGE_SPACE_MOUNT_VISIBILITY_STATE_INVALID');
  }
  return {
    sourceId: parseSourceId(input.sourceId),
    visibilityFingerprint: input.visibilityFingerprint,
    globallyVisible: input.globallyVisible,
  };
}
