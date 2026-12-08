/**
 * OWNER CONTRACT — Worker-local dispatcher for the single Product transport seam.
 * Owns only dispatch from one transport envelope to existing Product data operations.
 * Does not own SQL, transactions, migration policy, Product state, retry/cache, or lifecycle.
 */
import type { DatabaseSync } from 'node:sqlite';
import { readMediaCoverInputs, commitMediaCoverResults } from './media-cover-derivation-operation';
import type {
  MediaCoverReadRequest,
  MediaCoverCommitRequest,
} from './media-cover-derivation-contract';
import { runMarkdownPropertyRecovery } from '@/data/markdown/markdown-property-recovery';
import { runFileFieldsOperation } from './file-fields-operation';
import { runGlobalTagOperation } from './global-tag-operation';
import { runEnsureGeodata, runReverseGeocode } from './geodata-sqlite-operation';
import { retireTagRenameHistory } from './1ku-kanban/undo-operation';
import { runKanbanSearch } from './search/kanban-search-operation';
import { runIkuKanbanAgenda } from './1ku-kanban/agenda-operation';
import { runIkuKanbanTemplate } from './1ku-kanban/template-operation';
import { runIkuKanbanBody } from './1ku-kanban/body-operation';
import {
  runIkuKanbanCoverAttachment,
  runIkuKanbanAttachment,
} from './1ku-kanban/attachment-operation';
import {
  runIkuKanbanBoard,
  runIkuKanbanBoards,
  runIkuKanbanMutation,
  runIkuKanbanBatch,
  runIkuKanbanCard,
  ensureFileDetails,
  runIkuKanbanArchived,
  runIkuKanbanUndo,
} from './1ku-kanban/kanban-operation';
import {
  readMetadataCoverCandidateInputs,
  commitMetadataCoverCandidates,
} from './metadata-cover-candidate-operation';
import type {
  MetadataCoverCandidateReadRequest,
  MetadataCoverCandidateCommitRequest,
} from './metadata-cover-candidate-contract';
import {
  runKnowledgeQueryOperation,
  runReadQuerySourceBaselines,
} from '@/data/database/knowledge-query-operation';
import {
  runKnowledgeSpaceMountVisibilityReadOperation,
  runRelatedItemsReadOperation,
  runRelatedItemReferencesReadOperation,
  runKnowledgeBodyReferenceOperation,
} from './knowledge-materialization-operation';
import { runCommittedProductContinuityOperation } from './product-continuity-operation';
import {
  runNavigationLkgReadOperation,
  runNavigationLkgWriteOperation,
} from './navigation-lkg-operation';
import {
  runProductFoundationInitializationOperation,
  runProductFoundationPreflightOperation,
  runProductIntegrityMarkerOperation,
} from './product-foundation-operation';
import {
  runKnowledgeSearchProjectionOperation,
  runSearchMediaLocationHits,
} from './search/knowledge-search-projection-operation';
import {
  runKnowledgeMutation,
  runReadCommittedSpaceMountProjection,
  runReadDomainSnapshot,
  runReadDomainMutationBasis,
  runReadSourceIngestionContext,
  runReadSourceIngestionItems,
  runReadPresentSourceLocators,
  runReadItemDisplayFacts,
  runReadItemMediaMetadata,
  runReadPendingMediaGeocodeItems,
  runCommitMediaGeocodeResults,
  runReadSourcesById,
  runReadC01RuntimeState,
  runReadC01ReceivedArtifacts,
  runReadC01CheckpointStatus,
  runReadPendingC01Publications,
  runCompleteC01Publication,
  runReadSourceRetirements,
  runReadPendingTrashCleanup,
  runReadDeviceSourceState,
  runCompactC01Checkpoint,
  type C01CheckpointRequest,
  type KnowledgeMutationRequest,
} from './product-commit-operation';

function fail(): never {
  throw new Error('PRODUCT_WORKER_OPERATION_PAYLOAD_INVALID');
}

