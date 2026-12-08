import { lstat, open, realpath } from 'node:fs/promises';

export const LEGACY_VIDEO_CODECS = new Map([
  [12, 'mpeg4'],
  [14, 'msmpeg4'],
  [15, 'msmpeg4'],
  [16, 'msmpeg4'],
  [7, 'mjpeg'],
  [27, 'h264'],
]);
export const LEGACY_AUDIO_CODECS = new Map([
  [86017, 'mp3'],
  [86018, 'aac'],
  [65536, 'pcm'],
]);

export function isLegacyVideoContainer(path: string): boolean {
  return /\.(avi|flv)$/iu.test(path);
}

export function isLegacyFfmpegCover(path: string, codec?: string): boolean {
  if (!codec || !isLegacyVideoContainer(path)) return false;
  return /\.flv$/iu.test(path)
    ? codec === 'h264'
    : [...LEGACY_VIDEO_CODECS.values()].includes(codec);
}

/** Shared D03 input facts supplied by the caller that discovered the local file. */
export interface MediaFileInput {
  readonly sourcePath: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** The Host already resolved this absolute path and read its exact filesystem facts. */
  readonly qualifiedSource?: true;
  readonly signal?: AbortSignal;
  /** An explicitly invalidated Product version; ordinary reads never request a rebuild. */
  readonly refresh?:
    | { readonly version: string; readonly isCurrent: () => Promise<boolean> }
    | undefined;
}

export interface ReadyMediaFileAdmission {
  readonly status: 'ready';
  readonly sourceRealPath: string;
}

export interface UnsupportedMediaFileAdmission {
  readonly status: 'unsupported';
}

export interface StaleMediaFileAdmission {
  readonly status: 'stale';
}

export interface IoErrorMediaFileAdmission {
  readonly status: 'io-error';
  readonly failure: string;
}

export type MediaFileAdmissionResult =
  | ReadyMediaFileAdmission
  | UnsupportedMediaFileAdmission
  | StaleMediaFileAdmission
  | IoErrorMediaFileAdmission;

export type MediaFilePostflightResult =
  | { readonly status: 'unchanged' }
  | StaleMediaFileAdmission
  | IoErrorMediaFileAdmission;

export function mediaIoFailure(cause: unknown): string {
  if (cause && typeof cause === 'object' && 'code' in cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return cause instanceof Error ? cause.name : 'UNKNOWN_MEDIA_IO_ERROR';
}

export function isMediaIoError(cause: unknown): boolean {
  return Boolean(
    cause && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string',
  );
}

export async function readLocalMediaRange(
  input: Pick<MediaFileInput, 'sourcePath' | 'signal'>,
  start: number,
  end: number,
): Promise<Uint8Array> {
  input.signal?.throwIfAborted();
  const length = end - start;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || length <= 0) {
    throw new RangeError('D03_LOCAL_MEDIA_RANGE_INVALID');
  }

  const handle = await open(input.sourcePath, 'r');
  try {
    input.signal?.throwIfAborted();
    const bytes = new Uint8Array(length);
    const { bytesRead } = await handle.read(bytes, 0, length, start);
    input.signal?.throwIfAborted();
    return bytesRead === bytes.byteLength ? bytes : bytes.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function matchesCallerFacts(
  stats: Awaited<ReturnType<typeof lstat>>,
  input: MediaFileInput,
): boolean {
  const observedMtimeMs = Number(stats.mtimeMs);
  const mtimeMatches =
    !input.qualifiedSource && Number.isInteger(input.mtimeMs)
      ? Math.round(observedMtimeMs) === input.mtimeMs
      : observedMtimeMs === input.mtimeMs;
  return stats.size === input.size && mtimeMatches;
}

export async function preflightMediaFile(input: MediaFileInput): Promise<MediaFileAdmissionResult> {
  try {
    const stats = await lstat(input.sourcePath);
    if (!stats.isFile() || stats.isSymbolicLink()) return { status: 'unsupported' };
    if (!matchesCallerFacts(stats, input)) return { status: 'stale' };
    const sourceRealPath = await realpath(input.sourcePath);
    return { status: 'ready', sourceRealPath };
  } catch (cause) {
    return { status: 'io-error', failure: mediaIoFailure(cause) };
  }
}

export async function postflightMediaFile(
  input: MediaFileInput,
): Promise<MediaFilePostflightResult> {
  try {
    const stats = await lstat(input.sourcePath);
    if (!stats.isFile() || stats.isSymbolicLink()) return { status: 'stale' };
    if (!matchesCallerFacts(stats, input)) return { status: 'stale' };
    return { status: 'unchanged' };
  } catch (cause) {
    return { status: 'io-error', failure: mediaIoFailure(cause) };
  }
}
