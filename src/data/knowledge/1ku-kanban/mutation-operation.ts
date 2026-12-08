/** Adopted complete source mechanism: Kanbini 121a4b8; docs/licenses/1ku-kanban-MIT.txt. */
import { and, desc, eq, inArray, isNotNull, type SQL } from 'drizzle-orm';
import { v7 as newId } from 'uuid';
import {
  generateKeyBetween as orderKeyBetween,
  generateNKeysBetween as orderKeysBetween,
} from 'fractional-indexing';
import type {
  IkuKanbanRecordedMutation as Mutation,
  IkuKanbanChange,
  IkuKanbanReadDomain,
  IkuKanbanDomainScope,
} from '@/core/1ku-kanban/mutation-contract';
import type { IkuKanbanMutationResult as MutationResult } from '@/core/1ku-kanban/kanban-contract';
import * as v from 'valibot';
import {
  isComputedListSort,
  ikuKanbanCommentProvenanceSchema,
  ikuKanbanReferenceLinksSchema,
  ikuKanbanRequirementsSchema,
  ikuKanbanRequirementNumbersSchema,
  toggleCardLabel,
} from '@/core/1ku-kanban/card-values';
import { isObsidianTagLabel, normalizeTag } from '@/core/tags/tag';
import { ensureGlobalTag, updateGlobalTag } from '../global-tag-operation';
import { insertIkuKanbanCard, nextIkuKanbanAttachmentTime } from './kanban-operation';
import type { NodeSQLiteDatabase as Db } from 'drizzle-orm/node-sqlite';
// ADR-0036 restore - applyMutation's `restore` arm delegates to the
// snapshot replayer in undo.ts. Circular-ish module shape (undo →
// crud → undo) but only for types + the applyRestore function; runtime
// import is fine since undo.ts only depends on applyMutation INSIDE
// applyMutationRecorded.
import { applyRestore, type RestorePayload } from './undo-operation';
import { addBlocker, cardTitle, removeBlocker, dependencyRefs } from './dependencies';
import { spawnNextOccurrence, unspawnNextOccurrence } from './repeat';
import { cardOrdering, parseListSortMode } from './card-read-operation';
import { clearedAttachmentCover, unlinkAttachment } from './attachment-membership';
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
  ikuKanbanProject as project,
} from '../product-schema';

// Data-access for the mutation union. Returns the affected board id so
// main can scope the change event / renderer refetch. Ordering stays
// server-authoritative: positions are minted here via fractional keys.

const now = (): number => Date.now();

function detailChange(
  detailIds: readonly string[],
  boardIds: readonly (string | null)[],
  domains: readonly IkuKanbanReadDomain[],
  related: readonly IkuKanbanDomainScope[] = [],
): IkuKanbanChange {
  return detailIds.length
    ? {
        kind: 'DOMAINS',
        scopes: [
          {
            detailIds: [...new Set(detailIds)],
            boardIds: [...new Set(boardIds.filter((id): id is string => !!id))],
            domains,
          },
          ...related,
        ],
      }
    : { kind: 'NONE', reason: 'target no longer exists' };
}
function dependencyConsumers(db: Db, id: string): readonly IkuKanbanDomainScope[] {
  const edges = dependencyRefs(db, [id]);
  const refs = [...(edges.blockedBy.get(id) ?? []), ...(edges.blocking.get(id) ?? [])];
  return refs.length
    ? [
        {
          detailIds: [...new Set(refs.map((ref) => ref.cardId))],
          boardIds: [...new Set(refs.map((ref) => ref.boardId).filter(Boolean))],
          domains: ['dependencies', 'identity'],
        },
      ]
    : [];
}

/** Resolve names once within the current board. */
export function findBoardLabel(db: Db, boardId: string, name: string, excludeId?: string) {
  if (!isObsidianTagLabel(name)) throw new Error('INVALID_TAG_NAME');
  const canonical = normalizeTag(name);
  if (!canonical) throw new Error('label name is empty');
  const matches = db
    .select({ id: label.id })
    .from(label)
    .innerJoin(tag, eq(tag.id, label.tagId))
    .where(and(eq(label.boardId, boardId), eq(tag.canonicalKey, canonical)))
    .all()
    .filter((row) => row.id !== excludeId);
  if (matches.length > 1) throw new Error('ambiguous board label');
  return matches[0]?.id;
}

/** Resolve a card-label gesture against committed data inside the caller's transaction. */
export function prepareCardLabelToggle(
  db: Db,
  m: Extract<Mutation, { type: 'card.setLabels' }>,
  fileTags?: readonly string[],
) {
  const toggle = m.toggleLabel;
  if (!toggle) throw new Error('card label toggle required');
  const boardId = cardBoardId(db, m.id);
  if (!boardId) throw new Error(`card ${m.id} not found`);
  let labelId: string;
  let create: Extract<Mutation, { type: 'label.create' }> | undefined;
  if (toggle.kind === 'existing') labelId = toggle.id;
  else {
    const existing = findBoardLabel(db, boardId, toggle.name);
    labelId = existing ?? newId();
    if (!existing)
      create = {
        type: 'label.create',
        id: labelId,
        boardId,
        name: toggle.name,
        color: toggle.color,
      };
  }
  const rows = db
    .select({ id: cardLabel.labelId, role: cardLabel.role })
    .from(cardLabel)
    .where(eq(cardLabel.cardId, m.id))
    .all();
  if (fileTags !== undefined) {
    const name =
      create?.name ??
      db
        .select({ name: tag.name })
        .from(label)
        .innerJoin(tag, eq(tag.id, label.tagId))
        .where(and(eq(label.id, labelId), eq(label.boardId, boardId)))
        .get()?.name;
    if (!name) throw new Error('KANBAN_LABEL_NOT_IN_BOARD');
    const before = fileTags.some((value) => normalizeTag(value) === normalizeTag(name));
    const primary = rows.some((row) => row.id === labelId && row.role === 'primary');
    if (toggle.role === 'related' && before && primary)
      throw new Error('primary label cannot also be related');
    const after = toggle.present ?? !(toggle.role === 'primary' ? before && primary : before);
    const labelIds = rows.filter((row) => row.id !== labelId).map((row) => row.id);
    const primaryLabelIds = rows
      .filter((row) => row.id !== labelId && row.role === 'primary')
      .map((row) => row.id);
    if (after) labelIds.push(labelId);
    if (after && toggle.role === 'primary') primaryLabelIds.push(labelId);
    return {
      create,
      command: { type: 'card.setLabels' as const, id: m.id, labelIds, primaryLabelIds },
      change: { name, before, after },
    };
  }
  const next = toggleCardLabel(
    {
      labelIds: rows.map((row) => row.id),
      primaryLabelIds: rows.filter((row) => row.role === 'primary').map((row) => row.id),
    },
    labelId,
    toggle.role,
  );
  if (!next) throw new Error('primary label cannot also be related');
  return { create, command: { type: 'card.setLabels' as const, id: m.id, ...next } };
}

