/** OWNER CONTRACT — attachment metadata, partial edits and portable filename validation.
 * Host owns coordinates/IO; Product owns persistence. Consumers pass edits through the
 * original capability rather than constructing paths or keeping a second note store. */
import * as v from 'valibot';
import { parseRelativeLocatorScopeKey } from '../sources/relative-locator-key';
import { isLibraryVideoPath } from '../knowledge/query-contract';
import { nativeDocumentFormat } from '../knowledge/native-file-open';
import { ikuKanbanBodyFolderSchema } from './card-values';
import { ikuKanbanRequirementNumbersSchema, ikuKanbanDeliveryRevisionsSchema } from './card-values';

/** Kanbini attachment image recognition, shared by board covers and attachment previews. */
export const IKU_KANBAN_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([
  'png',
  'apng',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'bmp',
  'tiff',
  'avif',
  'ico',
  'heic',
  'heif',
]);
export function isIkuKanbanImageAttachment(
  attachment: {
    readonly filename: string;
    readonly mime: string | null;
    readonly localPath?: string | null;
  },
  allowLinked = false,
): boolean {
  if (attachment.mime === 'inode/directory') return false;
  if (attachment.localPath && !allowLinked) return false;
  return (
    attachment.mime?.startsWith('image/') === true ||
    IKU_KANBAN_IMAGE_EXTENSIONS.has(attachment.filename.toLowerCase().split('.').pop() ?? '')
  );
}

/** Board covers and both attachment tabs share the same supported visual media. */
export function isIkuKanbanCoverAttachment(
  attachment: Parameters<typeof isIkuKanbanImageAttachment>[0],
): boolean {
  return (
    attachment.mime !== 'inode/directory' &&
    (isIkuKanbanImageAttachment(attachment, true) ||
      isLibraryVideoPath(attachment.filename) ||
      nativeDocumentFormat(attachment.filename) === 'pdf')
  );
}

const coverAttachmentMetadataSchema = v.object({
  itemId: v.optional(v.nullable(v.pipe(v.string(), v.uuid()))),
  contentSha256: v.optional(v.nullable(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)))),
  contentMtimeMs: v.optional(v.nullable(v.pipe(v.number(), v.finite(), v.minValue(0)))),
  identityKey: v.optional(v.nullable(v.pipe(v.string(), v.minLength(1)))),
  id: v.pipe(v.string(), v.uuid()),
  cardId: v.pipe(v.string(), v.minLength(1)),
  filename: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(255),
    v.check((value) => !/[\\/]/u.test(value)),
  ),
  relPath: ikuKanbanBodyFolderSchema,
  mime: v.nullable(v.string()),
  size: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  sourceUrl: v.nullable(v.pipe(v.string(), v.maxLength(2048), v.url())),
  sourceTitle: v.nullable(v.string()),
});

/** Same Main attachment table; paths are observed and validated by the Host before submission. */
export const ikuKanbanAttachmentMetadataSchema = v.object({
  ...coverAttachmentMetadataSchema.entries,
  itemId: v.optional(v.nullable(v.pipe(v.string(), v.uuid()))),
  sourceId: v.optional(v.nullable(v.pipe(v.string(), v.uuid()))),
  relativeScopeKey: v.optional(
    v.nullable(
      v.pipe(
        v.string(),
        v.check((value) => {
          try {
            parseRelativeLocatorScopeKey(value);
            return true;
          } catch {
            return false;
          }
        }),
      ),
    ),
  ),
  directLink: v.optional(v.boolean()),
  localPath: v.optional(
    v.nullable(
      v.pipe(
        v.string(),
        v.minLength(1),
        v.check((s) => !s.includes('\0')),
      ),
    ),
  ),
  purpose: v.picklist(['delivery', 'reference']),
  size: v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});
export type IkuKanbanAttachmentMetadata = v.InferOutput<typeof ikuKanbanAttachmentMetadataSchema>;

