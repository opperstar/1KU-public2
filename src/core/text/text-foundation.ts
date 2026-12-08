import * as icu4xRuntime from './icu4x/runtime';

const getIcu4xRuntime = () => icu4xRuntime;

/**
 * OWNER CONTRACT — Text Foundation
 *
 * Owns: shared locale-independent Unicode primitives consumed by Core/product Owners.
 * Does not own: Tag/Search/Query/Markdown/Fuzzy product semantics or canonical migration policy.
 * Inputs: plain JavaScript strings.
 * Outputs: deterministic Unicode primitive results backed by the current ICU4X runtime artifact.
 * Extension path: add a primitive here only when a real downstream requirement needs it.
 * Consumer rule: product Owners import from `@/core/text`; they do not import ICU4X/WASM/Diplomat.
 * @hard-rule Production's canonical esbuild ICU adapter defers getIcu4xRuntime synchronously.
 * It loads the same official entry/FFI initialization once per realm; no Proxy or Unicode fallback.
 */
export function caseFold(text: string): string {
  return getIcu4xRuntime().icu4xCaseFold(text);
}

export function normalizeNfc(text: string): string {
  return getIcu4xRuntime().icu4xNormalizeNfc(text);
}

export function normalizeNfd(text: string): string {
  return getIcu4xRuntime().icu4xNormalizeNfd(text);
}

export function normalizeNfkd(text: string): string {
  return text.normalize('NFKD');
}

export function lowercase(text: string): string {
  return text.toLowerCase();
}

export function segmentWordBreaks(text: string): readonly number[] {
  return getIcu4xRuntime().icu4xSegmentWordBreaks(text);
}

export function segmentGraphemeBreaks(text: string): readonly number[] {
  return getIcu4xRuntime().icu4xSegmentGraphemeBreaks(text);
}
