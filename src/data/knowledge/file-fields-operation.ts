/** OWNER CONTRACT — authored file fields on the existing Main Item / Source row.
 * Owns atomic field patching and shared projections, not filesystem facts, component
 * relations, connections or source-derived metadata. No component-specific field path. */
import { and, asc, eq, inArray, sql, getTableName, getColumnTable } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import { drizzle, type NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import type { DatabaseSync } from 'node:sqlite';
import * as v from 'valibot';
import {
  parseFileFieldTarget,
  parseFileFieldsPatch,
  parseAuthoredFileField,
  fileFieldKey,
  compareAuthoredFileFields,
  type AuthoredFileField,
  type FileFields,
  type FileFieldTarget,
} from '@/core/items/file-fields-contract';
import {
  knowledgeItems,
  knowledgeSources,
  globalTags,
  itemUserTags,
  itemTags,
} from './product-schema';
import { ensureGlobalTag } from './global-tag-operation';

export function readFileFields(
  db: NodeSQLiteDatabase,
  target: FileFieldTarget,
  authored = false,
): FileFields {
  if (target.kind === 'DIRECTORY') {
    const row = db
      .select({
        fields: sql<
          string | null
        >`json_extract(${knowledgeSources.userFields}, '$.' || json_quote(${target.relativeScopeKey}))`,
      })
      .from(knowledgeSources)
      .where(
        and(
          eq(knowledgeSources.sourceId, target.sourceId),
          eq(knowledgeSources.targetKind, 'DIRECTORY'),
        ),
      )
      .get();
    if (!row) throw new Error('FILE_FIELD_TARGET_MISSING');
    return row.fields === null ? {} : (JSON.parse(row.fields) as FileFields);
  }
  const row = db
    .select({ fields: knowledgeItems.userFields })
    .from(knowledgeItems)
    .where(eq(knowledgeItems.itemId, target.itemId))
    .get();
  if (!row) throw new Error('FILE_FIELD_TARGET_MISSING');
  if (authored) return { ...(row.fields as FileFields) };
  const fields = { ...(row.fields as FileFields) };
  delete fields.tags;
  const tags = db
    .select({ name: globalTags.name })
    .from(itemUserTags)
    .innerJoin(globalTags, eq(globalTags.id, itemUserTags.tagId))
    .where(eq(itemUserTags.itemId, target.itemId))
    .orderBy(asc(itemUserTags.position))
    .all();
  if (tags.length) fields.tags = tags.map((tag) => tag.name);
  return fields;
}
export function writeFileFields(
  db: NodeSQLiteDatabase,
  target: FileFieldTarget,
  patch: FileFields,
): void {
  const fields = { ...readFileFields(db, target, true) };
  let tags: string[] | undefined;
  for (const [key, value] of Object.entries(parseFileFieldsPatch(target, patch))) {
    if (key === 'tags' && target.kind === 'ITEM') {
      const item = db
        .select({ kind: knowledgeItems.assetKind })
        .from(knowledgeItems)
        .where(eq(knowledgeItems.itemId, target.itemId))
        .get();
      if (item?.kind === 'MARKDOWN') throw new Error('FILE_TAGS_USE_MARKDOWN_WRITER');
      tags = value === null ? [] : (value as string[]);
      if (value === null) delete fields.tags;
      else fields.tags = value;
      continue;
    }
    if (value === null) delete fields[key];
    else
      Object.defineProperty(fields, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
  }
  if (target.kind === 'ITEM')
    db.update(knowledgeItems)
      .set({ userFields: fields })
      .where(eq(knowledgeItems.itemId, target.itemId))
      .run();
  else {
    db.update(knowledgeSources)
      .set({
        userFields: sql`json_set(${knowledgeSources.userFields}, '$.' || json_quote(${target.relativeScopeKey}), json(${JSON.stringify(fields)}))`,
      })
      .where(eq(knowledgeSources.sourceId, target.sourceId))
      .run();
  }
  if (target.kind === 'ITEM' && tags !== undefined) {
    const resolved = tags.map((name) => ensureGlobalTag(db, name, ''));
    db.delete(itemUserTags).where(eq(itemUserTags.itemId, target.itemId)).run();
    db.delete(itemTags)
      .where(and(eq(itemTags.itemId, target.itemId), eq(itemTags.origin, 'USER')))
      .run();
    for (const [position, tag] of resolved.entries()) {
      db.insert(itemUserTags).values({ itemId: target.itemId, tagId: tag.id, position }).run();
      db.insert(itemTags)
        .values({ itemId: target.itemId, canonicalKey: tag.canonicalKey, origin: 'USER' })
        .run();
    }
  }
}

/** Batch projection of the same fields, without per-Item tag queries during C01 admission. */
export function readAuthoredFileFields(
  db: NodeSQLiteDatabase,
  targets?: readonly FileFieldTarget[],
  keys?: ReadonlySet<string>,
): AuthoredFileField[] {
  const result: AuthoredFileField[] = [];
  const append = (target: FileFieldTarget, fields: FileFields) => {
    for (const [field, value] of Object.entries(fields))
      if (value !== null && (!keys || keys.has(fileFieldKey(target, field))))
        result.push(parseAuthoredFileField({ target, field, value }));
  };
  const itemIds = targets?.flatMap((target) => (target.kind === 'ITEM' ? [target.itemId] : []));
  const selectedItems = db
    .select({ itemId: knowledgeItems.itemId, fields: knowledgeItems.userFields })
    .from(knowledgeItems)
    .where(itemIds ? inArray(knowledgeItems.itemId, itemIds) : undefined)
    .all();
  for (const item of selectedItems) {
    append({ kind: 'ITEM', itemId: item.itemId }, item.fields);
  }
  if (targets) {
    const directories = new Map(
      targets
        .filter((target) => target.kind === 'DIRECTORY')
        .map((target) => [fileFieldKey(target, ''), target]),
    );
    for (const target of directories.values()) append(target, readFileFields(db, target, true));
  }
  const sources = targets
    ? []
    : db
        .select({ sourceId: knowledgeSources.sourceId, fields: knowledgeSources.userFields })
        .from(knowledgeSources)
        .where(eq(knowledgeSources.targetKind, 'DIRECTORY'))
        .all();
  for (const source of sources)
    for (const [scope, fields] of Object.entries(source.fields)) {
      const target = parseFileFieldTarget({
        kind: 'DIRECTORY',
        sourceId: source.sourceId,
        relativeScopeKey: scope,
      });
      append(target, fields);
    }
  return result.toSorted(compareAuthoredFileFields);
}

/** Reuses the public Writer in the caller's original Main/C01 transaction. */
export function writeAuthoredFileFields(
  db: NodeSQLiteDatabase,
  next: readonly AuthoredFileField[],
  targets?: readonly FileFieldTarget[],
  keys?: ReadonlySet<string>,
) {
  const before = readAuthoredFileFields(db, targets, keys);
  const desired = new Map(next.map((field) => [fileFieldKey(field.target, field.field), field]));
  const patches = new Map<string, { target: FileFieldTarget; fields: FileFields }>();
  const set = (field: AuthoredFileField, value: FileFields[string]) => {
    const key = fileFieldKey(field.target, '');
    const patch = patches.get(key) ?? { target: field.target, fields: {} };
    Object.defineProperty(patch.fields, field.field, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    patches.set(key, patch);
  };
  for (const field of before)
    if (!desired.has(fileFieldKey(field.target, field.field))) set(field, null);
  const previous = new Map(
    before.map((field) => [fileFieldKey(field.target, field.field), field.value]),
  );
  for (const field of next)
    if (
      JSON.stringify(previous.get(fileFieldKey(field.target, field.field))) !==
      JSON.stringify(field.value)
    )
      set(field, field.value);
  for (const patch of patches.values()) writeFileFields(db, patch.target, patch.fields);
}
// Drizzle strips Column qualification in single-table selection SQL; keep correlation explicit.
const qualifiedFileFieldColumn = (column: AnySQLiteColumn) =>
  sql`${sql.identifier(getTableName(getColumnTable(column)))}.${sql.identifier(column.name)}`;

/** Indexed Main subqueries keep card/attachment reads in the original SQL request. */
export function fileFieldProjection(
  ref: { itemId: AnySQLiteColumn; sourceId?: AnySQLiteColumn; relativeScopeKey?: AnySQLiteColumn },
  key: string,
) {
  const itemValue = sql<
    string | null
  >`(SELECT json_extract(user_fields, '$.' || json_quote(${key})) FROM items WHERE item_id=${qualifiedFileFieldColumn(ref.itemId)})`;
  if (!ref.sourceId || !ref.relativeScopeKey) return itemValue;
  return sql<string | null>`CASE WHEN ${qualifiedFileFieldColumn(ref.itemId)} IS NOT NULL THEN
    ${itemValue} ELSE
    (SELECT json_extract(user_fields, '$.' || json_quote(coalesce(${qualifiedFileFieldColumn(ref.relativeScopeKey)}, '')) || '.' || json_quote(${key}))
      FROM sources WHERE source_id=${qualifiedFileFieldColumn(ref.sourceId)}) END`;
}
export function fileNoteProjection(ref: {
  itemId: AnySQLiteColumn;
  sourceId?: AnySQLiteColumn;
  relativeScopeKey?: AnySQLiteColumn;
}) {
  return fileFieldProjection(ref, 'note');
}
export function runFileFieldsOperation(database: DatabaseSync, raw: unknown) {
  const request = v.parse(v.object({ action: v.literal('read'), target: v.unknown() }), raw);
  const target = parseFileFieldTarget(request.target),
    db = drizzle({ client: database });
  return readFileFields(db, target);
}
