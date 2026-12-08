import type {
  MarkdownScalarSemanticValue,
  MarkdownSemanticOperation,
  MarkdownSemanticResult,
  MarkdownSemanticValue,
  MarkdownSourceRange,
} from '@/core/markdown';
import { isMarkdownBodyWebReference, isMarkdownTagsProperty } from '@/core/markdown';
import { isObsidianTagLabel, normalizeTag } from '@/core/tags/tag';
import { detectMarkdownEol } from './markdown-source-coordinates';
import {
  Document,
  Pair,
  Scalar,
  YAMLMap,
  isMap,
  isScalar,
  isSeq,
  stringify,
  type Node as YamlNode,
  type Pair as YamlPair,
  type YAMLSeq,
} from 'yaml';
import {
  D02_MANAGED_ATTACHMENTS_END,
  D02_MANAGED_ATTACHMENTS_START,
  projectMarkdownInternal,
  projectMarkdownFrontmatterInternal,
  createMarkdownSourceEnvelope,
} from './markdown-projection';
import { analyzeMarkdownProperties } from './markdown-properties-analysis';
import { ChangeSet, Text } from '@codemirror/state';

interface Replacement {
  readonly range: MarkdownSourceRange;
  readonly text: string;
  readonly expected: string;
}

function rejected(
  reason: Extract<MarkdownSemanticResult, { status: 'REJECTED' }>['reason'],
  detail?: string,
): MarkdownSemanticResult {
  return detail === undefined
    ? { status: 'REJECTED', reason }
    : { status: 'REJECTED', reason, detail };
}

function currentEol(source: string, preferred: '\n' | '\r\n' | '\r' | null): '\n' | '\r\n' | '\r' {
  return preferred ?? detectMarkdownEol(source) ?? '\n';
}

function rangeValid(range: MarkdownSourceRange, source: string): boolean {
  return (
    Number.isSafeInteger(range.start) &&
    Number.isSafeInteger(range.end) &&
    range.start >= 0 &&
    range.end >= range.start &&
    range.end <= source.length
  );
}

function applyReplacements(
  source: string,
  replacements: readonly Replacement[],
): MarkdownSemanticResult {
  if (replacements.length === 0) return { status: 'NO_CHANGE' };
  const ordered = replacements.toSorted(
    (left, right) => right.range.start - left.range.start || right.range.end - left.range.end,
  );
  let previousStart = source.length + 1;
  for (const replacement of ordered) {
    if (!rangeValid(replacement.range, source)) return rejected('PROVIDER_POSITION_INVALID');
    if (replacement.range.end > previousStart)
      return rejected('INVALID_OPERATION', 'overlapping replacement ranges');
    if (source.slice(replacement.range.start, replacement.range.end) !== replacement.expected) {
      return rejected('STALE_CURRENT_SOURCE');
    }
    previousStart = replacement.range.start;
  }
  const pieces: string[] = [];
  let cursor = 0;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const replacement = ordered[i]!;
    pieces.push(source.slice(cursor, replacement.range.start), replacement.text);
    cursor = replacement.range.end;
  }
  pieces.push(source.slice(cursor));
  const next = pieces.join('');
  return next === source ? { status: 'NO_CHANGE' } : { status: 'APPLIED', nextSource: next };
}

function yamlBodyStart(
  parsed: ReturnType<typeof projectMarkdownFrontmatterInternal>,
): number | null {
  return parsed.publicProjection.frontmatter.status === 'VALID'
    ? parsed.publicProjection.frontmatter.bodyRange.start
    : null;
}

function originalIndent(source: string, offset: number): string {
  const lineStart =
    Math.max(source.lastIndexOf('\n', offset - 1), source.lastIndexOf('\r', offset - 1)) + 1;
  const prefix = source.slice(lineStart, offset);
  return /^[ \t]*$/u.test(prefix) ? prefix : '';
}

function withEolAndIndent(fragment: string, eol: string, indent: string): string {
  const normalized = fragment.replace(/\r\n|\r|\n/gu, '\n').replace(/\n$/u, '');
  return normalized.replace(/\n/gu, `${eol}${indent}`);
}

function createValueNode(value: MarkdownSemanticValue): YamlNode {
  const doc = new Document();
  return doc.createNode(value as any) as YamlNode;
}