export function runProductWorkerOperation(database: DatabaseSync, input: unknown): unknown {
  if (typeof input !== 'object' || input === null || !('kind' in input)) fail();
  const envelope = input as { readonly kind: unknown; readonly payload?: unknown };
  if (typeof envelope.kind !== 'string') fail();

  switch (envelope.kind) {
    case 'global-tags':
      return runGlobalTagOperation(database, envelope.payload, retireTagRenameHistory);
    case 'file-fields':
      return runFileFieldsOperation(database, envelope.payload);
    case 'kanban-attachment':
      return runIkuKanbanAttachment(database, envelope.payload);
    case 'kanban-cover-attachment':
      return runIkuKanbanCoverAttachment(database, envelope.payload);
    case 'kanban-body':
      return runIkuKanbanBody(database, envelope.payload);
    case 'kanban-search':
      return runKanbanSearch(database, envelope.payload);
    case 'kanban-agenda':
      return runIkuKanbanAgenda(database);
    case 'kanban-template':
      return runIkuKanbanTemplate(database, envelope.payload);
    case 'kanban-list-boards':
      return runIkuKanbanBoards(database);
    case 'kanban-get-board':
      return runIkuKanbanBoard(database, envelope.payload);
    case 'kanban-mutate':
      return runIkuKanbanMutation(database, envelope.payload);
    case 'kanban-mutate-with-body': {
      const payload = envelope.payload as {
        command?: unknown;
        bodySources?: unknown;
        prepareBodies?: unknown;
      } | null;
      if (!payload || typeof payload !== 'object') fail();
      if (payload.prepareBodies !== undefined && typeof payload.prepareBodies !== 'boolean') fail();
      return runIkuKanbanMutation(
        database,
        payload.command,
        payload.bodySources,
        payload.prepareBodies === true,
      );
    }
    case 'kanban-mutate-batch': {
      if (Array.isArray(envelope.payload)) return runIkuKanbanBatch(database, envelope.payload);
      const payload = envelope.payload as { commands?: unknown; prepareBodies?: unknown } | null;
      if (!payload || typeof payload.prepareBodies !== 'boolean') fail();
      return runIkuKanbanBatch(database, payload.commands, payload.prepareBodies === true);
    }
    case 'kanban-get-card':
      return runIkuKanbanCard(database, envelope.payload);
    case 'file-details-ensure':
      return ensureFileDetails(database, envelope.payload);
    case 'kanban-archived':
      return runIkuKanbanArchived(database, envelope.payload);
    case 'kanban-undo':
      return runIkuKanbanUndo(database, envelope.payload);
    case 'read-media-cover-inputs':
      return readMediaCoverInputs(database, envelope.payload as MediaCoverReadRequest);
    case 'commit-media-cover-results':
      return commitMediaCoverResults(database, envelope.payload as MediaCoverCommitRequest);
    case 'read-metadata-cover-candidate-inputs':
      return readMetadataCoverCandidateInputs(
        database,
        envelope.payload as MetadataCoverCandidateReadRequest,
      );
    case 'commit-metadata-cover-candidates':
      return commitMetadataCoverCandidates(
        database,
        envelope.payload as MetadataCoverCandidateCommitRequest,
      );
    case 'commit-knowledge-mutation':
      return runKnowledgeMutation(database, envelope.payload as KnowledgeMutationRequest);
    case 'read-domain-snapshot': {
      const scope = envelope.payload;
      return runReadDomainSnapshot(
        database,
        scope === 'SPACE_NAMES' || scope === 'MOUNT_TOPOLOGY' ? scope : 'FULL',
      );
    }
    case 'read-domain-mutation-basis':
      return runReadDomainMutationBasis(database, envelope.payload);
    case 'read-source-ingestion-context':
      return runReadSourceIngestionContext(
        database,
        envelope.payload as import('./product-commit-operation').SourceIngestionContextRequest,
      );
    case 'read-source-ingestion-items':
      return runReadSourceIngestionItems(
        database,
        envelope.payload as import('./product-commit-operation').SourceIngestionReadRequest,
      );
    case 'read-present-source-locators':
      return runReadPresentSourceLocators(
        database,
        envelope.payload as Parameters<typeof runReadPresentSourceLocators>[1],
      );
    case 'body-references':
      return runKnowledgeBodyReferenceOperation(database, envelope.payload);
    case 'read-query-source-baselines':
      return runReadQuerySourceBaselines(database, envelope.payload);
    case 'read-item-display-facts':
      return runReadItemDisplayFacts(database, envelope.payload);
    case 'read-item-media-metadata':
      return runReadItemMediaMetadata(database, envelope.payload);
    case 'ensure-geodata-db':
      return runEnsureGeodata(envelope.payload as Parameters<typeof runEnsureGeodata>[0]);
    case 'reverse-geocode-batch':
      return runReverseGeocode(envelope.payload as Parameters<typeof runReverseGeocode>[0]);
    case 'read-pending-geocode':
      return runReadPendingMediaGeocodeItems(
        database,
        envelope.payload as Parameters<typeof runReadPendingMediaGeocodeItems>[1],
      );
    case 'commit-media-geocode':
      return runCommitMediaGeocodeResults(
        database,
        envelope.payload as Parameters<typeof runCommitMediaGeocodeResults>[1],
      );
    case 'read-sources-by-id':
      return runReadSourcesById(database, envelope.payload);
    case 'read-c01-runtime-state':
      return runReadC01RuntimeState(
        database,
        envelope.payload as import('./product-commit-operation').C01RuntimeCursor | undefined,
      );
    case 'read-pending-c01-publications':
      return runReadPendingC01Publications(database);
    case 'read-c01-received-artifacts':
      return runReadC01ReceivedArtifacts(database);
    case 'read-c01-checkpoint-status':
      return runReadC01CheckpointStatus(database);
    case 'read-source-retirements':
      return runReadSourceRetirements(database);
    case 'read-pending-trash-cleanup':
      return runReadPendingTrashCleanup(database);
    case 'read-device-source-state':
      return runReadDeviceSourceState(database, envelope.payload);
    case 'compact-c01-checkpoint':
      return runCompactC01Checkpoint(database, envelope.payload as C01CheckpointRequest);
    case 'complete-c01-publication':
      return runCompleteC01Publication(
        database,
        envelope.payload as { readonly publicationId: string; readonly commitSequence: number },
      );
    case 'markdown-property-recovery':
      return runMarkdownPropertyRecovery(database, envelope.payload);
    case 'read-navigation-lkg':
      return runNavigationLkgReadOperation(database, envelope.payload);
    case 'write-navigation-lkg':
      return runNavigationLkgWriteOperation(database, envelope.payload);
    case 'read-related-items':
      return runRelatedItemsReadOperation(database, envelope.payload);
    case 'read-related-item-references':
      return runRelatedItemReferencesReadOperation(database, envelope.payload);
    case 'initialize-preflight':
      return runProductFoundationPreflightOperation(database, envelope.payload);
    case 'initialize':
      return runProductFoundationInitializationOperation(database, envelope.payload);
    case 'mark-integrity-check-required':
      return runProductIntegrityMarkerOperation(database, envelope.payload);
    case 'read-space-mount-projection':
      return runReadCommittedSpaceMountProjection(database);
    case 'read-space-mount-visibility':
      return runKnowledgeSpaceMountVisibilityReadOperation(database, envelope.payload);
    case 'continuity':
      return runCommittedProductContinuityOperation(database, envelope.payload);
    case 'query':
      return runKnowledgeQueryOperation(database, envelope.payload);
    case 'search-projection':
      return runKnowledgeSearchProjectionOperation(database, envelope.payload);
    case 'search-media-location':
      return runSearchMediaLocationHits(
        database,
        envelope.payload as Parameters<typeof runSearchMediaLocationHits>[1],
      );
    default:
      return fail();
  }
}
