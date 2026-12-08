import {
  isRepresentedDate,
  isRepresentedDateTime,
  isMarkdownTagsProperty,
  type MarkdownFrontmatterProjection,
  type MarkdownBodyReference,
  type MarkdownInlineTagCandidate,
  type MarkdownManagedBlockProjection,
  type MarkdownMetadataEntry,
  type MarkdownProjectedValue,
  type MarkdownProjection,
  type MarkdownPropertyReference,
  type MarkdownSourceEnvelope,
  type MarkdownSourceRange,
} from '@/core/markdown';
import { isObsidianTagLabel, normalizeTag } from '@/core/tags/tag';
import { MARKDOWN_BODY_RANGE_RULE_VERSION, type MarkdownBodyRanges } from '@/core/markdown';
import { RangeSet, RangeValue } from '@codemirror/state';

import { parseMarkdownBody } from './markdown-body-references';
import type { LocatedReference } from './markdown-body-references';
import {
  detectMarkdownEol,
  detectMarkdownFrontmatter,
  type FrontmatterBounds,
} from './markdown-source-coordinates';
import {
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  type Document,
  type Node as YamlNode,
  type Scalar,
  type YAMLSeq,
  type YAMLMap,
} from 'yaml';

const BOM = '\uFEFF';
const MANAGED_START = '<!-- 1ku:attachments:start -->';
const MANAGED_END = '<!-- 1ku:attachments:end -->';

export interface MarkdownProjectionInternal {
  readonly publicProjection: MarkdownProjection;
  readonly yamlDocument: Document.Parsed | null;
  readonly yamlMap: YAMLMap | null;
  readonly frontmatterBounds: FrontmatterBounds;
  readonly codeProtectedRanges: readonly MarkdownSourceRange[];
  readonly htmlProtectedRanges: readonly MarkdownSourceRange[];
  readonly markdownParseOk: boolean;
  readonly managedBlockAppendSafe: boolean;
  readonly locatedReferences: readonly LocatedReference[];
  readonly propertyReferenceValues: readonly MarkdownPropertyReferenceValue[];
}

interface MarkdownPropertyReferenceValue {
  readonly propertyKey: string;
  readonly node: Scalar<string>;
  readonly list: YAMLSeq | null;
  readonly references: readonly LocatedReference[];
}

function hasUnsafeControlCharacters(source: string): boolean {
  for (let index = 0; index < source.length; index += 1) {
    const code = source.charCodeAt(index);
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      return true;
    }
  }
  return false;
}

export function createMarkdownSourceEnvelope(source: string): MarkdownSourceEnvelope {
  const hasBom = source.startsWith(BOM);
  return {
    originalSource: source,
    parserSource: hasBom ? source.slice(1) : source,
    hasBom,
    sourceOffsetBase: hasBom ? 1 : 0,
    firstEol: detectMarkdownEol(source),
    hasUnsafeControlCharacters: hasUnsafeControlCharacters(source),
  };
}

function yamlRange(
  node: { readonly range?: readonly [number, number, number?] | null } | null | undefined,
  bodyStartOriginal: number,
): MarkdownSourceRange | null {
  const range = node?.range;
  if (!range || !Number.isSafeInteger(range[0]) || !Number.isSafeInteger(range[1])) return null;
  return { start: bodyStartOriginal + range[0], end: bodyStartOriginal + range[1] };
}

function rawForYamlNode(node: YamlNode | null | undefined, yamlBody: string): string {
  const range = node?.range;
  return range ? yamlBody.slice(range[0], range[1]) : '';
}

function projectYamlValue(
  node: YamlNode | null | undefined,
  yamlBody: string,
  tagContext: boolean,
): MarkdownProjectedValue {
  const raw = rawForYamlNode(node, yamlBody);
  if (!node) return { kind: 'Null', raw };
  if (isScalar(node)) {
    if (node.tag || node.anchor) return { kind: 'Opaque', raw };
    const value = node.value;
    if (value === null) return { kind: 'Null', raw };
    if (typeof value === 'boolean') return { kind: 'Boolean', value, raw };
    if (typeof value === 'number') return { kind: 'Number', value, raw };
    if (typeof value === 'string') {
      if (tagContext && isObsidianTagLabel(value))
        return { kind: 'Tag', value, canonicalKey: normalizeTag(value), raw };
      if (isRepresentedDate(value)) return { kind: 'Date', value, raw };
      if (isRepresentedDateTime(value)) return { kind: 'DateTime', value, raw };
      return { kind: 'Text', value, raw };
    }
    return { kind: 'Opaque', raw };
  }
  if (isSeq(node)) {
    return {
      kind: 'List',
      items: node.items.map((item) =>
        projectYamlValue(item as YamlNode | null, yamlBody, tagContext),
      ),
      raw,
    };
  }
  return { kind: 'Opaque', raw };
}

