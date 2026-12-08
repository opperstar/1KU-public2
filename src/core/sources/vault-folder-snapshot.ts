/**
 * OWNER CONTRACT — Source-relative navigation and Vault Picker facts delivered to the App.
 * Owns: validated direct-child branch identity/payload, background aggregate facts,
 * App-produced mounted navigation frontiers, shared folder-name ordering, and canonical folder-picker state.
 * Does not own: Host traversal, Product Source admission, Space/Mount truth, or presentation.
 */
import { parseSourceId, type SourceId } from '@/core/knowledge/product-model';
import { parseRelativeLocatorScopeKey } from './relative-locator-key';

// English letter names precede other letter names; preserve native ordering of numbers,
// symbols and non-English names. Native natural collation owns comparisons within each group.
let folderNameCollator: Intl.Collator | undefined;
let englishFolderNameCollator: Intl.Collator | undefined;

export function compareFolderNames(
  left: { readonly name: string },
  right: { readonly name: string },
) {
  const leftEnglish = /^[a-z]/iu.test(left.name);
  const rightEnglish = /^[a-z]/iu.test(right.name);
  if (leftEnglish !== rightEnglish && /^\p{L}/u.test(left.name) && /^\p{L}/u.test(right.name))
    return leftEnglish ? -1 : 1;
  const collator =
    leftEnglish && rightEnglish
      ? (englishFolderNameCollator ??= new Intl.Collator('en', {
          numeric: true,
          sensitivity: 'base',
        }))
      : (folderNameCollator ??= new Intl.Collator(undefined, {
          numeric: true,
          sensitivity: 'base',
        }));
  return (
    collator.compare(left.name, right.name) ||
    (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
  );
}

/** Source-neutral DIRECTORY navigation facts. Paths are Source-relative, never device paths. */
export interface NavigationBranchKey {
  readonly sourceId: SourceId;
  readonly parentRelativeScopeKey: string;
}

/** A visible tree consumer. The durable branch key remains Source-relative. */
export interface NavigationBranchConsumer {
  readonly sidebar: symbol;
  readonly nodeId: string;
}

export interface NavigationChild {
  readonly relativeScopeKey: string;
  readonly name: string;
  /** Known from Host metadata; absent means unknown, never an inferred empty branch. */
  readonly hasChildren?: boolean;
}

export interface NavigationBranch extends NavigationBranchKey {
  readonly acceptedRevision: number;
  readonly children: readonly NavigationChild[];
}

/** Null means the observer could identify the Source but not its changed paths. */
export type ExternalNavigationChanges =
  | readonly {
      readonly relativeScopeKey: string;
      readonly directory: boolean;
    }[]
  | null;

export function validateNavigationBranchKey(input: unknown): NavigationBranchKey {
  if (typeof input !== 'object' || input === null) throw new Error('NAVIGATION_BRANCH_INVALID');
  const value = input as NavigationBranchKey;
  const scope = parseRelativeLocatorScopeKey(value.parentRelativeScopeKey);
  if (scope.includes('\\') || /^[a-z]:/iu.test(scope)) throw new Error('NAVIGATION_BRANCH_INVALID');
  return { sourceId: parseSourceId(value.sourceId), parentRelativeScopeKey: scope };
}

export function validateNavigationBranch(input: unknown): NavigationBranch {
  const key = validateNavigationBranchKey(input);
  const value = input as NavigationBranch;
  if (
    !Number.isSafeInteger(value.acceptedRevision) ||
    value.acceptedRevision < 0 ||
    !Array.isArray(value.children)
  ) {
    throw new Error('NAVIGATION_BRANCH_INVALID');
  }
  const prefix = key.parentRelativeScopeKey ? `${key.parentRelativeScopeKey}/` : '';
  const seen = new Set<string>();
  const children = value.children
    .map((child) => {
      if (typeof child !== 'object' || child === null) throw new Error('NAVIGATION_BRANCH_INVALID');
      const relativeScopeKey = parseRelativeLocatorScopeKey(child.relativeScopeKey);
      const suffix = relativeScopeKey.slice(prefix.length);
      if (
        !relativeScopeKey.startsWith(prefix) ||
        !suffix ||
        suffix.includes('/') ||
        suffix.includes('\\') ||
        /^[a-z]:/iu.test(suffix) ||
        child.name !== suffix ||
        (child.hasChildren !== undefined && typeof child.hasChildren !== 'boolean') ||
        seen.has(relativeScopeKey)
      ) {
        throw new Error('NAVIGATION_BRANCH_INVALID');
      }
      seen.add(relativeScopeKey);
      return {
        relativeScopeKey,
        name: suffix,
        ...(child.hasChildren === undefined ? {} : { hasChildren: child.hasChildren }),
      };
    })
    .toSorted((left, right) =>
      left.relativeScopeKey < right.relativeScopeKey
        ? -1
        : left.relativeScopeKey > right.relativeScopeKey
          ? 1
          : 0,
    );
  return { ...key, acceptedRevision: value.acceptedRevision, children };
}

export interface VaultFolderStats {
  readonly itemCount: number;
  readonly sizeBytes: number;
  readonly modifiedMs: number | null;
}

export interface VaultFolderStructureNode {
  readonly path: string;
  readonly name: string;
  /** Direct physical subfolder existence; absence means not qualified, never presumed true. */
  readonly hasChildren?: boolean;
  readonly children: readonly VaultFolderStructureNode[];
}

/** Mounted DIRECTORY frontier; identity is Source-relative for both Vault and External sources. */
export interface SpaceMountedFolderNode {
  readonly id: string;
  readonly name: string;
  readonly children: readonly SpaceMountedFolderNode[];
  readonly sourceId: SourceId;
  readonly relativeScopeKey: string;
  readonly mountRelativeScopeKey: string;
  readonly childrenLoaded: boolean;
  readonly availability: 'CURRENT' | 'LKG' | 'UNAVAILABLE';
}

export interface VaultFolderPickerNode extends VaultFolderStructureNode {
  readonly itemCount: number | null;
  readonly sizeBytes: number | null;
  readonly modifiedMs: number | null;
  readonly childrenLoaded?: boolean;
  readonly globallyRegistered: boolean;
  readonly currentSpaceRoot: boolean;
  readonly currentAncestorCoverage: boolean;
  readonly children: readonly VaultFolderPickerNode[];
}

export interface VaultFolderPickerSnapshot {
  readonly itemCount: number | null;
  readonly sizeBytes: number | null;
  readonly modifiedMs: number | null;
  readonly folders: readonly VaultFolderPickerNode[];
}
