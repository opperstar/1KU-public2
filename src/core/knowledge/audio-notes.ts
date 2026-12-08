/** Per-reference Markdown annotations; playback and file settings remain separate Owners. */
export interface AudioNote {
  readonly seconds: number;
  readonly text: string;
  /** Right-column content; the historical name does not prescribe a subtitle role. */
  readonly subtitle?: string;
}
export interface AudioNotes {
  readonly remark: string;
  readonly entries: readonly AudioNote[];
}
/** One source search occurrence, relative to its original remark or timestamp field. */
export interface AudioNotesSearchTarget {
  readonly column: 'remark' | 'text' | 'subtitle';
  readonly index: number;
  readonly from: number;
  readonly to: number;
  readonly value: string;
}
export interface AudioNotesMarkdownCodec {
  format(notes: AudioNotes): string;
  parse(source: string): AudioNotes;
  searchRange(
    source: string,
    target: AudioNotesSearchTarget,
  ): { from: number; to: number } | undefined;
}
/** Only whitespace/zero-width placeholders are empty; Markdown punctuation remains content. */
export function hasAudioNoteContent(text: string | undefined): boolean {
  return !!text?.replace(/[\u200B-\u200D\u2060]/g, '').trim();
}
/** Import left; migrate legacy single-column notes once and never overwrite occupied cells. */
export function appendAudioSubtitles(
  notes: AudioNotes,
  subtitles: readonly AudioNote[],
): AudioNotes {
  if (!subtitles.length) return notes;
  const hasRightColumn = notes.entries.some((entry) => entry.subtitle !== undefined);
  const entries = notes.entries.map((entry) =>
    !hasRightColumn && hasAudioNoteContent(entry.text)
      ? { ...entry, text: '', subtitle: entry.text }
      : entry,
  );
  const available = new Map<number, { indices: number[]; used: number }>();
  entries.forEach((entry, index) => {
    if (hasAudioNoteContent(entry.text)) return;
    let group = available.get(entry.seconds);
    if (!group) available.set(entry.seconds, (group = { indices: [], used: 0 }));
    group.indices.push(index);
  });
  for (const subtitle of subtitles) {
    const group = available.get(subtitle.seconds);
    const index = group?.indices[group.used++];
    // Keep column identity even while displayed as single, so later imports do not move captions.
    if (index !== undefined)
      entries[index] = {
        ...entries[index]!,
        text: subtitle.text,
        subtitle: entries[index]!.subtitle ?? '',
      };
    else entries.push({ seconds: subtitle.seconds, text: subtitle.text, subtitle: '' });
  }
  return { ...notes, entries: entries.toSorted((a, b) => a.seconds - b.seconds) };
}
export const EMPTY_AUDIO_NOTES: AudioNotes = Object.freeze({
  remark: '',
  entries: Object.freeze([]),
});
export const AUDIO_FILE_EXTENSIONS = [
  'mp3',
  'm4a',
  'aac',
  'wav',
  'flac',
  'ogg',
  'oga',
  'opus',
  'weba',
] as const;
export const AUDIO_SUBTITLE_FILE_EXTENSIONS = [
  'srt',
  'vtt',
  'sbv',
  'lrc',
  'ass',
  'ssa',
  'smi',
  'json',
  'json3',
  'txt',
] as const;
export function isAudioFilePath(path: string): boolean {
  return AUDIO_FILE_EXTENSIONS.some((extension) => path.toLowerCase().endsWith(`.${extension}`));
}
function formatClockTime(seconds: number, padLeading: boolean): string {
  const whole = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const minutes = Math.floor(whole / 60);
  const leading = String(minutes < 60 ? minutes : Math.floor(minutes / 60));
  const head = padLeading ? leading.padStart(2, '0') : leading;
  const tail = String(whole % 60).padStart(2, '0');
  return minutes < 60
    ? `${head}:${tail}`
    : `${head}:${String(minutes % 60).padStart(2, '0')}:${tail}`;
}

export function formatAudioTime(seconds: number): string {
  return formatClockTime(seconds, false);
}

export function formatMediaDuration(seconds: number): string {
  return formatClockTime(seconds, true);
}
