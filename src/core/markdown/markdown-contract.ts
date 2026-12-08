/**
 * @hard-rule D02 contract Owner.
 * Owns platform-neutral Markdown/metadata projection and semantic-write intent/result shapes.
 * Does not own parser/provider imports, Host I/O, target authorization, DB state, retries, or UI state.
 * Consumers extend D02 through this contract; they must not persist AST/CST/source offsets as write authority.
 */

export interface MarkdownSourceRange {
  readonly start: number;
  readonly end: number;
}

export interface MarkdownSourceEnvelope {
  readonly originalSource: string;
  readonly parserSource: string;
  readonly hasBom: boolean;
  readonly sourceOffsetBase: 0 | 1;
  readonly firstEol: '\n' | '\r\n' | '\r' | null;
  readonly hasUnsafeControlCharacters: boolean;
}

export type MarkdownProjectedValue =
  | { readonly kind: 'Null'; readonly raw: string }
  | { readonly kind: 'Boolean'; readonly value: boolean; readonly raw: string }
  | { readonly kind: 'Number'; readonly value: number; readonly raw: string }
  | { readonly kind: 'Date'; readonly value: string; readonly raw: string }
  | { readonly kind: 'DateTime'; readonly value: string; readonly raw: string }
  | { readonly kind: 'Text'; readonly value: string; readonly raw: string }
  | {
      readonly kind: 'Tag';
      readonly value: string;
      readonly canonicalKey: string;
      readonly raw: string;
    }
  | {
      readonly kind: 'List';
      readonly items: readonly MarkdownProjectedValue[];
      readonly raw: string;
    }
  | { readonly kind: 'Opaque'; readonly raw: string };

export interface MarkdownMetadataEntry {
  readonly key: string;
  readonly keyRange: MarkdownSourceRange | null;
  readonly valueRange: MarkdownSourceRange | null;
  readonly value: MarkdownProjectedValue;
}

export interface MarkdownInlineTagCandidate {
  readonly rawLabel: string;
  readonly canonicalKey: string;
  readonly range: MarkdownSourceRange;
}

/** Source-observed facts, not resolved files, backlinks, media binaries or write authority. */
export interface MarkdownBodyReference {
  readonly syntax:
    | 'MARKDOWN_LINK'
    | 'MARKDOWN_IMAGE'
    | 'WIKI_LINK'
    | 'WIKI_EMBED'
    | 'AUTOLINK'
    | 'BARE_URL'
    | 'HTML_WEB_URL';
  readonly isEmbed: boolean;
  readonly target: string;
  readonly label: string | null;
  readonly raw: string;
}

/** The same reference syntax observed in a YAML property value. */
export interface MarkdownPropertyReference extends MarkdownBodyReference {
  readonly propertyKey: string;
}

export const MARKDOWN_CONTENT_REFERENCE_KINDS = ['BODY', 'PROPERTY'] as const;
export type MarkdownContentReferenceKind = (typeof MARKDOWN_CONTENT_REFERENCE_KINDS)[number];

export function isMarkdownTagsProperty(key: string): boolean {
  return /^tags$/iu.test(key);
}

export function hasAsciiControlCharacter(value: string): boolean {
  for (const character of value) if (character.charCodeAt(0) < 32) return true;
  return false;
}

/** Apply the same Markdown URI rules before and after the platform's native path conversion. */
export function markdownLocalFileUrlPath(
  target: string,
  fileUrlToPath: (url: URL) => string,
  windows: boolean,
): string | null {
  try {
    const url = new URL(target);
    if (url.protocol !== 'file:' || (url.hostname && url.hostname !== 'localhost') || url.search)
      return null;
    url.hash = '';
    if (windows) url.pathname = url.pathname.replace(/%5c/giu, '/');
    const path = fileUrlToPath(url);
    return hasAsciiControlCharacter(path) || /^(?:\/\/|\\\\)/u.test(path) ? null : path;
  } catch {
    return null;
  }
}

/** Canonical filename key for a slash-separated logical locator. */
export function markdownFileNameKey(locator: string): string {
  return locator.slice(locator.lastIndexOf('/') + 1).toLowerCase();
}

