/** Source 121a4b8 card read payloads. Product reads one target; UI owns no durable copy. */
import * as v from 'valibot';
import type { IkuKanbanCard } from './kanban-contract';
import type {
  IkuKanbanRepeat,
  IkuKanbanRequirement,
  IkuKanbanReferenceLink,
  IkuKanbanAttachmentBatch,
  IkuKanbanCommentProvenance,
} from './card-values';
export interface IkuKanbanCardRef {
  file?: import('../knowledge/knowledge-item-reference').KnowledgeItemReference;
  cardId: string;
  title: string;
  completed: boolean;
  archived: boolean;
  boardId: string;
  boardName: string;
  listName: string;
}
export const isOpenIkuKanbanBlocker = (ref: Pick<IkuKanbanCardRef, 'completed' | 'archived'>) =>
  !ref.completed && !ref.archived;
export interface IkuKanbanLabel {
  id: string;
  tagId?: string;
  name: string;
  color: string;
  /** File-observed tag with no project role reference yet. */
  vaultTag?: boolean;
}
export interface IkuKanbanComment {
  id: string;
  body: string;
  author: string | null;
  provenance?: IkuKanbanCommentProvenance | null;
  requirementNumbers?: number[];
  createdAt: number;
  updatedAt: number;
}
export interface IkuKanbanChecklistItem {
  id: string;
  text: string;
  completed: boolean;
  position: string;
}
export interface IkuKanbanChecklist {
  id: string;
  name: string;
  position: string;
  items: IkuKanbanChecklistItem[];
}
export interface IkuKanbanAttachment {
  /** Query/operation lifetime only; never persisted as file availability or Source state. */
  processing?: 'adding' | 'preparing' | 'checking' | undefined;
  /** Main membership references; file source/currentness are projected from the public Item. */
  itemId?: string | null;
  sourceId?: string | null;
  relativeScopeKey?: string | null;
  directLink?: boolean;
  availability?: import('../knowledge/product-model').ProductAvailability;
  note?: string | null;
  contentSha256?: string | null;
  contentMtimeMs?: number | null;
  identityKey?: string | null;
  /** Host-only resource URL; never persisted or used as filesystem authority. */
  resourceUrl?: string | null;
  id: string;
  filename: string;
  relPath: string;
  localPath?: string | null;
  purpose?: 'delivery' | 'reference';
  mime: string | null;
  size: number | null;
  sourceUrl: string | null;
  sourceTitle: string | null;
  createdAt: number;
}
export interface IkuKanbanActivity {
  id: string;
  cardId: string | null;
  type: string;
  data: unknown;
  createdAt: number;
}
export interface IkuKanbanCardDetail extends IkuKanbanCard {
  /** Query scope metadata from Main; null is a file without project membership. */
  boardId?: string | null;
  /** Query projection only; an absent marker denotes an existing complete snapshot. */
  loadedSections?: readonly IkuKanbanDetailSection[];
  labels?: readonly IkuKanbanLabel[];
  number: number;
  updatedAt?: number;
  dueAt: number | null;
  repeat: IkuKanbanRepeat | null;
  collapsed: boolean | null;
  labelIds: string[];
  primaryLabelIds?: readonly string[];
  checklists: IkuKanbanChecklist[];
  comments: IkuKanbanComment[];
  attachments: IkuKanbanAttachment[];
  bodyAttachments?: readonly (import('../knowledge/query-contract').KnowledgeBodyAttachment & {
    /** Host projection for the sidebar subtitle only. File operations use reference. */
    readonly displayPath?: string;
  })[];
  /** HTTP(S) targets from the currently committed Markdown body, in reference order. */
  bodyWebLinks?: readonly {
    readonly url: string;
    readonly targets: readonly string[];
    readonly observedAt?: number;
  }[];
  /** Complete source links whose file identity has not been resolved yet. */
  bodyUnboundFiles?: readonly {
    readonly target: string;
    readonly filename: string;
    readonly observedAt?: number;
  }[];
  attachmentBatches?: IkuKanbanAttachmentBatch[];
  referenceLinks?: IkuKanbanReferenceLink[];
  requirements?: IkuKanbanRequirement[];
  coverAttachmentId: string | null;
  coverClearedAt?: number;
  activities: IkuKanbanActivity[];
  blockedBy: IkuKanbanCardRef[];
  blocking: IkuKanbanCardRef[];
}

/** The Host resolves the settled preview from the library's derived cache. */
export interface IkuBodyWebPreviewRecord {
  readonly urlKey: string;
  readonly title: string | null;
  readonly coverFilename: string | null;
  readonly failed?: boolean;
}

