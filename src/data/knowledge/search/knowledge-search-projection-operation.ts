/**
 * OWNER CONTRACT — Worker-local read-only Product Search projection SQL operation.
 * Owns: bounded Drizzle reads of current Product reference/tags/metadata facts for Search.
 * Does not own: Product writes/schema/migrations, DB lifecycle, Markdown body, Search membership/currentness, ZB, or UI.
 * Every Product row reference passes through mapProductRowToKnowledgeItemReference().
 */
import { visibleItemSQL } from '@/data/knowledge/product-asset-visibility';
import { formatRegionName, resolveRegionCodesForQuery } from '@/i18n/format';
import { normalizeTag } from '@/core/tags/tag';
import { MARKDOWN_CONTENT_REFERENCE_KINDS } from '@/core/markdown';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import {
  parseSourceBindingKind,
  parseSourceId,
  type SourceId,
} from '@/core/knowledge/product-model';
import { parseRelativeLocatorKey } from '@/core/sources/relative-locator-key';
import { parseProductSourceTargetKind } from '@/core/knowledge/product-source-contract';
import type { DatabaseSync } from 'node:sqlite';
import { and, or, asc, eq, gt, inArray, sql, type SQL } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import {
  runKnowledgeSpaceMountVisibilityReadOperation,
  productItemLibraryVisibilitySQL,
  productBodyReferenceOwnerSQL,
} from '../knowledge-materialization-operation';
import type { KnowledgeSpaceMountVisibilityState } from '../space-mount-projection';
import {
  normalizeFileNameSearchTerm,
  type KnowledgeSearchHit,
  type KnowledgeSearchKanbanHit,
  type KnowledgeSearchRequest,
} from '@/core/knowledge/search-contract';
import { visibleAttachment } from '../1ku-kanban/attachment-membership';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { alias } from 'drizzle-orm/sqlite-core';
import {
  itemMedia,
  itemPropertyValues,
  itemTags,
  knowledgeItems,
  knowledgeSources,
  sourceBindings,
  sourceMaterialization,
  itemBodyReferences,
  itemDetails as card,
  ikuKanbanBoard as board,
  ikuKanbanList as list,
  ikuKanbanAttachment as attachment,
} from '@/data/knowledge/product-schema';
import { mapProductRowToKnowledgeItemReference } from '@/data/knowledge/product-row-reference-mapper';
import {
  deriveKnowledgeSearchTitle,
  KNOWLEDGE_SEARCH_RESOLVE_ITEMS_LIMIT,
  KNOWLEDGE_SEARCH_SOURCE_PAGE_LIMIT,
  type KnowledgeSearchBoundedProductProjectionRow,
  type KnowledgeSearchProductProjectionRow,
  type KnowledgeSearchRevisionPage,
  type KnowledgeSearchSourcePage,
  type KnowledgeSearchTextFile,
} from './search-document-projection';

const scopedEntry = (row: {
  cardId: string;
  number: number | null;
  title: string;
  updatedAt: number;
  boardId: string;
  boardName: string;
  listName: string;
}): KnowledgeSearchKanbanHit => ({
  target: { kind: 'kanban-card', boardId: row.boardId, cardId: row.cardId },
  number: row.number ?? 0,
  title: row.title,
  boardName: row.boardName,
  listName: row.listName,
  tags: [],
  metadataText: [],
  descriptionSnippet: null,
  matchKind: 'description',
  updatedAt: row.updatedAt,
});

const scopedRole = (id: string, desired: 'primary' | 'related') => {
  if (id.startsWith('vault:'))
    return sql`EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id=${card.bodyFileItemId} AND it.origin='FRONTMATTER' AND it.canonical_key=${id.slice(6)} AND ${desired}='related' AND NOT EXISTS (SELECT 1 FROM iku_kanban_card_label r JOIN iku_kanban_label l ON l.id=r.label_id JOIN global_tags t ON t.id=l.tag_id WHERE r.card_id=${card.id} AND r.role='primary' AND t.canonical_key=it.canonical_key))`;
  return sql`EXISTS (SELECT 1 FROM iku_kanban_label l JOIN global_tags t ON t.id=l.tag_id JOIN item_tags it ON it.item_id=${card.bodyFileItemId} AND it.canonical_key=t.canonical_key AND it.origin='FRONTMATTER' LEFT JOIN iku_kanban_card_label r ON r.card_id=${card.id} AND r.label_id=l.id WHERE l.id=${id} AND l.board_id=${list.boardId} AND coalesce(r.role,'related')=${desired})`;
};

