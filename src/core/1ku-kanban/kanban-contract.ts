/**
 * OWNER CONTRACT — 1KU-KANBAN domain inputs and transport-safe read results.
 * Consumers use this contract; Product owns persistence and Host owns admission/drain.
 * The creation slice is extended here as each remaining source mechanism is adopted.
 */
import type * as v from 'valibot';
import type { IkuKanbanBodyCapability } from './body-contract';
import { ikuKanbanPrioritySchema } from './card-values';
import type { IkuKanbanBackground } from './card-values';
import type { IkuKanbanListSort, IkuKanbanOnEnter } from './card-values';
export {
  ikuKanbanPrioritySchema,
  ikuKanbanBackgroundSchema,
  parseIkuKanbanBackground,
} from './card-values';
export type { IkuKanbanBackground } from './card-values';
export { parseIkuKanbanMutation } from './mutation-contract';
import type { IkuKanbanMutation } from './mutation-contract';
import type {
  IkuKanbanArchivedItems,
  IkuKanbanUndoStatus,
  IkuKanbanUndoResult,
  IkuKanbanLabel,
  IkuKanbanChecklist,
  IkuKanbanCardRef,
} from './card-detail-contract';
export type { IkuKanbanMutation } from './mutation-contract';
import type {
  IkuKanbanTemplateSaveRequest,
  IkuKanbanTemplateInstantiateRequest,
  IkuKanbanTemplateInstantiateResult,
  IkuKanbanTemplateSummary,
} from './template-contract';

export const IKU_KANBAN_QUERY_KEY = ['1ku-kanban'] as const;
export const IKU_KANBAN_FILE_MEDIA_METADATA_QUERY_KEY = [
  ...IKU_KANBAN_QUERY_KEY,
  'file-media-metadata',
] as const;
export const IKU_KANBAN_ATTACHMENT_PREPARATION_QUERY_KEY = [
  ...IKU_KANBAN_QUERY_KEY,
  'attachment-preparation',
] as const;
export const IKU_KANBAN_ATTACHMENT_ADD_CANCELED = 'KANBAN_ATTACHMENT_ADD_CANCELED';
export const IKU_KANBAN_TEMPLATES_QUERY_KEY = [...IKU_KANBAN_QUERY_KEY, 'templates'] as const;
export interface IkuKanbanMutationResult {
  readonly id: string;
  readonly boardId: string | null;
  readonly createdCardIds?: readonly string[];
  /** Main fact for attachment deletion, used by the Host cover publisher. */
  readonly coverClearedCardId?: string;
  /** Internal Writers may return facts; the public commit always completes this field. */
  readonly changes?: import('./mutation-contract').IkuKanbanChange;
}
export type IkuKanbanMutationCommit = IkuKanbanMutationResult & {
  readonly changes: import('./mutation-contract').IkuKanbanChange;
};

export interface IkuKanbanBoardSummary {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly description: string | null;
  /** Vault-relative card-body destination; absent in legacy payloads. */
  readonly bodyFolder?: string;
  readonly color: string | null;
  readonly background?: IkuKanbanBackground | null;
  readonly archived: boolean;
  readonly pinned: boolean;
  readonly position: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly listCount: number;
  readonly cardCount: number;
}

export interface IkuKanbanCard {
  readonly id: string;
  readonly listId: string;
  readonly title: string;
  readonly description: string | null;
  readonly bodyPath?: string | null;
  readonly bodyFileItemId?: string | null;
  readonly coverAttachmentId?: string | null;
  readonly coverItemId?: string | null;
  readonly coverPath?: string | null;
  readonly coverLinked?: boolean;
  readonly coverUrl?: string | null;
  readonly coverSourceUrl?: string | null;
  readonly coverSourceTitle?: string | null;
  readonly priority: string | null;
  readonly number: number | null;
  readonly position: string;
  readonly completed: boolean;
  readonly collapsed?: boolean | null;
  readonly labelIds?: readonly string[];
  readonly primaryLabelIds?: readonly string[];
  /** Public YAML and inline tags for shortcut matching; never used as card chips. */
  readonly filterTagKeys?: readonly string[];
  readonly checklists?: readonly IkuKanbanChecklist[];
  readonly commentCount?: number;
  readonly attachmentCount?: number;
  readonly blockedBy?: readonly IkuKanbanCardRef[];
  readonly dueAt?: number | null;
  readonly repeat?: import('./card-values').IkuKanbanRepeat | null;
  readonly updatedAt?: number;
  readonly createdAt?: number;
  readonly listAddedAt?: number;
}

