/** Kanbini 121a4b8 search.ts semantics; dedup/rank/LIMIT run in the existing Main Worker. */
import type { DatabaseSync } from 'node:sqlite';
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-sqlite';
import {
  parseKnowledgeSearchRequest,
  DEFAULT_KNOWLEDGE_SEARCH_MAX_RESULTS,
  type KnowledgeSearchKanbanHit,
  type KnowledgeSearchRequest,
  type KnowledgeSearchResult,
} from '@/core/knowledge/search-contract';
import {
  ikuKanbanBoard as board,
  itemDetails as card,
  ikuKanbanCardLabel as cardLabel,
  ikuKanbanComment as comment,
  ikuKanbanLabel as label,
  globalTags as tag,
  ikuKanbanList as list,
} from '../product-schema';
import { kanbanRolePredicate } from './knowledge-search-projection-operation';

function snippetAround(text: string, query: string): string {
  const i = text.toLowerCase().indexOf(query);
  if (i < 0 || text.length <= 160) return text.slice(0, 160);
  const start = Math.max(0, i - Math.floor((160 - query.length) / 2));
  const end = Math.min(text.length, start + 160);
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}

export function runKanbanSearch(database: DatabaseSync, input: unknown): KnowledgeSearchResult {
  const request = parseKnowledgeSearchRequest(input);
  if (request.domain !== 'kanban') throw new Error('KNOWLEDGE_SEARCH_DOMAIN_INVALID');
  const db = drizzle({ client: database });
  // CommandPalette filters board names with JS lowercase; card LIKE keeps source SQLite semantics.
  const boards = db
    .select({ id: board.id, name: board.name, color: board.color })
    .from(board)
    .where(eq(board.archived, false))
    .orderBy(desc(board.pinned), asc(board.position))
    .all()
    .filter((row) => row.name.toLowerCase().includes(request.query.toLowerCase()))
    .slice(0, (request.maxResults ?? DEFAULT_KNOWLEDGE_SEARCH_MAX_RESULTS) + 1);
  const counts = boards.length
    ? new Map(
        db
          .select({ boardId: list.boardId, count: sql<number>`count(*)` })
          .from(card)
          .innerJoin(list, eq(card.listId, list.id))
          .where(
            and(
              eq(card.archived, false),
              inArray(
                list.boardId,
                boards.map((row) => row.id),
              ),
            ),
          )
          .groupBy(list.boardId)
          .all()
          .map((row) => [row.boardId, row.count]),
      )
    : new Map<string, number>();
  return {
    limitHit: false,
    hits: [
      ...searchCardHits(database, request),
      ...boards.map((row) => ({
        target: { kind: 'kanban-board' as const, boardId: row.id },
        title: row.name,
        color: row.color,
        cardCount: counts.get(row.id) ?? 0,
        tags: [],
        metadataText: [],
      })),
    ],
  };
}