interface ProductReferenceRow {
  readonly libraryVisible: boolean;
  readonly contentSearchable: boolean;
  readonly itemId: string;
  readonly sourceId: string;
  readonly relativeLocator: string;
  readonly relativeLocatorKey: string;
  readonly assetKind: string;
  readonly sourceAvailability: string;
  readonly itemPresence: string;
  readonly sizeBytes: number | null;
  readonly mtimeMs: number | null;
  readonly contentSha256: string | null;
  readonly contentFactsRevision: number | null;
  readonly markdownBodyRangeFactsJson: string | null;
  readonly markdownReferencesCoverage: string | null;
  readonly lastSeenRevision: number;
}

function fail(code: string): never {
  throw new Error(code);
}

function parseLimit(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > KNOWLEDGE_SEARCH_SOURCE_PAGE_LIMIT
  ) {
    fail('KNOWLEDGE_SEARCH_SOURCE_PAGE_LIMIT_INVALID');
  }
  return value as number;
}

function parseItemIds(value: unknown): ItemId[] {
  if (!Array.isArray(value) || value.length > KNOWLEDGE_SEARCH_RESOLVE_ITEMS_LIMIT) {
    fail('KNOWLEDGE_SEARCH_RESOLVE_ITEMS_INVALID');
  }
  const result: ItemId[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const itemId = parseItemId(raw);
    if (!seen.has(itemId)) {
      seen.add(itemId);
      result.push(itemId);
    }
  }
  return result;
}

function parseRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    fail('KNOWLEDGE_SEARCH_SOURCE_REVISION_INVALID');
  }
  return value;
}

function propertyValueText(row: {
  readonly valueKind: string;
  readonly textValue: string | null;
  readonly numberValue: number | null;
  readonly booleanValue: number | null;
  readonly dateValue: string | null;
  readonly datetimeValue: string | null;
}): string | null {
  switch (row.valueKind) {
    case 'BOOLEAN':
      return row.booleanValue === null ? null : row.booleanValue === 1 ? 'true' : 'false';
    case 'NUMBER':
      return row.numberValue === null ? null : String(row.numberValue);
    case 'DATE':
      return row.dateValue;
    case 'DATETIME':
      return row.datetimeValue;
    case 'TEXT':
    case 'TAG':
      return row.textValue;
    default:
      return null;
  }
}

function append(map: Map<string, string[]>, itemId: string, value: string): void {
  const values = map.get(itemId) ?? [];
  values.push(value);
  map.set(itemId, values);
}

