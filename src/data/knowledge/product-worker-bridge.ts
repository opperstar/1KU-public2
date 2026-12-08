/**
 * OWNER CONTRACT — thin Product transport seam over the one shared DatabasePort.
 * Owns: one build-known Product Worker operation and transport-safe request/result mapping.
 * Does not own: SQL/Drizzle, transaction policy, migrations, Product currentness/domain rules,
 * retry/cache state, Worker lifecycle, or a second Product runtime.
 */
import type { DatabasePort } from '@/core/database/database-port';
import type { ItemMediaMetadataFact } from '@/core/knowledge/query-contract';
import * as diagnostics from '@/core/diagnostics/runtime-diagnostics';
import type {
  MediaCoverReadRequest,
  MediaCoverReadResult,
  MediaCoverCommitRequest,
  MediaCoverCommitResult,
} from './media-cover-derivation-contract';
import type { GlobalTag } from '@/core/tags/tag';
import type {
  MarkdownPropertyRecoveryRequest,
  MarkdownPropertyRecoveryRecord,
} from '@/core/markdown';
import type { FileFieldTarget, FileFields } from '@/core/items/file-fields-contract';
import type {
  ProductSourceDomainSnapshot,
  ProductDeviceSourceState,
} from '@/core/knowledge/product-source-contract';
import type {
  IkuKanbanCardDetail,
  IkuKanbanArchivedItems,
  IkuKanbanUndoStatus,
  IkuKanbanUndoResult,
} from '@/core/1ku-kanban/card-detail-contract';
import type {
  KnowledgeSearchRequest,
  KnowledgeSearchResult,
} from '@/core/knowledge/search-contract';
import type {
  IkuKanbanTemplateSaveRequest,
  IkuKanbanTemplateInstantiateRequest,
  IkuKanbanTemplateInstantiateResult,
  IkuKanbanTemplateSummary,
} from '@/core/1ku-kanban/template-contract';
import type {
  IkuKanbanBoardSummary,
  IkuKanbanAgendaView,
  IkuKanbanBoardView,
  IkuKanbanMutation,
  IkuKanbanMutationResult,
} from '@/core/1ku-kanban/kanban-contract';
import {
  validateNavigationBranch,
  validateNavigationBranchKey,
  type NavigationBranch,
  type NavigationBranchKey,
} from '@/core/sources/vault-folder-snapshot';
import type { DatabaseProductPreservationKind } from '@/core/database/database-port';
import { parseItemId, type ItemId } from '@/core/items/item-id';
import {
  parseKnowledgeItemReference,
  type KnowledgeItemReference,
} from '@/core/knowledge/knowledge-item-reference';
import { parseLibraryId, type LibraryId } from '@/core/knowledge/library-id';
import {
  validateKnowledgeQuery,
  type KnowledgeQuery,
  type KnowledgeQueryRepository,
  type KnowledgeQueryResult,
} from '@/core/knowledge/query-contract';
import { parseSourceId, type SourceId } from '@/core/knowledge/product-model';
import type {
  CommittedProductContinuitySnapshot,
  CommittedProductItemFactById,
  CommittedProductRevision,
} from './product-continuity-operation';
import type {
  ProductFoundationInitializationResult,
  ProductFoundationPreflight,
} from './product-foundation-operation';
import {
  validateKnowledgeSpaceMountVisibilityState,
  type KnowledgeSpaceMountProjectionSnapshot,
  type KnowledgeSpaceMountVisibilityState,
} from './space-mount-projection';
import {
  KNOWLEDGE_SEARCH_SOURCE_PAGE_LIMIT,
  type KnowledgeSearchProductProjectionRow,
  type KnowledgeSearchRevisionPage,
  type KnowledgeSearchSourcePage,
  type KnowledgeSearchTextFile,
  type ProductSearchProjectionReader,
} from './search/search-document-projection';

export const PRODUCT_WORKER_OPERATION = 'knowledge.product' as const;
export interface ProductContinuityReader {
  listCommittedRevisions(options?: {
    readonly completedDiscoveryOnly?: boolean;
  }): Promise<readonly CommittedProductRevision[]>;
  read(sourceId: SourceId): Promise<CommittedProductContinuitySnapshot | null>;
  readItemsById(
    itemIds: readonly ItemId[],
    visibleOnly?: boolean,
  ): Promise<readonly CommittedProductItemFactById[]>;
}

export interface ProductSpaceMountRepository {
  readSpaceMountProjection(): Promise<KnowledgeSpaceMountProjectionSnapshot>;
  readSpaceMountVisibility(
    sourceIds: readonly SourceId[],
  ): Promise<readonly KnowledgeSpaceMountVisibilityState[]>;
}

