// D02 native syntax provider. SilverBullet Wiki/FrontMatter configs: MIT, 01d6b0e76b6f728a8e466daae618ad9ea41dc0c7.
// TAG body: Tag Wrangler ISC, 5930a24235d8290fb1eafb04938a882c201c3d1f; boundaries checked against Obsidian 1.15.0.
import { parser as baseParser } from '@lezer/markdown';
import type { MarkdownConfig, InlineContext } from '@lezer/markdown';
import type { SyntaxNode } from '@lezer/common';
import type {
  MarkdownBodyReference,
  MarkdownInlineTagCandidate,
  MarkdownSourceRange,
} from '@/core/markdown';
import { LinkifyIt } from 'linkify-it';
import { Parser as HtmlParser } from 'htmlparser2';
import { decodeString } from 'micromark-util-decode-string';
import { normalizeIdentifier } from 'micromark-util-normalize-identifier';
import { ChangeSet } from '@codemirror/state';
import { normalizeTag, readObsidianTagLabel } from '@/core/tags/tag';
import { normalizeEol, toOriginal, detectMarkdownFrontmatter } from './markdown-source-coordinates';

export interface LocatedReference extends MarkdownBodyReference, MarkdownSourceRange {
  readonly targetRange?: MarkdownSourceRange;
  readonly unlinkRanges?: readonly MarkdownSourceRange[];
}
interface CodeRange extends MarkdownSourceRange {
  readonly topLevel: boolean;
  readonly fenced: boolean;
  readonly closed: boolean;
}

const wikiPattern = /^(!?\[\[)(.*?)(?:\|(.*?))?(\]\])/;
const wiki: MarkdownConfig = {
  defineNodes: ['WikiLink', 'WikiLinkPage', 'WikiLinkAlias', 'WikiLinkMark'],
  parseInline: [
    {
      name: 'WikiLink',
      after: 'Emphasis',
      parse(cx: InlineContext, next: number, pos: number) {
        if (next !== 91 && next !== 33) return -1;
        const match = wikiPattern.exec(cx.slice(pos, cx.end));
        if (!match) return -1;
        const leading = match[1]!,
          page = match[2]!,
          alias = match[3];
        const end = pos + match[0].length;
        const children = [
          cx.elt('WikiLinkMark', pos, pos + leading.length),
          // Native Obsidian consumes one escape before the alias delimiter, including in tables.
          cx.elt(
            'WikiLinkPage',
            pos + leading.length,
            pos +
              leading.length +
              page.length -
              (alias !== undefined && page.endsWith('\\') ? 1 : 0),
          ),
        ];
        if (alias) {
          const pipe = pos + leading.length + page.length;
          children.push(
            cx.elt('WikiLinkMark', pipe, pipe + 1),
            cx.elt('WikiLinkAlias', pipe + 1, end - 2),
          );
        }
        children.push(cx.elt('WikiLinkMark', end - 2, end));
        let element = cx.elt('WikiLink', pos, end, children);
        if (next === 33) element = cx.elt('Image', pos, end, [element]);
        return cx.addElement(element);
      },
    },
  ],
};
const hashtag: MarkdownConfig = {
  defineNodes: ['Hashtag'],
  parseInline: [
    {
      name: 'Hashtag',
      parse(cx: InlineContext, next: number, pos: number) {
        if (next !== 35) return -1;
        const label = readObsidianTagLabel(cx.text, pos + 1 - cx.offset);
        if (label === undefined) return -1;
        return cx.addElement(cx.elt('Hashtag', pos, pos + 1 + label.length));
      },
    },
  ],
};
const parser = baseParser.configure([wiki, hashtag]);
// SilverBullet NakedURL requires a protocol; Linkify's documented switch avoids filename-as-domain facts.
const linkifier = new LinkifyIt({ fuzzyLink: false, fuzzyEmail: false });
const textContainers = new Set([
  'Paragraph',
  'Emphasis',
  'StrongEmphasis',
  'ATXHeading1',
  'ATXHeading2',
  'ATXHeading3',
  'ATXHeading4',
  'ATXHeading5',
  'ATXHeading6',
  'SetextHeading1',
  'SetextHeading2',
]);
const code = new Set(['FencedCode', 'CodeBlock', 'InlineCode']);
const html = new Set([
  'HTMLBlock',
  'HTMLTag',
  'CommentBlock',
  'Comment',
  'ProcessingInstruction',
  'ProcessingInstructionBlock',
]);
const literalNodes = new Set(['Escape', 'Entity', 'Hashtag']);

