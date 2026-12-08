/**
 * OWNER CONTRACT — Product committed-continuity read + projection Owner.
 * Owns: one Worker-local SQLite snapshot read of source_materialization.revision plus observed item rows
 * for one Source, and the canonical Product-row -> neutral committed continuity facts.
 * Does not own: Product writes, DeviceSourceState file I/O, App sequencing, public revisions,
 * ChangeFeed, recovery journals, or Source acquisition.
 */
import { visibleItemSQL } from '@/data/knowledge/product-asset-visibility';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import {
  parseAssetKind,
  parseItemPresence,
  parseSourceId,
  type AssetKind,
  type ItemPresence,
  type SourceId,
} from '@/core/knowledge/product-model';
import {
  parseRelativeLocatorKey,
  type RelativeLocatorKey,
} from '@/core/sources/relative-locator-key';
import { and, asc, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { hasMarkdownRepresentation, isMarkdownReadComplete } from '@/core/markdown';
import { drizzle } from 'drizzle-orm/node-sqlite';
import type { DatabaseSync } from 'node:sqlite';
import { knowledgeItems, knowledgeMeta, sourceMaterialization } from './product-schema';

export interface CommittedProductContinuityRow {
  readonly sourceId: SourceId;
  readonly itemId: string;
  readonly relativeLocatorKey: string;
  readonly presence: string;
  readonly assetKind?: string;
  readonly sizeBytes?: number | null;
  readonly mtimeMs?: number | null;
  readonly birthtimeMs?: number | null;
  readonly contentSha256?: string | null;
  readonly contentFactsRevision?: number | null;
  readonly lastSeenRevision: number;
  readonly markdownProjectionVersion?: number | null;
  readonly metadataOrderJson?: string | null;
  readonly markdownPropertiesCoverage?: string | null;
  readonly markdownReferencesCoverage?: string | null;
  readonly markdownBodyRangeFactsJson?: string | null;
}

export interface CommittedProductItemFact {
  readonly itemId: ReturnType<typeof parseItemId>;
  readonly continuity: 'PRESENT' | 'ADMITTED_MISSING';
  readonly assetKind: AssetKind;
  readonly sizeBytes: number | null;
  readonly mtimeMs: number | null;
  readonly birthtimeMs?: number | null;
  readonly contentSha256: string | null;
  readonly contentFactsRevision?: number | null;
  readonly lastSeenRevision?: number;
  readonly markdownProjectionComplete?: boolean;
}

export interface CommittedProductContinuityFact {
  readonly itemId: ItemId;
  readonly continuity: 'PRESENT' | 'ADMITTED_MISSING';
}

export interface CommittedProductContinuitySnapshot {
  readonly sourceId: SourceId;
  readonly committedRevision: number;
  readonly itemRows: readonly CommittedProductContinuityRow[];
}

export interface CommittedProductRevision {
  readonly sourceId: SourceId;
  readonly committedRevision: number;
}

export interface CommittedProductItemFactById extends CommittedProductItemFact {
  readonly sourceId: SourceId;
  readonly relativeLocatorKey: string;
}

/** Prior content is reusable only after Host digest verification; UNKNOWN is not presence authority. */
export type CommittedProductContentBaselineById = Omit<
  CommittedProductItemFactById,
  'continuity'
> & {
  readonly continuity: CommittedProductItemFactById['continuity'] | 'UNKNOWN';
};

export interface ProductKnowledgeIdentityFacts {
  readonly libraryId: string | undefined;
  readonly productSchemaVersion: string | undefined;
  readonly materializationRecipeVersion: string | undefined;
  readonly productGenerationId: string | undefined;
}

export interface ProductCommittedItemLocationFact {
  readonly itemId: ItemId;
  readonly sourceId: SourceId;
  readonly relativeLocatorKey: RelativeLocatorKey;
  readonly presence: ItemPresence;
}

const PRODUCT_COMMITTED_ITEM_LOCATION_PAGE_SIZE = 400;

/** Product-owned committed identity read for direct consumers such as Search setup. */
export function readProductKnowledgeIdentityFacts(
  database: DatabaseSync,
): ProductKnowledgeIdentityFacts {
  const keys = [
    'library_id',
    'product_schema_version',
    'materialization_recipe_version',
    'product_generation_id',
  ] as const;
  const db = drizzle({ client: database });
  const values = new Map(
    db
      .select({ key: knowledgeMeta.key, value: knowledgeMeta.value })
      .from(knowledgeMeta)
      .where(inArray(knowledgeMeta.key, [...keys]))
      .all()
      .map((row) => [row.key, row.value] as const),
  );
  return {
    libraryId: values.get('library_id'),
    productSchemaVersion: values.get('product_schema_version'),
    materializationRecipeVersion: values.get('materialization_recipe_version'),
    productGenerationId: values.get('product_generation_id'),
  };
}

/** Product-owned committed revision read. Null means the Source has no committed Product revision. */
export function readProductSourceRevision(
  database: DatabaseSync,
  sourceIdInput: SourceId,
): number | null {
  const sourceId = parseSourceId(sourceIdInput);
  const db = drizzle({ client: database });
  return (
    db
      .select({ revision: sourceMaterialization.revision })
      .from(sourceMaterialization)
      .where(eq(sourceMaterialization.sourceId, sourceId))
      .get()?.revision ?? null
  );
}

/** Bounded Product-owned location read so consumers do not bind to the physical items table. */
export function readProductCommittedItemLocationFacts(
  database: DatabaseSync,
  itemIdsInput: readonly ItemId[],
): readonly ProductCommittedItemLocationFact[] {
  const itemIds = [...new Set(itemIdsInput.map(parseItemId))];
  if (itemIds.length === 0) return [];
  const db = drizzle({ client: database });
  const facts: ProductCommittedItemLocationFact[] = [];
  for (
    let offset = 0;
    offset < itemIds.length;
    offset += PRODUCT_COMMITTED_ITEM_LOCATION_PAGE_SIZE
  ) {
    const page = itemIds.slice(offset, offset + PRODUCT_COMMITTED_ITEM_LOCATION_PAGE_SIZE);
    facts.push(
      ...db
        .select({
          itemId: knowledgeItems.itemId,
          sourceId: knowledgeItems.sourceId,
          relativeLocatorKey: knowledgeItems.relativeLocatorKey,
          presence: knowledgeItems.presence,
        })
        .from(knowledgeItems)
        .where(inArray(knowledgeItems.itemId, page))
        .all()
        .map((row) => ({
          itemId: parseItemId(row.itemId),
          sourceId: parseSourceId(row.sourceId),
          relativeLocatorKey: parseRelativeLocatorKey(row.relativeLocatorKey),
          presence: parseItemPresence(row.presence),
        })),
    );
  }
  return facts;
}

function fail(code: string): never {
  throw new Error(code);
}

function parsePositiveRevision(value: unknown, code: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) fail(code);
  return value as number;
}