function validateCommentProvenance(author: string | null, provenance: unknown): void {
  if (
    provenance != null &&
    (author !== null || !v.safeParse(ikuKanbanCommentProvenanceSchema, provenance).success)
  ) {
    throw new Error(
      'AI-transcribed user comments require a user author and a non-empty original source',
    );
  }
}

/** Append one row to the activity log. No-op without a boardId, so the
 *  feed never holds dangling cross-board events. Safe to call inside a
 *  transaction (uses the passed `db`, which can be a tx). */
export function logActivity(
  db: Db,
  params: {
    boardId: string | null;
    cardId: string | null;
    type: string;
    data?: Record<string, unknown> | null;
  },
): void {
  if (!params.boardId) return;
  db.insert(activity)
    .values({
      id: newId(),
      boardId: params.boardId,
      cardId: params.cardId,
      type: params.type,
      data: params.data ?? null,
      createdAt: now(),
    })
    .run();
}

/** Immutable activity reference; current file facts continue to belong to Item/Source. */
export function attachmentActivityData(
  value: Pick<
    import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata,
    'id' | 'filename' | 'itemId' | 'sourceId' | 'relativeScopeKey'
  >,
) {
  return {
    filename: value.filename,
    attachmentId: value.id,
    itemId: value.itemId ?? null,
    sourceId: value.sourceId ?? null,
    relativeScopeKey: value.relativeScopeKey ?? null,
  };
}

/** Coalesce window for a continuous description-editing session. The
 *  card-detail editor live-saves the description every ~500ms while you
 *  type (crash safety), so a single edit fires many card.update
 *  mutations. Logging one 'description' activity per save would spam the
 *  card's history with entries for an unfinished edit. */
const DESCRIPTION_ACTIVITY_COALESCE_MS = 5 * 60 * 1000;

/** Log a description edit, coalescing a continuous writing session into
 *  ONE feed entry: if the card's most recent activity is already a
 *  description edit within the window, bump its timestamp instead of
 *  inserting a new row. A description edit after some OTHER activity (the
 *  most recent isn't a description), or after the window has lapsed,
 *  still logs a fresh entry. The lookup tiebreaks createdAt with the
 *  UUIDv7 id (monotonic in-process) so it's deterministic even when
 *  saves land in the same millisecond. */
function logDescriptionActivity(db: Db, boardId: string | null, cardId: string): void {
  if (!boardId) return;
  const last = db
    .select({
      id: activity.id,
      type: activity.type,
      createdAt: activity.createdAt,
    })
    .from(activity)
    .where(eq(activity.cardId, cardId))
    .orderBy(desc(activity.createdAt), desc(activity.id))
    .limit(1)
    .get();
  const ts = now();
  if (
    last &&
    last.type === 'description' &&
    ts - last.createdAt < DESCRIPTION_ACTIVITY_COALESCE_MS
  ) {
    db.update(activity).set({ createdAt: ts }).where(eq(activity.id, last.id)).run();
    return;
  }
  logActivity(db, { boardId, cardId, type: 'description' });
}

/** Append position: a key after the last sibling (by position). */
/** Resolve the projectId for a hidden-projects `board.create` (M4-G):
 *  reuse the lone existing project; if none exist, create a "Default"
 *  one. Idempotent. The renderer never invents projectIds. */
export function ensureDefaultProjectId(db: Db): string {
  const existing = db.select({ id: project.id }).from(project).limit(1).get();
  if (existing) return existing.id;
  const id = newId();
  db.insert(project).values({ id, name: 'Default' }).run();
  return id;
}

function appendListKey(db: Db, boardId: string): string {
  const last = db
    .select({ p: list.position })
    .from(list)
    .where(eq(list.boardId, boardId))
    .orderBy(desc(list.position))
    .limit(1)
    .get();
  return orderKeyBetween(last?.p ?? null, null);
}

export function appendCardKey(db: Db, listId: string): string {
  const last = db
    .select({ p: card.position })
    .from(card)
    .where(eq(card.listId, listId))
    .orderBy(desc(card.position))
    .limit(1)
    .get();
  return orderKeyBetween(last?.p ?? null, null);
}

export function listBoardId(db: Db, listId: string): string | null {
  return db.select({ b: list.boardId }).from(list).where(eq(list.id, listId)).get()?.b ?? null;
}

export function cardBoardId(db: Db, cardId: string): string | null {
  const c = db.select({ listId: card.listId }).from(card).where(eq(card.id, cardId)).get();
  return c?.listId ? listBoardId(db, c.listId) : null;
}

/** Removing a task placement must not remove the surviving public file's details. */
function detachFileDetails(db: Db, scope: SQL) {
  const ids = db
    .select({ id: card.id })
    .from(card)
    .where(and(scope, isNotNull(card.bodyFileItemId)));
  db.update(activity).set({ boardId: null }).where(inArray(activity.cardId, ids)).run();
  db.update(card).set({ listId: null }).where(inArray(card.id, ids)).run();
}

/** Display-only fields: changing how a card or list is DRAWN isn't an
 *  edit, so a patch made only of these leaves `updatedAt` alone (it
 *  feeds search tiebreaks and the archived-items "recently touched"
 *  order). They're also excluded from the undo log - see inverseBefore. */
const CARD_VIEW_FIELDS: ReadonlySet<string> = new Set(['collapsed']);
const LIST_VIEW_FIELDS: ReadonlySet<string> = new Set(['cardDensity', 'visibleCardLimit']);

function isViewOnlyPatch(patch: Record<string, unknown>, viewFields: ReadonlySet<string>): boolean {
  const keys = Object.keys(patch);
  return keys.length > 0 && keys.every((k) => viewFields.has(k));
}

/** Apply a validated mutation; returns the affected entity + board. */
function validateRequirementNumbers(db: Db, cardId: string, raw: number[] | undefined): void {
  if (raw === undefined) return;
  const numbers = v.parse(ikuKanbanRequirementNumbersSchema, raw);
  const current = db
    .select({ requirements: card.requirements })
    .from(card)
    .where(eq(card.id, cardId))
    .get();
  if (!current) throw new Error('card not found');
  const known = new Set((current.requirements ?? []).map((r) => r.number));
  if (numbers.some((n) => !known.has(n))) throw new Error('Unknown requirement on this card');
}

