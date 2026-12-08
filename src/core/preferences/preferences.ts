import { parseContentSpaceId, type ContentSpaceId } from '@/core/knowledge/product-model';

import { isAppearanceThemeId, type AppearanceThemeId } from './appearance-theme-catalog.generated';
import {
  normalizeMarkdownPropertiesPreference,
  type MarkdownPropertiesPreference,
} from './markdown-properties-preference';
import {
  DEFAULT_EDITOR_CSS_SELECTION,
  normalizeNativeFeatureSelection,
  type NativeFeatureSelection,
} from './native-feature-selection';
import {
  DEFAULT_LIBRARY_PRESENTATION,
  normalizeLibraryPresentation,
  type LibraryPresentationPreference,
} from './library-presentation-preference';

/** Shared identity for the preference Writer and its one-time storage import. */
export const APP_PREFERENCES_STORAGE_KEYS = Object.freeze({
  canonical: '1ku.app-preferences',
  v2: '1ku.app-preferences.v2',
  v1: '1ku.app-preferences.v1',
});

export interface LayoutPreference {
  readonly leftOpen: boolean;
  readonly leftWidth: number;
  /** Legacy global value; the page projection no longer uses it as its default. */
  readonly rightOpen: boolean;
  /** Explicit page intent; pages without a saved user action default to closed. */
  readonly rightOpenByPage?: Readonly<Record<string, boolean>>;
  readonly rightWidth: number;
}

export type ThemeModePolicy = 'follow-host' | 'light' | 'dark';

export interface ThemePreference {
  readonly themeId: AppearanceThemeId;
  readonly modePolicy: ThemeModePolicy;
}

export type StoredTypographyPreference =
  | { readonly mode: 'obsidian' }
  | { readonly mode: 'template'; readonly profileId: string };

export interface SidebarTreePreference {
  /** Legacy Folder snapshot kept for backward-compatible restore of existing saved trees. */
  readonly openFolderIds: readonly string[] | null;
  /** System-owned explicit state for every expandable Sidebar Tree node. */
  readonly openNodeState: Readonly<Record<string, boolean>>;
}

export interface KnowledgeSearchDialogPreference {
  readonly width: number | null;
  readonly height: number | null;
}

/** Last admitted Sidebar navigation only; other Spaces' selections remain session-local. */
export interface LastNavigationPreference {
  readonly spaceId: ContentSpaceId;
  readonly nodeId: string | null;
  readonly pathname: string;
  readonly hasMountedContent: boolean;
}

export interface AppPreferences {
  readonly version: 7;
  readonly emojiPicker?: EmojiPickerPreference;
  readonly fileOpenDefault?: import('../knowledge/native-file-open').FileOpenDestination;
  readonly audioPlayerEnabled: boolean;
  readonly mediaAcceleration?: { readonly enabled: boolean };
  readonly audioPlayerScope: NativeFeatureSelection['scope'];
  readonly editorCss: NativeFeatureSelection;
  readonly noteProperties: NotePropertiesPreference;
  /** Absence follows Host; stored language values are explicit user selections. */
  readonly locale?: string;
  readonly activeContentSpaceId: ContentSpaceId | null;
  readonly lastNavigation?: LastNavigationPreference | null;
  readonly layout: LayoutPreference;
  readonly theme: ThemePreference;
  readonly typography: StoredTypographyPreference;
  readonly sidebarTree: SidebarTreePreference;
  readonly knowledgeSearchDialog: KnowledgeSearchDialogPreference;
  readonly libraryPresentation: LibraryPresentationPreference;
  readonly kanbanHome?: IkuKanbanHomePreference;
  readonly kanbanDetail?: IkuKanbanDetailPreference;
  readonly kanbanBoard?: IkuKanbanBoardPreference;
  readonly tagShortcuts?: readonly string[];
  readonly kanbanLinkPreviews?: boolean;
  readonly markdownProperties?: MarkdownPropertiesPreference;
}

export interface NotePropertiesPreference {
  readonly enabled: boolean;
  readonly mode: 'collapsed' | 'hidden';
  readonly repairFormatting?: boolean;
  readonly scope: NativeFeatureSelection['scope'];
}
export const DEFAULT_NOTE_PROPERTIES: NotePropertiesPreference = Object.freeze({
  enabled: true,
  mode: 'collapsed',
  repairFormatting: true,
  scope: '1ku',
});
function normalizeNoteProperties(value: unknown): NotePropertiesPreference {
  if (!isObject(value)) return DEFAULT_NOTE_PROPERTIES;
  return Object.freeze({
    enabled: booleanOr(value.enabled, DEFAULT_NOTE_PROPERTIES.enabled),
    mode: value.mode === 'hidden' ? 'hidden' : DEFAULT_NOTE_PROPERTIES.mode,
    repairFormatting: booleanOr(value.repairFormatting, true),
    scope: value.scope === 'global' ? 'global' : '1ku',
  });
}

