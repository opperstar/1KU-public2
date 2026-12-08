/** Kanbini template boundary: import legacy v1; write v2 with multiple primary label roles. */
import * as v from 'valibot';
import {
  ikuKanbanBackgroundSchema,
  ikuKanbanPrioritySchema,
  ikuKanbanRepeatSchema,
  ikuKanbanListSortSchema,
  ikuKanbanRequirementsSchema,
  ikuKanbanReferenceLinksSchema,
} from './card-values';
export {
  ikuKanbanRepeatSchema,
  ikuKanbanListSortSchema,
  ikuKanbanRequirementsSchema,
  ikuKanbanReferenceLinksSchema,
} from './card-values';
export type { IkuKanbanRepeat, IkuKanbanRequirement, IkuKanbanReferenceLink } from './card-values';

const integer = v.pipe(v.number(), v.safeInteger());
const positive = v.pipe(integer, v.minValue(1));
const name = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
export { ikuKanbanPrioritySchema } from './card-values';
export const IKU_KANBAN_TEMPLATE_FORMAT_VERSION = 2 as const;
const checklist = v.object({
  name,
  position: v.string(),
  items: v.array(
    v.object({
      text: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
      completed: v.boolean(),
      position: v.string(),
    }),
  ),
});
const card = v.object({
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
  description: v.nullable(v.string()),
  position: v.string(),
  priority: v.nullable(ikuKanbanPrioritySchema),
  completed: v.boolean(),
  labelTmplIds: v.array(v.string()),
  primaryLabelTmplIds: v.optional(v.array(v.string())),
  /** Import compatibility for templates written before multiple primary labels. */
  primaryLabelTmplId: v.optional(v.nullable(v.string())),
  referenceLinks: v.optional(ikuKanbanReferenceLinksSchema),
  requirements: v.optional(ikuKanbanRequirementsSchema),
  checklists: v.array(checklist),
  collapsed: v.optional(v.nullable(v.boolean())),
  repeat: v.optional(v.nullable(ikuKanbanRepeatSchema)),
});
const listFields = {
  name,
  color: v.nullable(v.string()),
  wipLimit: v.nullable(positive),
  sortMode: v.nullable(ikuKanbanListSortSchema),
  cardDensity: v.optional(v.nullable(v.literal('compact'))),
  visibleCardLimit: v.optional(v.nullable(v.pipe(positive, v.maxValue(1000)))),
};
export const ikuKanbanTemplateBoardSchema = v.object({
  version: v.picklist([1, IKU_KANBAN_TEMPLATE_FORMAT_VERSION]),
  board: v.object({
    name,
    description: v.nullable(v.string()),
    color: v.nullable(v.string()),
    background: v.nullable(ikuKanbanBackgroundSchema),
    swimlaneMode: v.nullable(v.literal('priority')),
  }),
  labels: v.array(v.object({ tmplId: v.string(), name, color: v.string() })),
  lists: v.array(v.object({ ...listFields, position: v.string(), cards: v.array(card) })),
});
export const ikuKanbanTemplateListSchema = v.object({
  version: v.picklist([1, IKU_KANBAN_TEMPLATE_FORMAT_VERSION]),
  list: v.object(listFields),
  cards: v.array(v.omit(card, ['labelTmplIds'])),
});
export type IkuKanbanTemplateBoardData = v.InferOutput<typeof ikuKanbanTemplateBoardSchema>;
export type IkuKanbanTemplateListData = v.InferOutput<typeof ikuKanbanTemplateListSchema>;
export type IkuKanbanTemplateKind = 'board' | 'list';
export const ikuKanbanTemplateRequestSchema = v.variant('action', [
  v.object({ action: v.literal('list') }),
  v.object({
    action: v.literal('save'),
    kind: v.picklist(['board', 'list']),
    sourceId: v.string(),
    name,
    bodySources: v.optional(v.record(v.string(), v.string())),
  }),
  v.object({ action: v.literal('rename'), id: v.string(), name }),
  v.object({ action: v.literal('delete'), id: v.string() }),
  v.object({
    action: v.literal('instantiate'),
    prepareBodies: v.optional(v.boolean()),
    request: v.variant('kind', [
      v.object({ kind: v.literal('board'), templateId: v.string() }),
      v.object({ kind: v.literal('list'), templateId: v.string(), targetBoardId: v.string() }),
    ]),
  }),
]);
export type IkuKanbanTemplateRequest = v.InferOutput<typeof ikuKanbanTemplateRequestSchema>;
export type IkuKanbanTemplateSaveRequest = Omit<
  Extract<IkuKanbanTemplateRequest, { action: 'save' }>,
  'action'
>;
export type IkuKanbanTemplateInstantiateRequest = Extract<
  IkuKanbanTemplateRequest,
  { action: 'instantiate' }
>['request'];
export interface IkuKanbanTemplateInstantiateResult {
  readonly kind: IkuKanbanTemplateKind;
  readonly boardId: string;
  readonly listId: string | null;
  readonly createdCardIds?: readonly string[];
}
export interface IkuKanbanTemplateSummary {
  readonly id: string;
  readonly kind: IkuKanbanTemplateKind;
  readonly name: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly listCount: number;
  readonly cardCount: number;
}