export function applyMutation(db: Db, m: Mutation): MutationResult {
  switch (m.type) {
    case 'project.create': {
      const id = newId();
      db.insert(project)
        .values({ id, name: m.name, description: m.description, color: m.color })
        .run();
      return { id, boardId: null };
    }
    case 'project.update': {
      db.update(project)
        .set({ ...m.patch, updatedAt: now() })
        .where(eq(project.id, m.id))
        .run();
      return { id: m.id, boardId: null };
    }
    case 'project.delete': {
      detachFileDetails(
        db,
        inArray(
          card.listId,
          db
            .select({ id: list.id })
            .from(list)
            .innerJoin(board, eq(board.id, list.boardId))
            .where(eq(board.projectId, m.id)),
        ),
      );
      db.delete(project).where(eq(project.id, m.id)).run();
      return { id: m.id, boardId: null };
    }

    case 'board.create': {
      // ADR-0036 - `m.id` may be supplied by the undo recorder when
      // redoing a previously-applied forward, so the recreated board
      // keeps the original id and downstream undo entries that
      // reference it still resolve.
      const id = m.id ?? newId();
      const projectId = m.projectId ?? ensureDefaultProjectId(db);
      const position = orderKeyBetween(
        db
          .select({ p: board.position })
          .from(board)
          .where(eq(board.projectId, projectId))
          .orderBy(desc(board.position))
          .limit(1)
          .get()?.p ?? null,
        null,
      );
      db.insert(board)
        .values({
          id,
          projectId,
          name: m.name,
          description: m.description,
          bodyFolder: m.bodyFolder,
          position,
        })
        .run();
      return { id, boardId: id };
    }
    case 'board.update': {
      db.update(board)
        .set({ ...m.patch, updatedAt: now() })
        .where(eq(board.id, m.id))
        .run();
      return { id: m.id, boardId: m.id };
    }
    case 'board.delete': {
      if (
        db
          .select({ id: card.id })
          .from(card)
          .innerJoin(list, eq(card.listId, list.id))
          .where(and(eq(list.boardId, m.id), isNotNull(card.bodyPath)))
          .limit(1)
          .get()
      )
        throw new Error('KANBAN_DELETE_ASSOCIATED_CARDS_FIRST');
      detachFileDetails(
        db,
        inArray(card.listId, db.select({ id: list.id }).from(list).where(eq(list.boardId, m.id))),
      );
      db.delete(board).where(eq(board.id, m.id)).run();
      return { id: m.id, boardId: m.id };
    }
    case 'board.move': {
      // Mirror card.move: read the two neighbour positions in a tx,
      // mint a fractional key between them, write. The renderer
      // guarantees beforeId/afterId are siblings of `id`'s project,
      // so we don't re-validate the project edge here.
      return db.transaction((tx) => {
        const projectIdRow = tx
          .select({ p: board.projectId, pinned: board.pinned })
          .from(board)
          .where(eq(board.id, m.id))
          .get();
        if (!projectIdRow) return { id: m.id, boardId: m.id };
        const keyOf = (id: string | null | undefined): string | null =>
          id
            ? (tx
                .select({ p: board.position })
                .from(board)
                .where(
                  and(
                    eq(board.id, id),
                    eq(board.projectId, projectIdRow.p),
                    eq(board.pinned, projectIdRow.pinned),
                  ),
                )
                .get()?.p ?? null)
            : null;
        if (
          (m.beforeId && (m.beforeId === m.id || keyOf(m.beforeId) === null)) ||
          (m.afterId && (m.afterId === m.id || keyOf(m.afterId) === null))
        )
          throw new Error('IKU_KANBAN_BOARD_MOVE_NEIGHBOR_INVALID');
        const position = orderKeyBetween(keyOf(m.beforeId), keyOf(m.afterId));
        tx.update(board).set({ position, updatedAt: now() }).where(eq(board.id, m.id)).run();
        return { id: m.id, boardId: m.id };
      });
    }
    case 'board.duplicate': {
      return db.transaction((tx) => {
        const src = tx.select().from(board).where(eq(board.id, m.id)).get();
        if (!src) return { id: m.id, boardId: null };
        // Honour a caller-supplied id so a redo recreates the SAME
        // duplicate board (ADR-0036 - the undo recorder backfills it).
        const duplicatedBoardId = m.newId ?? newId();
        // Append to the end of the project's boards. We could slot
        // the duplicate right after the original, but the home
        // picker lets the user reorder freely and end-append keeps
        // this path identical to board.create.
        const after =
          tx
            .select({ p: board.position })
            .from(board)
            .where(eq(board.projectId, src.projectId))
            .orderBy(desc(board.position))
            .limit(1)
            .get()?.p ?? null;
        // Carry color / gradient backgrounds across; drop image
        // backgrounds since the underlying file lives under the
        // source board's folder and we don't want a duplicate
        // pointing at a path that vanishes when the source goes.
        // (Renderer parses background defensively, so a bad pointer
        // would silently no-op anyway - this just keeps the duplicate
        // tidy.)
        const srcBg = src.background as { kind: 'color' | 'gradient' | 'image' } | null;
        const carriedBg = srcBg && srcBg.kind !== 'image' ? src.background : null;
        tx.insert(board)
          .values({
            id: duplicatedBoardId,
            projectId: src.projectId,
            name: `${src.name} (copy)`,
            description: src.description,
            bodyFolder: src.bodyFolder,
            color: src.color,
            background: carriedBg,
            // Carry the swimlane grouping like the other view-ish
            // settings (color / gradient) - a duplicate of a
            // priority-grouped board should open priority-grouped.
            swimlaneMode: src.swimlaneMode,
            position: orderKeyBetween(after, null),
            archived: false,
            pinned: false,
          })
          .run();

        // Clone lists (with same names/colors/positions) under the
        // new board. List ids change; nothing else points at them
        // yet because we're not cloning cards.
        const srcLists = tx.select().from(list).where(eq(list.boardId, src.id)).all();
        for (const l of srcLists) {
          tx.insert(list)
            .values({
              id: newId(),
              boardId: duplicatedBoardId,
              name: l.name,
              color: l.color,
              position: l.position,
              closed: l.closed,
            })
            .run();
        }

        // Clone labels (board-scoped). New ids - cards on the source
        // board still reference the originals.
        const srcLabels = tx.select().from(label).where(eq(label.boardId, src.id)).all();
        for (const lb of srcLabels) {
          tx.insert(label)
            .values({
              id: newId(),
              boardId: duplicatedBoardId,
              tagId: lb.tagId,
            })
            .run();
        }

        return { id: duplicatedBoardId, boardId: duplicatedBoardId };
      });
    }

    case 'list.create': {
      const id = m.id ?? newId();
      db.insert(list)
        .values({
          id,
          boardId: m.boardId,
          name: m.name,
          color: m.color,
          position: appendListKey(db, m.boardId),
        })
        .run();
      return { id, boardId: m.boardId };
    }
    case 'list.update': {
      const boardId = listBoardId(db, m.id);
      // ADR-0032 sortMode snapshot: when a sorted list goes back to
      // manual, the cards on screen are in the previous mode's computed
      // order - write those positions as fresh fractional keys so the
      // manual order matches what the user just saw. Uses the same
      // cardOrdering as the read side, so freezing works for every mode
      // (priority, due, title, ...), not just created. Atomic with the
      // column update so a crash mid-flip can't desync them.
      if ('sortMode' in m.patch && m.patch.sortMode === null) {
        const prev = db
          .select({ sortMode: list.sortMode })
          .from(list)
          .where(eq(list.id, m.id))
          .get();
        if (
          prev &&
          prev.sortMode !== m.patch.sortMode &&
          isComputedListSort(parseListSortMode(prev.sortMode))
        ) {
          db.transaction((tx) => {
            const ordered = tx
              .select({ id: card.id })
              .from(card)
              .where(eq(card.listId, m.id))
              .orderBy(...cardOrdering(parseListSortMode(prev.sortMode)))
              .all();
            const keys = orderKeysBetween(null, null, ordered.length);
            ordered.forEach((c, i) => {
              tx.update(card).set({ position: keys[i]! }).where(eq(card.id, c.id)).run();
            });
            tx.update(list)
              .set({ ...m.patch, updatedAt: now() })
              .where(eq(list.id, m.id))
              .run();
          });
          return { id: m.id, boardId };
        }
      }
      db.update(list)
        .set(
          isViewOnlyPatch(m.patch, LIST_VIEW_FIELDS)
            ? { ...m.patch }
            : { ...m.patch, updatedAt: now() },
        )
        .where(eq(list.id, m.id))
        .run();
      return { id: m.id, boardId };
    }
    case 'list.delete': {
      if (
        db
          .select({ id: card.id })
          .from(card)
          .where(and(eq(card.listId, m.id), isNotNull(card.bodyPath)))
          .limit(1)
          .get()
      )
        throw new Error('KANBAN_DELETE_ASSOCIATED_CARDS_FIRST');
      const boardId = listBoardId(db, m.id);
      detachFileDetails(db, eq(card.listId, m.id));
      db.delete(list).where(eq(list.id, m.id)).run();
      return { id: m.id, boardId };
    }
    case 'list.move': {
      // Mirror board.move: read the two neighbour positions in a tx,
      // mint a fractional key between them, write. The renderer
      // reorders the visible lists, so beforeId/afterId are guaranteed
      // siblings on this list's board - we scope the neighbour lookup
      // to that board so a stray id from another board can't shift the
      // computed key.
      return db.transaction((tx) => {
        const boardIdRow = tx.select({ b: list.boardId }).from(list).where(eq(list.id, m.id)).get();
        if (!boardIdRow) return { id: m.id, boardId: null };
        const keyOf = (id: string | null | undefined): string | null =>
          id
            ? (tx
                .select({ p: list.position })
                .from(list)
                .where(and(eq(list.id, id), eq(list.boardId, boardIdRow.b)))
                .get()?.p ?? null)
            : null;
        const position = orderKeyBetween(keyOf(m.beforeId), keyOf(m.afterId));
        tx.update(list).set({ position, updatedAt: now() }).where(eq(list.id, m.id)).run();
        return { id: m.id, boardId: boardIdRow.b };
      });
    }

    case 'card.create': {
      const id = m.id ?? newId();
      const boardId = listBoardId(db, m.listId);
      if (boardId === null) throw new Error('IKU_KANBAN_LIST_NOT_FOUND');
      insertIkuKanbanCard(db, {
        id,
        // Undefined -> the column is omitted and the DB trigger hands
        // out the next number; a redo passes the original one back.
        number: m.number,
        listId: m.listId,
        title: m.title,
        position: appendCardKey(db, m.listId),
        // ADR-0037 slice 2: optional starting priority so the
        // renderer can create a card directly into a swimlane.
        // Drizzle skips undefined → the column's default (null)
        // applies for the common unprioritised case.
        priority: m.priority ?? undefined,
      });
      logActivity(db, {
        boardId,
        cardId: id,
        type: 'created',
        data: { title: m.title },
      });
      return { id, boardId };
    }
    case 'card.update': {
      const boardId = cardBoardId(db, m.id);
      if (m.patch.coverAttachmentId !== undefined) {
        if (m.patch.coverClearedAt === undefined)
          m.patch.coverClearedAt = m.patch.coverAttachmentId === null ? now() : null;
        if (m.patch.coverAttachmentId !== null) m.patch.collapsed = false;
      }
      if (m.patch.referenceLinks !== undefined)
        m.patch.referenceLinks = v.parse(ikuKanbanReferenceLinksSchema, m.patch.referenceLinks);
      const current = db.select().from(card).where(eq(card.id, m.id)).get();
      if (m.patch.referenceLinks !== undefined) {
        let addedAt = nextIkuKanbanAttachmentTime(db, m.id);
        m.patch.referenceLinks = m.patch.referenceLinks.map((link) => ({
          ...link,
          createdAt:
            current?.referenceLinks?.find((old) => old.url === link.url)?.createdAt ??
            link.createdAt ??
            addedAt++,
        }));
      }
      if (current?.bodyPath && m.patch.description !== undefined)
        throw new Error('KANBAN_BODY_IS_VAULT_FILE');
      if (
        !current ||
        Object.entries(m.patch).every(
          ([key, value]) =>
            value === undefined ||
            JSON.stringify(current[key as keyof typeof current]) === JSON.stringify(value),
        )
      ) {
        return {
          id: m.id,
          boardId,
          changes: { kind: 'NONE', reason: 'card patch has no changes' },
        };
      }
      if (m.patch.requirements !== undefined) {
        const next = v.parse(ikuKanbanRequirementsSchema, m.patch.requirements);
        const previous = current.requirements ?? [];
        // Numbers are durable identities, like delivery batches; never reclaim them on undo.
        if (previous.some((r) => !next.some((n) => n.number === r.number && n.title === r.title))) {
          throw new Error('Preserve existing requirements unchanged; append new numbers only');
        }
        let last = previous.reduce((n, r) => Math.max(n, r.number), 0);
        for (const r of next.filter((n) => !previous.some((p) => p.number === n.number))) {
          if (r.number !== ++last) throw new Error('Append the next requirement number');
        }
        m.patch.requirements = next;
      }
      // Guard the cover pointer: a non-null coverAttachmentId must
      // reference an attachment that belongs to THIS card. Otherwise an
      // MCP / control-channel caller (or a malformed renderer call)
      // could point a card's cover at another card's attachment - or a
      // non-existent id - surfacing a foreign image as the cover.
      // Clearing the cover (null) is always allowed. Restore bypasses
      // this (it writes coverAttachmentId directly, trusted).
      if (m.patch.coverAttachmentId != null) {
        const att = db
          .select({ cardId: attachment.cardId })
          .from(attachment)
          .where(eq(attachment.id, m.patch.coverAttachmentId))
          .get();
        if (!att || att.cardId !== m.id) {
          throw new Error(
            `coverAttachmentId ${m.patch.coverAttachmentId} does not belong to card ${m.id}`,
          );
        }
      }
      db.update(card)
        .set(
          isViewOnlyPatch(m.patch, CARD_VIEW_FIELDS)
            ? { ...m.patch }
            : { ...m.patch, updatedAt: now() },
        )
        .where(eq(card.id, m.id))
        .run();
      // One activity row per field changed - keeps the feed terse and
      // makes each event independently filterable by `type`.
      if (m.patch.title !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: 'renamed',
          data: { to: m.patch.title },
        });
      }
      if (m.patch.completed !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.completed ? 'completed' : 'reopened',
        });
      }
      if (m.patch.dueAt !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.dueAt === null ? 'due-cleared' : 'due-set',
          data: m.patch.dueAt === null ? null : { dueAt: m.patch.dueAt },
        });
      }
      if (m.patch.description !== undefined) {
        logDescriptionActivity(db, boardId, m.id);
      }
      if (m.patch.referenceLinks !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: 'reference-links',
          data: { count: m.patch.referenceLinks.length },
        });
      }
      if (m.patch.coverAttachmentId !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.coverAttachmentId === null ? 'cover-cleared' : 'cover-set',
        });
      }
      if (m.patch.priority !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.priority === null ? 'priority-cleared' : 'priority-set',
          data: m.patch.priority === null ? null : { priority: m.patch.priority },
        });
      }
      if (m.patch.archived !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.archived ? 'archived' : 'unarchived',
        });
      }
      if (m.patch.repeat !== undefined) {
        logActivity(db, {
          boardId,
          cardId: m.id,
          type: m.patch.repeat === null ? 'repeat-cleared' : 'repeat-set',
          data: m.patch.repeat === null ? null : { repeat: m.patch.repeat },
        });
      }
      const domains: IkuKanbanReadDomain[] = ['identity'];
      if (
        [
          'title',
          'completed',
          'dueAt',
          'description',
          'referenceLinks',
          'coverAttachmentId',
          'priority',
          'archived',
          'repeat',
        ].some((field) => Object.hasOwn(m.patch, field))
      )
        domains.push('activity');
      if (m.patch.referenceLinks !== undefined) domains.push('attachments');
      return {
        id: m.id,
        boardId,
        changes: detailChange(
          [m.id],
          [boardId],
          domains,
          ['title', 'completed', 'archived'].some((field) => Object.hasOwn(m.patch, field))
            ? dependencyConsumers(db, m.id)
            : [],
        ),
      };
    }
    case 'card.spawnNext':
      return db.transaction((tx) =>
        spawnNextOccurrence(tx as unknown as Db, m.id, m.copyId, m.toListId, {
          ...(m.copyNumber === undefined ? {} : { copyNumber: m.copyNumber }),
          ...(m.description === undefined ? {} : { description: m.description }),
        }),
      );
    case 'card.unspawnNext':
      if (db.select({ path: card.bodyPath }).from(card).where(eq(card.id, m.copyId)).get()?.path)
        throw new Error('下次任务已关联本地笔记，请先明确删除或归档该任务。');
      return db.transaction((tx) =>
        unspawnNextOccurrence(tx as unknown as Db, m.id, m.copyId, m.repeat),
      );
    case 'card.delete': {
      const current = db.select().from(card).where(eq(card.id, m.id)).get();
      if (!current)
        return {
          id: m.id,
          boardId: null,
          changes: { kind: 'NONE', reason: 'card no longer exists' },
        };
      if (current && !current.listId) throw new Error('KANBAN_TASK_REQUIRED');
      if (
        db.select({ path: card.bodyPath }).from(card).where(eq(card.id, m.id)).get()?.path &&
        !m.deleteFilesConfirmed
      )
        throw new Error('KANBAN_LOCAL_FILE_DELETE_CONFIRMATION_REQUIRED');
      const boardId = cardBoardId(db, m.id);
      const related = dependencyConsumers(db, m.id);
      if (current?.bodyFileItemId) {
        detachFileDetails(db, eq(card.id, m.id));
        return {
          id: m.id,
          boardId,
          changes: detailChange([m.id], [boardId], ['identity'], related),
        };
      }
      db.delete(card).where(eq(card.id, m.id)).run();
      // Don't log: the cardId FK cascades to `set null`, so a
      // 'deleted' row would dangle on the board scope only - and the
      // card-detail UI for this card is gone anyway.
      return {
        id: m.id,
        boardId,
        changes: detailChange(
          [m.id],
          [boardId],
          [
            'identity',
            'comments',
            'checklists',
            'dependencies',
            'attachments',
            'activity',
            'media',
          ],
          related,
        ),
      };
    }
    case 'card.move': {
      return db.transaction((tx) => {
        // Capture the source list + current completion BEFORE the
        // move so the on-enter rule (ADR-0041) can decide whether
        // this is a cross-list arrival and whether the rule would
        // actually flip anything.
        const before = tx
          .select({ listId: card.listId, completed: card.completed })
          .from(card)
          .where(eq(card.id, m.id))
          .get();
        // No such card (stale MCP id, raced delete): bail before the
        // activity insert - the UPDATE below would no-op anyway, but
        // logActivity used to fire regardless, writing a phantom
        // 'moved' row into the target board's feed.
        if (!before?.listId) return { id: m.id, boardId: null };
        const sourceListId = before.listId;
        const sourceBoardId = listBoardId(tx as unknown as Db, sourceListId);
        const wasCompleted = before.completed;
        // A genuine cross-list arrival (an in-list reorder doesn't count
        // as "entering" the list). Drives both the listAddedAt stamp and
        // the ADR-0041 on-enter rule below.
        const crossedList = sourceListId !== m.toListId;

        // Target-list metadata, read up front: a computed-sort list (ADR-0032)
        // ignores manual order - the read view re-sorts by sort_mode, and
        // its stored fractional keys are in a DIFFERENT order than what's
        // shown. So the dropped before/after (taken from the visible
        // order) can be two keys in reverse fractional order, which makes
        // orderKeyBetween throw - exactly the "drop into the middle of a
        // sorted list does nothing" bug (the renderer's card.move rejects
        // and snaps the card back). For a sorted target we append a valid
        // key and let the ORDER BY resolve the real slot on the next read;
        // manual lists honour requested neighbours.
        const toListRow = tx
          .select({
            name: list.name,
            onEnter: list.onEnter,
            sortMode: list.sortMode,
          })
          .from(list)
          .where(eq(list.id, m.toListId))
          .get();
        const keyOf = (cardId: string | null | undefined): string | null =>
          cardId
            ? (tx
                .select({ p: card.position })
                .from(card)
                .where(and(eq(card.id, cardId), eq(card.listId, m.toListId)))
                .get()?.p ?? null)
            : null;
        const position = isComputedListSort(parseListSortMode(toListRow?.sortMode ?? null))
          ? appendCardKey(tx as unknown as Db, m.toListId)
          : orderKeyBetween(keyOf(m.beforeId), keyOf(m.afterId));
        tx.update(card)
          .set({
            listId: m.toListId,
            position,
            // Stamp "added to this list" only on a real cross-list move.
            // undo passes the prior value (m.listAddedAt) to restore it;
            // a normal move omits it and stamps now().
            ...(crossedList ? { listAddedAt: m.listAddedAt ?? now() } : {}),
            updatedAt: now(),
          })
          .where(eq(card.id, m.id))
          .run();
        const boardId = listBoardId(tx as unknown as Db, m.toListId);
        logActivity(tx as unknown as Db, {
          boardId,
          cardId: m.id,
          type: 'moved',
          data: {
            toListId: m.toListId,
            toListName: toListRow?.name ?? null,
          },
        });

        // ADR-0041 on-enter rule. Fires only on a genuine cross-list
        // arrival (in-list reorder doesn't count as "entering"), and
        // only when the rule would change something - re-running
        // complete-on-enter against an already-completed card is a
        // no-op + skips the activity row. Same tx as the move, so
        // either both happen or neither does. The `onEnter` column
        // is JSON-mode (drizzle already parsed) - soft-narrow the
        // shape here so unknown kinds (older builds, future shapes)
        // silently skip the rule rather than throw.
        if (crossedList && toListRow?.onEnter) {
          const raw = toListRow.onEnter as { kind?: unknown };
          const kind = raw.kind === 'complete' || raw.kind === 'uncomplete' ? raw.kind : null;
          if (kind) {
            const shouldComplete = kind === 'complete';
            if (wasCompleted !== shouldComplete) {
              tx.update(card)
                .set({ completed: shouldComplete, updatedAt: now() })
                .where(eq(card.id, m.id))
                .run();
              logActivity(tx as unknown as Db, {
                boardId,
                cardId: m.id,
                type: shouldComplete ? 'rule-completed' : 'rule-uncompleted',
                data: {
                  toListId: m.toListId,
                  toListName: toListRow.name ?? null,
                },
              });
            }
          }
        }
        return {
          id: m.id,
          boardId,
          changes: detailChange(
            [m.id],
            [sourceBoardId, boardId],
            ['identity', 'dependencies', 'activity'],
            dependencyConsumers(tx as unknown as Db, m.id),
          ),
        };
      });
    }
    case 'card.addBlocker':
    case 'card.removeBlocker': {
      const boardId = cardBoardId(db, m.id);
      const adding = m.type === 'card.addBlocker';
      return db.transaction((tx) => {
        const txDb = tx as unknown as Db;
        const changed = adding
          ? addBlocker(txDb, m.id, m.blockerId)
          : removeBlocker(txDb, m.id, m.blockerId);
        // Logged on the WAITING card only: the blocker's detail already
        // lists what it's holding up, and one row per link keeps the
        // feeds quiet.
        if (changed) {
          logActivity(txDb, {
            boardId,
            cardId: m.id,
            type: adding ? 'blocker-added' : 'blocker-removed',
            data: {
              blockerId: m.blockerId,
              blockerTitle: cardTitle(txDb, m.blockerId),
            },
          });
        }
        const otherBoardId = cardBoardId(txDb, m.blockerId);
        return {
          id: m.id,
          boardId,
          changes: changed
            ? {
                kind: 'DOMAINS',
                scopes: [
                  {
                    detailIds: [m.id, m.blockerId],
                    boardIds: [
                      ...new Set([boardId, otherBoardId].filter((id): id is string => !!id)),
                    ],
                    domains: ['dependencies', 'identity'],
                  },
                  { detailIds: [m.id], boardIds: boardId ? [boardId] : [], domains: ['activity'] },
                ],
              }
            : { kind: 'NONE', reason: 'dependency unchanged' },
        };
      });
    }
    case 'card.setLabels': {
      if (m.toggleLabel || m.replaceLabel)
        throw new Error('card label edit requires a recorded mutation');
      const boardId = cardBoardId(db, m.id);
      return db.transaction((tx) => {
        const oldLabels = tx
          .select({ id: cardLabel.labelId, role: cardLabel.role })
          .from(cardLabel)
          .where(eq(cardLabel.cardId, m.id))
          .all();
        const oldPrimary = oldLabels.filter((r) => r.role === 'primary').map((r) => r.id);
        const newIds = [...new Set(m.labelIds)];
        const primaryLabelIds = [
          ...new Set(
            m.primaryLabelIds ??
              (m.primaryLabelId !== undefined
                ? m.primaryLabelId === null
                  ? []
                  : [m.primaryLabelId]
                : oldPrimary.length
                  ? oldPrimary.filter((id) => newIds.includes(id))
                  : newIds.length === 1
                    ? newIds
                    : []),
          ),
        ];
        if (primaryLabelIds.some((id) => !newIds.includes(id)))
          throw new Error('primary labels must be in the card label set');
        if (m.primaryLabelIds !== undefined && m.primaryLabelId !== undefined)
          throw new Error('provide only one primary label format');
        // Labels are board-scoped. Same guard shape as the cover pointer
        // in card.update: the renderer only ever offers the card's own
        // board's labels, but an MCP / control-channel caller can send
        // any id - and a label from ANOTHER board would be stored,
        // never render (chips resolve against the card's board), and
        // leak a cross-board reference into exports. Reject unknown and
        // foreign ids up front, before anything is written.
        if (m.labelIds.length > 0) {
          if (boardId === null) throw new Error(`card ${m.id} not found`);
          const owned = tx
            .select({ id: label.id, boardId: label.boardId, name: tag.name })
            .from(label)
            .innerJoin(tag, eq(tag.id, label.tagId))
            .where(inArray(label.id, m.labelIds))
            .all();
          const ownerById = new Map(owned.map((r) => [r.id, r]));
          for (const id of m.labelIds) {
            const owner = ownerById.get(id);
            if (owner === undefined) throw new Error(`label ${id} not found`);
            if (owner.boardId !== boardId) {
              throw new Error(`label ${id} belongs to a different board than card ${m.id}`);
            }
            if (!isObsidianTagLabel(owner.name)) throw new Error('INVALID_TAG_NAME');
          }
        }
        const oldIds = oldLabels.map((r) => r.id);
        const addedIds = newIds.filter((id) => !oldIds.includes(id));
        const removedIds = oldIds.filter((id) => !newIds.includes(id));

        tx.delete(cardLabel).where(eq(cardLabel.cardId, m.id)).run();
        if (newIds.length > 0) {
          tx.insert(cardLabel)
            .values(
              newIds.map((labelId) => ({
                cardId: m.id,
                labelId,
                role: primaryLabelIds.includes(labelId)
                  ? ('primary' as const)
                  : ('related' as const),
              })),
            )
            .run();
        }

        if (
          addedIds.length > 0 ||
          removedIds.length > 0 ||
          oldPrimary.length !== primaryLabelIds.length ||
          oldPrimary.some((id) => !primaryLabelIds.includes(id))
        ) {
          // Resolve names so the renderer can show them without an
          // extra lookup. A removed label may still exist (we don't
          // delete labels here, just associations).
          const touched = [...addedIds, ...removedIds];
          const rows =
            touched.length > 0
              ? tx
                  .select({ id: label.id, name: tag.name })
                  .from(label)
                  .innerJoin(tag, eq(tag.id, label.tagId))
                  .where(inArray(label.id, touched))
                  .all()
              : [];
          const nameById = new Map(rows.map((r) => [r.id, r.name]));
          logActivity(tx as unknown as Db, {
            boardId,
            cardId: m.id,
            type: 'labels',
            data: {
              added: addedIds.map((id) => ({ id, name: nameById.get(id) ?? id })),
              removed: removedIds.map((id) => ({
                id,
                name: nameById.get(id) ?? id,
              })),
            },
          });
        }
        return {
          id: m.id,
          boardId,
          changes: detailChange([m.id], [boardId], ['identity', 'properties', 'activity']),
        };
      });
    }

    case 'label.create': {
      if (!isObsidianTagLabel(m.name)) throw new Error('INVALID_TAG_NAME');
      const id = m.id ?? newId();
      const global = ensureGlobalTag(db, m.name, m.color);
      db.insert(label)
        .values({
          id,
          boardId: m.boardId,
          tagId: global.id,
        })
        .run();
      return { id, boardId: m.boardId };
    }
    case 'label.update': {
      const existing = db
        .select({ boardId: label.boardId, tagId: label.tagId })
        .from(label)
        .where(eq(label.id, m.id))
        .get();
      const boardId = existing?.boardId ?? null;
      if (!existing) return { id: m.id, boardId };
      updateGlobalTag(db, existing.tagId, m.patch);
      return { id: m.id, boardId };
    }
    case 'label.delete': {
      const boardId =
        db.select({ b: label.boardId }).from(label).where(eq(label.id, m.id)).get()?.b ?? null;
      db.delete(label).where(eq(label.id, m.id)).run();
      return { id: m.id, boardId };
    }

    // checklist (card-scoped) - boardId resolved via card → list → board.
    case 'checklist.create': {
      const id = m.id ?? newId();
      const boardId = cardBoardId(db, m.cardId);
      const lastKey =
        db
          .select({ p: checklist.position })
          .from(checklist)
          .where(eq(checklist.cardId, m.cardId))
          .orderBy(desc(checklist.position))
          .limit(1)
          .get()?.p ?? null;
      db.insert(checklist)
        .values({
          id,
          cardId: m.cardId,
          name: m.name,
          updatedAt: now(),
          position: orderKeyBetween(lastKey, null),
        })
        .run();
      logActivity(db, {
        boardId,
        cardId: m.cardId,
        type: 'checklist-added',
        data: { checklistId: id, name: m.name },
      });
      return {
        id,
        boardId,
        changes: detailChange([m.cardId], [boardId], ['checklists', 'activity', 'identity']),
      };
    }
    case 'checklist.update': {
      const row = db
        .select({ cardId: checklist.cardId })
        .from(checklist)
        .where(eq(checklist.id, m.id))
        .get();
      const boardId = row ? cardBoardId(db, row.cardId) : null;
      db.update(checklist)
        .set({ ...m.patch, updatedAt: now() })
        .where(eq(checklist.id, m.id))
        .run();
      return {
        id: m.id,
        boardId,
        changes: detailChange(row ? [row.cardId] : [], [boardId], ['checklists', 'identity']),
      };
    }
    case 'checklist.delete': {
      const row = db
        .select({ cardId: checklist.cardId, name: checklist.name })
        .from(checklist)
        .where(eq(checklist.id, m.id))
        .get();
      const boardId = row ? cardBoardId(db, row.cardId) : null;
      db.delete(checklist).where(eq(checklist.id, m.id)).run();
      if (row) {
        logActivity(db, {
          boardId,
          cardId: row.cardId,
          type: 'checklist-removed',
          data: { name: row.name },
        });
      }
      return {
        id: m.id,
        boardId,
        changes: detailChange(
          row ? [row.cardId] : [],
          [boardId],
          ['checklists', 'activity', 'identity'],
        ),
      };
    }

    // checklist item (checklist-scoped).
    case 'checklistItem.create': {
      const id = m.id ?? newId();
      const cl = db
        .select({ cardId: checklist.cardId })
        .from(checklist)
        .where(eq(checklist.id, m.checklistId))
        .get();
      const boardId = cl ? cardBoardId(db, cl.cardId) : null;
      const lastKey =
        db
          .select({ p: checklistItem.position })
          .from(checklistItem)
          .where(eq(checklistItem.checklistId, m.checklistId))
          .orderBy(desc(checklistItem.position))
          .limit(1)
          .get()?.p ?? null;
      db.insert(checklistItem)
        .values({
          id,
          checklistId: m.checklistId,
          text: m.text,
          updatedAt: now(),
          position: orderKeyBetween(lastKey, null),
        })
        .run();
      return {
        id,
        boardId,
        changes: detailChange(cl ? [cl.cardId] : [], [boardId], ['checklists', 'identity']),
      };
    }
    case 'checklistItem.update': {
      const row = db
        .select({ checklistId: checklistItem.checklistId })
        .from(checklistItem)
        .where(eq(checklistItem.id, m.id))
        .get();
      const cl = row
        ? db
            .select({ cardId: checklist.cardId })
            .from(checklist)
            .where(eq(checklist.id, row.checklistId))
            .get()
        : null;
      const boardId = cl ? cardBoardId(db, cl.cardId) : null;
      db.update(checklistItem)
        .set({ ...m.patch, updatedAt: now() })
        .where(eq(checklistItem.id, m.id))
        .run();
      return {
        id: m.id,
        boardId,
        changes: detailChange(cl ? [cl.cardId] : [], [boardId], ['checklists', 'identity']),
      };
    }
    case 'checklistItem.delete': {
      const row = db
        .select({ checklistId: checklistItem.checklistId })
        .from(checklistItem)
        .where(eq(checklistItem.id, m.id))
        .get();
      const cl = row
        ? db
            .select({ cardId: checklist.cardId })
            .from(checklist)
            .where(eq(checklist.id, row.checklistId))
            .get()
        : null;
      const boardId = cl ? cardBoardId(db, cl.cardId) : null;
      db.delete(checklistItem).where(eq(checklistItem.id, m.id)).run();
      if (cl) db.update(card).set({ updatedAt: now() }).where(eq(card.id, cl.cardId)).run();
      return {
        id: m.id,
        boardId,
        changes: detailChange(cl ? [cl.cardId] : [], [boardId], ['checklists', 'identity']),
      };
    }
    case 'checklistItem.move': {
      return db.transaction((tx) => {
        const source = tx
          .select({ cardId: checklist.cardId })
          .from(checklistItem)
          .innerJoin(checklist, eq(checklist.id, checklistItem.checklistId))
          .where(eq(checklistItem.id, m.id))
          .get();
        const keyOf = (itemId: string | null | undefined): string | null =>
          itemId
            ? (tx
                .select({ p: checklistItem.position })
                .from(checklistItem)
                .where(
                  and(eq(checklistItem.id, itemId), eq(checklistItem.checklistId, m.toChecklistId)),
                )
                .get()?.p ?? null)
            : null;
        const position = orderKeyBetween(keyOf(m.beforeId), keyOf(m.afterId));
        tx.update(checklistItem)
          .set({
            checklistId: m.toChecklistId,
            position,
            updatedAt: now(),
          })
          .where(eq(checklistItem.id, m.id))
          .run();
        const cl = tx
          .select({ cardId: checklist.cardId })
          .from(checklist)
          .where(eq(checklist.id, m.toChecklistId))
          .get();
        const boardId = cl ? cardBoardId(tx as unknown as Db, cl.cardId) : null;
        if (source)
          tx.update(card).set({ updatedAt: now() }).where(eq(card.id, source.cardId)).run();
        return {
          id: m.id,
          boardId,
          changes: detailChange(
            [...(source ? [source.cardId] : []), ...(cl ? [cl.cardId] : [])],
            [boardId, source ? cardBoardId(tx as unknown as Db, source.cardId) : null],
            ['checklists', 'identity'],
          ),
        };
      });
    }

    // Speaker and transcription source survive the same comment lifecycle.
    case 'comment.create': {
      validateRequirementNumbers(db, m.cardId, m.requirementNumbers);
      validateCommentProvenance(m.author ?? null, m.provenance);
      const id = m.id ?? newId();
      const boardId = cardBoardId(db, m.cardId);
      db.insert(comment)
        .values({
          id,
          cardId: m.cardId,
          body: m.body,
          createdAt: now(),
          updatedAt: now(),
          author: m.author ?? null,
          provenance: m.provenance ?? null,
          requirementNumbers: m.requirementNumbers ?? null,
        })
        .run();
      // Only AI comments surface in the activity feed (human comments
      // are already visible in the comments section, so logging them
      // there would double-display).
      if (m.author === 'ai' || m.provenance?.recordedBy === 'ai') {
        logActivity(db, {
          boardId,
          cardId: m.cardId,
          type: 'ai-comment',
          data: { commentId: id },
        });
      }
      return {
        id,
        boardId,
        changes: detailChange(
          [m.cardId],
          [boardId],
          m.author === 'ai' || m.provenance?.recordedBy === 'ai'
            ? ['comments', 'identity', 'activity']
            : ['comments', 'identity'],
        ),
      };
    }
    case 'comment.update': {
      const row = db
        .select({ cardId: comment.cardId, author: comment.author, provenance: comment.provenance })
        .from(comment)
        .where(eq(comment.id, m.id))
        .get();
      const boardId = row ? cardBoardId(db, row.cardId) : null;
      if (row) validateRequirementNumbers(db, row.cardId, m.patch.requirementNumbers);
      if (row)
        validateCommentProvenance(
          'author' in m.patch ? (m.patch.author ?? null) : row.author,
          'provenance' in m.patch ? m.patch.provenance : row.provenance,
        );
      db.update(comment)
        .set({ ...m.patch, updatedAt: now() })
        .where(eq(comment.id, m.id))
        .run();
      return {
        id: m.id,
        boardId,
        changes: detailChange(row ? [row.cardId] : [], [boardId], ['comments', 'identity']),
      };
    }
    case 'comment.delete': {
      const row = db
        .select({ cardId: comment.cardId })
        .from(comment)
        .where(eq(comment.id, m.id))
        .get();
      const boardId = row ? cardBoardId(db, row.cardId) : null;
      db.delete(comment).where(eq(comment.id, m.id)).run();
      if (row) db.update(card).set({ updatedAt: now() }).where(eq(card.id, row.cardId)).run();
      return {
        id: m.id,
        boardId,
        changes: detailChange(row ? [row.cardId] : [], [boardId], ['comments', 'identity']),
      };
    }

    // ADR-0036 restore - replay a captured snapshot. The payload is a
    // discriminated union narrowed in `applyRestore`. Used exclusively
    // by the undo flow (`applyMutationRecorded` → undoOne); the
    // renderer never fires this directly and the MCP control-channel
    // allow-list excludes 'restore' so AI tools can't either.
    case 'restore': {
      return db.transaction((tx) => applyRestore(tx as unknown as Db, m.payload as RestorePayload));
    }

    // Attachment delete: clear any card.coverAttachmentId that
    // references this attachment, then remove the row. The file on
    // disk is unlinked by main (it owns the filesystem) - main does a
    // relPath lookup BEFORE invoking this mutation.
    case 'attachment.delete': {
      const row = db.select().from(attachment).where(eq(attachment.id, m.id)).get();
      const boardId = row ? cardBoardId(db, row.cardId) : null;
      const cleared = db.transaction((tx) => {
        const updatedAt = now();
        const clearedAttachment = tx
          .update(card)
          .set({ ...clearedAttachmentCover(updatedAt), updatedAt })
          .where(eq(card.coverAttachmentId, m.id))
          .returning({ id: card.id })
          .get();
        unlinkAttachment(tx as unknown as Db, m.id);
        if (row) {
          logActivity(tx as unknown as Db, {
            boardId,
            cardId: row.cardId,
            type: 'attachment-removed',
            data: attachmentActivityData(row),
          });
        }
        return clearedAttachment;
      });
      return {
        id: m.id,
        boardId,
        ...(cleared ? { coverClearedCardId: cleared.id } : {}),
        changes: detailChange(
          row ? [row.cardId] : [],
          [boardId],
          ['attachments', 'activity', 'identity', 'media'],
        ),
      };
    }
  }
}
