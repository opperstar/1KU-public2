import * as v from 'valibot';
import type { MarkdownSemanticValue } from '@/core/markdown';

const scalar = v.union([v.string(), v.pipe(v.number(), v.finite()), v.boolean(), v.null()]);
const field = v.object({
  key: v.pipe(v.string(), v.minLength(1)),
  type: v.string(),
  value: v.union([scalar, v.array(scalar)]),
  group: v.optional(v.string()),
  pinned: v.optional(v.boolean()),
});
const document = v.object({
  pins: v.array(v.string()),
  order: v.optional(v.array(v.string())),
});
const preference = v.object({
  hideEmpty: v.optional(v.boolean(), false),
  groups: v.optional(v.array(v.object({ id: v.string(), name: v.string() })), []),
  assignments: v.optional(v.record(v.string(), v.string()), {}),
  order: v.optional(v.array(v.string()), []),
  collapsed: v.optional(v.array(v.string()), []),
  noteQuick: v.optional(v.array(v.string()), []),
  hiddenNoteQuick: v.optional(v.array(v.string()), []),
  documents: v.record(v.string(), document),
  presets: v.array(v.object({ id: v.string(), name: v.string(), fields: v.array(field) })),
  recentlyCreatedTags: v.optional(v.pipe(v.array(v.string()), v.maxLength(5)), []),
});
export interface MarkdownPropertyDocumentPreference {
  readonly pins: readonly string[];
  readonly order?: readonly string[] | undefined;
}
export interface MarkdownPropertyPreset {
  readonly id: string;
  readonly name: string;
  readonly fields: readonly {
    readonly key: string;
    readonly type: string;
    readonly value: MarkdownSemanticValue;
    readonly group?: string | undefined;
    readonly pinned?: boolean | undefined;
  }[];
}
export interface MarkdownPropertiesPreference {
  readonly hideEmpty: boolean;
  readonly groups: readonly { readonly id: string; readonly name: string }[];
  readonly assignments: Readonly<Record<string, string>>;
  readonly order: readonly string[];
  readonly collapsed: readonly string[];
  readonly noteQuick: readonly string[];
  readonly hiddenNoteQuick: readonly string[];
  readonly documents: Readonly<Record<string, MarkdownPropertyDocumentPreference>>;
  readonly presets: readonly MarkdownPropertyPreset[];
  readonly recentlyCreatedTags: readonly string[];
}
export const DEFAULT_PROPERTY_DOCUMENT: MarkdownPropertyDocumentPreference = Object.freeze({
  pins: [],
});
export function normalizeMarkdownPropertiesPreference(
  value: unknown,
): MarkdownPropertiesPreference {
  const parsed = v.safeParse(preference, value);
  const valueOrDefault = parsed.success
    ? parsed.output
    : {
        hideEmpty: false,
        groups: [],
        assignments: {},
        order: [],
        collapsed: [],
        noteQuick: [],
        hiddenNoteQuick: [],
        documents: {},
        presets: [],
        recentlyCreatedTags: [],
      };
  return Object.freeze({
    hideEmpty: valueOrDefault.hideEmpty,
    groups: Object.freeze(valueOrDefault.groups.map((group) => Object.freeze(group))),
    assignments: Object.freeze(valueOrDefault.assignments),
    order: Object.freeze(valueOrDefault.order),
    collapsed: Object.freeze(valueOrDefault.collapsed),
    noteQuick: Object.freeze(valueOrDefault.noteQuick),
    hiddenNoteQuick: Object.freeze(valueOrDefault.hiddenNoteQuick),
    documents: Object.freeze(
      Object.fromEntries(
        Object.entries(valueOrDefault.documents).map(([key, entry]) => [
          key,
          Object.freeze({
            ...entry,
            pins: Object.freeze(entry.pins),
            ...(entry.order ? { order: Object.freeze(entry.order) } : {}),
          }),
        ]),
      ),
    ),
    presets: Object.freeze(
      valueOrDefault.presets.map((preset) =>
        Object.freeze({
          ...preset,
          fields: Object.freeze(
            preset.fields.map((propertyField) =>
              Object.freeze({
                ...propertyField,
                value: Array.isArray(propertyField.value)
                  ? Object.freeze(propertyField.value)
                  : propertyField.value,
              }),
            ),
          ),
        }),
      ),
    ),
    recentlyCreatedTags: Object.freeze(valueOrDefault.recentlyCreatedTags),
  });
}
