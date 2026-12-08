/** OWNER CONTRACT — original Main attachment registration, per-card dedup and web-preview association.
 * Host supplies verified file identity; this Writer owns atomic selection and recorded card changes.
 * Consumers do not duplicate dedup rules or own file IO, hashing, connections or resource lifetime. */
import { physicalKeySQL, visibleItemSQL } from '@/data/knowledge/product-asset-visibility';
import { MARKDOWN_CONTENT_REFERENCE_KINDS } from '@/core/markdown';
import {
  filesystemRelation,
  physicalPathKey,
  physicalChildPrefix,
} from '@/core/sources/physical-path';
import type { DatabaseSync } from 'node:sqlite';
import { readSelectedLibraryCover } from '@/data/database/knowledge-query-operation';
import { basename, extname } from 'node:path';
import { drizzle } from 'drizzle-orm/node-sqlite';
import * as v from 'valibot';
import {
  ikuKanbanCoverAttachmentSchema,
  ikuKanbanCoverPreflightSchema,
  isIkuKanbanCoverAttachment,
  ikuKanbanAttachmentMetadataSchema,
  ikuKanbanAttachmentBatchRequestSchema,
  ikuKanbanAttachmentEditSchema,
  ikuKanbanAttachmentRelocationSchema,
  ikuKanbanVaultRelocationSchema,
  matchesIkuKanbanManagedAttachmentPath,
} from '@/core/1ku-kanban/attachment-contract';
import type {
  IkuKanbanAttachmentMetadata,
  IkuKanbanCoverAttachment,
  IkuKanbanCoverPreflight,
} from '@/core/1ku-kanban/attachment-contract';
import { and, eq, or, ne, sql, gt, asc, desc, getTableColumns, inArray, isNull } from 'drizzle-orm';
import { fileNoteProjection } from '../file-fields-operation';
import type { ProductSourceDomainOperation } from '@/core/knowledge/product-source-contract';
import { parseProductSourceDomainOperation } from '@/core/knowledge/product-source-contract';
import type { NodeSQLiteDatabase } from 'drizzle-orm/node-sqlite';
import { ikuKanbanReferenceLinksSchema, ikuKanbanWebUrlKey } from '@/core/1ku-kanban/card-values';
import {
  ikuKanbanAttachment,
  ikuKanbanActivity,
  ikuKanbanAttachmentMember,
  itemDetails,
  itemBodyReferences,
  ikuKanbanList,
  knowledgeItems,
  knowledgeSources,
} from '../product-schema';
import { applyMutationRecorded } from './undo-operation';
import { logActivity, attachmentActivityData } from './mutation-operation';
import { nextIkuKanbanAttachmentTime } from './kanban-operation';
import { relocateIkuKanbanBodyPaths } from './body-operation';
import { visibleAttachment, attachmentOrigins } from './attachment-membership';
import { parseRelativeLocatorKey } from '@/core/sources/relative-locator-key';
import {
  isInitialFolderCoverAvailable,
  readKnowledgeBodyWebUrls,
  canAcceptReadyCardCover,
} from '../knowledge-materialization-operation';

function duplicateAttachment(
  db: ReturnType<typeof drizzle>,
  value: IkuKanbanAttachmentMetadata,
  exceptId?: string,
) {
  const keys = [
    ...(value.itemId ? [eq(ikuKanbanAttachment.itemId, value.itemId)] : []),
    ...(!value.localPath && value.contentSha256
      ? [eq(ikuKanbanAttachment.contentSha256, value.contentSha256)]
      : []),
    ...(value.identityKey ? [eq(ikuKanbanAttachment.identityKey, value.identityKey)] : []),
  ];
  if (!keys.length) return undefined;
  return db
    .select()
    .from(ikuKanbanAttachment)
    .where(
      and(
        eq(ikuKanbanAttachment.cardId, value.cardId),
        or(...keys),
        ...(exceptId ? [ne(ikuKanbanAttachment.id, exceptId)] : []),
      ),
    )
    .orderBy(
      ...(value.itemId ? [desc(eq(ikuKanbanAttachment.itemId, value.itemId))] : []),
      ...(value.identityKey ? [desc(eq(ikuKanbanAttachment.identityKey, value.identityKey))] : []),
    )
    .get();
}

function saveWebLink(
  db: ReturnType<typeof drizzle>,
  cardId: string,
  link: { url: string; title: string; previewAttachmentId?: string | null | undefined },
  previousUrl?: string,
  preparePreview?: () => string,
) {
  const current = db.select().from(itemDetails).where(eq(itemDetails.id, cardId)).get();
  if (!current) throw new Error('card not found');
  const key = ikuKanbanWebUrlKey(link.url);
  const links = current.referenceLinks ?? [];
  const existing = links.findIndex((entry) => ikuKanbanWebUrlKey(entry.url) === key);
  const previous =
    previousUrl === undefined
      ? -1
      : links.findIndex(
          (entry) => ikuKanbanWebUrlKey(entry.url) === ikuKanbanWebUrlKey(previousUrl),
        );
  if (previousUrl !== undefined && previous < 0) throw new Error('KANBAN_REFERENCE_LINK_CHANGED');
  if (existing >= 0 && previous >= 0 && existing !== previous)
    throw new Error('Duplicate reference URL');
  const index = previous >= 0 ? previous : existing;
  if (previous < 0 && existing >= 0) {
    const old = links[existing]!;
    if (!old.bodyWeb && (old.previewAttachmentId || (!link.previewAttachmentId && !preparePreview)))
      return old.previewAttachmentId ?? null;
  }
  if (preparePreview) link.previewAttachmentId = preparePreview();
  if (index >= 0) {
    const old = links[index]!;
    if (previous < 0) {
      links[index] = {
        ...old,
        ...(old.title === old.url ? { title: link.title } : {}),
        bodyWeb: undefined,
        previewAttachmentId: link.previewAttachmentId,
      };
    } else
      links[index] = {
        ...(old.note !== undefined ? { note: old.note } : {}),
        createdAt: old.createdAt,
        ...link,
        url: key,
        ...(ikuKanbanWebUrlKey(old.url) === key &&
        !link.previewAttachmentId &&
        old.previewAttachmentId
          ? { previewAttachmentId: old.previewAttachmentId }
          : {}),
      };
  } else links.push({ ...link, url: key });
  applyMutationRecorded(db, { type: 'card.update', id: cardId, patch: { referenceLinks: links } });
  return link.previewAttachmentId ?? null;
}