function rootKind(
  document: Document.Parsed,
): 'MAP_BLOCK' | 'MAP_FLOW' | 'SEQUENCE' | 'SCALAR' | 'EMPTY' | 'UNKNOWN' {
  const contents = document.contents;
  if (contents === null) return 'EMPTY';
  if (isMap(contents)) return contents.flow ? 'MAP_FLOW' : 'MAP_BLOCK';
  if (isSeq(contents)) return 'SEQUENCE';
  if (isScalar(contents)) return 'SCALAR';
  return 'UNKNOWN';
}

function metadataEntries(
  document: Document.Parsed,
  yamlBody: string,
  bodyStartOriginal: number,
): readonly MarkdownMetadataEntry[] {
  if (!isMap(document.contents)) return [];
  return document.contents.items.map((pair) => {
    const key = isScalar(pair.key)
      ? String(pair.key.value ?? '')
      : rawForYamlNode(pair.key as YamlNode, yamlBody);
    return {
      key,
      keyRange: yamlRange(pair.key as YamlNode, bodyStartOriginal),
      valueRange: yamlRange(pair.value as YamlNode | null, bodyStartOriginal),
      value: projectYamlValue(pair.value as YamlNode | null, yamlBody, isMarkdownTagsProperty(key)),
    };
  });
}

const protectedValue = new (class extends RangeValue {})();
function indexMarkdownRanges(ranges: readonly MarkdownSourceRange[]): RangeSet<RangeValue> {
  return RangeSet.of(
    ranges.map(({ start, end }) => protectedValue.range(start, end)),
    true,
  );
}

function intersectsRange(ranges: RangeSet<RangeValue>, start: number, end: number): boolean {
  let found = false;
  ranges.between(start, end, (from, to) => {
    if (from < end && to > start) {
      found = true;
      return false;
    }
  });
  return found;
}

function isEscaped(source: string, offset: number): boolean {
  let slashCount = 0;
  for (let index = offset - 1; index >= 0 && source[index] === '\\'; index -= 1) slashCount += 1;
  return slashCount % 2 === 1;
}

function markerOffsets(
  source: string,
  marker: string,
  excludedRanges: RangeSet<RangeValue>,
): number[] {
  const offsets: number[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const found = source.indexOf(marker, cursor);
    if (found < 0) break;
    if (!intersectsRange(excludedRanges, found, found + 1)) offsets.push(found);
    cursor = found + marker.length;
  }
  return offsets;
}

function managedBlockProjection(
  source: string,
  excludedRanges: readonly MarkdownSourceRange[],
): MarkdownManagedBlockProjection {
  const index = indexMarkdownRanges(excludedRanges);
  const starts = markerOffsets(source, MANAGED_START, index);
  const ends = markerOffsets(source, MANAGED_END, index);
  if (starts.length === 0 && ends.length === 0) return { status: 'NO_BLOCK' };
  if (starts.length !== 1 || ends.length !== 1 || starts[0]! >= ends[0]!)
    return { status: 'INVALID' };
  const start = starts[0]!;
  const end = ends[0]!;
  return {
    status: 'VALID_ONE',
    blockRange: { start, end: end + MANAGED_END.length },
    contentRange: { start: start + MANAGED_START.length, end },
  };
}

function collectObsidianCommentRanges(
  source: string,
  excludedRanges: readonly MarkdownSourceRange[],
): { readonly ranges: MarkdownSourceRange[]; readonly hasUnclosed: boolean } {
  const ranges: MarkdownSourceRange[] = [];
  const excluded = indexMarkdownRanges(excludedRanges);
  let opening: number | null = null;
  let cursor = 0;
  while (cursor < source.length) {
    const marker = source.indexOf('%%', cursor);
    if (marker < 0) break;
    cursor = marker + 2;
    if (intersectsRange(excluded, marker, marker + 1) || isEscaped(source, marker)) continue;
    if (opening === null) opening = marker;
    else {
      ranges.push({ start: opening, end: marker + 2 });
      opening = null;
    }
  }
  if (opening !== null) ranges.push({ start: opening, end: source.length });
  return { ranges, hasUnclosed: opening !== null };
}