function serializeValue(
  value: MarkdownSemanticValue,
  originalNode: YamlNode | null,
  source: string,
  range: MarkdownSourceRange,
  eol: string,
  forceFlowSequence = false,
): string | null {
  let node = createValueNode(value);
  const multiline = typeof value === 'string' && /[\r\n]/u.test(value);
  const wasBlock =
    isScalar(originalNode) &&
    (originalNode.type === Scalar.BLOCK_LITERAL || originalNode.type === Scalar.BLOCK_FOLDED);
  if (originalNode && ((originalNode as any).tag || (originalNode as any).anchor)) return null;
  if (originalNode && !isScalar(originalNode) && !isSeq(originalNode)) return null;
  if (isScalar(originalNode) && isScalar(node) && typeof value === 'string') {
    const type = originalNode.type;
    if (
      type === Scalar.PLAIN ||
      type === Scalar.QUOTE_SINGLE ||
      type === Scalar.QUOTE_DOUBLE ||
      type === Scalar.BLOCK_LITERAL ||
      type === Scalar.BLOCK_FOLDED
    )
      node.type = type;
  }
  // Root block scalars lack a property's indentation; let YAML escape multiline fragments inline.
  if ((multiline || wasBlock) && typeof value === 'string' && isScalar(node))
    node.type = Scalar.QUOTE_DOUBLE;
  if (isSeq(originalNode) && isSeq(node) && typeof originalNode.flow === 'boolean')
    node.flow = originalNode.flow;
  if (forceFlowSequence && isSeq(node)) node.flow = true;
  if (
    (isMap(node) || isSeq(node)) &&
    !isMap(originalNode) &&
    !isSeq(originalNode) &&
    originalNode !== null
  )
    return null;
  const indent = originalIndent(source, range.start);
  const fragment = withEolAndIndent(
    stringify(node, { lineWidth: 0, doubleQuotedAsJSON: multiline }).trimEnd(),
    eol,
    indent,
  );
  // Implicit nulls have an empty range between the colon and any comment.
  const empty = range.start === range.end;
  const prefix = empty && source[range.start - 1] === ':' ? ' ' : '';
  const suffix = empty && source[range.end] === '#' ? ' ' : '';
  // Block scalar and sequence ranges can own the line break before the next property.
  return (
    prefix +
    fragment +
    suffix +
    ((wasBlock || isSeq(originalNode)) && /[\r\n]/u.test(source[range.end - 1] ?? '') ? eol : '')
  );
}

type KeyPathLookup =
  | { readonly status: 'FOUND'; readonly pair: YamlPair }
  | { readonly status: 'MISSING' }
  | { readonly status: 'AMBIGUOUS' };

function keyPathPair(document: Document.Parsed, path: readonly string[]): KeyPathLookup {
  if (path.length === 0) return { status: 'MISSING' };
  let current: any = document.contents;
  for (let index = 0; index < path.length; index += 1) {
    if (!isMap(current)) return { status: 'MISSING' };
    const segment = path[index]!;
    const matches = current.items.filter(
      (item: any) => isScalar(item.key) && String(item.key.value ?? '') === segment,
    ) as YamlPair[];
    if (matches.length > 1) return { status: 'AMBIGUOUS' };
    const pair = matches[0];
    if (!pair) return { status: 'MISSING' };
    if (index === path.length - 1) return { status: 'FOUND', pair };
    current = pair.value;
  }
  return { status: 'MISSING' };
}

function nodeRange(node: any, bodyStart: number): MarkdownSourceRange | null {
  const range = node?.range;
  return Array.isArray(range) && Number.isSafeInteger(range[0]) && Number.isSafeInteger(range[1])
    ? { start: bodyStart + range[0], end: bodyStart + range[1] }
    : null;
}

function serializedEntry(key: string, value: MarkdownSemanticValue, eol: string): string {
  return stringify({ [key]: value }, { lineWidth: 0 })
    .replace(/\r\n|\r|\n/gu, '\n')
    .replace(/\n$/u, '')
    .replace(/\n/gu, eol);
}

function serializedFlowPair(key: string, value: MarkdownSemanticValue): string {
  const map = new YAMLMap();
  map.flow = true;
  map.items = [new Pair(new Scalar(key), createValueNode(value))];
  const rendered = stringify(map, { lineWidth: 0 }).trim();
  if (!rendered.startsWith('{') || !rendered.endsWith('}'))
    throw new Error('D02_FLOW_PAIR_SERIALIZATION_INVALID');
  return rendered.slice(1, -1).trim();
}

function frontmatterValue(
  key: string | undefined,
  value: MarkdownSemanticValue,
): MarkdownSemanticValue | undefined {
  if (key !== 'tags') return value;
  const tags: readonly MarkdownScalarSemanticValue[] = Array.isArray(value) ? value : [value];
  return tags.every((tag) => typeof tag === 'string' && isObsidianTagLabel(tag)) ? tags : undefined;
}

function insertFrontmatterValues(
  source: string,
  parsed: ReturnType<typeof projectMarkdownFrontmatterInternal>,
  entries: Extract<MarkdownSemanticOperation, { type: 'ADD_FRONTMATTER_VALUES' }>['entries'],
): MarkdownSemanticResult {
  if (!entries.length) return { status: 'NO_CHANGE' };
  const projection = parsed.publicProjection.frontmatter;
  const eol = currentEol(source, parsed.frontmatterBounds.eol);
  if (projection.status === 'NONE') {
    const start = source.startsWith('\uFEFF') ? 1 : 0;
    const body = entries.map(({ key, value }) => serializedEntry(key, value, eol)).join(eol);
    return {
      status: 'APPLIED',
      nextSource: `${source.slice(0, start)}---${eol}${body}${eol}---${eol}${source.slice(start)}`,
    };
  }
  if (
    projection.status !== 'VALID' ||
    !['MAP_BLOCK', 'MAP_FLOW', 'EMPTY'].includes(projection.rootKind)
  )
    return rejected('UNSAFE_YAML_ROOT');
  if (projection.rootKind !== 'EMPTY' && !parsed.yamlMap) return rejected('UNSAFE_YAML_ROOT');
  if (projection.rootKind === 'MAP_FLOW') {
    const mapRange = nodeRange(parsed.yamlMap, yamlBodyStart(parsed)!);
    if (!mapRange) return rejected('PROVIDER_POSITION_INVALID');
    const beforeClose = mapRange.end - 1;
    if (source[beforeClose] !== '}') return rejected('PROVIDER_POSITION_INVALID');
    const text = entries.map(({ key, value }) => serializedFlowPair(key, value)).join(', ');
    const token = parsed.yamlMap!.srcToken;
    const tail = token?.type === 'flow-collection' ? token.items.at(-1) : undefined;
    const separated = tail?.key === undefined && tail?.start.some((part) => part.type === 'comma');
    return applyReplacements(source, [
      {
        range: { start: beforeClose, end: beforeClose },
        expected: '',
        text: `${parsed.yamlMap!.items.length && !separated ? ', ' : ''}${text}`,
      },
    ]);
  }
  const bodyRange = projection.bodyRange;
  const before = source.slice(bodyRange.start, bodyRange.end);
  const prefix = before.length && !before.endsWith('\n') && !before.endsWith('\r') ? eol : '';
  const text = entries.map(({ key, value }) => serializedEntry(key, value, eol)).join(eol);
  return applyReplacements(source, [
    {
      range: { start: bodyRange.end, end: bodyRange.end },
      expected: '',
      text: `${prefix}${text}${eol}`,
    },
  ]);
}

