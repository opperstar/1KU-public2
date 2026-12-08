/** Kanbini 121a4b8 templates.ts, adopted into the existing Product transaction/connection. */
import * as v from 'valibot';
import { and, asc, desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-sqlite';
import type { DatabaseSync } from 'node:sqlite';
import { v7 as newId } from 'uuid';
import {
  generateKeyBetween as orderKeyBetween,
  generateNKeysBetween as orderKeysBetween,
} from 'fractional-indexing';
import { ensureGlobalTag } from '../global-tag-operation';
import { prepareKanbanBodyCreation } from './undo-operation';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { ikuKanbanBackgroundSchema } from '@/core/1ku-kanban/kanban-contract';
import {
  IKU_KANBAN_TEMPLATE_FORMAT_VERSION as TEMPLATE_FORMAT_VERSION,
  ikuKanbanTemplateBoardSchema,
  ikuKanbanTemplateListSchema,
  ikuKanbanTemplateRequestSchema,
  ikuKanbanPrioritySchema,
  ikuKanbanRepeatSchema,
  ikuKanbanListSortSchema,
  type IkuKanbanTemplateBoardData as TemplateBoardData,
  type IkuKanbanTemplateListData as TemplateListData,
  type IkuKanbanTemplateSummary as TemplateSummary,
  type IkuKanbanTemplateInstantiateResult as TemplateInstantiateResult,
} from '@/core/1ku-kanban/template-contract';
import {
  ensureIkuKanbanDefaultProject as ensureDefaultProjectId,
  insertIkuKanbanCard,
} from './kanban-operation';
import {
  ikuKanbanBoard as board,
  globalTags as tag,
  itemDetails as card,
  ikuKanbanCardLabel as cardLabel,
  ikuKanbanChecklist as checklist,
  ikuKanbanChecklistItem as checklistItem,
  ikuKanbanLabel as label,
  ikuKanbanList as list,
  ikuKanbanTemplate as template,
} from '../product-schema';
type Db = Pick<
  ReturnType<typeof drizzle>,
  'select' | 'insert' | 'update' | 'delete' | 'transaction'
>;
const parseRepeat = (value: unknown) => {
  const result = v.safeParse(ikuKanbanRepeatSchema, value);
  return result.success ? result.output : null;
};
const parseListSortMode = (value: unknown) => {
  const result = v.safeParse(ikuKanbanListSortSchema, value);
  return result.success ? result.output : null;
};
const parseCardDensity = (value: unknown): 'compact' | null => (value === 'compact' ? value : null);
const parseVisibleCardLimit = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 1000 ? value : null;
// ADR-0038 · save + instantiate flows for board / list templates.
// All flows are transactional - a half-applied template would leave the
// new entity in a confusing state that the user can't easily clean up.

const now = (): number => Date.now();

// ---- save -----------------------------------------------------------

/** Snapshot a board into a `template` row. Excludes time-bound data
 *  (comments, activity, attachments, dueAt). Label assignments survive
 *  via template-internal ids that the cards reference. */
export function saveBoardTemplate(
  db: Db,
  sourceBoardId: string,
  name: string,
  bodySources: Readonly<Record<string, string>> = {},
): { id: string } {
  return db.transaction((tx) => {
    const b = tx.select().from(board).where(eq(board.id, sourceBoardId)).get();
    if (!b) throw new Error(`Board ${sourceBoardId} not found`);

    const dbLabels = tx
      .select({ id: label.id, name: tag.name, color: tag.color })
      .from(label)
      .innerJoin(tag, eq(tag.id, label.tagId))
      .where(eq(label.boardId, sourceBoardId))
      .orderBy(asc(tag.name))
      .all();
    // Map real label.id → template-internal tmplId so cards can
    // reference labels by something other than the source ids.
    const tmplLabelIdByReal = new Map<string, string>();
    const tplLabels = dbLabels.map((lb) => {
      const tmplId = newId();
      tmplLabelIdByReal.set(lb.id, tmplId);
      return { tmplId, name: lb.name, color: lb.color };
    });

    const dbLists = tx
      .select()
      .from(list)
      .where(and(eq(list.boardId, sourceBoardId), eq(list.closed, false)))
      .orderBy(asc(list.position))
      .all();

    const tplLists = dbLists.map((l) => ({
      name: l.name,
      color: l.color,
      position: l.position,
      wipLimit: l.wipLimit,
      sortMode: parseListSortMode(l.sortMode),
      cardDensity: parseCardDensity(l.cardDensity),
      visibleCardLimit: parseVisibleCardLimit(l.visibleCardLimit),
      cards: snapshotCards(tx, l.id, tmplLabelIdByReal, bodySources),
    }));

    // Soft-narrow the stored background - a malformed value (older
    // build, hand-edited DB, future format the current build doesn't
    // recognise) drops to null in the template rather than failing the
    // save outright. Same pattern as `parseBackground` in data.ts.
    const bgParsed = v.safeParse(ikuKanbanBackgroundSchema, b.background);
    const payload: TemplateBoardData = {
      version: TEMPLATE_FORMAT_VERSION,
      board: {
        name: b.name,
        description: b.description,
        color: b.color,
        background: bgParsed.success ? bgParsed.output : null,
        swimlaneMode: b.swimlaneMode === 'priority' ? 'priority' : null,
      },
      labels: tplLabels,
      lists: tplLists,
    };
    const parsed = v.parse(ikuKanbanTemplateBoardSchema, payload);

    const id = newId();
    tx.insert(template).values({ id, name, kind: 'board', data: parsed }).run();
    return { id };
  });
}

/** Snapshot a single list (with its cards + checklists) into a
 *  `template` row. Label assignments are dropped - labels live on the
 *  source board, and a list template can be pasted into any board. */
export function saveListTemplate(
  db: Db,
  sourceListId: string,
  name: string,
  bodySources: Readonly<Record<string, string>> = {},
): { id: string } {
  return db.transaction((tx) => {
    const l = tx.select().from(list).where(eq(list.id, sourceListId)).get();
    if (!l) throw new Error(`List ${sourceListId} not found`);

    const cards = snapshotCards(tx, sourceListId, null, bodySources).map((c) => ({
      title: c.title,
      description: c.description,
      position: c.position,
      priority: c.priority,
      completed: c.completed,
      checklists: c.checklists,
      ...(c.requirements?.length ? { requirements: c.requirements } : {}),
      ...(c.referenceLinks?.length
        ? { referenceLinks: c.referenceLinks.filter((link) => !link.bodyWeb) }
        : {}),
      collapsed: c.collapsed,
      repeat: c.repeat,
    }));

    const payload: TemplateListData = {
      version: TEMPLATE_FORMAT_VERSION,
      list: {
        name: l.name,
        color: l.color,
        wipLimit: l.wipLimit,
        sortMode: parseListSortMode(l.sortMode),
        cardDensity: parseCardDensity(l.cardDensity),
        visibleCardLimit: parseVisibleCardLimit(l.visibleCardLimit),
      },
      cards,
    };
    const parsed = v.parse(ikuKanbanTemplateListSchema, payload);

    const id = newId();
    tx.insert(template).values({ id, name, kind: 'list', data: parsed }).run();
    return { id };
  });
}

/** Read every card in a list into the template card shape. Pass the
 *  label-id remap for board templates (null = drop label assignments,
 *  used by list templates). */
function snapshotCards(
  tx: Db,
  listId: string,
  tmplLabelIdByReal: Map<string, string> | null,
  bodySources: Readonly<Record<string, string>> = {},
) {
  // Archived cards are left out, same as closed lists are left out of
  // a board template: a template captures what the board SHOWS, and
  // instantiating would otherwise resurrect put-away cards as live ones.
  const cards = tx
    .select()
    .from(card)
    .where(and(eq(card.listId, listId), eq(card.archived, false)))
    .orderBy(asc(card.position))
    .all();
  return cards.map((c) => {
    const labels = tmplLabelIdByReal
      ? tx
          .select({ id: cardLabel.labelId, role: cardLabel.role })
          .from(cardLabel)
          .where(eq(cardLabel.cardId, c.id))
          .all()
      : [];
    const labelIds = labels
      .map((r) => tmplLabelIdByReal!.get(r.id))
      .filter((id): id is string => id !== undefined);
    const primaryLabelTmplIds = labels
      .filter((r) => r.role === 'primary')
      .map((r) => tmplLabelIdByReal!.get(r.id))
      .filter((id): id is string => id !== undefined);

    const checklists = tx
      .select()
      .from(checklist)
      .where(eq(checklist.cardId, c.id))
      .orderBy(asc(checklist.position))
      .all()
      .map((cl) => ({
        name: cl.name,
        position: cl.position,
        items: tx
          .select()
          .from(checklistItem)
          .where(eq(checklistItem.checklistId, cl.id))
          .orderBy(asc(checklistItem.position))
          .all()
          .map((it) => ({
            text: it.text,
            completed: it.completed,
            position: it.position,
          })),
      }));

    const priorityParsed = v.safeParse(ikuKanbanPrioritySchema, c.priority);
    return {
      title: c.title,
      description: bodySources[c.id] ?? c.description,
      position: c.position,
      priority: priorityParsed.success ? priorityParsed.output : null,
      completed: c.completed,
      labelTmplIds: labelIds,
      primaryLabelTmplIds,
      ...(c.requirements?.length ? { requirements: c.requirements } : {}),
      ...(c.referenceLinks?.length
        ? { referenceLinks: c.referenceLinks.filter((link) => !link.bodyWeb) }
        : {}),
      checklists,
      collapsed: c.collapsed,
      repeat: parseRepeat(c.repeat),
    };
  });
}

// ---- list / read / mutate / delete ----------------------------------

/** Summaries of every template, newest first. Counts are derived from
 *  the parsed payload - keeps the row schema clean (no denormalised
 *  count columns to drift out of date). */
export function listTemplates(db: Db): TemplateSummary[] {
  const rows = db.select().from(template).orderBy(desc(template.updatedAt)).all();
  return rows.map((r) => {
    let listCount = 0;
    let cardCount = 0;
    if (r.kind === 'board') {
      const parsed = v.safeParse(ikuKanbanTemplateBoardSchema, r.data);
      if (parsed.success) {
        listCount = parsed.output.lists.length;
        cardCount = parsed.output.lists.reduce((sum, l) => sum + l.cards.length, 0);
      }
    } else {
      const parsed = v.safeParse(ikuKanbanTemplateListSchema, r.data);
      if (parsed.success) {
        listCount = 1;
        cardCount = parsed.output.cards.length;
      }
    }
    return {
      id: r.id,
      kind: r.kind,
      name: r.name,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      listCount,
      cardCount,
    };
  });
}

export function renameTemplate(db: Db, id: string, name: string): void {
  db.update(template).set({ name, updatedAt: now() }).where(eq(template.id, id)).run();
}

export function deleteTemplate(db: Db, id: string): void {
  db.delete(template).where(eq(template.id, id)).run();
}

// ---- instantiate ----------------------------------------------------

/** Replay a board template into a brand-new board on the default
 *  project. Returns the new board id so the renderer can navigate. */
export function instantiateBoardTemplate(db: Db, templateId: string): TemplateInstantiateResult {
  return db.transaction((tx) => {
    const row = tx
      .select()
      .from(template)
      .where(and(eq(template.id, templateId), eq(template.kind, 'board')))
      .get();
    if (!row) throw new Error(`Board template ${templateId} not found`);
    const data = v.parse(ikuKanbanTemplateBoardSchema, row.data);

    const projectId = ensureDefaultProjectId(tx);
    const boardId = newId();
    const after =
      tx
        .select({ p: board.position })
        .from(board)
        .where(eq(board.projectId, projectId))
        .orderBy(desc(board.position))
        .limit(1)
        .get()?.p ?? null;

    tx.insert(board)
      .values({
        id: boardId,
        projectId,
        name: data.board.name,
        description: data.board.description,
        color: data.board.color,
        background: data.board.background,
        swimlaneMode: data.board.swimlaneMode,
        position: orderKeyBetween(after, null),
      })
      .run();

    // Mint fresh real label ids and remember the template→real mapping
    // so card.labelTmplIds can be remapped during card insertion.
    const realLabelIdByTmpl = new Map<string, string>();
    for (const lb of data.labels) {
      const realId = newId();
      const global = ensureGlobalTag(tx as unknown as NodeSQLiteDatabase, lb.name, lb.color);
      realLabelIdByTmpl.set(lb.tmplId, realId);
      tx.insert(label)
        .values({
          id: realId,
          boardId,
          tagId: global.id,
        })
        .run();
    }

    // Re-mint list positions in template order; the stored positions
    // were the source board's keys and may collide with future inserts
    // on the new board if we kept them verbatim.
    const listKeys = orderKeysBetween(null, null, data.lists.length);
    const createdCardIds: string[] = [];
    data.lists.forEach((l, i) => {
      const newListId = newId();
      tx.insert(list)
        .values({
          id: newListId,
          boardId,
          name: l.name,
          color: l.color,
          position: listKeys[i]!,
          wipLimit: l.wipLimit,
          sortMode: l.sortMode,
          // Absent in templates saved before card density existed.
          cardDensity: l.cardDensity ?? null,
          visibleCardLimit: l.visibleCardLimit ?? null,
        })
        .run();
      createdCardIds.push(...insertTemplateCards(tx, newListId, l.cards, realLabelIdByTmpl));
    });

    return { kind: 'board', boardId, listId: null, createdCardIds };
  });
}

/** Append a list template (and its cards) to an existing board. */
export function instantiateListTemplate(
  db: Db,
  templateId: string,
  targetBoardId: string,
): TemplateInstantiateResult {
  return db.transaction((tx) => {
    const row = tx
      .select()
      .from(template)
      .where(and(eq(template.id, templateId), eq(template.kind, 'list')))
      .get();
    if (!row) throw new Error(`List template ${templateId} not found`);
    const data = v.parse(ikuKanbanTemplateListSchema, row.data);

    const boardExists = tx
      .select({ id: board.id })
      .from(board)
      .where(eq(board.id, targetBoardId))
      .get();
    if (!boardExists) throw new Error(`Target board ${targetBoardId} not found`);

    const after =
      tx
        .select({ p: list.position })
        .from(list)
        .where(eq(list.boardId, targetBoardId))
        .orderBy(desc(list.position))
        .limit(1)
        .get()?.p ?? null;

    const listId = newId();
    tx.insert(list)
      .values({
        id: listId,
        boardId: targetBoardId,
        name: data.list.name,
        color: data.list.color,
        position: orderKeyBetween(after, null),
        wipLimit: data.list.wipLimit,
        sortMode: data.list.sortMode,
        cardDensity: data.list.cardDensity ?? null,
        visibleCardLimit: data.list.visibleCardLimit ?? null,
      })
      .run();
    // List templates carry cards without label assignments - pass an
    // empty remap so the per-card label loop is a no-op.
    const createdCardIds = insertTemplateCards(tx, listId, data.cards, new Map());

    return { kind: 'list', boardId: targetBoardId, listId, createdCardIds };
  });
}

/** Insert a list's worth of template cards. Card positions are
 *  re-minted in template order so the new list's keys start fresh. */
function insertTemplateCards(
  tx: Db,
  listId: string,
  cards: Array<
    Omit<TemplateBoardData['lists'][number]['cards'][number], 'labelTmplIds'> & {
      labelTmplIds?: string[] | undefined;
    }
  >,
  realLabelIdByTmpl: Map<string, string>,
): string[] {
  if (cards.length === 0) return [];
  const ids: string[] = [];
  const cardKeys = orderKeysBetween(null, null, cards.length);
  cards.forEach((c, i) => {
    const cardId = newId();
    ids.push(cardId);
    insertIkuKanbanCard(tx, {
      id: cardId,
      listId,
      title: c.title,
      description: c.description,
      priority: c.priority ?? undefined,
      completed: c.completed,
      position: cardKeys[i]!,
      collapsed: c.collapsed ?? null,
      repeat: c.repeat ?? null,
      referenceLinks:
        c.referenceLinks
          ?.filter((link) => !link.bodyWeb)
          .map(({ url, title }) => ({ url, title })) ?? null,
      requirements: c.requirements ?? null,
    });

    if (c.labelTmplIds && c.labelTmplIds.length > 0) {
      const realIds = c.labelTmplIds
        .map((t) => realLabelIdByTmpl.get(t))
        .filter((x): x is string => typeof x === 'string');
      if (realIds.length > 0) {
        tx.insert(cardLabel)
          .values(
            realIds.map((labelId) => ({
              cardId,
              labelId,
              role: (
                c.primaryLabelTmplIds ?? (c.primaryLabelTmplId ? [c.primaryLabelTmplId] : [])
              ).some((id) => realLabelIdByTmpl.get(id) === labelId)
                ? ('primary' as const)
                : ('related' as const),
            })),
          )
          .run();
      }
    }

    if (c.checklists.length > 0) {
      for (const cl of c.checklists) {
        const clId = newId();
        tx.insert(checklist)
          .values({ id: clId, cardId, name: cl.name, position: cl.position })
          .run();
        if (cl.items.length > 0) {
          tx.insert(checklistItem)
            .values(
              cl.items.map((it) => ({
                id: newId(),
                checklistId: clId,
                text: it.text,
                completed: it.completed,
                position: it.position,
              })),
            )
            .run();
        }
      }
    }
  });
  return ids;
}

/** The original five template routes share the existing Product transport seam. */
export function runIkuKanbanTemplate(database: DatabaseSync, input: unknown): unknown {
  const request = v.parse(ikuKanbanTemplateRequestSchema, input);
  const db = drizzle({ client: database });
  switch (request.action) {
    case 'list':
      return listTemplates(db);
    case 'save':
      return request.kind === 'board'
        ? saveBoardTemplate(db, request.sourceId, request.name, request.bodySources)
        : saveListTemplate(db, request.sourceId, request.name, request.bodySources);
    case 'rename':
      return renameTemplate(db, request.id, request.name);
    case 'delete':
      return deleteTemplate(db, request.id);
    case 'instantiate':
      return db.transaction((tx) => {
        const target = tx as unknown as typeof db;
        const result =
          request.request.kind === 'board'
            ? instantiateBoardTemplate(target, request.request.templateId)
            : instantiateListTemplate(
                target,
                request.request.templateId,
                request.request.targetBoardId,
              );
        if (request.prepareBodies)
          for (const id of result.createdCardIds ?? []) prepareKanbanBodyCreation(target, id);
        return result;
      });
  }
}
