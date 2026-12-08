/** D02 frontmatter analysis over the canonical parser; never publishes source or scans a Vault. */
import { isScalar, visit, stringify, CST } from 'yaml';
import { projectMarkdownFrontmatterInternal } from './markdown-projection';
import type { MarkdownMetadataEntry, MarkdownSourceRange } from '@/core/markdown';

export interface MarkdownPropertiesAnalysis {
  readonly status: 'NONE' | 'VALID' | 'UNCLOSED' | 'UNREADABLE' | 'REPAIRED';
  readonly original: string | null;
  readonly range: MarkdownSourceRange | null;
  readonly issues: readonly { code: string; line: number }[];
  readonly duplicates: boolean;
  readonly entries: readonly MarkdownMetadataEntry[];
  readonly replacement?: string;
}
/** Host-only fallback is a read projection, never a document serialization for publication. */
export function projectHostProperties(value: unknown) {
  return analyzeMarkdownProperties('---\n' + stringify(value, { lineWidth: 0 }) + '---', false)
    .entries;
}
export function analyzeMarkdownProperties(
  source: string,
  repair = true,
): MarkdownPropertiesAnalysis {
  const parsed = projectMarkdownFrontmatterInternal(source);
  const bounds = parsed.frontmatterBounds;
  const projection = parsed.publicProjection.frontmatter;
  const range = bounds.status === 'VALID' ? bounds.range : null;
  const original = range ? source.slice(range.start, range.end) : null;
  const issues: { code: string; line: number }[] = (parsed.yamlDocument?.errors ?? []).map(
    (error) => ({
      code: error.code,
      line: error.linePos?.[0]
        ? error.linePos[0].line + 1
        : source.slice(0, (bounds.bodyStartParser ?? 0) + error.pos[0]).split(/\r\n|\r|\n/u).length,
    }),
  );
  const valid =
    projection.status === 'VALID' &&
    ['MAP_BLOCK', 'MAP_FLOW', 'EMPTY'].includes(projection.rootKind);
  const keys = new Set<string>();
  let duplicates = false;
  for (const pair of parsed.yamlMap?.items ?? []) {
    if (!isScalar(pair.key)) continue;
    const key = String(pair.key.value);
    duplicates ||= keys.has(key);
    keys.add(key);
  }
  const base = {
    original,
    range,
    issues,
    duplicates,
    entries:
      projection.status === 'VALID'
        ? [...new Map(projection.entries.map((entry) => [entry.key, entry])).values()]
        : [],
  };
  if (bounds.status === 'NONE') return { ...base, status: 'NONE' as const };
  if (bounds.status === 'MALFORMED') return { ...base, status: 'UNCLOSED' as const };
  if (valid) return { ...base, status: 'VALID' as const };
  if (!issues.length) issues.push({ code: 'UNSAFE_YAML_ROOT', line: 2 });
  // Large valid blocks still parse normally; this limit only fences speculative repairs.
  if (!repair || !original || original.length > 65536 || duplicates)
    return { ...base, status: 'UNREADABLE' as const };
  const yamlStart = bounds.bodyStartParser!;
  const yamlEnd = bounds.bodyEndParser!;
  const yaml = parsed.publicProjection.envelope.parserSource.slice(yamlStart, yamlEnd);
  const protectedRanges: number[][] = [];
  if (parsed.yamlDocument)
    visit(parsed.yamlDocument, {
      Scalar(_key, node) {
        if (node.range && node.type !== 'PLAIN') protectedRanges.push([...node.range]);
      },
    });
  const sourceToken = parsed.yamlDocument?.contents?.srcToken;
  if (sourceToken)
    CST.visit({ start: [], value: sourceToken }, (item) => {
      for (const token of [item.key, item.value]) {
        if (
          token &&
          ['block-scalar', 'single-quoted-scalar', 'double-quoted-scalar'].includes(token.type)
        )
          protectedRanges.push([token.offset, token.offset + CST.stringify(token).length]);
      }
    });
  protectedRanges.sort((a, b) => a[0]! - b[0]!);
  let protectedIndex = 0;
  let offset = 0;
  let changed = false;
  const candidate = yaml.replace(
    /([^\r\n]*)(\r\n|\r|\n|$)/gu,
    (_match, line: string, eol: string) => {
      const start = offset;
      offset += line.length + eol.length;
      while (
        protectedIndex < protectedRanges.length &&
        protectedRanges[protectedIndex]![1]! <= start
      )
        protectedIndex++;
      const protectedRange = protectedRanges[protectedIndex];
      if (!line || (protectedRange && start >= protectedRange[0]! && start < protectedRange[1]!))
        return line + eol;
      const sequence = /^([ \u00a0\u3000]*)(-)([ \u00a0\u3000]+)(.*)$/u.exec(line);
      if (sequence && !line.includes('\t')) {
        const next =
          sequence[1]!.replace(/[\u00a0\u3000]/gu, ' ') +
          '-' +
          sequence[3]!.replace(/[\u00a0\u3000]/gu, ' ') +
          sequence[4];
        changed ||= next !== line;
        return next + eol;
      }
      // Only a simple mapping separator is eligible. Quotes, flow nodes, comments and tabs stay literal.
      const match =
        /^([ \u00a0\u3000]*)([^\s'"[\]{}:#|>][^'"[\]{}:#|>]*?)([:\uff1a])([ \u00a0\u3000]*)(.*)$/u.exec(
          line,
        );
      if (!match || line.includes('\t')) return line + eol;
      const [, indent, key, colon, gap, value] = match;
      if (colon === ':' && !gap) return line + eol;
      const next =
        indent!.replace(/[\u00a0\u3000]/gu, ' ') +
        key +
        ':' +
        (gap!.replace(/[\u00a0\u3000]/gu, ' ') || ' ') +
        value;
      changed ||= next !== line;
      return next + eol;
    },
  );
  if (!changed) return { ...base, status: 'UNREADABLE' as const };
  const envelope = parsed.publicProjection.envelope;
  const corrected =
    source.slice(0, yamlStart + envelope.sourceOffsetBase) +
    candidate +
    source.slice(yamlEnd + envelope.sourceOffsetBase);
  const checked = analyzeMarkdownProperties(corrected, false);
  if (checked.status !== 'VALID' || checked.duplicates)
    return { ...base, status: 'UNREADABLE' as const };
  return {
    ...base,
    entries: checked.entries,
    status: 'REPAIRED' as const,
    replacement: checked.original!,
  };
}