export interface MarkdownBlock {
  readonly type: string;
  readonly value: string;
  readonly position: {
    readonly start: { readonly offset: number };
    readonly end: { readonly offset: number };
  };
}

function markdownSyntax(source: string, frontmatterEnd?: number) {
  if (frontmatterEnd === undefined) {
    const base = source.startsWith('\uFEFF') ? 1 : 0;
    const bounds = detectMarkdownFrontmatter({
      originalSource: source,
      parserSource: source.slice(base),
      sourceOffsetBase: base,
    });
    frontmatterEnd = bounds.status === 'VALID' ? bounds.range!.end : 0;
  }
  const bodyStart = frontmatterEnd;
  const { text: input, cuts } = normalizeEol(source.slice(bodyStart));
  const original = (position: number) => bodyStart + toOriginal(position, cuts);
  const native = parser.parse(input);
  return {
    input,
    original,
    native,
    bodyStart,
    get blocks(): readonly MarkdownBlock[] {
      const blocks: MarkdownBlock[] = [];
      for (let node = native.topNode.firstChild; node; node = node.nextSibling) {
        const start = original(node.from),
          end = original(node.to);
        blocks.push({
          type: code.has(node.name)
            ? 'code'
            : node.name === 'Paragraph'
              ? 'paragraph'
              : node.name === 'Blockquote'
                ? 'blockquote'
                : node.name,
          value: source.slice(start, end),
          position: { start: { offset: start }, end: { offset: end } },
        });
      }
      return blocks;
    },
  };
}

/** Block-only consumers use the same configured syntax without extracting LINK/TAG facts. */
export function parseMarkdownBlocks(source: string): readonly MarkdownBlock[] {
  return markdownSyntax(source).blocks;
}

function matches(text: string) {
  if (!text.includes('\uFEFF')) return linkifier.match(text) ?? [];
  const found: NonNullable<ReturnType<LinkifyIt['match']>> = [];
  let offset = 0;
  for (const part of text.split('\uFEFF')) {
    for (const m of linkifier.match(part) ?? [])
      found.push({ ...m, index: m.index + offset, lastIndex: m.lastIndex + offset });
    offset += part.length + 1;
  }
  return found;
}

