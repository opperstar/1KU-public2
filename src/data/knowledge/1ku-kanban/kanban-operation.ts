/** OWNER CONTRACT — Kanban operations on the existing Product connection and transaction path.
 * Owns card-number allocation, attachment relationship chronology and dispatch; CRUD/Undo keep their algorithms.
 * No connection, runtime, UI cache or filesystem is created here. Source 121a4b8, MIT. */
import type { DatabaseSync } from 'node:sqlite';
import { and, asc, desc, eq, getTableColumns, isNotNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-sqlite';
import * as v from 'valibot';
import {
  parseIkuKanbanMutation,
  parseIkuKanbanBackground,
  type IkuKanbanBoardSummary,
  type IkuKanbanBoardView,
  type IkuKanbanCard,
  type IkuKanbanMutationResult,
} from '@/core/1ku-kanban/kanban-contract';
import {
  parseIkuKanbanBatch,
  parseIkuKanbanChange,
  type IkuKanbanMutation,
  type IkuKanbanChange,
} from '@/core/1ku-kanban/mutation-contract';
import { ikuKanbanCardReadSchema } from '@/core/1ku-kanban/card-detail-contract';

import { ikuKanbanOnEnterSchema, ikuKanbanBodyFolderSchema } from '@/core/1ku-kanban/card-values';
import { isIkuKanbanCoverAttachment } from '@/core/1ku-kanban/attachment-contract';
import { getCardView, getArchivedItems, readIkuKanbanFileTags } from './card-read-operation';
import { cardOrdering, lastCardUpdate, parseListSortMode } from './card-read-operation';
import { parseRepeat } from './repeat';
import { blockerRefs, boardDependencyConsumers } from './dependencies';
import { parseItemId } from '@/core/items/item-id';
import type { IkuKanbanChecklist } from '@/core/1ku-kanban/card-detail-contract';
import {
  applyMutationRecorded,
  applyMutationsRecorded,
  undoOne,
  redoOne,
  undoStatus,
  readKanbanFileWork,
  prepareKanbanLabelWrite,
  publishKanbanFileWork,
  finishKanbanFileWork,
  prepareKanbanFileHistory,
  prepareKanbanBodyCreation,
  reserveKanbanBodyPath,
  prepareKanbanFilePublication,
  peekKanbanFileHistory,
  captureKanbanCreatedBody,
} from './undo-operation';
import {
  ikuKanbanBoard as board,
  globalTags as tag,
  ikuKanbanList as list,
  itemDetails as card,
  ikuKanbanCardNumberSeq as cardNumberSeq,
  ikuKanbanActivity as activity,
  ikuKanbanLabel as label,
  ikuKanbanCardLabel as cardLabel,
  ikuKanbanChecklist as checklist,
  ikuKanbanChecklistItem as checklistItem,
  ikuKanbanAttachment as attachment,
  knowledgeItems,
} from '../product-schema';
// Compatibility is explicit and reviewable; a new write cannot silently inherit FULL.
const fullCompatibility = new Set<IkuKanbanMutation['type']>([
  'project.create',
  'project.update',
  'project.delete',
  'board.create',
  'board.update',
  'board.delete',
  'board.move',
  'board.duplicate',
  'list.create',
  'list.update',
  'list.delete',
  'list.move',
  'card.create',
  'label.create',
  'label.update',
  'label.delete',
]);
function committedResult(
  db: ReturnType<typeof drizzle>,
  result: IkuKanbanMutationResult,
  command: IkuKanbanMutation,
): import('@/core/1ku-kanban/kanban-contract').IkuKanbanMutationCommit {
  if (result.changes)
    return { ...result, changes: completeChange(db, parseIkuKanbanChange(result.changes)) };
  if (!fullCompatibility.has(command.type))
    throw new Error(`KANBAN_CHANGE_SCOPE_REQUIRED:${command.type}`);
  return {
    ...result,
    changes: completeChange(db, {
      kind: 'FULL',
      scope: result.boardId
        ? { kind: 'BOARD', id: result.boardId }
        : command.type.startsWith('project.')
          ? { kind: 'WORKSPACE' }
          : { kind: 'DETAIL', id: result.id },
      reason: `structural compatibility:${command.type}`,
    }),
  };
}

function completeChange(db: ReturnType<typeof drizzle>, change: IkuKanbanChange): IkuKanbanChange {
  if (change.kind !== 'FULL' || change.scope.kind !== 'BOARD') return change;
  const consumers = boardDependencyConsumers(db, change.scope.id);
  return consumers.length
    ? {
        ...change,
        related: [
          {
            detailIds: consumers.map((row) => row.id),
            boardIds: [...new Set(consumers.flatMap((row) => (row.boardId ? [row.boardId] : [])))],
            domains: ['dependencies'],
          },
        ],
      }
    : change;
}

export { ensureDefaultProjectId as ensureIkuKanbanDefaultProject } from './mutation-operation';
type Db = Pick<ReturnType<typeof drizzle>, 'select' | 'insert' | 'update'>;
/** Card relationship chronology; shared by file and web-link Writers in this transaction. */
export function nextIkuKanbanAttachmentTime(db: Db, cardId: string): number {
  const latest = db
    .select({ at: sql<number>`coalesce(max(${attachment.createdAt}), 0)` })
    .from(attachment)
    .where(eq(attachment.cardId, cardId))
    .get()!.at;
  const links =
    db.select({ links: card.referenceLinks }).from(card).where(eq(card.id, cardId)).get()?.links ??
    [];
  return Math.max(Date.now(), latest + 1, ...links.map((link) => (link.createdAt ?? 0) + 1));
}

/** Every card insertion path must call this inside its owning Product transaction. */
export function insertIkuKanbanCard(db: Db, values: typeof card.$inferInsert): number {
  let sequence = db.select().from(cardNumberSeq).where(eq(cardNumberSeq.id, 1)).get();
  if (!sequence) {
    if (db.select({ id: card.id }).from(card).where(isNotNull(card.number)).limit(1).get())
      throw new Error('IKU_KANBAN_CARD_SEQUENCE_MISSING');
    db.insert(cardNumberSeq).values({ id: 1, last: 0 }).run();
    sequence = { id: 1, last: 0 };
  }
  const number = values.number ?? sequence.last + 1;
  if (!Number.isSafeInteger(number) || number < 1)
    throw new Error('IKU_KANBAN_CARD_NUMBER_INVALID');
  db.insert(card)
    .values({
      ...values,
      number,
      referenceLinks: values.referenceLinks?.map((link, index) => ({
        ...link,
        createdAt: link.createdAt ?? (values.createdAt ?? Date.now()) + index,
      })),
    })
    .run();
  if (number > sequence.last)
    db.update(cardNumberSeq).set({ last: number }).where(eq(cardNumberSeq.id, 1)).run();
  return number;
}

export function runIkuKanbanMutation(
  database: DatabaseSync,
  input: unknown,
  bodySources: unknown = {},
  prepareBodies = false,
): IkuKanbanMutationResult {
  const command = parseIkuKanbanMutation(input);
  return drizzle({ client: database }).transaction((tx) => {
    // A failed Host file publication retries the same creation, without another card or Undo row.
    if (prepareBodies && command.type === 'card.create' && command.id) {
      const existing = tx.select().from(card).where(eq(card.id, command.id)).get();
      if (existing) {
        if (
          existing.listId !== command.listId ||
          existing.title !== command.title ||
          existing.priority !== (command.priority ?? null) ||
          (command.number !== undefined && existing.number !== command.number)
        )
          throw new Error('KANBAN_CARD_CREATION_ID_CONFLICT');
        const parent = tx
          .select({ boardId: list.boardId })
          .from(list)
          .where(eq(list.id, existing.listId))
          .get();
        if (!parent) throw new Error('IKU_KANBAN_LIST_NOT_FOUND');
        return {
          id: existing.id,
          boardId: parent.boardId,
          changes: {
            kind: 'FULL',
            scope: { kind: 'BOARD', id: parent.boardId },
            reason: 'resume the existing card body creation',
          },
        };
      }
    }
    const result = applyMutationRecorded(tx as unknown as ReturnType<typeof drizzle>, command, {
      bodySources: v.parse(v.record(v.string(), v.string()), bodySources),
    });
    if (prepareBodies)
      for (const id of [
        ...(command.type === 'card.create' ? [result.id] : []),
        ...(result.createdCardIds ?? []),
      ])
        prepareKanbanBodyCreation(tx as unknown as ReturnType<typeof drizzle>, id);
    return committedResult(tx as unknown as ReturnType<typeof drizzle>, result, command);
  });
}
export function runIkuKanbanBatch(database: DatabaseSync, input: unknown, prepareBodies = false) {
  const commands = parseIkuKanbanBatch(input);
  return drizzle({ client: database }).transaction((tx) => {
    const db = tx as unknown as ReturnType<typeof drizzle>;
    const results = applyMutationsRecorded(db, commands);
    if (prepareBodies)
      results.forEach((result, index) => {
        for (const id of [
          ...(commands[index]!.type === 'card.create' ? [result.id] : []),
          ...(result.createdCardIds ?? []),
        ])
          prepareKanbanBodyCreation(db, id);
      });
    return results.map((result, index) => committedResult(db, result, commands[index]!));
  });
}
export function runIkuKanbanCard(database: DatabaseSync, input: unknown) {
  const { id, ...options } = v.parse(ikuKanbanCardReadSchema, input);
  return getCardView(drizzle({ client: database }), id, options);
}

/** Extend the same public file; no board placement, task number or physical file is created. */
export function ensureFileDetails(database: DatabaseSync, input: unknown): string {
  const itemId = parseItemId(input);
  return drizzle({ client: database }).transaction((db) => {
    const existing = db
      .select({ id: card.id })
      .from(card)
      .where(eq(card.bodyFileItemId, itemId))
      .get();
    if (existing) return existing.id;
    if (
      !db
        .select({ id: knowledgeItems.itemId })
        .from(knowledgeItems)
        .where(eq(knowledgeItems.itemId, itemId))
        .get()
    )
      throw new Error('FILE_FIELD_TARGET_MISSING');
    db.insert(card).values({ id: itemId, bodyFileItemId: itemId, title: '', position: '' }).run();
    return itemId;
  });
}
export function runIkuKanbanArchived(database: DatabaseSync, input: unknown) {
  if (typeof input !== 'string' || !input) throw new Error('IKU_KANBAN_BOARD_ID_INVALID');
  return getArchivedItems(drizzle({ client: database }), input);
}
const undoRequest = v.variant('action', [
  v.object({
    action: v.picklist(['undo', 'redo', 'status']),
    scopeBoardId: v.optional(v.nullable(v.pipe(v.string(), v.minLength(1)))),
  }),
  v.object({ action: v.literal('read-file-work'), cardId: v.optional(v.string()) }),
  v.object({
    action: v.literal('prepare-labels'),
    command: v.unknown(),
    tags: v.array(v.string()),
  }),
  v.object({
    action: v.literal('prepare-file-history'),
    direction: v.picklist(['undo', 'redo']),
    scopeBoardId: v.optional(v.nullable(v.string())),
    expectedIds: v.optional(v.array(v.string())),
  }),
  v.object({
    action: v.literal('peek-file-history'),
    direction: v.picklist(['undo', 'redo']),
    scopeBoardId: v.optional(v.nullable(v.string())),
  }),
  v.object({ action: v.literal('capture-created-body'), id: v.string(), source: v.string() }),
  v.object({ action: v.literal('prepare-body-create'), cardId: v.string() }),
  v.object({
    action: v.literal('reserve-body-path'),
    id: v.string(),
    path: v.pipe(
      ikuKanbanBodyFolderSchema,
      v.check((value) => /\.md$/iu.test(value)),
    ),
  }),
  v.object({
    action: v.literal('prepare-file-publication'),
    id: v.string(),
    expectedSha256: v.string(),
    targetSha256: v.string(),
  }),
  v.object({
    action: v.literal('publish-file-work'),
    id: v.string(),
    observedSha256: v.optional(v.string()),
  }),
  v.object({ action: v.literal('finish-file-work'), id: v.string() }),
]);
export function runIkuKanbanUndo(database: DatabaseSync, input: unknown) {
  const request = v.parse(undoRequest, input),
    db = drizzle({ client: database });
  if (request.action === 'read-file-work') return readKanbanFileWork(db, request.cardId);
  if (request.action === 'prepare-file-history')
    return prepareKanbanFileHistory(
      db,
      request.direction,
      request.scopeBoardId,
      request.expectedIds,
    );
  if (request.action === 'peek-file-history')
    return peekKanbanFileHistory(db, request.direction, request.scopeBoardId);
  if (request.action === 'capture-created-body')
    return captureKanbanCreatedBody(db, request.id, request.source);
  if (request.action === 'prepare-labels') {
    const command = parseIkuKanbanMutation(request.command);
    if (command.type !== 'card.setLabels') throw new Error('KANBAN_LABEL_COMMAND_REQUIRED');
    return prepareKanbanLabelWrite(db, command, request.tags);
  }
  if (request.action === 'prepare-body-create')
    return prepareKanbanBodyCreation(db, request.cardId);
  if (request.action === 'reserve-body-path')
    return reserveKanbanBodyPath(db, request.id, request.path);
  if (request.action === 'prepare-file-publication')
    return prepareKanbanFilePublication(
      db,
      request.id,
      request.expectedSha256,
      request.targetSha256,
    );
  if (request.action === 'publish-file-work')
    return publishKanbanFileWork(db, request.id, request.observedSha256);
  if (request.action === 'finish-file-work') {
    const result = finishKanbanFileWork(db, request.id);
    return {
      ...result,
      changes: completeChange(
        db,
        result.changes ?? {
          kind: 'FULL',
          scope: result.boardId
            ? { kind: 'BOARD', id: result.boardId }
            : { kind: 'DETAIL', id: result.id },
          reason: 'file history commit',
        },
      ),
    };
  }
  if (request.action === 'status') return undoStatus(db, request.scopeBoardId);
  const result =
    request.action === 'undo'
      ? undoOne(db, request.scopeBoardId)
      : redoOne(db, request.scopeBoardId);
  return {
    ...result,
    changes: result.applied
      ? completeChange(db, {
          kind: 'FULL',
          scope: result.boardId ? { kind: 'BOARD', id: result.boardId } : { kind: 'WORKSPACE' },
          reason: 'committed history step',
        })
      : { kind: 'NONE', reason: result.error ?? 'no history step applied' },
  };
}
export function runIkuKanbanBoards(database: DatabaseSync): readonly IkuKanbanBoardSummary[] {
  const db = drizzle({ client: database });
  const boards = db.select().from(board).orderBy(desc(board.pinned), asc(board.position)).all();
  const listCounts = new Map(
    db
      .select({ boardId: list.boardId, count: sql<number>`count(*)` })
      .from(list)
      .where(eq(list.closed, false))
      .groupBy(list.boardId)
      .all()
      .map((row) => [row.boardId, row.count]),
  );
  const cardCounts = new Map(
    db
      .select({ boardId: list.boardId, count: sql<number>`count(*)` })
      .from(card)
      .innerJoin(list, eq(card.listId, list.id))
      .where(eq(card.archived, false))
      .groupBy(list.boardId)
      .all()
      .map((row) => [row.boardId, row.count]),
  );
  const latest = new Map(
    db
      .select({ boardId: activity.boardId, at: sql<number>`max(${activity.createdAt})` })
      .from(activity)
      .groupBy(activity.boardId)
      .all()
      .map((row) => [row.boardId, row.at ?? 0]),
  );
  return boards.map((row) => ({
    ...row,
    background: parseIkuKanbanBackground(row.background),
    listCount: listCounts.get(row.id) ?? 0,
    cardCount: cardCounts.get(row.id) ?? 0,
    updatedAt: Math.max(row.updatedAt, latest.get(row.id) ?? 0),
  }));
}

export function runIkuKanbanBoard(database: DatabaseSync, id: unknown): IkuKanbanBoardView | null {
  if (typeof id !== 'string' || id.length === 0) throw new Error('IKU_KANBAN_BOARD_ID_INVALID');
  const db = drizzle({ client: database });
  const found = db.select().from(board).where(eq(board.id, id)).get();
  if (!found) return null;
  const lists = db
    .select()
    .from(list)
    .where(and(eq(list.boardId, id), eq(list.closed, false)))
    .orderBy(asc(list.position))
    .all();
  // Board-scoped relation reads, not one detail request per visible card.
  const activeCards = and(eq(list.boardId, id), eq(list.closed, false), eq(card.archived, false));
  const fileTags = readIkuKanbanFileTags(db, activeCards!);
  const blockedBy = blockerRefs(
    db,
    db
      .select({ id: card.id })
      .from(card)
      .innerJoin(list, eq(list.id, card.listId))
      .where(activeCards),
  );
  const labelIds = new Map<string, string[]>();
  const primaryLabelIds = new Map<string, string[]>();
  for (const row of db
    .select({ cardId: cardLabel.cardId, labelId: cardLabel.labelId, role: cardLabel.role })
    .from(cardLabel)
    .innerJoin(card, eq(card.id, cardLabel.cardId))
    .innerJoin(list, eq(list.id, card.listId))
    .where(activeCards)
    .all()) {
    const ids = labelIds.get(row.cardId) ?? [];
    ids.push(row.labelId);
    labelIds.set(row.cardId, ids);
    if (row.role === 'primary') {
      const primary = primaryLabelIds.get(row.cardId) ?? [];
      primary.push(row.labelId);
      primaryLabelIds.set(row.cardId, primary);
    }
  }
  const checklistRows = db
    .select(getTableColumns(checklist))
    .from(checklist)
    .innerJoin(card, eq(card.id, checklist.cardId))
    .innerJoin(list, eq(list.id, card.listId))
    .where(activeCards)
    .orderBy(asc(checklist.position))
    .all();
  const items = new Map<string, IkuKanbanChecklist['items']>();
  for (const row of db
    .select(getTableColumns(checklistItem))
    .from(checklistItem)
    .innerJoin(checklist, eq(checklist.id, checklistItem.checklistId))
    .innerJoin(card, eq(card.id, checklist.cardId))
    .innerJoin(list, eq(list.id, card.listId))
    .where(activeCards)
    .orderBy(asc(checklistItem.position))
    .all()) {
    const values = items.get(row.checklistId) ?? [];
    values.push({ id: row.id, text: row.text, completed: row.completed, position: row.position });
    items.set(row.checklistId, values);
  }
  const checklists = new Map<string, IkuKanbanChecklist[]>();
  for (const row of checklistRows) {
    const values = checklists.get(row.cardId) ?? [];
    values.push({
      id: row.id,
      name: row.name,
      position: row.position,
      items: items.get(row.id) ?? [],
    });
    checklists.set(row.cardId, values);
  }
  // Source getBoardView: the same ordering owns both reads and sorted→manual snapshots.
  const listViews = lists.map((row) => {
    const rule = v.safeParse(ikuKanbanOnEnterSchema, row.onEnter);
    return {
      ...row,
      sortMode: parseListSortMode(row.sortMode),
      onEnter: rule.success ? rule.output : null,
      cardDensity: row.cardDensity === 'compact' ? ('compact' as const) : null,
      cards: db
        .select({
          ...getTableColumns(card),
          coverItemId: attachment.itemId,
          cover: {
            filename: attachment.filename,
            mime: attachment.mime,
            localPath: attachment.localPath,
            relPath: attachment.relPath,
          },
          coverSourceUrl: attachment.sourceUrl,
          coverSourceTitle: attachment.sourceTitle,
          updatedAt: lastCardUpdate,
          commentCount: sql<number>`(select count(*) from "iku_kanban_comment" where "iku_kanban_comment"."card_id" = "item_details"."id")`,
          attachmentCount: sql<number>`(select count(*) from "iku_kanban_attachment" a where a.card_id = ${card.id} AND (a.direct_link=1 OR EXISTS (SELECT 1 FROM iku_kanban_attachment_member m WHERE m.attachment_id=a.id AND m.included=1)))`,
        })
        .from(card)
        .leftJoin(
          attachment,
          and(eq(attachment.id, card.coverAttachmentId), eq(attachment.cardId, card.id)),
        )
        .where(and(eq(card.listId, row.id), eq(card.archived, false)))
        .orderBy(...cardOrdering(parseListSortMode(row.sortMode)))
        .all()
        .map(({ cover, ...value }): IkuKanbanCard => ({
          ...value,
          listId: row.id,
          coverPath:
            cover && isIkuKanbanCoverAttachment(cover) ? (cover.localPath ?? cover.relPath) : null,
          coverLinked: Boolean(cover?.localPath),
          repeat: parseRepeat(value.repeat),
          labelIds: value.bodyFileItemId
            ? (fileTags.get(value.id)?.labels.map((tagRow) => tagRow.id) ?? [])
            : (labelIds.get(value.id) ?? []),
          primaryLabelIds: value.bodyFileItemId
            ? (fileTags
                .get(value.id)
                ?.labels.filter((tagRow) => tagRow.role === 'primary')
                .map((tagRow) => tagRow.id) ?? [])
            : (primaryLabelIds.get(value.id) ?? []),
          ...(value.bodyFileItemId
            ? { filterTagKeys: fileTags.get(value.id)?.filterTagKeys ?? [] }
            : {}),
          checklists: checklists.get(value.id) ?? [],
          blockedBy: blockedBy.get(value.id) ?? [],
        })),
    };
  });
  return {
    board: {
      ...found,
      background: parseIkuKanbanBackground(found.background),
      listCount: lists.length,
      cardCount: listViews.reduce((n, row) => n + row.cards.length, 0),
    },
    lists: listViews,
    labels: [
      ...new Map(
        [
          ...db
            .select({ id: label.id, tagId: tag.id, name: tag.name, color: tag.color })
            .from(label)
            .innerJoin(tag, eq(tag.id, label.tagId))
            .where(eq(label.boardId, id))
            .orderBy(asc(label.id))
            .all(),
          ...[...fileTags.values()].flatMap((projection) => projection.tags),
        ].map((tagRow) => [tagRow.id, tagRow]),
      ).values(),
    ],
  };
}
