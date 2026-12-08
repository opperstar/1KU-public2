/** OWNER CONTRACT — file-authored fields shared by every 1KU consumer.
 * Public Item / Source-scope identity owns the fields; pages hold references only.
 * Physical facts and source-file content stay with their existing public owners.
 * Extend this contract and the original Main writer, never a component field store. */
import * as v from 'valibot';
import { parseItemId } from './item-id';
import { parseSourceId } from '../knowledge/product-model';
import { parseRelativeLocatorScopeKey } from '../sources/relative-locator-key';
import { normalizeTag, isObsidianTagLabel } from '../tags/tag';

export type FileFieldValue =
  | string
  | number
  | boolean
  | null
  | FileFieldValue[]
  | { [key: string]: FileFieldValue };
export type FileFields = Record<string, FileFieldValue>;

/** A property-only consumer; opening details never creates an editor or viewer. */
export interface FilePropertiesHandle {
  readonly properties: import('../markdown').NativeMarkdownProperties;
  refresh(): Promise<void>;
  dispose(): void | Promise<void>;
}
export type OpenFileProperties = (
  reference: import('../knowledge/knowledge-item-reference').KnowledgeItemReference,
  fields: FileFieldActions,
  signal: AbortSignal,
) => Promise<FilePropertiesHandle>;
export type FileFieldTarget =
  | { kind: 'ITEM'; itemId: string }
  | { kind: 'DIRECTORY'; sourceId: string; relativeScopeKey: string };
const jsonValue: v.GenericSchema<FileFieldValue> = v.lazy(() =>
  v.union([
    v.string(),
    v.pipe(v.number(), v.finite()),
    v.boolean(),
    v.null(),
    v.array(jsonValue),
    v.record(v.string(), jsonValue),
  ]),
);
export const fileFieldsSchema = v.record(v.pipe(v.string(), v.minLength(1)), jsonValue);

/** One public patch validator for local writes and replicated authored values. */
export function parseFileFieldsPatch(target: FileFieldTarget, input: unknown): FileFields {
  const fields = v.parse(fileFieldsSchema, input);
  if (JSON.stringify(input) !== JSON.stringify(fields)) throw new Error('FILE_FIELD_JSON_INVALID');
  for (const [key, value] of Object.entries(fields)) {
    if (
      [
        'path',
        'body',
        'content',
        'bytes',
        'itemId',
        'sourceId',
        'filename',
        'displayName',
        'localPath',
        'relativeLocatorKey',
        'mime',
        'assetKind',
        'size',
        'sizeBytes',
        'mtimeMs',
        'contentSha256',
        'availability',
        'presence',
      ].includes(key)
    )
      throw new Error('FILE_FIELD_OWNED_BY_SOURCE');
    if (key === 'note' && value !== null && typeof value !== 'string')
      throw new Error('FILE_NOTE_TEXT_REQUIRED');
    if (key === 'tags' && target.kind === 'ITEM') {
      if (value !== null && (!Array.isArray(value) || value.some((tag) => typeof tag !== 'string')))
        throw new Error('FILE_TAGS_LIST_REQUIRED');
      if (Array.isArray(value) && value.some((tag) => !isObsidianTagLabel(tag as string)))
        throw new Error('INVALID_TAG_NAME');
      if (value !== null)
        fields.tags = [
          ...new Map((value as string[]).map((tag) => [normalizeTag(tag), tag])).values(),
        ];
      if (Array.isArray(fields.tags) && !fields.tags.length) fields.tags = null;
    }
  }
  // Yjs stores JSON by reference; callers must not mutate a staged value after admission.
  return JSON.parse(JSON.stringify(fields)) as FileFields;
}

export interface AuthoredFileField {
  readonly target: FileFieldTarget;
  readonly field: string;
  readonly value: Exclude<FileFieldValue, null>;
}

export function fileFieldKey(target: FileFieldTarget, field: string): string {
  return JSON.stringify(
    target.kind === 'ITEM'
      ? ['ITEM', target.itemId, field]
      : ['DIRECTORY', target.sourceId, target.relativeScopeKey, field],
  );
}

export function compareAuthoredFileFields(
  left: AuthoredFileField,
  right: AuthoredFileField,
): number {
  const a = fileFieldKey(left.target, left.field),
    b = fileFieldKey(right.target, right.field);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function parseAuthoredFileField(input: unknown): AuthoredFileField {
  const raw = v.parse(
    v.object({ target: v.unknown(), field: v.string(), value: jsonValue }),
    input,
  );
  const target = parseFileFieldTarget(raw.target);
  const patch = parseFileFieldsPatch(target, { [raw.field]: raw.value });
  if (!Object.hasOwn(patch, raw.field)) throw new Error('FILE_FIELD_NAME_INVALID');
  if (patch[raw.field] === null) throw new Error('FILE_FIELD_NULL_IS_DELETE');
  return { target, field: raw.field, value: patch[raw.field]! };
}

export function parseFileFieldKey(key: string): { target: FileFieldTarget; field: string } {
  const parts: unknown = JSON.parse(key);
  if (!Array.isArray(parts)) throw new Error('FILE_FIELD_KEY_INVALID');
  const target = parseFileFieldTarget(
    parts[0] === 'ITEM' && parts.length === 3
      ? { kind: 'ITEM', itemId: parts[1] }
      : parts[0] === 'DIRECTORY' && parts.length === 4
        ? { kind: 'DIRECTORY', sourceId: parts[1], relativeScopeKey: parts[2] }
        : undefined,
  );
  const field = parts.at(-1);
  if (typeof field !== 'string' || !field.length || fileFieldKey(target, field) !== key)
    throw new Error('FILE_FIELD_KEY_INVALID');
  return { target, field };
}
export function parseFileFieldTarget(input: unknown): FileFieldTarget {
  const target = v.parse(
    v.variant('kind', [
      v.object({ kind: v.literal('ITEM'), itemId: v.string() }),
      v.object({
        kind: v.literal('DIRECTORY'),
        sourceId: v.string(),
        relativeScopeKey: v.string(),
      }),
    ]),
    input,
  );
  return target.kind === 'ITEM'
    ? { ...target, itemId: parseItemId(target.itemId) }
    : {
        ...target,
        sourceId: parseSourceId(target.sourceId),
        relativeScopeKey: parseRelativeLocatorScopeKey(target.relativeScopeKey),
      };
}
export function fileFieldTarget(reference: {
  itemId?: string | null | undefined;
  sourceId?: string | null | undefined;
  relativeScopeKey?: string | null | undefined;
}): FileFieldTarget {
  return parseFileFieldTarget(
    reference.itemId
      ? { kind: 'ITEM', itemId: reference.itemId }
      : {
          kind: 'DIRECTORY',
          sourceId: reference.sourceId,
          relativeScopeKey: reference.relativeScopeKey ?? '',
        },
  );
}

export interface FileFieldActions {
  readFileFields(target: FileFieldTarget): Promise<FileFields>;
  writeFileFields(
    target: FileFieldTarget,
    fields: FileFields,
    expected?: FileFields,
  ): Promise<void>;
}
