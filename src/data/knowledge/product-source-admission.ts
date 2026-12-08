/**
 * OWNER CONTRACT — Product Source admission implementation.
 * Owns: final Product Source registration/topology/ContentSpace admission plus mapping a coherent
 * observed Source candidate + durable Portable identity + current-device continuity into ItemId
 * reuse/create decisions and a validated Product materialization input.
 * Does not own: filesystem/Host I/O, Yjs publication, DeviceSourceState file I/O, DB execution,
 * revision persistence, observation lifecycle, or Search.
 */
import { createItemId, parseItemId, type ItemId } from '@/core/items/item-id';
import type {
  KnowledgeMarkdownProjectionSnapshot,
  KnowledgeMaterializationBatch,
  KnowledgeMaterializationItem,
  KnowledgeMediaOutcome,
  KnowledgeSourceBindingSnapshot,
  MaterializationNegativeAdmission,
  MaterializationScopeResult,
  MaterializationStage,
} from '@/core/knowledge/materialization-contract';
import {
  inspectProductSourceParentTopology,
  type ProductLogicalItem,
  type ProductPhysicalSource,
  type ProductSourceDomainOperation,
  type ProductSourceDomainSnapshot,
  type ProductSourcePathComparison,
  type ResolvedProductSourceRegistrationBinding,
} from '@/core/knowledge/product-source-contract';
import type { LibraryId } from '@/core/knowledge/library-id';
import type { AssetKind, SourceId } from '@/core/knowledge/product-model';
import {
  parseRelativeLocatorKey,
  parseRelativeLocatorScopeKey,
  parseFileLocatorKey,
  type RelativeLocatorKey,
  type RelativeLocatorScopeKey,
} from '@/core/sources/relative-locator-key';
import type { CommittedProductItemFactById } from './product-continuity-operation';

export interface ObservedProductSourceItem {
  readonly relativeLocator: string;
  readonly relativeLocatorKey: RelativeLocatorKey;
  readonly sizeBytes?: number | null;
  readonly mtimeMs?: number | null;
  readonly birthtimeMs?: number | null;
  readonly contentSha256?: string | null;
  readonly assetKind: AssetKind;
  readonly markdown?: KnowledgeMarkdownProjectionSnapshot;
  readonly media?: KnowledgeMediaOutcome;
  readonly contentChanged?: boolean;
  readonly contentRequired?: boolean;
  /** Trusted Host/product witness only; ordinary path equality never populates this. */
  readonly trustedPreviousLocatorKey?: RelativeLocatorKey;
  /** Opaque Host-owned token acknowledged only after its Portable identity mutation is durable. */
  readonly trustedRenameWitnessId?: string;
}

export interface ProductSourceAcquisitionCandidate {
  readonly stage?: MaterializationStage;
  readonly source: ProductPhysicalSource;
  readonly availability: 'AVAILABLE' | 'SOURCE_UNAVAILABLE';
  readonly binding: KnowledgeSourceBindingSnapshot;
  readonly scopeResult: MaterializationScopeResult;
  readonly negativeAdmission: MaterializationNegativeAdmission;
  readonly items: readonly ObservedProductSourceItem[];
  readonly confirmedAbsentLocatorKeys?: readonly RelativeLocatorKey[];
}

export type ProductSourceAcquisitionOutcome =
  | { readonly status: 'candidate'; readonly candidate: ProductSourceAcquisitionCandidate }
  | { readonly status: 'stale' };

export interface AdmittedProductSourceCandidate {
  readonly stage?: MaterializationStage;
  readonly source: ProductSourceAcquisitionCandidate['source'];
  readonly availability: ProductSourceAcquisitionCandidate['availability'];
  readonly binding: KnowledgeSourceBindingSnapshot;
  readonly scopeResult: MaterializationScopeResult;
  readonly negativeAdmission: MaterializationNegativeAdmission;
  readonly items: readonly KnowledgeMaterializationItem[];
  readonly itemAbsences: readonly {
    readonly itemId: ReturnType<typeof parseItemId>;
    readonly relativeLocatorKey: RelativeLocatorKey;
  }[];
  readonly domainOperations: readonly ProductSourceDomainOperation[];
  readonly consumedRenameWitnessIds: readonly string[];
}

