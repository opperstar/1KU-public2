/** Native Markdown reference mapping; D02 owns LINK grammar, Obsidian owns embed grammar.
 * Transient source coordinates are checked against the current editor before any write.
 */
import type { App, CachedMetadata } from 'obsidian';
import type { EditorView } from '@codemirror/view';
import { fileURLToPath } from 'node:url';
import { isAudioFilePath } from '@/core/knowledge/audio-notes';
import { loadNativeAudioNotes, loadNativeMarkdownReferences } from '../workspace-code';
import { nativeMarkdownWidget } from './native-markdown-surface';

/** Obsidian updates a reused media Widget's source before its DOM moves. */
export function nativeMediaReferenceOffset(element: Element, cm: EditorView) {
  const start = nativeMarkdownWidget(element)?.start;
  if (typeof start === 'number' && Number.isInteger(start) && start >= 0) return start;
  return cm.posAtDOM(element);
}

export function localAudioLinkPath(target: string): string | undefined {
  try {
    const url = new URL(target);
    if (url.protocol !== 'file:' || (url.hostname && url.hostname !== 'localhost')) return;
    if (url.search || url.hash) return;
    // Obsidian Ctrl+drop encodes Windows path separators; decode those once, before Node's conversion.
    if (process.platform === 'win32') url.pathname = url.pathname.replace(/%5c/gi, '/');
    const path = fileURLToPath(url);
    return isAudioFilePath(path) ? path : undefined;
  } catch {
    return;
  }
}

const pending = new WeakMap<App, Map<string, ReturnType<typeof parseNativeMediaReferences>>>();

export function readNativeMediaReferences(app: App, source: string) {
  let reads = pending.get(app);
  if (!reads) pending.set(app, (reads = new Map()));
  let read = reads.get(source);
  if (!read) {
    const current = reads;
    read = parseNativeMediaReferences(app, source).finally(() => {
      current.delete(source);
      if (!current.size) pending.delete(app);
    });
    reads.set(source, read);
  }
  return read;
}

export async function readNativeAudioDocument(app: App, source: string) {
  const [references, audioNotes] = await Promise.allSettled([
    readNativeMediaReferences(app, source),
    loadNativeAudioNotes(),
  ]);
  if (references.status === 'rejected') throw references.reason;
  if (audioNotes.status === 'rejected') throw audioNotes.reason;
  const { value: parsed } = references;
  const { value: codec } = audioNotes;
  const noteBlocks = codec.parseAudioNotesBlocks(source, parsed.markdownBlocks);
  const blocksByEmbedEnd = new Map<number, ReturnType<typeof codec.readAudioNotesBlock>>();
  return {
    parsed,
    noteBlocks,
    readBlock(embedEnd: number) {
      let block = blocksByEmbedEnd.get(embedEnd);
      if (!block) {
        block = codec.readAudioNotesBlock(source, embedEnd, noteBlocks);
        blocksByEmbedEnd.set(embedEnd, block);
      }
      return block;
    },
  };
}

async function parseNativeMediaReferences(app: App, source: string) {
  const metadata = app.metadataCache as unknown as {
    computeMetadataAsync(bytes: ArrayBuffer): Promise<CachedMetadata>;
  };
  const parsed = await metadata.computeMetadataAsync(new TextEncoder().encode(source).buffer);
  const references = [...(parsed.embeds ?? [])];
  const { parseMarkdownBody, parseMarkdownBlocks } = await loadNativeMarkdownReferences();
  let markdownBlocks;
  if (/file:|`{3}|~{3}/i.test(source)) {
    const body = parseMarkdownBody(source);
    markdownBlocks = body.blocks;
    const additions = body.references.filter(
      (reference) => !reference.isEmbed && localAudioLinkPath(reference.target),
    );
    // Product semantics: standalone audio remains an atom even inside an outer code fence.
    for (const node of body.codeRanges) {
      if (!node.topLevel || !node.fenced || !/!\[|file:/i.test(source.slice(node.start, node.end)))
        continue;
      const start = node.start;
      if (!/^ {0,3}(?:`{3,}|~{3,})/.test(source.slice(start))) continue;
      const from = source.indexOf('\n', start) + 1;
      if (!from) continue;
      const content = source.slice(from, node.end);
      for (const reference of parseMarkdownBody(content).references) {
        if (
          !(reference.isEmbed && isAudioFilePath(reference.target)) &&
          !(!reference.isEmbed && localAudioLinkPath(reference.target))
        )
          continue;
        const lineStart = content.lastIndexOf('\n', reference.start - 1) + 1;
        const lineEnd = content.indexOf('\n', reference.end);
        if (
          content.slice(lineStart, reference.start).trim() ||
          content.slice(reference.end, lineEnd < 0 ? content.length : lineEnd).trim()
        )
          continue;
        additions.push({ ...reference, start: from + reference.start, end: from + reference.end });
      }
    }
    // Resolve ordered offsets in one source pass, without a prefix copy for every player/link.
    let line = 0,
      lineStart = 0,
      newline = source.indexOf('\n');
    const position = (offset: number) => {
      while (newline >= 0 && newline < offset) {
        line++;
        lineStart = newline + 1;
        newline = source.indexOf('\n', lineStart);
      }
      return { offset, line, col: offset - lineStart };
    };
    const seen = new Set(references.map((reference) => reference.position.start.offset));
    for (const reference of additions.toSorted((a, b) => a.start - b.start)) {
      if (seen.has(reference.start)) continue;
      seen.add(reference.start);
      references.push({
        link: reference.target,
        original: reference.raw,
        displayText: reference.label ?? reference.target,
        position: { start: position(reference.start), end: position(reference.end) },
      });
    }
  }
  return {
    ...parsed,
    markdownBlocks: markdownBlocks ?? parseMarkdownBlocks(source),
    references: references.toSorted((a, b) => a.position.start.offset - b.position.start.offset),
  };
}