export function parseMarkdownBody(source: string, frontmatterEnd?: number) {
  const syntax = markdownSyntax(source, frontmatterEnd);
  const { input, original, native, bodyStart } = syntax;
  const references: LocatedReference[] = [],
    nativeTags: MarkdownInlineTagCandidate[] = [],
    codeRanges: CodeRange[] = [],
    htmlRanges: MarkdownSourceRange[] = [],
    headingRanges: MarkdownSourceRange[] = [],
    protectedRanges: MarkdownSourceRange[] = bodyStart ? [{ start: 0, end: bodyStart }] : [];
  const definitions = new Map<string, { target: string; range: MarkdownSourceRange }>(),
    pending: { ref: LocatedReference; node: SyntaxNode; key: string }[] = [];
  const raw = (node: SyntaxNode) => source.slice(original(node.from), original(node.to));
  const span = (node: SyntaxNode) => ({ start: original(node.from), end: original(node.to) });
  const target = (node: SyntaxNode) => {
    const url = node.getChild('URL');
    if (!url) return null;
    const value = raw(url);
    return decodeString(value.startsWith('<') && value.endsWith('>') ? value.slice(1, -1) : value);
  };
  function label(node: SyntaxNode) {
    const marks = node.getChildren('LinkMark');
    const end = marks.find((m) => input.slice(m.from, m.to) === ']');
    if (!marks[0] || !end) return '';
    const pieces: string[] = [];
    function visible(parent: SyntaxNode, from: number, to: number) {
      let cursor = from;
      for (let child = parent.firstChild; child; child = child.nextSibling) {
        if (child.to <= from || child.from >= to) continue;
        pieces.push(decodeString(input.slice(cursor, child.from)));
        if (!child.name.endsWith('Mark')) {
          if (child.firstChild) visible(child, child.from, child.to);
          else pieces.push(decodeString(input.slice(child.from, child.to)));
        }
        cursor = child.to;
      }
      pieces.push(decodeString(input.slice(cursor, to)));
    }
    visible(node, marks[0].to, end.from);
    return pieces.join('');
  }
  function addTag(node: SyntaxNode) {
    // Native Host metadata recognizes starts of parsed text, not arbitrary punctuation in a word.
    const previous = node.prevSibling,
      parent = node.parent;
    const atParsedStart =
      previous?.to === node.from &&
      (['Escape', 'Entity'].includes(previous.name) ||
        (['EmphasisMark', 'LinkMark'].includes(previous.name) && previous.from === parent?.from));
    if (node.from > 0 && !/\s/.test(input[node.from - 1]!) && !atParsedStart) return;
    const rawLabel = raw(node).slice(1);
    nativeTags.push({ rawLabel, canonicalKey: normalizeTag(rawLabel), range: span(node) });
  }
  function labelTags(node: SyntaxNode) {
    // The parser owns label/destination boundaries; only labels can contain native TAGs.
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === 'Hashtag') addTag(child);
      else if (child.name !== 'WikiLink' && !code.has(child.name) && !html.has(child.name))
        labelTags(child);
    }
  }
  function plain(start: number, end: number, windowEnd: number) {
    if (end <= start) return;
    const from = original(start),
      to = original(end);
    const text = source.slice(from, to);
    const direct = matches(text);
    const last = direct.at(-1);
    if (last && last.lastIndex === text.length && windowEnd > end) {
      // Only the trailing URL can cross an emphasis boundary; match that URL, not every later URL.
      const suffix = source.slice(from + last.index, original(windowEnd));
      const bom = suffix.indexOf('\uFEFF');
      const extended = linkifier.matchAtStart(bom < 0 ? suffix : suffix.slice(0, bom));
      if (extended)
        direct[direct.length - 1] = {
          ...extended,
          index: last.index,
          lastIndex: last.index + extended.lastIndex,
        };
    }
    const literals = direct.map((m) => ({
      start: from + m.index,
      end: from + m.lastIndex,
      target: m.url,
      raw: m.raw,
    }));
    // No second URL pass or coordinate reconstruction for the ordinary case.
    if (/[&\\]/.test(text)) {
      // micromark-util-decode-string@2.0.1's token grammar; use the library for actual decoding.
      const pattern = /\\([!-/:-@[-`{-~])|&(#(?:\d{1,7}|x[\da-f]{1,6})|[\da-z]{1,31});/gi;
      const edits: { from: number; to: number; insert: string }[] = [],
        pieces: string[] = [];
      let cursor = 0;
      for (const m of text.matchAll(pattern)) {
        const replacement = decodeString(m[0]);
        if (replacement === m[0]) continue;
        const gap = text.slice(cursor, m.index);
        pieces.push(gap, replacement);
        edits.push({ from: m.index, to: m.index! + m[0].length, insert: replacement });
        cursor = m.index! + m[0].length;
      }
      if (edits.length) {
        pieces.push(text.slice(cursor));
        const decoded = pieces.join('');
        // Generic entity/escape edits genuinely change spans; retain CodeMirror's tested mapping here.
        const inverse = ChangeSet.of(edits, text.length).invertedDesc;
        for (const m of matches(decoded)) {
          const a = from + inverse.mapPos(m.index, -1),
            b = from + inverse.mapPos(m.lastIndex, 1);
          const overlapping = literals.filter((l) => a < l.end && b > l.start);
          if (
            overlapping.length &&
            !overlapping.every((l) => a <= l.start && b >= l.end && (a < l.start || b > l.end))
          )
            continue;
          for (const l of overlapping) literals.splice(literals.indexOf(l), 1);
          literals.push({ start: a, end: b, target: m.url, raw: source.slice(a, b) });
        }
      }
    }
    for (const item of literals)
      references.push({ ...item, syntax: 'BARE_URL', isEmbed: false, label: null });
  }
  function visit(node: SyntaxNode) {
    const name = node.name;
    if (name.startsWith('ATXHeading')) {
      const marks = node.getChildren('HeaderMark');
      const from = original(marks[0]?.to ?? node.from);
      const to = original(marks[1]?.from ?? node.to);
      const text = source.slice(from, to);
      const start = from + text.length - text.trimStart().length;
      const end = to - (text.length - text.trimEnd().length);
      if (end > start) headingRanges.push({ start, end });
    }
    if (code.has(name) || html.has(name)) {
      const range = span(node);
      protectedRanges.push(range);
      if (code.has(name))
        codeRanges.push({
          ...range,
          topLevel: node.parent?.name === 'Document',
          fenced: name === 'FencedCode',
          closed: name !== 'FencedCode' || node.getChildren('CodeMark').length >= 2,
        });
      else {
        htmlRanges.push(range);
        if (name === 'HTMLBlock' || name === 'HTMLTag') {
          const attributesByName = new Map<string, MarkdownSourceRange[]>();
          const htmlParser = new HtmlParser({
            onopentagname: () => attributesByName.clear(),
            onattribute(attributeName) {
              if (attributeName !== 'href' && attributeName !== 'src') return;
              const attributeRange = {
                start: original(node.from + htmlParser.startIndex),
                end: original(node.from + htmlParser.endIndex),
              };
              const ranges = attributesByName.get(attributeName);
              if (ranges) ranges.push(attributeRange);
              else attributesByName.set(attributeName, [attributeRange]);
            },
            onopentag(tag, attributes) {
              const fileTarget =
                tag === 'a' ? attributes.href : tag === 'iframe' ? attributes.src : null;
              if (!fileTarget || !/^https?:\/\//iu.test(fileTarget)) return;
              const start = original(node.from + htmlParser.startIndex);
              const end = original(node.from + htmlParser.endIndex + 1);
              references.push({
                start,
                end,
                raw: source.slice(start, end),
                target: fileTarget,
                unlinkRanges: attributesByName.get(tag === 'a' ? 'href' : 'src') ?? [],
                syntax: 'HTML_WEB_URL',
                isEmbed: tag === 'iframe',
                label: null,
              });
            },
          });
          htmlParser.end(input.slice(node.from, node.to));
        }
      }
      return;
    }
    if (name === 'Hashtag') {
      addTag(node);
      return;
    }
    const wikiNode =
      name === 'WikiLink' ? node : name === 'Image' ? node.getChild('WikiLink') : null;
    if (wikiNode) {
      const page = wikiNode.getChild('WikiLinkPage'),
        alias = wikiNode.getChild('WikiLinkAlias');
      const isEmbed = name === 'Image';
      if (page && raw(page))
        references.push({
          ...span(node),
          target: raw(page),
          targetRange: span(page),
          raw: raw(node),
          isEmbed,
          label: alias ? raw(alias) : null,
          syntax: isEmbed ? 'WIKI_EMBED' : 'WIKI_LINK',
        });
      return;
    }
    if (name === 'LinkReference') {
      const id = node.getChild('LinkLabel'),
        url = target(node);
      if (id && url) {
        const key = normalizeIdentifier(raw(id).slice(1, -1));
        if (!definitions.has(key))
          definitions.set(key, { target: url, range: span(node.getChild('URL')!) });
      }
      return;
    }
    if (name === 'Link' || name === 'Image' || name === 'Autolink') {
      const url = target(node),
        isEmbed = name === 'Image';
      const ref: LocatedReference = {
        ...span(node),
        target: url ?? '',
        ...(node.getChild('URL') ? { targetRange: span(node.getChild('URL')!) } : {}),
        raw: raw(node),
        isEmbed,
        label: name === 'Autolink' ? url : label(node),
        syntax: isEmbed ? 'MARKDOWN_IMAGE' : name === 'Autolink' ? 'AUTOLINK' : 'MARKDOWN_LINK',
      };
      if (url) references.push(ref);
      else {
        const id = node.getChild('LinkLabel');
        pending.push({
          ref,
          node,
          key: normalizeIdentifier((id ? raw(id).slice(1, -1) : '') || label(node)),
        });
      }
      labelTags(node);
      return;
    }
    if (textContainers.has(name)) {
      let start = node.from;
      for (let child = node.firstChild; child; child = child.nextSibling) {
        if (literalNodes.has(child.name)) {
          if (child.name === 'Hashtag') addTag(child);
          continue;
        }
        const windowEnd = ['Emphasis', 'StrongEmphasis'].includes(child.name)
          ? node.to
          : child.from;
        plain(start, child.from, windowEnd);
        visit(child);
        start = child.to;
      }
      plain(start, node.to, node.to);
      return;
    }
    for (let child = node.firstChild; child; child = child.nextSibling) visit(child);
  }
  visit(native.topNode);
  for (const { ref, key, node } of pending) {
    const url = definitions.get(key);
    if (url) references.push({ ...ref, target: url.target, targetRange: url.range });
    else plain(node.from, node.to, node.to); // CommonMark undefined references remain ordinary text.
  }
  references.sort((a, b) => a.start - b.start);
  return {
    references,
    incomplete: false,
    nativeTags,
    codeRanges,
    htmlRanges,
    headingRanges,
    protectedRanges,
    get blocks() {
      return syntax.blocks;
    },
  };
}