function fail(code: string): never {
  throw new Error(code);
}

export interface AdmittedProductSourceRegistration {
  readonly itemId?: ItemId;
  readonly sourceId: SourceId;
  readonly domainOperations: readonly ProductSourceDomainOperation[];
  readonly devicePhysicalRoot: string;
}

export interface ProductSourceLayoutFact {
  readonly sourceId: SourceId;
  readonly vaultLocator: RelativeLocatorScopeKey;
  readonly comparisons: readonly ProductSourcePathComparison[];
}

export interface AdmittedProductSourceLayout {
  readonly domainOperations: readonly ProductSourceDomainOperation[];
}

function sourcesById(
  snapshot: Pick<ProductSourceDomainSnapshot, 'sources'>,
): Map<SourceId, ProductPhysicalSource> {
  return new Map(snapshot.sources.map((source) => [source.sourceId, source]));
}

function validatedComparisons(
  comparisons: readonly ProductSourcePathComparison[],
  sources: ReadonlyMap<SourceId, ProductPhysicalSource>,
  selfSourceId?: SourceId,
): readonly ProductSourcePathComparison[] {
  const seen = new Set<SourceId>();
  for (const comparison of comparisons) {
    if (comparison.existingSourceId === selfSourceId) fail('PRODUCT_SOURCE_PATH_COMPARISON_SELF');
    if (!sources.has(comparison.existingSourceId))
      fail('PRODUCT_SOURCE_PATH_COMPARISON_SOURCE_MISSING');
    if (seen.has(comparison.existingSourceId)) fail('PRODUCT_SOURCE_PATH_COMPARISON_DUPLICATE');
    seen.add(comparison.existingSourceId);
    if (comparison.relation === 'AMBIGUOUS') fail('PRODUCT_SOURCE_PATH_EQUIVALENCE_AMBIGUOUS');
  }
  return comparisons;
}

function uniqueDeepestParent(comparisons: readonly ProductSourcePathComparison[]): SourceId | null {
  let selected: ProductSourcePathComparison | undefined;
  for (const comparison of comparisons) {
    if (comparison.relation !== 'CANDIDATE_CHILD_OF') continue;
    if (comparison.existingDepth === undefined) fail('PRODUCT_SOURCE_PARENT_DEPTH_REQUIRED');
    if (!selected || comparison.existingDepth > selected.existingDepth!) {
      selected = comparison;
      continue;
    }
    if (comparison.existingDepth === selected.existingDepth) {
      fail('PRODUCT_SOURCE_PARENT_AMBIGUOUS');
    }
  }
  return selected?.existingSourceId ?? null;
}

function assertParentTopology(
  snapshot: Pick<ProductSourceDomainSnapshot, 'sources'>,
  parentOverrides: ReadonlyMap<SourceId, SourceId | null>,
  extraSource?: { readonly sourceId: SourceId; readonly parentSourceId: SourceId | null },
): void {
  const sources = snapshot.sources.map((source) => ({
    sourceId: source.sourceId,
    parentSourceId: parentOverrides.has(source.sourceId)
      ? parentOverrides.get(source.sourceId)!
      : source.parentSourceId,
  }));
  if (extraSource) sources.push(extraSource);
  const issue = inspectProductSourceParentTopology(sources);
  if (!issue) return;
  switch (issue.kind) {
    case 'SELF':
      fail('PRODUCT_SOURCE_PARENT_SELF');
    case 'NOT_FOUND':
      fail('PRODUCT_SOURCE_PARENT_NOT_FOUND');
    case 'CYCLE':
      fail('PRODUCT_SOURCE_PARENT_CYCLE');
  }
}