/** The path portion of a relative Markdown link, or no relative file target. */
export function markdownLocalLinkPath(target: string): string | null {
  let path = target.split('#', 1)[0]!;
  try {
    path = decodeURIComponent(path);
  } catch {
    // Obsidian permits literal percent in local filenames.
  }
  if (!path || path.startsWith('/') || /^[a-z][\w+.-]*:/iu.test(path)) return null;
  return path;
}

/** Obsidian tries the named file before interpreting the name as a Markdown note. */
export function markdownLocalLinkCandidates(target: string) {
  const path = markdownLocalLinkPath(target);
  if (!path || !markdownFileNameKey(path)) return [];
  return [path, `${path}.md`].map((candidate) => ({
    path: candidate,
    key: markdownFileNameKey(candidate),
  }));
}

/** Native Obsidian Markdown embeds use image syntax for YouTube videos and posts. */
export function isMarkdownBodyWebReference(target: string, syntax: string | null): boolean {
  if (!/^https?:\/\//iu.test(target)) return false;
  if (syntax !== 'MARKDOWN_IMAGE') return true;
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return false;
  }
  const host = url.hostname.replace(/^(?:www\.|m\.)/u, '');
  return (
    (host === 'youtu.be' && url.pathname.length > 1) ||
    (host === 'youtube.com' &&
      ((url.pathname === '/watch' && !!url.searchParams.get('v')) ||
        /^\/(?:embed|shorts|live)\/[^/]+/u.test(url.pathname))) ||
    ((host === 'twitter.com' || host === 'x.com') && /^\/[^/]+\/status\/\d+/u.test(url.pathname))
  );
}

export type MarkdownReadCoverage = 'COMPLETE' | 'PARTIAL' | 'FAILED';

/** Rebuildable representation of committed property syntax, not resolved image/file truth. */
export const METADATA_COVER_CANDIDATE_VERSION = 1 as const;
export interface MetadataCoverCandidateRepresentation {
  readonly version: typeof METADATA_COVER_CANDIDATE_VERSION;
  readonly targets: readonly string[] | null;
}