export interface EmojiPickerPreference {
  readonly skinTone: number;
  readonly recent: readonly { readonly id: string; readonly count: number }[];
}

export const IKU_KANBAN_CARD_TIMES = ['updatedAt', 'listAddedAt', 'createdAt'] as const;
export type IkuKanbanCardTime = (typeof IKU_KANBAN_CARD_TIMES)[number];
export const IKU_KANBAN_CARD_TIME_DEFAULTS: readonly IkuKanbanCardTime[] = Object.freeze([
  'updatedAt',
]);

/** Source Kanbini settings: only a list with an explicit card limit can block input. */
export interface IkuKanbanBoardPreference {
  readonly labelsExpanded?: boolean;
  readonly expandedChecklists?: Readonly<Record<string, boolean>>;
  readonly listCardTimes?: Readonly<Record<string, readonly IkuKanbanCardTime[]>>;
  readonly cardLimitBlocksCreate: boolean;
  readonly cardLimitBlocksDrag: boolean;
  readonly zoom: number;
  readonly hideCompleted: Readonly<Record<string, boolean>>;
}
export const IKU_KANBAN_BOARD_DEFAULTS: IkuKanbanBoardPreference = Object.freeze({
  labelsExpanded: false,
  expandedChecklists: Object.freeze({}),
  listCardTimes: Object.freeze({}),
  cardLimitBlocksCreate: true,
  cardLimitBlocksDrag: true,
  zoom: 1,
  hideCompleted: Object.freeze({}),
});
function normalizeKanbanBoard(value: unknown): IkuKanbanBoardPreference {
  if (!isObject(value)) return IKU_KANBAN_BOARD_DEFAULTS;
  return Object.freeze({
    labelsExpanded: value.labelsExpanded === true,
    listCardTimes: Object.freeze(
      Object.fromEntries(
        Object.entries(isObject(value.listCardTimes) ? value.listCardTimes : {}).flatMap(
          ([id, fields]) =>
            id.length > 0 && Array.isArray(fields)
              ? [
                  [
                    id,
                    Object.freeze(IKU_KANBAN_CARD_TIMES.filter((field) => fields.includes(field))),
                  ],
                ]
              : [],
        ),
      ),
    ),
    expandedChecklists: Object.freeze(
      Object.fromEntries(
        Object.entries(isObject(value.expandedChecklists) ? value.expandedChecklists : {})
          .filter(([id, expanded]) => id.length > 0 && expanded === true)
          .map(([id]) => [id, true]),
      ),
    ),
    cardLimitBlocksCreate: value.cardLimitBlocksCreate !== false,
    cardLimitBlocksDrag: value.cardLimitBlocksDrag !== false,
    zoom: Math.max(0.5, Math.min(2, numberOr(value.zoom, 1))),
    hideCompleted: Object.freeze(
      Object.fromEntries(
        Object.entries(isObject(value.hideCompleted) ? value.hideCompleted : {})
          .filter(([id, hide]) => id.length > 0 && hide === true)
          .map(([id]) => [id, true]),
      ),
    ),
  });
}

export const IKU_KANBAN_DETAIL_TABS = [
  'properties',
  'comments',
  'checklists',
  'dependencies',
  'attachments',
  'links',
  'activity',
] as const;
export type IkuKanbanDetailTab = (typeof IKU_KANBAN_DETAIL_TABS)[number];
export interface IkuKanbanDetailPreference {
  readonly width: number;
  readonly height: number;
  readonly sidebarWidth: number;
  readonly x?: number;
  readonly y?: number;
  readonly tabOrder: readonly IkuKanbanDetailTab[];
}
export const IKU_KANBAN_DETAIL_DEFAULTS: IkuKanbanDetailPreference = Object.freeze({
  width: 672,
  height: 1100,
  sidebarWidth: 360,
  tabOrder: IKU_KANBAN_DETAIL_TABS,
});
function normalizeKanbanDetail(value: unknown): IkuKanbanDetailPreference {
  if (!isObject(value)) return IKU_KANBAN_DETAIL_DEFAULTS;
  const order = Array.isArray(value.tabOrder) ? value.tabOrder : [];
  const initialOrder = order.includes('properties') ? order : ['properties', ...order];
  return Object.freeze({
    width: Math.max(420, numberOr(value.width, 672)),
    height: Math.max(420, numberOr(value.height, 1100)),
    sidebarWidth: Math.max(240, numberOr(value.sidebarWidth, 360)),
    ...(typeof value.x === 'number' &&
    Number.isFinite(value.x) &&
    typeof value.y === 'number' &&
    Number.isFinite(value.y)
      ? { x: value.x, y: value.y }
      : {}),
    tabOrder: Object.freeze([
      ...new Set([
        ...initialOrder.filter((id): id is IkuKanbanDetailTab =>
          IKU_KANBAN_DETAIL_TABS.includes(id),
        ),
        ...IKU_KANBAN_DETAIL_TABS,
      ]),
    ]),
  });
}

