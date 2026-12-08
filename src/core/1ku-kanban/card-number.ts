/** At most 15 digits keeps every match a safe integer. */
const CARD_NUMBER_REF = /^#?(\d{1,15})$/;

/** "#142" or "142" -> 142. Anything else (including 0, or a card id)
 *  -> null. Surrounding whitespace is ignored. */
export function parseCardNumberRef(s: string): number | null {
  const m = CARD_NUMBER_REF.exec(s.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n > 0 ? n : null;
}

/** 142 -> "#142". */
export function formatCardNumber(n: number): string {
  return `#${n}`;
}
