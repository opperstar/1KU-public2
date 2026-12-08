/** Lightweight recipe identities; cache retirement must not load a decoder. */
// SHA-512 content paths exceed Windows browser file-path limits in the Main partition.
export const MEDIA_CACHE_CONTENT_ALGORITHM = 'sha256';
export const CARD_POSTER_MAX_EDGE = 512;
export const CARD_POSTER_RECIPE_VERSION = 'card-cover-v4-native-oriented-static-pica-max512-q82';
export const VIDEO_POSTER_RECIPE_VERSION = 'video-card-v5-compat-mp4-approx60-webp-max512-q82';
export const PDF_POSTER_RECIPE_VERSION = 'pdf-card-v1-pdfium-2.15.1-page1-webp-max512-q82';
// PDFium's wasm32 FPDF_FILEACCESS stores its file length as an unsigned long.
export const PDF_POSTER_MAX_INPUT_BYTES = 0xffffffff;
export const CARD_POSTER_RECIPES = [
  CARD_POSTER_RECIPE_VERSION,
  VIDEO_POSTER_RECIPE_VERSION,
  PDF_POSTER_RECIPE_VERSION,
] as const;
export const VIDEO_POSTER_FRAME = 60;

/** Convert the existing frame choice to a seek offset; unknown timing uses the first frame. */
export function videoPosterOffset(frameRate: number, frameCount = VIDEO_POSTER_FRAME): number {
  return Number.isFinite(frameRate) && frameRate > 0
    ? Math.max(0, Math.min(VIDEO_POSTER_FRAME, frameCount) - 1) / frameRate
    : 0;
}
export const WAVEFORM_RECIPE_VERSION = 'audio-waveform-v3-mediabunny-sparse1024-rms-json';
