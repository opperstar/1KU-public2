/** Session-owned coordination only; Product owns records, bodyFiles owns coordinates and IO. */
import {
  filesystemRelation,
  hasHiddenPathSegment,
  physicalChild,
  physicalPathKey,
} from '@/core/sources/physical-path';
import type { ProductWorkerBridge } from '@/data/knowledge/product-worker-bridge';
import type { IkuKanbanAttachment } from '@/core/1ku-kanban/card-detail-contract';
import {
  ikuKanbanAttachmentExportSchema,
  ikuKanbanAttachmentEditSchema,
  type IkuKanbanAttachmentAddRequest,
  type IkuKanbanAttachmentRecoveryTarget,
} from '@/core/1ku-kanban/attachment-contract';
import type {
  createKanbanBodyFiles,
  createProductSourcePlatformCapabilities,
} from './product-source-platform-capabilities';
import * as v from 'valibot';
import { basename, dirname, join, relative, sep } from 'node:path';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import { fileFieldTarget } from '@/core/items/file-fields-contract';
import type { KnowledgeItemReference } from '@/core/knowledge/knowledge-item-reference';
import { parseSourceId } from '@/core/knowledge/product-model';
import type {
  ProductSourceIngestionRuntime,
  CommittedSourceIngestion,
} from '@/app/wiring/product-source-ingestion-runtime';
import { attachmentMime } from './kanban-attachment-files';
import { MAX_KNOWLEDGE_QUERY_LIMIT } from '@/core/knowledge/query-contract';
import { IKU_KANBAN_ATTACHMENT_ADD_CANCELED } from '@/core/1ku-kanban/kanban-contract';
import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
import { NativeFileUnavailableError } from '@/core/knowledge/native-file-open';
import { parseRelativeLocatorScopeKey } from '@/core/sources/relative-locator-key';

const reportRollbackFailure = (cause: unknown) =>
  runtimeDiagnostics.error('IKU_UNCOMMITTED_COVER_CLEANUP_FAILED', cause);

