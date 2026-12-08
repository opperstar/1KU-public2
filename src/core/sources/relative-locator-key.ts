/**
 * OWNER CONTRACT — provider-neutral relative hierarchy key.
 * Owns: canonical `RelativeLocatorKey` grammar, runtime validation, containment, and relative hierarchy semantics.
 * Does not own: filesystem traversal, OS path parsing/equivalence, Product persistence, or Query SQL execution.
 * Consumers must reuse these hierarchy primitives instead of creating local path-normalization or containment rules.
 * New provider-specific path behavior belongs in that provider before this canonical contract boundary.
 */

export type RelativeLocatorKey = string & { readonly __relativeLocatorKey: unique symbol };
export type RelativeLocatorScopeKey = '' | RelativeLocatorKey;

function fail(code: string): never {
  throw new Error(code);
}

export function parseRelativeLocatorKey(value: unknown): RelativeLocatorKey {
  if (typeof value !== 'string' || value.length === 0) {
    fail('RELATIVE_LOCATOR_KEY_INVALID');
  }
  if (value.includes('\0') || value.startsWith('/') || value.endsWith('/')) {
    fail('RELATIVE_LOCATOR_KEY_INVALID');
  }
  const segments = value.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    fail('RELATIVE_LOCATOR_KEY_INVALID');
  }
  return value as RelativeLocatorKey;
}

export function parseRelativeLocatorScopeKey(value: unknown): RelativeLocatorScopeKey {
  return value === '' ? '' : parseRelativeLocatorKey(value);
}

/** Exact FILE targets use one canonical basename, never a directory-relative hierarchy. */
export function parseFileLocatorKey(value: unknown): RelativeLocatorKey {
  const key = parseRelativeLocatorKey(value);
  if (key.includes('/') || key.includes('\\')) fail('FILE_LOCATOR_KEY_INVALID');
  return key;
}

export function relativeLocatorContains(
  scopeKey: RelativeLocatorScopeKey,
  relativeLocatorKey: RelativeLocatorKey,
): boolean {
  return (
    scopeKey === '' ||
    relativeLocatorKey === scopeKey ||
    relativeLocatorKey.startsWith(`${scopeKey}/`)
  );
}

export function relativeLocatorScopeContains(
  parentScopeKey: RelativeLocatorScopeKey,
  childScopeKey: RelativeLocatorScopeKey,
): boolean {
  if (childScopeKey === '') return parentScopeKey === '';
  return relativeLocatorContains(parentScopeKey, childScopeKey);
}

export function relativeLocatorRelativeTo(
  parentKey: RelativeLocatorScopeKey,
  childKey: RelativeLocatorScopeKey,
): RelativeLocatorScopeKey | null {
  if (childKey === parentKey) return '';
  if (!relativeLocatorScopeContains(parentKey, childKey)) return null;
  return parseRelativeLocatorKey(childKey.slice(parentKey === '' ? 0 : parentKey.length + 1));
}
