import { formatDate, formatNumber, releaseFormatters } from './format';
import type { i18n } from 'i18next';
import { SOURCE_LOCALE, SOURCE_MESSAGES } from './source-locale';
import type {
  RuntimeMessageDescriptor,
  MessagePlaceholderType,
  MessageValues,
} from './message-contract';

export type MessageCatalog = Readonly<Record<string, string>>;

/** One data entry registers a language for lookup, loading and the existing menu. */
export const MESSAGE_LOCALES = {
  'zh-CN': {
    label: SOURCE_MESSAGES.languageChinese,
    aliases: ['zh', 'zh-hans', 'zh-hans-cn'],
    direction: 'ltr',
    load: async (): Promise<MessageCatalog> => ({}),
  },
  en: {
    label: SOURCE_MESSAGES.languageEnglishPartial,
    aliases: [],
    direction: 'ltr',
    load: async (): Promise<MessageCatalog> => (await import('./locales/en')).readCatalog(),
  },
} as const;

export type MessageLocale = keyof typeof MESSAGE_LOCALES;

export function resolveMessageLocale(value: string | undefined): MessageLocale {
  const tag = value?.replaceAll('_', '-').toLowerCase();
  const entries = Object.entries(MESSAGE_LOCALES) as [
    MessageLocale,
    { aliases: readonly string[] },
  ][];
  return (
    entries.find(
      ([locale, entry]) => locale.toLowerCase() === tag || entry.aliases.includes(tag ?? ''),
    )?.[0] ??
    entries.find(([locale]) => locale.toLowerCase() === tag?.split('-')[0])?.[0] ??
    'en'
  );
}

function formatValue(type: MessagePlaceholderType, value: unknown, locale: string): string {
  if (type === 'number') {
    if (typeof value !== 'number') throw new Error('I18N_PLACEHOLDER_NUMBER_REQUIRED');
    return formatNumber(value, locale);
  }
  if (type === 'date') {
    if (!(value instanceof Date) && typeof value !== 'number') {
      throw new Error('I18N_PLACEHOLDER_DATE_REQUIRED');
    }
    return formatDate(value, locale);
  }
  if (typeof value !== 'string') throw new Error('I18N_PLACEHOLDER_STRING_REQUIRED');
  return value;
}

function renderTemplate(
  template: string,
  descriptor: RuntimeMessageDescriptor,
  values: MessageValues,
  locale: string,
): string {
  return template.replaceAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const type = descriptor.placeholders?.[name];
    if (!type) throw new Error(`I18N_UNKNOWN_PLACEHOLDER:${descriptor.id}:${name}`);
    if (!(name in values)) throw new Error(`I18N_PLACEHOLDER_MISSING:${descriptor.id}:${name}`);
    return formatValue(type, values[name], locale);
  });
}

/**
 * OWNER CONTRACT — i18n renders stable message identity, source fallback and typed values.
 * Translation extraction owns author metadata; this renderer consumes only runtime fields.
 * Demand-loaded i18next owns language resources/events; original View leases own their lifetime.
 */
export function createMessageRenderer(
  catalog: MessageCatalog = {},
  locale: string = SOURCE_LOCALE,
) {
  return (descriptor: RuntimeMessageDescriptor, values: MessageValues = {}): string =>
    renderTemplate(catalog[descriptor.id] ?? descriptor.defaultMessage, descriptor, values, locale);
}

interface MessageScope {
  users: number;
  closed: boolean;
  request: number;
  engine: i18n | null;
  ready: Promise<i18n>;
}

let scope: MessageScope | null = null;

/** Read the retained application's selection; native format consumers do not own a second setting. */
export function getMessageLocale(hostLanguage: string): MessageLocale;
export function getMessageLocale(): MessageLocale | undefined;
export function getMessageLocale(hostLanguage?: string): MessageLocale | undefined {
  const language = scope?.engine?.language ?? hostLanguage;
  return language === undefined ? undefined : resolveMessageLocale(language);
}

/** One catalog entry for the retained engine and native immutable presentation projections. */
export async function loadMessageCatalog(locale: string): Promise<MessageCatalog> {
  const selected = resolveMessageLocale(locale);
  const catalog = await MESSAGE_LOCALES[selected].load();
  if (selected === SOURCE_LOCALE || selected === 'en') return catalog;
  return { ...(await MESSAGE_LOCALES.en.load()), ...catalog };
}

export function retainMessageRuntime() {
  if (!scope) {
    const created: MessageScope = {
      users: 0,
      closed: false,
      request: 0,
      engine: null,
      ready: import('i18next').then(async ({ createInstance }) => {
        const engine = createInstance();
        await engine.init({
          lng: SOURCE_LOCALE,
          fallbackLng: SOURCE_LOCALE,
          supportedLngs: Object.keys(MESSAGE_LOCALES),
          keySeparator: false,
          returnEmptyString: false,
          resources: {},
          initAsync: false,
        });
        if (created.closed) throw new Error('I18N_RUNTIME_RELEASED');
        created.engine = engine;
        return engine;
      }),
    };
    scope = created;
  }
  const current = scope;
  current.users++;
  let released = false;
  const assertActive = () => {
    if (released || current.closed) throw new Error('I18N_RUNTIME_RELEASED');
  };
  return {
    ready: current.ready,
    async prepare(locale: MessageLocale): Promise<void> {
      const engine = await current.ready;
      assertActive();
      if (!engine.hasResourceBundle(locale, 'translation')) {
        const catalog = await loadMessageCatalog(locale);
        assertActive();
        engine.addResourceBundle(locale, 'translation', catalog);
      }
    },
    async changeLanguage(locale: MessageLocale): Promise<void> {
      const request = ++current.request;
      await this.prepare(locale);
      assertActive();
      if (request !== current.request) return;
      const engine = await current.ready;
      assertActive();
      if (engine.language === locale) return;
      const previous = engine.language;
      await engine.changeLanguage(locale);
      if (previous !== locale) engine.removeResourceBundle(previous, 'translation');
    },
    release(): void {
      if (released) return;
      released = true;
      if (--current.users) return;
      current.closed = true;
      current.request++;
      current.engine?.off('languageChanged');
      for (const locale of Object.keys(MESSAGE_LOCALES))
        current.engine?.removeResourceBundle(locale, 'translation');
      current.engine = null;
      if (scope === current) scope = null;
      releaseFormatters();
    },
  };
}

export function msg(descriptor: RuntimeMessageDescriptor, values: MessageValues = {}): string {
  const engine = scope?.engine;
  const template = engine
    ? engine.t(descriptor.id, { defaultValue: descriptor.defaultMessage, skipInterpolation: true })
    : descriptor.defaultMessage;
  return renderTemplate(template, descriptor, values, engine?.language ?? SOURCE_LOCALE);
}