export function resolveProductFileRegistrationTarget(input: {
  readonly committed: Pick<ProductSourceDomainSnapshot, 'sources'>;
  readonly resolved: ResolvedProductSourceRegistrationBinding;
  readonly sourceId: SourceId;
}) {
  const sources = sourcesById(input.committed);
  const comparisons = validatedComparisons(input.resolved.comparisons, sources);
  const exact = comparisons.filter((comparison) => comparison.relation === 'SAME');
  if (exact.length > 1) fail('PRODUCT_SOURCE_PATH_EQUIVALENCE_CONFLICT');
  const parentId =
    exact[0]?.existingSourceId ??
    uniqueDeepestParent(
      comparisons.filter(
        (comparison) => sources.get(comparison.existingSourceId)?.targetKind === 'DIRECTORY',
      ),
    );
  const existing = parentId ? sources.get(parentId)! : undefined;
  if (existing?.targetKind === 'FILE' && existing.bindingKind !== input.resolved.kind)
    fail('PRODUCT_SOURCE_BINDING_KIND_CONFLICT');
  const sourceId = existing?.sourceId ?? input.sourceId;
  const comparison = comparisons.find((entry) => entry.existingSourceId === sourceId);
  const locator =
    existing?.targetKind === 'DIRECTORY'
      ? parseRelativeLocatorKey(comparison?.relativeLocatorKey)
      : parseFileLocatorKey(input.resolved.fileLocatorKey);
  const devicePhysicalRoot =
    existing?.targetKind === 'DIRECTORY'
      ? (comparison?.existingDevicePhysicalRoot ??
        fail('PRODUCT_SOURCE_PARENT_PHYSICAL_ROOT_REQUIRED'))
      : input.resolved.devicePhysicalRoot;
  return { existing, sourceId, locator, devicePhysicalRoot };
}

export function admitProductFileRegistration(input: {
  readonly items: readonly ProductLogicalItem[];
  readonly resolved: ResolvedProductSourceRegistrationBinding;
  readonly target: ReturnType<typeof resolveProductFileRegistrationTarget>;
}): AdmittedProductSourceRegistration {
  const { existing, sourceId, locator, devicePhysicalRoot } = input.target;
  const matchingItems = input.items.filter(
    (item) => item.sourceId === sourceId && item.relativeLocatorKey === locator,
  );
  if (matchingItems.length > 1) fail('PRODUCT_SOURCE_PORTABLE_LOCATOR_AMBIGUOUS');
  const domainOperations: ProductSourceDomainOperation[] = existing
    ? []
    : [
        {
          kind: 'REGISTER_SOURCE',
          sourceId,
          targetKind: 'FILE',
          bindingKind: input.resolved.kind,
          parentSourceId: null,
          ...(input.resolved.portableVaultLocator === undefined
            ? {}
            : { vaultLocator: input.resolved.portableVaultLocator }),
          ...(input.resolved.externalLocator === undefined
            ? {}
            : { externalLocator: input.resolved.externalLocator }),
        },
      ];
  const itemId = matchingItems[0]?.itemId ?? createItemId();
  if (matchingItems.length === 0)
    domainOperations.push({
      kind: 'REGISTER_ITEM',
      itemId,
      sourceId,
      relativeLocatorKey: locator,
    });
  return { sourceId, itemId, domainOperations, devicePhysicalRoot };
}

