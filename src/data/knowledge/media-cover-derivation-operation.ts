/** Local derived result snapshots/CAS in the original Main; never opens files or schedules work. */
import { visibleItemSQL } from '@/data/knowledge/product-asset-visibility';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { and, asc, eq, gt, inArray, isNotNull, notInArray, sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import { parseLibraryId, type LibraryId } from '@/core/knowledge/library-id';
import { parseSourceId } from '@/core/knowledge/product-model';
import { parseProductSourceTargetKind } from '@/core/knowledge/product-source-contract';
import { readProductKnowledgeIdentityFacts } from './product-continuity-operation';
import { runReadDeviceSourceState } from './product-commit-operation';
import { knowledgeItems, knowledgeSources, sourceBindings, itemMedia } from './product-schema';
import {
  MEDIA_COVER_WORK_LIMIT,
  MEDIA_COVER_BATCH_CHARACTERS,
  isWaveformSourceFacts,
  readWaveformCacheVersion,
  type WaveformCacheVersion,
  type MediaCoverWitness,
  type MediaCoverOutcome,
  type MediaCoverRecord,
  type MediaCoverReadRequest,
  type MediaCoverReadResult,
  type MediaCoverCommitRequest,
  type MediaCoverCommitResult,
} from './media-cover-derivation-contract';

const columns = {
  itemId: knowledgeItems.itemId,
  sourceId: knowledgeItems.sourceId,
  relativeLocatorKey: knowledgeItems.relativeLocatorKey,
  contentFactsRevision: knowledgeItems.contentFactsRevision,
  sizeBytes: knowledgeItems.sizeBytes,
  mtimeMs: knowledgeItems.mtimeMs,
  mediaKind: itemMedia.mediaKind,
  targetKind: knowledgeSources.targetKind,
  sourceBindingKind: knowledgeSources.bindingKind,
  vaultLocator: knowledgeSources.vaultLocator,
  externalLocator: knowledgeSources.externalLocator,
  bindingKind: sourceBindings.bindingKind,
  locatorKey: sourceBindings.locatorKey,
  rootRealPath: sourceBindings.rootRealPath,
  durationSeconds: itemMedia.durationSeconds,
  codec: itemMedia.codec,
  recordJson: itemMedia.coverDerivationJson,
};
function query(db: ReturnType<typeof drizzle>) {
  return db
    .select(columns)
    .from(knowledgeItems)
    .innerJoin(itemMedia, eq(itemMedia.itemId, knowledgeItems.itemId))
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .leftJoin(sourceBindings, eq(sourceBindings.sourceId, knowledgeItems.sourceId));
}
type Row = Awaited<ReturnType<ReturnType<typeof query>['all']>>[number];
function identity(database: DatabaseSync, libraryId: LibraryId) {
  const facts = readProductKnowledgeIdentityFacts(database);
  if (facts.libraryId !== libraryId) throw new Error('KNOWLEDGE_LIBRARY_ID_MISMATCH');
  if (!/^[0-9a-f]{32}$/u.test(facts.productGenerationId ?? ''))
    throw new Error('PRODUCT_GENERATION_ID_INVALID');
  return facts;
}
function witness(facts: ReturnType<typeof identity>, row: Row): MediaCoverWitness {
  return {
    libraryId: parseLibraryId(facts.libraryId),
    productGenerationId: facts.productGenerationId!,
    item: {
      itemId: parseItemId(row.itemId),
      sourceId: parseSourceId(row.sourceId),
      relativeLocatorKey: row.relativeLocatorKey,
      contentFactsRevision: row.contentFactsRevision!,
      sizeBytes: row.sizeBytes!,
      mtimeMs: row.mtimeMs!,
      mediaKind: row.mediaKind as MediaCoverWitness['item']['mediaKind'],
    },
    source: {
      targetKind: parseProductSourceTargetKind(row.targetKind),
      bindingKind: row.sourceBindingKind,
      vaultLocator: row.vaultLocator,
      externalLocator: row.externalLocator,
    },
    binding: {
      bindingKind: row.bindingKind,
      locatorKey: row.locatorKey,
      rootRealPath: row.rootRealPath,
    },
  };
}
const token = (input: MediaCoverWitness, recipe: string) => JSON.stringify([input, recipe]);
const recordToken = (value: string | null) =>
  value === null ? null : createHash('sha256').update(value).digest('hex');
function outcomeValid(value: unknown): value is MediaCoverOutcome {
  if (!value || typeof value !== 'object' || !('status' in value)) return false;
  if (
    'sourceRealPath' in value &&
    (typeof value.sourceRealPath !== 'string' || !isAbsolute(value.sourceRealPath))
  )
    return false;
  if (value.status === 'READY')
    return (
      'sourceRealPath' in value &&
      'path' in value &&
      typeof value.path === 'string' &&
      isAbsolute(value.path) &&
      'mode' in value &&
      ['original', 'derived-webp', 'waveform-json'].includes(String(value.mode)) &&
      (!('waveformSourceFacts' in value) ||
        (value.mode === 'waveform-json' && isWaveformSourceFacts(value.waveformSourceFacts)))
    );
  return (
    (value.status === 'FAILED' || value.status === 'UNAVAILABLE') &&
    'reason' in value &&
    typeof value.reason === 'string' &&
    value.reason.length > 0 &&
    value.reason.length <= 4096
  );
}
function readRecord(
  value: string | null,
  expected: MediaCoverWitness,
  recipe: string,
): MediaCoverRecord | null {
  if (value === null) return null;
  try {
    const parsed = JSON.parse(value);
    const input = parsed?.input;
    if (parsed.version !== 1 || parsed.recipeVersion !== recipe || !outcomeValid(parsed))
      return null;
    // Compare fields, not property insertion order in externally reconstructed JSON.
    if (
      !input ||
      JSON.stringify(expected) !==
        JSON.stringify({
          libraryId: input.libraryId,
          productGenerationId: input.productGenerationId,
          item: Object.fromEntries(
            Object.keys(expected.item).map((key) => [key, input.item?.[key]]),
          ),
          source: Object.fromEntries(
            Object.keys(expected.source).map((key) => [key, input.source?.[key]]),
          ),
          binding: Object.fromEntries(
            Object.keys(expected.binding).map((key) => [key, input.binding?.[key]]),
          ),
        })
    )
      return null;
    if (
      parsed.status === 'READY' &&
      (expected.item.mediaKind === 'AUDIO') !== (parsed.mode === 'waveform-json')
    )
      return null;
    return parsed as MediaCoverRecord;
  } catch {
    return null;
  }
}
function qualified() {
  return and(
    eq(knowledgeItems.presence, 'PRESENT'),
    isNotNull(knowledgeItems.contentFactsRevision),
    isNotNull(knowledgeItems.sizeBytes),
    isNotNull(knowledgeItems.mtimeMs),
  );
}
function absoluteSQL(value: SQL) {
  return process.platform === 'win32'
    ? sql`(substr(${value},1,1) IN ('/','\\') OR ${value} GLOB '[A-Za-z]:[/\\]*')`
    : sql`substr(${value},1,1)='/'`;
}
function pendingSQL(facts: ReturnType<typeof identity>, recipes: MediaCoverReadRequest['recipes']) {
  const value = itemMedia.coverDerivationJson;
  const json = (path: string) => sql`json_extract(${value},${path})`;
  const checks: SQL[] = [
    sql`${json('$.version')} IS NOT 1`,
    sql`${json('$.recipeVersion')} IS NOT (CASE ${itemMedia.mediaKind} WHEN 'IMAGE' THEN ${recipes.IMAGE} WHEN 'VIDEO' THEN ${recipes.VIDEO} ELSE ${recipes.AUDIO} END)`,
    sql`${json('$.input.libraryId')} IS NOT ${facts.libraryId}`,
    sql`${json('$.input.productGenerationId')} IS NOT ${facts.productGenerationId}`,
  ];
  const paths = {
    'item.itemId': columns.itemId,
    'item.sourceId': columns.sourceId,
    'item.relativeLocatorKey': columns.relativeLocatorKey,
    'item.contentFactsRevision': columns.contentFactsRevision,
    'item.sizeBytes': columns.sizeBytes,
    'item.mtimeMs': columns.mtimeMs,
    'item.mediaKind': columns.mediaKind,
    'source.targetKind': columns.targetKind,
    'source.bindingKind': columns.sourceBindingKind,
    'source.vaultLocator': columns.vaultLocator,
    'source.externalLocator': columns.externalLocator,
    'binding.bindingKind': columns.bindingKind,
    'binding.locatorKey': columns.locatorKey,
    'binding.rootRealPath': columns.rootRealPath,
  };
  for (const [path, column] of Object.entries(paths))
    checks.push(sql`${json('$.input.' + path)} IS NOT ${column}`);
  checks.push(
    sql`coalesce(${json('$.status')},'') NOT IN ('READY','UNAVAILABLE','FAILED')`,
    sql`(${json('$.status')}='READY' AND (coalesce(${json('$.mode')},'') NOT IN ('original','derived-webp','waveform-json')
      OR NOT coalesce(${absoluteSQL(json('$.path'))},0) OR NOT coalesce(${absoluteSQL(json('$.sourceRealPath'))},0)
      OR (${itemMedia.mediaKind}='AUDIO') IS NOT (${json('$.mode')}='waveform-json')))`,
    sql`(${json('$.status')} IN ('FAILED','UNAVAILABLE') AND (json_type(${value},'$.reason') IS NOT 'text'
      OR coalesce(length(${json('$.reason')}),0)=0 OR length(${json('$.reason')})>4096
      OR (json_type(${value},'$.sourceRealPath') IS NOT NULL AND NOT coalesce(${absoluteSQL(json('$.sourceRealPath'))},0))))`,
  );
  return sql`(${value} IS NULL OR CASE WHEN json_valid(${value}) THEN (${sql.join(checks, sql` OR `)}) ELSE 1 END)`;
}

export function readMediaCoverInputs(
  database: DatabaseSync,
  request: MediaCoverReadRequest,
): MediaCoverReadResult {
  const libraryId = parseLibraryId(request?.libraryId);
  if (
    !['PENDING', 'SCAN', 'ITEMS'].includes(request.mode) ||
    !Array.isArray(request.kinds) ||
    !request.kinds.length ||
    request.kinds.some((kind) => !['IMAGE', 'VIDEO', 'AUDIO'].includes(kind)) ||
    !request.recipes ||
    ['IMAGE', 'VIDEO', 'AUDIO'].some((kind) => {
      const recipe = request.recipes[kind as keyof typeof request.recipes];
      return typeof recipe !== 'string' || !recipe || recipe.length > 256;
    })
  )
    throw new Error('PRODUCT_MEDIA_COVER_READ_INVALID');
  if (
    (request.excludeItemIds !== undefined && !Array.isArray(request.excludeItemIds)) ||
    (request.mode === 'ITEMS' && !Array.isArray(request.itemIds)) ||
    (request.mode !== 'ITEMS' &&
      request.sourceIds !== undefined &&
      !Array.isArray(request.sourceIds))
  )
    throw new Error('PRODUCT_MEDIA_COVER_READ_INVALID');
  const excluded = (request.excludeItemIds ?? []).map(parseItemId);
  const requested = request.mode === 'ITEMS' ? request.itemIds.map(parseItemId) : null;
  if (
    excluded.length > MEDIA_COVER_WORK_LIMIT ||
    (requested && requested.length > MEDIA_COVER_WORK_LIMIT)
  )
    throw new Error('PRODUCT_MEDIA_COVER_READ_LIMIT');
  const sourceIds = request.mode === 'ITEMS' ? undefined : request.sourceIds?.map(parseSourceId);
  const db = drizzle({ client: database });
  return db.transaction(() => {
    const facts = identity(database, libraryId);
    const rows = query(db)
      .where(
        and(
          visibleItemSQL(),
          qualified(),
          inArray(itemMedia.mediaKind, [...request.kinds]),
          sourceIds
            ? sql`${knowledgeItems.sourceId} IN (SELECT value FROM json_each(${JSON.stringify(sourceIds)}))`
            : undefined,
          requested ? inArray(knowledgeItems.itemId, requested) : undefined,
          request.afterItemId
            ? gt(knowledgeItems.itemId, parseItemId(request.afterItemId))
            : undefined,
          excluded.length ? notInArray(knowledgeItems.itemId, excluded) : undefined,
          request.mode === 'PENDING' ? pendingSQL(facts, request.recipes) : undefined,
        ),
      )
      .orderBy(asc(knowledgeItems.itemId))
      .limit(MEDIA_COVER_WORK_LIMIT + 1)
      .all();
    if (!rows.length) return { inputs: [], exhausted: true };
    const state = runReadDeviceSourceState(database, [...new Set(rows.map((row) => row.sourceId))]);
    const inputs: MediaCoverReadResult['inputs'][number][] = [];
    let cursor: ItemId | undefined,
      checked = 0,
      characters = 0;
    for (const row of rows.slice(0, MEDIA_COVER_WORK_LIMIT)) {
      const input = witness(facts, row),
        recipe = request.recipes[input.item.mediaKind];
      const size = JSON.stringify(input).length + (row.recordJson?.length ?? 0);
      if (inputs.length && characters + size > MEDIA_COVER_BATCH_CHARACTERS) break;
      cursor = input.item.itemId;
      checked++;
      characters += size;
      if (!state.sources[row.sourceId]?.enabled) continue;
      const record = readRecord(row.recordJson, input, recipe);
      inputs.push({
        itemId: input.item.itemId,
        witness: input,
        expectedToken: token(input, recipe),
        recipeVersion: recipe,
        durationSeconds: row.durationSeconds,
        codec: row.codec,
        record,
        recordToken: recordToken(row.recordJson),
        current: record !== null,
      });
    }
    const exhausted = checked === rows.length;
    return { inputs, exhausted, ...(!exhausted && cursor ? { nextCursor: cursor } : {}) };
  });
}

export function commitMediaCoverResults(
  database: DatabaseSync,
  request: MediaCoverCommitRequest,
): MediaCoverCommitResult {
  const libraryId = parseLibraryId(request?.libraryId);
  if (
    !Array.isArray(request.entries) ||
    request.entries.length > MEDIA_COVER_WORK_LIMIT ||
    JSON.stringify(request).length > MEDIA_COVER_BATCH_CHARACTERS
  )
    throw new Error('PRODUCT_MEDIA_COVER_COMMIT_INVALID');
  const ids = request.entries.map((entry) => parseItemId(entry.itemId));
  if (
    new Set(ids).size !== ids.length ||
    request.entries.some(
      (entry) =>
        typeof entry.expectedToken !== 'string' ||
        !entry.expectedToken ||
        typeof entry.recipeVersion !== 'string' ||
        !entry.recipeVersion ||
        entry.recipeVersion.length > 256 ||
        ('durationSeconds' in entry
          ? 'outcome' in entry ||
            !Number.isFinite(entry.durationSeconds) ||
            entry.durationSeconds <= 0 ||
            (entry.expectedDurationSeconds !== null &&
              (!Number.isFinite(entry.expectedDurationSeconds) ||
                entry.expectedDurationSeconds <= 0))
          : (entry.outcome !== null && !outcomeValid(entry.outcome)) ||
            (entry.outcome === null &&
              entry.expectedRecordToken !== null &&
              (typeof entry.expectedRecordToken !== 'string' ||
                !/^[0-9a-f]{64}$/u.test(entry.expectedRecordToken)))),
    )
  )
    throw new Error('PRODUCT_MEDIA_COVER_RESULT_INVALID');
  const db = drizzle({ client: database });
  return db.transaction(
    () => {
      const facts = identity(database, libraryId);
      const committedItemIds: ItemId[] = [],
        alreadyCurrentItemIds: ItemId[] = [],
        staleItemIds: ItemId[] = [];
      const retiredWaveforms: WaveformCacheVersion[] = [];
      for (const entry of request.entries) {
        const itemId = parseItemId(entry.itemId);
        const row = query(db)
          .where(and(qualified(), eq(knowledgeItems.itemId, itemId)))
          .get();
        if (
          !row ||
          !runReadDeviceSourceState(database, [row.sourceId]).sources[row.sourceId]?.enabled ||
          token(witness(facts, row), entry.recipeVersion) !== entry.expectedToken ||
          ('outcome' in entry &&
            entry.outcome === null &&
            recordToken(row.recordJson) !== entry.expectedRecordToken)
        ) {
          staleItemIds.push(itemId);
          continue;
        }
        if ('durationSeconds' in entry) {
          if (row.mediaKind !== 'VIDEO' && row.mediaKind !== 'AUDIO')
            throw new Error('PRODUCT_MEDIA_DURATION_KIND_INVALID');
          if (row.durationSeconds === entry.durationSeconds) alreadyCurrentItemIds.push(itemId);
          else if (row.durationSeconds !== entry.expectedDurationSeconds) staleItemIds.push(itemId);
          else {
            db.update(itemMedia)
              .set({ durationSeconds: entry.durationSeconds })
              .where(eq(itemMedia.itemId, itemId))
              .run();
            committedItemIds.push(itemId);
          }
          continue;
        }
        const input = witness(facts, row);
        if (
          entry.outcome?.status === 'READY' &&
          (row.mediaKind === 'AUDIO') !== (entry.outcome.mode === 'waveform-json')
        )
          throw new Error('PRODUCT_MEDIA_COVER_RESULT_KIND_INVALID');
        if (entry.outcome !== null && readRecord(row.recordJson, input, entry.recipeVersion)) {
          alreadyCurrentItemIds.push(itemId);
          continue;
        }
        if (row.mediaKind === 'AUDIO' && entry.outcome !== null) {
          const previous = readWaveformCacheVersion(row.recordJson);
          const sameVersion =
            previous &&
            entry.outcome.status === 'READY' &&
            previous.sourcePath === entry.outcome.sourceRealPath &&
            previous.size === (entry.outcome.waveformSourceFacts?.size ?? input.item.sizeBytes) &&
            previous.mtimeMs ===
              (entry.outcome.waveformSourceFacts?.mtimeMs ?? input.item.mtimeMs) &&
            previous.recipeVersion === entry.recipeVersion;
          if (previous && !sameVersion) retiredWaveforms.push(previous);
        }
        db.update(itemMedia)
          .set({
            coverDerivationJson:
              entry.outcome === null
                ? null
                : JSON.stringify({
                    version: 1,
                    input,
                    recipeVersion: entry.recipeVersion,
                    ...entry.outcome,
                  }),
          })
          .where(eq(itemMedia.itemId, itemId))
          .run();
        committedItemIds.push(itemId);
      }
      return {
        committedItemIds,
        alreadyCurrentItemIds,
        staleItemIds,
        ...(retiredWaveforms.length ? { retiredWaveforms } : {}),
      };
    },
    { behavior: 'immediate' },
  );
}
