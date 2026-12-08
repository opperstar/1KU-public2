/** Source 121a4b8 per-card reader and list ordering; uses the existing Product connection. */
import { and, asc, desc, eq, getTableColumns, sql, type SQL } from 'drizzle-orm';
import type { NodeSQLiteDatabase as Db } from 'drizzle-orm/node-sqlite';
import { readKnowledgeBodyAttachmentProjection } from '../knowledge-materialization-operation';
import * as v from 'valibot';
import {
  ikuKanbanPrioritySchema,
  ikuKanbanListSortSchema,
  type IkuKanbanListSort,
} from '@/core/1ku-kanban/card-values';
import type {
  IkuKanbanCardDetail as CardView,
  IkuKanbanCardReadOptions as CardReadOptions,
  IkuKanbanCardReadView as CardReadView,
  IkuKanbanArchivedItems as ArchivedItemsView,
} from '@/core/1ku-kanban/card-detail-contract';
import { parseCardNumberRef } from '@/core/1ku-kanban/card-number';
import { splitCardDescription } from '@/core/1ku-kanban/card-description';
import { ikuKanbanCardOrder, IKU_KANBAN_PRIORITY_ORDER } from '@/core/1ku-kanban/card-order';
import { dependencyRefs, detailTitle } from './dependencies';
import { parseRepeat } from './repeat';
import { visibleAttachment } from './attachment-membership';
import { fileNoteProjection } from '../file-fields-operation';
import {
  ikuKanbanActivity as activity,
  globalTags as tag,
  ikuKanbanAttachment as attachment,
  ikuKanbanBoard as board,
  itemDetails as card,
  ikuKanbanCardLabel as cardLabel,
  ikuKanbanChecklist as checklist,
  ikuKanbanChecklistItem as checklistItem,
  ikuKanbanComment as comment,
  ikuKanbanLabel as label,
  ikuKanbanList as list,
  itemTags,
  itemPropertyValues,
} from '../product-schema';

/** File membership is authoritative; project relations retain only main/related role memory. */
export function readIkuKanbanFileTags(db: Pick<Db, 'select'>, scope: SQL) {
  const cards = new Map<
    string,
    {
      labels: (import('@/core/1ku-kanban/card-detail-contract').IkuKanbanLabel & {
        role: string;
      })[];
      filterTagKeys: string[];
      tags: import('@/core/1ku-kanban/card-detail-contract').IkuKanbanLabel[];
    }
  >();
  const seen = new Map<string, Set<string>>();
  for (const row of db
    .select({
      cardId: card.id,
      key: itemTags.canonicalKey,
      origin: itemTags.origin,
      id: label.id,
      tagId: tag.id,
      name: tag.name,
      color: tag.color,
      role: cardLabel.role,
      fileName: itemPropertyValues.textValue,
    })
    .from(card)
    .leftJoin(list, eq(list.id, card.listId))
    .innerJoin(itemTags, eq(itemTags.itemId, card.bodyFileItemId))
    .leftJoin(tag, eq(tag.canonicalKey, itemTags.canonicalKey))
    .leftJoin(label, and(eq(label.boardId, list.boardId), eq(label.tagId, tag.id)))
    .leftJoin(cardLabel, and(eq(cardLabel.cardId, card.id), eq(cardLabel.labelId, label.id)))
    .leftJoin(
      itemPropertyValues,
      and(
        eq(itemPropertyValues.itemId, card.bodyFileItemId),
        eq(itemPropertyValues.propertyKey, 'tags'),
        eq(itemPropertyValues.tagCanonicalKey, itemTags.canonicalKey),
      ),
    )
    .where(and(scope, sql`${itemTags.origin} IN ('FRONTMATTER','INLINE','USER')`))
    .orderBy(asc(itemPropertyValues.ordinal))
    .all()) {
    const projection = cards.get(row.cardId) ?? { labels: [], filterTagKeys: [], tags: [] };
    cards.set(row.cardId, projection);
    const tagRow = {
      id: row.id ?? `vault:${row.key}`,
      ...(row.tagId ? { tagId: row.tagId } : {}),
      name: row.name ?? row.fileName ?? row.key,
      color: row.color ?? '',
      ...(!row.id ? { vaultTag: true } : {}),
    };
    if (!projection.filterTagKeys.includes(row.key)) {
      projection.filterTagKeys.push(row.key);
      projection.tags.push(tagRow);
    }
    if (row.origin !== 'FRONTMATTER' && row.origin !== 'USER') continue;
    const keys = seen.get(row.cardId) ?? new Set<string>();
    if (keys.has(row.key)) continue;
    keys.add(row.key);
    seen.set(row.cardId, keys);
    projection.labels.push({
      ...tagRow,
      role: row.role ?? 'related',
    });
  }
  return cards;
}
const ACTIVITY_FEED_LIMIT = 30;
export function parsePriority(value: string | null) {
  const result = v.safeParse(ikuKanbanPrioritySchema, value);
  return result.success ? result.output : null;
}
export function parseListSortMode(value: string | null) {
  const result = v.safeParse(ikuKanbanListSortSchema, value);
  return result.success ? result.output : null;
}
export const lastCardUpdate = sql<number>`max("item_details"."updated_at",
  coalesce((select max("iku_kanban_activity"."created_at") from "iku_kanban_activity" where "iku_kanban_activity"."card_id" = "item_details"."id"), 0),
  coalesce((select max("iku_kanban_comment"."updated_at") from "iku_kanban_comment" where "iku_kanban_comment"."card_id" = "item_details"."id"), 0),
  coalesce((select max("iku_kanban_checklist"."updated_at") from "iku_kanban_checklist" where "iku_kanban_checklist"."card_id" = "item_details"."id"), 0),
  coalesce((select max("iku_kanban_checklist_item"."updated_at") from "iku_kanban_checklist_item" inner join "iku_kanban_checklist" on "iku_kanban_checklist"."id" = "iku_kanban_checklist_item"."checklist_id" where "iku_kanban_checklist"."card_id" = "item_details"."id"), 0))`;