export function admitProductSourceRegistration(input: {
  readonly committed: Pick<ProductSourceDomainSnapshot, 'sources' | 'items'>;
  readonly resolved: ResolvedProductSourceRegistrationBinding;
  readonly sourceId: SourceId;
}): AdmittedProductSourceRegistration {
  const targetKind = input.resolved.targetKind ?? 'DIRECTORY';
  if (targetKind === 'FILE') {
    return admitProductFileRegistration({
      items: input.committed.items,
      resolved: input.resolved,
      target: resolveProductFileRegistrationTarget(input),
    });
  }
  const sources = sourcesById(input.committed);
  const comparisons = validatedComparisons(input.resolved.comparisons, sources);
  const same = comparisons.filter((comparison) => comparison.relation === 'SAME');
  if (same.length > 1) fail('PRODUCT_SOURCE_PATH_EQUIVALENCE_CONFLICT');
  if (same.length === 1) {
    const source = sources.get(same[0]!.existingSourceId)!;
    if (source.bindingKind !== input.resolved.kind) fail('PRODUCT_SOURCE_BINDING_KIND_CONFLICT');
    if (source.sourceId !== input.sourceId) fail('PRODUCT_SOURCE_CLAIM_SOURCE_MISMATCH');
    return {
      sourceId: source.sourceId,
      domainOperations: [],
      devicePhysicalRoot: input.resolved.devicePhysicalRoot,
    };
  }

  const sourceId = input.sourceId;
  const parentSourceId = uniqueDeepestParent(comparisons);

  const parentOverrides = new Map<SourceId, SourceId | null>();
  for (const comparison of comparisons) {
    if (comparison.relation !== 'CANDIDATE_PARENT_OF') continue;
    const child = sources.get(comparison.existingSourceId)!;
    if (child.targetKind === 'FILE') continue;
    if (child.parentSourceId === parentSourceId) parentOverrides.set(child.sourceId, sourceId);
  }
  assertParentTopology(input.committed, parentOverrides, { sourceId, parentSourceId });

  const domainOperations: ProductSourceDomainOperation[] = [
    {
      kind: 'REGISTER_SOURCE',
      sourceId,
      targetKind,
      bindingKind: input.resolved.kind,
      parentSourceId,
      ...(input.resolved.portableVaultLocator === undefined
        ? {}
        : { vaultLocator: input.resolved.portableVaultLocator }),
      ...(input.resolved.externalLocator === undefined
        ? {}
        : { externalLocator: input.resolved.externalLocator }),
    },
  ];
  for (const [childSourceId] of parentOverrides) {
    domainOperations.push({
      kind: 'SET_SOURCE_PARENT',
      sourceId: childSourceId,
      parentSourceId: sourceId,
    });
  }

  return {
    sourceId,
    domainOperations,
    devicePhysicalRoot: input.resolved.devicePhysicalRoot,
  };
}

/** Rebind preserves Source identity and uses the same canonical parent/topology rules. */
export function admitProductSourceRebind(input: {
  readonly committed: ProductSourceDomainSnapshot;
  readonly sourceId: SourceId;
  readonly resolved: ResolvedProductSourceRegistrationBinding;
}): readonly ProductSourceDomainOperation[] {
  const source = input.committed.sources.find((candidate) => candidate.sourceId === input.sourceId);
  if (!source || (input.resolved.targetKind ?? 'DIRECTORY') !== source.targetKind)
    fail('PRODUCT_SOURCE_REBIND_TARGET_KIND_INVALID');
  if (
    input.resolved.comparisons.some(
      (comparison) => comparison.relation === 'SAME' || comparison.relation === 'AMBIGUOUS',
    )
  )
    fail('PRODUCT_SOURCE_REBIND_PATH_CONFLICT');
  if (source.bindingKind === 'EXTERNAL_ABSOLUTE' && input.resolved.kind !== 'EXTERNAL_ABSOLUTE')
    fail('PRODUCT_SOURCE_REBIND_EXTERNAL_BINDING_INVALID');
  const sources = sourcesById(input.committed);
  const comparisons = validatedComparisons(input.resolved.comparisons, sources, source.sourceId);
  const parentSourceId =
    source.targetKind === 'FILE'
      ? null
      : uniqueDeepestParent(
          comparisons.filter(
            (entry) => sources.get(entry.existingSourceId)?.targetKind === 'DIRECTORY',
          ),
        );
  const parentOverrides = new Map<SourceId, SourceId | null>([[source.sourceId, parentSourceId]]);
  for (const child of input.committed.sources) {
    if (child.targetKind === 'FILE' || child.sourceId === source.sourceId) continue;
    const relation = comparisons.find(
      (entry) => entry.existingSourceId === child.sourceId,
    )?.relation;
    if (child.parentSourceId === source.sourceId && relation !== 'CANDIDATE_PARENT_OF')
      parentOverrides.set(child.sourceId, source.parentSourceId);
    else if (relation === 'CANDIDATE_PARENT_OF' && child.parentSourceId === parentSourceId)
      parentOverrides.set(child.sourceId, source.sourceId);
  }
  assertParentTopology(input.committed, parentOverrides);
  const operations: ProductSourceDomainOperation[] = [];
  const changed = [...parentOverrides].filter(
    ([id, parent]) => sources.get(id)!.parentSourceId !== parent,
  );
  // Detach first, as in layout admission, so a legal new topology never passes through a cycle.
  for (const [sourceId] of changed) {
    if (sources.get(sourceId)!.parentSourceId !== null)
      operations.push({ kind: 'SET_SOURCE_PARENT', sourceId, parentSourceId: null });
  }
  for (const [sourceId, nextParentSourceId] of changed)
    if (nextParentSourceId !== null)
      operations.push({ kind: 'SET_SOURCE_PARENT', sourceId, parentSourceId: nextParentSourceId });
  if (
    source.bindingKind === 'VAULT_RELATIVE' &&
    input.resolved.portableVaultLocator !== undefined &&
    source.vaultLocator !== input.resolved.portableVaultLocator
  )
    operations.push({
      kind: 'SET_VAULT_LOCATOR',
      sourceId: source.sourceId,
      vaultLocator: input.resolved.portableVaultLocator,
    });
  if (
    source.bindingKind === 'EXTERNAL_ABSOLUTE' &&
    input.resolved.externalLocator !== undefined &&
    source.externalLocator !== input.resolved.externalLocator
  )
    operations.push({
      kind: 'SET_EXTERNAL_LOCATOR',
      sourceId: source.sourceId,
      externalLocator: input.resolved.externalLocator,
    });
  return operations;
}

