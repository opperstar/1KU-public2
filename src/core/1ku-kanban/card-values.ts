/** Source 121a4b8 value validation; one Valibot Owner shared by live mutations and templates. */
import * as v from 'valibot';
import { parseRelativeLocatorScopeKey } from '../sources/relative-locator-key';
export function toggleCardLabel(
  card: {
    readonly labelIds?: readonly string[] | undefined;
    readonly primaryLabelIds?: readonly string[] | undefined;
  },
  id: string,
  mode: 'primary' | 'related',
) {
  const ids = card.labelIds ?? [],
    primary = card.primaryLabelIds ?? [];
  if (mode === 'related' && primary.includes(id)) return null;
  const selected = mode === 'primary' ? primary.includes(id) : ids.includes(id);
  return {
    labelIds: selected ? ids.filter((value) => value !== id) : [...new Set([...ids, id])],
    primaryLabelIds:
      mode === 'primary'
        ? selected
          ? primary.filter((value) => value !== id)
          : [...primary, id]
        : [...primary],
  };
}
export const IKU_KANBAN_DEFAULT_BODY_FOLDER = 'kanban';
export const ikuKanbanBodyFolderSchema = v.pipe(
  v.string(),
  v.check((path) => {
    try {
      parseRelativeLocatorScopeKey(path);
      return !path.includes('\\') && !/^[a-z]:/iu.test(path);
    } catch {
      return false;
    }
  }, 'KANBAN_VAULT_RELATIVE_FOLDER_REQUIRED'),
);
/** New-project preview and submit share one portable child-directory rule; stored paths stay final. */
export function ikuKanbanProjectFolder(parent: string, name: string): string | null {
  const segment = name.trim();
  if (
    !segment ||
    // oxlint-disable-next-line no-control-regex -- Reject non-portable directory names without renaming user input.
    /[<>:"/\\|?*\u0000-\u001f]/u.test(segment) ||
    /[. ]$/u.test(segment) ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment)
  )
    return null;
  const result = v.safeParse(ikuKanbanBodyFolderSchema, `${parent ? `${parent}/` : ''}${segment}`);
  return result.success ? result.output : null;
}
const integer = v.pipe(v.number(), v.safeInteger());
const positive = v.pipe(integer, v.minValue(1));
export const ikuKanbanPrioritySchema = v.picklist(['low', 'medium', 'high', 'urgent']);
export const ikuKanbanBackgroundSchema = v.variant('kind', [
  v.object({
    kind: v.literal('color'),
    value: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  }),
  v.object({
    kind: v.literal('gradient'),
    preset: v.pipe(v.string(), v.minLength(1), v.maxLength(48)),
  }),
  v.object({
    kind: v.literal('image'),
    relPath: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  }),
]);
export type IkuKanbanBackground = v.InferOutput<typeof ikuKanbanBackgroundSchema>;
export function parseIkuKanbanBackground(input: unknown): IkuKanbanBackground | null {
  const result = v.safeParse(ikuKanbanBackgroundSchema, input);
  return result.success ? result.output : null;
}

export const ikuKanbanRepeatSchema = v.object({
  unit: v.picklist(['day', 'week', 'month', 'year']),
  every: v.pipe(integer, v.minValue(1), v.maxValue(99)),
});
export const ikuKanbanListSortSchema = v.picklist([
  'updated-desc',
  'created-asc',
  'created-desc',
  'added-asc',
  'added-desc',
  'due-asc',
  'title-asc',
  'title-desc',
  'priority-desc',
]);
export const ikuKanbanRequirementsSchema = v.pipe(
  v.array(
    v.object({
      number: positive,
      title: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(160)),
    }),
  ),
  v.maxLength(1000),
  v.check(
    (rows) => new Set(rows.map((row) => row.number)).size === rows.length,
    'Duplicate requirement number',
  ),
);
export const ikuKanbanReferenceLinksSchema = v.pipe(
  v.array(
    v.object({
      createdAt: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
      bodyWeb: v.optional(v.literal(true)),
      previewAttachmentId: v.optional(v.nullable(v.pipe(v.string(), v.uuid()))),
      note: v.optional(v.string()),
      title: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(300)),
      url: v.pipe(
        v.string(),
        v.trim(),
        v.maxLength(2048),
        v.check((value) => {
          try {
            const url = new URL(value);
            return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
          } catch {
            return false;
          }
        }, 'Use an HTTP(S) URL without credentials'),
      ),
    }),
  ),
  v.maxLength(1000),
  v.check(
    (rows) => new Set(rows.map((row) => row.url)).size === rows.length,
    'Duplicate reference URL',
  ),
);
export type IkuKanbanRepeat = v.InferOutput<typeof ikuKanbanRepeatSchema>;
export type IkuKanbanRequirement = v.InferOutput<typeof ikuKanbanRequirementsSchema>[number];
export type IkuKanbanReferenceLink = v.InferOutput<typeof ikuKanbanReferenceLinksSchema>[number];

/** Web-page identity only: keep meaningful query parameters, ignore fragment navigation. */
export function ikuKanbanWebUrlKey(raw: string): string {
  const url = new URL(raw.trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new Error('KANBAN_REFERENCE_URL_INVALID');
  url.hash = '';
  return url.href;
}

export const ikuKanbanRequirementNumbersSchema = v.pipe(
  v.array(positive),
  v.maxLength(1000),
  v.check((numbers) => new Set(numbers).size === numbers.length, 'Duplicate requirement number'),
);
export const ikuKanbanCommentProvenanceSchema = v.object({
  recordedBy: v.literal('ai'),
  source: v.pipe(v.string(), v.trim(), v.minLength(1)),
});
export type IkuKanbanCommentProvenance = v.InferOutput<typeof ikuKanbanCommentProvenanceSchema>;
export const ikuKanbanOnEnterSchema = v.variant('kind', [
  v.object({ kind: v.literal('complete') }),
  v.object({ kind: v.literal('uncomplete') }),
]);
export type IkuKanbanOnEnter = v.InferOutput<typeof ikuKanbanOnEnterSchema>;
export type IkuKanbanListSort = v.InferOutput<typeof ikuKanbanListSortSchema>;
export const isComputedListSort = (mode: IkuKanbanListSort | null) => mode !== null;
export const ikuKanbanDeliveryRevisionsSchema = v.pipe(
  v.array(
    v.object({
      repository: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2048)),
      commit: v.pipe(v.string(), v.regex(/^[a-fA-F0-9]{7,64}$/)),
    }),
  ),
  v.maxLength(100),
);
export const ikuKanbanAttachmentBatchSchema = v.object({
  number: positive,
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  attachmentIds: v.pipe(v.array(v.string()), v.minLength(1), v.maxLength(10000)),
  requirementNumbers: v.optional(ikuKanbanRequirementNumbersSchema),
  revisions: v.optional(ikuKanbanDeliveryRevisionsSchema),
  createdAt: integer,
});
export type IkuKanbanAttachmentBatch = v.InferOutput<typeof ikuKanbanAttachmentBatchSchema>;