const initialCoverSha = v.optional(v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/u)));
const readyObservedAt = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const preparedCoverSource = v.optional(
  v.object({
    itemId: v.pipe(v.string(), v.uuid()),
    size: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
    mtimeMs: v.pipe(v.number(), v.finite()),
  }),
);

export type IkuKanbanReadyCover =
  | { readonly kind: 'attachment'; readonly id: string }
  | { readonly kind: 'body-file'; readonly id: string }
  | { readonly kind: 'web'; readonly url: string; readonly manualLink: boolean };

export const ikuKanbanCoverAttachmentSchema = v.union([
  v.object({
    cardId: v.string(),
    existingAttachmentId: v.pipe(v.string(), v.uuid()),
    readyObservedAt: v.optional(readyObservedAt),
    preparedSource: preparedCoverSource,
  }),
  v.object({
    ...ikuKanbanAttachmentMetadataSchema.entries,
    linked: v.literal(true),
    itemId: v.pipe(v.string(), v.uuid()),
    localPath: v.pipe(
      v.string(),
      v.minLength(1),
      v.check((path) => !path.includes('\0')),
    ),
    directLink: v.literal(true),
    purpose: v.literal('reference'),
    initialBodySha256: initialCoverSha,
    preparedSource: preparedCoverSource,
    readyObservedAt: v.optional(readyObservedAt),
    bodyWeb: v.optional(v.literal(false)),
  }),
  v.object({
    ...coverAttachmentMetadataSchema.entries,
    linked: v.optional(v.literal(false)),
    bodyWeb: v.optional(v.boolean()),
    manualWeb: v.optional(v.literal(true)),
    dailyObservedAt: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
    readyObservedAt: v.optional(readyObservedAt),
    initialBodySha256: initialCoverSha,
    preparedSource: preparedCoverSource,
  }),
]);
export type IkuKanbanCoverAttachment = v.InferOutput<typeof ikuKanbanCoverAttachmentSchema>;

const [existingCover, linkedCover, webCover] = ikuKanbanCoverAttachmentSchema.options;
export const ikuKanbanCoverPreflightSchema = v.union([
  v.pick(existingCover, ['cardId', 'existingAttachmentId', 'readyObservedAt']),
  v.pick(linkedCover, ['cardId', 'linked', 'itemId', 'initialBodySha256', 'readyObservedAt']),
  v.pick(webCover, [
    'cardId',
    'sourceUrl',
    'bodyWeb',
    'manualWeb',
    'initialBodySha256',
    'dailyObservedAt',
    'readyObservedAt',
  ]),
]);
export type IkuKanbanCoverPreflight = v.InferOutput<typeof ikuKanbanCoverPreflightSchema>;

export const ikuKanbanAttachmentBaseNameSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(255),
  v.check(
    (name) =>
      // oxlint-disable-next-line no-control-regex -- Portable single filename, not a locator.
      !/[<>:"/\\|?*\u0000-\u001f]/u.test(name) &&
      !/^[.\s]|[.\s]$/u.test(name) &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name),
  ),
);

/** Name drafts omit the original extension; only the Host rejoins it after validation. */
export const ikuKanbanAttachmentEditSchema = v.variant('kind', [
  v.object({
    kind: v.literal('file'),
    cardId: v.pipe(v.string(), v.minLength(1)),
    id: v.pipe(v.string(), v.uuid()),
    note: v.optional(v.string()),
    name: v.optional(ikuKanbanAttachmentBaseNameSchema),
    updateBodyReferences: v.optional(v.boolean()),
  }),
  v.object({
    kind: v.literal('web'),
    cardId: v.pipe(v.string(), v.minLength(1)),
    url: v.pipe(v.string(), v.url()),
    bodyWeb: v.optional(v.boolean()),
    title: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(300))),
    note: v.optional(v.string()),
  }),
]);
export type IkuKanbanAttachmentEdit = v.InferOutput<typeof ikuKanbanAttachmentEditSchema>;

