/**
 * @hard-rule Product representation seam: transport-safe DTOs and approved batch parameters.
 * No SQL, parser, queue or lifecycle here; Bridge transports, Product operations validate/write,
 * existing App writer admits work. Consumers extend this seam instead of creating another lane.
 */
import type { ItemId } from '@/core/items/item-id';
import type { KnowledgeItemReference } from '@/core/knowledge/knowledge-item-reference';
import type { LibraryId } from '@/core/knowledge/library-id';
import type { MarkdownProjectedValue } from '@/core/markdown';
import type { MetadataCoverCandidateRepresentation } from '@/core/markdown/markdown-contract';

// REFERENCE_ADOPTION: Zotero fulltext.js processAttachmentIndexQueue, 2026-10-06 decision.
// These constrain derived production, not search requests, E01 pages or media decoding.
export const METADATA_COVER_ID_WINDOW = 50;
export const METADATA_COVER_BATCH_CHARACTERS = 2_000_000;
export type MetadataCoverCandidateReadRequest = {
  readonly libraryId: LibraryId;
  readonly afterItemId?: ItemId;
} & ({ readonly mode: 'ITEMS'; readonly itemIds: readonly ItemId[] } | { readonly mode: 'SCAN' });
export interface MetadataCoverCandidateInput {
  readonly itemId: ItemId;
  readonly reference: KnowledgeItemReference;
  readonly expectedToken: string;
  readonly orderedMetadata: readonly MarkdownProjectedValue[] | null;
}
export interface MetadataCoverCandidateReadResult {
  readonly inputs: readonly MetadataCoverCandidateInput[];
  readonly nextCursor?: ItemId;
  readonly exhausted: boolean;
}
export interface MetadataCoverCandidateCommitRequest {
  readonly libraryId: LibraryId;
  readonly entries: readonly {
    readonly itemId: ItemId;
    readonly expectedToken: string;
    readonly representation: MetadataCoverCandidateRepresentation;
    readonly bindings?: readonly { readonly ordinal: number; readonly targetItemId: ItemId }[];
  }[];
}
export interface MetadataCoverCandidateCommitResult {
  readonly committedItemIds: readonly ItemId[];
  readonly alreadyCurrentItemIds: readonly ItemId[];
  readonly staleItemIds: readonly ItemId[];
}
