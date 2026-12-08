// OWNER CONTRACT: normalizes stored font choices and resolves the shared View/
// Portal appearance. Assets and delivery belong to Build; persistence belongs to
// Preferences. Consumers use this resolver rather than overriding font policy.
import type { StoredTypographyPreference } from '@/core/preferences/preferences';
import {
  TEMPLATE_TYPOGRAPHY_PROFILE_IDS,
  type TemplateTypographyProfileId,
  type TypographyProfileId,
} from './typography-profile-catalog.generated';

export type { TemplateTypographyProfileId, TypographyProfileId };

export type TypographyPreference =
  | { readonly mode: 'obsidian' }
  | { readonly mode: 'template'; readonly profileId: TemplateTypographyProfileId };

export type ResolvedTypographyProfile =
  | { readonly source: 'obsidian'; readonly profileId: 'obsidian' }
  | { readonly source: 'template'; readonly profileId: TemplateTypographyProfileId };

const templateProfileIds = new Set<string>(TEMPLATE_TYPOGRAPHY_PROFILE_IDS);

export function isTemplateTypographyProfileId(
  value: unknown,
): value is TemplateTypographyProfileId {
  return typeof value === 'string' && templateProfileIds.has(value);
}

export function normalizeTypographyPreference(
  value: StoredTypographyPreference | unknown,
): TypographyPreference {
  if (!value || typeof value !== 'object') return { mode: 'obsidian' };
  const candidate = value as { readonly mode?: unknown; readonly profileId?: unknown };
  if (candidate.mode === 'template' && isTemplateTypographyProfileId(candidate.profileId)) {
    return { mode: 'template', profileId: candidate.profileId };
  }
  return { mode: 'obsidian' };
}

export function resolveTypographyPreference(
  _preference: TypographyPreference,
): ResolvedTypographyProfile {
  // The current release ships no local font payload. Preserve stored template
  // choices and the catalog, but resolve all View/Portal consumers to Host fonts.
  return { source: 'obsidian', profileId: 'obsidian' };
}