export interface IkuKanbanBoardView {
  readonly board: IkuKanbanBoardSummary;
  readonly labels?: readonly IkuKanbanLabel[];
  readonly lists: readonly {
    readonly id: string;
    readonly name: string;
    readonly color: string | null;
    readonly position: string;
    readonly wipLimit?: number | null;
    readonly sortMode?: IkuKanbanListSort | null;
    readonly onEnter?: IkuKanbanOnEnter | null;
    readonly cardDensity?: 'compact' | null;
    readonly visibleCardLimit?: number | null;
    readonly cards: readonly IkuKanbanCard[];
  }[];
}

/** View-bound Host writes publish one cache refresh after commit; consumers do not repeat it. */
export type IkuKanbanCoverPhase = 'reading' | 'redirecting' | 'downloading' | 'saving';

export interface IkuKanbanCapability extends Partial<IkuKanbanBodyCapability> {
  replaceBoardTag?(boardId: string, from: string, to: string, color: string): Promise<void>;
  ensureFileDetails?(itemId: string): Promise<string>;
  readFileMediaMetadata?(
    itemId: import('../items/item-id').ItemId,
  ): Promise<import('../knowledge/query-contract').ItemMediaMetadataFact | null>;
  readonly fileOpen?: import('../knowledge/native-file-open').NativeFileOpen;
  openBoardFolder?(boardId: string): Promise<void>;
  addAttachment?(
    input: import('./attachment-contract').IkuKanbanAttachmentAddRequest,
    onPending?: (attachment: import('./card-detail-contract').IkuKanbanAttachment | null) => void,
    signal?: AbortSignal,
  ): Promise<import('./card-detail-contract').IkuKanbanAttachment | null>;
  prepareAttachments?(
    cardId: string,
    signal: AbortSignal,
    onPrepared: (attachment: import('./card-detail-contract').IkuKanbanAttachment) => void,
    attachmentIds: readonly string[],
    body?: {
      targets: readonly string[];
      missingItemIds?: readonly import('../items/item-id').ItemId[];
      onPrepared(target: string, present: boolean): void;
    },
  ): Promise<void>;
  openAttachment?(
    cardId: string,
    attachmentId: string | import('../knowledge/knowledge-item-reference').KnowledgeItemReference,
    intent?: 'reveal',
    activityId?: string,
  ): Promise<void>;
  copyAttachment?(
    cardId: string,
    attachmentId: string | import('../knowledge/knowledge-item-reference').KnowledgeItemReference,
  ): Promise<void>;
  refreshAttachment?(
    cardId: string,
    target: import('./attachment-contract').IkuKanbanAttachmentRecoveryTarget,
    signal?: AbortSignal,
  ): Promise<import('../knowledge/product-model').ProductAvailability>;
  locateAttachment?(
    cardId: string,
    target: import('./attachment-contract').IkuKanbanAttachmentRecoveryTarget,
    signal: AbortSignal,
  ): Promise<boolean>;
  /** Private Host composition: UI activation still enters NativeFileOpen with attachment identity. */
  readAttachmentOfficeDocument?(
    cardId: string,
    attachmentId: string,
    signal: AbortSignal,
    activityId?: string,
  ): Promise<{ name: string; bytes: Uint8Array; revision: string }>;
  saveAttachmentOfficeDocument?(
    cardId: string,
    attachmentId: string,
    bytes: Uint8Array | Promise<Uint8Array>,
    revision: string,
    activityId?: string,
  ): Promise<string>;
  /** Host composition only; UI opens attachment identities through NativeFileOpen. */
  serveAttachmentHtml?(
    cardId: string,
    attachmentId: string,
    signal: AbortSignal,
    activityId?: string,
  ): Promise<import('../knowledge/native-file-open').NativeHtmlDocument>;
  editAttachment?(input: import('./attachment-contract').IkuKanbanAttachmentEdit): Promise<void>;
  loadAttachmentPreview?(
    cardId: string,
    attachmentId: string | import('../knowledge/knowledge-item-reference').KnowledgeItemReference,
    signal: AbortSignal,
    activityId?: string,
    purpose?: 'cover' | 'original',
  ): Promise<import('../knowledge/query-contract').KnowledgeLibraryCoverResource | null>;
  /** Existing cover qualification/fallback, requested by the displayed consumer. */
  loadCoverPreview?(
    cover:
      | Pick<IkuKanbanCard, 'coverPath' | 'coverLinked'>
      | { readonly urlKey: string; readonly coverUri: string; readonly kind?: 'site-icon' },
    signal: AbortSignal,
  ): Promise<string | null>;
  mountAttachmentMedia?(
    cardId: string,
    attachmentId: string,
    target: HTMLElement,
    signal: AbortSignal,
    activityId?: string,
    presentation?: 'inline-audio',
  ): Promise<import('../knowledge/native-file-open').NativeMediaViewer>;
  exportAttachments?(
    request: import('./attachment-contract').IkuKanbanAttachmentExportRequest,
  ): Promise<import('./attachment-contract').IkuKanbanAttachmentExportResult | null>;
  recordAttachmentBatch?(
    request: import('./attachment-contract').IkuKanbanAttachmentBatchRequest,
  ): Promise<
    import('./card-values').IkuKanbanAttachmentBatch & {
      readonly changes: import('./mutation-contract').IkuKanbanChange;
    }
  >;
  saveReferenceLink?(
    input: Pick<import('./attachment-contract').IkuKanbanWebLinkSaveRequest, 'cardId' | 'url'>,
    signal: AbortSignal,
  ): Promise<void>;
  prepareBodyWebPreviews?(
    urls: readonly string[],
    publish: (preview: import('./card-detail-contract').IkuBodyWebPreview) => void,
    signal: AbortSignal,
    visibleUrls?: ReadonlyMap<string, AbortSignal>,
  ): Promise<void>;
  refreshBodyWebPreview?(url: string, signal: AbortSignal): Promise<void>;
  setBodyWebCover?(cardId: string, url: string, manualLink?: boolean): Promise<void>;
  offerReadyCover?(
    cardId: string,
    cover: import('./attachment-contract').IkuKanbanReadyCover,
    observedAt: number,
    signal: AbortSignal,
  ): Promise<void>;
  addCoverFromFile?(cardId: string): Promise<void>;
  addCoverFromUrl?(
    cardId: string,
    url: string,
    signal: AbortSignal,
    onPhase: ((phase: IkuKanbanCoverPhase) => void) | undefined,
    commit: (save: () => Promise<void>) => Promise<void>,
  ): Promise<void>;
  coverLinkPreviewsEnabled?(): Promise<boolean>;
  setCoverLinkPreviewsEnabled?(enabled: boolean): Promise<void>;
  listBoards(): Promise<readonly IkuKanbanBoardSummary[]>;
  getBoard(id: string): Promise<IkuKanbanBoardView | null>;
  readCard(
    id: string,
    sections: readonly import('./card-detail-contract').IkuKanbanDetailSection[],
  ): Promise<import('./card-detail-contract').IkuKanbanCardProjection | null>;
  getArchived(boardId: string): Promise<IkuKanbanArchivedItems | null>;
  mutateBatch(input: readonly IkuKanbanMutation[]): Promise<readonly IkuKanbanMutationCommit[]>;
  undoStatus(scopeBoardId?: string): Promise<IkuKanbanUndoStatus>;
  undo(scopeBoardId?: string): Promise<IkuKanbanUndoResult>;
  redo(scopeBoardId?: string): Promise<IkuKanbanUndoResult>;
  getAgenda(): Promise<IkuKanbanAgendaView>;
  listTemplates(): Promise<readonly IkuKanbanTemplateSummary[]>;
  saveTemplate(input: IkuKanbanTemplateSaveRequest): Promise<{ id: string }>;
  renameTemplate(id: string, name: string): Promise<void>;
  deleteTemplate(id: string): Promise<void>;
  instantiateTemplate(
    input: IkuKanbanTemplateInstantiateRequest,
  ): Promise<IkuKanbanTemplateInstantiateResult>;
  mutate(input: IkuKanbanMutation): Promise<IkuKanbanMutationCommit>;
}

export type IkuKanbanCardPriority = v.InferOutput<typeof ikuKanbanPrioritySchema>;
export interface IkuKanbanAgendaItem {
  readonly cardId: string;
  readonly title: string;
  readonly boardId: string;
  readonly boardName: string;
  readonly boardColor: string | null;
  readonly listId: string;
  readonly listName: string;
  readonly dueAt: number | null;
  readonly priority: IkuKanbanCardPriority | null;
  readonly completedAt: number | null;
  readonly blocked: boolean;
}
export interface IkuKanbanAgendaView {
  readonly dayStart: number;
  readonly upcomingDays: number;
  readonly completedDays: number;
  readonly overdue: readonly IkuKanbanAgendaItem[];
  readonly today: readonly IkuKanbanAgendaItem[];
  readonly upcoming: readonly IkuKanbanAgendaItem[];
  readonly completed: readonly IkuKanbanAgendaItem[];
  readonly totals: Readonly<Record<'overdue' | 'today' | 'upcoming' | 'completed', number>>;
}