function fail(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateProjectionSnapshot(input: unknown): KnowledgeSpaceMountProjectionSnapshot {
  if (
    !isRecord(input) ||
    !Number.isSafeInteger(input.projectionRevision) ||
    Number(input.projectionRevision) < 0 ||
    (input.semanticFingerprint !== null &&
      (typeof input.semanticFingerprint !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(input.semanticFingerprint))) ||
    !Array.isArray(input.spaces) ||
    !Array.isArray(input.mounts) ||
    !Array.isArray(input.scopes)
  ) {
    fail('KNOWLEDGE_SPACE_MOUNT_PROJECTION_SNAPSHOT_INVALID');
  }
  return input as unknown as KnowledgeSpaceMountProjectionSnapshot;
}

export class ProductWorkerBridge
  implements
    KnowledgeQueryRepository,
    ProductContinuityReader,
    ProductSpaceMountRepository,
    ProductSearchProjectionReader
{
  constructor(private readonly database: DatabasePort) {}

  markdownPropertyRecovery(
    request: MarkdownPropertyRecoveryRequest,
  ): Promise<MarkdownPropertyRecoveryRecord | null> {
    return this.request('markdown-property-recovery', request);
  }

  readFileFields(target: FileFieldTarget): Promise<FileFields> {
    return this.request('file-fields', { action: 'read', target });
  }

  private request<T>(kind: string, payload?: unknown): Promise<T> {
    const observation = diagnostics.diagnosticEnabled()
      ? diagnostics.diagnosticBegin(
          'database.request',
          `product.${kind}`,
          'src/data/knowledge/product-worker-bridge.ts',
        )
      : undefined;
    try {
      const request = this.database.request<T>(PRODUCT_WORKER_OPERATION, { kind, payload });
      if (!observation) return request;
      return request.then(
        (value) => {
          diagnostics.diagnosticEnd(observation, 'complete');
          return value;
        },
        (cause) => {
          diagnostics.diagnosticEnd(observation, 'failure');
          throw cause;
        },
      );
    } catch (cause) {
      diagnostics.diagnosticEnd(observation, 'failure');
      throw cause;
    }
  }

  listGlobalTags(): Promise<readonly GlobalTag[]> {
    return this.request('global-tags', { action: 'list' });
  }

  listSearchableTags(
    scope: import('@/core/knowledge/query-contract').KnowledgeQueryScope,
    locale: 'zh-CN' | 'en',
  ) {
    return this.request<readonly import('@/core/geodata/geodata-contract').SearchableTag[]>(
      'global-tags',
      {
        action: 'list-searchable',
        scope,
        locale,
      },
    );
  }

  createGlobalTag(name: string, color: string): Promise<GlobalTag> {
    return this.request('global-tags', { action: 'create', name, color });
  }

  setGlobalTagColor(name: string, color: string): Promise<GlobalTag> {
    return this.request('global-tags', { action: 'setColor', name, color });
  }

  updateGlobalTag(
    id: string,
    patch: Parameters<import('@/core/tags/tag').GlobalTagCapability['update']>[1],
  ): Promise<GlobalTag> {
    return this.request('global-tags', { action: 'update', id, patch });
  }

  listIkuKanbanBoards(): Promise<readonly IkuKanbanBoardSummary[]> {
    return this.request('kanban-list-boards');
  }

  readIkuKanbanBodies(
    scope: 'card' | 'list' | 'board' | 'path' | 'attachment',
    id: string,
    frontmatterTagKey?: string,
  ): Promise<readonly import('@/core/1ku-kanban/body-contract').IkuKanbanBodyRecord[]> {
    return this.request('kanban-body', { action: 'read', scope, id, frontmatterTagKey });
  }
  readIkuKanbanBodyConsumers(
    itemIds: readonly ItemId[],
    sourceIds?: readonly SourceId[],
  ): Promise<readonly import('@/core/1ku-kanban/body-contract').IkuKanbanBodyRecord[]> {
    return this.request('kanban-body', { action: 'consumers', itemIds, sourceIds });
  }
  bindIkuKanbanBody(
    id: string,
    expectedPath: string | null,
    path: string,
    itemId?: ItemId,
  ): Promise<boolean> {
    return this.request('kanban-body', { action: 'bind', id, expectedPath, path, itemId });
  }
  relocateIkuKanbanVaultFiles(
    request: import('@/core/1ku-kanban/attachment-contract').IkuKanbanVaultRelocation,
  ): Promise<readonly string[]> {
    return this.request('kanban-attachment', { action: 'vault-relocate', request });
  }

  searchKanban(request: KnowledgeSearchRequest): Promise<KnowledgeSearchResult> {
    return this.request('kanban-search', request);
  }

  getIkuKanbanAgenda(): Promise<IkuKanbanAgendaView> {
    return this.request('kanban-agenda');
  }

  listIkuKanbanTemplates(): Promise<readonly IkuKanbanTemplateSummary[]> {
    return this.request('kanban-template', { action: 'list' });
  }
  saveIkuKanbanTemplate(
    input: IkuKanbanTemplateSaveRequest,
    bodySources?: Readonly<Record<string, string>>,
  ): Promise<{ id: string }> {
    return this.request('kanban-template', {
      action: 'save',
      kind: input.kind,
      sourceId: input.sourceId,
      name: input.name,
      ...(bodySources ? { bodySources } : {}),
    });
  }
  renameIkuKanbanTemplate(id: string, name: string): Promise<void> {
    return this.request('kanban-template', { action: 'rename', id, name });
  }
  deleteIkuKanbanTemplate(id: string): Promise<void> {
    return this.request('kanban-template', { action: 'delete', id });
  }
  instantiateIkuKanbanTemplate(
    request: IkuKanbanTemplateInstantiateRequest,
    prepareBodies = false,
  ): Promise<IkuKanbanTemplateInstantiateResult> {
    return this.request('kanban-template', { action: 'instantiate', request, prepareBodies });
  }

  getIkuKanbanBoard(id: string): Promise<IkuKanbanBoardView | null> {
    return this.request('kanban-get-board', id);
  }
  getIkuKanbanAttachment(
    id: string,
  ): Promise<
    | (import('@/core/1ku-kanban/card-detail-contract').IkuKanbanAttachment & { cardId: string })
    | null
  > {
    return this.request('kanban-attachment', { action: 'get', id });
  }
  readIkuKanbanSourceAttachments(
    sourceIds: readonly string[],
    itemIds?: readonly string[],
  ): Promise<
    readonly (import('@/core/1ku-kanban/card-detail-contract').IkuKanbanAttachment & {
      cardId: string;
    })[]
  > {
    return this.request('kanban-attachment', { action: 'folders', sourceIds, itemIds });
  }
  getIkuKanbanAttachments(
    cardId: string,
    ids: readonly string[],
  ): Promise<
    readonly (import('@/core/1ku-kanban/card-detail-contract').IkuKanbanAttachment & {
      cardId: string;
    })[]
  > {
    return this.request('kanban-attachment', { action: 'get-many', cardId, ids });
  }

  getIkuKanbanActivityFile(
    cardId: string,
    id: string,
  ): Promise<import('@/core/1ku-kanban/card-detail-contract').IkuKanbanActivity | null> {
    return this.request('kanban-attachment', { action: 'activity', cardId, id });
  }
  readIkuKanbanFolderMembers(id: string): Promise<
    readonly {
      attachment: import('@/core/1ku-kanban/card-detail-contract').IkuKanbanAttachment & {
        cardId: string;
      };
      relativePath: string;
    }[]
  > {
    return this.request('kanban-attachment', { action: 'scope-members', id });
  }
  readIkuKanbanSourceItemPage(
    sourceId: string,
    after?: string,
  ): Promise<readonly (typeof import('./product-schema').knowledgeItems.$inferSelect)[]> {
    return this.request('kanban-attachment', {
      action: 'source-items',
      sourceId,
      ...(after ? { after } : {}),
    });
  }
  bindIkuKanbanAttachmentTarget(
    attachment: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata,
  ): Promise<void> {
    return this.request('kanban-attachment', { action: 'bind', attachment });
  }
  readAttachmentBindingOperations(
    attachment: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata,
  ): Promise<
    readonly import('@/core/knowledge/product-source-contract').ProductSourceDomainOperation[]
  > {
    return this.request('kanban-attachment', { action: 'binding-operations', attachment });
  }
  syncIkuKanbanFolderAttachments(
    folderAttachmentId: string,
    attachments: readonly {
      attachment: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata;
      relativePath: string;
    }[],
  ): Promise<void> {
    return this.request('kanban-attachment', {
      action: 'sync-folder',
      folderAttachmentId,
      attachments,
    });
  }
  editIkuKanbanAttachment(
    request: Extract<
      import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentEdit,
      { kind: 'web' }
    >,
    fallbackTitle?: string,
  ): Promise<void> {
    return this.request('kanban-attachment', { action: 'edit', request, fallbackTitle });
  }
  relocateIkuKanbanAttachment(
    request: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentRelocation,
  ): Promise<void> {
    return this.request('kanban-attachment', { action: 'relocate', request });
  }
  readIkuKanbanDirectoryAttachments(input: {
    path: string;
    relativePath: string | null;
    separator: '/' | '\\';
  }): Promise<
    (import('@/core/1ku-kanban/card-detail-contract').IkuKanbanAttachment & { cardId: string })[]
  > {
    return this.request('kanban-attachment', { action: 'directory-targets', ...input });
  }
  addIkuKanbanAttachment(
    input: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata,
  ): Promise<import('@/core/1ku-kanban/card-detail-contract').IkuKanbanAttachment> {
    return this.request('kanban-attachment', { action: 'create', attachment: input });
  }
  refreshIkuKanbanAttachmentIdentity(
    input: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata,
  ): Promise<import('@/core/1ku-kanban/card-detail-contract').IkuKanbanAttachment> {
    return this.request('kanban-attachment', { action: 'fingerprint', attachment: input });
  }
  saveIkuKanbanWebLink(
    input: import('@/core/1ku-kanban/attachment-contract').IkuKanbanWebLinkSaveRequest & {
      attachment?: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentMetadata;
    },
  ): Promise<{ attachmentId: string | null }> {
    const { url, title, ...rest } = input;
    return this.request('kanban-attachment', { action: 'web-link', ...rest, link: { url, title } });
  }
  recordIkuKanbanAttachmentBatch(
    request: import('@/core/1ku-kanban/attachment-contract').IkuKanbanAttachmentBatchRequest,
  ): Promise<
    import('@/core/1ku-kanban/card-values').IkuKanbanAttachmentBatch & {
      readonly changes: import('@/core/1ku-kanban/mutation-contract').IkuKanbanChange;
    }
  > {
    return this.request('kanban-attachment', { action: 'batch', request });
  }
  addIkuKanbanCoverAttachment(
    input: import('@/core/1ku-kanban/attachment-contract').IkuKanbanCoverAttachment,
  ): Promise<
    IkuKanbanMutationResult & {
      attachmentId: string;
      coverSelection: ReturnType<
        typeof import('@/data/database/knowledge-query-operation').readSelectedLibraryCover
      >;
    }
  > {
    return this.request('kanban-cover-attachment', input);
  }

  checkIkuKanbanCoverCandidate(
    selection: import('@/core/1ku-kanban/attachment-contract').IkuKanbanCoverPreflight,
  ): Promise<void> {
    return this.request('kanban-attachment', { action: 'check-cover', selection });
  }

  mutateIkuKanban(
    input: IkuKanbanMutation,
    bodySources?: Readonly<Record<string, string>>,
    prepareBodies = false,
  ): Promise<import('@/core/1ku-kanban/kanban-contract').IkuKanbanMutationCommit> {
    return bodySources || prepareBodies
      ? this.request('kanban-mutate-with-body', { command: input, bodySources, prepareBodies })
      : this.request('kanban-mutate', input);
  }
  getIkuKanbanCard(
    id: string,
    sections?: readonly import('@/core/1ku-kanban/card-detail-contract').IkuKanbanDetailSection[],
  ): Promise<IkuKanbanCardDetail | null> {
    return this.request('kanban-get-card', { id, ...(sections ? { sections } : {}) });
  }
  ensureFileDetails(itemId: string): Promise<string> {
    return this.request('file-details-ensure', itemId);
  }
  getIkuKanbanArchived(boardId: string): Promise<IkuKanbanArchivedItems | null> {
    return this.request('kanban-archived', boardId);
  }
  mutateIkuKanbanBatch(
    input: readonly IkuKanbanMutation[],
    prepareBodies = false,
  ): Promise<readonly import('@/core/1ku-kanban/kanban-contract').IkuKanbanMutationCommit[]> {
    return this.request(
      'kanban-mutate-batch',
      prepareBodies ? { commands: input, prepareBodies } : input,
    );
  }
  getIkuKanbanUndoStatus(scopeBoardId?: string): Promise<IkuKanbanUndoStatus> {
    return this.request('kanban-undo', {
      action: 'status',
      ...(scopeBoardId ? { scopeBoardId } : {}),
    });
  }
  undoIkuKanban(scopeBoardId?: string): Promise<IkuKanbanUndoResult> {
    return this.request('kanban-undo', {
      action: 'undo',
      ...(scopeBoardId ? { scopeBoardId } : {}),
    });
  }
  readIkuKanbanFileWork(
    cardId?: string,
  ): Promise<readonly import('@/core/1ku-kanban/body-contract').IkuKanbanFileWork[]> {
    return this.request('kanban-undo', { action: 'read-file-work', cardId });
  }
  prepareIkuKanbanFileHistory(
    direction: 'undo' | 'redo',
    scopeBoardId?: string,
    expectedIds?: readonly string[],
  ): Promise<readonly import('@/core/1ku-kanban/body-contract').IkuKanbanFileWork[]> {
    return this.request('kanban-undo', {
      action: 'prepare-file-history',
      direction,
      scopeBoardId,
      expectedIds,
    });
  }
  peekIkuKanbanFileHistory(
    direction: 'undo' | 'redo',
    scopeBoardId?: string,
  ): Promise<readonly import('@/core/1ku-kanban/body-contract').IkuKanbanFileWork[]> {
    return this.request('kanban-undo', { action: 'peek-file-history', direction, scopeBoardId });
  }
  captureIkuKanbanCreatedBody(id: string, source: string): Promise<void> {
    return this.request('kanban-undo', { action: 'capture-created-body', id, source });
  }
  prepareIkuKanbanLabelWrite(
    command: Extract<IkuKanbanMutation, { type: 'card.setLabels' }>,
    tags: readonly string[],
  ): Promise<import('@/core/1ku-kanban/body-contract').IkuKanbanFileWork> {
    return this.request('kanban-undo', { action: 'prepare-labels', command, tags });
  }
  prepareIkuKanbanBodyCreation(
    cardId: string,
  ): Promise<import('@/core/1ku-kanban/body-contract').IkuKanbanFileWork> {
    return this.request('kanban-undo', { action: 'prepare-body-create', cardId });
  }
  reserveIkuKanbanBodyPath(id: string, path: string): Promise<void> {
    return this.request('kanban-undo', { action: 'reserve-body-path', id, path });
  }
  prepareIkuKanbanFilePublication(
    id: string,
    expectedSha256: string,
    targetSha256: string,
  ): Promise<void> {
    return this.request('kanban-undo', {
      action: 'prepare-file-publication',
      id,
      expectedSha256,
      targetSha256,
    });
  }
  publishIkuKanbanFileWork(id: string, observedSha256?: string): Promise<void> {
    return this.request('kanban-undo', { action: 'publish-file-work', id, observedSha256 });
  }
  finishIkuKanbanFileWork(
    id: string,
  ): Promise<IkuKanbanMutationResult & { readonly renamedCardIds?: readonly string[] }> {
    return this.request('kanban-undo', { action: 'finish-file-work', id });
  }
  redoIkuKanban(scopeBoardId?: string): Promise<IkuKanbanUndoResult> {
    return this.request('kanban-undo', {
      action: 'redo',
      ...(scopeBoardId ? { scopeBoardId } : {}),
    });
  }

  readMetadataCoverCandidateInputs(
    input: import('./metadata-cover-candidate-contract').MetadataCoverCandidateReadRequest,
  ): Promise<import('./metadata-cover-candidate-contract').MetadataCoverCandidateReadResult> {
    return this.request('read-metadata-cover-candidate-inputs', input);
  }

  commitMetadataCoverCandidates(
    input: import('./metadata-cover-candidate-contract').MetadataCoverCandidateCommitRequest,
  ): Promise<import('./metadata-cover-candidate-contract').MetadataCoverCandidateCommitResult> {
    return this.request('commit-metadata-cover-candidates', input);
  }

  readMediaCoverInputs(input: MediaCoverReadRequest): Promise<MediaCoverReadResult> {
    return this.request('read-media-cover-inputs', input);
  }

  commitMediaCoverResults(input: MediaCoverCommitRequest): Promise<MediaCoverCommitResult> {
    return this.request('commit-media-cover-results', input);
  }

  commitKnowledgeMutation(
    request: import('./product-commit-operation').KnowledgeMutationRequest,
  ): Promise<import('./product-commit-operation').KnowledgeMutationResult> {
    return this.request('commit-knowledge-mutation', request);
  }

  readDomainSnapshot(
    scope?: 'SPACE_NAMES' | 'MOUNT_TOPOLOGY',
  ): Promise<import('@/core/knowledge/product-source-contract').ProductSourceDomainSnapshot> {
    return this.request('read-domain-snapshot', scope);
  }

  readDomainMutationBasis(
    operations: readonly import('@/core/knowledge/product-source-contract').ProductSourceDomainOperation[],
  ): Promise<ReturnType<typeof import('./product-commit-operation').runReadDomainMutationBasis>> {
    return this.request('read-domain-mutation-basis', operations);
  }
  readSourceIngestionContext(
    input: import('./product-commit-operation').SourceIngestionContextRequest,
  ): Promise<import('./product-commit-operation').SourceIngestionContext> {
    return this.request('read-source-ingestion-context', input);
  }
  readSourceIngestionItems(
    input: import('./product-commit-operation').SourceIngestionReadRequest,
  ): Promise<import('./product-commit-operation').SourceIngestionItemsPage> {
    return this.request('read-source-ingestion-items', input);
  }
  readPresentSourceLocators(sourceId: SourceId, locators: readonly string[]) {
    return this.request<
      ReturnType<typeof import('./product-commit-operation').runReadPresentSourceLocators>
    >('read-present-source-locators', { sourceId, locators });
  }
  readExternalMarkdownTags(): Promise<readonly import('@/core/tags/tag').VaultTagSummary[]> {
    return this.request('global-tags', { action: 'observed-external' });
  }

  readBodyReferences(
    itemId: ItemId,
    afterOrdinal = -1,
    missingItemIds?: readonly ItemId[],
    afterReferenceKind: import('@/core/markdown').MarkdownContentReferenceKind = 'BODY',
  ): Promise<
    readonly import('@/core/knowledge/product-source-contract').ProductBodyReferenceRecord[]
  > {
    return this.request('body-references', {
      action: 'read',
      itemId,
      afterOrdinal,
      missingItemIds,
      afterReferenceKind,
    });
  }
  readAttachmentTargets(itemId: ItemId, targets: readonly string[]): Promise<readonly string[]> {
    return this.request('body-references', { action: 'attachment-targets', itemId, targets });
  }
  async readLocalLinkCandidates(
    itemId: ItemId,
    targets: readonly string[],
  ): Promise<
    readonly (import('@/core/knowledge/knowledge-item-reference').KnowledgeItemReference & {
      target: string;
    })[]
  > {
    type Candidate = import('@/core/knowledge/knowledge-item-reference').KnowledgeItemReference & {
      target: string;
    };
    const candidates: Candidate[] = [];
    for (let offset = 0; offset < targets.length; offset += 128)
      candidates.push(
        ...(await this.request<Candidate[]>('body-references', {
          action: 'local-link-candidates',
          itemId,
          targets: targets.slice(offset, offset + 128),
        })),
      );
    return candidates;
  }
  readPendingLocalLinkOwners(
    itemIds: readonly ItemId[],
    afterItemId?: ItemId,
    lateFileNameKeys?: readonly string[],
  ): Promise<readonly ItemId[]> {
    return this.request('body-references', {
      action: 'late-local-links',
      itemIds,
      afterItemId,
      lateFileNameKeys,
    });
  }
  readLocalLinkScopes(
    itemId: ItemId,
  ): Promise<
    readonly import('@/core/knowledge/query-contract').ProductSourceLinkObservationScope[]
  > {
    return this.request('body-references', { action: 'local-link-scopes', itemId });
  }
  readUnboundCoverLinks(
    itemId: ItemId,
    afterOrdinal: number,
  ): Promise<
    readonly {
      ordinal: number;
      target: string;
      contentSha256: string | null;
    }[]
  > {
    return this.request('body-references', { action: 'read-unbound-cover', itemId, afterOrdinal });
  }
  readBoundFileLinks(
    itemIds: readonly ItemId[],
    directions: Pick<
      import('@/core/knowledge/query-contract').KnowledgeQueryHostProjection,
      'links' | 'backlinks'
    >,
    spaceId?: import('@/core/knowledge/product-model').ContentSpaceId,
  ): Promise<
    readonly {
      ownerItemId: ItemId;
      ownerSourceId: SourceId;
      ownerRelativeLocator: string;
      ownerAssetKind: import('@/core/knowledge/product-model').AssetKind;
      targetItemId: ItemId;
      targetSourceId: SourceId;
      targetRelativeLocator: string;
      targetAssetKind: import('@/core/knowledge/product-model').AssetKind;
    }[]
  > {
    return this.request('body-references', {
      action: 'bound-file-links',
      itemIds,
      directions,
      spaceId,
    });
  }
  readFileReferenceSourceIds(itemIds: readonly ItemId[]): Promise<readonly SourceId[]> {
    return this.request('body-references', { action: 'sources', itemIds });
  }
  readFileReferenceConsumers(
    itemIds: readonly ItemId[],
    afterItemId?: ItemId,
  ): Promise<{
    readonly items: readonly { readonly itemId: ItemId; readonly sourceId: SourceId }[];
    readonly nextAfterItemId?: ItemId;
  }> {
    return this.request('body-references', { action: 'consumers', itemIds, afterItemId });
  }
  invalidateFileReferenceTargets(itemIds: readonly ItemId[]): Promise<readonly SourceId[]> {
    return this.request('body-references', { action: 'invalidate', itemIds });
  }
  bindBodyReferences(
    itemId: ItemId,
    bindings: readonly {
      ordinal: number;
      target: string;
      contentSha256: string;
      targetItemId: ItemId;
      referenceKind?: import('@/core/markdown').MarkdownContentReferenceKind | 'PROPERTY_COVER';
      expectedTargetItemId?: ItemId;
    }[],
    expectedOwner?: { sourceId: string; relativeLocator: string },
  ): Promise<readonly boolean[]> {
    return this.request('body-references', { action: 'bind', itemId, bindings, expectedOwner });
  }
  reconcileBodyReferenceCovers(
    itemIds: readonly ItemId[],
    expectedRevision: number,
  ): Promise<readonly ItemId[]> {
    return this.request('body-references', {
      action: 'reconcile-covers',
      itemIds,
      expectedRevision,
    });
  }
  readBodyAttachments(
    itemId: ItemId,
    targetItemId?: ItemId,
  ): Promise<readonly import('@/core/knowledge/query-contract').KnowledgeBodyAttachment[]> {
    return this.request('body-references', { action: 'attachments', itemId, targetItemId });
  }

  readInitialFolderCoverCandidates(
    itemId: ItemId,
    bodySha256: string,
    dailyObservedAt?: number,
  ): Promise<{
    bodyAttachments: readonly import('@/core/knowledge/query-contract').KnowledgeBodyAttachment[];
    bodyWebLinks: NonNullable<
      import('@/core/1ku-kanban/card-detail-contract').IkuKanbanCardDetail['bodyWebLinks']
    >;
  } | null> {
    return this.request('body-references', {
      action: 'initial-cover-candidates',
      itemId,
      bodySha256,
      dailyObservedAt,
    });
  }

  readC01ReceivedArtifacts(): Promise<
    readonly import('@/core/knowledge/product-source-contract').PortableArtifactReceipt[]
  > {
    return this.request('read-c01-received-artifacts');
  }

  readC01CheckpointStatus(): Promise<{
    readonly checkpointSequence: number;
    readonly lastDeltaSequence: number;
  } | null> {
    return this.request('read-c01-checkpoint-status');
  }

  readC01RuntimeState(): Promise<import('./product-commit-operation').C01RuntimeState | null>;
  readC01RuntimeState(
    known: import('./product-commit-operation').C01RuntimeCursor,
  ): Promise<
    | import('./product-commit-operation').C01RuntimeState
    | import('./product-commit-operation').C01CurrentRuntimeState
    | null
  >;
  readC01RuntimeState(
    known?: import('./product-commit-operation').C01RuntimeCursor,
  ): Promise<
    | import('./product-commit-operation').C01RuntimeState
    | import('./product-commit-operation').C01CurrentRuntimeState
    | null
  > {
    return this.request('read-c01-runtime-state', known);
  }

  readSourcesById(
    sourceIds?: readonly SourceId[],
  ): Promise<
    import('@/core/knowledge/product-source-contract').ProductSourceDomainSnapshot['sources']
  > {
    return this.request('read-sources-by-id', sourceIds?.map(parseSourceId));
  }

  readSourceRetirements(): Promise<
    readonly {
      readonly sourceId: import('@/core/knowledge/product-model').SourceId;
      readonly targetKind: 'DIRECTORY' | 'FILE';
    }[]
  > {
    return this.request('read-source-retirements');
  }

  readDeviceSourceState(
    sourceIds?: readonly SourceId[],
  ): Promise<import('@/core/knowledge/product-source-contract').ProductDeviceSourceState> {
    return this.request('read-device-source-state', sourceIds?.map(parseSourceId));
  }

  readPendingTrashCleanup(): Promise<
    import('@/core/knowledge/product-source-contract').PendingTrashCleanup | null
  > {
    return this.request('read-pending-trash-cleanup');
  }

  compactC01Checkpoint(
    input: import('./product-commit-operation').C01CheckpointRequest,
  ): Promise<boolean> {
    return this.request('compact-c01-checkpoint', input);
  }

  readPendingC01Publications(): Promise<
    readonly import('./product-commit-operation').C01Publication[]
  > {
    return this.request('read-pending-c01-publications');
  }

  completeC01Publication(publicationId: string, commitSequence: number): Promise<boolean> {
    return this.request('complete-c01-publication', { publicationId, commitSequence });
  }

  async readNavigationLkg(key: NavigationBranchKey): Promise<NavigationBranch | null> {
    const result = await this.request<unknown>(
      'read-navigation-lkg',
      validateNavigationBranchKey(key),
    );
    return result === null ? null : validateNavigationBranch(result);
  }

  async writeNavigationLkg(branch: NavigationBranch): Promise<boolean> {
    const result = await this.request<unknown>(
      'write-navigation-lkg',
      validateNavigationBranch(branch),
    );
    if (typeof result !== 'boolean') fail('NAVIGATION_BRANCH_RESULT_INVALID');
    return result;
  }

  preflight(
    expectedLibraryIdInput: LibraryId,
    allowFresh: boolean,
  ): Promise<ProductFoundationPreflight> {
    const expectedLibraryId = parseLibraryId(expectedLibraryIdInput);
    return this.request<ProductFoundationPreflight>('initialize-preflight', {
      expectedLibraryId,
      allowFresh,
    });
  }

  initialize(
    expectedLibraryIdInput: LibraryId,
    allowFresh: boolean,
    preflight?: ProductFoundationPreflight,
    preservationVerified?: string,
    preservationKind?: DatabaseProductPreservationKind,
  ): Promise<ProductFoundationInitializationResult> {
    const expectedLibraryId = parseLibraryId(expectedLibraryIdInput);
    return this.request<ProductFoundationInitializationResult>('initialize', {
      expectedLibraryId,
      allowFresh,
      preflight,
      preservationVerified,
      preservationKind,
    });
  }

  markIntegrityCheckRequired(expectedLibraryIdInput: LibraryId): Promise<boolean> {
    return this.request<boolean>(
      'mark-integrity-check-required',
      parseLibraryId(expectedLibraryIdInput),
    );
  }

  async readSpaceMountProjection(): Promise<KnowledgeSpaceMountProjectionSnapshot> {
    return validateProjectionSnapshot(await this.request<unknown>('read-space-mount-projection'));
  }

  async readSpaceMountVisibility(
    sourceIds: readonly SourceId[],
  ): Promise<readonly KnowledgeSpaceMountVisibilityState[]> {
    const result = await this.request<unknown>('read-space-mount-visibility', {
      sourceIds: [...new Set(sourceIds.map(parseSourceId))],
    });
    if (!Array.isArray(result)) fail('KNOWLEDGE_SPACE_MOUNT_VISIBILITY_RESULT_INVALID');
    return result.map(validateKnowledgeSpaceMountVisibilityState);
  }
  async readSearchEligibility(
    sourceIds: readonly SourceId[],
  ): Promise<readonly KnowledgeSpaceMountVisibilityState[]> {
    return this.request('search-projection', {
      mode: 'READ_ELIGIBILITY',
      sourceIds: sourceIds.map(parseSourceId),
    });
  }

  readTaskSourceIds(): Promise<readonly SourceId[]> {
    return this.request('search-projection', { mode: 'READ_TASK_SOURCES' });
  }

  async readRelatedItems(itemId: ItemId): Promise<readonly ItemId[]> {
    const result = await this.request<unknown>('read-related-items', parseItemId(itemId));
    if (!Array.isArray(result)) fail('RELATED_ITEM_READ_RESULT_INVALID');
    return result.map(parseItemId);
  }

  listCommittedRevisions(options?: {
    readonly completedDiscoveryOnly?: boolean;
  }): Promise<readonly CommittedProductRevision[]> {
    return this.request<readonly CommittedProductRevision[]>('continuity', {
      mode: 'list-revisions',
      ...options,
    });
  }

  readQuerySourceBaselines(request: KnowledgeQuery): Promise<
    readonly {
      sourceId: SourceId;
      committedRevision: number | null;
      completedDiscoveryRevision: number | null;
      contentPending: number;
      markdownPending: number;
      enabled: number | null;
      availability: string;
    }[]
  > {
    return this.request('read-query-source-baselines', validateKnowledgeQuery(request));
  }

  readItemDisplayFacts(itemIds: readonly ItemId[]): Promise<{
    items: readonly CommittedProductItemFactById[];
    media: readonly {
      readonly itemId: ItemId;
      readonly mediaKind: string;
      readonly durationSeconds: number | null;
      readonly codec?: string | null;
    }[];
    sources: ProductSourceDomainSnapshot['sources'];
    state: ProductDeviceSourceState;
  }> {
    return this.request('read-item-display-facts', itemIds);
  }

  readItemMediaMetadata(itemId: ItemId): Promise<ItemMediaMetadataFact | null> {
    return this.request('read-item-media-metadata', itemId);
  }

  ensureGeodata(
    input: Parameters<typeof import('./geodata-sqlite-operation').runEnsureGeodata>[0],
  ) {
    return this.request<
      Awaited<ReturnType<typeof import('./geodata-sqlite-operation').runEnsureGeodata>>
    >('ensure-geodata-db', input);
  }

  reverseGeocode(
    input: Parameters<typeof import('./geodata-sqlite-operation').runReverseGeocode>[0],
  ) {
    return this.request<ReturnType<typeof import('./geodata-sqlite-operation').runReverseGeocode>>(
      'reverse-geocode-batch',
      input,
    );
  }

  readPendingGeocode(input: import('./product-commit-operation').PendingMediaGeocodeRequest) {
    return this.request<
      ReturnType<typeof import('./product-commit-operation').runReadPendingMediaGeocodeItems>
    >('read-pending-geocode', input);
  }

  commitMediaGeocode(
    input: readonly import('@/core/geodata/geodata-contract').MediaGeocodeUpdate[],
  ) {
    return this.request<
      ReturnType<typeof import('./product-commit-operation').runCommitMediaGeocodeResults>
    >('commit-media-geocode', input);
  }

  async readRelatedItemReferences(itemId: ItemId): Promise<readonly KnowledgeItemReference[]> {
    const result = await this.request<unknown>('read-related-item-references', parseItemId(itemId));
    if (!Array.isArray(result)) fail('RELATED_ITEM_READ_RESULT_INVALID');
    return result.map(parseKnowledgeItemReference);
  }

  read(sourceIdInput: SourceId): Promise<CommittedProductContinuitySnapshot | null> {
    return this.request<CommittedProductContinuitySnapshot | null>('continuity', {
      sourceId: parseSourceId(sourceIdInput),
    });
  }

  readContentBaselinesById(
    itemIds: readonly ItemId[],
  ): Promise<
    readonly import('./product-continuity-operation').CommittedProductContentBaselineById[]
  > {
    if (itemIds.length === 0) return Promise.resolve([]);
    return this.request('continuity', { mode: 'read-content-baselines-by-id', itemIds });
  }

  readItemsById(
    itemIds: readonly ItemId[],
    visibleOnly = false,
  ): Promise<readonly CommittedProductItemFactById[]> {
    if (itemIds.length === 0) return Promise.resolve([]);
    return this.request<readonly CommittedProductItemFactById[]>('continuity', {
      mode: 'read-items-by-id',
      itemIds,
      ...(visibleOnly ? { visibleOnly } : {}),
    });
  }

  query(request: KnowledgeQuery): Promise<KnowledgeQueryResult> {
    return this.request<KnowledgeQueryResult>('query', validateKnowledgeQuery(request));
  }

  readTextFiles(): Promise<readonly KnowledgeSearchTextFile[]> {
    return this.request('search-projection', { mode: 'READ_TEXT_FILES' });
  }

  searchMediaLocationHits(
    request: import('@/core/knowledge/search-contract').KnowledgeSearchRequest,
    limit: number,
  ) {
    return this.request<readonly import('@/core/knowledge/search-contract').KnowledgeSearchHit[]>(
      'search-media-location',
      { request, limit },
    );
  }

  readSourcePage(
    sourceId: SourceId,
    afterItemId?: ItemId,
    limit = KNOWLEDGE_SEARCH_SOURCE_PAGE_LIMIT,
  ): Promise<KnowledgeSearchSourcePage> {
    return this.request<KnowledgeSearchSourcePage>('search-projection', {
      mode: 'READ_SOURCE_PAGE',
      sourceId,
      ...(afterItemId ? { afterItemId } : {}),
      limit,
    });
  }

  readDeltaPage(
    sourceId: SourceId,
    revision: number,
    afterItemId?: ItemId,
    limit = KNOWLEDGE_SEARCH_SOURCE_PAGE_LIMIT,
  ): Promise<KnowledgeSearchRevisionPage> {
    return this.request<KnowledgeSearchRevisionPage>('search-projection', {
      mode: 'DELTA_PAGE',
      sourceId,
      revision,
      ...(afterItemId ? { afterItemId } : {}),
      limit,
    });
  }

  readSnapshotPage(
    sourceId: SourceId,
    revision: number,
    afterItemId?: ItemId,
    limit = KNOWLEDGE_SEARCH_SOURCE_PAGE_LIMIT,
  ): Promise<KnowledgeSearchRevisionPage> {
    return this.request<KnowledgeSearchRevisionPage>('search-projection', {
      mode: 'SNAPSHOT_PAGE',
      sourceId,
      revision,
      ...(afterItemId ? { afterItemId } : {}),
      limit,
    });
  }

  resolveBoundedItems(
    sourceId: SourceId,
    revision: number,
    itemIds: readonly ItemId[],
  ): Promise<KnowledgeSearchRevisionPage> {
    return this.request<KnowledgeSearchRevisionPage>('search-projection', {
      mode: 'RESOLVE_BOUNDED_ITEMS',
      sourceId,
      revision,
      itemIds: [...itemIds],
    });
  }

  resolveItems(
    itemIds: readonly ItemId[],
  ): Promise<readonly KnowledgeSearchProductProjectionRow[]> {
    return this.request<readonly KnowledgeSearchProductProjectionRow[]>('search-projection', {
      mode: 'RESOLVE_ITEMS',
      itemIds: [...itemIds],
    });
  }
}
