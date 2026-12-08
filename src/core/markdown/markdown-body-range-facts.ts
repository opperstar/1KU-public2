import type { MarkdownSourceRange } from './markdown-contract';

export const MARKDOWN_BODY_RANGE_RULE_VERSION = 1;

/** D02 ranges only; Main adds the committed content witness, never source text. */
export interface MarkdownBodyRanges {
  readonly d02RuleVersion: number;
  readonly keptRanges: readonly MarkdownSourceRange[];
  /** ATX content ranges exclude syntax marks; consumers never strip Markdown again. */
  readonly headingRanges: readonly MarkdownSourceRange[];
}

export interface MarkdownBodyRangeFacts extends MarkdownBodyRanges {
  readonly sourceSha256: string;
  readonly revision: number;
}

/** Representation presence is distinct from successful coverage of malformed source text. */
export function hasMarkdownRepresentation(row: {
  readonly metadataOrderJson?: string | null;
  readonly markdownBodyRangeFactsJson?: string | null;
  readonly contentSha256?: string | null;
  readonly contentFactsRevision?: number | null;
}): boolean {
  return (
    row.metadataOrderJson != null &&
    readMarkdownBodyRangeFacts(
      row.markdownBodyRangeFactsJson,
      row.contentSha256 ?? null,
      row.contentFactsRevision,
    ) !== null
  );
}

/** Unknown recipes and damaged rows are missing evidence, not an empty body. */
export function readMarkdownBodyRangeFacts(
  serialized: string | null | undefined,
  sourceSha256: string | null,
  revision: number | null | undefined,
  sourceLength = Number.MAX_SAFE_INTEGER,
): MarkdownBodyRangeFacts | null {
  if (!serialized || !sourceSha256 || !Number.isSafeInteger(revision) || revision! < 1) return null;
  try {
    const value = JSON.parse(serialized) as MarkdownBodyRangeFacts;
    if (
      !value ||
      value.d02RuleVersion !== MARKDOWN_BODY_RANGE_RULE_VERSION ||
      value.sourceSha256 !== sourceSha256 ||
      value.revision !== revision ||
      !/^[0-9a-f]{64}$/u.test(value.sourceSha256)
    )
      return null;
    for (const ranges of [value.keptRanges, value.headingRanges]) {
      if (!Array.isArray(ranges)) return null;
      let end = 0;
      for (const range of ranges) {
        if (
          !range ||
          !Number.isSafeInteger(range.start) ||
          !Number.isSafeInteger(range.end) ||
          range.start < end ||
          range.end <= range.start ||
          range.end > sourceLength
        )
          return null;
        end = range.end;
      }
    }
    if (
      value.headingRanges.some(
        (h) => !value.keptRanges.some((r) => h.start >= r.start && h.end <= r.end),
      )
    )
      return null;
    return value;
  } catch {
    return null;
  }
}