function setFrontmatterValue(
  source: string,
  operation: Extract<MarkdownSemanticOperation, { type: 'SET_FRONTMATTER_VALUE' }>,
  parsed = projectMarkdownFrontmatterInternal(source),
): MarkdownSemanticResult {
  if (parsed.publicProjection.frontmatter.status === 'MALFORMED')
    return rejected('MALFORMED_FRONTMATTER');
  if (parsed.publicProjection.frontmatter.status !== 'VALID' || !parsed.yamlDocument)
    return rejected('TARGET_NOT_FOUND');
  const bodyStart = yamlBodyStart(parsed)!;
  const lookup = keyPathPair(parsed.yamlDocument, operation.path);
  const eol = currentEol(source, parsed.frontmatterBounds.eol);
  const writesTags = operation.path.length === 1 && isMarkdownTagsProperty(operation.path[0]!);
  if (writesTags && yamlTagPairs(parsed.yamlDocument).length > 1)
    return rejected('UNSAFE_YAML_SHAPE');
  const value = frontmatterValue(writesTags ? 'tags' : undefined, operation.value);
  if (value === undefined) return rejected('INVALID_OPERATION');
  if (lookup.status === 'AMBIGUOUS') return rejected('UNSAFE_YAML_SHAPE');
  if (lookup.status === 'FOUND') {
    const pair = lookup.pair;
    const range = nodeRange(pair.value, bodyStart);
    if (!range || !pair.value) return rejected('UNSAFE_YAML_SHAPE');
    const migrateScalarTags = writesTags && isScalar(pair.value);
    const replacement = serializeValue(
      value,
      migrateScalarTags ? null : (pair.value as YamlNode),
      source,
      range,
      eol,
      migrateScalarTags,
    );
    if (replacement === null) return rejected('UNSAFE_YAML_SHAPE');
    return applyReplacements(source, [
      { range, text: replacement, expected: source.slice(range.start, range.end) },
    ]);
  }
  if (operation.path.length !== 1) return rejected('TARGET_NOT_FOUND');
  return insertFrontmatterValues(source, parsed, [{ key: operation.path[0], value }]);
}

function addFrontmatterValues(
  source: string,
  entries: Extract<MarkdownSemanticOperation, { type: 'ADD_FRONTMATTER_VALUES' }>['entries'],
): MarkdownSemanticResult {
  const parsed = projectMarkdownFrontmatterInternal(source);
  if (parsed.publicProjection.frontmatter.status === 'MALFORMED')
    return rejected('MALFORMED_FRONTMATTER');
  if (!entries.length) return { status: 'NO_CHANGE' };
  if (
    entries.some(({ key }) => !key.trim()) ||
    new Set(entries.map(({ key }) => key)).size !== entries.length
  )
    return rejected('INVALID_OPERATION');
  const missing: { key: string; value: MarkdownSemanticValue }[] = [];
  for (const { key, value } of entries) {
    if (parsed.publicProjection.frontmatter.status !== 'NONE' && !parsed.yamlDocument)
      return rejected('UNSAFE_YAML_ROOT');
    const lookup = parsed.yamlDocument
      ? keyPathPair(parsed.yamlDocument, [key])
      : { status: 'MISSING' };
    if (lookup.status === 'AMBIGUOUS') return rejected('UNSAFE_YAML_SHAPE');
    if (lookup.status === 'FOUND') continue;
    const prepared = frontmatterValue(key, value);
    if (prepared === undefined) return rejected('INVALID_OPERATION');
    missing.push({ key, value: prepared });
  }
  return insertFrontmatterValues(source, parsed, missing);
}

