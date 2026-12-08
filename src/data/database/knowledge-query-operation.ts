/**
 * OWNER CONTRACT — E01 Worker-local Product Query SQL operation.
 * Owns: translating the validated Core KnowledgeQuery into Drizzle SQL against the current Product Schema.
 * Does not own: Query legality, Product Schema/migrations, DB connection lifecycle, Product availability rules,
 * Source path normalization, UI/cache behavior, or public Repository APIs.
 * All DB -> Core row references pass through mapProductRowToKnowledgeItemReference().
 * @hard-rule E01 is the sole query execution adapter: scope differences enter Core intent,
 * consume Main projection, and stay on this Worker path; consumers must not fork filtering/SQL.
 */
import { visibleItemSQL, visibleSourceSQL } from '@/data/knowledge/product-asset-visibility';
import { Buffer } from 'node:buffer';
import { posix } from 'node:path';
import {
  isRepresentedDate,
  isRepresentedDateTime,
  representedDateTimeQueryKey,
  readMetadataCoverCandidateRepresentation,
  isMarkdownTagsProperty,
  MARKDOWN_CONTENT_REFERENCE_KINDS,
  type MarkdownProjectedValue,
  type MarkdownBodyReference,
  type MarkdownReadCoverage,
} from '@/core/markdown';
import {
  decodeCommittedProjectedValues,
  reconstructCommittedOrderedMetadata,
} from '@/data/knowledge/markdown-property-projection';
import type { DatabaseSync } from 'node:sqlite';
import {
  validateKnowledgeQuery,
  knowledgeQueryContentRequirement,
  FILE_SORT_CATEGORIES,
  DOCUMENT_SORT_EXTENSIONS,
  FOLDER_USAGE_WEEK_DAYS,
  isLibraryCoverRawTargetAdmissible,
  type KnowledgeCoverCandidates,
  type KnowledgeFolderUsageKind,
  type KnowledgeFolderUrlUsage,
  type KnowledgeQuery,
  type KnowledgeQueryAggregate,
  type KnowledgeQueryAggregateRow,
  type KnowledgeQueryField,
  type KnowledgeQuerySortField,
  type KnowledgeQueryFilter,
  type KnowledgeQueryGroupBy,
  type KnowledgeQueryResult,
  type KnowledgeQuerySort,
  type KnowledgeQueryRow,
} from '@/core/knowledge/query-contract';
import { parseItemId } from '@/core/items/item-id';
import { isIkuKanbanCoverAttachment } from '@/core/1ku-kanban/attachment-contract';
import {
  getProductAvailabilityDerivationCases,
  parseAssetKind,
  parseItemPresence,
  parseProductAvailability,
  parseSourceAvailability,
  parseSourceId,
} from '@/core/knowledge/product-model';
import { parseProductSourceTargetKind } from '@/core/knowledge/product-source-contract';
import { parseRelativeLocatorScopeKey } from '@/core/sources/relative-locator-key';
import { normalizeTag } from '@/core/tags/tag';
import { normalizeFileNameSearchTerm } from '@/core/knowledge/search-contract';
import type { SearchableTag } from '@/core/geodata/geodata-contract';
import type { KnowledgeQueryScope } from '@/core/knowledge/query-contract';
import { formatRegionName, resolveRegionCodesForQuery } from '@/i18n/format';
import {
  and,
  asc,
  desc,
  eq,
  getTableName,
  inArray,
  isNotNull,
  ne,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { alias } from 'drizzle-orm/sqlite-core';
import {
  itemProperties,
  itemBodyReferences,
  itemPropertyValues,
  itemTags,
  itemMedia,
  globalTags,
  folderFileChanges,
  folderReferenceFirstSeen,
  knowledgeItems,
  knowledgeSources,
  knowledgeMeta,
  sourceMaterialization,
  sourceBindings,
  spaceMountScopes,
  spaceMounts,
  itemDetails,
  ikuKanbanAttachment,
} from '@/data/knowledge/product-schema';
import {
  SPACE_MOUNT_POSITIONS_META_KEY,
  parseKnowledgeSourcePositions,
  resolveKnowledgeSourcePositionScope,
  knowledgeVaultSourcePosition,
} from '@/data/knowledge/space-mount-projection';
import { mapProductRowToKnowledgeItemReference } from '@/data/knowledge/product-row-reference-mapper';
import { folderHttpUrl } from '@/data/knowledge/folder-file-activity-operation';

interface AggregateSqlRow {
  readonly groupKey: string | number | null;
  readonly value: string | number | null;
  readonly rowCount: number;
}

type CursorScalar = string | number | boolean | null;
interface QueryCursorPayload {
  readonly version: 1;
  readonly sortValues: readonly CursorScalar[];
  readonly itemId: string;
}

function fail(code: string): never {
  throw new Error(code);
}

function availabilityExpression(): SQL<string> {
  const branches = getProductAvailabilityDerivationCases().map(
    ({ source, presence, availability }) =>
      sql`when ${knowledgeSources.availability} = ${source} and ${knowledgeItems.presence} = ${presence} then ${availability}`,
  );
  return sql<string>`case ${sql.join(branches, sql.raw(' '))} end`;
}

function documentExtensionPredicate(locator: SQLWrapper = knowledgeItems.relativeLocator) {
  return or(
    ...DOCUMENT_SORT_EXTENSIONS.map(
      (extension) =>
        sql<boolean>`substr(lower(${locator}), -${extension.length + 1}) = ${`.${extension}`}`,
    ),
  );
}

function folderUsageFileKind(assetKind: SQLWrapper, locator: SQLWrapper) {
  return sql`case ${assetKind}
    when 'MARKDOWN' then 'MD'
    when 'IMAGE' then 'IMAGE'
    when 'VIDEO' then 'VIDEO'
    when 'AUDIO' then 'AUDIO'
    else case when ${documentExtensionPredicate(locator)} then 'TEXT' else 'OTHER' end
  end`;
}

function propertyValueColumn(
  field: Extract<KnowledgeQueryField, { readonly kind: 'PROPERTY' }>,
): SQL<string | number | null> {
  switch (field.valueKind) {
    case 'NUMBER':
      return sql<string | number | null>`${itemPropertyValues.numberValue}`;
    case 'BOOLEAN':
      return sql<string | number | null>`${itemPropertyValues.booleanValue}`;
    case 'DATE':
      return sql<string | number | null>`${itemPropertyValues.dateValue}`;
    case 'DATETIME':
      return sql<string | number | null>`${itemPropertyValues.datetimeQueryKey}`;
    case 'TAG':
      return sql<string | number | null>`${itemPropertyValues.tagCanonicalKey}`;
    case 'TEXT':
      return sql<string | number | null>`${itemPropertyValues.textValue}`;
    case 'LIST':
      fail('KNOWLEDGE_QUERY_LIST_SCALAR_EXPRESSION_FORBIDDEN');
  }
}

function storedValue(field: KnowledgeQuerySortField): SQL<string | number | null> {
  if (field.kind === 'FILE_NAME') {
    // Canonical relative locators use '/'; native basename ignores directory ordering.
    // SQLite lower provides the approved English A-Z comparison, independent of UI locale.
    return sql<string>`lower(iku_query_file_name(${knowledgeItems.relativeLocator}))`;
  }
  if (field.kind === 'FILE_SIZE') return sql<number | null>`${knowledgeItems.sizeBytes}`;
  if (field.kind === 'FILE_TYPE') {
    const document = or(
      eq(knowledgeItems.assetKind, 'MARKDOWN'),
      and(eq(knowledgeItems.assetKind, 'OTHER_FILE'), documentExtensionPredicate()),
    )!;
    const branches = FILE_SORT_CATEGORIES.filter((kind) => kind !== 'OTHER').map(
      (kind) =>
        sql`when ${kind === 'DOCUMENT' ? document : eq(knowledgeItems.assetKind, kind)} then ${FILE_SORT_CATEGORIES.indexOf(kind)}`,
    );
    return sql<number>`case ${sql.join(branches, sql` `)} else ${FILE_SORT_CATEGORIES.indexOf('OTHER')} end`;
  }
  if (field.kind === 'FILE_MODIFIED_TIME') {
    return sql<string | number | null>`${knowledgeItems.mtimeMs}`;
  }
  if (field.kind === 'FILE_CREATED_TIME') {
    return sql<string | number | null>`${knowledgeItems.birthtimeMs}`;
  }
  if (field.kind === 'AVAILABILITY') {
    return sql<string | number | null>`${availabilityExpression()}`;
  }
  if (field.kind === 'ASSET_KIND') {
    return sql<string | number | null>`${knowledgeItems.assetKind}`;
  }
  if (field.valueKind === 'LIST') fail('KNOWLEDGE_QUERY_LIST_SCALAR_EXPRESSION_FORBIDDEN');
  const column = propertyValueColumn(field);
  return sql<string | number | null>`(
    select ${column}
    from ${itemPropertyValues}
    inner join ${itemProperties}
      on ${itemProperties.itemId} = ${itemPropertyValues.itemId}
     and ${itemProperties.propertyKey} = ${itemPropertyValues.propertyKey}
    where ${itemPropertyValues.itemId} = ${knowledgeItems.itemId}
      and ${itemPropertyValues.propertyKey} = ${field.propertyKey}
      and ${itemProperties.shape} = 'SCALAR'
      and ${itemPropertyValues.ordinal} = 0
      and ${itemPropertyValues.valueKind} = ${field.valueKind}
    limit 1
  )`;
}

function transportValue(
  field: KnowledgeQueryField,
  value: string | number | boolean,
): string | number {
  if (field.kind !== 'PROPERTY') return value as string | number;
  if (field.valueKind === 'BOOLEAN') return value === true ? 1 : 0;
  if (field.valueKind === 'DATETIME') return representedDateTimeQueryKey(String(value));
  if (field.valueKind === 'TAG') return normalizeTag(String(value));
  return value as string | number;
}

function propertyShapePredicate(
  field: Extract<KnowledgeQueryField, { readonly kind: 'PROPERTY' }>,
  shape: 'NULL' | 'NON_NULL',
): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from ${itemProperties}
    where ${itemProperties.itemId} = ${knowledgeItems.itemId}
      and ${itemProperties.propertyKey} = ${field.propertyKey}
      and ${itemProperties.shape} ${shape === 'NULL' ? sql`= 'NULL'` : sql`in ('SCALAR','LIST')`}
  )`;
}

function compareExpression(
  expression: SQL,
  operator: string,
  value: string | number,
): SQL<boolean> {
  switch (operator) {
    case 'EQ':
      return sql<boolean>`${expression} = ${value}`;
    case 'NE':
      return sql<boolean>`${expression} <> ${value}`;
    case 'LT':
      return sql<boolean>`${expression} < ${value}`;
    case 'LTE':
      return sql<boolean>`${expression} <= ${value}`;
    case 'GT':
      return sql<boolean>`${expression} > ${value}`;
    case 'GTE':
      return sql<boolean>`${expression} >= ${value}`;
    default:
      fail('KNOWLEDGE_QUERY_COMPARISON_OPERATOR_INVALID');
  }
}

function compareFilter(
  filter: Extract<KnowledgeQueryFilter, { readonly kind: 'COMPARE' }>,
): SQL<boolean> {
  const field = filter.field;
  if (filter.operator === 'IS_NULL') {
    if (field.kind === 'PROPERTY') return propertyShapePredicate(field, 'NULL');
    return sql<boolean>`0`;
  }
  if (filter.operator === 'IS_NOT_NULL') {
    if (field.kind === 'PROPERTY') return propertyShapePredicate(field, 'NON_NULL');
    return sql<boolean>`1`;
  }
  if (filter.value === undefined || filter.value === null)
    fail('KNOWLEDGE_QUERY_COMPARISON_VALUE_REQUIRED');

  if (field.kind === 'PROPERTY' && field.valueKind === 'LIST') {
    if (filter.operator !== 'CONTAINS') fail('KNOWLEDGE_QUERY_LIST_OPERATOR_INVALID');
    const elementField: Extract<KnowledgeQueryField, { readonly kind: 'PROPERTY' }> = {
      kind: 'PROPERTY',
      propertyKey: field.propertyKey,
      valueKind: field.elementKind,
    };
    const column = propertyValueColumn(elementField);
    const expected = transportValue(elementField, filter.value);
    return sql<boolean>`exists (
      select 1
      from ${itemProperties}
      inner join ${itemPropertyValues}
        on ${itemPropertyValues.itemId} = ${itemProperties.itemId}
       and ${itemPropertyValues.propertyKey} = ${itemProperties.propertyKey}
      where ${itemProperties.itemId} = ${knowledgeItems.itemId}
        and ${itemProperties.propertyKey} = ${field.propertyKey}
        and ${itemProperties.shape} = 'LIST'
        and ${itemPropertyValues.valueKind} = ${field.elementKind}
        and ${column} = ${expected}
    )`;
  }

  const expression = storedValue(field);
  const expected = transportValue(field, filter.value);
  return compareExpression(expression, filter.operator, expected);
}

/** SQL pushdown execution form of Product Space/Mount visibility semantics from space-mount-projection.ts. */
function relativeScopePredicate(key: string): SQL<boolean> {
  return sql<boolean>`(${key} = '' or ${knowledgeItems.relativeLocatorKey} = ${key} or substr(${knowledgeItems.relativeLocatorKey}, 1, length(${key}) + 1) = ${key} || '/')`;
}

function scopePredicate(
  query: Pick<KnowledgeQuery, 'scope'>,
  db: ReturnType<typeof drizzle>,
  requiredSources?: Set<string>,
): SQL<boolean> | undefined {
  switch (query.scope.kind) {
    case 'GLOBAL':
      return undefined;
    case 'SPACE':
      if (requiredSources)
        for (const row of db
          .select({ sourceId: spaceMountScopes.resolvedSourceId })
          .from(spaceMountScopes)
          .where(
            and(
              eq(spaceMountScopes.owningSpaceId, query.scope.spaceId),
              eq(spaceMountScopes.scopeEffect, 'INCLUDE'),
            ),
          )
          .all())
          requiredSources.add(row.sourceId);
      return sql<boolean>`exists (
        select 1
        from space_mount_scopes as include_scope
        where include_scope.owning_space_id = ${query.scope.spaceId}
          and include_scope.scope_effect = 'INCLUDE'
          and include_scope.resolved_source_id = ${knowledgeItems.sourceId}
          and (
            include_scope.resolved_relative_scope_key = ''
            or ${knowledgeItems.relativeLocatorKey} = include_scope.resolved_relative_scope_key
            or substr(${knowledgeItems.relativeLocatorKey}, 1, length(include_scope.resolved_relative_scope_key) + 1)
              = include_scope.resolved_relative_scope_key || '/'
          )
          and not exists (
            select 1
            from space_mount_scopes as exclude_scope
            where exclude_scope.owning_space_id = include_scope.owning_space_id
              and exclude_scope.owning_mount_source_id = include_scope.owning_mount_source_id
              and exclude_scope.owning_mount_relative_scope_key = include_scope.owning_mount_relative_scope_key
              and exclude_scope.scope_effect = 'EXCLUDE'
              and exclude_scope.resolved_source_id = ${knowledgeItems.sourceId}
              and (
                exclude_scope.resolved_relative_scope_key = ''
                or ${knowledgeItems.relativeLocatorKey} = exclude_scope.resolved_relative_scope_key
                or substr(${knowledgeItems.relativeLocatorKey}, 1, length(exclude_scope.resolved_relative_scope_key) + 1)
                  = exclude_scope.resolved_relative_scope_key || '/'
              )
          )
      )`;
    case 'SOURCE':
      requiredSources?.add(query.scope.sourceId);
      return sql<boolean>`${knowledgeItems.sourceId} = ${query.scope.sourceId}`;
    case 'FOLDER': {
      const scope = query.scope;
      const mountWhere = and(
        eq(spaceMounts.spaceId, scope.spaceId),
        eq(spaceMounts.sourceId, scope.sourceId),
        eq(spaceMounts.relativeScopeKey, scope.mountRelativeScopeKey),
      );
      if (!db.select().from(spaceMounts).where(mountWhere).get())
        fail('KNOWLEDGE_QUERY_FOLDER_MOUNT_UNAVAILABLE');
      const facts = db
        .select()
        .from(spaceMountScopes)
        .where(
          and(
            eq(spaceMountScopes.owningSpaceId, scope.spaceId),
            eq(spaceMountScopes.owningMountSourceId, scope.sourceId),
            eq(spaceMountScopes.owningMountRelativeScopeKey, scope.mountRelativeScopeKey),
          ),
        )
        .all();
      const positions = parseKnowledgeSourcePositions(
        db
          .select({ value: knowledgeMeta.value })
          .from(knowledgeMeta)
          .where(eq(knowledgeMeta.key, SPACE_MOUNT_POSITIONS_META_KEY))
          .get()?.value,
      );
      const sources = db
        .select({
          sourceId: knowledgeSources.sourceId,
          vaultLocator: knowledgeSources.vaultLocator,
          targetKind: knowledgeSources.targetKind,
        })
        .from(knowledgeSources)
        .where(visibleSourceSQL(knowledgeSources.sourceId))
        .all();
      const visibleSources = new Map(sources.map((source) => [source.sourceId, source]));
      const owner = visibleSources.get(scope.sourceId);
      if (!owner) return sql<boolean>`0`;
      // Absence of coordinates is not proof of disjoint roots (including independent FILE
      // Sources with no parent link). Never publish a partial Folder as a complete empty result.
      for (const candidate of sources) {
        if (
          candidate.sourceId === scope.sourceId ||
          (owner.vaultLocator !== null && candidate.vaultLocator !== null)
        )
          continue;
        if (
          !positions.some(
            (position) =>
              position.owningSourceId === scope.sourceId &&
              position.resolvedSourceId === candidate.sourceId,
          )
        )
          fail('KNOWLEDGE_QUERY_FOLDER_POSITION_UNQUALIFIED');
      }
      const branches: SQL<boolean>[] = [];
      for (const include of facts.filter((fact) => fact.scopeEffect === 'INCLUDE')) {
        const candidate = visibleSources.get(include.resolvedSourceId);
        // A retained historical mount may still project into a hidden Source.
        if (!candidate) continue;
        let selected: string | null = scope.relativeScopeKey;
        if (include.resolvedSourceId !== scope.sourceId) {
          const position = positions.find(
            (candidatePosition) =>
              candidatePosition.owningSourceId === scope.sourceId &&
              candidatePosition.resolvedSourceId === include.resolvedSourceId,
          );
          if (position)
            selected = resolveKnowledgeSourcePositionScope(position, scope.relativeScopeKey);
          else {
            if (owner.vaultLocator === null || candidate.vaultLocator === null)
              fail('KNOWLEDGE_QUERY_FOLDER_POSITION_UNQUALIFIED');
            const nativePosition = knowledgeVaultSourcePosition(
              {
                sourceId: scope.sourceId,
                vaultLocator: parseRelativeLocatorScopeKey(owner.vaultLocator),
              },
              {
                sourceId: parseSourceId(candidate.sourceId),
                vaultLocator: parseRelativeLocatorScopeKey(candidate.vaultLocator),
                targetKind: parseProductSourceTargetKind(candidate.targetKind),
              },
            );
            selected = nativePosition
              ? resolveKnowledgeSourcePositionScope(nativePosition, scope.relativeScopeKey)
              : null;
          }
        }
        if (selected === null) continue;
        requiredSources?.add(include.resolvedSourceId);
        const excluded = facts
          .filter(
            (fact) =>
              fact.scopeEffect === 'EXCLUDE' && fact.resolvedSourceId === include.resolvedSourceId,
          )
          .map((fact) => relativeScopePredicate(fact.resolvedRelativeScopeKey));
        branches.push(
          sql<boolean>`(${knowledgeItems.sourceId} = ${include.resolvedSourceId} and ${relativeScopePredicate(include.resolvedRelativeScopeKey)} and ${relativeScopePredicate(selected)} and not (${excluded.length ? or(...excluded)! : sql`0`}))`,
        );
      }
      return branches.length ? (or(...branches) as SQL<boolean>) : sql<boolean>`0`;
    }
    case 'DIRECTORY': {
      requiredSources?.add(query.scope.sourceId);
      const prefix = `${query.scope.relativeDirectoryKey}/`;
      return sql<boolean>`${knowledgeItems.sourceId} = ${query.scope.sourceId}
        and substr(${knowledgeItems.relativeLocatorKey}, 1, length(${prefix})) = ${prefix}`;
    }
  }
}

/** Scope qualification is shared with the actual query; an unobserved Source cannot look empty. */
export function runReadQuerySourceBaselines(database: DatabaseSync, payload: unknown) {
  const query = validateKnowledgeQuery(payload),
    db = drizzle({ client: database }),
    required = new Set<string>();
  const inScope = scopePredicate(query, db, required);
  const rows = db
    .select({
      sourceId: knowledgeSources.sourceId,
      committedRevision: sourceMaterialization.revision,
      completedDiscoveryRevision: sourceMaterialization.completedDiscoveryRevision,
      enabled: sourceBindings.enabled,
      availability: knowledgeSources.availability,
      markdownPending: sql<number>`exists(select 1 from ${knowledgeItems}
        where ${knowledgeItems.sourceId} = ${knowledgeSources.sourceId} and ${visibleItemSQL()}
          and ${knowledgeItems.presence} = 'PRESENT' and ${knowledgeItems.assetKind} = 'MARKDOWN'
          and ${knowledgeItems.contentFactsRevision} is null
          ${query.folderUsage && inScope ? sql`and ${inScope}` : sql.empty()})`,
      contentPending: sql<number>`exists(select 1 from ${knowledgeItems}
        where ${knowledgeItems.sourceId} = ${knowledgeSources.sourceId} and ${visibleItemSQL()}
          and ${knowledgeItems.presence} = 'PRESENT' and ${knowledgeItems.contentFactsRevision} is null)`,
    })
    .from(knowledgeSources)
    .leftJoin(sourceMaterialization, eq(knowledgeSources.sourceId, sourceMaterialization.sourceId))
    .leftJoin(sourceBindings, eq(knowledgeSources.sourceId, sourceBindings.sourceId))
    .where(
      and(
        visibleSourceSQL(knowledgeSources.sourceId),
        query.scope.kind === 'GLOBAL'
          ? undefined
          : inArray(knowledgeSources.sourceId, [...required]),
      ),
    )
    .all();
  return rows.map((row) => ({ ...row, sourceId: parseSourceId(row.sourceId) }));
}

function simpleFilterPredicate(filter: KnowledgeQueryFilter): SQL<boolean> | undefined {
  switch (filter.kind) {
    case 'COMPARE':
      return undefined;
    case 'TAG':
      return matchSearchableTag(filter.tag);
    case 'TEXT': {
      const fileKey = normalizeFileNameSearchTerm(filter.query);
      const tagKey = normalizeTag(filter.query);
      return (
        or(
          fileKey ? sql<boolean>`instr(${knowledgeItems.fileNameKey}, ${fileKey}) > 0` : undefined,
          tagKey
            ? sql<boolean>`exists (select 1 from ${itemTags} where ${itemTags.itemId} = ${knowledgeItems.itemId}
              and instr(${itemTags.canonicalKey}, ${tagKey}) > 0)`
            : undefined,
          matchCountry(filter.query),
        )?.mapWith(Boolean) ?? sql<boolean>`false`
      );
    }
    case 'AVAILABILITY':
      return sql<boolean>`${availabilityExpression()} = ${filter.availability}`;
    case 'ASSET_KIND':
      return sql<boolean>`${knowledgeItems.assetKind} = ${filter.assetKind}`;
  }
}

function matchCountry(value: string): SQL<boolean> | undefined {
  const codes = resolveRegionCodesForQuery(value);
  return codes.length
    ? sql<boolean>`exists (select 1 from ${itemMedia}
    where ${itemMedia.itemId} = ${knowledgeItems.itemId} and ${inArray(itemMedia.geoCountryCode, codes)})`
    : undefined;
}

function matchSearchableTag(value: string): SQL<boolean> {
  return or(
    sql<boolean>`exists (select 1 from ${itemTags} where ${itemTags.itemId} = ${knowledgeItems.itemId}
      and ${itemTags.canonicalKey} = ${normalizeTag(value)})`,
    matchCountry(value),
  )!.mapWith(Boolean);
}

export function runReadSearchableTags(
  database: DatabaseSync,
  scope: KnowledgeQueryScope,
  locale: string,
): readonly SearchableTag[] {
  const db = drizzle({ client: database });
  const visible = and(visibleItemSQL(), scopePredicate({ scope }, db))!;
  const keys = db
    .select({
      key: itemTags.canonicalKey,
      count: sql<number>`count(distinct ${itemTags.itemId})`,
      authored: sql<number>`max(${itemTags.origin} <> 'MEDIA_GEO')`,
      name: sql<string | null>`max(${globalTags.name})`,
    })
    .from(itemTags)
    .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemTags.itemId))
    .leftJoin(globalTags, eq(globalTags.canonicalKey, itemTags.canonicalKey))
    .where(visible)
    .groupBy(itemTags.canonicalKey)
    .all();
  const countByKey = new Map(keys.map(({ key, count }) => [key, count]));
  const tags = new Map<string, SearchableTag>();
  for (const entry of keys) {
    if (entry.authored)
      tags.set(entry.key, {
        label: entry.name ?? entry.key,
        filterTag: entry.key,
        aliases: [],
        count: entry.count,
        readonly: false,
      });
  }
  function addPlace(en: string | null, zh: string | null, countryCode?: string) {
    if (!en) return;
    const label = (locale === 'zh-CN' ? zh : undefined) ?? en;
    const key = normalizeTag(label);
    const existing = tags.get(key);
    tags.set(key, {
      label,
      filterTag: key,
      enLabel: en,
      ...(zh ? { zhLabel: zh } : {}),
      ...(countryCode ? { countryCode } : {}),
      aliases: [...new Set([...(existing?.aliases ?? []), en, ...(zh ? [zh] : [])])],
      count: countByKey.get(key) ?? 0,
      readonly: existing?.readonly ?? true,
    });
  }
  const places = db
    .selectDistinct({
      city: itemMedia.geoCity,
      cityZh: itemMedia.geoCityZh,
      state: itemMedia.geoState,
      stateZh: itemMedia.geoStateZh,
      country: itemMedia.geoCountry,
      code: itemMedia.geoCountryCode,
    })
    .from(itemMedia)
    .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemMedia.itemId))
    .where(and(visible, isNotNull(itemMedia.geoCountryCode)))
    .all();
  for (const place of places) {
    addPlace(place.city, place.cityZh);
    addPlace(place.state, place.stateZh);
    addPlace(
      place.country,
      place.code ? (formatRegionName(place.code, 'zh-CN') ?? null) : null,
      place.code ?? undefined,
    );
  }
  const countryKeys = [...tags.keys()].flatMap((key) =>
    resolveRegionCodesForQuery(key).map((code) => [key, code]),
  );
  if (countryKeys.length) {
    const countries = db.all<{ key: string; count: number }>(sql`
      with requested(key,code) as (
        select json_extract(value,'$[0]'), json_extract(value,'$[1]') from json_each(${JSON.stringify(countryKeys)})
      ), matches(key,id) as (
        select requested.key,${itemMedia.itemId} from requested
        join ${itemMedia} on requested.code = ${itemMedia.geoCountryCode}
        join ${knowledgeItems} on ${knowledgeItems.itemId} = ${itemMedia.itemId}
        where ${visible}
        union
        select requested.key,${itemTags.itemId} from requested
        join ${itemTags} on requested.key = ${itemTags.canonicalKey}
        join ${knowledgeItems} on ${knowledgeItems.itemId} = ${itemTags.itemId}
        where ${visible}
      ) select key,count(*) as count from matches group by key
    `);
    for (const { key, count } of countries) {
      const tag = tags.get(key);
      if (tag) tags.set(key, { ...tag, count });
    }
  }
  return [...tags.values()].toSorted((a, b) => a.label.localeCompare(b.label, locale));
}

function propertyDependent(query: KnowledgeQuery): boolean {
  if (query.filters.some((filter) => filter.kind === 'COMPARE' && filter.field.kind === 'PROPERTY'))
    return true;
  if (query.sort.some((sort) => sort.field.kind === 'PROPERTY')) return true;
  if (query.groupBy?.kind === 'SCALAR_PROPERTY') return true;
  if (query.groupBy && ['DAY', 'MONTH', 'YEAR'].includes(query.groupBy.kind)) return true;
  if (
    query.aggregate &&
    query.aggregate.kind !== 'COUNT' &&
    query.aggregate.field.kind === 'PROPERTY'
  )
    return true;
  if (query.timeRange?.field.kind === 'PROPERTY') return true;
  return false;
}

function diagnosticBasePredicates(
  query: KnowledgeQuery,
  db: ReturnType<typeof drizzle>,
): SQL<boolean>[] {
  const predicates: SQL<boolean>[] = [visibleItemSQL()];
  const scope = scopePredicate(query, db);
  if (scope) predicates.push(scope);
  for (const filter of query.filters) {
    const predicate = simpleFilterPredicate(filter);
    if (predicate) predicates.push(predicate);
  }
  return predicates;
}

function finalPredicates(query: KnowledgeQuery, db: ReturnType<typeof drizzle>): SQL<boolean>[] {
  const predicates = diagnosticBasePredicates(query, db);
  if (propertyDependent(query)) {
    predicates.push(
      sql<boolean>`${knowledgeItems.metadataState} not in ('MALFORMED','INCOMPATIBLE')`,
    );
  }
  for (const filter of query.filters) {
    if (filter.kind === 'COMPARE') predicates.push(compareFilter(filter));
  }
  if (query.timeRange) {
    const expression = storedValue(query.timeRange.field);
    const start = transportValue(query.timeRange.field, query.timeRange.start);
    const end = transportValue(query.timeRange.field, query.timeRange.end);
    predicates.push(sql<boolean>`${expression} >= ${start} and ${expression} <= ${end}`);
  }
  return predicates;
}

function whereExpression(predicates: readonly SQL<boolean>[]): SQL | undefined {
  return predicates.length === 0 ? undefined : and(...predicates);
}

function sortExpressions(sort: readonly KnowledgeQuerySort[]): SQL[] {
  return sort.map((entry) => storedValue(entry.field));
}

function orderByExpressions(
  sort: readonly KnowledgeQuerySort[],
  expressions: readonly SQL[],
): SQL[] {
  const order = sort.map((entry, index) =>
    entry.direction === 'ASC' ? asc(expressions[index]!) : desc(expressions[index]!),
  );
  order.push(asc(knowledgeItems.itemId));
  return order;
}

function cursorScalarMatchesField(
  field: KnowledgeQuerySortField,
  value: unknown,
): value is CursorScalar {
  if (value === null)
    return (
      field.kind === 'PROPERTY' ||
      field.kind === 'FILE_MODIFIED_TIME' ||
      field.kind === 'FILE_CREATED_TIME' ||
      field.kind === 'FILE_SIZE'
    );
  if (field.kind === 'AVAILABILITY') {
    try {
      parseProductAvailability(value);
      return true;
    } catch {
      return false;
    }
  }
  if (field.kind === 'ASSET_KIND') {
    try {
      parseAssetKind(value);
      return true;
    } catch {
      return false;
    }
  }
  switch (field.valueKind) {
    case 'NUMBER':
      return typeof value === 'number' && Number.isFinite(value);
    case 'BOOLEAN':
      return typeof value === 'boolean' || value === 0 || value === 1;
    case 'DATE':
      return isRepresentedDate(value);
    case 'DATETIME':
      return isRepresentedDateTime(value);
    case 'TEXT':
    case 'TAG':
      return typeof value === 'string';
    case 'LIST':
      return false;
  }
}

function validateCursorSortValues(
  values: readonly unknown[],
  sort: readonly KnowledgeQuerySort[],
): CursorScalar[] {
  if (values.length !== sort.length) fail('KNOWLEDGE_QUERY_CURSOR_INVALID');
  const result: CursorScalar[] = [];
  for (let index = 0; index < sort.length; index += 1) {
    const value = values[index];
    if (!cursorScalarMatchesField(sort[index]!.field, value))
      fail('KNOWLEDGE_QUERY_CURSOR_INVALID');
    result.push(value);
  }
  return result;
}

function decodeCursor(cursor: string, sort: readonly KnowledgeQuerySort[]): QueryCursorPayload {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      fail('KNOWLEDGE_QUERY_CURSOR_INVALID');
    const value = parsed as Record<string, unknown>;
    if (value.version !== 1 || !Array.isArray(value.sortValues))
      fail('KNOWLEDGE_QUERY_CURSOR_INVALID');
    const sortValues = validateCursorSortValues(value.sortValues, sort);
    const itemId = parseItemId(value.itemId);
    return { version: 1, sortValues, itemId };
  } catch (cause) {
    if (cause instanceof Error && cause.message === 'KNOWLEDGE_QUERY_CURSOR_INVALID') throw cause;
    fail('KNOWLEDGE_QUERY_CURSOR_INVALID');
  }
}

function encodeCursor(sortValues: readonly CursorScalar[], itemId: string): string {
  const payload: QueryCursorPayload = { version: 1, sortValues, itemId };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function cursorAfter(expression: SQL, last: CursorScalar, direction: 'ASC' | 'DESC'): SQL<boolean> {
  if (last === null) {
    return direction === 'ASC' ? sql<boolean>`${expression} is not null` : sql<boolean>`0`;
  }
  const value = typeof last === 'boolean' ? (last ? 1 : 0) : last;
  return direction === 'ASC'
    ? sql<boolean>`${expression} > ${value}`
    : sql<boolean>`(${expression} < ${value} or ${expression} is null)`;
}

function cursorEqual(expression: SQL, last: CursorScalar): SQL<boolean> {
  if (last === null) return sql<boolean>`${expression} is null`;
  const value = typeof last === 'boolean' ? (last ? 1 : 0) : last;
  return sql<boolean>`${expression} = ${value}`;
}

function cursorPredicate(
  query: KnowledgeQuery,
  expressions: readonly SQL[],
): SQL<boolean> | undefined {
  if (!query.cursor) return undefined;
  const cursor = decodeCursor(query.cursor, query.sort);
  const branches: SQL<boolean>[] = [];
  const equalPrefix: SQL<boolean>[] = [];
  for (let index = 0; index < expressions.length; index += 1) {
    branches.push(
      sql<boolean>`(${sql.join([...equalPrefix, cursorAfter(expressions[index]!, cursor.sortValues[index]!, query.sort[index]!.direction)], sql` and `)})`,
    );
    equalPrefix.push(cursorEqual(expressions[index]!, cursor.sortValues[index]!));
  }
  branches.push(
    sql<boolean>`(${sql.join([...equalPrefix, sql<boolean>`${knowledgeItems.itemId} > ${cursor.itemId}`], sql` and `)})`,
  );
  return sql<boolean>`(${sql.join(branches, sql` or `)})`;
}

function parseSortValues(json: string, sort: readonly KnowledgeQuerySort[]): CursorScalar[] {
  const value = JSON.parse(json) as unknown;
  if (!Array.isArray(value)) fail('KNOWLEDGE_QUERY_SORT_VALUE_INVALID');
  try {
    return validateCursorSortValues(value, sort);
  } catch {
    fail('KNOWLEDGE_QUERY_SORT_VALUE_INVALID');
  }
}

function assertScopedReferenceStateIntegrity(
  db: ReturnType<typeof drizzle>,
  query: KnowledgeQuery,
): void {
  const scope = scopePredicate(query, db);
  const rows = db
    .selectDistinct({
      sourceAvailability: knowledgeSources.availability,
      itemPresence: knowledgeItems.presence,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .where(whereExpression(scope ? [scope] : []))
    .all();
  for (const row of rows) {
    parseSourceAvailability(row.sourceAvailability);
    parseItemPresence(row.itemPresence);
  }
}

function diagnosticCounts(db: ReturnType<typeof drizzle>, query: KnowledgeQuery) {
  if (!propertyDependent(query)) return { excludedMalformed: 0, excludedIncompatible: 0 };
  const row = db
    .select({
      malformed: sql<number>`sum(case when ${knowledgeItems.metadataState} = 'MALFORMED' then 1 else 0 end)`,
      incompatible: sql<number>`sum(case when ${knowledgeItems.metadataState} = 'INCOMPATIBLE' then 1 else 0 end)`,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .where(whereExpression(diagnosticBasePredicates(query, db)))
    .get();
  return {
    excludedMalformed: Number(row?.malformed ?? 0),
    excludedIncompatible: Number(row?.incompatible ?? 0),
  };
}

function validItemCount(
  db: ReturnType<typeof drizzle>,
  query: KnowledgeQuery,
  predicates: readonly SQL<boolean>[],
): number {
  const row = db
    .select({ count: sql<number>`count(*)` })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .where(whereExpression(predicates))
    .get();
  return Number(row?.count ?? 0);
}

function readPropertyCatalog(db: ReturnType<typeof drizzle>, query: KnowledgeQuery): string[] {
  return db
    .selectDistinct({ key: itemProperties.propertyKey })
    .from(itemProperties)
    .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemProperties.itemId))
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .where(and(scopePredicate(query, db), visibleItemSQL()))
    .orderBy(asc(itemProperties.propertyKey))
    .all()
    .map((row) => row.key);
}

function libraryCoverRows(db: Pick<ReturnType<typeof drizzle>, 'select'>, attachmentId?: string) {
  return db
    .select({
      ownerItemId: itemDetails.bodyFileItemId,
      selectedId: itemDetails.coverAttachmentId,
      attachmentId: ikuKanbanAttachment.id,
      filename: ikuKanbanAttachment.filename,
      mime: ikuKanbanAttachment.mime,
      addedAt: ikuKanbanAttachment.createdAt,
      clearedAt: itemDetails.coverClearedAt,
      itemId: knowledgeItems.itemId,
      sourceId: knowledgeItems.sourceId,
      relativeLocator: knowledgeItems.relativeLocator,
      assetKind: knowledgeItems.assetKind,
      itemPresence: knowledgeItems.presence,
      sourceAvailability: knowledgeSources.availability,
      sizeBytes: knowledgeItems.sizeBytes,
      mtimeMs: knowledgeItems.mtimeMs,
    })
    .from(itemDetails)
    .leftJoin(
      ikuKanbanAttachment,
      and(
        eq(ikuKanbanAttachment.cardId, itemDetails.id),
        attachmentId === undefined ? undefined : eq(ikuKanbanAttachment.id, attachmentId),
      ),
    )
    .leftJoin(knowledgeItems, eq(knowledgeItems.itemId, ikuKanbanAttachment.itemId))
    .leftJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId));
}

type LibraryCoverRow = ReturnType<ReturnType<typeof libraryCoverRows>['all']>[number];

function projectSelectedLibraryCover(row: LibraryCoverRow) {
  if (row.itemId === null || row.sourceAvailability === null) return null;
  return {
    reference: mapProductRowToKnowledgeItemReference(row),
    sizeBytes: row.sizeBytes,
    mtimeMs: row.mtimeMs,
  };
}

export function readSelectedLibraryCover(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  cardId: string,
  attachmentId: string,
) {
  const row = libraryCoverRows(db, attachmentId)
    .where(and(eq(itemDetails.id, cardId), eq(itemDetails.coverAttachmentId, attachmentId)))
    .get();
  return row?.ownerItemId
    ? {
        itemId: parseItemId(row.ownerItemId),
        cover: projectSelectedLibraryCover(row),
      }
    : null;
}

function rowsResult(db: ReturnType<typeof drizzle>, query: KnowledgeQuery): KnowledgeQueryResult {
  const display = query.display;
  if (query.limit === 0) {
    return {
      kind: 'ROWS',
      rows: [],
      propertyCatalog: readPropertyCatalog(db, query),
      diagnostics: { validRowsUsed: 0, ...diagnosticCounts(db, query) },
    };
  }
  const expressions = sortExpressions(query.sort);
  const predicates = finalPredicates(query, db);
  const after = cursorPredicate(query, expressions);
  if (after) predicates.push(after);
  const sortValues = sql<string>`json_array(${sql.join(expressions, sql`, `)})`;
  const rawRows = db
    .select({
      itemId: knowledgeItems.itemId,
      sourceId: knowledgeItems.sourceId,
      relativeLocator: knowledgeItems.relativeLocator,
      assetKind: knowledgeItems.assetKind,
      sourceAvailability: knowledgeSources.availability,
      itemPresence: knowledgeItems.presence,
      sortValuesJson: sortValues,
      markdownProjectionVersion: knowledgeItems.markdownProjectionVersion,
      metadataOrderJson: display?.orderedMetadata
        ? knowledgeItems.metadataOrderJson
        : sql<null>`NULL`,
      metadataCoverCandidatesJson: display?.coverCandidates
        ? knowledgeItems.metadataCoverCandidatesJson
        : sql<null>`NULL`,
      coverClearedAt: display?.coverCandidates
        ? sql<number | null>`(select ${itemDetails.coverClearedAt} from ${itemDetails}
            where ${itemDetails.bodyFileItemId} = ${knowledgeItems.itemId})`
        : sql<null>`NULL`,
      markdownPropertiesCoverage: knowledgeItems.markdownPropertiesCoverage,
      markdownReferencesCoverage: knowledgeItems.markdownReferencesCoverage,
      sizeBytes: knowledgeItems.sizeBytes,
      mtimeMs: knowledgeItems.mtimeMs,
      birthtimeMs: knowledgeItems.birthtimeMs,
    })
    .from(knowledgeItems)
    .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
    .where(whereExpression(predicates))
    .orderBy(...orderByExpressions(query.sort, expressions))
    .limit(query.limit + 1)
    .all();

  const pageRows = rawRows.slice(0, query.limit);
  const itemIds = pageRows.map((row) => row.itemId);
  const tagFacts =
    display?.tags && itemIds.length
      ? db
          .selectDistinct({ itemId: itemTags.itemId, tag: itemTags.canonicalKey })
          .from(itemTags)
          .where(and(inArray(itemTags.itemId, itemIds), ne(itemTags.origin, 'MEDIA_GEO')))
          .orderBy(asc(itemTags.canonicalKey))
          .all()
      : [];
  const shapes =
    display &&
    (display.orderedMetadata || display.propertyKeys.length || display.tags) &&
    itemIds.length
      ? db
          .select()
          .from(itemProperties)
          .where(
            and(
              inArray(itemProperties.itemId, itemIds),
              ...(display.orderedMetadata
                ? []
                : [
                    or(
                      inArray(itemProperties.propertyKey, [...display.propertyKeys]),
                      display.tags ? sql`lower(${itemProperties.propertyKey}) = 'tags'` : undefined,
                    ),
                  ]),
              ...(display.fullMarkdown
                ? []
                : [
                    display.tags
                      ? or(
                          ne(itemProperties.shape, 'DISPLAY_ONLY'),
                          sql`lower(${itemProperties.propertyKey}) = 'tags'`,
                        )
                      : ne(itemProperties.shape, 'DISPLAY_ONLY'),
                  ]),
            ),
          )
          .all()
      : [];
  const values = shapes.length
    ? db
        .select()
        .from(itemPropertyValues)
        .where(
          and(
            inArray(itemPropertyValues.itemId, itemIds),
            inArray(itemPropertyValues.propertyKey, [...display!.propertyKeys]),
          ),
        )
        .orderBy(asc(itemPropertyValues.ordinal))
        .all()
    : [];
  const tagsByItem = new Map<string, string[]>();
  for (const fact of tagFacts) {
    const tags = tagsByItem.get(fact.itemId) ?? [];
    tags.push(fact.tag);
    tagsByItem.set(fact.itemId, tags);
  }
  const valuesByProperty = new Map<
    string,
    NonNullable<KnowledgeQueryRow['display']>['properties'][number]['values'][number][]
  >();
  for (const fact of values) {
    const key = JSON.stringify([fact.itemId, fact.propertyKey]);
    const list = valuesByProperty.get(key) ?? [];
    const valueKind = fact.valueKind;
    let value: string | number | boolean | null;
    switch (valueKind) {
      case 'BOOLEAN':
        value = fact.booleanValue === null ? null : fact.booleanValue === 1;
        break;
      case 'NUMBER':
        value = fact.numberValue;
        break;
      case 'DATE':
        value = fact.dateValue;
        break;
      case 'DATETIME':
        value = fact.datetimeValue;
        break;
      case 'TAG':
      case 'TEXT':
        value = fact.textValue;
        break;
      default:
        fail('KNOWLEDGE_QUERY_DISPLAY_VALUE_INVALID');
    }
    if (value === null) fail('KNOWLEDGE_QUERY_DISPLAY_VALUE_INVALID');
    list.push({ valueKind, value });
    valuesByProperty.set(key, list);
  }
  const propertiesByItem = new Map<
    string,
    NonNullable<KnowledgeQueryRow['display']>['properties'][number]
  >();
  for (const shape of shapes) {
    if (!['NULL', 'SCALAR', 'LIST', 'DISPLAY_ONLY'].includes(shape.shape))
      fail('KNOWLEDGE_QUERY_DISPLAY_SHAPE_INVALID');
    let projectedValues: MarkdownProjectedValue[] = [];
    if (
      (display?.fullMarkdown || (display?.tags && isMarkdownTagsProperty(shape.propertyKey))) &&
      shape.projectedEntriesJson !== null
    ) {
      projectedValues = decodeCommittedProjectedValues(shape.projectedEntriesJson);
      if (display.tags && isMarkdownTagsProperty(shape.propertyKey)) {
        const tags = new Set(tagsByItem.get(shape.itemId) ?? []);
        const collect = (value: MarkdownProjectedValue) => {
          if (value.kind === 'Tag') tags.add(value.canonicalKey);
          else if (value.kind === 'List') value.items.forEach(collect);
        };
        projectedValues.forEach(collect);
        tagsByItem.set(shape.itemId, [...tags].toSorted());
      }
    }
    const key = JSON.stringify([shape.itemId, shape.propertyKey]);
    propertiesByItem.set(key, {
      propertyKey: shape.propertyKey,
      shape: shape.shape as NonNullable<
        KnowledgeQueryRow['display']
      >['properties'][number]['shape'],
      values: valuesByProperty.get(JSON.stringify([shape.itemId, shape.propertyKey])) ?? [],
      ...(display?.fullMarkdown ? { projectedValues } : {}),
    });
  }
  const referencesByItem = new Map<string, MarkdownBodyReference[]>();
  if (display?.bodyReferences && itemIds.length) {
    const facts = db
      .select()
      .from(itemBodyReferences)
      .where(
        and(
          inArray(itemBodyReferences.itemId, itemIds),
          inArray(itemBodyReferences.referenceKind, MARKDOWN_CONTENT_REFERENCE_KINDS),
        ),
      )
      .orderBy(
        asc(itemBodyReferences.itemId),
        asc(itemBodyReferences.referenceKind),
        asc(itemBodyReferences.ordinal),
      )
      .all();
    for (const { itemId, ordinal: _ordinal, referenceKind: _kind, ...reference } of facts) {
      const orderedReferences = referencesByItem.get(itemId) ?? [];
      orderedReferences.push({
        ...reference,
        syntax: reference.syntax as MarkdownBodyReference['syntax'],
      });
      referencesByItem.set(itemId, orderedReferences);
    }
  }
  const coverCandidates = new Map<string, KnowledgeCoverCandidates>();
  const coverFileReferences = new Map<
    string,
    NonNullable<NonNullable<KnowledgeQueryRow['display']>['coverFileReferences']>[number][]
  >();
  const coverAttachments = new Map<
    string,
    NonNullable<NonNullable<KnowledgeQueryRow['display']>['coverAttachment']>
  >();
  const registeredCoverTargets = new Map<string, { target: string; addedAt: number }[]>();
  if (display?.coverCandidates && itemIds.length) {
    const selected = libraryCoverRows(db)
      .where(
        and(
          inArray(itemDetails.bodyFileItemId, itemIds),
          isNotNull(knowledgeSources.sourceId),
          or(
            eq(ikuKanbanAttachment.id, itemDetails.coverAttachmentId),
            eq(ikuKanbanAttachment.directLink, true),
          ),
        ),
      )
      .orderBy(asc(ikuKanbanAttachment.createdAt), asc(ikuKanbanAttachment.id))
      .all();
    for (const attachment of selected) {
      const owner = attachment.ownerItemId!;
      const cover = projectSelectedLibraryCover(attachment);
      if (!cover || attachment.attachmentId === null || attachment.addedAt === null) continue;
      if (attachment.selectedId !== null) {
        if (attachment.attachmentId === attachment.selectedId) coverAttachments.set(owner, cover);
        continue;
      }
      const reference = cover.reference;
      if (
        reference.availability !== 'PRESENT' ||
        attachment.filename === null ||
        !isIkuKanbanCoverAttachment({ filename: attachment.filename, mime: attachment.mime }) ||
        (attachment.clearedAt !== null && attachment.addedAt <= attachment.clearedAt)
      )
        continue;
      const target = `attachment:${attachment.attachmentId}`;
      const targets = registeredCoverTargets.get(owner) ?? [];
      targets.push({ target, addedAt: attachment.addedAt });
      registeredCoverTargets.set(owner, targets);
      const entries = coverFileReferences.get(owner) ?? [];
      entries.push({ target, reference });
      coverFileReferences.set(owner, entries);
    }
  }
  if (display?.coverCandidates) {
    const cleared = new Map<string, number>();
    for (const row of pageRows) {
      if (row.assetKind !== 'MARKDOWN') continue;
      if (row.coverClearedAt !== null) {
        cleared.set(row.itemId, row.coverClearedAt);
        coverCandidates.set(row.itemId, {
          status: 'READY',
          properties: [],
          body: [],
          clearedAt: row.coverClearedAt,
        });
        continue;
      }
      const representation = readMetadataCoverCandidateRepresentation(
        row.metadataCoverCandidatesJson,
      );
      coverCandidates.set(
        row.itemId,
        representation === null
          ? { status: 'PENDING' }
          : {
              status: 'READY',
              properties:
                representation.targets === null
                  ? null
                  : representation.targets.filter(isLibraryCoverRawTargetAdmissible),
              body: [],
            },
      );
    }
    const bodyIds = [...coverCandidates].flatMap(([itemId, candidates]) =>
      candidates.status === 'READY' &&
      candidates.properties !== null &&
      !coverAttachments.has(itemId)
        ? [itemId]
        : [],
    );
    const targetsByItem = new Map<string, Map<string, { target: string; addedAt: number }>>();
    if (bodyIds.length) {
      const owner = alias(knowledgeItems, 'cover_owner');
      const rawObservation = alias(folderReferenceFirstSeen, 'cover_raw_observation');
      const linkedFiles = db
        .select({
          ownerItemId: itemBodyReferences.itemId,
          referenceKind: itemBodyReferences.referenceKind,
          isEmbed: itemBodyReferences.isEmbed,
          target: itemBodyReferences.target,
          addedAt: folderReferenceFirstSeen.observedMs,
          rawAddedAt: rawObservation.observedMs,
          itemId: knowledgeItems.itemId,
          sourceId: knowledgeItems.sourceId,
          relativeLocator: knowledgeItems.relativeLocator,
          assetKind: knowledgeItems.assetKind,
          itemPresence: knowledgeItems.presence,
          sourceAvailability: knowledgeSources.availability,
        })
        .from(itemBodyReferences)
        .innerJoin(owner, eq(owner.itemId, itemBodyReferences.itemId))
        .leftJoin(knowledgeItems, eq(knowledgeItems.itemId, itemBodyReferences.targetItemId))
        .leftJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
        .leftJoin(
          folderReferenceFirstSeen,
          and(
            eq(folderReferenceFirstSeen.sourceId, owner.sourceId),
            eq(folderReferenceFirstSeen.relativeLocatorKey, owner.relativeLocatorKey),
            eq(folderReferenceFirstSeen.targetKind, 'FILE'),
            eq(folderReferenceFirstSeen.target, knowledgeItems.itemId),
          ),
        )
        .leftJoin(
          rawObservation,
          and(
            eq(rawObservation.sourceId, owner.sourceId),
            eq(rawObservation.relativeLocatorKey, owner.relativeLocatorKey),
            eq(rawObservation.targetKind, 'FILE_LINK'),
            eq(rawObservation.target, itemBodyReferences.target),
          ),
        )
        .where(
          and(
            inArray(itemBodyReferences.itemId, bodyIds),
            inArray(itemBodyReferences.referenceKind, [
              'PROPERTY_COVER',
              ...MARKDOWN_CONTENT_REFERENCE_KINDS,
            ]),
            or(eq(itemBodyReferences.isEmbed, true), sql`${knowledgeItems.itemId} IS NOT NULL`),
          ),
        )
        .orderBy(asc(itemBodyReferences.itemId), asc(itemBodyReferences.ordinal))
        .all();
      for (const linked of linkedFiles) {
        const reference =
          linked.relativeLocator &&
          linked.sourceAvailability &&
          isIkuKanbanCoverAttachment({
            filename: posix.basename(linked.relativeLocator),
            mime: null,
            localPath: null,
          })
            ? mapProductRowToKnowledgeItemReference(linked)
            : undefined;
        const bound = reference?.availability === 'PRESENT' ? reference : undefined;
        const addedAt = linked.addedAt ?? linked.rawAddedAt ?? 0;
        const clearedAt = cleared.get(linked.ownerItemId);
        if (
          clearedAt !== undefined &&
          (!bound ||
            linked.referenceKind === 'PROPERTY_COVER' ||
            linked.addedAt === null ||
            linked.addedAt <= clearedAt)
        )
          continue;
        if (
          (linked.referenceKind === 'BODY' &&
            (bound || (linked.isEmbed && isLibraryCoverRawTargetAdmissible(linked.target)))) ||
          (linked.referenceKind === 'PROPERTY' &&
            clearedAt !== undefined &&
            bound &&
            isLibraryCoverRawTargetAdmissible(linked.target))
        ) {
          const targets =
            targetsByItem.get(linked.ownerItemId) ??
            new Map<string, { target: string; addedAt: number }>();
          const identity = bound?.itemId ?? linked.target;
          if (!targets.has(identity)) targets.set(identity, { target: linked.target, addedAt });
          targetsByItem.set(linked.ownerItemId, targets);
        }
        if (!bound) continue;
        const entries = coverFileReferences.get(linked.ownerItemId) ?? [];
        entries.push({ target: linked.target, reference: bound });
        coverFileReferences.set(linked.ownerItemId, entries);
      }
    }
    for (const [itemId, candidates] of coverCandidates) {
      if (candidates.status !== 'READY') continue;
      const targets = [
        ...(targetsByItem.get(itemId)?.values() ?? []),
        ...(registeredCoverTargets.get(itemId) ?? []),
      ];
      const chronological =
        cleared.has(itemId) || targets.some(({ addedAt }) => addedAt !== targets[0]?.addedAt);
      if (chronological) targets.sort((a, b) => a.addedAt - b.addedAt);
      coverCandidates.set(
        itemId,
        cleared.has(itemId) && !targets.length
          ? { status: 'SUPPRESSED' }
          : {
              ...candidates,
              body: targets.map(({ target }) => target),
              ...(chronological ? { chronological: true } : {}),
            },
      );
    }
  }
  const orderedMetadata = (
    row: (typeof pageRows)[number],
  ): readonly MarkdownProjectedValue[] | null => {
    return reconstructCommittedOrderedMetadata(
      row.metadataOrderJson,
      (key) => propertiesByItem.get(JSON.stringify([row.itemId, key]))?.projectedValues,
    );
  };
  const rows: KnowledgeQueryRow[] = pageRows.map((row) => ({
    reference: mapProductRowToKnowledgeItemReference(row),
    ...(display
      ? {
          display: {
            tags: tagsByItem.get(row.itemId) ?? [],
            propertyKeys: display.propertyKeys,
            ...(display.coverCandidates
              ? { coverVersion: { sizeBytes: row.sizeBytes, mtimeMs: row.mtimeMs } }
              : {}),
            ...(coverCandidates.has(row.itemId)
              ? { coverCandidates: coverCandidates.get(row.itemId)! }
              : {}),
            ...(coverAttachments.has(row.itemId)
              ? { coverAttachment: coverAttachments.get(row.itemId)! }
              : {}),
            ...(coverFileReferences.has(row.itemId)
              ? { coverFileReferences: coverFileReferences.get(row.itemId)! }
              : {}),
            ...(display.fileFacts
              ? {
                  fileFacts: {
                    sizeBytes: row.sizeBytes,
                    mtimeMs: row.mtimeMs,
                    birthtimeMs: row.birthtimeMs,
                  },
                }
              : {}),
            ...(display.fullMarkdown
              ? {
                  markdown: {
                    version: row.markdownProjectionVersion,
                    propertiesCoverage:
                      row.markdownPropertiesCoverage as MarkdownReadCoverage | null,
                    referencesCoverage:
                      row.markdownReferencesCoverage as MarkdownReadCoverage | null,
                    ...(display.orderedMetadata ? { orderedMetadata: orderedMetadata(row) } : {}),
                    ...(display.bodyReferences
                      ? { references: referencesByItem.get(row.itemId) ?? [] }
                      : {}),
                  },
                }
              : {}),
            properties: display.propertyKeys.map(
              (propertyKey) =>
                propertiesByItem.get(JSON.stringify([row.itemId, propertyKey])) ?? {
                  propertyKey,
                  shape: 'MISSING' as const,
                  values: [],
                },
            ),
          },
        }
      : {}),
  }));
  const propertyCatalog = display?.propertyCatalog ? readPropertyCatalog(db, query) : undefined;
  const diagnostics = diagnosticCounts(db, query);
  let nextCursor: string | undefined;
  if (rawRows.length > query.limit && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1]!;
    nextCursor = encodeCursor(
      parseSortValues(last.sortValuesJson, query.sort),
      String(last.itemId),
    );
  }
  return {
    kind: 'ROWS',
    rows,
    ...(propertyCatalog ? { propertyCatalog } : {}),
    ...(nextCursor ? { nextCursor } : {}),
    diagnostics: {
      validRowsUsed: rows.length,
      ...diagnostics,
    },
  };
}

function aggregateValueExpression(aggregate: KnowledgeQueryAggregate): SQL<string | number | null> {
  if (aggregate.kind === 'COUNT') {
    return sql<string | number | null>`count(distinct ${knowledgeItems.itemId})`;
  }
  const expression = storedValue(aggregate.field);
  switch (aggregate.kind) {
    case 'SUM':
      return sql<string | number | null>`sum(${expression})`;
    case 'AVG':
      return sql<string | number | null>`avg(${expression})`;
    case 'MIN':
      return sql<string | number | null>`min(${expression})`;
    case 'MAX':
      return sql<string | number | null>`max(${expression})`;
  }
}

function aggregateRowCountExpression(aggregate: KnowledgeQueryAggregate): SQL<number> {
  return aggregate.kind === 'COUNT'
    ? sql<number>`count(distinct ${knowledgeItems.itemId})`
    : sql<number>`count(${storedValue(aggregate.field)})`;
}

function groupExpression(groupBy: KnowledgeQueryGroupBy): SQL<string | number | null> {
  if (groupBy.kind === 'TAG') return sql<string | number | null>`${itemTags.canonicalKey}`;
  if (groupBy.kind === 'SCALAR_PROPERTY') {
    return storedValue({
      kind: 'PROPERTY',
      propertyKey: groupBy.propertyKey,
      valueKind: groupBy.valueKind,
    });
  }
  const value = storedValue(groupBy.field);
  const length = groupBy.kind === 'DAY' ? 10 : groupBy.kind === 'MONTH' ? 7 : 4;
  return sql<string | number | null>`substr(${value}, 1, ${length})`;
}

function normalizeGroupKey(
  groupBy: KnowledgeQueryGroupBy | undefined,
  value: string | number | null,
) {
  if (groupBy?.kind === 'SCALAR_PROPERTY' && groupBy.valueKind === 'BOOLEAN' && value !== null) {
    return Number(value) !== 0;
  }
  return value;
}

function bucketStart(
  query: KnowledgeQuery,
  groupBy: Extract<KnowledgeQueryGroupBy, { readonly kind: 'DAY' | 'MONTH' | 'YEAR' }>,
): string {
  if (!query.timeRange) fail('KNOWLEDGE_QUERY_EMPTY_BUCKET_RANGE_REQUIRED');
  const raw =
    groupBy.field.valueKind === 'DATETIME'
      ? representedDateTimeQueryKey(query.timeRange.start)
      : query.timeRange.start;
  return raw.slice(0, groupBy.kind === 'DAY' ? 10 : groupBy.kind === 'MONTH' ? 7 : 4);
}

function bucketEnd(
  query: KnowledgeQuery,
  groupBy: Extract<KnowledgeQueryGroupBy, { readonly kind: 'DAY' | 'MONTH' | 'YEAR' }>,
): string {
  if (!query.timeRange) fail('KNOWLEDGE_QUERY_EMPTY_BUCKET_RANGE_REQUIRED');
  const raw =
    groupBy.field.valueKind === 'DATETIME'
      ? representedDateTimeQueryKey(query.timeRange.end)
      : query.timeRange.end;
  return raw.slice(0, groupBy.kind === 'DAY' ? 10 : groupBy.kind === 'MONTH' ? 7 : 4);
}

function nextBucket(value: string, kind: 'DAY' | 'MONTH' | 'YEAR'): string {
  const [yearText, monthText = '01', dayText = '01'] = value.split('-');
  const date = new Date(Date.UTC(Number(yearText), Number(monthText) - 1, Number(dayText)));
  if (kind === 'DAY') date.setUTCDate(date.getUTCDate() + 1);
  else if (kind === 'MONTH') date.setUTCMonth(date.getUTCMonth() + 1, 1);
  else date.setUTCFullYear(date.getUTCFullYear() + 1, 0, 1);
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return kind === 'YEAR' ? year : kind === 'MONTH' ? `${year}-${month}` : `${year}-${month}-${day}`;
}

function withEmptyBuckets(
  query: KnowledgeQuery,
  rows: readonly KnowledgeQueryAggregateRow[],
): KnowledgeQueryAggregateRow[] {
  if (!query.includeEmptyBuckets) return [...rows];
  const groupBy = query.groupBy;
  if (!groupBy || !['DAY', 'MONTH', 'YEAR'].includes(groupBy.kind)) {
    fail('KNOWLEDGE_QUERY_EMPTY_BUCKET_TIME_GROUP_REQUIRED');
  }
  const timeGroup = groupBy as Extract<
    KnowledgeQueryGroupBy,
    { readonly kind: 'DAY' | 'MONTH' | 'YEAR' }
  >;
  const byKey = new Map(rows.map((row) => [String(row.key), row]));
  const result: KnowledgeQueryAggregateRow[] = [];
  const end = bucketEnd(query, timeGroup);
  let cursor = bucketStart(query, timeGroup);
  while (cursor <= end) {
    if (result.length >= query.limit) fail('KNOWLEDGE_QUERY_AGGREGATE_LIMIT_EXCEEDED');
    const existing = byKey.get(cursor);
    result.push(
      existing ?? {
        key: cursor,
        value: query.aggregate?.kind === 'COUNT' || query.aggregate?.kind === 'SUM' ? 0 : null,
        rowCount: 0,
      },
    );
    cursor = nextBucket(cursor, timeGroup.kind);
  }
  return result;
}

function aggregateResult(
  db: ReturnType<typeof drizzle>,
  query: KnowledgeQuery,
): KnowledgeQueryResult {
  if (!query.aggregate) fail('KNOWLEDGE_QUERY_AGGREGATE_REQUIRED');
  const predicates = finalPredicates(query, db);
  const diagnostics = diagnosticCounts(db, query);
  const aggregateValue = aggregateValueExpression(query.aggregate);
  const rowCount = aggregateRowCountExpression(query.aggregate);
  const groupBy = query.groupBy;
  if (query.aggregate.kind !== 'COUNT') {
    predicates.push(sql<boolean>`${storedValue(query.aggregate.field)} is not null`);
  }
  if (groupBy?.kind === 'TAG') {
    predicates.push(
      sql<boolean>`exists (select 1 from ${itemTags} where ${itemTags.itemId} = ${knowledgeItems.itemId}
        and ${itemTags.origin} <> 'MEDIA_GEO')`,
    );
  } else if (groupBy) {
    predicates.push(sql<boolean>`${groupExpression(groupBy)} is not null`);
  }
  let rawRows: AggregateSqlRow[];
  if (!groupBy) {
    rawRows = db
      .select({
        groupKey: sql<null>`null`,
        value: aggregateValue,
        rowCount,
      })
      .from(knowledgeItems)
      .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
      .where(whereExpression(predicates))
      .all();
  } else if (groupBy.kind === 'TAG') {
    const queryTags = db
      .selectDistinct({ itemId: itemTags.itemId, canonicalKey: itemTags.canonicalKey })
      .from(itemTags)
      .where(ne(itemTags.origin, 'MEDIA_GEO'))
      .as('query_tags');
    rawRows = db
      .select({
        groupKey: queryTags.canonicalKey,
        value: aggregateValue,
        rowCount,
      })
      .from(knowledgeItems)
      .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
      .innerJoin(queryTags, eq(queryTags.itemId, knowledgeItems.itemId))
      .where(whereExpression(predicates))
      .groupBy(queryTags.canonicalKey)
      .orderBy(asc(queryTags.canonicalKey))
      .limit(query.limit + 1)
      .all();
  } else {
    const group = groupExpression(groupBy);
    rawRows = db
      .select({ groupKey: group, value: aggregateValue, rowCount })
      .from(knowledgeItems)
      .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
      .where(whereExpression(predicates))
      .groupBy(group)
      .orderBy(asc(group))
      .limit(query.limit + 1)
      .all();
  }

  const validRowsUsed =
    !groupBy && query.aggregate.kind === 'COUNT'
      ? Number(rawRows[0]?.rowCount ?? 0)
      : validItemCount(db, query, predicates);

  if (rawRows.length > query.limit) fail('KNOWLEDGE_QUERY_AGGREGATE_LIMIT_EXCEEDED');

  const rows = withEmptyBuckets(
    query,
    rawRows.map((row) => ({
      key: normalizeGroupKey(groupBy, row.groupKey),
      value: row.value,
      rowCount: Number(row.rowCount),
    })),
  );
  return {
    kind: 'AGGREGATE',
    rows,
    diagnostics: {
      validRowsUsed,
      ...diagnostics,
    },
  };
}

function mapFolderUrlUsage(row: {
  week: string;
  weekEndingOn: string;
  latestReference: string | null;
}): KnowledgeFolderUrlUsage {
  return {
    kind: 'URL',
    weekEndingOn: row.weekEndingOn,
    week: JSON.parse(row.week) as number[],
    latest: row.latestReference ? JSON.parse(row.latestReference) : null,
  };
}

const dayOffset = (index: number) => `${index - FOLDER_USAGE_WEEK_DAYS + 1} days`;

function folderUsageResult(
  db: ReturnType<typeof drizzle>,
  query: KnowledgeQuery,
): KnowledgeQueryResult {
  const inFolder = and(scopePredicate(query, db), visibleItemSQL())!;
  const present = sql`${availabilityExpression()} = 'PRESENT'`;
  const weeklyCounts = (direction?: 1 | -1) =>
    sql`json_array(${sql.join(
      Array.from(
        { length: FOLDER_USAGE_WEEK_DAYS },
        (_, index) => sql`count(*) filter (where day = date('now', 'localtime', ${dayOffset(index)})
      ${direction === undefined ? sql.empty() : sql`and direction = ${direction}`})`,
      ),
      sql`, `,
    )})`;
  const emptyWeek = JSON.stringify(Array(FOLDER_USAGE_WEEK_DAYS).fill(0));
  const endOfWeek = sql`date('now', 'localtime')`;
  const weekStart = sql`unixepoch('now', 'localtime', 'start of day', ${dayOffset(0)}, 'utc') * 1000`;
  const folderItems = sql`folder_items as (
    select ${knowledgeItems.itemId} as id, ${knowledgeItems.mtimeMs} as modified
    from ${knowledgeItems}
    join ${knowledgeSources} on ${knowledgeSources.sourceId} = ${knowledgeItems.sourceId}
    where ${inFolder} and ${present}
  )`;
  // File IDs and URL statistics share the same indexed reference scan.
  const folderLinks = sql`${folderItems}, body_links as materialized (
      select folder_items.id as note_id, folder_items.modified,
        ${itemBodyReferences.targetItemId} as file_id, ${itemBodyReferences.target} as target,
        ${itemBodyReferences.referenceKind} as reference_kind, ${itemBodyReferences.ordinal} as ordinal
      from ${itemBodyReferences} join folder_items on folder_items.id = ${itemBodyReferences.itemId}
      where ${inArray(itemBodyReferences.referenceKind, MARKDOWN_CONTENT_REFERENCE_KINDS)}
    ), url_links as (
      select note_id, modified, target, reference_kind, ordinal from body_links
      where ${folderHttpUrl(sql`target`)}
    ), url_notes as (
      select note_id, modified, reference_kind, ordinal from (
        select *, row_number() over (
          partition by note_id order by reference_kind, ordinal desc
        ) as chosen from url_links where modified is not null
      ) where chosen = 1
    ), reference_history as not materialized (
      select target_kind, target, added_ms, file_asset_kind, file_locator_key
      from ${folderReferenceFirstSeen} as ${sql.identifier(getTableName(knowledgeItems))}
      where ${inFolder} and target_kind ${query.folderUsage === 'URL_DETAILS' ? sql`= 'URL'` : sql`in ('URL', 'FILE')`}
    ), recent_references as (
      select target_kind, target, min(added_ms) as first_ms,
        min(file_asset_kind) as file_asset_kind, min(file_locator_key) as file_locator_key
      from reference_history
      where added_ms >= ${weekStart}
      group by target_kind, target
    ), new_references as (
      select * from recent_references
      where not exists (
        select 1 from reference_history
        where target_kind = recent_references.target_kind and target = recent_references.target
          and (added_ms is null or added_ms < ${weekStart})
      )
    ), url_usage as (
      select ${weeklyCounts()} as week, count(*) as activityCount,
        (select count(*) from url_notes) as noteCount,
        (select json_object('url', ${itemBodyReferences.target}, 'modifiedMs', latest_note.modified)
          from (select note_id, modified, reference_kind, ordinal from url_notes
            order by modified desc, note_id limit 1) as latest_note
          join ${itemBodyReferences} on ${itemBodyReferences.itemId} = latest_note.note_id
            and ${itemBodyReferences.referenceKind} = latest_note.reference_kind
            and ${itemBodyReferences.ordinal} = latest_note.ordinal) as latestReference
      from (
        select date(first_ms/1000.0, 'unixepoch', 'localtime') as day
        from new_references where target_kind = 'URL'
      )
    )`;
  if (query.folderUsage === 'URL_DETAILS') {
    const row = db.get<{
      week: string;
      weekEndingOn: string;
      latestReference: string | null;
      noteCount: number;
    }>(sql`
      with ${folderLinks}
      select ${endOfWeek} as weekEndingOn, week, latestReference, noteCount from url_usage
    `)!;
    return {
      kind: 'AGGREGATE',
      rows: [],
      folderUrlUsage: mapFolderUrlUsage(row),
      diagnostics: { validRowsUsed: row.noteCount, excludedMalformed: 0, excludedIncompatible: 0 },
    };
  }
  const rows = db.all<{
    kind: KnowledgeFolderUsageKind;
    count: number;
    sizeBytes: number;
    week: string;
    removedWeek: string;
    weekEndingOn: string;
    latestReference: string | null;
    latestSize: number | null;
    latestAdded: number | null;
  }>(sql`
    with ${folderLinks}, file_ids as (
      select id from folder_items union select file_id from body_links where file_id is not null
    ), files as (
      select ${folderUsageFileKind(knowledgeItems.assetKind, knowledgeItems.relativeLocator)} as kind,
      ${knowledgeItems.relativeLocator} as path, ${knowledgeItems.sizeBytes} as size,
      ${knowledgeItems.itemId} as id, ${knowledgeItems.sourceId} as source_id,
      ${knowledgeItems.assetKind} as asset_kind, ${knowledgeSources.availability} as source_availability,
      ${knowledgeItems.presence} as item_presence
      from ${knowledgeItems} join file_ids on file_ids.id = ${knowledgeItems.itemId}
      join ${knowledgeSources} on ${knowledgeSources.sourceId} = ${knowledgeItems.sourceId}
      where ${present} and ${visibleItemSQL()}
    ), totals as (
      select kind, count(*) as count, coalesce(sum(size), 0) as sizeBytes from files group by kind
    ), recent_changes as materialized (
      select * from ${folderFileChanges}
      where ${folderFileChanges.observedMs} >= ${weekStart}
    ), scoped_changes as materialized (
      select ${folderUsageFileKind(sql`asset_kind`, sql`relative_locator_key`)} as kind,
        date(observed_ms/1000.0, 'unixepoch', 'localtime') as day, direction,
        item_id, observed_ms, change_id
      from (
        select change_id, item_id, observed_ms, before_source_id as source_id,
          before_locator_key as relative_locator_key, before_asset_kind as asset_kind, -1 as direction
        from recent_changes where before_source_id is not null
        union all
        select change_id, item_id, observed_ms, after_source_id, after_locator_key, after_asset_kind, 1
        from recent_changes where after_source_id is not null
      ) as ${sql.identifier(getTableName(knowledgeItems))}
      where ${inFolder}
      group by change_id having count(*) = 1
    ), reference_additions as materialized (
      select ${folderUsageFileKind(
        sql`coalesce(${knowledgeItems.assetKind}, file_asset_kind)`,
        sql`coalesce(${knowledgeItems.relativeLocatorKey}, file_locator_key)`,
      )} as kind,
        date(first_ms/1000.0, 'unixepoch', 'localtime') as day, 1 as direction,
        target as item_id, first_ms as observed_ms, null as change_id
      from new_references
      left join ${knowledgeItems} on ${knowledgeItems.itemId} = target
      where target_kind = 'FILE' and ${visibleItemSQL(sql`coalesce(${knowledgeItems.relativeLocatorKey}, file_locator_key)`)}
        and not exists (select 1 from scoped_changes
          where item_id = target and direction = 1 and observed_ms <= first_ms)
        and not coalesce(
        (select direction = 1 from scoped_changes
          where item_id = target and observed_ms <= first_ms
          order by observed_ms desc, change_id desc limit 1),
        (select direction = -1 from scoped_changes
          where item_id = target and observed_ms > first_ms
          order by observed_ms, change_id limit 1),
        exists (select 1 from folder_items where id = target)
      )
    ), activity_changes as (
      select * from reference_additions
      union all
      select * from scoped_changes
      where direction = -1 or not exists (
        select 1 from reference_history
        where target_kind = 'FILE' and target = scoped_changes.item_id
          and (added_ms is null or added_ms < scoped_changes.observed_ms)
      )
    ), activity as (
      select kind, ${weeklyCounts(1)} as week, ${weeklyCounts(-1)} as removedWeek
      from activity_changes group by kind
    ), latest as (
      select files.kind, size, observed_ms,
        json_object('itemId', files.id, 'sourceId', files.source_id, 'relativeLocator', path,
          'assetKind', files.asset_kind, 'sourceAvailability', source_availability, 'itemPresence', item_presence) as reference,
        row_number() over (partition by files.kind order by observed_ms desc, change_id desc) as recency
      from activity_changes join files on files.id = activity_changes.item_id
        and files.kind = activity_changes.kind
      where direction = 1
    ), kinds as (
      select kind from totals union select kind from activity
    )
    select kinds.kind, coalesce(totals.count, 0) as count, coalesce(totals.sizeBytes, 0) as sizeBytes,
      coalesce(activity.week, ${emptyWeek}) as week, coalesce(activity.removedWeek, ${emptyWeek}) as removedWeek,
      ${endOfWeek} as weekEndingOn, latest.reference as latestReference,
      latest.size as latestSize, latest.observed_ms as latestAdded
    from kinds left join totals using (kind) left join activity using (kind)
    left join latest on latest.kind = kinds.kind and latest.recency = 1
    union all
    select 'URL', url_totals.count, 0, url_usage.week, '[]', ${endOfWeek},
      url_usage.latestReference, null, null
    from (select count(distinct target) as count from url_links) as url_totals
    cross join url_usage
    where url_totals.count > 0 or url_usage.activityCount > 0
  `);
  const urlRow = rows.find((row) => row.kind === 'URL');
  return {
    kind: 'AGGREGATE',
    rows: rows.map(({ kind, sizeBytes, count }) => ({
      key: kind,
      value: sizeBytes,
      rowCount: count,
    })),
    folderUsage: rows.map((row) => {
      const reference =
        row.kind !== 'URL' && row.latestReference !== null
          ? mapProductRowToKnowledgeItemReference(JSON.parse(row.latestReference))
          : null;
      return {
        kind: row.kind,
        count: row.count,
        sizeBytes: row.sizeBytes,
        week: row.kind === 'URL' ? [] : (JSON.parse(row.week) as number[]),
        removedWeek: JSON.parse(row.removedWeek) as number[],
        weekEndingOn: row.weekEndingOn,
        latest:
          reference && row.latestAdded !== null
            ? {
                reference,
                name: posix.basename(reference.relativeLocator),
                sizeBytes: row.latestSize,
                addedMs: row.latestAdded,
              }
            : null,
      };
    }),
    ...(urlRow && { folderUrlUsage: mapFolderUrlUsage(urlRow) }),
    diagnostics: {
      validRowsUsed: rows.reduce((count, row) => count + row.count, 0),
      excludedMalformed: 0,
      excludedIncompatible: 0,
    },
  };
}

export function runKnowledgeQueryOperation(
  database: DatabaseSync,
  payload: unknown,
): KnowledgeQueryResult {
  const query = validateKnowledgeQuery(payload);
  if (!query.aggregate && query.sort.some(({ field }) => field.kind === 'FILE_NAME')) {
    // Native connection-scoped SQL function; no I/O, cache, writer or extra query chain.
    database.function('iku_query_file_name', { deterministic: true, directOnly: true }, (value) =>
      typeof value === 'string' ? posix.basename(value) : null,
    );
  }
  const db = drizzle({ client: database });
  assertScopedReferenceStateIntegrity(db, query);
  const result = query.folderUsage
    ? folderUsageResult(db, query)
    : query.aggregate
      ? aggregateResult(db, query)
      : rowsResult(db, query);
  const requirement = knowledgeQueryContentRequirement(query);
  const processing = runReadQuerySourceBaselines(database, query).some(
    (source) =>
      source.enabled === 1 &&
      source.availability === 'AVAILABLE' &&
      (source.completedDiscoveryRevision === null ||
        (requirement === 'ALL'
          ? source.contentPending > 0
          : requirement === 'MARKDOWN' && source.markdownPending > 0)),
  );
  return processing
    ? { ...result, diagnostics: { ...result.diagnostics, processing: true } }
    : result;
}