export function cardOrdering(mode: IkuKanbanListSort | null): SQL[] {
  const fields = {
    position: card.position,
    id: card.id,
    createdAt: card.createdAt,
    updatedAt: lastCardUpdate,
    listAddedAt: card.listAddedAt,
    dueMissing: sql`${card.dueAt} is null`,
    dueAt: card.dueAt,
    titleLower: sql`lower(${card.title})`,
    priorityRank: sql`case ${card.priority} ${sql.join(
      IKU_KANBAN_PRIORITY_ORDER.map((priority, rank) => sql`when ${priority} then ${rank}`),
      sql` `,
    )} else ${IKU_KANBAN_PRIORITY_ORDER.length} end`,
  };
  return ikuKanbanCardOrder(mode).map(([field, direction]) =>
    direction === 'asc' ? asc(fields[field]) : desc(fields[field]),
  );
}

export function getArchivedItems(db: Db, boardId: string): ArchivedItemsView | null {
  const b = db.select({ id: board.id }).from(board).where(eq(board.id, boardId)).get();
  if (!b) return null;

  const lists = db
    .select()
    .from(list)
    .where(eq(list.boardId, boardId))
    .orderBy(asc(list.position), asc(list.id))
    .all();
  const listById = new Map(lists.map((l) => [l.id, l]));

  const liveCounts = new Map(
    db
      .select({ listId: card.listId, c: sql<number>`count(*)` })
      .from(card)
      .innerJoin(list, eq(card.listId, list.id))
      .where(and(eq(list.boardId, boardId), eq(card.archived, false)))
      .groupBy(card.listId)
      .all()
      .map((r) => [r.listId, r.c]),
  );

  const archivedCards = db
    .select({
      id: card.id,
      title: card.title,
      listId: card.listId,
      updatedAt: card.updatedAt,
    })
    .from(card)
    .innerJoin(list, eq(card.listId, list.id))
    .where(and(eq(list.boardId, boardId), eq(card.archived, true)))
    .orderBy(desc(card.updatedAt), desc(card.id))
    .all();

  return {
    boardId,
    lists: lists
      .filter((l) => l.closed)
      .map((l) => ({
        id: l.id,
        name: l.name,
        color: l.color,
        cardCount: liveCounts.get(l.id) ?? 0,
      })),
    cards: archivedCards.map((c) => {
      const l = listById.get(c.listId!);
      return {
        id: c.id,
        title: c.title,
        listId: c.listId!,
        listName: l?.name ?? '',
        listClosed: l?.closed ?? false,
        updatedAt: c.updatedAt,
      };
    }),
  };
}

export function resolveCardRef(db: Db, ref: string): string | null {
  const n = parseCardNumberRef(ref);
  if (n === null) return ref;
  return db.select({ id: card.id }).from(card).where(eq(card.number, n)).get()?.id ?? null;
}

/** Single-card view - used by the MCP control channel so the AI can
 *  zoom in on a card without pulling the entire board. `ref` is the
 *  card's id or its number (#142 / 142, see `resolveCardRef`). Returns
 *  null when it doesn't match anything. */