function reorderFrontmatterKeys(source: string, keys: readonly string[]): MarkdownSemanticResult {
  const parsed = projectMarkdownFrontmatterInternal(source);
  if (parsed.publicProjection.frontmatter.status === 'MALFORMED')
    return rejected('MALFORMED_FRONTMATTER');
  if (!parsed.yamlMap || parsed.publicProjection.frontmatter.status !== 'VALID')
    return rejected('TARGET_NOT_FOUND');
  // Flow maps have separator-owned trivia; never normalize them to implement a visual reorder.
  if (parsed.yamlMap.flow) return rejected('UNSAFE_YAML_SHAPE');
  const base = yamlBodyStart(parsed)!;
  const blocks = parsed.yamlMap.items.map((pair) => {
    const key = isScalar(pair.key) ? String(pair.key.value ?? '') : null;
    const startTokens = (pair as any).srcToken?.start ?? [];
    const start = startTokens[0]?.offset ?? (pair.key as any)?.range?.[0];
    return { key, start: base + start };
  });
  const names = blocks.map(({ key }) => key);
  if (
    names.some((key) => key === null) ||
    new Set(names).size !== names.length ||
    new Set(keys).size !== keys.length ||
    keys.some((key) => !names.includes(key)) ||
    blocks.some(({ start }) => !Number.isSafeInteger(start))
  )
    return rejected('UNSAFE_YAML_SHAPE');
  const end = parsed.publicProjection.frontmatter.bodyRange.end;
  const pieces = new Map(
    blocks.map((block, index) => [
      block.key!,
      source.slice(block.start, blocks[index + 1]?.start ?? end),
    ]),
  );
  const requested = new Set(keys);
  let index = 0;
  const ordered = names.map((key) => (requested.has(key!) ? keys[index++]! : key!));
  const eol = currentEol(source, parsed.frontmatterBounds.eol);
  const text = ordered
    .map((key, i) => {
      const piece = pieces.get(key)!;
      return i < ordered.length - 1 && !/[\r\n]$/u.test(piece) ? piece + eol : piece;
    })
    .join('');
  if (!blocks.length) return { status: 'NO_CHANGE' };
  const range = { start: blocks[0]!.start, end };
  return applyReplacements(source, [
    { range, text, expected: source.slice(range.start, range.end) },
  ]);
}

function pairHasComments(pair: any): boolean {
  if (
    pair?.key?.commentBefore ||
    pair?.key?.comment ||
    pair?.value?.commentBefore ||
    pair?.value?.comment
  )
    return true;
  const token = pair?.srcToken;
  const nodes = [...(token?.start ?? []), ...(token?.sep ?? []), ...(token?.value?.end ?? [])];
  return nodes.some((item: any) => item?.type === 'comment');
}

function removeTopLevelPair(
  source: string,
  parsed: ReturnType<typeof projectMarkdownFrontmatterInternal>,
  pair: YamlPair,
): MarkdownSemanticResult {
  if (pairHasComments(pair)) return rejected('UNSAFE_YAML_SHAPE');
  const bodyStart = yamlBodyStart(parsed)!;
  const keyRange = nodeRange(pair.key, bodyStart);
  const valueRange = nodeRange(pair.value, bodyStart);
  if (!keyRange || !valueRange || !parsed.yamlMap) return rejected('PROVIDER_POSITION_INVALID');
  if (parsed.yamlMap.flow) {
    const token: any = (pair as any).srcToken;
    const startTokens = token?.start ?? [];
    const comma = startTokens.find((item: any) => item?.type === 'comma');
    let start = keyRange.start;
    let end = valueRange.end;
    if (comma && Number.isSafeInteger(comma.offset)) {
      start = bodyStart + comma.offset;
    } else {
      const mapItems = parsed.yamlMap.items;
      const index = mapItems.indexOf(pair as any);
      const next: any = mapItems[index + 1];
      const nextComma = next?.srcToken?.start?.find((item: any) => item?.type === 'comma');
      if (nextComma && Number.isSafeInteger(nextComma.offset))
        end = bodyStart + nextComma.offset + 1;
    }
    return applyReplacements(source, [
      { range: { start, end }, text: '', expected: source.slice(start, end) },
    ]);
  }
  const rawRange = (pair.value as any)?.range as readonly [number, number, number?] | undefined;
  const localEnd = rawRange?.[2] ?? rawRange?.[1];
  if (!Number.isSafeInteger(localEnd)) return rejected('PROVIDER_POSITION_INVALID');
  const range = { start: keyRange.start, end: bodyStart + localEnd! };
  return applyReplacements(source, [
    { range, text: '', expected: source.slice(range.start, range.end) },
  ]);
}

function removeFrontmatterValue(
  source: string,
  operation: Extract<MarkdownSemanticOperation, { type: 'REMOVE_FRONTMATTER_VALUE' }>,
): MarkdownSemanticResult {
  const parsed = projectMarkdownFrontmatterInternal(source);
  if (parsed.publicProjection.frontmatter.status === 'MALFORMED')
    return rejected('MALFORMED_FRONTMATTER');
  if (parsed.publicProjection.frontmatter.status !== 'VALID' || !parsed.yamlDocument)
    return rejected('TARGET_NOT_FOUND');
  const lookup = keyPathPair(parsed.yamlDocument, operation.path);
  if (lookup.status === 'AMBIGUOUS') return rejected('UNSAFE_YAML_SHAPE');
  if (lookup.status === 'MISSING') return { status: 'NO_CHANGE' };
  if (operation.path.length !== 1 || !parsed.yamlMap) return rejected('UNSAFE_YAML_SHAPE');
  return removeTopLevelPair(source, parsed, lookup.pair);
}

function yamlTagPairs(document: Document.Parsed | null): YamlPair[] {
  return isMap(document?.contents)
    ? document.contents.items.filter(
        (item) => isScalar(item.key) && isMarkdownTagsProperty(String(item.key.value ?? '')),
      )
    : [];
}

