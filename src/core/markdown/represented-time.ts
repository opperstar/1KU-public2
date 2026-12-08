/**
 * OWNER CONTRACT — shared represented DATE/DATETIME calendar semantics.
 * Owns validation and represented-component query keys only; it does not own timezone policy,
 * parsing of Markdown/YAML, Product persistence, or Query pagination/grouping semantics.
 */
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const ISO_DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(?:Z|[+-](\d{2}):(\d{2}))?$/u;

function validCalendarDateParts(year: number, month: number, day: number): boolean {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth[month - 1]!;
}

export function isRepresentedDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  return validCalendarDateParts(Number(match[1]), Number(match[2]), Number(match[3]));
}

function representedDateTimeMatch(value: unknown): RegExpExecArray | null {
  if (typeof value !== 'string') return null;
  const match = ISO_DATETIME.exec(value);
  if (!match) return null;
  if (!validCalendarDateParts(Number(match[1]), Number(match[2]), Number(match[3]))) return null;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  const offsetHour = match[8] === undefined ? 0 : Number(match[8]);
  const offsetMinute = match[9] === undefined ? 0 : Number(match[9]);
  if (hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return null;
  return match;
}

export function isRepresentedDateTime(value: unknown): value is string {
  return representedDateTimeMatch(value) !== null;
}

export function representedDateTimeQueryKey(value: string): string {
  const match = representedDateTimeMatch(value);
  if (!match) throw new Error('REPRESENTED_DATETIME_INVALID');
  const second = match[6] ?? '00';
  const fraction = (match[7] ?? '').replace(/0+$/u, '');
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${second}${fraction ? `.${fraction}` : ''}`;
}

export function representedTemporalQueryKey(kind: 'DATE' | 'DATETIME', value: string): string {
  if (kind === 'DATE') {
    if (!isRepresentedDate(value)) throw new Error('REPRESENTED_DATE_INVALID');
    return value;
  }
  return representedDateTimeQueryKey(value);
}