function assertPreparedCoverSource(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  itemId: string | null | undefined,
  prepared: IkuKanbanCoverAttachment['preparedSource'],
) {
  if (!prepared) return;
  if (itemId !== prepared.itemId) throw new Error('KANBAN_COVER_SOURCE_CHANGED');
  const current = db
    .select({
      presence: knowledgeItems.presence,
      size: knowledgeItems.sizeBytes,
      mtimeMs: knowledgeItems.mtimeMs,
    })
    .from(knowledgeItems)
    .where(eq(knowledgeItems.itemId, prepared.itemId))
    .get();
  if (
    current?.presence !== 'PRESENT' ||
    current.size !== prepared.size ||
    current.mtimeMs === null ||
    (Number.isInteger(current.mtimeMs)
      ? Math.abs(current.mtimeMs - prepared.mtimeMs) >= 1
      : current.mtimeMs !== prepared.mtimeMs)
  )
    throw new Error('KANBAN_COVER_SOURCE_CHANGED');
}

function readCoverAttachment(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  cardId: string,
  existingAttachmentId: string,
  readyObservedAt?: number,
  preparedSource?: IkuKanbanCoverAttachment['preparedSource'],
) {
  if (readyObservedAt !== undefined && !canAcceptReadyCardCover(db, cardId, readyObservedAt))
    throw new Error('KANBAN_READY_COVER_SLOT_CHANGED');
  const attachment = db
    .select()
    .from(ikuKanbanAttachment)
    .where(
      and(eq(ikuKanbanAttachment.id, existingAttachmentId), eq(ikuKanbanAttachment.cardId, cardId)),
    )
    .get();
  if (!attachment || !isIkuKanbanCoverAttachment(attachment))
    throw new Error('KANBAN_READY_COVER_SLOT_CHANGED');
  assertPreparedCoverSource(db, attachment.itemId, preparedSource);
  if (readyObservedAt !== undefined && attachment.sourceUrl) {
    const owner = db
      .select({ body: itemDetails.bodyFileItemId, links: itemDetails.referenceLinks })
      .from(itemDetails)
      .where(eq(itemDetails.id, cardId))
      .get();
    const key = ikuKanbanWebUrlKey(attachment.sourceUrl);
    if (
      !owner?.links?.some((link) => !link.bodyWeb && ikuKanbanWebUrlKey(link.url) === key) &&
      !(
        owner?.body &&
        readKnowledgeBodyWebUrls(db, owner.body).some((url) => ikuKanbanWebUrlKey(url) === key)
      )
    )
      throw new Error('KANBAN_READY_COVER_SLOT_CHANGED');
  }
  return attachment;
}

function assertCoverCandidate(
  db: Pick<ReturnType<typeof drizzle>, 'select'>,
  selection: Exclude<IkuKanbanCoverPreflight, { existingAttachmentId: string }>,
) {
  const { cardId, readyObservedAt, initialBodySha256 } = selection;
  const linked = 'linked' in selection && selection.linked;
  const itemId = 'itemId' in selection ? selection.itemId : undefined;
  const sourceUrl = 'sourceUrl' in selection ? selection.sourceUrl : undefined;
  const bodyWeb = 'bodyWeb' in selection && selection.bodyWeb;
  const manualWeb = 'manualWeb' in selection && selection.manualWeb;
  const dailyObservedAt = 'dailyObservedAt' in selection ? selection.dailyObservedAt : undefined;
  if ((manualWeb && bodyWeb) || (dailyObservedAt !== undefined && (!bodyWeb || initialBodySha256)))
    throw new Error('KANBAN_COVER_REFERENCE_SCOPE_INVALID');
  if (readyObservedAt !== undefined && !canAcceptReadyCardCover(db, cardId, readyObservedAt))
    throw new Error('KANBAN_READY_COVER_SLOT_CHANGED');
  if (manualWeb) {
    const links = db
      .select({ links: itemDetails.referenceLinks })
      .from(itemDetails)
      .where(eq(itemDetails.id, cardId))
      .get()?.links;
    if (!links?.some((link) => !link.bodyWeb && ikuKanbanWebUrlKey(link.url) === sourceUrl))
      throw new Error('KANBAN_REFERENCE_LINK_CHANGED');
  }
  if (bodyWeb || initialBodySha256 || (linked && readyObservedAt !== undefined)) {
    const owner = db
      .select({
        bodyId: itemDetails.bodyFileItemId,
        presence: knowledgeItems.presence,
        coverage: knowledgeItems.markdownReferencesCoverage,
      })
      .from(itemDetails)
      .innerJoin(knowledgeItems, eq(knowledgeItems.itemId, itemDetails.bodyFileItemId))
      .where(eq(itemDetails.id, cardId))
      .get();
    if (!owner?.bodyId || owner.presence !== 'PRESENT' || owner.coverage !== 'COMPLETE')
      throw new Error('KANBAN_BODY_WEB_REFERENCE_CHANGED');
    if (initialBodySha256 || dailyObservedAt !== undefined) {
      if (!isInitialFolderCoverAvailable(db, owner.bodyId, initialBodySha256, dailyObservedAt))
        throw new Error('KANBAN_INITIAL_COVER_NO_LONGER_AVAILABLE');
    }
    if (initialBodySha256 || readyObservedAt !== undefined) {
      if (
        linked &&
        !db
          .select({ ordinal: itemBodyReferences.ordinal })
          .from(itemBodyReferences)
          .where(
            and(
              eq(itemBodyReferences.itemId, owner.bodyId),
              inArray(itemBodyReferences.referenceKind, MARKDOWN_CONTENT_REFERENCE_KINDS),
              eq(itemBodyReferences.targetItemId, itemId!),
            ),
          )
          .get()
      )
        throw new Error('KANBAN_INITIAL_COVER_NO_LONGER_AVAILABLE');
    }
    if (
      bodyWeb &&
      (!sourceUrl ||
        !readKnowledgeBodyWebUrls(db, owner.bodyId).some(
          (url) => ikuKanbanWebUrlKey(url) === sourceUrl,
        ))
    )
      throw new Error('KANBAN_BODY_WEB_REFERENCE_CHANGED');
  }
}