function yamlTagItemReplacements(
  source: string,
  parsed: ReturnType<typeof projectMarkdownFrontmatterInternal>,
  fromCanonical: string,
  to: string,
): Replacement[] | null {
  if (!parsed.yamlDocument || parsed.publicProjection.frontmatter.status !== 'VALID') return [];
  const tagPairs = yamlTagPairs(parsed.yamlDocument);
  if (tagPairs.length > 1) return null;
  const pair = tagPairs[0] as YamlPair | undefined;
  if (!pair?.value) return [];
  if (!isScalar(pair.value) && !isSeq(pair.value)) return null;
  const bodyStart = yamlBodyStart(parsed)!;
  const nodes: YamlNode[] = isSeq(pair.value)
    ? pair.value.items.filter((item): item is YamlNode => item !== null)
    : [pair.value as YamlNode];
  const output: Replacement[] = [];
  for (const node of nodes) {
    if (
      !isScalar(node) ||
      typeof node.value !== 'string' ||
      !isObsidianTagLabel(node.value) ||
      normalizeTag(node.value) !== fromCanonical
    )
      continue;
    const range = nodeRange(node, bodyStart);
    if (!range) return null;
    const migrateScalarTags = isScalar(pair.value);
    const replacement = serializeValue(
      migrateScalarTags ? [to] : to,
      migrateScalarTags ? null : node,
      source,
      range,
      currentEol(source, parsed.frontmatterBounds.eol),
      migrateScalarTags,
    );
    if (replacement === null) return null;
    output.push({ range, text: replacement, expected: source.slice(range.start, range.end) });
  }
  return output;
}

