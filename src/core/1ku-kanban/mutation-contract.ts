/** Source 121a4b8 mutation union. External callers cannot submit Undo-only operations. */
import * as v from 'valibot';
import type { IkuKanbanDetailSection } from './card-detail-contract';
import {
  ikuKanbanPrioritySchema,
  ikuKanbanBodyFolderSchema,
  ikuKanbanBackgroundSchema,
  ikuKanbanRepeatSchema,
  ikuKanbanListSortSchema,
  ikuKanbanOnEnterSchema,
  ikuKanbanRequirementsSchema,
  ikuKanbanReferenceLinksSchema,
  ikuKanbanRequirementNumbersSchema,
  ikuKanbanCommentProvenanceSchema,
} from './card-values';
const id = v.pipe(v.string(), v.minLength(1));
const color = v.pipe(v.string(), v.maxLength(32));
const integer = v.pipe(v.number(), v.safeInteger());
const positive = v.pipe(integer, v.minValue(1));
const optId = v.optional(id),
  nullableId = v.optional(v.nullable(id));
const neighbors = { beforeId: nullableId, afterId: nullableId };
const commentPatch = {
  body: v.optional(id),
  author: v.optional(v.nullable(v.string())),
  provenance: v.optional(v.nullable(ikuKanbanCommentProvenanceSchema)),
  requirementNumbers: v.optional(ikuKanbanRequirementNumbersSchema),
};
export const ikuKanbanRecordedMutationSchema = v.variant('type', [
  v.object({
    type: v.literal('project.create'),
    name: id,
    description: v.optional(v.string()),
    color: v.optional(color),
  }),
  v.object({
    type: v.literal('project.update'),
    id,
    patch: v.object({
      name: v.optional(id),
      description: v.optional(v.nullable(v.string())),
      color: v.optional(v.nullable(color)),
      archived: v.optional(v.boolean()),
    }),
  }),
  v.object({ type: v.literal('project.delete'), id }),
  v.object({
    type: v.literal('board.create'),
    id: optId,
    projectId: optId,
    name: id,
    description: v.optional(v.string()),
    bodyFolder: v.optional(ikuKanbanBodyFolderSchema),
  }),
  v.object({
    type: v.literal('board.update'),
    id,
    patch: v.object({
      name: v.optional(id),
      description: v.optional(v.nullable(v.string())),
      color: v.optional(v.nullable(color)),
      background: v.optional(v.nullable(ikuKanbanBackgroundSchema)),
      pinned: v.optional(v.boolean()),
      archived: v.optional(v.boolean()),
      swimlaneMode: v.optional(v.nullable(v.literal('priority'))),
    }),
  }),
  v.object({ type: v.literal('board.delete'), id, deleteFilesConfirmed: v.optional(v.boolean()) }),
  v.object({ type: v.literal('board.duplicate'), id, newId: optId }),
  v.object({ type: v.literal('board.move'), id, ...neighbors }),
  v.object({
    type: v.literal('list.create'),
    id: optId,
    boardId: id,
    name: id,
    color: v.optional(color),
  }),
  v.object({
    type: v.literal('list.update'),
    id,
    patch: v.object({
      name: v.optional(id),
      color: v.optional(v.nullable(color)),
      closed: v.optional(v.boolean()),
      wipLimit: v.optional(v.nullable(positive)),
      sortMode: v.optional(v.nullable(ikuKanbanListSortSchema)),
      onEnter: v.optional(v.nullable(ikuKanbanOnEnterSchema)),
      cardDensity: v.optional(v.nullable(v.literal('compact'))),
      visibleCardLimit: v.optional(v.nullable(v.pipe(positive, v.maxValue(1000)))),
    }),
  }),
  v.object({ type: v.literal('list.delete'), id, deleteFilesConfirmed: v.optional(v.boolean()) }),
  v.object({ type: v.literal('list.move'), id, ...neighbors }),
  v.object({
    type: v.literal('card.create'),
    id: optId,
    number: v.optional(positive),
    listId: id,
    title: id,
    priority: v.optional(v.nullable(ikuKanbanPrioritySchema)),
  }),
  v.object({
    type: v.literal('card.update'),
    id,
    patch: v.object({
      title: v.optional(id),
      description: v.optional(v.nullable(v.string())),
      completed: v.optional(v.boolean()),
      dueAt: v.optional(v.nullable(integer)),
      priority: v.optional(v.nullable(ikuKanbanPrioritySchema)),
      repeat: v.optional(v.nullable(ikuKanbanRepeatSchema)),
      collapsed: v.optional(v.nullable(v.boolean())),
      archived: v.optional(v.boolean()),
      coverAttachmentId: nullableId,
      coverClearedAt: v.optional(v.nullable(integer)),
      referenceLinks: v.optional(ikuKanbanReferenceLinksSchema),
      requirements: v.optional(ikuKanbanRequirementsSchema),
    }),
  }),
  v.object({ type: v.literal('card.delete'), id, deleteFilesConfirmed: v.optional(v.boolean()) }),
  v.object({
    type: v.literal('card.move'),
    id,
    toListId: id,
    ...neighbors,
    listAddedAt: v.optional(integer),
  }),
  v.object({
    type: v.literal('card.setLabels'),
    id,
    labelIds: v.array(id),
    primaryLabelIds: v.optional(v.array(id)),
    replaceLabel: v.optional(v.object({ boardId: id, from: id, to: id, color })),
    toggleLabel: v.optional(
      v.variant('kind', [
        v.object({
          kind: v.literal('existing'),
          id,
          role: v.picklist(['primary', 'related']),
          present: v.optional(v.boolean()),
        }),
        v.object({
          kind: v.literal('vault'),
          name: id,
          color,
          role: v.picklist(['primary', 'related']),
          present: v.optional(v.boolean()),
        }),
      ]),
    ),
    /** Legacy callers/Undo records are converted at the mutation boundary only. */
    primaryLabelId: nullableId,
  }),
  v.object({ type: v.literal('card.addBlocker'), id, blockerId: id }),
  v.object({ type: v.literal('card.removeBlocker'), id, blockerId: id }),
  v.object({ type: v.literal('label.create'), id: optId, boardId: id, name: id, color }),
  v.object({
    type: v.literal('label.update'),
    id,
    patch: v.object({ name: v.optional(id), color: v.optional(color) }),
  }),
  v.object({ type: v.literal('label.delete'), id }),
  v.object({ type: v.literal('checklist.create'), id: optId, cardId: id, name: id }),
  v.object({ type: v.literal('checklist.update'), id, patch: v.object({ name: v.optional(id) }) }),
  v.object({ type: v.literal('checklist.delete'), id }),
  v.object({ type: v.literal('checklistItem.create'), id: optId, checklistId: id, text: id }),
  v.object({
    type: v.literal('checklistItem.update'),
    id,
    patch: v.object({ text: v.optional(id), completed: v.optional(v.boolean()) }),
  }),
  v.object({ type: v.literal('checklistItem.delete'), id }),
  v.object({ type: v.literal('checklistItem.move'), id, toChecklistId: id, ...neighbors }),
  v.object({ type: v.literal('comment.create'), ...commentPatch, id: optId, cardId: id, body: id }),
  v.object({ type: v.literal('comment.update'), id, patch: v.object(commentPatch) }),
  v.object({ type: v.literal('comment.delete'), id }),
  v.object({ type: v.literal('attachment.delete'), id, keepFile: v.optional(v.boolean()) }),
  v.object({
    type: v.literal('card.spawnNext'),
    id,
    copyId: id,
    toListId: id,
    copyNumber: v.optional(positive),
    description: v.optional(v.string()),
  }),
  v.object({ type: v.literal('card.unspawnNext'), id, copyId: id, repeat: ikuKanbanRepeatSchema }),
  v.object({
    type: v.literal('restore'),
    payload: v.looseObject({
      kind: v.picklist([
        'card',
        'list',
        'board',
        'checklist',
        'checklistItem',
        'comment',
        'label',
        'attachment',
      ]),
    }),
  }),
]);
export type IkuKanbanRecordedMutation = v.InferOutput<typeof ikuKanbanRecordedMutationSchema>;
export type IkuKanbanMutation = Exclude<
  IkuKanbanRecordedMutation,
  { type: 'restore' | 'card.spawnNext' | 'card.unspawnNext' }
