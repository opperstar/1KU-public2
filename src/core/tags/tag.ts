import { caseFold, normalizeNfc } from '@/core/text';

export const TAG_CANONICAL_RECIPE_VERSION = 'tag-normalize-v1' as const;
export const GLOBAL_TAG_QUERY_KEY = ['global-tags'] as const;
// Tag Wrangler ISC, 5930a24235d8290fb1eafb04938a882c201c3d1f; name and token consumers share this grammar.
const TAG_BODY = /[^\u2000-\u206F\u2E00-\u2E7F'!"#$%&()*+,.:;<=>?@^`{|}~[\]\\\s]+/y;

export function readObsidianTagLabel(source: string, from: number): string | undefined {
  TAG_BODY.lastIndex = from;
  const label = TAG_BODY.exec(source)?.[0];
  return label !== undefined && /\D/.test(label) ? label : undefined;
}

/** Shared Obsidian-compatible name admission for all TAG consumers. */
export function isObsidianTagLabel(value: string): boolean {
  const label = value.replace(/^#+/u, '');
  return readObsidianTagLabel(label, 0) === label;
}

export interface Tag {
  readonly id: string;
  readonly label: string;
  readonly color?: string;
}

export interface GlobalTag {
  readonly id: string;
  readonly name: string;
  readonly canonicalKey: string;
  readonly color: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly fileCount?: number;
}

export interface GlobalTagCapability {
  list(): Promise<readonly GlobalTag[]>;
  listSearchable?(
    scope: import('@/core/knowledge/query-contract').KnowledgeQueryScope,
    locale: 'zh-CN' | 'en',
    signal?: AbortSignal,
  ): Promise<readonly import('@/core/geodata/geodata-contract').SearchableTag[]>;
  create(name: string, color: string): Promise<GlobalTag>;
  setColor(name: string, color: string): Promise<GlobalTag>;
  update(
    id: string,
    patch: { readonly name?: string; readonly color?: string; readonly reuseExisting?: boolean },
  ): Promise<GlobalTag>;
}

/** Read-only native Vault observations; selection and persistence belong to the caller. */
export interface VaultTagSummary extends Tag {
  readonly count: number;
}

export type ReadVaultTags = (signal: AbortSignal) => Promise<readonly VaultTagSummary[]>;

/** The global directory supplies identity and color; Host supplies per-note counts. */
export function mergeVaultTags(
  observed: readonly VaultTagSummary[],
  registered: readonly GlobalTag[],
): readonly VaultTagSummary[] {
  const merged = new Map<string, VaultTagSummary>();
  for (const tag of observed) {
    const key = normalizeTag(tag.label);
    const prior = merged.get(key);
    merged.set(key, prior ? { ...prior, count: prior.count + tag.count } : tag);
  }
  for (const tag of registered) {
    const previous = merged.get(tag.canonicalKey);
    merged.set(tag.canonicalKey, {
      id: tag.canonicalKey,
      label: tag.name,
      color: tag.color,
      count: (previous?.count ?? 0) + (tag.fileCount ?? 0),
    });
  }
  return [...merged.values()].toSorted((a, b) => a.label.localeCompare(b.label));
}

export function displayTagLabel(value: string): string {
  return value.trim().replace(/^#+/u, '');
}

export function normalizeTag(value: string): string {
  return caseFold(normalizeNfc(displayTagLabel(value)));
}