/** Relink consumes explicit user intent; it never creates or merges logical Item identity. */
export function admitProductItemRelink(input: {
  readonly committed: ProductSourceDomainSnapshot;
  readonly itemId: ItemId;
  readonly resolved: ResolvedProductSourceRegistrationBinding;
  readonly proposedSourceId: SourceId;
}): AdmittedProductSourceRegistration & {
  readonly relativeLocatorKey: RelativeLocatorKey;
  readonly previousSourceId: SourceId;
} {
  const itemId = parseItemId(input.itemId);
  const item = input.committed.items.find((candidate) => candidate.itemId === itemId);
  if (!item) fail('PRODUCT_RELINK_ITEM_NOT_FOUND');
  const previous = input.committed.sources.find((source) => source.sourceId === item.sourceId);
  if (!previous || input.resolved.targetKind !== 'FILE') fail('PRODUCT_RELINK_TARGET_INVALID');
  const registration = admitProductSourceRegistration({
    committed: input.committed,
    resolved: input.resolved,
    sourceId: previous.targetKind === 'FILE' ? previous.sourceId : input.proposedSourceId,
  });
  const target = input.committed.sources.find(
    (source) => source.sourceId === registration.sourceId,
  );
  const comparison = input.resolved.comparisons.find(
    (candidate) => candidate.existingSourceId === registration.sourceId,
  );
  const relativeLocatorKey =
    target?.targetKind === 'DIRECTORY'
      ? parseRelativeLocatorKey(comparison?.relativeLocatorKey)
      : parseFileLocatorKey(input.resolved.fileLocatorKey);
  if (
    input.committed.items.some(
      (candidate) =>
        candidate.itemId !== itemId &&
        candidate.sourceId === registration.sourceId &&
        candidate.relativeLocatorKey === relativeLocatorKey,
    )
  )
    fail('PRODUCT_RELINK_TARGET_OCCUPIED');
  const operations = registration.domainOperations.filter(
    (operation) =>
      operation.kind !== 'REGISTER_ITEM' &&
      !(operation.kind === 'REGISTER_SOURCE' && operation.sourceId === previous.sourceId),
  );
  if (registration.sourceId === previous.sourceId && previous.targetKind === 'FILE')
    operations.push(
      ...admitProductSourceRebind({
        committed: input.committed,
        sourceId: previous.sourceId,
        resolved: input.resolved,
      }),
    );
  if (item.sourceId !== registration.sourceId || item.relativeLocatorKey !== relativeLocatorKey)
    operations.push({
      kind: 'SET_ITEM_LOCATION',
      itemId,
      sourceId: registration.sourceId,
      relativeLocatorKey,
    });
  return {
    ...registration,
    domainOperations: operations,
    relativeLocatorKey,
    previousSourceId: previous.sourceId,
  };
}

