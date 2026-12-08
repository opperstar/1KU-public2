import type {
  MarkdownSourceEnvelope,
  MarkdownSourceRange,
} from '@/core/markdown/markdown-contract';

export interface FrontmatterBounds {
  readonly status: 'NONE' | 'MALFORMED' | 'VALID';
  readonly range: MarkdownSourceRange | null;
  readonly bodyRange: MarkdownSourceRange | null;
  readonly bodyStartParser: number | null;
  readonly bodyEndParser: number | null;
  readonly eol: '\n' | '\r\n' | '\r' | null;
}

// Native Obsidian boundaries qualified in search-execution-101/native-syntax-final.json.
function nextLine(
  source: string,
  start: number,
): { textEnd: number; next: number; eol: '\n' | '\r\n' | '\r' | null } {
  let cursor = start;
  while (cursor < source.length && source[cursor] !== '\n' && source[cursor] !== '\r') cursor += 1;
  if (cursor >= source.length) return { textEnd: cursor, next: cursor, eol: null };
  if (source[cursor] === '\r' && source[cursor + 1] === '\n') {
    return { textEnd: cursor, next: cursor + 2, eol: '\r\n' };
  }
  return { textEnd: cursor, next: cursor + 1, eol: source[cursor] as '\n' | '\r' };
}

export function detectMarkdownFrontmatter(
  envelope: Pick<MarkdownSourceEnvelope, 'parserSource' | 'originalSource' | 'sourceOffsetBase'>,
): FrontmatterBounds {
  const source = envelope.parserSource;
  const first = nextLine(source, 0);
  if (source.slice(0, first.textEnd) !== '---' || first.eol === null) {
    return {
      status: 'NONE',
      range: null,
      bodyRange: null,
      bodyStartParser: null,
      bodyEndParser: null,
      eol: null,
    };
  }
  let cursor = first.next;
  while (cursor <= source.length) {
    const line = nextLine(source, cursor);
    if (source.startsWith('---', cursor)) {
      const base = envelope.sourceOffsetBase;
      return {
        status: 'VALID',
        range: { start: base, end: cursor + 3 + base },
        bodyRange: { start: first.next + base, end: cursor + base },
        bodyStartParser: first.next,
        bodyEndParser: cursor,
        eol: first.eol,
      };
    }
    if (line.next === cursor || line.eol === null) break;
    cursor = line.next;
  }
  return {
    status: 'MALFORMED',
    range: { start: envelope.sourceOffsetBase, end: envelope.originalSource.length },
    bodyRange: null,
    bodyStartParser: first.next,
    bodyEndParser: null,
    eol: first.eol,
  };
}

export function detectMarkdownEol(source: string): '\n' | '\r\n' | '\r' | null {
  return (/\r\n|\n|\r/u.exec(source)?.[0] as '\n' | '\r\n' | '\r' | undefined) ?? null;
}

// User-provided sparse CR deletion recipe; original coordinates match CodeMirror ChangeDesc.
export function normalizeEol(source: string): { text: string; cuts: Uint32Array | null } {
  let index = source.indexOf('\r');
  if (index < 0) return { text: source, cuts: null };
  const cuts: number[] = [];
  let text = '',
    from = 0;
  while (index >= 0) {
    text += source.slice(from, index);
    if (source[index + 1] === '\n') {
      cuts.push(text.length);
      from = index + 1;
    } else {
      text += '\n';
      from = index + 1;
    }
    index = source.indexOf('\r', from);
  }
  text += source.slice(from);
  return { text, cuts: Uint32Array.from(cuts) };
}

export function toOriginal(position: number, cuts: Uint32Array | null): number {
  if (cuts === null || cuts.length === 0) return position;
  let low = 0,
    high = cuts.length;
  // A point at the normalized LF maps to the start of the original CRLF, for both range ends.
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (cuts[mid]! < position) low = mid + 1;
    else high = mid;
  }
  return position + low;
}

/** Inverse sparse EOL map; both points of an original CRLF map to its normalized LF. */
export function toNormalized(position: number, cuts: Uint32Array | null): number {
  if (cuts === null) return position;
  let low = 0,
    high = cuts.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (cuts[middle]! + middle < position) low = middle + 1;
    else high = middle;
  }
  return position - low;
}
