/**
 * OWNER CONTRACT
 * D03 media foundation has one public entry at @/sources/media.
 * Owns media metadata, derived preview/waveform, sparse frames and the approved decoder playback port.
 * Does not own Product identity/schema, DB truth, player controls, desktop windows, scheduling or Host paths.
 * @hard-rule Consumers use this demand-loaded entry, not heavy implementations or dependency APIs.
 * Native module caching reuses implementations; this entry adds no cache, queue or runtime Owner.
 * Extend this Owner/public contract instead of creating consumer-local media parsing/preview paths.
 */
import { isLegacyVideoContainer } from './media-file-admission';

export type {
  AudioMetadataFacts,
  ImageMetadataFacts,
  MediaFileInput,
  MediaProbeResult,
  VideoMetadataFacts,
} from './media-probe';
export type {
  VideoFrameAccess,
  VideoFrameAccessResult,
  VideoFrameLease,
} from './video-frame-access';
export type {
  CoverPreviewInput,
  CoverPreviewMode,
  ImagePreviewInput,
  ImagePreviewResult,
  ImagePreviewSession,
} from './image-preview';
export type { AudioWaveformInput, AudioWaveformResult } from './audio-waveform';
export type {
  SystemFfmpegFrame,
  SystemFfmpegPort,
  SystemFfmpegSettingsPort,
  SystemFfmpegStatus,
} from './system-ffmpeg-port';
export {
  CARD_POSTER_RECIPE_VERSION,
  MEDIA_CACHE_CONTENT_ALGORITHM,
  VIDEO_POSTER_RECIPE_VERSION,
  WAVEFORM_RECIPE_VERSION,
} from './card-poster-recipe';

export { imagePreviewAnimationMimeType, imagePreviewMimeType } from './image-preview-formats';
export type { VideoPlaybackElement, VideoPlaybackLease } from './video-playback';
export {
  MEDIA_COVER_DECODE_CONCURRENCY,
  queueCoverDecode,
  waitForCoverQueueCapacity,
} from './cover-decode-queue';

export async function openVideoPlayback(
  input: import('./media-file-admission').MediaFileInput,
  document: Document,
  signal?: AbortSignal,
  loop = false,
) {
  return (await import('./video-playback')).openVideoPlayback(input, document, signal, loop);
}

export async function probeMediaFile(input: import('./media-probe').MediaFileInput) {
  return (await import('./media-probe')).probeMediaFile(input);
}

export async function needsCompatibilityVideo(input: import('./media-probe').MediaFileInput) {
  input.signal?.throwIfAborted();
  if (isLegacyVideoContainer(input.sourcePath)) return true;
  if (!/\.(mp4|m4v)$/iu.test(input.sourcePath)) return false;
  return (await import('./video-frame-access')).probeMp4VideoCompatibility(input);
}

export async function openVideoFrameAccess(input: import('./media-probe').MediaFileInput) {
  return (await import('./video-frame-access')).openVideoFrameAccess(input);
}

export async function ensureAudioWaveform(input: import('./audio-waveform').AudioWaveformInput) {
  const session = await createImagePreviewSession();
  try {
    return await session.ensureAudioWaveform(input);
  } finally {
    await session.dispose();
  }
}

export async function retireWaveformCacheVersion(
  ...args: Parameters<typeof import('./derived-media-cache').retireWaveformCacheVersion>
) {
  return (await import('./derived-media-cache')).retireWaveformCacheVersion(...args);
}

export async function verifyDerivedCacheDigest(
  ...args: Parameters<typeof import('./derived-media-cache').verifyDerivedCacheDigest>
) {
  return (await import('./derived-media-cache')).verifyDerivedCacheDigest(...args);
}

export async function createImagePreviewSession(
  systemFfmpeg?: import('./system-ffmpeg-port').SystemFfmpegPort,
) {
  return (await import('./image-preview')).createImagePreviewSession(systemFfmpeg);
}

export async function maintainCardPosterCache(cacheRoot: string, audioCacheRoot?: string) {
  return (await import('./image-preview')).maintainCardPosterCache(cacheRoot, audioCacheRoot);
}