export function admitProductSourceLayout(input: {
  readonly committed: ProductSourceDomainSnapshot;
  readonly updates: readonly ProductSourceLayoutFact[];
}): AdmittedProductSourceLayout {
  const sources = sourcesById(input.committed);
  const updateIds = new Set<SourceId>();
  const parentOverrides = new Map<SourceId, SourceId | null>();
  const normalizedLocators = new Map<SourceId, RelativeLocatorScopeKey>();
  const externalChildParents = new Map<SourceId, SourceId[]>();
  const comparisonsByUpdate = new Map<SourceId, readonly ProductSourcePathComparison[]>();

  for (const update of input.updates) {
    if (updateIds.has(update.sourceId)) fail('PRODUCT_SOURCE_LAYOUT_UPDATE_DUPLICATE');
    updateIds.add(update.sourceId);
    const source = sources.get(update.sourceId);
    if (!source || source.bindingKind !== 'VAULT_RELATIVE')
      fail('PRODUCT_SOURCE_LAYOUT_SOURCE_INVALID');
    const comparisons = validatedComparisons(update.comparisons, sources, update.sourceId);
    comparisonsByUpdate.set(update.sourceId, comparisons);
    if (comparisons.some((comparison) => comparison.relation === 'SAME')) {
      fail('PRODUCT_SOURCE_LAYOUT_SAME_ROOT_CONFLICT');
    }
    normalizedLocators.set(update.sourceId, parseRelativeLocatorScopeKey(update.vaultLocator));
    parentOverrides.set(
      update.sourceId,
      source.targetKind === 'FILE'
        ? null
        : uniqueDeepestParent(
            comparisons.filter(
              (comparison) => sources.get(comparison.existingSourceId)?.targetKind !== 'FILE',
            ),
          ),
    );
    for (const comparison of comparisons) {
      if (comparison.relation !== 'CANDIDATE_PARENT_OF') continue;
      const child = sources.get(comparison.existingSourceId)!;
      if (child.targetKind === 'FILE') continue;
      if (child.bindingKind !== 'EXTERNAL_ABSOLUTE') continue;
      const parents = externalChildParents.get(child.sourceId) ?? [];
      parents.push(update.sourceId);
      externalChildParents.set(child.sourceId, parents);
    }
  }

  for (const [childSourceId, candidateParentIds] of externalChildParents) {
    const relationBetween = (left: SourceId, right: SourceId) =>
      comparisonsByUpdate.get(left)?.find((comparison) => comparison.existingSourceId === right)
        ?.relation;
    const deepest = candidateParentIds.filter((candidateId) =>
      candidateParentIds.every(
        (otherId) =>
          otherId === candidateId || relationBetween(candidateId, otherId) === 'CANDIDATE_CHILD_OF',
      ),
    );
    const outermost = candidateParentIds.filter((candidateId) =>
      candidateParentIds.every(
        (otherId) =>
          otherId === candidateId ||
          relationBetween(candidateId, otherId) === 'CANDIDATE_PARENT_OF',
      ),
    );
    if (deepest.length !== 1 || outermost.length !== 1) {
      fail('PRODUCT_SOURCE_LAYOUT_CHILD_REPARENT_AMBIGUOUS');
    }
    const child = sources.get(childSourceId)!;
    const boundary = parentOverrides.get(outermost[0]!);
    if (
      child.parentSourceId !== boundary &&
      !candidateParentIds.includes(child.parentSourceId as SourceId)
    ) {
      fail('PRODUCT_SOURCE_LAYOUT_CHILD_REPARENT_BOUNDARY');
    }
    parentOverrides.set(childSourceId, deepest[0]!);
  }

  assertParentTopology(input.committed, parentOverrides);
  const domainOperations: ProductSourceDomainOperation[] = [];
  for (const [sourceId, vaultLocator] of normalizedLocators) {
    const source = sources.get(sourceId)!;
    if (source.vaultLocator !== vaultLocator) {
      domainOperations.push({ kind: 'SET_VAULT_LOCATOR', sourceId, vaultLocator });
    }
  }

  const changedParents = [...parentOverrides].filter(
    ([sourceId, parentSourceId]) => sources.get(sourceId)!.parentSourceId !== parentSourceId,
  );
  for (const [sourceId] of changedParents) {
    if (sources.get(sourceId)!.parentSourceId !== null) {
      domainOperations.push({ kind: 'SET_SOURCE_PARENT', sourceId, parentSourceId: null });
    }
  }
  for (const [sourceId, parentSourceId] of changedParents) {
    if (parentSourceId !== null) {
      domainOperations.push({ kind: 'SET_SOURCE_PARENT', sourceId, parentSourceId });
    }
  }
  return { domainOperations };
}

