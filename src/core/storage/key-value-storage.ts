/** ARCHITECTURE INVARIANT — Port without platform ownership. */
export interface KeyValueStorage {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T): Promise<void>;
  remove(key: string): Promise<void>;
}
export function normalizeStorageKey(key: string): string {
  const normalized = key.trim().replace(/[^a-zA-Z0-9._-]+/gu, '-');
  if (!normalized || normalized.includes('..')) throw new Error('STORAGE_KEY_INVALID');
  return normalized;
}