export function runIkuKanbanCoverAttachment(database: DatabaseSync, input: unknown) {
  const selection = v.parse(ikuKanbanCoverAttachmentSchema, input);
  const db = drizzle({ client: database });
  if ('existingAttachmentId' in selection) {
    const { cardId, existingAttachmentId, readyObservedAt } = selection;
    return db.transaction((tx) => {
      const attachment = readCoverAttachment(
        tx,
        cardId,
        existingAttachmentId,
        readyObservedAt,
        selection.preparedSource,
      );
      const result = applyMutationRecorded(tx as unknown as typeof db, {
        type: 'card.update',
        id: cardId,
        patch: { coverAttachmentId: attachment.id },
      });
      return {
        ...result,
        attachmentId: attachment.id,
        coverSelection: readSelectedLibraryCover(tx, cardId, attachment.id),
      };
    });
  }
  const {
    linked,
    bodyWeb,
    initialBodySha256: _initialBodySha256,
    readyObservedAt: _readyObservedAt,
    preparedSource,
    ...value
  } = selection;
  const {
    manualWeb: _manualWeb,
    dailyObservedAt: _dailyObservedAt,
    ...metadata
  } = value as typeof value & {
    manualWeb?: true;
    dailyObservedAt?: number;
  };
  return db.transaction((tx) => {
    assertCoverCandidate(tx, selection);
    const duplicate = linked
      ? undefined
      : duplicateAttachment(tx as unknown as typeof db, { ...value, purpose: 'reference' });
    assertPreparedCoverSource(tx, duplicate ? duplicate.itemId : value.itemId, preparedSource);
    let chosenId = duplicate?.id ?? value.id;
    if (linked) {
      if (!isIkuKanbanCoverAttachment({ ...value, localPath: null }))
        throw new Error('KANBAN_COVER_UNSUPPORTED_ATTACHMENT');
      const attachment = runIkuKanbanAttachment(
        database,
        { action: 'create', attachment: value },
        tx,
      );
      if (!attachment || !('id' in attachment)) throw new Error('KANBAN_ATTACHMENT_MISSING');
      chosenId = attachment.id;
    } else if (!duplicate)
      tx.insert(ikuKanbanAttachment)
        .values({
          ...metadata,
          purpose: 'reference',
          createdAt: nextIkuKanbanAttachmentTime(tx, value.cardId),
        })
        .run();
    const owner = tx
      .select({ boardId: ikuKanbanList.boardId })
      .from(itemDetails)
      .innerJoin(ikuKanbanList, eq(ikuKanbanList.id, itemDetails.listId))
      .where(eq(itemDetails.id, value.cardId))
      .get();
    if (!linked && !duplicate)
      logActivity(tx as unknown as typeof db, {
        boardId: owner?.boardId ?? null,
        cardId: value.cardId,
        type: 'attachment-added',
        data: {
          ...attachmentActivityData(value),
          ...(value.sourceUrl ? { sourceUrl: value.sourceUrl } : {}),
        },
      });
    if (value.sourceUrl && !bodyWeb)
      saveWebLink(tx as unknown as typeof db, value.cardId, {
        url: value.sourceUrl,
        title: value.sourceTitle?.slice(0, 300) || value.sourceUrl.slice(0, 300),
        previewAttachmentId: chosenId,
      });
    const result = applyMutationRecorded(tx as unknown as typeof db, {
      type: 'card.update',
      id: value.cardId,
      patch: { coverAttachmentId: chosenId },
    });
    return {
      ...result,
      coverSelection: readSelectedLibraryCover(tx, value.cardId, chosenId),
      changes:
        !duplicate || value.sourceUrl
          ? {
              kind: 'DOMAINS' as const,
              scopes: [
                {
                  detailIds: [value.cardId],
                  boardIds: owner?.boardId ? [owner.boardId] : [],
                  domains: ['identity', 'attachments', 'activity'] as const,
                },
              ],
            }
          : result.changes,
      attachmentId: chosenId,
    };
  });
}

export function readAttachmentBindingOperations(
  db: NodeSQLiteDatabase,
  input: unknown,
): ProductSourceDomainOperation[] {
  const value = v.parse(ikuKanbanAttachmentMetadataSchema, input);
  const existing = db
    .select()
    .from(ikuKanbanAttachment)
    .where(and(eq(ikuKanbanAttachment.id, value.id), eq(ikuKanbanAttachment.cardId, value.cardId)))
    .get();
  if (!existing) throw new Error('KANBAN_ATTACHMENT_MISSING');
  if (
    existing.mime !== 'inode/directory' ||
    !existing.sourceId ||
    (existing.sourceId === value.sourceId &&
      (existing.relativeScopeKey ?? '') === (value.relativeScopeKey ?? ''))
  )
    return [];
  return [
    parseProductSourceDomainOperation({
      kind: 'MOVE_DIRECTORY_FIELDS',
      from: {
        kind: 'DIRECTORY',
        sourceId: existing.sourceId,
        relativeScopeKey: existing.relativeScopeKey ?? '',
      },
      to: {
        kind: 'DIRECTORY',
        sourceId: value.sourceId,
        relativeScopeKey: value.relativeScopeKey ?? '',
      },
    }),
  ];
}

type AttachmentTransaction = Parameters<
  Parameters<ReturnType<typeof drizzle>['transaction']>[0]