function portableAtLocator(
  snapshot: Pick<ProductSourceDomainSnapshot, 'items'>,
  sourceId: string,
  locator: string,
): readonly ProductLogicalItem[] {
  return snapshot.items.filter(
    (item) => item.sourceId === sourceId && item.relativeLocatorKey === locator,
  );
}

export function admitProductSourceCandidate(input: {
  readonly candidate: ProductSourceAcquisitionCandidate;
  readonly committed: Pick<ProductSourceDomainSnapshot, 'items'>;
  readonly priorItems: Readonly<
    Record<string, { readonly itemId: ItemId; readonly continuity: 'PRESENT' | 'ADMITTED_MISSING' }>
  >;
}): AdmittedProductSourceCandidate {
  const { candidate, committed, priorItems } = input;
  const observed = new Set<string>();
  const trustedMoves = new Map<string, string>();
  const trustedWitnessIds = new Set<string>();
  const consumedRenameWitnessIds: string[] = [];
  const items: KnowledgeMaterializationItem[] = [];
  const domainOperations: ProductSourceDomainOperation[] = [];

  for (const item of candidate.items) {
    if (observed.has(item.relativeLocatorKey)) fail('PRODUCT_SOURCE_DUPLICATE_OBSERVED_LOCATOR');
    observed.add(item.relativeLocatorKey);
    if (
      item.trustedPreviousLocatorKey &&
      item.trustedPreviousLocatorKey !== item.relativeLocatorKey
    ) {
      if (trustedMoves.has(item.trustedPreviousLocatorKey))
        fail('PRODUCT_SOURCE_DUPLICATE_TRUSTED_RENAME');
      trustedMoves.set(item.trustedPreviousLocatorKey, item.relativeLocatorKey);
    }
    if (
      (item.trustedPreviousLocatorKey === undefined) !==
      (item.trustedRenameWitnessId === undefined)
    ) {
      fail('PRODUCT_SOURCE_TRUSTED_RENAME_WITNESS_INVALID');
    }
    if (item.trustedRenameWitnessId) {
      if (trustedWitnessIds.has(item.trustedRenameWitnessId)) {
        fail('PRODUCT_SOURCE_DUPLICATE_TRUSTED_RENAME_WITNESS');
      }
      trustedWitnessIds.add(item.trustedRenameWitnessId);
    }
  }

  for (const item of candidate.items) {
    const trustedPrevious = item.trustedPreviousLocatorKey;
    const trustedBinding = trustedPrevious ? priorItems[trustedPrevious] : undefined;
    const currentBinding = priorItems[item.relativeLocatorKey];
    const currentBindingConsumedByMove = trustedMoves.has(item.relativeLocatorKey);
    const portableMatches = portableAtLocator(
      committed,
      candidate.source.sourceId,
      item.relativeLocatorKey,
    );
    if (portableMatches.length > 1) fail('PRODUCT_SOURCE_PORTABLE_LOCATOR_AMBIGUOUS');
    const portableMatch = portableMatches[0];
    const portableMatchIsConsumedMoveIdentity =
      currentBindingConsumedByMove && portableMatch?.itemId === currentBinding?.itemId;
    const currentPortableItem = currentBinding
      ? committed.items.find((portableItem) => portableItem.itemId === currentBinding.itemId)
      : undefined;
    const stalePresentBinding =
      currentBinding?.continuity === 'PRESENT' &&
      (currentPortableItem?.sourceId !== candidate.source.sourceId ||
        currentPortableItem?.relativeLocatorKey !== item.relativeLocatorKey);
    let itemId: ItemId;

    // Missing is availability, not retirement. Durable location remains the identity
    // authority unless this exact identity is consumed by a trusted move.
    if (portableMatch && !portableMatchIsConsumedMoveIdentity) {
      itemId = portableMatch.itemId;
    } else if (trustedBinding && trustedPrevious !== item.relativeLocatorKey) {
      itemId = trustedBinding.itemId;
      domainOperations.push({
        kind: 'SET_ITEM_LOCATION',
        itemId,
        sourceId: candidate.source.sourceId,
        relativeLocatorKey: item.relativeLocatorKey,
      });
    } else if (
      currentBinding?.continuity === 'PRESENT' &&
      !currentBindingConsumedByMove &&
      !stalePresentBinding
    ) {
      itemId = currentBinding.itemId;
    } else {
      itemId = createItemId();
      domainOperations.push({
        kind: 'REGISTER_ITEM',
        itemId,
        sourceId: candidate.source.sourceId,
        relativeLocatorKey: item.relativeLocatorKey,
      });
    }

    if (item.trustedRenameWitnessId) consumedRenameWitnessIds.push(item.trustedRenameWitnessId);
    items.push({
      itemId,
      relativeLocator: item.relativeLocator,
      relativeLocatorKey: item.relativeLocatorKey,
      presence: 'PRESENT',
      assetKind: item.assetKind,
      ...(item.sizeBytes === undefined ? {} : { sizeBytes: item.sizeBytes }),
      ...(item.mtimeMs === undefined ? {} : { mtimeMs: item.mtimeMs }),
      ...(item.birthtimeMs === undefined ? {} : { birthtimeMs: item.birthtimeMs }),
      ...(item.contentSha256 === undefined ? {} : { contentSha256: item.contentSha256 }),
      ...(item.contentRequired === undefined ? {} : { contentRequired: item.contentRequired }),
      ...(item.contentChanged === undefined ? {} : { contentChanged: item.contentChanged }),
      ...(item.contentChanged === false
        ? {}
        : {
            ...(item.markdown === undefined ? {} : { markdown: item.markdown }),
            ...(item.media === undefined ? {} : { media: item.media }),
          }),
    });
  }

  const presentItemIds = new Set(items.map(({ itemId }) => itemId));
  const itemAbsences = (candidate.confirmedAbsentLocatorKeys ?? []).flatMap(
    (relativeLocatorKey) => {
      const binding = priorItems[relativeLocatorKey];
      return binding?.continuity === 'PRESENT' && !presentItemIds.has(binding.itemId)
        ? [{ itemId: binding.itemId, relativeLocatorKey }]
        : [];
    },
  );

  return {
    source: candidate.source,
    ...(candidate.stage === undefined ? {} : { stage: candidate.stage }),
    availability: candidate.availability,
    binding: candidate.binding,
    scopeResult: candidate.scopeResult,
    negativeAdmission: candidate.negativeAdmission,
    items,
    itemAbsences,
    domainOperations,
    consumedRenameWitnessIds,
  };
}

