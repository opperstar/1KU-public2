/** Shared choice semantics; capability Owners still decide demand, validity and safe exit. */
import type { AppPreferences } from './preferences';
export type NativeFeatureSource = '1ku' | 'obsidian';
export interface NativeFeatureSelection {
  readonly enabled: boolean;
  readonly scope: '1ku' | 'global';
}
export const DEFAULT_EDITOR_CSS_SELECTION: NativeFeatureSelection = Object.freeze({
  enabled: false,
  scope: '1ku',
});
export const NATIVE_VIDEO_SELECTION: NativeFeatureSelection = Object.freeze({
  enabled: true,
  scope: '1ku',
});
export function normalizeNativeFeatureSelection(value: unknown): NativeFeatureSelection {
  if (!value || typeof value !== 'object') return DEFAULT_EDITOR_CSS_SELECTION;
  const selection = value as Partial<NativeFeatureSelection>;
  return Object.freeze({
    enabled: selection.enabled === true,
    scope: selection.scope === 'global' ? 'global' : '1ku',
  });
}
export function nativeFeatureApplies(
  selection: NativeFeatureSelection,
  source: NativeFeatureSource,
) {
  return selection.enabled && nativeFeatureScopeApplies(selection.scope, source);
}
export function nativeFeatureScopeApplies(
  scope: NativeFeatureSelection['scope'],
  source: NativeFeatureSource,
) {
  return scope === 'global' || source === '1ku';
}
/** Independent stored choices; video retains its existing fixed scope. */
export function nativeFeatureSelection(
  preferences: AppPreferences,
  feature: 'audio' | 'video' | 'editor-css',
): NativeFeatureSelection {
  if (feature === 'editor-css') return preferences.editorCss;
  return feature === 'audio'
    ? { enabled: preferences.audioPlayerEnabled, scope: preferences.audioPlayerScope }
    : NATIVE_VIDEO_SELECTION;
}