>[0];
/** General attachment registration and source batch invariants on the original connection. */
export function runIkuKanbanAttachment(
  database: DatabaseSync,
  raw: unknown,
  ownerTransaction?: AttachmentTransaction,
) {
  const request = v.parse(
    v.variant('action', [
      v.object({ action: v.literal('get'), id: v.pipe(v.string(), v.minLength(1)) }),
      v.object({
        action: v.literal('get-many'),
        cardId: v.pipe(v.string(), v.minLength(1)),
        ids: v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.maxLength(1000)),
      }),
      v.object({
        action: v.literal('activity'),
        id: v.pipe(v.string(), v.minLength(1)),
        cardId: v.pipe(v.string(), v.minLength(1)),
      }),
      v.object({ action: v.literal('scope-members'), id: v.pipe(v.string(), v.uuid()) }),
      v.object({
        action: v.literal('directory-targets'),
        path: v.pipe(v.string(), v.minLength(1)),
        relativePath: v.nullable(v.string()),
        separator: v.picklist(['/', '\\']),
      }),
      v.object({ action: v.literal('create'), attachment: ikuKanbanAttachmentMetadataSchema }),
      v.object({ action: v.literal('fingerprint'), attachment: ikuKanbanAttachmentMetadataSchema }),
      v.object({ action: v.literal('check-cover'), selection: ikuKanbanCoverPreflightSchema }),
      v.object({
        action: v.literal('edit'),
        request: ikuKanbanAttachmentEditSchema,
        fallbackTitle: v.optional(v.string()),
      }),
      v.object({ action: v.literal('relocate'), request: ikuKanbanAttachmentRelocationSchema }),
      v.object({ action: v.literal('vault-relocate'), request: ikuKanbanVaultRelocationSchema }),
      v.object({
        action: v.literal('folders'),
        sourceIds: v.array(v.pipe(v.string(), v.uuid())),
        itemIds: v.optional(v.array(v.pipe(v.string(), v.uuid()))),
      }),
      v.object({
        action: v.literal('source-items'),
        sourceId: v.pipe(v.string(), v.uuid()),
        after: v.optional(v.pipe(v.string(), v.uuid())),
      }),
      v.object({ action: v.literal('bind'), attachment: ikuKanbanAttachmentMetadataSchema }),
      v.object({
        action: v.literal('binding-operations'),
        attachment: ikuKanbanAttachmentMetadataSchema,
      }),
      v.object({
        action: v.literal('sync-folder'),
        folderAttachmentId: v.pipe(v.string(), v.uuid()),
        attachments: v.pipe(
          v.array(
            v.object({
              attachment: ikuKanbanAttachmentMetadataSchema,
              relativePath: v.pipe(
                v.string(),
                v.check((value) => {
                  try {
                    parseRelativeLocatorKey(value);
                    return true;
                  } catch {
                    return false;
                  }
                }),
              ),
            }),
          ),
          v.maxLength(1000),
        ),
      }),
      v.object({
        action: v.literal('web-link'),
        cardId: v.string(),
        link: v.object({ url: v.string(), title: v.string() }),
        previousUrl: v.optional(v.string()),
        attachment: v.optional(ikuKanbanAttachmentMetadataSchema),
      }),
      v.object({ action: v.literal('batch'), request: ikuKanbanAttachmentBatchRequestSchema }),
    ]),
    raw,
  );
  const db = drizzle({ client: database });
  if (request.action === 'check-cover') {
    const selection = request.selection;
    if ('existingAttachmentId' in selection)
      readCoverAttachment(
        db,
        selection.cardId,
        selection.existingAttachmentId,
        selection.readyObservedAt,
      );
    else assertCoverCandidate(db, selection);
    return;
  }
  if (request.action === 'activity') {
    const activity = db
      .select()
      .from(ikuKanbanActivity)
      .where(
        and(eq(ikuKanbanActivity.id, request.id), eq(ikuKanbanActivity.cardId, request.cardId)),
      )
      .get();
    const data = activity?.data as Record<string, unknown> | null | undefined;
    if (
      !activity ||
      !['attachment-added', 'attachment-removed'].includes(activity.type) ||
      typeof data?.filename !== 'string' ||
      data.sourceUrl ||
      typeof data.attachmentId === 'string'
    )
      return activity ?? null;
    const matches = db
      .select({
        id: ikuKanbanAttachment.id,
        filename: ikuKanbanAttachment.filename,
        itemId: ikuKanbanAttachment.itemId,
        sourceId: ikuKanbanAttachment.sourceId,
        relativeScopeKey: ikuKanbanAttachment.relativeScopeKey,
      })
      .from(ikuKanbanAttachment)
      .where(
        and(
          eq(ikuKanbanAttachment.cardId, request.cardId),
          eq(ikuKanbanAttachment.filename, data.filename),
          sql`${ikuKanbanAttachment.sourceUrl} IS NULL`,
          visibleAttachment,
        ),
      )
      .limit(2)
      .all();
    // Resolve only an unambiguous current card link; never persist a guessed historical path.
    return matches.length === 1
      ? { ...activity, data: { ...data, ...attachmentActivityData(matches[0]!) } }
      : activity;
  }
  if (request.action === 'scope-members') {
    const own = db
      .select()
      .from(ikuKanbanAttachment)
      .where(eq(ikuKanbanAttachment.id, request.id))
      .get();
    if (!own || own.mime !== 'inode/directory')
      throw new Error('KANBAN_ATTACHMENT_FOLDER_UNLINKED');
    const scopes = own.directLink
      ? [{ folderAttachmentId: own.id, relativePath: '' }]
      : attachmentOrigins(db, own.id);
    const result = new Map<string, { attachment: typeof own; relativePath: string }>();
    for (const scope of scopes) {
      const rows = db
        .select({
          attachment: ikuKanbanAttachment,
          relativePath: ikuKanbanAttachmentMember.relativePath,
        })
        .from(ikuKanbanAttachmentMember)
        .innerJoin(
          ikuKanbanAttachment,
          eq(ikuKanbanAttachment.id, ikuKanbanAttachmentMember.attachmentId),
        )
        .where(
          and(
            eq(ikuKanbanAttachmentMember.folderAttachmentId, scope.folderAttachmentId),
            scope.relativePath
              ? sql`substr(${ikuKanbanAttachmentMember.relativePath},1,length(${scope.relativePath})+1)=${scope.relativePath}||'/'`
              : undefined,
          ),
        )
        .all();
      for (const row of rows)
        result.set(row.attachment.id, {
          ...row,
          relativePath: scope.relativePath
            ? row.relativePath.slice(scope.relativePath.length + 1)
            : row.relativePath,
        });
    }
    return [...result.values()];
  }
  if (request.action === 'directory-targets') {
    const path = physicalPathKey(request.path);
    const prefix = physicalChildPrefix(path);
    const local = physicalKeySQL(ikuKanbanAttachment.localPath);
    return db
      .select()
      .from(ikuKanbanAttachment)
      .where(
        or(
          sql`${local}=${path} OR substr(${local},1,length(${prefix}))=${prefix}`,
          request.relativePath === null
            ? undefined
            : sql`${ikuKanbanAttachment.localPath} IS NULL AND (${ikuKanbanAttachment.relPath}=${request.relativePath} OR substr(${ikuKanbanAttachment.relPath},1,length(${request.relativePath})+1)=${request.relativePath + '/'})`,
        ),
      )
      .all();
  }
  if (request.action === 'source-items') {
    return db
      .select()
      .from(knowledgeItems)
      .where(
        and(
          sql`${knowledgeItems.sourceId} IN (WITH RECURSIVE descendants(id) AS (
        SELECT source_id FROM sources WHERE source_id=${request.sourceId}
        UNION SELECT s.source_id FROM sources s JOIN descendants d ON s.parent_source_id=d.id
      ) SELECT id FROM descendants)`,
          visibleItemSQL(),
          ne(knowledgeItems.presence, 'UNKNOWN'),
          request.after ? gt(knowledgeItems.itemId, request.after) : undefined,
        ),
      )
      .orderBy(asc(knowledgeItems.itemId))
      .limit(1000)
      .all();
  }
  if (request.action === 'folders') {
    if (!request.sourceIds.length) return [];
    const ids = sql.join(
      request.sourceIds.map((id) => sql`${id}`),
      sql`, `,
    );
    return db
      .select()
      .from(ikuKanbanAttachment)
      .where(
        and(
          visibleAttachment,
          sql`(((${ikuKanbanAttachment.directLink}=1 OR ${ikuKanbanAttachment.relativeScopeKey}='') AND ${ikuKanbanAttachment.sourceId} IN (WITH RECURSIVE ancestors(id) AS (
            SELECT source_id FROM sources WHERE source_id IN (${ids})
            UNION SELECT s.parent_source_id FROM sources s JOIN ancestors a ON s.source_id=a.id
              WHERE s.parent_source_id IS NOT NULL) SELECT id FROM ancestors))
             OR ${ikuKanbanAttachment.itemId} IN (SELECT item_id FROM items WHERE source_id IN (${ids})
               ${request.itemIds ? sql`AND item_id IN (SELECT value FROM json_each(${JSON.stringify(request.itemIds)}))` : sql``}))`,
        ),
      )
      .all();
  }
  if (request.action === 'get-many')
    return request.ids.length
      ? db
          .select({
            ...getTableColumns(ikuKanbanAttachment),
            note: fileNoteProjection(ikuKanbanAttachment),
          })
          .from(ikuKanbanAttachment)
          .where(
            and(
              eq(ikuKanbanAttachment.cardId, request.cardId),
              inArray(ikuKanbanAttachment.id, request.ids),
              visibleAttachment,
            ),
          )
          .all()
      : [];
  if (request.action === 'get')
    return (
      db
        .select({
          ...getTableColumns(ikuKanbanAttachment),
          note: fileNoteProjection(ikuKanbanAttachment),
        })
        .from(ikuKanbanAttachment)
        .where(eq(ikuKanbanAttachment.id, request.id))
        .get() ?? null
    );
  if (request.action === 'binding-operations')
    return readAttachmentBindingOperations(db, request.attachment);
  const mutate = (tx: AttachmentTransaction) => {
    if (request.action === 'bind' || request.action === 'sync-folder') {
      const values =
        request.action === 'bind'
          ? [{ attachment: request.attachment, relativePath: '' }]
          : request.attachments;
      const folder =
        request.action === 'sync-folder'
          ? tx
              .select()
              .from(ikuKanbanAttachment)
              .where(eq(ikuKanbanAttachment.id, request.folderAttachmentId))
              .get()
          : null;
      if (
        request.action === 'sync-folder' &&
        (!folder?.sourceId ||
          (!folder.directLink &&
            (folder.relativeScopeKey ||
              !attachmentOrigins(tx as unknown as typeof db, folder.id).some(
                (origin) => origin.included,
              ))))
      )
        throw new Error('KANBAN_ATTACHMENT_FOLDER_UNLINKED');
      let addedAt = values.length
        ? nextIkuKanbanAttachmentTime(tx, values[0]!.attachment.cardId)
        : 0;
      for (const { attachment: value, relativePath } of values) {
        if (folder && value.cardId !== folder.cardId)
          throw new Error('KANBAN_ATTACHMENT_OWNER_MISMATCH');
        if (folder && value.id === folder.id) throw new Error('KANBAN_ATTACHMENT_MEMBER_SELF');
        if (
          value.itemId &&
          !tx
            .select({ id: knowledgeItems.itemId })
            .from(knowledgeItems)
            .where(eq(knowledgeItems.itemId, value.itemId))
            .get()
        )
          throw new Error('KANBAN_ATTACHMENT_ITEM_MISSING');
        if (
          value.sourceId &&
          !tx
            .select({ id: knowledgeSources.sourceId })
            .from(knowledgeSources)
            .where(eq(knowledgeSources.sourceId, value.sourceId))
            .get()
        )
          throw new Error('KANBAN_ATTACHMENT_SOURCE_MISSING');
        const existing = tx
          .select()
          .from(ikuKanbanAttachment)
          .where(
            and(
              eq(ikuKanbanAttachment.cardId, value.cardId),
              request.action === 'bind'
                ? eq(ikuKanbanAttachment.id, value.id)
                : value.itemId
                  ? or(
                      eq(ikuKanbanAttachment.itemId, value.itemId),
                      value.identityKey
                        ? eq(ikuKanbanAttachment.identityKey, value.identityKey)
                        : undefined,
                    )
                  : or(
                      and(
                        eq(ikuKanbanAttachment.sourceId, value.sourceId!),
                        eq(ikuKanbanAttachment.relativeScopeKey, value.relativeScopeKey ?? ''),
                      ),
                      value.identityKey
                        ? eq(ikuKanbanAttachment.identityKey, value.identityKey)
                        : undefined,
                    ),
            ),
          )
          .get();
        if (request.action === 'bind') {
          if (!existing) throw new Error('KANBAN_ATTACHMENT_MISSING');
          if (
            existing.mime === 'inode/directory' &&
            existing.sourceId &&
            (existing.sourceId !== value.sourceId ||
              existing.relativeScopeKey !== value.relativeScopeKey)
          ) {
            const oldScope = existing.relativeScopeKey ?? '';
            if (!ownerTransaction) throw new Error('KANBAN_ATTACHMENT_BIND_USE_C01');
            const children = tx
              .select()
              .from(ikuKanbanAttachment)
              .where(
                and(
                  ne(ikuKanbanAttachment.id, existing.id),
                  eq(ikuKanbanAttachment.mime, 'inode/directory'),
                  eq(ikuKanbanAttachment.sourceId, existing.sourceId),
                  oldScope
                    ? or(
                        eq(ikuKanbanAttachment.relativeScopeKey, oldScope),
                        sql`substr(${ikuKanbanAttachment.relativeScopeKey},1,length(${oldScope})+1)=${oldScope}||'/'`,
                      )
                    : ne(ikuKanbanAttachment.id, existing.id),
                ),
              )
              .all();
            for (const child of children)
              tx.update(ikuKanbanAttachment)
                .set({
                  sourceId: value.sourceId,
                  relativeScopeKey: [
                    value.relativeScopeKey,
                    child.relativeScopeKey === oldScope
                      ? ''
                      : child.relativeScopeKey!.slice(oldScope ? oldScope.length + 1 : 0),
                  ]
                    .filter(Boolean)
                    .join('/'),
                  identityKey: null,
                })
                .where(eq(ikuKanbanAttachment.id, child.id))
                .run();
          }
          const duplicate = duplicateAttachment(tx as unknown as typeof db, value, existing.id);
          tx.update(ikuKanbanAttachment)
            .set({
              itemId: value.itemId ?? null,
              sourceId: value.itemId ? null : (value.sourceId ?? null),
              relativeScopeKey: value.itemId ? null : (value.relativeScopeKey ?? ''),
              filename: value.filename,
              relPath: value.relPath,
              localPath: value.localPath ?? null,
              identityKey: value.identityKey ?? null,
              size: value.size,
              contentSha256:
                duplicate?.contentSha256 === value.contentSha256
                  ? null
                  : (value.contentSha256 ?? null),
              contentMtimeMs: value.contentMtimeMs ?? null,
            })
            .where(eq(ikuKanbanAttachment.id, existing.id))
            .run();
          continue;
        }
        const id = existing?.id ?? value.id;
        if (!existing)
          tx.insert(ikuKanbanAttachment)
            .values({
              ...value,
              id,
              directLink: false,
              createdAt: addedAt++,
              contentSha256: null,
            })
            .run();
        else if ((!existing.itemId && value.itemId) || (!existing.sourceId && value.sourceId))
          tx.update(ikuKanbanAttachment)
            .set({
              itemId: value.itemId ?? null,
              sourceId: value.itemId ? null : value.sourceId,
              relativeScopeKey: value.itemId ? null : value.relativeScopeKey,
            })
            .where(eq(ikuKanbanAttachment.id, existing.id))
            .run();
        const origins = folder!.directLink
          ? [{ folderAttachmentId: folder!.id, relativePath: '', included: true }]
          : attachmentOrigins(tx as unknown as typeof db, folder!.id);
        for (const origin of origins) {
          const memberPath = [origin.relativePath, relativePath].filter(Boolean).join('/');
          const excluded = tx
            .select({ id: ikuKanbanAttachment.id })
            .from(ikuKanbanAttachmentMember)
            .innerJoin(
              ikuKanbanAttachment,
              eq(ikuKanbanAttachment.id, ikuKanbanAttachmentMember.attachmentId),
            )
            .where(
              and(
                eq(ikuKanbanAttachmentMember.folderAttachmentId, origin.folderAttachmentId),
                eq(ikuKanbanAttachmentMember.included, false),
                eq(ikuKanbanAttachment.mime, 'inode/directory'),
                sql`(${memberPath}=${ikuKanbanAttachmentMember.relativePath} OR
              substr(${memberPath},1,length(${ikuKanbanAttachmentMember.relativePath})+1)=${ikuKanbanAttachmentMember.relativePath}||'/')`,
              ),
            )
            .get();
          tx.insert(ikuKanbanAttachmentMember)
            .values({
              folderAttachmentId: origin.folderAttachmentId,
              attachmentId: id,
              relativePath: memberPath,
              included: origin.included && !excluded,
            })
            .onConflictDoUpdate({
              target: [
                ikuKanbanAttachmentMember.folderAttachmentId,
                ikuKanbanAttachmentMember.attachmentId,
              ],
              set: { relativePath: memberPath },
            })
            .run();
        }
      }
      return;
    }
    if (request.action === 'edit') {
      const input = request.request;
      if (input.kind === 'file') {
        if (input.name !== undefined) throw new Error('KANBAN_ATTACHMENT_HOST_RENAME_REQUIRED');
        const current = tx
          .select()
          .from(ikuKanbanAttachment)
          .where(
            and(eq(ikuKanbanAttachment.id, input.id), eq(ikuKanbanAttachment.cardId, input.cardId)),
          )
          .get();
        if (!current) throw new Error('KANBAN_ATTACHMENT_MISSING');
        if (input.note !== undefined) throw new Error('FILE_FIELDS_USE_C01');
      } else {
        const current = tx.select().from(itemDetails).where(eq(itemDetails.id, input.cardId)).get();
        const key = ikuKanbanWebUrlKey(input.url);
        if (!current) throw new Error('KANBAN_REFERENCE_LINK_CHANGED');
        const links = current.referenceLinks ?? [];
        const index = links.findIndex((link) => ikuKanbanWebUrlKey(link.url) === key);
        const existing = links[index];
        if (input.bodyWeb) {
          if (
            !current.bodyFileItemId ||
            !readKnowledgeBodyWebUrls(tx, current.bodyFileItemId).some(
              (url) => ikuKanbanWebUrlKey(url) === key,
            )
          )
            throw new Error('KANBAN_REFERENCE_LINK_CHANGED');
        } else if (!existing || existing.bodyWeb) throw new Error('KANBAN_REFERENCE_LINK_CHANGED');
        const next = {
          ...(existing ?? {
            url: key,
            bodyWeb: true as const,
            title: request.fallbackTitle?.trim().slice(0, 300) || key.slice(0, 300),
          }),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
        };
        if (index < 0) links.push(next);
        else links[index] = next;
        applyMutationRecorded(tx as unknown as typeof db, {
          type: 'card.update',
          id: input.cardId,
          patch: { referenceLinks: links },
        });
      }
      return;
    }
    if (request.action === 'relocate' || request.action === 'vault-relocate') {
      const input = request.request;
      const manual = request.action === 'relocate' ? request.request : null;
      if (manual) {
        const current = tx
          .select()
          .from(ikuKanbanAttachment)
          .where(eq(ikuKanbanAttachment.id, manual.id))
          .get();
        if (
          !current ||
          current.cardId !== manual.cardId ||
          current.filename !== manual.from.filename ||
          current.relPath !== manual.from.relPath ||
          current.localPath !== manual.from.localPath
        )
          throw new Error('KANBAN_ATTACHMENT_CHANGED');
      }
      const local = (value: string) => {
        const relation = filesystemRelation(value, input.fromPath);
        return relation === 'SAME' || (input.directory && relation === 'CANDIDATE_CHILD_OF');
      };
      const relative = (value: string) =>
        input.fromRelative !== null &&
        (value === input.fromRelative ||
          (input.directory && value.startsWith(input.fromRelative + '/')));
      // Renaming is infrequent; filter on the Writer, not by copying the attachment catalog into UI.
      const pathColumn = physicalKeySQL(ikuKanbanAttachment.localPath);
      const fromPath = physicalPathKey(input.fromPath);
      const prefix = physicalChildPrefix(fromPath);
      const rows = tx
        .select()
        .from(ikuKanbanAttachment)
        .where(
          and(
            manual
              ? undefined
              : and(isNull(ikuKanbanAttachment.itemId), isNull(ikuKanbanAttachment.sourceId)),
            or(
              manual ? eq(ikuKanbanAttachment.id, manual.id) : undefined,
              sql`${pathColumn} = ${fromPath}`,
              ...(input.directory
                ? [sql`substr(${pathColumn}, 1, length(${prefix})) = ${prefix}`]
                : []),
              ...(input.fromRelative === null
                ? []
                : [
                    eq(ikuKanbanAttachment.relPath, input.fromRelative),
                    ...(input.directory
                      ? [
                          sql`substr(${ikuKanbanAttachment.relPath}, 1, (length(${input.fromRelative}) + 1)) = ${input.fromRelative + '/'}`,
                        ]
                      : []),
                  ]),
            ),
          ),
        )
        .all();
      const cards = new Set<string>();
      for (const row of rows) {
        if (manual && row.id === manual.id) {
          tx.update(ikuKanbanAttachment)
            .set({
              ...manual.to,
              identityKey: manual.to.localPath ? physicalPathKey(manual.to.localPath) : null,
            })
            .where(eq(ikuKanbanAttachment.id, row.id))
            .run();
        } else if (row.localPath && local(row.localPath)) {
          const path = input.toPath + row.localPath.slice(input.fromPath.length);
          const filename =
            row.localPath.length === input.fromPath.length
              ? (manual?.to.filename ?? basename(path))
              : row.filename;
          tx.update(ikuKanbanAttachment)
            .set({ localPath: path, identityKey: physicalPathKey(path), filename })
            .where(eq(ikuKanbanAttachment.id, row.id))
            .run();
          cards.add(row.cardId);
        } else if (!row.localPath && relative(row.relPath) && input.toRelative !== null) {
          if (
            !manual &&
            !matchesIkuKanbanManagedAttachmentPath(row, row.relPath, extname(row.filename))
          )
            continue;
          const suffix = row.relPath.slice(input.fromRelative!.length);
          const relPath = input.toRelative + suffix;
          const parts = relPath.split('/');
          const name = parts.at(-1)!;
          const filename =
            row.relPath === input.fromRelative && (manual || parts.at(-2) !== 'thumbnail')
              ? (manual?.to.filename ?? name)
              : row.filename;
          const staysManaged =
            manual ||
            matchesIkuKanbanManagedAttachmentPath(
              { id: row.id, filename },
              relPath,
              extname(filename),
            );
          // A native move out of private storage keeps the attachment, but drops managed delete rights.
          const localPath = staysManaged
            ? null
            : input.toPath + suffix.split('/').join(input.separator);
          tx.update(ikuKanbanAttachment)
            .set({
              relPath: localPath ? `links/${name}` : relPath,
              filename: localPath ? name : filename,
              ...(localPath ? { localPath, identityKey: physicalPathKey(localPath) } : {}),
            })
            .where(eq(ikuKanbanAttachment.id, row.id))
            .run();
          cards.add(row.cardId);
        }
      }
      if (input.fromRelative !== null && input.toRelative !== null)
        relocateIkuKanbanBodyPaths(tx, input.fromRelative, input.toRelative, input.directory);
      return manual ? undefined : [...cards];
    }
    if (request.action === 'web-link') {
      const link = v.parse(ikuKanbanReferenceLinksSchema, [request.link])[0]!;
      const value = request.attachment;
      if (value && value.cardId !== request.cardId)
        throw new Error('KANBAN_ATTACHMENT_OWNER_MISMATCH');
      return {
        attachmentId: saveWebLink(
          tx as unknown as typeof db,
          request.cardId,
          link,
          request.previousUrl,
          value
            ? () => {
                const existing = duplicateAttachment(tx as unknown as typeof db, value);
                if (existing) return existing.id;
                tx.insert(ikuKanbanAttachment)
                  .values({ ...value, createdAt: nextIkuKanbanAttachmentTime(tx, value.cardId) })
                  .run();
                const owner = tx
                  .select({ boardId: ikuKanbanList.boardId })
                  .from(itemDetails)
                  .innerJoin(ikuKanbanList, eq(ikuKanbanList.id, itemDetails.listId))
                  .where(eq(itemDetails.id, request.cardId))
                  .get();
                logActivity(tx as unknown as typeof db, {
                  boardId: owner?.boardId ?? null,
                  cardId: request.cardId,
                  type: 'attachment-added',
                  data: { ...attachmentActivityData(value), sourceUrl: link.url },
                });
                return value.id;
              }
            : undefined,
        ),
      };
    }
    if (request.action === 'fingerprint') {
      const value = request.attachment;
      const current = tx
        .select()
        .from(ikuKanbanAttachment)
        .where(eq(ikuKanbanAttachment.id, value.id))
        .get();
      if (!current || current.cardId !== value.cardId)
        throw new Error('KANBAN_ATTACHMENT_OWNER_MISMATCH');
      const existing = duplicateAttachment(tx as unknown as typeof db, value, value.id);
      tx.update(ikuKanbanAttachment)
        .set({
          contentSha256: existing ? null : (value.contentSha256 ?? null),
          contentMtimeMs: value.contentMtimeMs ?? null,
          identityKey: existing ? null : (value.identityKey ?? null),
          size: value.size,
        })
        .where(eq(ikuKanbanAttachment.id, value.id))
        .run();
      return existing ?? { ...current, ...value };
    }
    if (request.action === 'create') {
      const value: IkuKanbanAttachmentMetadata = request.attachment;
      const owner = tx
        .select({ boardId: ikuKanbanList.boardId })
        .from(itemDetails)
        .leftJoin(ikuKanbanList, eq(ikuKanbanList.id, itemDetails.listId))
        .where(eq(itemDetails.id, value.cardId))
        .get();
      if (!owner) throw new Error('card not found');
      const existing = duplicateAttachment(tx as unknown as typeof db, value);
      if (existing) {
        if (!existing.directLink) {
          tx.update(ikuKanbanAttachment)
            .set({ directLink: true })
            .where(eq(ikuKanbanAttachment.id, existing.id))
            .run();
          existing.directLink = true;
        }
        if (value.localPath && (!existing.localPath || (value.itemId && !existing.itemId))) {
          // An explicitly selected original replaces the reference, never deletes the old copy.
          const link = {
            filename: value.filename,
            relPath: value.relPath,
            localPath: value.localPath,
            identityKey: value.identityKey ?? null,
            ...(value.itemId
              ? { itemId: value.itemId, sourceId: null, relativeScopeKey: null }
              : {}),
            contentMtimeMs: value.contentMtimeMs ?? null,
            size: value.size,
          };
          tx.update(ikuKanbanAttachment)
            .set(link)
            .where(eq(ikuKanbanAttachment.id, existing.id))
            .run();
          return { ...existing, ...link };
        }
        return existing;
      }
      tx.insert(ikuKanbanAttachment)
        .values({ ...value, createdAt: nextIkuKanbanAttachmentTime(tx, value.cardId) })
        .run();
      logActivity(tx as unknown as typeof db, {
        boardId: owner.boardId,
        cardId: value.cardId,
        type: 'attachment-added',
        data: attachmentActivityData(value),
      });
      return tx
        .select()
        .from(ikuKanbanAttachment)
        .where(eq(ikuKanbanAttachment.id, value.id))
        .get()!;
    }
    const input = request.request;
    const current = tx.select().from(itemDetails).where(eq(itemDetails.id, input.cardId)).get();
    if (!current) throw new Error('card not found');
    const known = new Set((current.requirements ?? []).map((r) => r.number));
    if (input.requirementNumbers?.some((number) => !known.has(number)))
      throw new Error('Unknown requirement on this card');
    const valid = new Set(
      tx
        .select({ id: ikuKanbanAttachment.id })
        .from(ikuKanbanAttachment)
        .where(
          and(
            eq(ikuKanbanAttachment.cardId, input.cardId),
            eq(ikuKanbanAttachment.purpose, 'delivery'),
          ),
        )
        .all()
        .map((a) => a.id),
    );
    const ids = [...new Set(input.attachmentIds)];
    if (ids.some((id) => !valid.has(id)))
      throw new Error('batch contains an attachment outside this card or a reference input');
    const previous = current.attachmentBatches ?? [];
    const existing =
      input.batchNumber === undefined
        ? undefined
        : previous.find((b) => b.number === input.batchNumber);
    if (input.batchNumber !== undefined && !existing) throw new Error('delivery batch not found');
    if (
      existing &&
      (existing.attachmentIds.length !== ids.length ||
        ids.some((id) => !existing.attachmentIds.includes(id)))
    )
      throw new Error('Preserve historical batch file membership; record a new delivery instead');
    const batch = {
      number: existing?.number ?? previous.reduce((n, b) => Math.max(n, b.number), 0) + 1,
      name: input.name,
      attachmentIds: ids,
      createdAt: existing?.createdAt ?? Date.now(),
      ...(input.requirementNumbers !== undefined
        ? { requirementNumbers: input.requirementNumbers }
        : existing?.requirementNumbers
          ? { requirementNumbers: existing.requirementNumbers }
          : {}),
      ...(input.revisions !== undefined
        ? { revisions: input.revisions }
        : existing?.revisions
          ? { revisions: existing.revisions }
          : {}),
    };
    tx.update(itemDetails)
      .set({
        attachmentBatches: existing
          ? previous.map((b) => (b.number === existing.number ? batch : b))
          : [...previous, batch],
        updatedAt: Date.now(),
      })
      .where(eq(itemDetails.id, input.cardId))
      .run();
    const owner = tx
      .select({ boardId: ikuKanbanList.boardId })
      .from(ikuKanbanList)
      .where(eq(ikuKanbanList.id, current.listId ?? ''))
      .get();
    logActivity(tx as unknown as typeof db, {
      boardId: owner?.boardId ?? null,
      cardId: input.cardId,
      type: 'attachment-batch-recorded',
      data: { number: batch.number, name: batch.name, count: ids.length },
    });
    return {
      ...batch,
      changes: {
        kind: 'DOMAINS' as const,
        scopes: [
          {
            detailIds: [input.cardId],
            boardIds: owner?.boardId ? [owner.boardId] : [],
            domains: ['identity', 'attachments', 'activity'] as const,
          },
        ],
      },
    };
  };
  return ownerTransaction ? mutate(ownerTransaction) : db.transaction(mutate);
}