>;

/** Submitted facts, never inferred from a child ID by a renderer. */
export type IkuKanbanReadDomain = IkuKanbanDetailSection | 'identity' | 'properties' | 'media';
export interface IkuKanbanDomainScope {
  readonly detailIds: readonly string[];
  readonly boardIds: readonly string[];
  readonly domains: readonly IkuKanbanReadDomain[];
}
export type IkuKanbanChange =
  | { readonly kind: 'NONE'; readonly reason: string }
  | { readonly kind: 'DOMAINS'; readonly scopes: readonly IkuKanbanDomainScope[] }
  | {
      readonly kind: 'FULL';
      readonly scope:
        | { readonly kind: 'WORKSPACE' }
        | { readonly kind: 'BOARD'; readonly id: string }
        | { readonly kind: 'DETAIL'; readonly id: string };
      readonly reason: string;
      readonly related?: readonly IkuKanbanDomainScope[] | undefined;
    };

const changeReason = v.pipe(v.string(), v.trim(), v.minLength(1));
const domainScopeSchema = v.object({
  detailIds: v.pipe(v.array(id), v.minLength(1)),
  boardIds: v.array(id),
  domains: v.pipe(
    v.array(
      v.picklist([
        'identity',
        'properties',
        'media',
        'comments',
        'checklists',
        'dependencies',
        'attachments',
        'activity',
      ]),
    ),
    v.minLength(1),
  ),
});
const changeSchema = v.variant('kind', [
  v.object({ kind: v.literal('NONE'), reason: changeReason }),
  v.object({
    kind: v.literal('DOMAINS'),
    scopes: v.pipe(v.array(domainScopeSchema), v.minLength(1)),
  }),
  v.object({
    kind: v.literal('FULL'),
    reason: changeReason,
    related: v.optional(v.array(domainScopeSchema)),
    scope: v.variant('kind', [
      v.object({ kind: v.literal('WORKSPACE') }),
      v.object({ kind: v.literal('BOARD'), id }),
      v.object({ kind: v.literal('DETAIL'), id }),
    ]),
  }),
]);
export function parseIkuKanbanChange(input: unknown): IkuKanbanChange {
  return v.parse(changeSchema, input);
}