function isClosedHtml(raw: string): boolean {
  const html = raw.trim();
  if (html.startsWith('<!--')) return html.endsWith('-->');
  if (html.startsWith('<![CDATA[')) return html.endsWith(']]>');
  if (html.startsWith('<?')) return html.endsWith('?>');
  if (/^<![A-Z]/iu.test(html)) return html.endsWith('>');
  const opening = /^<([A-Z][\w:-]*)(?:\s|>|\/>)/iu.exec(html)?.[1];
  if (!opening) return html.endsWith('>');
  if (/^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/iu.test(opening))
    return html.endsWith('>');
  if (html.endsWith('/>')) return true;
  return new RegExp(`</${opening}\\s*>\\s*$`, 'iu').test(html);
}

function collectMarkdownRanges(
  envelope: MarkdownSourceEnvelope,
  bounds: FrontmatterBounds,
): {
  readonly references: readonly MarkdownBodyReference[];
  readonly locatedReferences: readonly LocatedReference[];
  readonly referencesIncomplete: boolean;
  readonly protectedRanges: MarkdownSourceRange[];
  readonly codeRanges: MarkdownSourceRange[];
  readonly htmlRanges: MarkdownSourceRange[];
  readonly obsidianCommentRanges: MarkdownSourceRange[];
  readonly nativeTags: MarkdownInlineTagCandidate[];
  readonly headingRanges: MarkdownSourceRange[];
  readonly hasUnclosedFencedCode: boolean;
  readonly hasUnsafeHtmlAtDocumentEnd: boolean;
  readonly hasUnclosedObsidianComment: boolean;
} {
  const body = parseMarkdownBody(
    envelope.parserSource,
    bounds.status === 'VALID' ? bounds.range!.end - envelope.sourceOffsetBase : 0,
  );
  const translated = (r: MarkdownSourceRange) => ({
    start: r.start + envelope.sourceOffsetBase,
    end: r.end + envelope.sourceOffsetBase,
  });
  const protectedRanges = body.protectedRanges.map(translated);
  const codeRanges = body.codeRanges.map(translated),
    htmlRanges = body.htmlRanges.map(translated);
  const hasUnclosedFencedCode = body.codeRanges.some((r) => !r.closed);
  const hasUnsafeHtmlAtDocumentEnd = htmlRanges.some(
    (range) =>
      range.end === envelope.originalSource.length &&
      !isClosedHtml(envelope.originalSource.slice(range.start, range.end)),
  );
  const comments = collectObsidianCommentRanges(envelope.originalSource, protectedRanges);
  const commentIndex = indexMarkdownRanges(comments.ranges);
  for (const range of comments.ranges) protectedRanges.push(range);
  const protectedIndex = indexMarkdownRanges(protectedRanges);
  const locatedReferences = body.references
    .filter(
      (reference) =>
        !intersectsRange(
          reference.syntax === 'HTML_WEB_URL' ? commentIndex : protectedIndex,
          reference.start + envelope.sourceOffsetBase,
          reference.end + envelope.sourceOffsetBase,
        ),
    )
    .map((reference) => ({
      ...reference,
      ...translated(reference),
      ...(reference.targetRange ? { targetRange: translated(reference.targetRange) } : {}),
      ...(reference.unlinkRanges ? { unlinkRanges: reference.unlinkRanges.map(translated) } : {}),
    }));
  return {
    locatedReferences,
    references: locatedReferences.map(
      ({
        start: _start,
        end: _end,
        targetRange: _targetRange,
        unlinkRanges: _unlinkRanges,
        ...reference
      }) => reference,
    ),
    referencesIncomplete: body.incomplete,
    nativeTags: body.nativeTags
      .filter(
        (tag) =>
          !intersectsRange(
            protectedIndex,
            tag.range.start + envelope.sourceOffsetBase,
            tag.range.end + envelope.sourceOffsetBase,
          ),
      )
      .map((tag) => ({ ...tag, range: translated(tag.range) })),
    headingRanges: body.headingRanges
      .map(translated)
      .filter((range) => !intersectsRange(commentIndex, range.start, range.start + 1)),
    protectedRanges,
    codeRanges,
    htmlRanges,
    obsidianCommentRanges: comments.ranges,
    hasUnclosedFencedCode,
    hasUnsafeHtmlAtDocumentEnd,
    hasUnclosedObsidianComment: comments.hasUnclosed,
  };
}