export function materializationBatchForAdmission(
  libraryId: LibraryId,
  expectedBaseRevision: number,
  admission: AdmittedProductSourceCandidate,
  priorProductItemsById: ReadonlyMap<ItemId, CommittedProductItemFactById> = new Map(),
  revisionFloor = expectedBaseRevision,
): KnowledgeMaterializationBatch {
  return {
    libraryId,
    ...(admission.stage === undefined ? {} : { stage: admission.stage }),
    source: {
      sourceId: admission.source.sourceId,
      targetKind: admission.source.targetKind,
      availability: admission.availability,
      binding: admission.binding,
    },
    expectedBaseRevision,
    revisionFloor,
    scopeResult: admission.scopeResult,
    negativeAdmission: admission.negativeAdmission,
    items: admission.items.map((item) => {
      const prior = priorProductItemsById.get(item.itemId);
      return prior
        ? {
            ...item,
            expectedProductLocation: {
              sourceId: prior.sourceId,
              relativeLocatorKey: parseRelativeLocatorKey(prior.relativeLocatorKey),
              presence:
                prior.continuity === 'PRESENT'
                  ? ('PRESENT' as const)
                  : ('MISSING_ON_DEVICE' as const),
              ...(prior.lastSeenRevision === undefined
                ? {}
                : { lastSeenRevision: prior.lastSeenRevision }),
            },
          }
        : item;
    }),
    ...(admission.itemAbsences.length === 0 ? {} : { itemAbsences: admission.itemAbsences }),
  };
}
