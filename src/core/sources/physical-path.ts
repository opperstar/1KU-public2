/** Physical path facts. Vault logical keys always use '/' independently of the host OS. */
function windowsAbsolute(path: string): boolean {
  return /^[a-z]:[/\\]/iu.test(path) || path.startsWith('\\\\') || path.startsWith('//');
}

export function physicalPathKey(path: string): string {
  if (!windowsAbsolute(path)) return path === '/' ? path : path.replace(/\/+$/u, '');
  const normalized = path.replaceAll('/', '\\').replace(/^[a-z]:/u, (drive) => drive.toUpperCase());
  return /^[A-Z]:\\+$/u.test(normalized) ? normalized.slice(0, 3) : normalized.replace(/\\+$/u, '');
}

/** Count components of an absolute physical path using that path's separators. */
export function physicalPathDepth(path: string): number {
  const key = physicalPathKey(path);
  return key.split(windowsAbsolute(key) ? '\\' : '/').filter(Boolean).length;
}

export function physicalRootDisplayName(path: string): string {
  const key = physicalPathKey(path);
  const separator = windowsAbsolute(key) ? '\\' : '/';
  const parts = key.split(separator).filter(Boolean);
  return parts.at(-1) ?? key;
}

/** Prefix of descendants of an already normalized physical key, including volume roots. */
export function physicalChildPrefix(key: string): string {
  const separator = windowsAbsolute(key) ? '\\' : '/';
  return key.endsWith(separator) ? key : key + separator;
}

export function filesystemRelation(candidate: string, existing: string) {
  const left = physicalPathKey(candidate);
  const right = physicalPathKey(existing);
  if (left === right) return 'SAME';
  if (left.startsWith(physicalChildPrefix(right))) return 'CANDIDATE_CHILD_OF';
  if (right.startsWith(physicalChildPrefix(left))) return 'CANDIDATE_PARENT_OF';
  return 'DISTINCT';
}

export function physicalChild(root: string, path: string): boolean {
  return filesystemRelation(path, root) === 'CANDIDATE_CHILD_OF';
}

export function hasHiddenPathSegment(path: string | null | undefined): boolean {
  if (!path) return false;
  const segments = windowsAbsolute(path) ? path.split(/[/\\]/u) : path.split('/');
  return segments.some((segment) => segment.startsWith('.'));
}

export function hiddenSourceRoot(
  source: {
    bindingKind: string;
    vaultLocator?: string | undefined;
    externalLocator?: string | undefined;
  },
  physicalRoot?: string | null,
): boolean {
  return source.bindingKind === 'VAULT_RELATIVE'
    ? hasHiddenPathSegment(source.vaultLocator)
    : hasHiddenPathSegment(source.externalLocator) || hasHiddenPathSegment(physicalRoot);
}