export function projectMarkdownFrontmatterInternal(source: string) {
  const envelope = createMarkdownSourceEnvelope(source);
  const bounds = detectMarkdownFrontmatter(envelope);
  let yamlDocument: Document.Parsed | null = null;
  let yamlMap: YAMLMap | null = null;
  let frontmatterProjection: MarkdownFrontmatterProjection;

  if (bounds.status === 'NONE') {
    frontmatterProjection = { status: 'NONE' };
  } else if (
    bounds.status === 'MALFORMED' ||
    bounds.bodyRange === null ||
    bounds.bodyStartParser === null ||
    bounds.bodyEndParser === null
  ) {
    frontmatterProjection = { status: 'MALFORMED', range: bounds.range };
  } else {
    const yamlBody = envelope.parserSource.slice(bounds.bodyStartParser, bounds.bodyEndParser);
    yamlDocument = parseDocument(yamlBody.replace(/\r(?!\n)/g, '\n'), {
      keepSourceTokens: true,
      uniqueKeys: false,
    });
    if (yamlDocument.errors.length > 0) {
      frontmatterProjection = { status: 'MALFORMED', range: bounds.range };
    } else {
      yamlMap = isMap(yamlDocument.contents) ? yamlDocument.contents : null;
      frontmatterProjection = {
        status: 'VALID',
        range: bounds.range!,
        bodyRange: bounds.bodyRange,
        rootKind: rootKind(yamlDocument),
        entries: metadataEntries(yamlDocument, yamlBody, bounds.bodyRange.start),
      };
    }
  }

  return {
    publicProjection: { envelope, frontmatter: frontmatterProjection },
    yamlDocument,
    yamlMap,
    frontmatterBounds: bounds,
  };
}

function collectPropertyReferenceValues(map: YAMLMap | null): MarkdownPropertyReferenceValue[] {
  const values: MarkdownPropertyReferenceValue[] = [];
  for (const { key, value } of map?.items ?? []) {
    if (!isScalar(key) || typeof key.value !== 'string' || !key.value.trim()) continue;
    const list = isSeq(value) ? value : null;
    for (const node of list ? list.items : [value]) {
      if (!isScalar(node) || typeof node.value !== 'string') continue;
      const references = parseMarkdownBody(node.value, 0).references;
      if (references.length)
        values.push({ propertyKey: key.value, node: node as Scalar<string>, list, references });
    }
  }
  return values;
}

export function projectMarkdownInternal(source: string): MarkdownProjectionInternal {
  const {
    publicProjection: { envelope, frontmatter: frontmatterProjection },
    yamlDocument,
    yamlMap,
    frontmatterBounds: bounds,
  } = projectMarkdownFrontmatterInternal(source);
  let protectedRanges: MarkdownSourceRange[] = [];
  let codeRanges: MarkdownSourceRange[] = [];
  let htmlRanges: MarkdownSourceRange[] = [];
  let inlineTags: MarkdownInlineTagCandidate[] = [];
  let bodyParserFailed = false;
  let references: readonly MarkdownBodyReference[] = [];
  let locatedReferences: readonly LocatedReference[] = [];
  let referencesIncomplete = false;
  let headingRanges: readonly MarkdownSourceRange[] = [];
  let managedBlockAppendSafe = frontmatterProjection.status !== 'MALFORMED';
  const managedExcludedRanges: MarkdownSourceRange[] = [];
  if (bounds.status !== 'MALFORMED')
    try {
      const ranges = collectMarkdownRanges(envelope, bounds);
      references = ranges.references;
      locatedReferences = ranges.locatedReferences;
      referencesIncomplete = ranges.referencesIncomplete;
      headingRanges = ranges.headingRanges;
      protectedRanges = ranges.protectedRanges;
      codeRanges = ranges.codeRanges;
      htmlRanges = ranges.htmlRanges;
      inlineTags = ranges.nativeTags;
      managedBlockAppendSafe &&=
        !ranges.hasUnclosedFencedCode &&
        !ranges.hasUnsafeHtmlAtDocumentEnd &&
        !ranges.hasUnclosedObsidianComment;
      for (const range of ranges.htmlRanges) {
        const raw = source.slice(range.start, range.end);
        if (raw !== MANAGED_START && raw !== MANAGED_END) managedExcludedRanges.push(range);
      }
      for (const range of ranges.obsidianCommentRanges) managedExcludedRanges.push(range);
    } catch {
      bodyParserFailed = true;
      managedBlockAppendSafe = false;
      protectedRanges =
        frontmatterProjection.status === 'VALID' ? [frontmatterProjection.range] : [];
      codeRanges = [];
      htmlRanges = [];
      inlineTags = [];
    }

  for (const range of codeRanges) managedExcludedRanges.push(range);
  if (bounds.range !== null) managedExcludedRanges.push(bounds.range);
  const managedAttachments = managedBlockProjection(source, managedExcludedRanges);
  const removed: MarkdownSourceRange[] = [];
  if (frontmatterProjection.status === 'VALID') removed.push(frontmatterProjection.range);
  if (managedAttachments.status === 'VALID_ONE') removed.push(managedAttachments.blockRange);
  removed.sort((a, b) => a.start - b.start || a.end - b.end);
  const keptRanges: MarkdownSourceRange[] = [];
  let cursor: number = envelope.sourceOffsetBase;
  for (const range of removed) {
    if (range.end <= cursor) continue;
    if (range.start < cursor) throw new Error('MARKDOWN_BODY_RANGE_OVERLAP');
    if (range.start > cursor) keptRanges.push({ start: cursor, end: range.start });
    cursor = range.end;
  }
  if (cursor < source.length) keptRanges.push({ start: cursor, end: source.length });
  const bodyRanges: MarkdownBodyRanges = {
    d02RuleVersion: MARKDOWN_BODY_RANGE_RULE_VERSION,
    keptRanges,
    headingRanges: headingRanges.filter((h) =>
      keptRanges.some((r) => h.start >= r.start && h.end <= r.end),
    ),
  };
  const propertyReferenceValues = collectPropertyReferenceValues(yamlMap);
  const propertyReferences: MarkdownPropertyReference[] = propertyReferenceValues.flatMap(
    ({ propertyKey, references: valueReferences }) =>
      valueReferences.map(({ syntax, isEmbed, target, label, raw }) => ({
        propertyKey,
        syntax,
        isEmbed,
        target,
        label,
        raw,
      })),
  );
  const markdownParseOk = bounds.status !== 'MALFORMED' && !bodyParserFailed;
  const publicProjection: MarkdownProjection = {
    envelope,
    frontmatter: frontmatterProjection,
    protectedRanges,
    inlineTags,
    managedAttachments,
    facts: {
      version: 1,
      propertiesCoverage:
        frontmatterProjection.status === 'MALFORMED' ||
        (frontmatterProjection.status === 'VALID' &&
          !['MAP_BLOCK', 'MAP_FLOW', 'EMPTY'].includes(frontmatterProjection.rootKind))
          ? 'FAILED'
          : 'COMPLETE',
      referencesCoverage: !markdownParseOk
        ? 'FAILED'
        : referencesIncomplete
          ? 'PARTIAL'
          : 'COMPLETE',
      references,
      propertyReferences,
      // An unclosed frontmatter block freezes semantic facts while retaining searchable text.
      ...(bodyParserFailed ? {} : { bodyRanges }),
    },
  };
  return {
    publicProjection,
    yamlDocument,
    yamlMap,
    frontmatterBounds: bounds,
    codeProtectedRanges: codeRanges,
    htmlProtectedRanges: htmlRanges,
    markdownParseOk,
    managedBlockAppendSafe,
    locatedReferences,
    propertyReferenceValues,
  };
}

