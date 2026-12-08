/**
 * @hard-rule Preferences owns durable Library presentation identities and normalization.
 * It does not own Product metadata, query execution, tag ordering, or mounted View state.
 * Consumers update this slice through PreferenceRepository; do not fork a settings writer/store.
 * Approved fields extend LibraryPresentationField; Folder legality reuses the E01 contract.
 */
import {
  validateKnowledgeQueryScope,
  type KnowledgeQueryScope,
} from '@/core/knowledge/query-contract';

export type LibraryFolderScope = Extract<KnowledgeQueryScope, { readonly kind: 'FOLDER' }>;
export type LibraryCoverMode = 'CROP' | 'FIT';
export type LibraryFolderUsageMeasure = 'count' | 'sizeBytes';
export const LIBRARY_COVER_RATIOS = ['1:1', '4:5', '3:4', '9:16', '4:3', '16:9'] as const;
export type LibraryCoverRatio = (typeof LIBRARY_COVER_RATIOS)[number];
export function isLibraryCoverRatio(value: unknown): value is LibraryCoverRatio {
  return LIBRARY_COVER_RATIOS.some((ratio) => ratio === value);
}

// User-approved Library card layout: 0–100%, step 5, 220–640px cover long edge (max(width, height)).
export const LIBRARY_CARD_SIZE_DEFAULT = 50;
export const LIBRARY_CARD_SIZE_STEP = 5;
export function normalizeLibraryCardSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return LIBRARY_CARD_SIZE_DEFAULT;
  return (
    Math.round(Math.min(100, Math.max(0, value)) / LIBRARY_CARD_SIZE_STEP) * LIBRARY_CARD_SIZE_STEP
  );
}
export function libraryCardWidth(percent: number, coverRatio: LibraryCoverRatio = '16:9'): number {
  const longEdge = Math.round(220 + normalizeLibraryCardSize(percent) * 4.2);
  const [width, height] = coverRatio.split(':').map(Number) as [number, number];
  return Math.round((longEdge * width) / Math.max(width, height));
}

export const LIBRARY_BUILTIN_FIELD_KINDS = [
  'NAME',
  'TAGS',
  'FILE_NAME',
  'FULL_FILE_NAME',
  'EXTENSION',
  'SIZE',
  'MODIFIED_TIME',
  'CREATED_TIME',
  'PATH',
  'FOLDER',
  'FILE_LINKS',
  'BACKLINKS',
  'ATTACHMENTS',
  'LINKS',
  'URLS',
] as const;

export type LibraryBuiltinFieldKind = (typeof LIBRARY_BUILTIN_FIELD_KINDS)[number];

const BUILTIN_FIELD_RANK = new Map<string, number>(
  LIBRARY_BUILTIN_FIELD_KINDS.map((kind, index) => [kind, index]),
);

export type LibraryPresentationField =
  | { readonly kind: LibraryBuiltinFieldKind }
  | { readonly kind: 'PROPERTY'; readonly propertyKey: string };

export interface LibraryFolderPresentationPreference {
  readonly scope: LibraryFolderScope;
  readonly cardFields: readonly LibraryPresentationField[];
  readonly fieldOrder?: readonly string[];
}

export interface LibraryPresentationPreference {
  readonly folders: readonly LibraryFolderPresentationPreference[];
  readonly playAnimations: boolean;
  readonly playVideos: boolean;
  readonly mediaMuted: boolean;
  readonly mediaVolume: number;
  readonly coverMuted: boolean;
  readonly coverVolume: number;
  readonly audioCollapseAnimation: boolean;
  readonly audioFiles: Readonly<Record<string, AudioFilePreference>>;
  readonly coverMode: LibraryCoverMode;
  readonly coverRatio: LibraryCoverRatio;
  readonly cardSizePercent: number;
  readonly folderUsageMeasure: LibraryFolderUsageMeasure;
}