export function runCommittedProductContinuityOperation(
  database: DatabaseSync,
  payload: { readonly mode: 'list-revisions'; readonly completedDiscoveryOnly?: boolean },
): readonly CommittedProductRevision[];
export function runCommittedProductContinuityOperation(
  database: DatabaseSync,
  payload: { readonly sourceId: unknown },
): CommittedProductContinuitySnapshot | null;
export function runCommittedProductContinuityOperation(
  database: DatabaseSync,
  payload: {
    readonly mode: 'read-items-by-id';
    readonly itemIds: readonly unknown[];
    readonly visibleOnly?: boolean;
  },
): readonly CommittedProductItemFactById[];
export function runCommittedProductContinuityOperation(
  database: DatabaseSync,
  payload: { readonly mode: 'read-content-baselines-by-id'; readonly itemIds: readonly unknown[] },
): readonly CommittedProductContentBaselineById[];
export function runCommittedProductContinuityOperation(
  database: DatabaseSync,
  payload: unknown,
):
  | CommittedProductContinuitySnapshot
  | readonly CommittedProductRevision[]
  | readonly CommittedProductContentBaselineById[]
  | null;
export function runCommittedProductContinuityOperation(
  database: DatabaseSync,
  payload: unknown,
):
  | CommittedProductContinuitySnapshot
  | readonly CommittedProductRevision[]
  | readonly CommittedProductContentBaselineById[]
  | null {
  if (
    typeof payload === 'object' &&
    payload !== null &&
    'mode' in payload &&
    ['read-items-by-id', 'read-content-baselines-by-id'].includes(
      String((payload as { readonly mode?: unknown }).mode),
    )
  ) {
    if (
      !('itemIds' in payload) ||
      !Array.isArray((payload as { readonly itemIds?: unknown }).itemIds)
    ) {
      fail('PRODUCT_CONTINUITY_ITEM_IDS_INVALID');
    }
    const itemIds = [
      ...new Set((payload as { readonly itemIds: readonly unknown[] }).itemIds.map(parseItemId)),
    ];
    if (itemIds.length === 0) return [];
    const db = drizzle({ client: database });
    const rows: CommittedProductContinuityRow[] = [];
    for (let offset = 0; offset < itemIds.length; offset += 400) {
      const page = itemIds.slice(offset, offset + 400);
      rows.push(
        ...db
          .select({
            sourceId: knowledgeItems.sourceId,
            itemId: knowledgeItems.itemId,
            relativeLocatorKey: knowledgeItems.relativeLocatorKey,
            presence: knowledgeItems.presence,
            assetKind: knowledgeItems.assetKind,
            sizeBytes: knowledgeItems.sizeBytes,
            mtimeMs: knowledgeItems.mtimeMs,
            birthtimeMs: knowledgeItems.birthtimeMs,
            contentSha256: knowledgeItems.contentSha256,
            contentFactsRevision: knowledgeItems.contentFactsRevision,
            markdownProjectionVersion: knowledgeItems.markdownProjectionVersion,
            metadataOrderJson: knowledgeItems.metadataOrderJson,
            markdownPropertiesCoverage: knowledgeItems.markdownPropertiesCoverage,
            markdownReferencesCoverage: knowledgeItems.markdownReferencesCoverage,
            markdownBodyRangeFactsJson: knowledgeItems.markdownBodyRangeFactsJson,
            lastSeenRevision: knowledgeItems.lastSeenRevision,
          })
          .from(knowledgeItems)
          .where(
            and(
              inArray(knowledgeItems.itemId, page),
              'visibleOnly' in payload && payload.visibleOnly === true
                ? visibleItemSQL()
                : undefined,
            ),
          )
          .orderBy(asc(knowledgeItems.itemId))
          .all()
          .map((row) => ({ ...row, sourceId: parseSourceId(row.sourceId) })),
      );
    }
    const byItem = new Map<ItemId, CommittedProductContinuityRow>();
    for (const row of rows) {
      const itemId = parseItemId(row.itemId);
      if (byItem.has(itemId)) fail('PRODUCT_CONTINUITY_DUPLICATE_ITEM');
      parseItemPresence(row.presence);
      byItem.set(itemId, row);
    }
    return itemIds.flatMap((itemId) => {
      const row = byItem.get(itemId);
      if (
        !row ||
        (row.presence === 'UNKNOWN' &&
          ((payload as { mode: string }).mode !== 'read-content-baselines-by-id' ||
            row.contentSha256 === null))
      )
        return [];
      return [
        {
          ...itemFact(row, row.presence === 'PRESENT' ? 'PRESENT' : 'ADMITTED_MISSING'),
          ...(row.presence === 'UNKNOWN' ? { continuity: 'UNKNOWN' as const } : {}),
          sourceId: parseSourceId(row.sourceId),
          relativeLocatorKey: parseRelativeLocatorKey(row.relativeLocatorKey),
        },
      ];
    });
  }

  if (
    typeof payload === 'object' &&
    payload !== null &&
    'mode' in payload &&
    (payload as { readonly mode?: unknown }).mode === 'list-revisions'
  ) {
    const completedDiscoveryOnly = (payload as { completedDiscoveryOnly?: unknown })
      .completedDiscoveryOnly;
    if (completedDiscoveryOnly !== undefined && typeof completedDiscoveryOnly !== 'boolean')
      fail('PRODUCT_CONTINUITY_REQUEST_INVALID');
    const db = drizzle({ client: database });
    const rows = db
      .select({
        sourceId: sourceMaterialization.sourceId,
        committedRevision: sourceMaterialization.revision,
      })
      .from(sourceMaterialization)
      .where(
        completedDiscoveryOnly
          ? isNotNull(sourceMaterialization.completedDiscoveryRevision)
          : undefined,
      )
      .orderBy(asc(sourceMaterialization.sourceId))
      .all();
    return rows.map((row) => ({
      sourceId: parseSourceId(row.sourceId),
      committedRevision: parsePositiveRevision(
        row.committedRevision,
        'PRODUCT_CONTINUITY_REVISION_INVALID',
      ),
    }));
  }

  const sourceId = parseSourceId(
    typeof payload === 'object' && payload !== null && 'sourceId' in payload
      ? (payload as { readonly sourceId: unknown }).sourceId
      : undefined,
  );
  const db = drizzle({ client: database });
  return db.transaction(
    (tx) => {
      const materialization = tx
        .select({ revision: sourceMaterialization.revision })
        .from(sourceMaterialization)
        .where(eq(sourceMaterialization.sourceId, sourceId))
        .get();
      if (!materialization) return null;
      const rows = tx
        .select({
          sourceId: knowledgeItems.sourceId,
          itemId: knowledgeItems.itemId,
          relativeLocatorKey: knowledgeItems.relativeLocatorKey,
          presence: knowledgeItems.presence,
          assetKind: knowledgeItems.assetKind,
          sizeBytes: knowledgeItems.sizeBytes,
          mtimeMs: knowledgeItems.mtimeMs,
          birthtimeMs: knowledgeItems.birthtimeMs,
          contentSha256: knowledgeItems.contentSha256,
          contentFactsRevision: knowledgeItems.contentFactsRevision,
          markdownProjectionVersion: knowledgeItems.markdownProjectionVersion,
          metadataOrderJson: knowledgeItems.metadataOrderJson,
          markdownPropertiesCoverage: knowledgeItems.markdownPropertiesCoverage,
          markdownReferencesCoverage: knowledgeItems.markdownReferencesCoverage,
          markdownBodyRangeFactsJson: knowledgeItems.markdownBodyRangeFactsJson,
          lastSeenRevision: knowledgeItems.lastSeenRevision,
        })
        .from(knowledgeItems)
        // Main identity/location may commit before local acquisition. UNKNOWN carries no physical
        // continuity authority; its identity remains in the committed Domain read.
        .where(and(eq(knowledgeItems.sourceId, sourceId), ne(knowledgeItems.presence, 'UNKNOWN')))
        .orderBy(asc(knowledgeItems.relativeLocatorKey), asc(knowledgeItems.itemId))
        .all()
        .map((row) => ({ ...row, sourceId: parseSourceId(row.sourceId) }));
      return {
        sourceId,
        committedRevision: parsePositiveRevision(
          materialization.revision,
          'PRODUCT_CONTINUITY_REVISION_INVALID',
        ),
        itemRows: rows,
      };
    },
    { behavior: 'deferred' },
  );
}