export const IKU_KANBAN_HOME_SORTS = ['manual', 'opened', 'recent', 'name', 'created'] as const;
export type IkuKanbanHomeSort = (typeof IKU_KANBAN_HOME_SORTS)[number];
export interface IkuKanbanHomePreference {
  readonly sortMode: IkuKanbanHomeSort;
  readonly agendaCollapsed: boolean;
  readonly openedAt: Readonly<Record<string, number>>;
}
export const IKU_KANBAN_HOME_DEFAULTS: IkuKanbanHomePreference = Object.freeze({
  sortMode: 'manual',
  agendaCollapsed: false,
  openedAt: Object.freeze({}),
});

function normalizeKanbanHome(value: unknown): IkuKanbanHomePreference {
  if (!isObject(value)) return IKU_KANBAN_HOME_DEFAULTS;
  return Object.freeze({
    sortMode: IKU_KANBAN_HOME_SORTS.includes(value.sortMode as IkuKanbanHomeSort)
      ? (value.sortMode as IkuKanbanHomeSort)
      : 'manual',
    agendaCollapsed: value.agendaCollapsed === true,
    openedAt: Object.freeze(
      Object.fromEntries(
        Object.entries(isObject(value.openedAt) ? value.openedAt : {}).filter(
          ([id, at]) => id.length > 0 && typeof at === 'number' && Number.isFinite(at) && at > 0,
        ),
      ),
    ) as Readonly<Record<string, number>>,
  });
}

export interface PreferenceValidators {
  readonly isThemeId: (value: unknown) => value is AppearanceThemeId;
  readonly isTemplateProfileId: (value: unknown) => boolean;
}

const DEFAULT_VALIDATORS: PreferenceValidators = {
  isThemeId: isAppearanceThemeId,
  isTemplateProfileId: () => false,
};

export const APP_PREFERENCES_DEFAULTS: AppPreferences = Object.freeze({
  fileOpenDefault: 'component',
  kanbanLinkPreviews: false,
  version: 7,
  audioPlayerEnabled: true,
  mediaAcceleration: Object.freeze({ enabled: true }),
  audioPlayerScope: 'global',
  editorCss: DEFAULT_EDITOR_CSS_SELECTION,
  noteProperties: DEFAULT_NOTE_PROPERTIES,
  activeContentSpaceId: null,
  lastNavigation: null,
  layout: Object.freeze({ leftOpen: true, leftWidth: 280, rightOpen: false, rightWidth: 320 }),
  theme: Object.freeze({ themeId: 'claude', modePolicy: 'follow-host' }),
  typography: Object.freeze({ mode: 'obsidian' }),
  sidebarTree: Object.freeze({ openFolderIds: null, openNodeState: Object.freeze({}) }),
  knowledgeSearchDialog: Object.freeze({ width: null, height: null }),
  libraryPresentation: DEFAULT_LIBRARY_PRESENTATION,
  kanbanHome: IKU_KANBAN_HOME_DEFAULTS,
  kanbanDetail: IKU_KANBAN_DETAIL_DEFAULTS,
  kanbanBoard: IKU_KANBAN_BOARD_DEFAULTS,
});

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function positiveNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function contentSpaceIdOrNull(value: unknown): ContentSpaceId | null {
  if (value === null || value === undefined) return null;
  try {
    return parseContentSpaceId(value);
  } catch {
    return null;
  }
}

function normalizeTypography(
  value: unknown,
  validators: PreferenceValidators,
): StoredTypographyPreference {
  if (!isObject(value)) return { mode: 'obsidian' };
  if (value.mode === 'template' && validators.isTemplateProfileId(value.profileId)) {
    return { mode: 'template', profileId: String(value.profileId) };
  }
  return { mode: 'obsidian' };
}

