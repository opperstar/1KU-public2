import type { IkuKanbanCard } from './kanban-contract';
import type { IkuKanbanListSort } from './card-values';

/** OWNER CONTRACT — existing card-order semantics shared by SQL and drag projection.
 * Data adapts these fields to SQL; preview resolves one index without writing or sorting a board.
 * Entry/update timestamps and appended manual keys are projected only for a cross-list arrival.
 */
export const IKU_KANBAN_PRIORITY_ORDER = ['urgent', 'high', 'medium', 'low'] as const;
export type IkuKanbanOrderField =
  | 'position'
  | 'id'
  | 'createdAt'
  | 'updatedAt'
  | 'listAddedAt'
  | 'dueMissing'
  | 'dueAt'
  | 'titleLower'
  | 'priorityRank';
type Order = readonly (readonly [IkuKanbanOrderField, 'asc' | 'desc'])[];
const manual: Order = [['position', 'asc']];
const orders: Record<IkuKanbanListSort, Order> = {
  'updated-desc': [
    ['updatedAt', 'desc'],
    ['id', 'desc'],
  ],
  'created-asc': [
    ['createdAt', 'asc'],
    ['id', 'asc'],
  ],
  'created-desc': [
    ['createdAt', 'desc'],
    ['id', 'desc'],
  ],
  'added-asc': [
    ['listAddedAt', 'asc'],
    ['id', 'asc'],
  ],
  'added-desc': [
    ['listAddedAt', 'desc'],
    ['id', 'desc'],
  ],
  'due-asc': [
    ['dueMissing', 'asc'],
    ['dueAt', 'asc'],
    ['id', 'asc'],
  ],
  'title-asc': [
    ['titleLower', 'asc'],
    ['id', 'asc'],
  ],
  'title-desc': [
    ['titleLower', 'desc'],
    ['id', 'desc'],
  ],
  'priority-desc': [
    ['priorityRank', 'asc'],
    ['position', 'asc'],
  ],
};
export const ikuKanbanCardOrder = (mode: IkuKanbanListSort | null): Order =>
  mode === null ? manual : orders[mode];

function key(card: IkuKanbanCard, field: IkuKanbanOrderField): number | string {
  switch (field) {
    case 'dueMissing':
      return card.dueAt == null ? 1 : 0;
    case 'dueAt':
      return card.dueAt ?? 0;
    case 'createdAt':
      return card.createdAt ?? 0;
    case 'updatedAt':
      return card.updatedAt ?? 0;
    case 'listAddedAt':
      return card.listAddedAt ?? 0;
    // SQLite's built-in lower() folds ASCII, not arbitrary Unicode case pairs.
    case 'titleLower':
      return card.title.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
    case 'priorityRank': {
      const rank = IKU_KANBAN_PRIORITY_ORDER.findIndex((priority) => priority === card.priority);
      return rank < 0 ? IKU_KANBAN_PRIORITY_ORDER.length : rank;
    }
    default:
      return card[field];
  }
}

function compare(a: string | number, b: string | number): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const left = String(a),
    right = String(b);
  let i = 0,
    j = 0;
  // SQLite BINARY compares UTF-8; code-point order also handles astral characters correctly.
  while (i < left.length && j < right.length) {
    const x = left.codePointAt(i)!,
      y = right.codePointAt(j)!;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  return left.length - i - (right.length - j);
}

export function compareIkuKanbanCards(
  a: IkuKanbanCard,
  b: IkuKanbanCard,
  mode: IkuKanbanListSort | null,
): number {
  for (const [field, direction] of ikuKanbanCardOrder(mode)) {
    const result = compare(key(a, field), key(b, field));
    if (result) return direction === 'asc' ? result : -result;
  }
  return 0;
}

/** Target cards are already ordered and exclude the moving card. No per-hover full sort/copy. */
export function ikuKanbanSortedDropIndex(
  cards: readonly IkuKanbanCard[],
  moving: IkuKanbanCard,
  mode: IkuKanbanListSort,
  arrivalAt?: number,
): number {
  const projected =
    arrivalAt === undefined ? moving : { ...moving, listAddedAt: arrivalAt, updatedAt: arrivalAt };
  const compareTo = (other: IkuKanbanCard) => {
    for (const [field, direction] of ikuKanbanCardOrder(mode)) {
      // The existing Writer appends a manual key on entry into a computed-sort list.
      const result =
        field === 'position' && arrivalAt !== undefined
          ? 1
          : compare(key(projected, field), key(other, field));
      if (result) return direction === 'asc' ? result : -result;
    }
    return 0;
  };
  let low = 0,
    high = cards.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (compareTo(cards[mid]!) >= 0) low = mid + 1;
    else high = mid;
  }
  return low;
}