export function projectCommittedProductContinuity(
  snapshot: CommittedProductContinuitySnapshot,
): Readonly<Record<string, CommittedProductContinuityFact>> {
  return Object.fromEntries(
    Object.entries(selectCommittedProductRows(snapshot)).map(([locator, selected]) => [
      locator,
      { itemId: parseItemId(selected.row.itemId), continuity: selected.continuity },
    ]),
  );
}

export function projectCommittedProductItemFacts(
  snapshot: CommittedProductContinuitySnapshot,
): Readonly<Record<string, CommittedProductItemFact>> {
  return Object.fromEntries(
    Object.entries(selectCommittedProductRows(snapshot)).map(([locator, selected]) => [
      locator,
      itemFact(selected.row, selected.continuity),
    ]),
  );
}

function selectCommittedProductRows(snapshot: CommittedProductContinuitySnapshot): Readonly<
  Record<
    string,
    {
      readonly row: CommittedProductContinuityRow;
      readonly continuity: CommittedProductItemFact['continuity'];
    }
  >
> {
  const sourceId = parseSourceId(snapshot.sourceId);
  parsePositiveRevision(snapshot.committedRevision, 'PRODUCT_CONTINUITY_REVISION_INVALID');
  const groups = new Map<string, CommittedProductContinuityRow[]>();
  const seenItemIds = new Set<string>();

  for (const row of snapshot.itemRows) {
    if (parseSourceId(row.sourceId) !== sourceId) fail('PRODUCT_CONTINUITY_SOURCE_MISMATCH');
    const itemId = parseItemId(row.itemId);
    if (seenItemIds.has(itemId)) fail('PRODUCT_CONTINUITY_DUPLICATE_ITEM');
    seenItemIds.add(itemId);
    const locator = parseRelativeLocatorKey(row.relativeLocatorKey);
    parseItemPresence(row.presence);
    parsePositiveRevision(row.lastSeenRevision, 'PRODUCT_CONTINUITY_LAST_SEEN_INVALID');
    const list = groups.get(locator) ?? [];
    list.push(row);
    groups.set(locator, list);
  }

  const projected: Record<
    string,
    {
      readonly row: CommittedProductContinuityRow;
      readonly continuity: CommittedProductItemFact['continuity'];
    }
  > = {};
  for (const [locator, rows] of groups) {
    if (rows.some((row) => row.presence === 'UNKNOWN')) {
      fail('PRODUCT_CONTINUITY_UNKNOWN');
    }
    const present = rows.filter((row) => row.presence === 'PRESENT');
    if (present.length > 1) fail('PRODUCT_CONTINUITY_DUPLICATE_PRESENT');
    if (present.length === 1) {
      projected[locator] = { row: present[0]!, continuity: 'PRESENT' };
      continue;
    }
    const missing = rows.filter((row) => row.presence === 'MISSING_ON_DEVICE');
    if (missing.length === 0) fail('PRODUCT_CONTINUITY_LOCATOR_UNRESOLVED');
    const greatest = Math.max(...missing.map((row) => row.lastSeenRevision));
    const winners = missing.filter((row) => row.lastSeenRevision === greatest);
    if (winners.length !== 1) fail('PRODUCT_CONTINUITY_MISSING_REVISION_TIE');
    projected[locator] = { row: winners[0]!, continuity: 'ADMITTED_MISSING' };
  }
  return projected;
}