function enrichRows(
  db: ReturnType<typeof drizzle>,
  rows: readonly ProductReferenceRow[],
): KnowledgeSearchBoundedProductProjectionRow[] {
  if (rows.length === 0) return [];
  const itemIds = rows.map((row) => row.itemId);
  const businessHits = new Map<string, KnowledgeSearchKanbanHit[]>();
  const linkedFileHits = new Map<
    string,
    import('@/core/knowledge/search-contract').KnowledgeSearchHit[]
  >();
  const addEntry = (itemId: string, hit: KnowledgeSearchKanbanHit) => {
    const entries = businessHits.get(itemId) ?? [];
    entries.push(hit);
    businessHits.set(itemId, entries);
  };
  const activeCards = and(
    eq(card.archived, false),
    eq(list.closed, false),
    eq(board.archived, false),
  );
  const entryFields = {
    cardId: card.id,
    number: card.number,
    title: card.title,
    updatedAt: card.updatedAt,
    boardId: board.id,
    boardName: board.name,
    listName: list.name,
  };

  for (const row of db
    .select({ ...entryFields, itemId: card.bodyFileItemId })
    .from(card)
    .innerJoin(list, eq(list.id, card.listId))
    .innerJoin(board, eq(board.id, list.boardId))
    .where(and(activeCards, inArray(card.bodyFileItemId, itemIds)))
    .all())
    addEntry(row.itemId!, scopedEntry(row));
  for (const row of db
    .select({
      ...entryFields,
      itemId: attachment.itemId,
      attachmentId: attachment.id,
      filename: attachment.filename,
    })
    .from(attachment)
    .innerJoin(card, eq(card.id, attachment.cardId))
    .innerJoin(list, eq(list.id, card.listId))
    .innerJoin(board, eq(board.id, list.boardId))
    .where(and(activeCards, visibleAttachment, inArray(attachment.itemId, itemIds)))
    .all()) {
    const hit = scopedEntry(row);
    addEntry(row.itemId!, {
      ...hit,
      target: { ...hit.target, attachmentId: row.attachmentId },
      title: row.filename,
      matchKind: 'title',
    });
  }

  for (const row of db
    .select({ ...entryFields, itemId: itemBodyReferences.targetItemId })
    .from(itemBodyReferences)
    .innerJoin(
      card,
      or(
        eq(card.bodyFileItemId, itemBodyReferences.itemId),
        sql`EXISTS (SELECT 1 FROM ${attachment} WHERE ${attachment.cardId}=${card.id} AND ${attachment.itemId}=${itemBodyReferences.itemId} AND ${visibleAttachment})`,
      ),
    )
    .innerJoin(list, eq(list.id, card.listId))
    .innerJoin(board, eq(board.id, list.boardId))
    .where(
      and(
        activeCards,
        inArray(itemBodyReferences.referenceKind, MARKDOWN_CONTENT_REFERENCE_KINDS),
        inArray(itemBodyReferences.targetItemId, itemIds),
      ),
    )
    .all()) {
    if (businessHits.get(row.itemId!)?.some((hit) => hit.target.cardId === row.cardId)) continue;
    const hit = scopedEntry(row),
      target = rows.find((item) => item.itemId === row.itemId)!;
    addEntry(row.itemId!, {
      ...hit,
      title: target.relativeLocator.split('/').at(-1)!,
      target: { ...hit.target, linkedItemId: row.itemId! },
      matchKind: 'title',
    });
  }
  const owner = alias(knowledgeItems, 'linked_owner'),
    ownerSource = alias(knowledgeSources, 'linked_owner_source');
  for (const row of db
    .select({
      targetItemId: itemBodyReferences.targetItemId,
      itemId: owner.itemId,
      sourceId: owner.sourceId,
      relativeLocator: owner.relativeLocator,
      assetKind: owner.assetKind,
      itemPresence: owner.presence,
      sourceAvailability: ownerSource.availability,
    })
    .from(itemBodyReferences)
    .innerJoin(owner, eq(owner.itemId, itemBodyReferences.itemId))
    .innerJoin(ownerSource, eq(ownerSource.sourceId, owner.sourceId))
    .where(
      and(
        inArray(itemBodyReferences.targetItemId, itemIds),
        inArray(itemBodyReferences.referenceKind, MARKDOWN_CONTENT_REFERENCE_KINDS),
        productItemLibraryVisibilitySQL(owner),
      ),
    )
    .all()) {
    const hits = linkedFileHits.get(row.targetItemId!) ?? [];
    if (!hits.some((hit) => hit.reference.itemId === row.itemId)) {
      const target = rows.find((item) => item.itemId === row.targetItemId)!;
      hits.push({
        reference: mapProductRowToKnowledgeItemReference(row),
        title: target.relativeLocator.split('/').at(-1)!,
        entryId: `body-attachment:${row.itemId}:${row.targetItemId}`,
        tags: [],
        metadataText: [],
      });
      linkedFileHits.set(row.targetItemId!, hits);
    }
  }

  const tagsByItem = new Map<string, string[]>();
  const seenTag = new Map<string, Set<string>>();
  const tagRows = db
    .select({
      itemId: itemTags.itemId,
      canonicalKey: itemTags.canonicalKey,
      origin: itemTags.origin,
    })
    .from(itemTags)
    .where(inArray(itemTags.itemId, itemIds))
    .orderBy(asc(itemTags.itemId), asc(itemTags.canonicalKey), asc(itemTags.origin))
    .all();
  for (const row of tagRows) {
    const seen = seenTag.get(row.itemId) ?? new Set<string>();
    if (!seen.has(row.canonicalKey)) {
      seen.add(row.canonicalKey);
      append(tagsByItem, row.itemId, row.canonicalKey);
    }
    seenTag.set(row.itemId, seen);
  }

  const metadataByItem = new Map<string, string[]>();
  const propertyRows = db
    .select({
      itemId: itemPropertyValues.itemId,
      propertyKey: itemPropertyValues.propertyKey,
      ordinal: itemPropertyValues.ordinal,
      valueKind: itemPropertyValues.valueKind,
      textValue: itemPropertyValues.textValue,
      numberValue: itemPropertyValues.numberValue,
      booleanValue: itemPropertyValues.booleanValue,
      dateValue: itemPropertyValues.dateValue,
      datetimeValue: itemPropertyValues.datetimeValue,
    })
    .from(itemPropertyValues)
    .where(inArray(itemPropertyValues.itemId, itemIds))
    .orderBy(
      asc(itemPropertyValues.itemId),
      asc(itemPropertyValues.propertyKey),
      asc(itemPropertyValues.ordinal),
    )
    .all();
  for (const row of propertyRows) {
    const value = propertyValueText(row);
    if (value !== null) {
      const text = `${row.propertyKey} ${value}`;
      append(metadataByItem, row.itemId, text);
    }
  }

  const mediaRows = db
    .select({
      itemId: itemMedia.itemId,
      mediaKind: itemMedia.mediaKind,
      format: itemMedia.format,
      mimeType: itemMedia.mimeType,
      capturedAt: itemMedia.capturedAt,
      cameraMake: itemMedia.cameraMake,
      cameraModel: itemMedia.cameraModel,
    })
    .from(itemMedia)
    .where(inArray(itemMedia.itemId, itemIds))
    .orderBy(asc(itemMedia.itemId))
    .all();
  for (const row of mediaRows) {
    append(metadataByItem, row.itemId, `mediaKind ${row.mediaKind}`);
    append(metadataByItem, row.itemId, `format ${row.format}`);
    if (row.mimeType) append(metadataByItem, row.itemId, `mimeType ${row.mimeType}`);
    if (row.capturedAt) append(metadataByItem, row.itemId, `capturedAt ${row.capturedAt}`);
    if (row.cameraMake) append(metadataByItem, row.itemId, `cameraMake ${row.cameraMake}`);
    if (row.cameraModel) append(metadataByItem, row.itemId, `cameraModel ${row.cameraModel}`);
  }

  return rows.map((row) => {
    const reference = mapProductRowToKnowledgeItemReference(row);
    return {
      reference,
      relativeLocatorKey: parseRelativeLocatorKey(row.relativeLocatorKey),
      lastSeenRevision: row.lastSeenRevision,
      contentSha256: row.contentSha256,
      contentFactsRevision: row.contentFactsRevision,
      markdownBodyRangeFactsJson: row.markdownBodyRangeFactsJson,
      markdownReferencesCoverage: row.markdownReferencesCoverage,
      sizeBytes: row.sizeBytes,
      mtimeMs: row.mtimeMs,
      title: deriveKnowledgeSearchTitle(reference.relativeLocator),
      tags: tagsByItem.get(row.itemId) ?? [],
      metadataText: metadataByItem.get(row.itemId) ?? [],
      libraryVisible: row.libraryVisible,
      contentSearchable: row.contentSearchable,
      businessHits: businessHits.get(row.itemId) ?? [],
      linkedFileHits: linkedFileHits.get(row.itemId) ?? [],
    };
  });
}