export function createKanbanAttachmentActions(
  product: ProductWorkerBridge,
  files: ReturnType<typeof createKanbanBodyFiles>,
  picker: ReturnType<typeof createProductSourcePlatformCapabilities>,
  signal: AbortSignal,
  recovery: Pick<
    ProductSourceIngestionRuntime,
    | 'admitPhysicalTarget'
    | 'refreshSourceConsumers'
    | 'queryProductTargetRecovery'
    | 'locateProductTarget'
    | 'relinkProductTargets'
    | 'rebindSource'
    | 'ingestSource'
    | 'writeFileFields'
    | 'bindIkuKanbanAttachmentTarget'
    | 'refreshItems'
  > &
    Partial<
      Pick<
        ProductSourceIngestionRuntime,
        'readItemDisplayLocations' | 'reconcileUncommittedCover' | 'resolveItemFile'
      >
    >,
  documentWrite: <T>(operation: () => Promise<T>) => Promise<T>,
  prepareReferences?: (
    cardId: string,
    target: IkuKanbanAttachmentRecoveryTarget,
    filename: string,
  ) => Promise<{
    commit(destination: string): Promise<void>;
    rollback(): Promise<void>;
  }>,
  readWebPreviewTitle?: (url: string) => Promise<string | null>,
) {
  const renaming = new Set<string>();
  const resolveBodyAttachment = picker.resolveBodyAttachment;
  type Attachment = IkuKanbanAttachment & { cardId: string };
  type Projection = {
    item: Awaited<ReturnType<ProductWorkerBridge['readItemsById']>>[number];
    path: string;
  };
  const displayLocations = (items: readonly Projection['item'][]) =>
    recovery
      .readItemDisplayLocations?.(
        items.map((item) => ({
          itemId: item.itemId,
          sourceId: item.sourceId,
          relativeLocator: item.relativeLocatorKey,
          assetKind: item.assetKind,
          availability: item.continuity === 'PRESENT' ? 'PRESENT' : 'MISSING_ON_DEVICE',
        })),
      )
      .catch(() => []);
  // Resolve only the requested targets; the list projection belongs to DetailPanel.
  const readBodySource = async (cardId: string, requested: readonly string[]) => {
    const card = await product.getIkuKanbanCard(cardId, []);
    if (!card?.bodyFileItemId) return;
    const itemId = parseItemId(card.bodyFileItemId);
    const items = await product.readItemsById([itemId]);
    const location = (await displayLocations(items))?.[0]?.location;
    if (!location) return;
    const targets = new Set<string>();
    for (let offset = 0; offset < requested.length; offset += 128) {
      for (const target of await product.readAttachmentTargets(
        itemId,
        requested.slice(offset, offset + 128),
      ))
        targets.add(target);
    }
    return { itemId, location, targets };
  };
  type Roots = Map<
    string,
    Promise<import('@/core/knowledge/product-source-contract').ProductTargetRecovery>
  >;
  const rootFor = (sourceId: string, roots: Roots) => {
    let pending = roots.get(sourceId);
    if (!pending) {
      pending = recovery.queryProductTargetRecovery(parseSourceId(sourceId));
      roots.set(sourceId, pending);
    }
    return pending;
  };
  const itemTarget = async (
    itemId: string,
    roots: Roots,
    projections?: ReadonlyMap<string, Projection>,
    visibleOnly = false,
  ) => {
    const projection = projections?.get(itemId);
    const item =
      projection?.item ?? (await product.readItemsById([parseItemId(itemId)], visibleOnly))[0];
    if (!item) return null;
    const [display] = projections ? [] : ((await displayLocations([item])) ?? []);
    const projectedPath = projection?.path ?? display?.location.path;
    const root = projectedPath === undefined ? await rootFor(item.sourceId, roots) : undefined;
    const path = files.absoluteTargetPath(
      projectedPath ??
        (root!.targetKind === 'FILE'
          ? root!.oldPath
          : join(root!.oldPath, ...item.relativeLocatorKey.split('/'))),
    );
    return { item, path };
  };
  const targetSnapshot = async (
    attachment: Attachment,
    roots: Roots = new Map(),
    projections?: ReadonlyMap<string, Projection>,
    managedReference = true,
  ): Promise<Attachment> => {
    if (attachment.itemId) {
      const target = await itemTarget(attachment.itemId, roots, projections);
      if (!target) return { ...attachment, availability: 'MISSING_ON_DEVICE' };
      const { item, path } = target;
      const managed =
        managedReference &&
        !attachment.localPath &&
        path === files.recordedAttachmentPath(attachment);
      return {
        ...attachment,
        filename: managed ? attachment.filename : basename(path),
        localPath: managed ? null : path,
        sourceId: item.sourceId,
        size: item.sizeBytes,
        contentSha256:
          item.contentSha256 ??
          (item.mtimeMs === attachment.contentMtimeMs && item.sizeBytes === attachment.size
            ? (attachment.contentSha256 ?? null)
            : null),
        contentMtimeMs: item.mtimeMs,
      };
    }
    if (attachment.sourceId) {
      const root = await rootFor(attachment.sourceId, roots);
      const path = files.absoluteTargetPath(
        join(root.oldPath, ...(attachment.relativeScopeKey ?? '').split('/')),
      );
      return { ...attachment, filename: basename(path), localPath: path };
    }
    return attachment;
  };
  const attachmentMetadata = (
    attachment: Attachment,
  ): import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata => ({
    ...attachment,
    purpose: attachment.purpose ?? 'delivery',
    sourceId: attachment.itemId ? null : (attachment.sourceId ?? null),
    identityKey: attachment.localPath ? physicalPathKey(attachment.localPath) : null,
  });
  const bindTarget = async (
    attachment: Attachment,
    admitted: import('@/core/knowledge/product-source-contract').ProductRecoverySource,
  ) => {
    const projected = await targetSnapshot({
      ...attachment,
      itemId: admitted.itemId ?? null,
      sourceId: admitted.itemId ? null : admitted.sourceId,
      relativeScopeKey: admitted.itemId ? null : '',
    });
    await recovery.bindIkuKanbanAttachmentTarget(attachmentMetadata(projected));
    return projected;
  };
  const prepareAttachment = async (
    attachment: Attachment,
    roots: Roots = new Map(),
    callerSignal = signal,
    projections?: ReadonlyMap<string, Projection>,
  ) => {
    callerSignal.throwIfAborted();
    const current = await targetSnapshot(attachment, roots, projections);
    const display = await files.attachmentDisplay(current);
    callerSignal.throwIfAborted();
    return { ...current, ...display };
  };
  const syncFolder = async (
    folder: Attachment,
    itemIds?: readonly string[],
    sourceId = folder.sourceId!,
    roots: Roots = new Map(),
    syncedItemIds?: Set<ItemId>,
  ) => {
    if (
      !folder.sourceId ||
      hasHiddenPathSegment(folder.relativeScopeKey) ||
      (!folder.directLink && folder.relativeScopeKey)
    )
      return;
    const root = await rootFor(folder.sourceId, roots);
    const base = files.absoluteTargetPath(
      join(root.oldPath, ...(folder.relativeScopeKey ?? '').split('/')),
    );
    let after: string | undefined;
    let offset = 0;
    for (;;) {
      const items = itemIds
        ? await product.readItemsById(itemIds.slice(offset, offset + 1000).map(parseItemId), true)
        : await product.readIkuKanbanSourceItemPage(sourceId, after);
      const values: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata[] =
        [];
      const directories = new Set<string>();
      const flush = async () => {
        if (!values.length) return;
        await product.syncIkuKanbanFolderAttachments(
          folder.id,
          values.splice(0).map((attachment) => ({
            attachment,
            relativePath: relative(base, attachment.localPath!).split(sep).join('/'),
          })),
        );
      };
      for (const item of items) {
        const present =
          'continuity' in item ? item.continuity === 'PRESENT' : item.presence === 'PRESENT';
        if (!present) continue;
        const itemRoot = await rootFor(item.sourceId, roots);
        const path = files.absoluteTargetPath(
          itemRoot.targetKind === 'FILE'
            ? itemRoot.oldPath
            : join(itemRoot.oldPath, ...item.relativeLocatorKey.split('/')),
        );
        if (!physicalChild(base, path)) continue;
        const local = relative(base, path);
        values.push({
          id: crypto.randomUUID(),
          cardId: folder.cardId,
          filename: basename(path),
          relPath: `links/${basename(path)}`,
          localPath: path,
          itemId: item.itemId,
          sourceId: null,
          mime: attachmentMime(path),
          size: item.sizeBytes,
          contentMtimeMs: item.mtimeMs,
          identityKey: physicalPathKey(path),
          purpose: folder.purpose ?? 'reference',
          sourceUrl: null,
          sourceTitle: null,
          directLink: false,
        });
        syncedItemIds?.add(parseItemId(item.itemId));
        if (values.length === 1000) await flush();
        for (let directory = dirname(local); directory !== '.'; directory = dirname(directory)) {
          if (directories.has(directory)) continue;
          directories.add(directory);
          const directoryPath = join(base, directory);
          values.push({
            id: crypto.randomUUID(),
            cardId: folder.cardId,
            filename: basename(directoryPath),
            relPath: `links/${basename(directoryPath)}`,
            localPath: directoryPath,
            sourceId: folder.sourceId,
            relativeScopeKey: [folder.relativeScopeKey, directory.split(sep).join('/')]
              .filter(Boolean)
              .join('/'),
            mime: 'inode/directory',
            size: null,
            identityKey: physicalPathKey(directoryPath),
            purpose: folder.purpose ?? 'reference',
            sourceUrl: null,
            sourceTitle: null,
            directLink: false,
          });
          if (values.length === 1000) await flush();
        }
      }
      await flush();
      if (itemIds) {
        offset += 1000;
        if (offset >= itemIds.length) break;
      } else {
        if (items.length < 1000) break;
        after = items.at(-1)!.itemId;
      }
    }
  };
  const activityAttachment = async (cardId: string, activityId: string): Promise<Attachment> => {
    signal.throwIfAborted();
    const activity = await product.getIkuKanbanActivityFile(cardId, activityId);
    const data = activity?.data as Record<string, unknown> | null;
    if (
      !activity ||
      !['attachment-added', 'attachment-removed'].includes(activity.type) ||
      !data ||
      typeof data.attachmentId !== 'string' ||
      typeof data.filename !== 'string'
    )
      throw new NativeFileUnavailableError();
    const existing = await product.getIkuKanbanAttachment(data.attachmentId);
    let attachment: Attachment;
    if (existing?.cardId === cardId) attachment = await prepareAttachment(existing);
    else {
      const itemId = typeof data.itemId === 'string' ? parseItemId(data.itemId) : null;
      const sourceId = typeof data.sourceId === 'string' ? parseSourceId(data.sourceId) : null;
      if (!itemId && !sourceId) throw new NativeFileUnavailableError();
      const seed: Attachment = {
        id: data.attachmentId,
        cardId,
        filename: data.filename,
        relPath: '',
        itemId,
        sourceId,
        relativeScopeKey:
          typeof data.relativeScopeKey === 'string'
            ? parseRelativeLocatorScopeKey(data.relativeScopeKey)
            : null,
        mime: sourceId && !itemId ? 'inode/directory' : attachmentMime(data.filename),
        size: null,
        sourceUrl: null,
        sourceTitle: null,
        createdAt: activity.createdAt,
      };
      attachment = await targetSnapshot(seed, undefined, undefined, false);
      attachment.availability = await files.attachmentAvailability(attachment);
    }
    signal.throwIfAborted();
    if (attachment.availability !== 'PRESENT') throw new NativeFileUnavailableError();
    return attachment;
  };
  const ownedAttachment = async (cardId: string, id: string, activityId?: string) => {
    signal.throwIfAborted();
    if (activityId) {
      const attachment = await activityAttachment(cardId, activityId);
      if (attachment.id !== id) throw new NativeFileUnavailableError();
      return attachment;
    }
    const attachment = await product.getIkuKanbanAttachment(id);
    signal.throwIfAborted();
    if (!attachment || attachment.cardId !== cardId) throw new Error('KANBAN_ATTACHMENT_MISSING');
    return prepareAttachment(attachment);
  };
  const bodyAttachmentPath = async (cardId: string, item: KnowledgeItemReference) => {
    signal.throwIfAborted();
    const owner = (await product.readIkuKanbanBodies('attachment', cardId))[0];
    if (
      !owner?.bodyFileItemId ||
      !(
        await product.readBodyAttachments(
          parseItemId(owner.bodyFileItemId),
          parseItemId(item.itemId),
        )
      ).some(
        ({ reference }) => reference.itemId === item.itemId && reference.sourceId === item.sourceId,
      )
    )
      throw new NativeFileUnavailableError();
    const target = await itemTarget(item.itemId, new Map());
    if (!target || target.item.sourceId !== item.sourceId) throw new NativeFileUnavailableError();
    signal.throwIfAborted();
    return target.path;
  };
  const resolveAttachmentPath = async (
    cardId: string,
    id: string | KnowledgeItemReference,
    activityId?: string,
  ) =>
    typeof id === 'string'
      ? files.attachmentPath(await ownedAttachment(cardId, id, activityId))
      : bodyAttachmentPath(cardId, id);
  const findDuplicate = async (
    cardId: string,
    identity: {
      contentSha256?: string | null | undefined;
      contentMtimeMs?: number | null | undefined;
      identityKey?: string | null | undefined;
      size: number | null;
    },
    workSignal = signal,
  ) => {
    const card = await product.getIkuKanbanCard(cardId, ['attachments']);
    if (!card) throw new Error('KANBAN_CARD_MISSING');
    const candidates = card.attachments.toSorted(
      (a, b) =>
        Number(b.identityKey === identity.identityKey) -
          Number(a.identityKey === identity.identityKey) ||
        Number(b.contentSha256 === identity.contentSha256) -
          Number(a.contentSha256 === identity.contentSha256),
    );
    const roots: Roots = new Map();
    for (const candidate of candidates) {
      workSignal.throwIfAborted();
      const attachment = await targetSnapshot({ ...candidate, cardId }, roots);
      const samePath =
        identity.identityKey &&
        attachment.localPath &&
        physicalPathKey(attachment.localPath) === identity.identityKey;
      if (
        !samePath &&
        (!identity.contentSha256 || (!attachment.localPath && attachment.size !== identity.size))
      )
        continue;
      try {
        const digest = samePath
          ? identity
          : await files.fingerprintAttachment(attachment, workSignal, identity.size);
        if (!digest || (!samePath && digest.size !== identity.size)) continue;
        const current =
          digest.contentSha256 !== attachment.contentSha256 ||
          digest.contentMtimeMs !== attachment.contentMtimeMs ||
          digest.identityKey !== attachment.identityKey
            ? await product.refreshIkuKanbanAttachmentIdentity({
                ...attachment,
                ...digest,
                cardId,
                purpose: attachment.purpose ?? 'delivery',
              })
            : attachment;
        if (samePath || digest.contentSha256 === identity.contentSha256) return current;
      } catch (cause) {
        workSignal.throwIfAborted();
        if (
          !['ENOENT', 'EACCES', 'KANBAN_ATTACHMENT_PATH_INVALID'].includes(
            (cause as NodeJS.ErrnoException).code ?? (cause as Error).message,
          )
        )
          throw cause;
      }
    }
    return null;
  };
  const register = async <T extends { id: string }>(
    cardId: string,
    purpose: 'delivery' | 'reference',
    prepare: (
      record: import('@/core/1ku-kanban/body-contract').IkuKanbanBodyRecord,
      id: string,
    ) => Promise<Omit<
      IkuKanbanAttachment,
      'id' | 'createdAt' | 'sourceUrl' | 'sourceTitle'
    > | null>,
    commit: (
      metadata: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata,
    ) => Promise<T>,
    id = crypto.randomUUID(),
    workSignal = signal,
    cover = false,
  ) => {
    workSignal.throwIfAborted();
    const record = (await product.readIkuKanbanBodies('attachment', cardId))[0];
    if (!record) throw new Error('KANBAN_CARD_MISSING');
    workSignal.throwIfAborted();
    const prepared = await prepare(record, id);
    if (!prepared) return null;
    let metadata = prepared;
    const discard = async () => {
      const absent = await files.removeUncommittedAttachment(
        {
          ...metadata,
          id,
          createdAt: 0,
          sourceUrl: null,
          sourceTitle: null,
        },
        cover,
      );
      if (cover && absent) await recovery.reconcileUncommittedCover?.(metadata.relPath);
    };
    let attachment: T;
    try {
      workSignal.throwIfAborted();
      if (!metadata.itemId && !metadata.sourceId) {
        const admitted = await recovery.admitPhysicalTarget(
          files.recordedAttachmentPath({
            ...metadata,
            id,
            createdAt: 0,
            sourceUrl: null,
            sourceTitle: null,
          }),
          workSignal,
        );
        metadata = {
          ...metadata,
          itemId: admitted.itemId ?? null,
          sourceId: admitted.itemId ? null : admitted.sourceId,
          relativeScopeKey: admitted.itemId ? null : '',
        };
      }
      workSignal.throwIfAborted();
      attachment = await commit({
        ...metadata,
        id,
        cardId,
        purpose,
        sourceUrl: null,
        sourceTitle: null,
      });
    } catch (cause) {
      // A failed reply is not a rollback; never remove an accepted copy.
      const rollback = async () => {
        const current = await product.getIkuKanbanAttachment(id);
        if (current?.cardId !== cardId) await discard();
      };
      if (cover) await rollback().catch(reportRollbackFailure);
      else await rollback();
      throw cause;
    }
    if (attachment.id !== id) {
      if (cover) await discard().catch(reportRollbackFailure);
      else await discard();
    }
    return attachment;
  };
  let exporting = false;
  return {
    async prepareAttachments(
      cardId: string,
      callerSignal: AbortSignal,
      onPrepared: (attachment: IkuKanbanAttachment) => void,
      attachmentIds?: readonly string[],
      body?: {
        targets: readonly string[];
        onPrepared(target: string, present: boolean): void;
      },
    ) {
      const workSignal = AbortSignal.any([signal, callerSignal]);
      workSignal.throwIfAborted();
      const attachments = attachmentIds
        ? await product.getIkuKanbanAttachments(cardId, [...new Set(attachmentIds)])
        : ((await product.getIkuKanbanCard(cardId, ['attachments']))?.attachments ?? []);
      const publish = (attachment: IkuKanbanAttachment) => {
        if (!workSignal.aborted) onPrepared(attachment);
      };
      for (const attachment of attachments)
        publish({
          ...attachment,
          processing: attachment.itemId || attachment.sourceId ? 'checking' : 'preparing',
        });
      const roots: Roots = new Map(),
        projections = new Map<string, Projection>();
      const ids = [
        ...new Set(attachments.flatMap((a) => (a.itemId ? [parseItemId(a.itemId)] : []))),
      ];
      if (recovery.readItemDisplayLocations)
        for (let offset = 0; offset < ids.length; offset += MAX_KNOWLEDGE_QUERY_LIMIT) {
          workSignal.throwIfAborted();
          const items = await product.readItemsById(
            ids.slice(offset, offset + MAX_KNOWLEDGE_QUERY_LIMIT),
          );
          const locations = (await displayLocations(items)) ?? [];
          const byId = new Map(items.map((item) => [item.itemId, item]));
          for (const { itemId, location } of locations)
            projections.set(itemId, {
              item: byId.get(itemId)!,
              path: files.absoluteTargetPath(location.path),
            });
        }
      let next = 0;
      const bodySource =
        resolveBodyAttachment && body?.targets.length
          ? await readBodySource(cardId, body.targets)
          : undefined;
      const bodyTargets = bodySource
        ? [...new Set(body!.targets)].filter((target) => bodySource.targets.has(target))
        : [];
      // Finite workers belong to this card request; no session queue or persistent cache.
      const results = await Promise.allSettled(
        Array.from({ length: Math.min(4, attachments.length + bodyTargets.length) }, async () => {
          while (!workSignal.aborted) {
            const index = next++;
            const attachment = attachments[index];
            if (!attachment) {
              const target = bodyTargets[index - attachments.length];
              if (!target || !bodySource || !resolveBodyAttachment) return;
              try {
                const path = await resolveBodyAttachment(
                  bodySource.location,
                  target,
                  undefined,
                  workSignal,
                );
                if (!workSignal.aborted) body?.onPrepared(target, path !== null);
              } catch (cause) {
                if (!workSignal.aborted)
                  runtimeDiagnostics.error('KANBAN_BODY_ATTACHMENT_CHECK_FAILED', cardId, cause);
              }
              continue;
            }
            try {
              const prepared = await prepareAttachment(
                { ...attachment, cardId },
                roots,
                workSignal,
                projections,
              );
              publish({ ...prepared, processing: undefined });
            } catch (cause) {
              if (workSignal.aborted) return;
              runtimeDiagnostics.error(
                'KANBAN_ATTACHMENT_PREPARATION_FAILED',
                attachment.id,
                cause,
              );
              const availability = await files.attachmentAvailability(attachment);
              publish({ ...attachment, availability, processing: undefined });
            }
          }
        }),
      );
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    },
    async synchronizeSource(
      ingestion: CommittedSourceIngestion & {
        readonly itemIds?: readonly ItemId[];
      },
      readTarget = recovery.queryProductTargetRecovery,
      onSyncedItems?: (itemIds: readonly ItemId[]) => void,
    ) {
      const synchronize = async (itemIds: typeof ingestion.itemIds) => {
        const targets = await product.readIkuKanbanSourceAttachments([ingestion.sourceId], itemIds);
        if (!targets.length) return [];
        // This is the original accepted post-commit continuation, including its close/drain reader.
        const roots: Roots = new Map(
          await Promise.all(
            [
              ...new Set([
                ingestion.sourceId,
                ...targets.flatMap((target) => (target.sourceId ? [target.sourceId] : [])),
              ]),
            ].map(
              async (sourceId) =>
                [sourceId, Promise.resolve(await readTarget(parseSourceId(sourceId)))] as const,
            ),
          ),
        );
        const cards = new Set<string>();
        const syncedItems = onSyncedItems ? new Set<ItemId>() : undefined;
        for (const attachment of targets) {
          cards.add(attachment.cardId);
          try {
            if (attachment.sourceId && !attachment.itemId)
              await syncFolder(attachment, itemIds, ingestion.sourceId, roots, syncedItems);
            else {
              const projected = await targetSnapshot(attachment, roots);
              if (
                projected.localPath !== attachment.localPath ||
                projected.filename !== attachment.filename
              )
                await recovery.bindIkuKanbanAttachmentTarget(attachmentMetadata(projected));
              if (attachment.itemId) syncedItems?.add(parseItemId(attachment.itemId));
            }
          } catch (cause) {
            if ((cause as Error).message !== 'KANBAN_ATTACHMENT_FOLDER_UNLINKED') throw cause;
          }
        }
        if (syncedItems?.size) onSyncedItems?.([...syncedItems]);
        return [...cards];
      };
      try {
        return await synchronize(ingestion.itemIds);
      } catch (cause) {
        if (signal.aborted && cause === signal.reason) return [];
        runtimeDiagnostics.error('KANBAN_ATTACHMENT_MEMBERSHIP_RETRY', ingestion.sourceId, cause);
        if (signal.aborted) return [];
        // Replay committed catalog facts once; no filesystem scan, timer, or extra queue.
        return synchronize(undefined);
      }
    },
    async refreshAttachment(
      cardId: string,
      id: IkuKanbanAttachmentRecoveryTarget,
      callerSignal?: AbortSignal,
    ) {
      if (typeof id !== 'string') {
        const workSignal = callerSignal ? AbortSignal.any([signal, callerSignal]) : signal;
        workSignal.throwIfAborted();
        if (id.itemId !== undefined) {
          const itemId = parseItemId(id.itemId);
          const owner = (await product.readIkuKanbanBodies('attachment', cardId))[0];
          if (!owner?.bodyFileItemId) throw new Error('KANBAN_BODY_REFERENCE_NOT_FOUND');
          const bodyId = parseItemId(owner.bodyFileItemId);
          const readBound = async () =>
            (await product.readBodyAttachments(bodyId, itemId)).find(
              (entry) =>
                entry.reference.itemId === itemId &&
                (entry.targets ?? [entry.target]).includes(id.bodyTarget),
            );
          if (!(await readBound())) throw new Error('KANBAN_BODY_REFERENCE_NOT_FOUND');
          workSignal.throwIfAborted();
          await recovery.refreshItems([itemId]);
          workSignal.throwIfAborted();
          const refreshed = await readBound();
          workSignal.throwIfAborted();
          return refreshed?.reference.availability ?? 'MISSING_ON_DEVICE';
        }
        if (!resolveBodyAttachment) throw new Error('KANBAN_BODY_REFERENCE_RESOLVER_UNAVAILABLE');
        const source = await readBodySource(cardId, [id.bodyTarget]);
        if (!source?.targets.has(id.bodyTarget)) throw new Error('KANBAN_BODY_REFERENCE_NOT_FOUND');
        const path = await resolveBodyAttachment(
          source.location,
          id.bodyTarget,
          undefined,
          workSignal,
        );
        workSignal.throwIfAborted();
        if (!path) return 'MISSING_ON_DEVICE' as const;
        await recovery.refreshItems([source.itemId]);
        return 'PRESENT' as const;
      }
      const attachment = await ownedAttachment(cardId, id);
      if (attachment.sourceId) {
        await recovery.ingestSource(parseSourceId(attachment.sourceId));
        if (attachment.mime === 'inode/directory') await syncFolder(attachment);
      }
      return files.attachmentAvailability(await targetSnapshot(attachment));
    },
    async locateAttachment(
      cardId: string,
      id: IkuKanbanAttachmentRecoveryTarget,
      callerSignal: AbortSignal,
    ) {
      if (typeof id !== 'string') {
        if (!prepareReferences) throw new Error('KANBAN_BODY_REFERENCE_WRITER_UNAVAILABLE');
        const workSignal = AbortSignal.any([signal, callerSignal]);
        workSignal.throwIfAborted();
        const source = await readBodySource(cardId, [id.bodyTarget]);
        if (!source?.targets.has(id.bodyTarget)) throw new Error('KANBAN_BODY_REFERENCE_NOT_FOUND');
        const destination = await picker.pickProductTarget(
          'FILE',
          dirname(files.absoluteTargetPath(source.location.path)),
          workSignal,
        );
        if (!destination) return false;
        return documentWrite(async () => {
          workSignal.throwIfAborted();
          const references = await prepareReferences(cardId, id, basename(destination));
          workSignal.throwIfAborted();
          await references.commit(destination);
          return true;
        });
      }
      const raw = await product.getIkuKanbanAttachment(id);
      if (!raw || raw.cardId !== cardId) throw new Error('KANBAN_ATTACHMENT_MISSING');
      const attachment = await targetSnapshot(raw);
      const scopedDirectory =
        attachment.mime === 'inode/directory' && !!attachment.relativeScopeKey;
      const members = scopedDirectory ? await product.readIkuKanbanFolderMembers(id) : [];
      const target =
        attachment.sourceId && !scopedDirectory
          ? parseSourceId(attachment.sourceId)
          : {
              recordedPath: files.recordedAttachmentPath(attachment),
              targetKind:
                attachment.mime === 'inode/directory' ? ('DIRECTORY' as const) : ('FILE' as const),
              ...(scopedDirectory
                ? {
                    items: members.flatMap((member) =>
                      member.attachment.itemId
                        ? [
                            {
                              itemId: parseItemId(member.attachment.itemId),
                              relativeLocatorKey: member.relativePath,
                            },
                          ]
                        : [],
                    ),
                  }
                : {}),
            };
      const changed = await recovery.locateProductTarget(
        target,
        attachment.itemId ? parseItemId(attachment.itemId) : undefined,
        AbortSignal.any([signal, callerSignal]),
      );
      if (!changed) return false;
      if (typeof changed === 'object') await bindTarget(raw, changed);
      else
        await recovery.bindIkuKanbanAttachmentTarget(attachmentMetadata(await targetSnapshot(raw)));
      const updated = await product.getIkuKanbanAttachment(id);
      if (updated?.sourceId) {
        await recovery.refreshSourceConsumers(parseSourceId(updated.sourceId));
        await syncFolder(updated);
      }
      return true;
    },
    async editAttachment(
      raw: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentEdit,
    ) {
      const input = v.parse(ikuKanbanAttachmentEditSchema, raw);
      signal.throwIfAborted();
      if (input.kind === 'web') {
        const fallbackTitle =
          input.bodyWeb && input.title === undefined
            ? await readWebPreviewTitle?.(input.url).catch(() => null)
            : undefined;
        signal.throwIfAborted();
        await product.editIkuKanbanAttachment(input, fallbackTitle ?? undefined);
        return;
      }
      if (input.name === undefined) {
        const attachment = await ownedAttachment(input.cardId, input.id);
        if (input.note !== undefined)
          await recovery.writeFileFields(fileFieldTarget(attachment), { note: input.note });
        return;
      }
      const name = input.name;
      return documentWrite(async () => {
        const attachment = await ownedAttachment(input.cardId, input.id);
        if (input.updateBodyReferences && (!attachment.itemId || !prepareReferences))
          throw new Error('KANBAN_BODY_REFERENCE_WRITER_UNAVAILABLE');
        const references = input.updateBodyReferences
          ? await prepareReferences!(input.cardId, attachment.itemId!, attachment.filename)
          : undefined;
        const key = physicalPathKey(await files.attachmentPath(attachment));
        if ([...renaming].some((active) => filesystemRelation(active, key) !== 'DISTINCT'))
          throw new Error('KANBAN_ATTACHMENT_RENAME_BUSY');
        renaming.add(key);
        try {
          signal.throwIfAborted();
          const moved = await files.renameAttachment(attachment, name);
          // Accepted file IO must finish its Writer handoff even when the View closes.
          try {
            await product.relocateIkuKanbanAttachment(moved.request);
          } catch (cause) {
            const current = await product.getIkuKanbanAttachment(input.id);
            if (
              current?.filename !== moved.request.to.filename ||
              current.relPath !== moved.request.to.relPath ||
              (current.localPath ?? null) !== moved.request.to.localPath
            ) {
              try {
                await moved.rollback();
              } catch (rollback) {
                throw new AggregateError(
                  [cause, rollback],
                  'KANBAN_ATTACHMENT_RENAME_RECOVERY_REQUIRED',
                  { cause: rollback },
                );
              }
              throw cause;
            }
          }
          const completePublicLocation = async (
            targetPath: string,
            targetRelative: string | null,
          ) => {
            if (moved.request.directory) {
              const targets = await product.readIkuKanbanDirectoryAttachments({
                path: targetPath,
                relativePath: targetRelative,
                separator: moved.request.separator,
              });
              const directories = new Map(
                targets
                  .filter(
                    (target) =>
                      target.sourceId &&
                      !target.itemId &&
                      target.directLink &&
                      !target.relativeScopeKey,
                  )
                  .map((target) => [target.sourceId!, target]),
              );
              const items = new Map(
                targets.filter((target) => target.itemId).map((target) => [target.itemId!, target]),
              );
              const ids = [...items.keys()];
              for (let offset = 0; offset < ids.length; offset += 1000) {
                const facts = await product.readItemsById(
                  ids.slice(offset, offset + 1000).map(parseItemId),
                );
                const relinks = facts
                  .filter((item) => !directories.has(item.sourceId))
                  .map((item) => ({
                    itemId: item.itemId,
                    path: files.recordedAttachmentPath(items.get(item.itemId)!),
                  }));
                if (relinks.length) await recovery.relinkProductTargets(relinks);
              }
              for (const [sourceId, directory] of [...directories].toSorted(
                (a, b) =>
                  files.recordedAttachmentPath(b[1]).length -
                  files.recordedAttachmentPath(a[1]).length,
              ))
                await recovery.rebindSource(parseSourceId(sourceId), {
                  binding: {
                    kind: 'EXTERNAL_ABSOLUTE',
                    locator: files.recordedAttachmentPath(directory),
                  },
                });
            }
            if (attachment.itemId)
              await recovery.relinkProductTargets([
                { itemId: parseItemId(attachment.itemId), path: targetPath },
              ]);
            else if (attachment.sourceId && !moved.request.directory)
              await recovery.rebindSource(parseSourceId(attachment.sourceId), {
                binding: { kind: 'EXTERNAL_ABSOLUTE', locator: targetPath },
              });
          };
          const rollbackLocation = async () => {
            await moved.rollback();
            await product.relocateIkuKanbanAttachment({
              ...moved.request,
              from: moved.request.to,
              to: moved.request.from,
              fromPath: moved.request.toPath,
              toPath: moved.request.fromPath,
              fromRelative: moved.request.toRelative,
              toRelative: moved.request.fromRelative,
            });
            await completePublicLocation(moved.request.fromPath, moved.request.fromRelative);
          };
          try {
            await completePublicLocation(moved.request.toPath, moved.request.toRelative);
          } catch (cause) {
            // A failed acquisition/reply after the public commit must not undo its accepted location.
            const current = await product.getIkuKanbanAttachment(input.id);
            const projected = current && (await targetSnapshot(current));
            if (!projected || files.recordedAttachmentPath(projected) !== moved.request.toPath) {
              try {
                await rollbackLocation();
              } catch (rollback) {
                throw new AggregateError(
                  [cause, rollback],
                  'KANBAN_ATTACHMENT_RENAME_RECOVERY_REQUIRED',
                  { cause: rollback },
                );
              }
              throw cause;
            }
          }
          try {
            await references?.commit(moved.request.toPath);
          } catch (cause) {
            const failures: unknown[] = [cause];
            // Native file rollback may also maintain its links; neither rollback may skip the other.
            for (const restore of [() => references!.rollback(), rollbackLocation]) {
              try {
                await restore();
              } catch (rollback) {
                failures.push(rollback);
              }
            }
            if (failures.length > 1)
              throw new AggregateError(failures, 'KANBAN_ATTACHMENT_RENAME_RECOVERY_REQUIRED', {
                cause,
              });
            throw cause;
          }
          if (input.note !== undefined)
            await recovery.writeFileFields(fileFieldTarget(attachment), { note: input.note });
        } finally {
          renaming.delete(key);
        }
      });
    },
    resolveActivityAttachmentFile: activityAttachment,
    async readBodyCoverPath(itemId: string) {
      const target = await itemTarget(itemId, new Map());
      return target?.item.continuity === 'PRESENT' ? target.path : null;
    },
    async readMedia(cardId: string, id: string | KnowledgeItemReference, activityId?: string) {
      if (typeof id !== 'string') {
        const path = await bodyAttachmentPath(cardId, id);
        return {
          attachment: { filename: basename(path), mime: attachmentMime(path) },
          file: await files.attachmentMedia(path),
        };
      }
      const attachment = await ownedAttachment(cardId, id, activityId);
      return { attachment, file: await files.attachmentMedia(attachment) };
    },
    async resolveNativeAttachmentFile(
      format: 'md' | 'pdf',
      cardId: string,
      id: string,
      callerSignal: AbortSignal,
      activityId?: string,
    ) {
      const cancellation = AbortSignal.any([signal, callerSignal]);
      cancellation.throwIfAborted();
      const attachment = await ownedAttachment(cardId, id, activityId);
      return files.nativeAttachmentFile(format, attachment, cancellation);
    },
    async readAttachmentOfficeDocument(
      cardId: string,
      id: string,
      callerSignal: AbortSignal,
      activityId?: string,
    ) {
      const attachment = await ownedAttachment(cardId, id, activityId);
      return files.readAttachmentOfficeDocument(
        attachment,
        AbortSignal.any([signal, callerSignal]),
      );
    },
    async saveAttachmentOfficeDocument(
      cardId: string,
      id: string,
      bytes: Uint8Array | Promise<Uint8Array>,
      revision: string,
      activityId?: string,
    ) {
      return documentWrite(async () => {
        const content = await bytes;
        const attachment = await ownedAttachment(cardId, id, activityId);
        const path = await files.attachmentPath(attachment);
        const key = physicalPathKey(path);
        if ([...renaming].some((active) => filesystemRelation(active, key) !== 'DISTINCT'))
          throw new Error('KANBAN_ATTACHMENT_RENAME_BUSY');
        renaming.add(key);
        try {
          signal.throwIfAborted();
          const indexed =
            attachment.localPath && attachment.itemId && attachment.sourceId
              ? await recovery.resolveItemFile?.(
                  parseSourceId(attachment.sourceId),
                  parseItemId(attachment.itemId),
                  signal,
                )
              : undefined;
          if (
            indexed !== undefined &&
            (!indexed || filesystemRelation(indexed.path, path) !== 'SAME')
          )
            throw new NativeFileUnavailableError();
          signal.throwIfAborted();
          const identity = await files.saveAttachmentOfficeDocument(
            attachment,
            content,
            revision,
            path,
            indexed?.vaultLocator,
          );
          // File IO is accepted: complete the original Writer handoff even after View cancellation.
          if (!activityId || (await product.getIkuKanbanAttachment(id))?.cardId === cardId)
            await product.refreshIkuKanbanAttachmentIdentity({
              ...attachment,
              ...identity,
              cardId,
              purpose: attachment.purpose ?? 'reference',
            });
          return identity.contentSha256!;
        } finally {
          renaming.delete(key);
        }
      });
    },
    findDuplicate,
    resolveAttachmentPath,
    async savePreview<T extends { id: string }>(
      cardId: string,
      input: {
        bytes: Uint8Array;
        filename: string;
        mime: string | null;
        sourceUrl: string | null;
        sourceTitle: string | null;
      },
      commit: (
        metadata: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata,
      ) => Promise<T>,
      callerSignal = signal,
    ) {
      const workSignal = AbortSignal.any([signal, callerSignal]);
      workSignal.throwIfAborted();
      const digest = files.fingerprintBytes(input.bytes);
      const existing = await findDuplicate(
        cardId,
        {
          contentSha256: digest,
          size: input.bytes.byteLength,
        },
        workSignal,
      );
      workSignal.throwIfAborted();
      if (existing)
        return commit({
          ...existing,
          cardId,
          purpose: existing.purpose ?? 'delivery',
          sourceUrl: input.sourceUrl,
          sourceTitle: input.sourceTitle,
        });
      return register(
        cardId,
        'reference',
        async (record, id) => {
          const file = await files.saveCover(record, id, input.filename, input.bytes, workSignal);
          return {
            filename: input.filename,
            relPath: file.path,
            mime: input.mime,
            size: input.bytes.byteLength,
            contentSha256: digest,
            contentMtimeMs: file.stat.mtime,
            identityKey: null,
          };
        },
        (metadata) =>
          commit({ ...metadata, sourceUrl: input.sourceUrl, sourceTitle: input.sourceTitle }),
        undefined,
        workSignal,
        true,
      );
    },
    async addAttachment(
      input: IkuKanbanAttachmentAddRequest,
      onPending?: (attachment: IkuKanbanAttachment | null) => void,
      callerSignal = signal,
      commit?: (
        metadata: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata,
      ) => Promise<IkuKanbanAttachment>,
    ) {
      const workSignal = AbortSignal.any([signal, callerSignal]);
      let linked: IkuKanbanAttachment | null = null;
      let addedDirect = false;
      let cancellation: Promise<void> | undefined;
      const cancelOrigin = () => {
        if (
          workSignal.reason === IKU_KANBAN_ATTACHMENT_ADD_CANCELED &&
          linked &&
          addedDirect &&
          !cancellation
        ) {
          cancellation = product
            .mutateIkuKanban({ type: 'attachment.delete', id: linked.id })
            .then(() => recovery.refreshSourceConsumers());
          void cancellation.catch(() => undefined);
        }
      };
      workSignal.addEventListener('abort', cancelOrigin, { once: true });
      try {
        if (input.directory && input.purpose !== 'reference')
          throw new Error('KANBAN_FOLDER_REFERENCE_REQUIRED');
        const selected = input.itemId
          ? await itemTarget(input.itemId, new Map(), undefined, true)
          : null;
        if (input.itemId && !selected) throw new NativeFileUnavailableError();
        const path =
          selected?.path ??
          (input.directory
            ? await picker.pickProductTarget('DIRECTORY', undefined, workSignal)
            : (await picker.pickProductFiles!(false))[0]);
        if (!path) return null;
        workSignal.throwIfAborted();
        const id = crypto.randomUUID();
        onPending?.({
          id,
          filename: basename(path),
          relPath: `links/${basename(path)}`,
          localPath: path,
          purpose: input.purpose,
          mime: input.directory ? 'inode/directory' : attachmentMime(path),
          size: null,
          sourceUrl: null,
          sourceTitle: null,
          createdAt: Date.now(),
          processing: 'adding',
        });
        const admitted = selected
          ? { itemId: selected.item.itemId, sourceId: selected.item.sourceId }
          : await recovery.admitPhysicalTarget(path, workSignal);
        workSignal.throwIfAborted();
        const existing = (
          await product.getIkuKanbanCard(input.cardId, ['attachments'])
        )?.attachments.find((attachment) =>
          admitted.itemId
            ? attachment.itemId === admitted.itemId
            : attachment.sourceId === admitted.sourceId && !attachment.relativeScopeKey,
        );
        const attachment = await register(
          input.cardId,
          input.purpose,
          async () => ({
            ...(await files.linkAttachment(path, input.directory === true)),
            itemId: admitted.itemId ?? null,
            sourceId: admitted.itemId ? null : admitted.sourceId,
            relativeScopeKey: admitted.itemId ? null : '',
            directLink: true,
          }),
          commit ?? ((metadata) => product.addIkuKanbanAttachment(metadata)),
          id,
        );
        linked = attachment;
        addedDirect = !!attachment && (!existing || existing.directLink === false);
        if (workSignal.aborted) return null;
        // A cover commit only links an admitted item and publishes its own consumers.
        if (commit) return attachment;
        await recovery.refreshSourceConsumers(
          attachment?.sourceId
            ? parseSourceId(attachment.sourceId)
            : { sourceIds: [admitted.sourceId] },
        );
        if (attachment?.sourceId) {
          if (!workSignal.aborted) await syncFolder({ ...attachment, cardId: input.cardId });
        }
        return workSignal.aborted ? null : attachment;
      } finally {
        // Closing detaches UI; only the explicit X removes this new origin after accepted IO.
        workSignal.removeEventListener('abort', cancelOrigin);
        if (workSignal.aborted) cancelOrigin();
        try {
          await cancellation;
        } finally {
          onPending?.(null);
        }
      }
    },
    async copyAttachment(cardId: string, id: string | KnowledgeItemReference) {
      const path = await resolveAttachmentPath(cardId, id);
      await files.copyFileToClipboard(path, signal);
    },
    async openAttachment(
      cardId: string,
      id: string | KnowledgeItemReference,
      intent?: 'reveal',
      activityId?: string,
    ) {
      if (intent !== 'reveal') {
        if (typeof id !== 'string') throw new NativeFileUnavailableError();
        await files.openAttachment(await ownedAttachment(cardId, id, activityId));
        return;
      }
      const path = await resolveAttachmentPath(cardId, id, activityId);
      signal.throwIfAborted();
      await picker.openProductTarget(path);
    },
    async exportAttachments(
      raw: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentExportRequest,
    ) {
      if (exporting) throw new Error('KANBAN_EXPORT_BUSY');
      const request = v.parse(ikuKanbanAttachmentExportSchema, raw);
      exporting = true;
      try {
        const destination = await picker.pickProductTarget(
          'DIRECTORY',
          undefined,
          undefined,
          'export',
        );
        if (!destination) return null;
        signal.throwIfAborted();
        const card = await product.getIkuKanbanCard(request.cardId, ['attachments']);
        if (!card) throw new Error('KANBAN_CARD_MISSING');
        const roots: Roots = new Map();
        return await files.exportAttachments(card, request, destination, signal, (attachment) =>
          prepareAttachment({ ...attachment, cardId: card.id }, roots),
        );
      } finally {
        exporting = false;
      }
    },
  };
}