function searchCardHits(
  database: DatabaseSync,
  request: KnowledgeSearchRequest,
): readonly KnowledgeSearchKanbanHit[] {
  if (!request.query && !request.primaryLabelId && !request.relatedLabelIds?.length) return [];
  const q = request.query.toLowerCase();
  const pattern = `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  const ref = /^#?(\d+)-T([1-9]\d*)$/i.exec(request.query);
  const numberMatch = /^#?(\d{1,15})$/.exec(request.query);
  const number = ref
    ? Number(ref[1])
    : numberMatch && Number(numberMatch[1]) > 0
      ? Number(numberMatch[1])
      : -1;
  const requirementNumber = ref ? Number(ref[2]) : undefined;
  if (ref && (!Number.isSafeInteger(number) || !Number.isSafeInteger(requirementNumber))) return [];
  const titleHit = sql<number>`lower(${card.title}) LIKE ${pattern} ESCAPE '\\'`;
  const matchedLabels = sql<string>`(SELECT json_group_array(DISTINCT ${tag.name}) FROM ${cardLabel}
    INNER JOIN ${label} ON ${label.id} = ${cardLabel.labelId}
    INNER JOIN ${tag} ON ${tag.id} = ${label.tagId}
    WHERE ${cardLabel.cardId} = ${card.id} AND lower(${tag.name}) LIKE ${pattern} ESCAPE '\\'
      AND (${card.bodyFileItemId} IS NULL OR EXISTS (SELECT 1 FROM item_tags it WHERE it.item_id=${card.bodyFileItemId} AND it.origin='FRONTMATTER' AND it.canonical_key=${tag.canonicalKey})))`;
  const labelHit = sql<number>`json_array_length(${matchedLabels}) > 0`;
  const matchingComment = q
    ? sql<string | null>`(SELECT ${comment.body} FROM ${comment}
    WHERE ${comment.cardId} = ${card.id} AND lower(${comment.body}) LIKE ${pattern} ESCAPE '\\'
    ORDER BY ${comment.createdAt} DESC, ${comment.id} ASC LIMIT 1)`
    : sql<null>`NULL`;
  const tier = sql<number>`CASE WHEN ${card.number} = ${number} THEN 0 WHEN ${titleHit} THEN 1
    WHEN ${labelHit} THEN 2 ELSE 3 END`;
  const rows = drizzle({ client: database })
    .select({
      cardId: card.id,
      number: card.number,
      title: card.title,
      matchingComment,
      matchedLabels,
      tier,
      updatedAt: card.updatedAt,
      boardId: board.id,
      boardName: board.name,
      listName: list.name,
    })
    .from(card)
    .innerJoin(list, eq(card.listId, list.id))
    .innerJoin(board, eq(list.boardId, board.id))
    .where(
      and(
        eq(card.archived, false),
        eq(list.closed, false),
        eq(board.archived, false),
        sql`(${card.bodyFileItemId} IS NULL OR ${kanbanRolePredicate(request)})`,
        ...(ref
          ? [
              eq(card.number, number),
              sql`EXISTS (SELECT 1 FROM json_each(coalesce(${card.requirements}, '[]')) WHERE json_extract(value, '$.number') = ${requirementNumber!})`,
            ]
          : []),
        request.primaryLabelId
          ? sql`(${card.bodyFileItemId} IS NOT NULL OR EXISTS (SELECT 1 FROM ${cardLabel} WHERE ${cardLabel.cardId}=${card.id} AND ${cardLabel.labelId}=${request.primaryLabelId} AND ${cardLabel.role}='primary'))`
          : undefined,
        ...(request.relatedLabelIds ?? []).map(
          (id) => sql`(${card.bodyFileItemId} IS NOT NULL OR EXISTS (SELECT 1 FROM ${cardLabel}
        WHERE ${cardLabel.cardId} = ${card.id} AND ${cardLabel.labelId} = ${id}
        AND ${cardLabel.role}='related'))`,
        ),
        or(eq(card.number, number), titleHit, labelHit, sql`${matchingComment} IS NOT NULL`),
      ),
    )
    .orderBy(tier, desc(card.updatedAt), card.id)
    .limit((request.maxResults ?? DEFAULT_KNOWLEDGE_SEARCH_MAX_RESULTS) + 1)
    .all();
  const kinds = ['number', 'title', 'label', 'comment'] as const;
  return rows.map((row) => ({
    target: {
      kind: 'kanban-card',
      boardId: row.boardId,
      cardId: row.cardId,
      ...(requirementNumber === undefined ? {} : { requirementNumber }),
    },
    number: row.number ?? 0,
    title: row.title,
    boardName: row.boardName,
    listName: row.listName,
    tags: JSON.parse(row.matchedLabels) as string[],
    metadataText: [],
    descriptionSnippet: null,
    ...(row.matchingComment === null
      ? {}
      : { commentSnippet: snippetAround(row.matchingComment, q) }),
    matchKind: kinds[row.tier]!,
    updatedAt: row.updatedAt,
  }));
}