/** SQL pushdown execution form of Product Space/Mount visibility semantics from space-mount-projection.ts. */
export function libraryVisibilityPredicate(): SQL {
  return productItemLibraryVisibilitySQL();
}

export function kanbanRolePredicate(
  request: Pick<KnowledgeSearchRequest, 'primaryLabelId' | 'relatedLabelIds'>,
): SQL {
  return and(
    request.primaryLabelId ? scopedRole(request.primaryLabelId, 'primary') : sql`1`,
    ...(request.relatedLabelIds ?? []).map((id) => scopedRole(id, 'related')),
  )!;
}

export function taskEligibilityPredicate(
  request: Pick<KnowledgeSearchRequest, 'primaryLabelId' | 'relatedLabelIds'> = {},
): SQL {
  return sql`EXISTS (SELECT 1 FROM ${card} JOIN ${list} ON ${list.id}=${card.listId} JOIN ${board} ON ${board.id}=${list.boardId} WHERE ${card.bodyFileItemId}=${knowledgeItems.itemId} AND ${card.archived}=0 AND ${list.closed}=0 AND ${board.archived}=0 AND ${kanbanRolePredicate(request)})`;
}

export function attachmentEligibilityPredicate(): SQL {
  return or(
    sql`EXISTS (SELECT 1 FROM ${attachment} JOIN ${card} ON ${card.id}=${attachment.cardId} JOIN ${list} ON ${list.id}=${card.listId} JOIN ${board} ON ${board.id}=${list.boardId} WHERE ${attachment.itemId}=${knowledgeItems.itemId} AND ${visibleAttachment} AND ${card.archived}=0 AND ${list.closed}=0 AND ${board.archived}=0)`,
    sql`EXISTS (SELECT 1 FROM item_body_references r JOIN items p ON p.item_id=r.item_id WHERE ${inArray(sql`r.reference_kind`, MARKDOWN_CONTENT_REFERENCE_KINDS)} AND r.target_item_id=${knowledgeItems.itemId} AND ${productBodyReferenceOwnerSQL({ itemId: sql.raw('p.item_id'), sourceId: sql.raw('p.source_id'), relativeLocatorKey: sql.raw('p.relative_locator_key'), presence: sql.raw('p.presence') })})`,
  )!;
}

export function globalVisibilityPredicate(): SQL {
  return or(
    libraryVisibilityPredicate(),
    taskEligibilityPredicate(),
    attachmentEligibilityPredicate(),
  )!;
}

