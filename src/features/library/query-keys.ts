/**
 * OWNER CONTRACT — Library query family identities, without loading renderers or hooks.
 * Owns the existing collection/poster/cover keys; Query still owns their lifecycle.
 * Host invalidation and Library consumers share these values, never duplicate them.
 * Extend this contract for query families; do not import UI into this entry.
 */
export const LIBRARY_QUERY_KEY = ['library', 'committed-content'] as const;
export const LIBRARY_COVER_QUERY_KEY = ['library', 'cover'] as const;
export const LIBRARY_POSTER_QUERY_KEY = [...LIBRARY_COVER_QUERY_KEY, 'poster'] as const;
export const LIBRARY_NATIVE_LINKS_QUERY_META = { libraryNativeLinks: true } as const;
export const LIBRARY_ROWS_QUERY_META = { libraryRows: true } as const;
export const LIBRARY_SEARCHABLE_TAGS_QUERY_META = { librarySearchableTags: true } as const;
export const LIBRARY_ROWS_NATIVE_LINKS_QUERY_META = {
  ...LIBRARY_ROWS_QUERY_META,
  ...LIBRARY_NATIVE_LINKS_QUERY_META,
} as const;
