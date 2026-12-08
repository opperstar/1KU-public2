import { SOURCE_LOCALE } from './source-locale';

// Registration consumes message labels, not native formatting resources.
let numberFormatter: Intl.NumberFormat | undefined;
let dateTimeFormatter: Intl.DateTimeFormat | undefined;
let relativeTimeFormatter: Intl.RelativeTimeFormat | undefined;
let relativeDayFormatter: Intl.RelativeTimeFormat | undefined;
const regionFormatters = new Map<string, Intl.DisplayNames>();
let searchableRegions: ReadonlyMap<string, readonly string[]> | undefined;
let formatterLocale: string = SOURCE_LOCALE;
const DAY_MS = 86_400_000;

export function releaseFormatters(): void {
  numberFormatter = undefined;
  dateTimeFormatter = undefined;
  relativeTimeFormatter = undefined;
  relativeDayFormatter = undefined;
  regionFormatters.clear();
  searchableRegions = undefined;
}

export function formatRegionName(code: string, locale: string = SOURCE_LOCALE): string | undefined {
  if (!/^[A-Z]{2}$/u.test(code)) return undefined;
  const displayLocale = locale === 'zh-CN' ? 'zh-CN' : 'en';
  let formatter = regionFormatters.get(displayLocale);
  if (!formatter) {
    formatter = new Intl.DisplayNames(displayLocale, { type: 'region', fallback: 'none' });
    regionFormatters.set(displayLocale, formatter);
  }
  return formatter.of(code);
}

export function resolveRegionCodesForQuery(query: string): readonly string[] {
  const key = query.trim().normalize('NFC').toLowerCase();
  if (!key) return [];
  if (!searchableRegions) {
    const regions = new Map<string, string[]>();
    for (let first = 65; first <= 90; first++) {
      for (let second = 65; second <= 90; second++) {
        const code = String.fromCharCode(first, second);
        const labels = [formatRegionName(code, 'en'), formatRegionName(code, 'zh-CN')];
        if (!labels.some(Boolean)) continue;
        for (const alias of new Set(
          [code, ...labels].flatMap((label) =>
            label ? [label.normalize('NFC').toLowerCase()] : [],
          ),
        )) {
          const codes = regions.get(alias);
          if (codes) codes.push(code);
          else regions.set(alias, [code]);
        }
      }
    }
    searchableRegions = regions;
  }
  return searchableRegions.get(key) ?? [];
}

function useFormatterLocale(locale: string): void {
  if (formatterLocale === locale) return;
  releaseFormatters();
  formatterLocale = locale;
}

export function formatNumber(value: number, locale: string = SOURCE_LOCALE): string {
  useFormatterLocale(locale);
  return (numberFormatter ??= new Intl.NumberFormat(locale)).format(value);
}

export function formatDate(value: Date | number, locale: string = SOURCE_LOCALE): string {
  useFormatterLocale(locale);
  return (dateTimeFormatter ??= new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
  })).format(value);
}

export function formatRelativeDate(
  value: Date | number,
  now: Date | number = Date.now(),
  locale: string = SOURCE_LOCALE,
): string {
  useFormatterLocale(locale);
  const date = new Date(value);
  const current = new Date(now);
  const day = Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
  const currentDay =
    Date.UTC(current.getFullYear(), current.getMonth(), current.getDate()) / DAY_MS;
  const daysAgo = Math.max(0, currentDay - day);

  if (daysAgo < 2) {
    return (relativeDayFormatter ??= new Intl.RelativeTimeFormat(locale, {
      numeric: 'auto',
    })).format(-daysAgo, 'day');
  }
  const formatter = (relativeTimeFormatter ??= new Intl.RelativeTimeFormat(locale, {
    numeric: 'always',
  }));
  if (daysAgo < 30) return formatter.format(-daysAgo, 'day');

  const monthsAgo = Math.floor(daysAgo / 30);
  if (monthsAgo < 12) return formatter.format(-monthsAgo, 'month');
  return formatter.format(-Math.floor(monthsAgo / 12), 'year');
}