function renameTag(
  source: string,
  operation: Extract<MarkdownSemanticOperation, { type: 'RENAME_TAG' | 'RENAME_FRONTMATTER_TAG' }>,
): MarkdownSemanticResult {
  const parsed =
    operation.type === 'RENAME_TAG'
      ? projectMarkdownInternal(source)
      : projectMarkdownFrontmatterInternal(source);
  if (parsed.publicProjection.frontmatter.status === 'MALFORMED')
    return rejected('MALFORMED_FRONTMATTER');
  if ('markdownParseOk' in parsed && !parsed.markdownParseOk)
    return rejected('PROVIDER_POSITION_INVALID');
  const fromCanonical = normalizeTag(operation.from);
  const toCanonical = normalizeTag(operation.to);
  const toLabel = operation.to.replace(/^#+/u, '');
  if (!fromCanonical || !toCanonical || !isObsidianTagLabel(toLabel))
    return rejected('INVALID_OPERATION');
  const yamlReplacements = yamlTagItemReplacements(source, parsed, fromCanonical, toLabel);
  if (yamlReplacements === null) return rejected('UNSAFE_YAML_SHAPE');
  const bodyReplacements: Replacement[] = (
    'inlineTags' in parsed.publicProjection ? parsed.publicProjection.inlineTags : []
  )
    .filter((candidate) => candidate.canonicalKey === fromCanonical)
    .map((candidate) => ({
      range: candidate.range,
      text: `#${toLabel}`,
      expected: source.slice(candidate.range.start, candidate.range.end),
    }));
  if (fromCanonical !== toCanonical && yamlReplacements.length) {
    const existing = yamlTagItemReplacements(source, parsed, toCanonical, toLabel);
    if (existing === null) return rejected('UNSAFE_YAML_SHAPE');
    if (existing.length) {
      const body = applyReplacements(source, bodyReplacements);
      if (body.status === 'REJECTED') return body;
      return setFrontmatterTags(
        body.status === 'APPLIED' ? body.nextSource : source,
        [{ name: operation.from, present: false }],
        undefined,
        parsed,
      );
    }
  }
  return applyReplacements(source, [...yamlReplacements, ...bodyReplacements]);
}

function setFrontmatterTags(
  source: string,
  changes: Extract<MarkdownSemanticOperation, { type: 'SET_FRONTMATTER_TAGS' }>['changes'],
  primaryTags?: readonly string[],
  parsedInput?: ReturnType<typeof projectMarkdownFrontmatterInternal>,
): MarkdownSemanticResult {
  if (!changes.length) return { status: 'NO_CHANGE' };
  if (
    changes.some((change) => !isObsidianTagLabel(change.name)) ||
    (primaryTags && !primaryTags.every(isObsidianTagLabel))
  )
    return rejected('INVALID_OPERATION');
  const parsed = parsedInput ?? projectMarkdownFrontmatterInternal(source);
  const frontmatter = parsed.publicProjection.frontmatter;
  if (frontmatter.status === 'MALFORMED') return rejected('MALFORMED_FRONTMATTER');
  if (frontmatter.status !== 'NONE' && !parsed.yamlDocument) return rejected('UNSAFE_YAML_ROOT');
  const tagPairs = yamlTagPairs(parsed.yamlDocument);
  if (tagPairs.length > 1) return rejected('UNSAFE_YAML_SHAPE');
  const pair = tagPairs[0];
  const key = isScalar(pair?.key) ? String(pair.key.value) : 'tags';
  const node = pair?.value;
  const nodes = isSeq(node) ? node.items : node ? [node] : [];
  const current: string[] = [];
  for (const item of nodes) {
    if (isScalar(item) && item.value === null) continue;
    if (!isScalar(item) || typeof item.value !== 'string' || !isObsidianTagLabel(item.value))
      return rejected('UNSAFE_YAML_SHAPE');
    current.push(item.value);
  }
  let value = current;
  let created = !!pair;
  const primary = primaryTags ? new Set(primaryTags.map(normalizeTag)) : null;
  for (const change of changes) {
    const normalizedName = normalizeTag(change.name);
    const exists = value.some((item) => normalizeTag(item) === normalizedName);
    if (change.expectedPresent !== undefined && change.expectedPresent !== exists)
      return rejected('STALE_CURRENT_SOURCE');
    if (change.present) {
      if (!exists) value = [...value, change.name];
      created = true;
    } else value = value.filter((item) => normalizeTag(item) !== normalizedName);
    if (primary)
      value = [
        ...value.filter((item) => primary.has(normalizeTag(item))),
        ...value.filter((item) => !primary.has(normalizeTag(item))),
      ];
  }
  if (
    !created ||
    (pair &&
      value.length === current.length &&
      value.every((item, index) => item === current[index]))
  )
    return { status: 'NO_CHANGE' };
  if (frontmatter.status === 'NONE') return addFrontmatterValues(source, [{ key: 'tags', value }]);
  return setFrontmatterValue(source, { type: 'SET_FRONTMATTER_VALUE', path: [key], value }, parsed);
}

function managedBody(body: string, eol: string): string {
  const normalized = body.replace(/\r\n|\r|\n/gu, '\n').replace(/^\n+|\n+$/gu, '');
  return normalized ? `${eol}${normalized.replace(/\n/gu, eol)}${eol}` : eol;
}

function validatedManagedResult(result: MarkdownSemanticResult): MarkdownSemanticResult {
  if (result.status !== 'APPLIED') return result;
  const parsed = projectMarkdownInternal(result.nextSource);
  return !parsed.publicProjection.envelope.hasUnsafeControlCharacters &&
    parsed.markdownParseOk &&
    parsed.publicProjection.managedAttachments.status === 'VALID_ONE'
    ? result
    : rejected('MANAGED_BLOCK_INVALID');
}

function replaceManagedBlock(
  source: string,
  operation: Extract<MarkdownSemanticOperation, { type: 'REPLACE_MANAGED_ATTACHMENTS_BLOCK' }>,
): MarkdownSemanticResult {
  const parsed = projectMarkdownInternal(source);
  if (parsed.publicProjection.frontmatter.status === 'MALFORMED')
    return rejected('MALFORMED_FRONTMATTER');
  if (!parsed.markdownParseOk) return rejected('PROVIDER_POSITION_INVALID');
  const managed = parsed.publicProjection.managedAttachments;
  const eol = currentEol(source, parsed.frontmatterBounds.eol);
  if (managed.status === 'INVALID') return rejected('MANAGED_BLOCK_INVALID');
  if (managed.status === 'VALID_ONE') {
    const text = managedBody(operation.body, eol);
    return validatedManagedResult(
      applyReplacements(source, [
        {
          range: managed.contentRange,
          text,
          expected: source.slice(managed.contentRange.start, managed.contentRange.end),
        },
      ]),
    );
  }
  if (!operation.createIfMissing) return rejected('TARGET_NOT_FOUND');
  if (!parsed.managedBlockAppendSafe) return rejected('MANAGED_BLOCK_INVALID');
  const needsHtmlSeparation = parsed.htmlProtectedRanges.some(
    (range) => source.slice(range.end).trim() === '',
  );
  const prefix = `${source.length > 0 && !source.endsWith('\n') && !source.endsWith('\r') ? eol : ''}${needsHtmlSeparation ? eol : ''}`;
  const block = `${D02_MANAGED_ATTACHMENTS_START}${managedBody(operation.body, eol)}${D02_MANAGED_ATTACHMENTS_END}${eol}`;
  return validatedManagedResult(
    applyReplacements(source, [
      {
        range: { start: source.length, end: source.length },
        text: `${prefix}${block}`,
        expected: '',
      },
    ]),
  );
}

/**
 * @hard-rule D02 semantic Writer Owner.
 * Owns current-source reparse, validated source-range replacement, YAML fragment use, and fail-closed semantic transforms.
 * Does not own file I/O, target authorization, persistence/retry, DB state, or whole-document serialization.
 * All semantic writes must enter here; consumers must not duplicate parser/patch logic.
 */
export function applyMarkdownSemanticOperation(
  currentSource: string,
  operation: MarkdownSemanticOperation,
): MarkdownSemanticResult {
  const envelope = createMarkdownSourceEnvelope(currentSource);
  if (envelope.hasUnsafeControlCharacters) return rejected('UNSAFE_CONTROL_CHARACTER');
  if (operation.sourceGuard !== undefined) {
    if (operation.sourceGuard !== currentSource) return rejected('STALE_CURRENT_SOURCE');
    const { sourceGuard: _sourceGuard, ...command } = operation;
    operation = command;
  }
  try {
    if (operation.frontmatterGuard) {
      const { frontmatterGuard: guard, ...command } = operation;
      const analysis = analyzeMarkdownProperties(currentSource, false);
      if (analysis.status === 'UNCLOSED') return rejected('UNSAFE_YAML_SHAPE');
      if (analysis.original !== guard.expected) return rejected('STALE_CURRENT_SOURCE');
      let source = currentSource;
      if (guard.replacement !== undefined) {
        if (!analysis.range) return rejected('UNSAFE_YAML_SHAPE');
        const replacement = analyzeMarkdownProperties(guard.replacement, false);
        if (replacement.status !== 'VALID' || replacement.original !== guard.replacement)
          return rejected('UNSAFE_YAML_SHAPE');
        source =
          currentSource.slice(0, analysis.range.start) +
          guard.replacement +
          currentSource.slice(analysis.range.end);
      }
      const result = applyMarkdownSemanticOperation(source, command);
      return result.status === 'NO_CHANGE' && source !== currentSource
        ? { status: 'APPLIED', nextSource: source }
        : result;
    }
    if (operation.type === 'RESTORE_FRONTMATTER') {
      if (createMarkdownSourceEnvelope(operation.replacement).hasUnsafeControlCharacters)
        return rejected('UNSAFE_CONTROL_CHARACTER');
      const analysis = analyzeMarkdownProperties(currentSource, false);
      const restored = analyzeMarkdownProperties(operation.replacement, false);
      if (!analysis.range || analysis.original !== operation.expected)
        return rejected('STALE_CURRENT_SOURCE');
      if (!restored.range || restored.original !== operation.replacement)
        return rejected('UNSAFE_YAML_SHAPE');
      return applyReplacements(currentSource, [
        { range: analysis.range, expected: operation.expected, text: operation.replacement },
      ]);
    }
    switch (operation.type) {
      case 'RESTORE_BODY_REFERENCES': {
        if (currentSource !== operation.expected) return rejected('STALE_CURRENT_SOURCE');
        const parsed = projectMarkdownInternal(currentSource);
        const frontmatter = parsed.publicProjection.frontmatter;
        const yaml = frontmatter.status === 'VALID' ? frontmatter.bodyRange : null;
        if (
          operation.replacements.some(
            ({ range, text }) =>
              createMarkdownSourceEnvelope(text).hasUnsafeControlCharacters ||
              (!(yaml && range.start >= yaml.start && range.end <= yaml.end) &&
                parsed.publicProjection.protectedRanges.some(
                  (protectedRange) =>
                    range.start < protectedRange.end && range.end > protectedRange.start,
                )),
          )
        )
          return rejected('PROVIDER_POSITION_INVALID');
        return applyReplacements(currentSource, operation.replacements);
      }
      case 'REMOVE_BODY_REFERENCES':
      case 'RENAME_BODY_REFERENCES': {
        const parsed = projectMarkdownInternal(currentSource);
        if (parsed.publicProjection.facts?.referencesCoverage !== 'COMPLETE')
          return rejected('PROVIDER_POSITION_INVALID');
        const targets = new Set(operation.targets);
        const edits = new Map<string, Replacement>();
        const collect = (
          source: string,
          references: typeof parsed.locatedReferences,
          yaml: boolean,
        ) => {
          const changes = new Map<string, Replacement>();
          for (const reference of references) {
            if (!targets.has(reference.target)) continue;
            if (operation.type === 'REMOVE_BODY_REFERENCES') {
              if (
                operation.webOnly &&
                !isMarkdownBodyWebReference(reference.target, reference.syntax)
              )
                continue;
              const ranges = operation.webOnly
                ? (reference.unlinkRanges ?? [reference])
                : [reference];
              for (const range of ranges)
                changes.set(`${range.start}:${range.end}`, {
                  range,
                  expected: source.slice(range.start, range.end),
                  text: '',
                });
              continue;
            }
            const destination = operation.destination;
            const fileUrl = destination?.startsWith('file:///') ? destination : undefined;
            const wiki = reference.syntax === 'WIKI_LINK' || reference.syntax === 'WIKI_EMBED';
            const externalWiki = wiki && !!fileUrl;
            const range = externalWiki ? reference : (reference.targetRange ?? reference);
            if (
              !yaml &&
              parsed.publicProjection.protectedRanges.some(
                (protectedRange) =>
                  range.start < protectedRange.end && range.end > protectedRange.start,
              )
            )
              return null;
            const expected = source.slice(range.start, range.end);
            const hash = reference.target.indexOf('#');
            const path = hash < 0 ? reference.target : reference.target.slice(0, hash);
            const detail = hash < 0 ? '' : reference.target.slice(hash);
            const prefix = path.slice(
              0,
              Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1,
            );
            const filename =
              wiki && !path.endsWith('.md') && operation.filename.endsWith('.md')
                ? operation.filename.slice(0, -3)
                : operation.filename;
            const target =
              destination === undefined
                ? prefix + encodeURIComponent(filename) + detail
                : fileUrl
                  ? fileUrl + detail
                  : (wiki && !path.endsWith('.md') && destination.endsWith('.md')
                      ? destination.slice(0, -3)
                      : destination
                    )
                      .split('/')
                      .map(encodeURIComponent)
                      .join('/') + detail;
            const text = externalWiki
              ? `${reference.isEmbed ? '!' : ''}[${(reference.label ?? operation.filename).replace(
                  /[\\[\]\\]/gu,
                  '\\$&',
                )}](<${target}>)`
              : !wiki &&
                  (expected.startsWith('<') ||
                    target.includes(' ') ||
                    target.includes('(') ||
                    target.includes(')'))
                ? `<${target}>`
                : target;
            changes.set(`${range.start}:${range.end}`, { range, expected, text });
          }
          return changes;
        };
        const bodyEdits = collect(currentSource, parsed.locatedReferences, false);
        if (!bodyEdits) return rejected('PROVIDER_POSITION_INVALID');
        for (const [key, edit] of bodyEdits) edits.set(key, edit);
        const yamlStart = yamlBodyStart(parsed);
        if (yamlStart !== null) {
          const eol = currentEol(currentSource, parsed.frontmatterBounds.eol);
          const lists = new Map<YAMLSeq, Map<YamlNode, string>>();
          for (const { node, list, references } of parsed.propertyReferenceValues) {
            const changes = collect(node.value, references, true);
            if (!changes?.size) continue;
            if (node.anchor || node.tag || list?.anchor || list?.tag)
              return rejected('UNSAFE_YAML_SHAPE');
            const updated = applyReplacements(node.value, [...changes.values()]);
            if (updated.status !== 'APPLIED') continue;
            if (list) {
              const members = lists.get(list) ?? new Map();
              members.set(node, updated.nextSource);
              lists.set(list, members);
              continue;
            }
            let range = nodeRange(node, yamlStart);
            if (!range) return rejected('PROVIDER_POSITION_INVALID');
            if (!updated.nextSource.trim()) {
              let start = range.start;
              while (start > yamlStart && /[ \t]/u.test(currentSource[start - 1]!)) start--;
              if (currentSource[start - 1] === ':' && currentSource[range.end] !== '#')
                range = { ...range, start };
            }
            const expected = currentSource.slice(range.start, range.end);
            const text = updated.nextSource.trim()
              ? serializeValue(updated.nextSource, node, currentSource, range, eol)
              : /[\r\n]$/u.test(expected)
                ? eol
                : '';
            if (text === null) return rejected('UNSAFE_YAML_SHAPE');
            edits.set(`${range.start}:${range.end}`, { range, expected, text });
          }
          for (const [list, members] of lists) {
            if ([...members.values()].every((value) => value.trim())) {
              for (const [node, value] of members) {
                const range = nodeRange(node, yamlStart);
                if (!range) return rejected('PROVIDER_POSITION_INVALID');
                const text = serializeValue(value, node, currentSource, range, eol);
                if (text === null) return rejected('UNSAFE_YAML_SHAPE');
                edits.set(`${range.start}:${range.end}`, {
                  range,
                  text,
                  expected: currentSource.slice(range.start, range.end),
                });
              }
              continue;
            }
            const range = nodeRange(list, yamlStart);
            if (!range) return rejected('PROVIDER_POSITION_INVALID');
            const expected = currentSource.slice(range.start, range.end);
            const replacement = list.clone();
            replacement.items = replacement.items.filter((node, index) => {
              const next = members.get(list.items[index] as YamlNode);
              if (next === undefined) return true;
              if (!next.trim()) return false;
              if (isScalar(node)) node.value = next;
              return true;
            });
            const text =
              withEolAndIndent(
                stringify(replacement, { lineWidth: 0 }),
                eol,
                originalIndent(currentSource, range.start),
              ) + (/[\r\n]$/u.test(expected) ? eol : '');
            edits.set(`${range.start}:${range.end}`, { range, expected, text });
          }
        }
        const replacements = [...edits.values()];
        const result = applyReplacements(currentSource, replacements);
        if (
          result.status === 'APPLIED' &&
          yamlStart !== null &&
          projectMarkdownFrontmatterInternal(result.nextSource).publicProjection.frontmatter
            .status !== 'VALID'
        )
          return rejected('UNSAFE_YAML_SHAPE');
        if (result.status !== 'APPLIED') return result;
        const inverse = ChangeSet.of(
          replacements.map(({ range, text }) => ({
            from: range.start,
            to: range.end,
            insert: Text.of(text.split('\n')),
          })),
          currentSource.length,
        ).invert(Text.of(currentSource.split('\n')));
        const restored: Replacement[] = [];
        inverse.iterChanges((from, to, _from, _to, inserted) => {
          restored.push({
            range: { start: from, end: to },
            expected: result.nextSource.slice(from, to),
            text: inserted.toString(),
          });
        });
        return {
          ...result,
          rollback: {
            type: 'RESTORE_BODY_REFERENCES',
            expected: result.nextSource,
            replacements: restored,
          },
        };
      }
      case 'ADD_FRONTMATTER_VALUES':
        return addFrontmatterValues(currentSource, operation.entries);
      case 'REORDER_FRONTMATTER_KEYS':
        return reorderFrontmatterKeys(currentSource, operation.keys);
      case 'SET_FRONTMATTER_VALUE':
        return setFrontmatterValue(currentSource, operation);
      case 'SET_FRONTMATTER_TAG':
        return setFrontmatterTags(currentSource, [operation], operation.primaryTags);
      case 'SET_FRONTMATTER_TAGS':
        return setFrontmatterTags(currentSource, operation.changes, operation.primaryTags);
      case 'REMOVE_FRONTMATTER_VALUE':
        return removeFrontmatterValue(currentSource, operation);
      case 'RENAME_TAG':
      case 'RENAME_FRONTMATTER_TAG':
        return renameTag(currentSource, operation);
      case 'REPLACE_MANAGED_ATTACHMENTS_BLOCK':
        return replaceManagedBlock(currentSource, operation);
      default:
        return rejected('INVALID_OPERATION');
    }
  } catch (cause) {
    return rejected('UNSAFE_YAML_SHAPE', cause instanceof Error ? cause.message : String(cause));
  }
}