/**
 * @hard-rule D02 read/projection Owner.
 * Owns the one provider-backed parse, source-range translation, metadata/body-reference facts and coverage, protected regions, tags, and Managed Block location.
 * Does not own file I/O or semantic publication. Consumers must not bypass this path with a second parser or normalized source copy.
 */
export function projectMarkdown(source: string): MarkdownProjection {
  return projectMarkdownInternal(source).publicProjection;
}

/** Metadata-only consumers share the same YAML parse without constructing a body AST. */
export function projectMarkdownFrontmatter(source: string): MarkdownFrontmatterProjection {
  return projectMarkdownFrontmatterInternal(source).publicProjection.frontmatter;
}

/** Typed tag membership from the canonical YAML projection; unsafe shapes remain errors. */
export function readMarkdownFrontmatterTags(source: string): readonly string[] {
  const frontmatter = projectMarkdownFrontmatter(source);
  if (frontmatter.status === 'MALFORMED') throw new Error('MALFORMED_FRONTMATTER');
  if (frontmatter.status === 'NONE') return [];
  if (!['MAP_BLOCK', 'MAP_FLOW', 'EMPTY'].includes(frontmatter.rootKind))
    throw new Error('UNSAFE_YAML_ROOT');
  const entries = frontmatter.entries.filter((entry) => isMarkdownTagsProperty(entry.key));
  if (entries.length > 1) throw new Error('UNSAFE_YAML_SHAPE');
  const value = entries[0]?.value;
  if (!value || value.kind === 'Null') return [];
  const values = value.kind === 'List' ? value.items : [value];
  return values.flatMap((item) => {
    if (item.kind === 'Null') return [];
    if (item.kind !== 'Tag') throw new Error('UNSAFE_YAML_SHAPE');
    return [item.value];
  });
}

export const D02_MANAGED_ATTACHMENTS_START = MANAGED_START;
export const D02_MANAGED_ATTACHMENTS_END = MANAGED_END;