/** One codec for pending, old and invalid representations; never converts failure to known-empty. */
export function readMetadataCoverCandidateRepresentation(
  serialized: string | null,
): MetadataCoverCandidateRepresentation | null {
  if (serialized === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const representation = value as Partial<MetadataCoverCandidateRepresentation>;
  if (
    representation.version !== METADATA_COVER_CANDIDATE_VERSION ||
    (representation.targets !== null &&
      (!Array.isArray(representation.targets) ||
        representation.targets.some((target) => typeof target !== 'string')))
  )
    return null;
  return representation as MetadataCoverCandidateRepresentation;
}

export interface MarkdownReadFacts {
  readonly version: 1;
  readonly propertiesCoverage: MarkdownReadCoverage;
  readonly referencesCoverage: MarkdownReadCoverage;
  readonly references: readonly MarkdownBodyReference[];
  readonly propertyReferences?: readonly MarkdownPropertyReference[];
  readonly bodyRanges?: import('./markdown-body-range-facts').MarkdownBodyRanges;
}

/** Coverage is representation readiness only; Item digest/revision remain currentness Authority. */
export function isMarkdownReadComplete(
  version: number | null | undefined,
  properties: string | null | undefined,
  references: string | null | undefined,
): boolean {
  return version === 1 && properties === 'COMPLETE' && references === 'COMPLETE';
}

export type MarkdownManagedBlockProjection =
  | { readonly status: 'NO_BLOCK' }
  | {
      readonly status: 'VALID_ONE';
      readonly blockRange: MarkdownSourceRange;
      readonly contentRange: MarkdownSourceRange;
    }
  | { readonly status: 'INVALID' };

export type MarkdownFrontmatterProjection =
  | { readonly status: 'NONE' }
  | { readonly status: 'MALFORMED'; readonly range: MarkdownSourceRange | null }
  | {
      readonly status: 'VALID';
      readonly range: MarkdownSourceRange;
      readonly bodyRange: MarkdownSourceRange;
      readonly rootKind: 'MAP_BLOCK' | 'MAP_FLOW' | 'SEQUENCE' | 'SCALAR' | 'EMPTY' | 'UNKNOWN';
      readonly entries: readonly MarkdownMetadataEntry[];
    };

export interface MarkdownProjection {
  readonly envelope: MarkdownSourceEnvelope;
  readonly frontmatter: MarkdownFrontmatterProjection;
  readonly protectedRanges: readonly MarkdownSourceRange[];
  readonly inlineTags: readonly MarkdownInlineTagCandidate[];
  readonly managedAttachments: MarkdownManagedBlockProjection;
  /** Optional for legacy consumers; the current read Owner always produces this representation. */
  readonly facts?: MarkdownReadFacts;
}

export type MarkdownScalarSemanticValue = string | number | boolean | null;
export type MarkdownSemanticValue =
  | MarkdownScalarSemanticValue
  | readonly MarkdownScalarSemanticValue[];

export type MarkdownSemanticOperation = MarkdownSemanticCommand & {
  /** Exact publication version for operations with a durable filesystem intent. */
  readonly sourceGuard?: string;
  /** Exact current-block admission. Replacement is a repaired, rebuilt or restored block. */
  readonly frontmatterGuard?: { readonly expected: string | null; readonly replacement?: string };
};

type MarkdownSemanticCommand =
  | {
      readonly type: 'REMOVE_BODY_REFERENCES';
      readonly targets: readonly string[];
      readonly webOnly?: boolean;
    }
  | {
      readonly type: 'RENAME_BODY_REFERENCES';
      readonly targets: readonly string[];
      readonly filename: string;
      readonly destination?: string;
    }
  | {
      readonly type: 'RESTORE_BODY_REFERENCES';
      readonly expected: string;
      readonly replacements: readonly {
        readonly range: MarkdownSourceRange;
        readonly expected: string;
        readonly text: string;
      }[];
    }
  | {
      readonly type: 'RESTORE_FRONTMATTER';
      readonly expected: string;
      readonly replacement: string;
    }
  | {
      readonly type: 'ADD_FRONTMATTER_VALUES';
      readonly entries: readonly { readonly key: string; readonly value: MarkdownSemanticValue }[];
    }
  | { readonly type: 'REORDER_FRONTMATTER_KEYS'; readonly keys: readonly string[] }
  | {
      readonly type: 'SET_FRONTMATTER_VALUE';
      readonly path: readonly [string, ...string[]];
      readonly value: MarkdownSemanticValue;
    }
  | {
      readonly type: 'SET_FRONTMATTER_TAG';
      readonly name: string;
      readonly present: boolean;
      readonly primaryTags?: readonly string[];
      readonly expectedPresent?: boolean;
    }
  | {
      readonly type: 'SET_FRONTMATTER_TAGS';
      readonly changes: readonly {
        readonly name: string;
        readonly present: boolean;
        readonly expectedPresent?: boolean;
      }[];
      readonly primaryTags: readonly string[];
    }
  | {
      readonly type: 'REMOVE_FRONTMATTER_VALUE';
      readonly path: readonly [string];
    }
  | {
      readonly type: 'RENAME_TAG';
      readonly from: string;
      readonly to: string;
    }
  | { readonly type: 'RENAME_FRONTMATTER_TAG'; readonly from: string; readonly to: string }
  | {
      readonly type: 'REPLACE_MANAGED_ATTACHMENTS_BLOCK';
      readonly body: string;
      readonly createIfMissing: boolean;
      readonly insertAt: 'END_OF_DOCUMENT';
    };

export type MarkdownSemanticRejectionReason =
  | 'MALFORMED_FRONTMATTER'
  | 'UNSAFE_YAML_SHAPE'
  | 'UNSAFE_YAML_ROOT'
  | 'MANAGED_BLOCK_INVALID'
  | 'TARGET_NOT_FOUND'
  | 'STALE_CURRENT_SOURCE'
  | 'UNSAFE_CONTROL_CHARACTER'
  | 'PROVIDER_POSITION_INVALID'
  | 'INVALID_UTF8'
  | 'INVALID_OPERATION'
  | 'IO_FAILURE';

export type MarkdownSemanticResult =
  | {
      readonly status: 'APPLIED';
      readonly nextSource: string;
      readonly rollback?: MarkdownSemanticOperation;
    }
  | { readonly status: 'NO_CHANGE' }
  | {
      readonly status: 'REJECTED';
      readonly reason: MarkdownSemanticRejectionReason;
      readonly detail?: string;
    };