export function itemFact(
  row: CommittedProductContinuityRow,
  continuity: CommittedProductItemFact['continuity'],
): CommittedProductItemFact {
  if (
    row.assetKind === undefined ||
    row.sizeBytes === undefined ||
    row.mtimeMs === undefined ||
    row.contentSha256 === undefined
  ) {
    fail('PRODUCT_CONTINUITY_ITEM_FACTS_MISSING');
  }
  if (row.sizeBytes !== null && (!Number.isSafeInteger(row.sizeBytes) || row.sizeBytes < 0)) {
    fail('PRODUCT_CONTINUITY_SIZE_INVALID');
  }
  if (row.mtimeMs !== null && !Number.isFinite(row.mtimeMs)) {
    fail('PRODUCT_CONTINUITY_MTIME_INVALID');
  }
  if (row.birthtimeMs != null && !Number.isFinite(row.birthtimeMs)) {
    fail('PRODUCT_CONTINUITY_BIRTHTIME_INVALID');
  }
  if (row.contentSha256 !== null && !/^[0-9a-f]{64}$/u.test(row.contentSha256)) {
    fail('PRODUCT_CONTINUITY_CONTENT_SHA256_INVALID');
  }
  return {
    itemId: parseItemId(row.itemId),
    continuity,
    assetKind: parseAssetKind(row.assetKind),
    sizeBytes: row.sizeBytes,
    mtimeMs: row.mtimeMs,
    birthtimeMs: row.birthtimeMs ?? null,
    contentSha256: row.contentSha256,
    contentFactsRevision: row.contentFactsRevision ?? null,
    lastSeenRevision: row.lastSeenRevision,
    ...(row.assetKind === 'MARKDOWN'
      ? {
          markdownProjectionComplete:
            hasMarkdownRepresentation(row) &&
            isMarkdownReadComplete(
              row.markdownProjectionVersion,
              row.markdownPropertiesCoverage,
              row.markdownReferencesCoverage,
            ),
        }
      : {}),
  };
}
