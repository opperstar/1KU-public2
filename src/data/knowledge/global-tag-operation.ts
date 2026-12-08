/** Product Main owns global tag identity and presentation; MD owns file membership. */
import type { DatabaseSync } from 'node:sqlite';
import { and, asc, eq, ne, notExists, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-sqlite';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import type { retireTagRenameHistory } from './1ku-kanban/undo-operation';
import * as v from 'valibot';
import { v7 as newId } from 'uuid';
import { isObsidianTagLabel, normalizeTag } from '@/core/tags/tag';
import { visibleItemSQL } from './product-asset-visibility';
import { productItemLibraryVisibilitySQL } from './knowledge-materialization-operation';
import { validateKnowledgeQueryScope } from '@/core/knowledge/query-contract';
import { runReadSearchableTags } from '../database/knowledge-query-operation';
import {
  globalTags,
  knowledgeItems,
  knowledgeSources,
  itemTags,
  itemUserTags,
  ikuKanbanLabel,
  ikuKanbanCardLabel,
} from './product-schema';

const request = v.variant('action', [
  v.object({ action: v.literal('list') }),
  v.object({ action: v.literal('observed-external') }),
  v.object({
    action: v.literal('list-searchable'),
    scope: v.unknown(),
    locale: v.picklist(['zh-CN', 'en']),
  }),
  v.object({
    action: v.literal('create'),
    name: v.pipe(v.string(), v.minLength(1)),
    color: v.pipe(v.string(), v.maxLength(32)),
  }),
  v.object({
    action: v.literal('setColor'),
    name: v.pipe(v.string(), v.minLength(1)),
    color: v.pipe(v.string(), v.maxLength(32)),
  }),
  v.object({
    action: v.literal('update'),
    id: v.pipe(v.string(), v.minLength(1)),
    patch: v.object({
      name: v.optional(v.pipe(v.string(), v.minLength(1))),
      color: v.optional(v.pipe(v.string(), v.maxLength(32))),
      reuseExisting: v.optional(v.boolean()),
    }),
  }),
]);

export function ensureGlobalTag(db: NodeSQLiteDatabase, name: string, color: string) {
  if (!isObsidianTagLabel(name)) throw new Error('INVALID_TAG_NAME');
  const canonicalKey = normalizeTag(name);
  const existing = db
    .select()
    .from(globalTags)
    .where(eq(globalTags.canonicalKey, canonicalKey))
    .get();
  if (existing) return existing;
  const id = newId();
  db.insert(globalTags).values({ id, name, canonicalKey, color }).run();
  return db.select().from(globalTags).where(eq(globalTags.id, id)).get()!;
}

export function updateGlobalTag(
  db: NodeSQLiteDatabase,
  id: string,
  patch: {
    readonly name?: string | undefined;
    readonly color?: string | undefined;
    readonly reuseExisting?: boolean | undefined;
  },
  retireHistory?: typeof retireTagRenameHistory,
) {
  const current = db.select().from(globalTags).where(eq(globalTags.id, id)).get();
  if (!current) throw new Error('GLOBAL_TAG_NOT_FOUND');
  if (patch.name !== undefined && !isObsidianTagLabel(patch.name))
    throw new Error('INVALID_TAG_NAME');
  const canonicalKey = patch.name === undefined ? current.canonicalKey : normalizeTag(patch.name);
  const existing = db
    .select()
    .from(globalTags)
    .where(eq(globalTags.canonicalKey, canonicalKey))
    .get();
  if (existing && existing.id !== id) {
    if (!patch.reuseExisting) throw new Error('label name already exists');
    if (
      db
        .select({ id: itemUserTags.itemId })
        .from(itemUserTags)
        .where(eq(itemUserTags.tagId, id))
        .get()
    )
      throw new Error('GLOBAL_TAG_FILE_FIELDS_NOT_SETTLED');
    const affectedIds = [id];
    // Move only memberships, preserving an existing primary role when both labels were used.
    for (const source of db
      .select()
      .from(ikuKanbanLabel)
      .where(eq(ikuKanbanLabel.tagId, id))
      .all()) {
      const target = db
        .select()
        .from(ikuKanbanLabel)
        .where(
          and(eq(ikuKanbanLabel.boardId, source.boardId), eq(ikuKanbanLabel.tagId, existing.id)),
        )
        .get();
      if (!target) {
        db.update(ikuKanbanLabel)
          .set({ tagId: existing.id })
          .where(eq(ikuKanbanLabel.id, source.id))
          .run();
        continue;
      }
      affectedIds.push(source.id, target.id);
      for (const member of db
        .select()
        .from(ikuKanbanCardLabel)
        .where(eq(ikuKanbanCardLabel.labelId, source.id))
        .all()) {
        db.insert(ikuKanbanCardLabel)
          .values({ ...member, labelId: target.id })
          .onConflictDoUpdate({
            target: [ikuKanbanCardLabel.cardId, ikuKanbanCardLabel.labelId],
            set: { role: member.role === 'primary' ? 'primary' : sql`${ikuKanbanCardLabel.role}` },
          })
          .run();
      }
      db.delete(ikuKanbanLabel).where(eq(ikuKanbanLabel.id, source.id)).run();
    }
    db.delete(globalTags).where(eq(globalTags.id, id)).run();
    retireHistory?.(db, current.name, affectedIds);
    return updateGlobalTag(db, existing.id, { color: patch.color });
  }
  const next = {
    ...current,
    ...(patch.name === undefined ? {} : { name: patch.name }),
    ...(patch.color === undefined ? {} : { color: patch.color }),
    canonicalKey,
    updatedAt: Date.now(),
  };
  db.update(globalTags).set(next).where(eq(globalTags.id, id)).run();
  if (canonicalKey !== current.canonicalKey)
    db.update(itemTags)
      .set({ canonicalKey })
      .where(and(eq(itemTags.origin, 'USER'), eq(itemTags.canonicalKey, current.canonicalKey)))
      .run();
  if (patch.reuseExisting && patch.name !== undefined && current.name !== patch.name)
    retireHistory?.(db, current.name, []);
  return next;
}

export function runGlobalTagOperation(
  database: DatabaseSync,
  input: unknown,
  retireHistory: typeof retireTagRenameHistory,
) {
  const command = v.parse(request, input);
  if (command.action === 'list-searchable') {
    validateKnowledgeQueryScope(command.scope);
    return runReadSearchableTags(database, command.scope, command.locale);
  }
  const db = drizzle({ client: database });
  if (command.action === 'observed-external') {
    return db
      .select({
        label: itemTags.canonicalKey,
        count: sql<number>`count(distinct ${itemTags.itemId})`,
      })
      .from(itemTags)
      .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemTags.itemId))
      .innerJoin(knowledgeSources, eq(knowledgeSources.sourceId, knowledgeItems.sourceId))
      .where(
        and(
          eq(knowledgeSources.bindingKind, 'EXTERNAL_ABSOLUTE'),
          eq(knowledgeItems.assetKind, 'MARKDOWN'),
          eq(knowledgeItems.presence, 'PRESENT'),
          ne(itemTags.origin, 'USER'),
          notExists(
            db
              .select({ itemId: itemUserTags.itemId })
              .from(itemUserTags)
              .innerJoin(globalTags, eq(globalTags.id, itemUserTags.tagId))
              .where(
                and(
                  eq(itemUserTags.itemId, itemTags.itemId),
                  eq(globalTags.canonicalKey, itemTags.canonicalKey),
                ),
              ),
          ),
          visibleItemSQL(),
          productItemLibraryVisibilitySQL(),
        ),
      )
      .groupBy(itemTags.canonicalKey)
      .all()
      .map(({ label, count }) => ({ id: label, label, count }));
  }
  if (command.action === 'list') {
    const counts = new Map(
      db
        .select({ id: itemUserTags.tagId, count: sql<number>`count(*)` })
        .from(itemUserTags)
        .groupBy(itemUserTags.tagId)
        .all()
        .map((entry) => [entry.id, entry.count]),
    );
    return db
      .select()
      .from(globalTags)
      .orderBy(asc(globalTags.name))
      .all()
      .map((tag) => ({ ...tag, fileCount: counts.get(tag.id) ?? 0 }));
  }
  if (command.action === 'update') {
    return db.transaction((tx) =>
      updateGlobalTag(
        tx as unknown as NodeSQLiteDatabase,
        command.id,
        command.patch,
        retireHistory,
      ),
    );
  }
  return db.transaction((tx) => {
    const result = ensureGlobalTag(
      tx as unknown as NodeSQLiteDatabase,
      command.name,
      command.color,
    );
    if (command.action === 'setColor' && result.color !== command.color) {
      return updateGlobalTag(tx as unknown as NodeSQLiteDatabase, result.id, {
        color: command.color,
      });
    }
    return result;
  });
}