function normalizeModePolicy(theme: Record<string, unknown>): ThemeModePolicy {
  if (
    theme.modePolicy === 'follow-host' ||
    theme.modePolicy === 'light' ||
    theme.modePolicy === 'dark'
  ) {
    return theme.modePolicy;
  }
  if (theme.mode === 'light' || theme.mode === 'dark') return theme.mode;
  return 'follow-host';
}

function normalizeOpenFolderIds(value: unknown): readonly string[] | null {
  if (value === null || value === undefined) return null;
  if (!Array.isArray(value)) return null;
  const ids = [
    ...new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0)),
  ];
  ids.sort();
  return Object.freeze(ids);
}

function normalizeBooleanState(value: unknown): Readonly<Record<string, boolean>> {
  if (!isObject(value)) return Object.freeze({});
  const normalized: Record<string, boolean> = {};
  for (const [key, open] of Object.entries(value).toSorted(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (key.length > 0 && typeof open === 'boolean') normalized[key] = open;
  }
  return Object.freeze(normalized);
}

function localePreference(value: unknown): Pick<AppPreferences, 'locale'> {
  return typeof value === 'string' && /^[A-Za-z]{2,8}(?:[-_][A-Za-z0-9]{1,8})*$/u.test(value)
    ? { locale: value }
    : {};
}

function normalizeEmojiPicker(value: unknown): EmojiPickerPreference {
  const input = isObject(value) ? value : {};
  const skinTone =
    typeof input.skinTone === 'number' &&
    Number.isInteger(input.skinTone) &&
    input.skinTone >= 0 &&
    input.skinTone <= 5
      ? input.skinTone
      : 0;
  const recent = Array.isArray(input.recent)
    ? input.recent
        .flatMap((item: unknown) =>
          isObject(item) &&
          typeof item.id === 'string' &&
          /^[0-9A-F-]+$/u.test(item.id) &&
          typeof item.count === 'number' &&
          Number.isFinite(item.count) &&
          item.count > 0
            ? [{ id: item.id, count: Math.max(1, Math.floor(item.count)) }]
            : [],
        )
        .slice(0, 48)
    : [];
  return Object.freeze({
    skinTone,
    recent: Object.freeze(recent.map((item) => Object.freeze(item))),
  });
}

export function freezeAppPreferences(value: AppPreferences): AppPreferences {
  return Object.freeze({
    emojiPicker: normalizeEmojiPicker(value.emojiPicker),
    fileOpenDefault: value.fileOpenDefault === 'system' ? 'system' : 'component',
    kanbanLinkPreviews: value.kanbanLinkPreviews === true,
    version: 7,
    audioPlayerEnabled: booleanOr(value.audioPlayerEnabled, true),
    mediaAcceleration: Object.freeze({
      enabled: booleanOr(value.mediaAcceleration?.enabled, true),
    }),
    audioPlayerScope: value.audioPlayerScope === '1ku' ? '1ku' : 'global',
    editorCss: normalizeNativeFeatureSelection(value.editorCss),
    noteProperties: normalizeNoteProperties(value.noteProperties),
    ...localePreference(value.locale),
    activeContentSpaceId: value.activeContentSpaceId,
    lastNavigation: normalizeLastNavigation(value.lastNavigation),
    layout: Object.freeze({
      ...value.layout,
      rightOpenByPage: normalizeBooleanState(value.layout.rightOpenByPage),
    }),
    theme: Object.freeze({ ...value.theme }),
    typography: Object.freeze({ ...value.typography }),
    sidebarTree: Object.freeze({
      openFolderIds: normalizeOpenFolderIds(value.sidebarTree.openFolderIds),
      openNodeState: normalizeBooleanState(value.sidebarTree.openNodeState),
    }),
    knowledgeSearchDialog: Object.freeze({ ...value.knowledgeSearchDialog }),
    libraryPresentation: normalizeLibraryPresentation(value.libraryPresentation),
    kanbanHome: normalizeKanbanHome(value.kanbanHome),
    kanbanDetail: normalizeKanbanDetail(value.kanbanDetail),
    markdownProperties: normalizeMarkdownPropertiesPreference(value.markdownProperties),
    kanbanBoard: normalizeKanbanBoard(value.kanbanBoard),
    ...(Array.isArray(value.tagShortcuts)
      ? {
          tagShortcuts: Object.freeze([
            ...new Set(value.tagShortcuts.filter((id) => typeof id === 'string' && id.length > 0)),
          ]),
        }
      : {}),
  });
}

function normalizeLastNavigation(value: unknown): LastNavigationPreference | null {
  if (!isObject(value)) return null;
  const spaceId = contentSpaceIdOrNull(value.spaceId);
  if (
    !spaceId ||
    typeof value.pathname !== 'string' ||
    !value.pathname.startsWith('/') ||
    value.pathname.startsWith('//') ||
    typeof value.hasMountedContent !== 'boolean' ||
    !(value.nodeId === null || (typeof value.nodeId === 'string' && value.nodeId.length > 0))
  )
    return null;
  return Object.freeze({
    spaceId,
    nodeId: value.nodeId,
    pathname: value.pathname,
    hasMountedContent: value.hasMountedContent,
  });
}

export function migrateAppPreferences(
  value: unknown,
  validators: PreferenceValidators = DEFAULT_VALIDATORS,
): AppPreferences {
  if (!isObject(value)) return APP_PREFERENCES_DEFAULTS;
  const layout = isObject(value.layout) ? value.layout : {};
  const theme = isObject(value.theme) ? value.theme : {};
  const sidebarTree = isObject(value.sidebarTree) ? value.sidebarTree : {};
  const knowledgeSearchDialog = isObject(value.knowledgeSearchDialog)
    ? value.knowledgeSearchDialog
    : {};
  const themeId = validators.isThemeId(theme.themeId)
    ? theme.themeId
    : APP_PREFERENCES_DEFAULTS.theme.themeId;
  return freezeAppPreferences({
    emojiPicker: normalizeEmojiPicker(value.emojiPicker),
    fileOpenDefault: value.fileOpenDefault === 'system' ? 'system' : 'component',
    kanbanLinkPreviews: value.kanbanLinkPreviews === true,
    version: 7,
    audioPlayerEnabled: booleanOr(value.audioPlayerEnabled, true),
    mediaAcceleration: {
      enabled: booleanOr(
        isObject(value.mediaAcceleration) ? value.mediaAcceleration.enabled : undefined,
        true,
      ),
    },
    audioPlayerScope: value.audioPlayerScope === '1ku' ? '1ku' : 'global',
    editorCss: normalizeNativeFeatureSelection(value.editorCss),
    noteProperties: normalizeNoteProperties(value.noteProperties),
    ...localePreference(value.locale),
    activeContentSpaceId: contentSpaceIdOrNull(value.activeContentSpaceId),
    lastNavigation: normalizeLastNavigation(value.lastNavigation),
    layout: {
      leftOpen: booleanOr(layout.leftOpen, APP_PREFERENCES_DEFAULTS.layout.leftOpen),
      leftWidth: numberOr(layout.leftWidth, APP_PREFERENCES_DEFAULTS.layout.leftWidth),
      rightOpen: booleanOr(layout.rightOpen, APP_PREFERENCES_DEFAULTS.layout.rightOpen),
      rightOpenByPage: normalizeBooleanState(layout.rightOpenByPage),
      rightWidth: numberOr(layout.rightWidth, APP_PREFERENCES_DEFAULTS.layout.rightWidth),
    },
    theme: { themeId, modePolicy: normalizeModePolicy(theme) },
    typography: normalizeTypography(value.typography, validators),
    sidebarTree: {
      openFolderIds: normalizeOpenFolderIds(sidebarTree.openFolderIds),
      openNodeState: normalizeBooleanState(sidebarTree.openNodeState),
    },
    knowledgeSearchDialog: {
      width: positiveNumberOrNull(knowledgeSearchDialog.width),
      height: positiveNumberOrNull(knowledgeSearchDialog.height),
    },
    libraryPresentation: normalizeLibraryPresentation(value.libraryPresentation),
    kanbanHome: normalizeKanbanHome(value.kanbanHome),
    kanbanDetail: normalizeKanbanDetail(value.kanbanDetail),
    markdownProperties: normalizeMarkdownPropertiesPreference(value.markdownProperties),
    kanbanBoard: normalizeKanbanBoard(value.kanbanBoard),
    ...(Array.isArray(value.tagShortcuts)
      ? {
          tagShortcuts: value.tagShortcuts.filter(
            (id): id is string => typeof id === 'string' && id.length > 0,
          ),
        }
      : {}),
  });
}

export interface PreferenceRepository {
  getCommitted?(): AppPreferences | undefined;
  load(): Promise<AppPreferences>;
  save(value: AppPreferences): Promise<void>;
  update(transform: (current: AppPreferences) => AppPreferences): Promise<AppPreferences>;
  subscribe(listener: (value: AppPreferences) => void): () => void;
}
