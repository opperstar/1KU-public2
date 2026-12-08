/** Internal Host file association on the existing Main connection; never a renderer mutation. */
import type { DatabaseSync } from 'node:sqlite';
import { and, eq, exists, inArray, isNull, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-sqlite';
import * as v from 'valibot';
import type { IkuKanbanBodyRecord } from '@/core/1ku-kanban/body-contract';
import { parseItemId } from '@/core/items/item-id';
import { parseSourceId } from '@/core/knowledge/product-model';
import { ikuKanbanBodyFolderSchema } from '@/core/1ku-kanban/card-values';
import {
  ikuKanbanBoard as board,
  ikuKanbanList as list,
  itemDetails as card,
  knowledgeItems,
  knowledgeSources,
  ikuKanbanUndoLog,
  itemBodyReferences,
  itemTags,
  ikuKanbanAttachment as attachment,
} from '../product-schema';

const id = v.pipe(v.string(), v.minLength(1));
const path = v.pipe(
  ikuKanbanBodyFolderSchema,
  v.check((value) => /\.md$/iu.test(value)),
);
const requestSchema = v.variant('action', [
  v.object({
    action: v.literal('read'),
    scope: v.picklist(['card', 'list', 'board', 'path', 'attachment']),
    id,
    frontmatterTagKey: v.optional(id),
  }),
  v.object({
    action: v.literal('consumers'),
    itemIds: v.array(v.string()),
    sourceIds: v.optional(v.array(v.string())),
  }),
  v.object({
    action: v.literal('bind'),
    id,
    expectedPath: v.nullable(path),
    path,
    itemId: v.optional(v.string()),
  }),
]);

export function runIkuKanbanBody(
  database: DatabaseSync,
  input: unknown,
): readonly IkuKanbanBodyRecord[] | boolean {
  const request = v.parse(requestSchema, input),
    db = drizzle({ client: database });
  if (request.action === 'bind') {
    const existing = db.select().from(card).where(eq(card.id, request.id)).get();
    if (!existing || existing.bodyPath !== request.expectedPath) return false;
    const itemId =
      request.itemId === undefined ? existing.bodyFileItemId : parseItemId(request.itemId);
    if (!itemId) throw new Error('KANBAN_BODY_PUBLIC_ITEM_REQUIRED');
    const item = db.select().from(knowledgeItems).where(eq(knowledgeItems.itemId, itemId)).get();
    if (!item || item.assetKind !== 'MARKDOWN')
      throw new Error('KANBAN_BODY_MARKDOWN_ITEM_REQUIRED');
    const source = db
      .select()
      .from(knowledgeSources)
      .where(eq(knowledgeSources.sourceId, item.sourceId))
      .get();
    const targetPath =
      source?.targetKind === 'FILE'
        ? source.vaultLocator
        : [source?.vaultLocator, item.relativeLocator].filter(Boolean).join('/');
    if (
      source?.bindingKind !== 'VAULT_RELATIVE' ||
      (request.itemId !== undefined && targetPath !== request.path)
    )
      throw new Error('KANBAN_BODY_FILE_TARGET_MISMATCH');
    if (existing.bodyFileItemId && existing.bodyFileItemId !== itemId)
      throw new Error('KANBAN_BODY_FILE_IDENTITY_CONFLICT');
    return db.transaction((tx) => {
      const changed =
        tx
          .update(card)
          .set({ bodyPath: request.path, bodyFileItemId: itemId, description: null })
          .where(
            and(
              eq(card.id, request.id),
              request.expectedPath === null
                ? isNull(card.bodyPath)
                : eq(card.bodyPath, request.expectedPath),
            ),
          )
          .run().changes === 1;
      if (changed)
        tx.update(ikuKanbanUndoLog)
          .set({
            fileEffect: sql`json_set(${ikuKanbanUndoLog.fileEffect}, '$.itemId', ${itemId}, '$.path', ${request.path})`,
          })
          .where(
            sql`json_extract(${ikuKanbanUndoLog.fileEffect}, '$.kind')='body-create' AND json_extract(${ikuKanbanUndoLog.fileEffect}, '$.cardId')=${request.id}`,
          )
          .run();
      return changed;
    });
  }
  let condition: SQL | undefined;
  if (request.action === 'consumers') {
    const itemIds = request.itemIds.map(parseItemId),
      sourceIds = (request.sourceIds ?? []).map(parseSourceId);
    const affected = db
      .select({ itemId: knowledgeItems.itemId })
      .from(knowledgeItems)
      .where(
        or(inArray(knowledgeItems.itemId, itemIds), inArray(knowledgeItems.sourceId, sourceIds)),
      );
    const owners = db
      .select({ itemId: itemBodyReferences.itemId })
      .from(itemBodyReferences)
      .where(inArray(itemBodyReferences.targetItemId, affected));
    condition = or(
      inArray(card.bodyFileItemId, affected),
      inArray(card.bodyFileItemId, owners),
      inArray(
        card.id,
        db
          .select({ id: attachment.cardId })
          .from(attachment)
          .where(or(inArray(attachment.itemId, affected), inArray(attachment.itemId, owners))),
      ),
    );
  } else
    condition =
      request.scope === 'card' || request.scope === 'attachment'
        ? eq(card.id, request.id)
        : request.scope === 'list'
          ? eq(list.id, request.id)
          : request.scope === 'board'
            ? eq(board.id, request.id)
            : eq(card.bodyPath, request.id);
  return db
    .select({
      id: card.id,
      title: card.title,
      number: card.number,
      description: card.description,
      bodyPath: card.bodyPath,
      bodyFileItemId: card.bodyFileItemId,
      bodyFileSourceId: knowledgeItems.sourceId,
      bodyFolder: sql<string>`coalesce(${board.bodyFolder}, '')`,
    })
    .from(card)
    .leftJoin(list, eq(card.listId, list.id))
    .leftJoin(board, eq(list.boardId, board.id))
    .leftJoin(knowledgeItems, eq(card.bodyFileItemId, knowledgeItems.itemId))
    .where(
      and(
        condition,
        request.action === 'read' && request.frontmatterTagKey
          ? exists(
              db
                .select({ id: itemTags.itemId })
                .from(itemTags)
                .where(
                  and(
                    eq(itemTags.itemId, card.bodyFileItemId),
                    eq(itemTags.origin, 'FRONTMATTER'),
                    eq(itemTags.canonicalKey, request.frontmatterTagKey),
                  ),
                ),
            )
          : undefined,
        request.action === 'consumers' || request.scope === 'attachment'
          ? undefined
          : isNotNull(card.listId),
      ),
    )
    .all();
}

/** Original path Owner; explicit directory renames also move the project creation destination. */
export function relocateIkuKanbanBodyPaths(
  db: Pick<ReturnType<typeof drizzle>, 'select' | 'update'>,
  from: string,
  to: string,
  projectFolders = false,
): void {
  // substr keeps SQL wildcard characters in filenames literal.
  const rows = db
    .select({ id: card.id, path: card.bodyPath })
    .from(card)
    .where(
      sql`${card.bodyPath} = ${from} OR substr(${card.bodyPath}, 1, (length(${from}) + 1)) = ${from + '/'}`,
    )
    .all();
  for (const row of rows)
    if (row.path) {
      db.update(card)
        .set({ bodyPath: to + row.path.slice(from.length) })
        .where(eq(card.id, row.id))
        .run();
      db.update(ikuKanbanUndoLog)
        .set({
          fileEffect: sql`json_set(${ikuKanbanUndoLog.fileEffect}, '$.path', ${to + row.path.slice(from.length)})`,
        })
        .where(
          sql`json_extract(${ikuKanbanUndoLog.fileEffect}, '$.kind')='body-create' AND json_extract(${ikuKanbanUndoLog.fileEffect}, '$.cardId')=${row.id}`,
        )
        .run();
    }
  if (projectFolders) {
    const projects = db
      .select({ id: board.id, path: board.bodyFolder })
      .from(board)
      .where(
        sql`${board.bodyFolder} = ${from} OR substr(${board.bodyFolder}, 1, (length(${from}) + 1)) = ${from + '/'}`,
      )
      .all();
    for (const project of projects)
      db.update(board)
        .set({ bodyFolder: to + project.path.slice(from.length) })
        .where(eq(board.id, project.id))
        .run();
  }
}