export const AUDIO_COLORS = ['blue', 'green', 'amber', 'rose', 'purple', 'orange', 'teal'] as const;
export interface AudioFilePreference {
  readonly color: (typeof AUDIO_COLORS)[number];
  readonly timestampFollow: boolean;
  readonly timestampCount: number;
  readonly notesLayout: 'single' | 'split';
}
export const DEFAULT_AUDIO_FILE_PREFERENCE: AudioFilePreference = Object.freeze({
  color: 'purple',
  timestampFollow: false,
  timestampCount: 5,
  notesLayout: 'single',
});
export function normalizeAudioFilePreference(value: unknown): AudioFilePreference {
  const record = isRecord(value) ? value : {};
  return Object.freeze({
    color:
      AUDIO_COLORS.find((color) => color === record.color) ?? DEFAULT_AUDIO_FILE_PREFERENCE.color,
    timestampFollow: record.timestampFollow === true,
    notesLayout: record.notesLayout === 'split' ? 'split' : 'single',
    timestampCount:
      typeof record.timestampCount === 'number' &&
      Number.isSafeInteger(record.timestampCount) &&
      record.timestampCount > 0
        ? record.timestampCount
        : DEFAULT_AUDIO_FILE_PREFERENCE.timestampCount,
  });
}

export const DEFAULT_LIBRARY_CARD_FIELDS: readonly LibraryPresentationField[] = Object.freeze([
  Object.freeze({ kind: 'NAME' as const }),
  Object.freeze({ kind: 'TAGS' as const }),
]);

export const DEFAULT_LIBRARY_PRESENTATION: LibraryPresentationPreference = Object.freeze({
  folders: Object.freeze([]),
  playAnimations: false,
  playVideos: false,
  mediaMuted: true,
  mediaVolume: 1,
  coverMuted: true,
  coverVolume: 1,
  audioCollapseAnimation: true,
  audioFiles: Object.freeze({}),
  coverMode: 'CROP',
  coverRatio: '16:9',
  cardSizePercent: LIBRARY_CARD_SIZE_DEFAULT,
  folderUsageMeasure: 'count',
});

export function libraryPresentationFieldKey(field: LibraryPresentationField): string {
  return field.kind === 'PROPERTY' ? `PROPERTY:${field.propertyKey}` : field.kind;
}