export function getCardView(db: Db, ref: string): CardView | null;
export function getCardView(db: Db, ref: string, options: CardReadOptions): CardReadView | null;
export function getCardView(
  db: Db,
  ref: string,
  options: CardReadOptions = {},
): CardReadView | null {
  const cardId = resolveCardRef(db, ref);
  if (cardId === null) return null;
  const c = db
    .select({
      ...getTableColumns(card),
      title: detailTitle,
      updatedAt: lastCardUpdate,
      boardId: sql<string | null>`(SELECT board_id FROM iku_kanban_list WHERE id = ${card.listId})`,
    })
    .from(card)
    .where(eq(card.id, cardId))
    .get();
  if (!c) return null;
  const view = options.view ?? 'full';
  const includes = (
    section: import('@/core/1ku-kanban/card-detail-contract').IkuKanbanDetailSection,
  ) => options.sections === undefined || options.sections.includes(section);
  const offset = options.offset ?? 0,
    limit = options.limit ?? 20;
  const identity = { id: c.id, number: c.number ?? 0 };
  const description =
    view === 'summary' || view === 'history' ? splitCardDescription(c.description) : null;
  if (view === 'history') return { ...identity, view, history: description!.history };

  if (view === 'comments') {
    const rows = db
      .select()
      .from(comment)
      .where(
        and(
          eq(comment.cardId, cardId),
          options.requirementNumber === undefined
            ? undefined
            : sql`EXISTS (SELECT 1 FROM json_each(coalesce(${comment.requirementNumbers}, '[]')) WHERE value = ${options.requirementNumber})`,
          options.updatedAfter === undefined
            ? undefined
            : sql`${comment.updatedAt} > ${options.updatedAfter}`,
        ),
      )
      .orderBy(desc(comment.createdAt), asc(comment.id))
      .limit(limit + 1)
      .offset(offset)
      .all();
    return {
      ...identity,
      view,
      offset,
      nextOffset: rows.length > limit ? offset + limit : null,
      comments: rows.slice(0, limit).map((cm) => ({
        id: cm.id,
        body: cm.body,
        author: cm.author,
        ...(cm.provenance ? { provenance: cm.provenance } : {}),
        ...(cm.requirementNumbers?.length ? { requirementNumbers: cm.requirementNumbers } : {}),
        createdAt: cm.createdAt,
        updatedAt: cm.updatedAt,
      })),
    };
  }

  const attachmentQuery = db
    .select({
      ...getTableColumns(attachment),
      note: fileNoteProjection(attachment),
    })
    .from(attachment)
    .where(
      and(
        eq(attachment.cardId, cardId),
        visibleAttachment,
        view === 'full' && !includes('attachments')
          ? eq(attachment.id, c.coverAttachmentId ?? '')
          : undefined,
      ),
    )
    .orderBy(asc(attachment.createdAt), ...(view === 'attachments' ? [asc(attachment.id)] : []));
  if (view === 'attachments') {
    const rows = attachmentQuery
      .limit(limit + 1)
      .offset(offset)
      .all();
    return {
      ...identity,
      view,
      offset,
      nextOffset: rows.length > limit ? offset + limit : null,
      attachments: rows.slice(0, limit).map((at) => ({
        id: at.id,
        itemId: at.itemId,
        sourceId: at.sourceId,
        relativeScopeKey: at.relativeScopeKey,
        directLink: at.directLink,
        filename: at.filename,
        relPath: at.relPath,
        ...(at.localPath ? { localPath: at.localPath } : {}),
        purpose: at.purpose ?? 'delivery',
        mime: at.mime,
        size: at.size,
        sourceUrl: at.sourceUrl,
        sourceTitle: at.sourceTitle,
        note: at.note,
        contentSha256: at.contentSha256,
        contentMtimeMs: at.contentMtimeMs,
        identityKey: at.identityKey,
        createdAt: at.createdAt,
      })),
      attachmentBatches: c.attachmentBatches ?? [],
      referenceLinks: c.referenceLinks ?? [],
    };
  }

  const labels = c.bodyFileItemId
    ? (readIkuKanbanFileTags(db, eq(card.id, cardId)).get(cardId)?.labels ?? [])
    : db
        .select({
          id: label.id,
          tagId: tag.id,
          name: tag.name,
          color: tag.color,
          role: cardLabel.role,
        })
        .from(cardLabel)
        .innerJoin(label, eq(label.id, cardLabel.labelId))
        .innerJoin(tag, eq(tag.id, label.tagId))
        .where(eq(cardLabel.cardId, cardId))
        .all();
  const deps =
    view === 'summary' || includes('dependencies')
      ? dependencyRefs(db, [cardId])
      : { blockedBy: new Map(), blocking: new Map() };
  if (view === 'summary') {
    const location = c.listId
      ? db
          .select({
            boardId: board.id,
            boardName: board.name,
            listId: list.id,
            listName: list.name,
          })
          .from(list)
          .innerJoin(board, eq(board.id, list.boardId))
          .where(eq(list.id, c.listId))
          .get()!
      : { boardId: '', boardName: '', listId: '', listName: '' };
    const stats = db
      .select({
        count: sql<number>`count(*)`,
        updatedAt: sql<number | null>`max(${comment.updatedAt})`,
      })
      .from(comment)
      .where(eq(comment.cardId, cardId))
      .get()!;
    const attachments = db
      .select({ count: sql<number>`count(*)` })
      .from(attachment)
      .where(and(eq(attachment.cardId, cardId), visibleAttachment))
      .get()!;
    return {
      ...identity,
      view,
      updatedAt: c.updatedAt,
      title: c.title,
      completed: c.completed,
      description: description!.current,
      labelIds: labels.map((l) => l.id),
      primaryLabelIds: labels.filter((l) => l.role === 'primary').map((l) => l.id),
      labels,
      location,
      ...(c.requirements?.length ? { requirements: c.requirements } : {}),
      blockedBy: deps.blockedBy.get(cardId) ?? [],
      blocking: deps.blocking.get(cardId) ?? [],
      available: {
        comments: stats.count,
        commentsUpdatedAt: stats.updatedAt,
        attachments: attachments.count,
        attachmentBatches: c.attachmentBatches?.length ?? 0,
        history: description!.history !== null,
      },
    };
  }

  const attachments = attachmentQuery.all().map((at) => ({
    id: at.id,
    itemId: at.itemId,
    sourceId: at.sourceId,
    relativeScopeKey: at.relativeScopeKey,
    directLink: at.directLink,
    filename: at.filename,
    relPath: at.relPath,
    ...(at.localPath ? { localPath: at.localPath } : {}),
    purpose: at.purpose ?? 'delivery',
    mime: at.mime,
    size: at.size,
    sourceUrl: at.sourceUrl,
    sourceTitle: at.sourceTitle,
    note: at.note,
    contentSha256: at.contentSha256,
    contentMtimeMs: at.contentMtimeMs,
    identityKey: at.identityKey,
    createdAt: at.createdAt,
  }));
  const comments = !includes('comments')
    ? []
    : db
        .select()
        .from(comment)
        .where(eq(comment.cardId, cardId))
        .orderBy(desc(comment.createdAt))
        .all()
        .map((cm) => ({
          id: cm.id,
          body: cm.body,
          author: cm.author,
          ...(cm.provenance ? { provenance: cm.provenance } : {}),
          ...(cm.requirementNumbers?.length ? { requirementNumbers: cm.requirementNumbers } : {}),
          createdAt: cm.createdAt,
          updatedAt: cm.updatedAt,
        }));
  const checklists = !includes('checklists')
    ? []
    : db
        .select()
        .from(checklist)
        .where(eq(checklist.cardId, cardId))
        .orderBy(asc(checklist.position))
        .all()
        .map((cl) => ({
          id: cl.id,
          name: cl.name,
          position: cl.position,
          items: db
            .select()
            .from(checklistItem)
            .where(eq(checklistItem.checklistId, cl.id))
            .orderBy(asc(checklistItem.position))
            .all()
            .map((it) => ({
              id: it.id,
              text: it.text,
              completed: it.completed,
              position: it.position,
            })),
        }));
  const activities = !includes('activity')
    ? []
    : db
        .select()
        .from(activity)
        .where(eq(activity.cardId, cardId))
        .orderBy(desc(activity.createdAt), desc(activity.id))
        .limit(ACTIVITY_FEED_LIMIT)
        .all()
        .map((a) => ({
          id: a.id,
          cardId: a.cardId,
          type: a.type,
          data: a.data,
          createdAt: a.createdAt,
        }));
  return {
    ...identity,
    boardId: c.boardId,
    listId: c.listId ?? '',
    updatedAt: c.updatedAt,
    title: c.title,
    description: c.description,
    bodyPath: c.bodyPath,
    bodyFileItemId: c.bodyFileItemId,
    position: c.position,
    completed: c.completed,
    dueAt: c.dueAt,
    priority: parsePriority(c.priority),
    repeat: parseRepeat(c.repeat),
    collapsed: c.collapsed,
    ...(c.requirements?.length ? { requirements: c.requirements } : {}),
    ...(includes('attachments') && c.attachmentBatches?.length
      ? { attachmentBatches: c.attachmentBatches }
      : {}),
    ...(includes('attachments') && c.referenceLinks?.length
      ? { referenceLinks: c.referenceLinks }
      : {}),
    labelIds: labels.map((l) => l.id),
    primaryLabelIds: labels.filter((l) => l.role === 'primary').map((l) => l.id),
    labels,
    checklists,
    comments,
    attachments,
    ...(includes('attachments') && c.bodyFileItemId
      ? readKnowledgeBodyAttachmentProjection(db, c.bodyFileItemId)
      : {}),
    coverAttachmentId: c.coverAttachmentId,
    ...(c.coverClearedAt === null ? {} : { coverClearedAt: c.coverClearedAt }),
    activities,
    blockedBy: deps.blockedBy.get(cardId) ?? [],
    blocking: deps.blocking.get(cardId) ?? [],
  };
}
