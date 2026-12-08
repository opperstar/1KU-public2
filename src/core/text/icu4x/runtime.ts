import {
  CaseMapper,
  ComposingNormalizer,
  DecomposingNormalizer,
  GraphemeClusterSegmenter,
  WordSegmenter,
} from 'icu';

/**
 * @hard-rule — qualified ICU bindings behind the Core Text interface.
 * Owns: demand-created primitive bindings, reused within the current realm.
 * Does not own: product recipes or alternate Unicode implementations.
 * Extend the Core Text interface; consumers must not import bindings directly.
 */
let caseMapper: CaseMapper | undefined;
let nfcNormalizer: ComposingNormalizer | undefined;
let nfdNormalizer: DecomposingNormalizer | undefined;
let graphemeSegmenter: GraphemeClusterSegmenter | undefined;
let wordSegmenter: WordSegmenter | undefined;

export function icu4xCaseFold(text: string): string {
  return (caseMapper ??= new CaseMapper()).fold(text);
}

export function icu4xNormalizeNfc(text: string): string {
  return (nfcNormalizer ??= ComposingNormalizer.createNfc()).normalize(text);
}

export function icu4xNormalizeNfd(text: string): string {
  return (nfdNormalizer ??= DecomposingNormalizer.createNfd()).normalize(text);
}

export function icu4xSegmentWordBreaks(text: string): readonly number[] {
  const iterator = (wordSegmenter ??= WordSegmenter.createAuto()).segment(text);
  const breaks: number[] = [];
  for (let index = iterator.next(); index !== -1; index = iterator.next()) {
    breaks.push(index);
    if (breaks.length > text.length + 1) throw new Error('ICU4X_SEGMENTATION_LOOP');
  }
  return breaks;
}

export function icu4xSegmentGraphemeBreaks(text: string): readonly number[] {
  const iterator = (graphemeSegmenter ??= new GraphemeClusterSegmenter()).segment(text);
  const breaks: number[] = [];
  for (let index = iterator.next(); index !== -1; index = iterator.next()) {
    breaks.push(index);
    if (breaks.length > text.length + 1) throw new Error('ICU4X_SEGMENTATION_LOOP');
  }
  return breaks;
}