export function ikuKanbanAttachmentName(filename: string, directory = false) {
  const dot = filename.lastIndexOf('.');
  return directory || dot <= 0
    ? { name: filename, extension: '' }
    : { name: filename.slice(0, dot), extension: filename.slice(dot) };
}

/** Verified Host relocation; the Writer updates all references in the same transaction. */
export const ikuKanbanAttachmentRelocationSchema = v.object({
  cardId: v.string(),
  id: v.pipe(v.string(), v.uuid()),
  from: v.object({ filename: v.string(), relPath: v.string(), localPath: v.nullable(v.string()) }),
  to: v.object({ filename: v.string(), relPath: v.string(), localPath: v.nullable(v.string()) }),
  fromPath: v.string(),
  toPath: v.string(),
  fromRelative: v.nullable(v.string()),
  toRelative: v.nullable(v.string()),
  directory: v.boolean(),
  separator: v.picklist(['/', '\\']),
});
export type IkuKanbanAttachmentRelocation = v.InferOutput<
  typeof ikuKanbanAttachmentRelocationSchema
>;
export const ikuKanbanVaultRelocationSchema = v.pick(ikuKanbanAttachmentRelocationSchema, [
  'fromPath',
  'toPath',
  'fromRelative',
  'toRelative',
  'directory',
  'separator',
]);
export type IkuKanbanVaultRelocation = v.InferOutput<typeof ikuKanbanVaultRelocationSchema>;

export function matchesIkuKanbanManagedAttachmentPath(
  attachment: { readonly id: string; readonly filename: string },
  path: string,
  extension: string,
): boolean {
  const [grandparent, parent, name] = path.split('/').slice(-3);
  return (
    grandparent === 'attachment' &&
    ((parent === attachment.id && name === attachment.filename) ||
      (parent === 'thumbnail' && name === `${attachment.id}${extension.toLowerCase()}`))
  );
}
export const ikuKanbanAttachmentBatchRequestSchema = v.object({
  cardId: v.pipe(v.string(), v.minLength(1)),
  batchNumber: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  name: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80)),
  attachmentIds: v.pipe(
    v.array(v.pipe(v.string(), v.minLength(1))),
    v.minLength(1),
    v.maxLength(10000),
  ),
  requirementNumbers: v.optional(ikuKanbanRequirementNumbersSchema),
  revisions: v.optional(ikuKanbanDeliveryRevisionsSchema),
});
export type IkuKanbanAttachmentBatchRequest = v.InferOutput<
  typeof ikuKanbanAttachmentBatchRequestSchema
>;
export const ikuKanbanAttachmentExportSchema = v.pipe(
  v.object({
    cardId: v.pipe(v.string(), v.minLength(1)),
    scope: v.picklist(['all', 'latest', 'batch']),
    batchNumber: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  }),
  v.check((request) => request.scope !== 'batch' || request.batchNumber !== undefined),
);
export type IkuKanbanAttachmentExportRequest = v.InferOutput<
  typeof ikuKanbanAttachmentExportSchema
>;
export interface IkuKanbanAttachmentExportResult {
  destDir: string;
  copied: number;
  failed: { filename: string; error: string }[];
}
export interface IkuKanbanAttachmentAddRequest {
  cardId: string;
  /** Link an already admitted global file without reopening the system picker. */
  itemId?: string;
  /** Save the link and select it as the cover in the same transaction. */
  asCover?: true;
  /** Legacy input only; ordinary file registration always keeps the original as a LINK. */
  link?: boolean;
  directory?: boolean;
  /** User uploads/covers are reference; delivery is reserved for explicit Agent output. */
  purpose: 'delivery' | 'reference';
}

export interface IkuKanbanWebLinkSaveRequest {
  cardId: string;
  url: string;
  title: string;
  previousUrl?: string;
}
/** A Markdown reference can be recovered before it has a registered attachment ID. */
export type IkuKanbanAttachmentRecoveryTarget =
  | string
  | { readonly bodyTarget: string; readonly itemId?: string };