/** Canonical display order shared by the Properties menu and Card fields. */
export function orderLibraryPresentationFields(
  fields: readonly LibraryPresentationField[],
  fieldOrder?: readonly string[],
): LibraryPresentationField[] {
  const rank = new Map((fieldOrder ?? []).map((key, index) => [key, index]));
  return fields.toSorted((left, right) => {
    const leftRank = rank.get(libraryPresentationFieldKey(left)) ?? rank.size;
    const rightRank = rank.get(libraryPresentationFieldKey(right)) ?? rank.size;
    if (leftRank !== rightRank) return leftRank - rightRank;
    const leftBuiltin =
      left.kind === 'PROPERTY'
        ? BUILTIN_FIELD_RANK.size
        : (BUILTIN_FIELD_RANK.get(left.kind) ?? BUILTIN_FIELD_RANK.size);
    const rightBuiltin =
      right.kind === 'PROPERTY'
        ? BUILTIN_FIELD_RANK.size
        : (BUILTIN_FIELD_RANK.get(right.kind) ?? BUILTIN_FIELD_RANK.size);
    if (leftBuiltin !== rightBuiltin) return leftBuiltin - rightBuiltin;
    if (left.kind === 'PROPERTY' && right.kind === 'PROPERTY') {
      return left.propertyKey < right.propertyKey
        ? -1
        : left.propertyKey > right.propertyKey
          ? 1
          : 0;
    }
    return 0;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function libraryFolderScopeEquals(
  left: LibraryFolderScope,
  right: LibraryFolderScope,
): boolean {
  return (
    left.spaceId === right.spaceId &&
    left.sourceId === right.sourceId &&
    left.mountRelativeScopeKey === right.mountRelativeScopeKey &&
    left.relativeScopeKey === right.relativeScopeKey
  );
}

function normalizeScope(value: unknown): LibraryFolderScope | null {
  if (!isRecord(value) || value.kind !== 'FOLDER') return null;
  try {
    validateKnowledgeQueryScope(value);
    const scope = value;
    if (scope.kind !== 'FOLDER') return null;
    return Object.freeze({
      kind: 'FOLDER',
      spaceId: scope.spaceId,
      sourceId: scope.sourceId,
      mountRelativeScopeKey: scope.mountRelativeScopeKey,
      relativeScopeKey: scope.relativeScopeKey,
    });
  } catch {
    return null;
  }
}

function normalizeFields(value: unknown): readonly LibraryPresentationField[] {
  if (!Array.isArray(value)) return DEFAULT_LIBRARY_CARD_FIELDS;
  const fields: LibraryPresentationField[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    if (!isRecord(candidate)) continue;
    const kind = candidate.kind;
    let field: LibraryPresentationField;
    let key: string;
    if (kind === 'PROPERTY') {
      if (typeof candidate.propertyKey !== 'string' || candidate.propertyKey.length === 0) continue;
      field = { kind, propertyKey: candidate.propertyKey };
      key = `PROPERTY:${candidate.propertyKey}`;
    } else if (typeof kind === 'string' && BUILTIN_FIELD_RANK.has(kind)) {
      field = { kind: kind as LibraryBuiltinFieldKind };
      key = kind;
    } else continue;
    if (seen.has(key)) continue;
    seen.add(key);
    fields.push(Object.freeze(field));
  }
  return Object.freeze(fields);
}

function normalizeMediaVolume(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1;
}

export function normalizeLibraryPresentation(value: unknown): LibraryPresentationPreference {
  if (!isRecord(value)) return DEFAULT_LIBRARY_PRESENTATION;
  const folders = new Map<string, LibraryFolderPresentationPreference>();
  if (Array.isArray(value.folders)) {
    for (const candidate of value.folders) {
      if (!isRecord(candidate)) continue;
      const scope = normalizeScope(candidate.scope);
      if (!scope) continue;
      const configured = normalizeFields(candidate.cardFields);
      const fieldOrder = Array.isArray(candidate.fieldOrder)
        ? [
            ...new Set(
              candidate.fieldOrder.filter(
                (key): key is string => typeof key === 'string' && key.length > 0,
              ),
            ),
          ]
        : [];
      const cardFields = fieldOrder.length
        ? Object.freeze(orderLibraryPresentationFields(configured, fieldOrder))
        : configured;
      const entry = Object.freeze({
        scope,
        cardFields,
        ...(fieldOrder.length ? { fieldOrder: Object.freeze(fieldOrder) } : {}),
      });
      folders.set(
        JSON.stringify([
          scope.spaceId,
          scope.sourceId,
          scope.mountRelativeScopeKey,
          scope.relativeScopeKey,
        ]),
        entry,
      );
    }
  }
  return Object.freeze({
    folders: Object.freeze([...folders.values()]),
    playAnimations: value.playAnimations === true,
    playVideos: value.playVideos === true,
    mediaMuted: value.mediaMuted !== false,
    // Only old snapshots without cover fields inherit the formerly shared sound choice.
    coverMuted: (value.coverMuted === undefined ? value.mediaMuted : value.coverMuted) !== false,
    coverVolume: normalizeMediaVolume(
      value.coverVolume === undefined ? value.mediaVolume : value.coverVolume,
    ),
    audioCollapseAnimation: value.audioCollapseAnimation !== false,
    audioFiles: Object.freeze(
      isRecord(value.audioFiles)
        ? Object.fromEntries(
            Object.entries(value.audioFiles)
              .filter(([path]) => path.length > 0)
              .map(([path, settings]) => [path, normalizeAudioFilePreference(settings)]),
          )
        : {},
    ),
    mediaVolume: normalizeMediaVolume(value.mediaVolume),
    coverMode: value.coverMode === 'FIT' ? 'FIT' : 'CROP',
    coverRatio: isLibraryCoverRatio(value.coverRatio) ? value.coverRatio : '16:9',
    cardSizePercent: normalizeLibraryCardSize(value.cardSizePercent),
    folderUsageMeasure: value.folderUsageMeasure === 'sizeBytes' ? 'sizeBytes' : 'count',
  });
}

export function getLibraryFolderPresentation(
  value: LibraryPresentationPreference,
  scope: LibraryFolderScope,
): LibraryFolderPresentationPreference | undefined {
  return value.folders.find((folder) => libraryFolderScopeEquals(folder.scope, scope));
}

export function getLibraryCardFields(
  value: LibraryPresentationPreference,
  scope: LibraryFolderScope,
): readonly LibraryPresentationField[] {
  return getLibraryFolderPresentation(value, scope)?.cardFields ?? DEFAULT_LIBRARY_CARD_FIELDS;
}

/** Use in a Repository.update transform so another mounted View's latest slice is preserved. */
export function withLibraryCardFields(
  value: LibraryPresentationPreference,
  scope: LibraryFolderScope,
  cardFields: readonly LibraryPresentationField[],
  fieldOrder = getLibraryFolderPresentation(value, scope)?.fieldOrder,
): LibraryPresentationPreference {
  return normalizeLibraryPresentation({
    ...value,
    folders: [
      ...value.folders.filter((folder) => !libraryFolderScopeEquals(folder.scope, scope)),
      { scope, cardFields, fieldOrder },
    ],
  });
}