export function runSearchMediaLocationHits(
  database: DatabaseSync,
  input: { readonly request: KnowledgeSearchRequest; readonly limit: number },
): readonly KnowledgeSearchHit[] {
  const { request, limit } = input;
  const kinds = (['IMAGE', 'VIDEO', 'AUDIO'] as const).filter(
    (kind) => !request.assetKinds || request.assetKinds.includes(kind),
  );
  if (!kinds.length || (request.field && request.field !== 'tag' && request.field !== 'file'))
    return [];
  const tagKey = normalizeTag(request.query);
  const fileKey = normalizeFileNameSearchTerm(request.query);
  const allowTags = request.field !== 'file' && tagKey.length > 0;
  const allowFiles = request.field !== 'tag' && fileKey.length > 0;
  if (!allowTags && !allowFiles) return [];
  const codes = allowTags ? resolveRegionCodesForQuery(request.query) : [];
  const tagMatch = allowTags
    ? sql<string | null>`(select ${itemTags.canonicalKey} from ${itemTags}
      where ${itemTags.itemId} = ${knowledgeItems.itemId} and instr(${itemTags.canonicalKey}, ${tagKey}) > 0
      order by ${itemTags.canonicalKey} limit 1)`
    : sql<null>`null`;
  const fileMatch = allowFiles
    ? sql<number>`instr(${knowledgeItems.fileNameKey}, ${fileKey})`
    : sql<number>`0`;
  const rows = drizzle({ client: database })
    .select({
      itemId: knowledgeItems.itemId,
      sourceId: knowledgeItems.sourceId,
      relativeLocator: knowledgeItems.relativeLocator,
      assetKind: knowledgeItems.assetKind,
      sourceAvailability: knowledgeSources.availability,
      itemPresence: knowledgeItems.presence,
      city: itemMedia.geoCity,
      cityZh: itemMedia.geoCityZh,
      state: itemMedia.geoState,
      stateZh: itemMedia.geoStateZh,
      country: itemMedia.geoCountry,
      countryCode: itemMedia.geoCountryCode,
      tagMatch,
      fileMatch,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .leftJoin(itemMedia, eq(itemMedia.itemId, knowledgeItems.itemId))
    .where(
      and(
        globalVisibilityPredicate(),
        visibleItemSQL(),
        eq(knowledgeItems.presence, 'PRESENT'),
        eq(knowledgeSources.availability, 'AVAILABLE'),
        inArray(knowledgeItems.assetKind, kinds),
        or(
          allowTags ? sql`${tagMatch} is not null` : undefined,
          codes.length ? inArray(itemMedia.geoCountryCode, codes) : undefined,
          allowFiles ? sql`${fileMatch} > 0` : undefined,
        ),
      ),
    )
    .orderBy(asc(knowledgeItems.itemId))
    .limit(limit)
    .all();
  return rows.map((row) => {
    const file = row.relativeLocator.split('/').at(-1)!;
    let field: 'file' | 'tag' = 'file';
    let value = file;
    if (row.tagMatch) {
      field = 'tag';
      value =
        [row.city, row.cityZh, row.state, row.stateZh, row.country].find(
          (name) => name && normalizeTag(name) === row.tagMatch,
        ) ?? row.tagMatch;
    } else if (row.countryCode && codes.includes(row.countryCode)) {
      field = 'tag';
      value =
        [
          formatRegionName(row.countryCode, request.locale),
          formatRegionName(row.countryCode, request.locale === 'zh-CN' ? 'en' : 'zh-CN'),
          row.countryCode,
        ].find((name) => name && normalizeTag(name) === tagKey) ?? request.query;
    }
    const key = field === 'file' ? fileKey : tagKey;
    const lower = field === 'file' ? value.normalize('NFC').toLowerCase() : value.toLowerCase();
    const start = lower.length === value.length ? lower.indexOf(key) : -1;
    const ranges =
      start >= 0
        ? [{ start, end: start + key.length }]
        : field === 'tag' && normalizeTag(value) === key
          ? [{ start: 0, end: value.length }]
          : [];
    return {
      reference: mapProductRowToKnowledgeItemReference(row),
      title: file,
      tags: [],
      metadataText: [],
      fieldMatch: { field, value, ranges },
    };
  });
}

export function readSearchEligibility(
  database: DatabaseSync,
  sourceIds: readonly SourceId[],
): readonly KnowledgeSpaceMountVisibilityState[] {
  const db = drizzle({ client: database });
  return runKnowledgeSpaceMountVisibilityReadOperation(database, { sourceIds }).map((state) => {
    const members = db
      .select({ itemId: knowledgeItems.itemId, full: taskEligibilityPredicate().mapWith(Boolean) })
      .from(knowledgeItems)
      .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
      .where(
        and(
          eq(knowledgeItems.sourceId, state.sourceId),
          or(taskEligibilityPredicate(), attachmentEligibilityPredicate()),
        ),
      )
      .orderBy(asc(knowledgeItems.itemId))
      .all();
    return {
      ...state,
      visibilityFingerprint: members.length
        ? createHash('sha256')
            .update(state.visibilityFingerprint)
            .update(JSON.stringify(members))
            .digest('hex')
        : state.visibilityFingerprint,
    };
  });
}

function selectReferenceRows(
  db: ReturnType<typeof drizzle>,
  sourceId: SourceId,
  afterItemId: ItemId | undefined,
  limit: number,
  revision?: number,
): ProductReferenceRow[] {
  const predicates = [eq(knowledgeItems.sourceId, sourceId), globalVisibilityPredicate()];
  if (afterItemId) predicates.push(gt(knowledgeItems.itemId, afterItemId));
  if (revision !== undefined) predicates.push(eq(knowledgeItems.lastSeenRevision, revision));
  const predicate = predicates.length === 1 ? predicates[0]! : and(...predicates)!;
  return db
    .select({
      itemId: knowledgeItems.itemId,
      sourceId: knowledgeItems.sourceId,
      relativeLocator: knowledgeItems.relativeLocator,
      relativeLocatorKey: knowledgeItems.relativeLocatorKey,
      assetKind: knowledgeItems.assetKind,
      libraryVisible: libraryVisibilityPredicate().mapWith(Boolean),
      contentSearchable: contentSearchablePredicate().mapWith(Boolean),
      sourceAvailability: knowledgeSources.availability,
      itemPresence: knowledgeItems.presence,
      sizeBytes: knowledgeItems.sizeBytes,
      mtimeMs: knowledgeItems.mtimeMs,
      contentSha256: knowledgeItems.contentSha256,
      contentFactsRevision: knowledgeItems.contentFactsRevision,
      markdownBodyRangeFactsJson: knowledgeItems.markdownBodyRangeFactsJson,
      markdownReferencesCoverage: knowledgeItems.markdownReferencesCoverage,
      lastSeenRevision: knowledgeItems.lastSeenRevision,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .where(predicate)
    .orderBy(asc(knowledgeItems.itemId))
    .limit(limit + 1)
    .all();
}

function visibleReferenceRowsPage(
  db: ReturnType<typeof drizzle>,
  sourceId: SourceId,
  afterItemId: ItemId | undefined,
  limit: number,
  revision?: number,
): { readonly rows: ProductReferenceRow[]; readonly nextAfterItemId?: ItemId } {
  const raw = selectReferenceRows(db, sourceId, afterItemId, limit, revision);
  const rows = raw.slice(0, limit);
  return {
    rows,
    ...(raw.length > limit && rows.length > 0
      ? { nextAfterItemId: parseItemId(rows[rows.length - 1]!.itemId) }
      : {}),
  };
}

function assertRevisionAndBinding(
  db: ReturnType<typeof drizzle>,
  sourceId: SourceId,
  revision: number,
): Pick<KnowledgeSearchRevisionPage, 'sourceId' | 'revision' | 'binding'> {
  const currentRevision = db
    .select({ revision: sourceMaterialization.revision })
    .from(sourceMaterialization)
    .where(eq(sourceMaterialization.sourceId, sourceId))
    .get()?.revision;
  if (currentRevision !== revision) fail('KNOWLEDGE_SEARCH_SOURCE_REVISION_MISMATCH');
  return { sourceId, revision, ...readSourceBinding(db, sourceId) };
}

function contentSearchablePredicate(): SQL {
  return or(libraryVisibilityPredicate(), taskEligibilityPredicate())!;
}

function mapSourceBinding(row: {
  bindingKind: string;
  locator: string;
  locatorKey: string;
  rootRealPath: string | null;
  targetKind: string;
}): NonNullable<KnowledgeSearchSourcePage['binding']> {
  return {
    targetKind: parseProductSourceTargetKind(row.targetKind),
    kind: parseSourceBindingKind(row.bindingKind),
    locator: row.locator,
    locatorKey: row.locatorKey,
    ...(row.rootRealPath === null ? {} : { rootRealPath: row.rootRealPath }),
  };
}

function readSourceBinding(
  db: ReturnType<typeof drizzle>,
  sourceId: SourceId,
): Pick<KnowledgeSearchSourcePage, 'binding'> {
  const bindingRow = db
    .select({
      bindingKind: sourceBindings.bindingKind,
      locator: sourceBindings.locator,
      locatorKey: sourceBindings.locatorKey,
      rootRealPath: sourceBindings.rootRealPath,
      targetKind: knowledgeSources.targetKind,
    })
    .from(sourceBindings)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, sourceBindings.sourceId))
    .where(eq(sourceBindings.sourceId, sourceId))
    .get();
  if (!bindingRow) return {};
  return { binding: mapSourceBinding(bindingRow) };
}

/** FileNode/resolve input for the text engine; one authorized file list, no per-Source RPC walk. */
function readTextFiles(db: ReturnType<typeof drizzle>): readonly KnowledgeSearchTextFile[] {
  return db
    .select({
      itemId: knowledgeItems.itemId,
      sourceId: knowledgeItems.sourceId,
      relativeLocator: knowledgeItems.relativeLocator,
      assetKind: knowledgeItems.assetKind,
      sourceAvailability: knowledgeSources.availability,
      itemPresence: knowledgeItems.presence,
      contentFactsRevision: knowledgeItems.contentFactsRevision,
      markdownBodyRangeFactsJson: knowledgeItems.markdownBodyRangeFactsJson,
      bindingKind: sourceBindings.bindingKind,
      locator: sourceBindings.locator,
      locatorKey: sourceBindings.locatorKey,
      rootRealPath: sourceBindings.rootRealPath,
      targetKind: knowledgeSources.targetKind,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .innerJoin(sourceMaterialization, eq(sourceMaterialization.sourceId, knowledgeItems.sourceId))
    .leftJoin(sourceBindings, eq(sourceBindings.sourceId, knowledgeItems.sourceId))
    .where(
      and(
        eq(knowledgeItems.assetKind, 'MARKDOWN'),
        eq(knowledgeItems.presence, 'PRESENT'),
        eq(knowledgeSources.availability, 'AVAILABLE'),
        visibleItemSQL(),
        contentSearchablePredicate(),
      ),
    )
    .orderBy(asc(knowledgeItems.itemId))
    .all()
    .map((row) => {
      if (row.bindingKind === null || row.locator === null || row.locatorKey === null)
        return fail('KNOWLEDGE_SEARCH_SOURCE_BINDING_REQUIRED');
      return {
        reference: mapProductRowToKnowledgeItemReference(row),
        binding: mapSourceBinding({
          ...row,
          bindingKind: row.bindingKind,
          locator: row.locator,
          locatorKey: row.locatorKey,
        }),
        contentFactsRevision: row.contentFactsRevision,
        markdownBodyRangeFactsJson: row.markdownBodyRangeFactsJson,
      };
    });
}

function readRevisionPage(
  db: ReturnType<typeof drizzle>,
  payload: Record<string, unknown>,
  mode: 'DELTA_PAGE' | 'SNAPSHOT_PAGE',
): KnowledgeSearchRevisionPage {
  const sourceId = parseSourceId(payload.sourceId);
  const revision = parseRevision(payload.revision);
  const envelope = assertRevisionAndBinding(db, sourceId, revision);
  const afterItemId =
    payload.afterItemId === undefined ? undefined : parseItemId(payload.afterItemId);
  const limit = parseLimit(payload.limit);
  const page = visibleReferenceRowsPage(
    db,
    sourceId,
    afterItemId,
    limit,
    mode === 'DELTA_PAGE' ? revision : undefined,
  );
  const rows = enrichRows(db, page.rows);
  return {
    ...envelope,
    rows,
    ...(page.nextAfterItemId ? { nextAfterItemId: page.nextAfterItemId } : {}),
  };
}

function readSourcePage(
  db: ReturnType<typeof drizzle>,
  payload: Record<string, unknown>,
): KnowledgeSearchSourcePage {
  const sourceId = parseSourceId(payload.sourceId);
  const afterItemId =
    payload.afterItemId === undefined ? undefined : parseItemId(payload.afterItemId);
  const limit = parseLimit(payload.limit);
  const page = visibleReferenceRowsPage(db, sourceId, afterItemId, limit);
  const rows = enrichRows(db, page.rows);
  return {
    ...readSourceBinding(db, sourceId),
    rows,
    ...(page.nextAfterItemId ? { nextAfterItemId: page.nextAfterItemId } : {}),
  };
}

function resolveBoundedItems(
  db: ReturnType<typeof drizzle>,
  payload: Record<string, unknown>,
): KnowledgeSearchRevisionPage {
  const sourceId = parseSourceId(payload.sourceId);
  const revision = parseRevision(payload.revision);
  const envelope = assertRevisionAndBinding(db, sourceId, revision);
  const requested = parseItemIds(payload.itemIds);
  if (requested.length === 0) return { ...envelope, rows: [] };
  const rows = db
    .select({
      itemId: knowledgeItems.itemId,
      sourceId: knowledgeItems.sourceId,
      relativeLocator: knowledgeItems.relativeLocator,
      relativeLocatorKey: knowledgeItems.relativeLocatorKey,
      assetKind: knowledgeItems.assetKind,
      libraryVisible: libraryVisibilityPredicate().mapWith(Boolean),
      contentSearchable: or(libraryVisibilityPredicate(), taskEligibilityPredicate())!.mapWith(
        Boolean,
      ),
      sourceAvailability: knowledgeSources.availability,
      itemPresence: knowledgeItems.presence,
      sizeBytes: knowledgeItems.sizeBytes,
      mtimeMs: knowledgeItems.mtimeMs,
      contentSha256: knowledgeItems.contentSha256,
      contentFactsRevision: knowledgeItems.contentFactsRevision,
      markdownBodyRangeFactsJson: knowledgeItems.markdownBodyRangeFactsJson,
      markdownReferencesCoverage: knowledgeItems.markdownReferencesCoverage,
      lastSeenRevision: knowledgeItems.lastSeenRevision,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .where(
      and(
        eq(knowledgeItems.sourceId, sourceId),
        inArray(knowledgeItems.itemId, requested),
        globalVisibilityPredicate(),
      ),
    )
    .all();
  const enriched = enrichRows(db, rows);
  const byId = new Map(enriched.map((row) => [row.reference.itemId, row] as const));
  return {
    ...envelope,
    rows: requested.flatMap((itemId) => {
      const row = byId.get(itemId);
      return row ? [row] : [];
    }),
  };
}

function resolveItems(
  db: ReturnType<typeof drizzle>,
  payload: Record<string, unknown>,
): readonly KnowledgeSearchProductProjectionRow[] {
  const requested = parseItemIds(payload.itemIds);
  if (requested.length === 0) return [];
  const rows = db
    .select({
      itemId: knowledgeItems.itemId,
      sourceId: knowledgeItems.sourceId,
      relativeLocator: knowledgeItems.relativeLocator,
      relativeLocatorKey: knowledgeItems.relativeLocatorKey,
      assetKind: knowledgeItems.assetKind,
      libraryVisible: libraryVisibilityPredicate().mapWith(Boolean),
      contentSearchable: or(libraryVisibilityPredicate(), taskEligibilityPredicate())!.mapWith(
        Boolean,
      ),
      sourceAvailability: knowledgeSources.availability,
      itemPresence: knowledgeItems.presence,
      sizeBytes: knowledgeItems.sizeBytes,
      mtimeMs: knowledgeItems.mtimeMs,
      contentSha256: knowledgeItems.contentSha256,
      contentFactsRevision: knowledgeItems.contentFactsRevision,
      markdownBodyRangeFactsJson: knowledgeItems.markdownBodyRangeFactsJson,
      markdownReferencesCoverage: knowledgeItems.markdownReferencesCoverage,
      lastSeenRevision: knowledgeItems.lastSeenRevision,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .where(and(inArray(knowledgeItems.itemId, requested), globalVisibilityPredicate()))
    .all();
  const enriched = enrichRows(db, rows);
  const byId = new Map(enriched.map((row) => [row.reference.itemId, row]));
  return requested.flatMap((itemId) => {
    const row = byId.get(itemId);
    return row ? [row] : [];
  });
}

export function runKnowledgeSearchProjectionOperation(
  database: DatabaseSync,
  payload: unknown,
):
  | KnowledgeSearchSourcePage
  | KnowledgeSearchRevisionPage
  | readonly KnowledgeSpaceMountVisibilityState[]
  | readonly SourceId[]
  | {
      readonly itemIds: readonly ItemId[];
      readonly sourceIds: readonly SourceId[];
      readonly nextAfterItemId?: ItemId;
    }
  | readonly KnowledgeSearchProductProjectionRow[]
  | readonly KnowledgeSearchTextFile[] {
  if (typeof payload !== 'object' || payload === null || !('mode' in payload)) {
    fail('KNOWLEDGE_SEARCH_PROJECTION_PAYLOAD_INVALID');
  }
  const request = payload as Record<string, unknown>;
  const db = drizzle({ client: database });
  if (request.mode === 'READ_TEXT_FILES') return readTextFiles(db);
  if (request.mode === 'READ_TASK_SOURCES')
    return db
      .selectDistinct({ sourceId: knowledgeItems.sourceId })
      .from(knowledgeItems)
      .where(taskEligibilityPredicate())
      .all()
      .map((row) => parseSourceId(row.sourceId));
  if (request.mode === 'READ_ELIGIBILITY') {
    if (!Array.isArray(request.sourceIds)) fail('KNOWLEDGE_SEARCH_SOURCE_IDS_INVALID');
    return readSearchEligibility(database, request.sourceIds.map(parseSourceId));
  }
  if (request.mode === 'READ_SOURCE_PAGE') return readSourcePage(db, request);
  if (request.mode === 'DELTA_PAGE') return readRevisionPage(db, request, 'DELTA_PAGE');
  if (request.mode === 'SNAPSHOT_PAGE') return readRevisionPage(db, request, 'SNAPSHOT_PAGE');
  if (request.mode === 'RESOLVE_BOUNDED_ITEMS') return resolveBoundedItems(db, request);
  if (request.mode === 'RESOLVE_ITEMS') return resolveItems(db, request);
  return fail('KNOWLEDGE_SEARCH_PROJECTION_MODE_INVALID');
}