export interface IkuBodyWebPreview extends IkuBodyWebPreviewRecord {
  readonly coverUri: string | null;
  readonly siteIconUri?: string;
  readonly siteIconSourceUri?: string;
}
const integer = v.pipe(v.number(), v.safeInteger());
export const IKU_KANBAN_DETAIL_SECTIONS = [
  'comments',
  'checklists',
  'dependencies',
  'attachments',
  'activity',
] as const;
export type IkuKanbanDetailSection = (typeof IKU_KANBAN_DETAIL_SECTIONS)[number];
export const IKU_KANBAN_DETAIL_SECTION_FIELDS = {
  comments: ['comments'],
  checklists: ['checklists'],
  dependencies: ['blockedBy', 'blocking'],
  attachments: [
    'attachments',
    'bodyAttachments',
    'bodyWebLinks',
    'bodyUnboundFiles',
    'attachmentBatches',
    'referenceLinks',
  ],
  activity: ['activities'],
} as const satisfies Record<IkuKanbanDetailSection, readonly (keyof IkuKanbanCardDetail)[]>;
type SectionField = (typeof IKU_KANBAN_DETAIL_SECTION_FIELDS)[IkuKanbanDetailSection][number];
/** Unrequested sections are not a complete detail snapshot. */
export type IkuKanbanCardProjection = Omit<IkuKanbanCardDetail, SectionField> &
  Partial<Pick<IkuKanbanCardDetail, SectionField>>;
export const ikuKanbanCardReadSchema = v.pipe(
  v.object({
    id: v.pipe(v.string(), v.minLength(1)),
    view: v.optional(v.picklist(['full', 'summary', 'comments', 'history', 'attachments'])),
    sections: v.optional(v.array(v.picklist(IKU_KANBAN_DETAIL_SECTIONS))),
    requirementNumber: v.optional(v.pipe(integer, v.minValue(1))),
    updatedAfter: v.optional(v.pipe(integer, v.minValue(0))),
    offset: v.optional(v.pipe(integer, v.minValue(0))),
    limit: v.optional(v.pipe(integer, v.minValue(1), v.maxValue(100))),
  }),
  v.check(
    (r) =>
      (r.sections === undefined || r.view === undefined || r.view === 'full') &&
      ((r.requirementNumber === undefined && r.updatedAfter === undefined) ||
        r.view === 'comments') &&
      ((r.offset === undefined && r.limit === undefined) ||
        r.view === 'comments' ||
        r.view === 'attachments'),
    'Invalid card read mode',
  ),
);
export type IkuKanbanCardReadOptions = Omit<v.InferOutput<typeof ikuKanbanCardReadSchema>, 'id'>;
export type IkuKanbanCardSummary = Pick<
  IkuKanbanCardDetail,
  | 'id'
  | 'number'
  | 'updatedAt'
  | 'title'
  | 'completed'
  | 'labelIds'
  | 'primaryLabelIds'
  | 'requirements'
  | 'blockedBy'
  | 'blocking'
> & {
  view: 'summary';
  description: string | null;
  labels: IkuKanbanLabel[];
  location: { boardId: string; boardName: string; listId: string; listName: string };
  available: {
    comments: number;
    commentsUpdatedAt: number | null;
    attachments: number;
    attachmentBatches: number;
    history: boolean;
  };
};
export type IkuKanbanCardReadView =
  | IkuKanbanCardDetail
  | IkuKanbanCardSummary
  | { view: 'history'; id: string; number: number; history: string | null }
  | {
      view: 'comments';
      id: string;
      number: number;
      comments: IkuKanbanComment[];
      offset: number;
      nextOffset: number | null;
    }
  | {
      view: 'attachments';
      id: string;
      number: number;
      attachments: IkuKanbanAttachment[];
      attachmentBatches: IkuKanbanAttachmentBatch[];
      referenceLinks: IkuKanbanReferenceLink[];
      offset: number;
      nextOffset: number | null;
    };
export interface IkuKanbanArchivedItems {
  boardId: string;
  lists: { id: string; name: string; color: string | null; cardCount: number }[];
  cards: {
    id: string;
    title: string;
    listId: string;
    listName: string;
    listClosed: boolean;
    updatedAt: number;
  }[];
}
export interface IkuKanbanUndoStatus {
  canUndo: boolean;
  canRedo: boolean;
  undoDescription: string | null;
  redoDescription: string | null;
}
export interface IkuKanbanUndoResult {
  applied: boolean;
  boardId: string | null;
  changes?: import('./mutation-contract').IkuKanbanChange;
  error?: string;
  /** Host follows the same title changes through the native file rename interface. */
  renamedCardIds?: readonly string[];
}