/** Shared Query dependencies; section fields and query consumers use the same domain names. */
export function ikuKanbanQueryDomains(key: readonly unknown[]): readonly IkuKanbanReadDomain[] {
  const [kind, , marker, section] = key;
  if (kind === 'card')
    return marker === 'section' ? [section as IkuKanbanDetailSection] : ['identity'];
  if (kind === 'file-properties') return ['properties'];
  if (kind === 'file-detail') return [];
  if (kind === 'attachment-state' || kind === 'attachment-preparation') return ['media'];
  if (kind === 'attachment-preview' || kind === 'web-preview' || kind === 'board-cover')
    return ['media'];
  if (
    kind === 'board' ||
    kind === 'boards' ||
    kind === 'agenda' ||
    kind === 'archived' ||
    kind === 'undo'
  )
    return ['identity', 'comments', 'checklists', 'dependencies', 'attachments', 'activity'];
  return [];
}
export function parseIkuKanbanMutation(input: unknown): IkuKanbanMutation {
  const result = v.safeParse(ikuKanbanRecordedMutationSchema, input);
  if (!result.success) throw new Error('IKU_KANBAN_MUTATION_INVALID');
  if (['restore', 'card.spawnNext', 'card.unspawnNext'].includes(result.output.type))
    throw new Error('IKU_KANBAN_INTERNAL_MUTATION_FORBIDDEN');
  if (result.output.type === 'card.update' && result.output.patch.coverClearedAt !== undefined)
    throw new Error('IKU_KANBAN_INTERNAL_MUTATION_FORBIDDEN');
  return result.output as IkuKanbanMutation;
}
export function parseIkuKanbanBatch(input: unknown): IkuKanbanMutation[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 500)
    throw new Error('IKU_KANBAN_BATCH_INVALID');
  return input.map(parseIkuKanbanMutation);
}
