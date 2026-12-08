/**
 * @hard-rule This Owner shares one parsed Core sheet across mounted roots in a Document.
 * Owns adoption bookkeeping and dropping the cache after the last owned root exits.
 * Does not own CSS generation, Theme policy, Host styles or module-code unloading.
 * Consumers use get/adopt/clear together; never cache or clear sheets in a page.
 * Extend these existing interfaces for new root consumers, not a second style lifecycle.
 */
type StyleRoot = Document | ShadowRoot;
const rootDocument = (root: StyleRoot) => root.ownerDocument ?? (root as Document);

export type IkuStyleKind = 'core' | 'editor' | 'spreadsheet' | 'word' | 'presentation';
export interface IkuStyleSheet {
  readonly kind: IkuStyleKind;
  readonly sheet: CSSStyleSheet;
}
export class IkuConstructedStyleSheetUnsupportedError extends Error {
  constructor(detail: string) {
    super(`IKU_CONSTRUCTED_STYLESHEET_UNSUPPORTED:${detail}`);
    this.name = 'IkuConstructedStyleSheetUnsupportedError';
  }
}
interface Entry {
  readonly realm: new () => CSSStyleSheet;
  readonly value: IkuStyleSheet;
  readonly text: string;
  readonly roots: WeakMap<StyleRoot, { implicit: boolean; users: number }>;
  count: number;
}

/** Bootstrap injects this same text-free instance into Host and Workspace cold consumers. */
export function createIkuStyleSheets() {
  const documents = new WeakMap<Document, Map<IkuStyleKind, Entry>>();
  const releaseUnused = (document: Document, kind: IkuStyleKind, entry: Entry) => {
    const cache = documents.get(document);
    if (entry.count === 0 && cache?.get(kind) === entry) {
      cache.delete(kind);
      if (!cache.size) documents.delete(document);
    }
  };
  const removeUnusedRoot = (root: StyleRoot, entry: Entry) => {
    const usage = entry.roots.get(root);
    if (!usage || usage.implicit || usage.users) return;
    try {
      root.adoptedStyleSheets = root.adoptedStyleSheets.filter(
        (sheet) => sheet !== entry.value.sheet,
      );
    } finally {
      entry.roots.delete(root);
      entry.count--;
      releaseUnused(rootDocument(root), entry.value.kind, entry);
    }
  };
  const attach = (root: StyleRoot, value: IkuStyleSheet) => {
    const document = rootDocument(root);
    const entry = documents.get(document)?.get(value.kind);
    if (entry?.value !== value) throw new Error('IKU_STYLESHEET_OWNER_DOCUMENT_REQUIRED');
    if (!('adoptedStyleSheets' in root)) {
      releaseUnused(document, value.kind, entry);
      throw new IkuConstructedStyleSheetUnsupportedError('Root.adoptedStyleSheets');
    }
    try {
      if (!root.adoptedStyleSheets.includes(value.sheet))
        root.adoptedStyleSheets = [...root.adoptedStyleSheets, value.sheet];
    } catch (cause) {
      releaseUnused(document, value.kind, entry);
      throw cause;
    }
    let usage = entry.roots.get(root);
    if (!usage) {
      usage = { implicit: false, users: 0 };
      entry.roots.set(root, usage);
      entry.count++;
    }
    return { entry, usage };
  };
  return {
    get(document: Document, kind: IkuStyleKind, text: string): IkuStyleSheet {
      const Constructor: (new () => CSSStyleSheet) | undefined =
        document.defaultView?.CSSStyleSheet;
      if (typeof Constructor !== 'function')
        throw new IkuConstructedStyleSheetUnsupportedError('CSSStyleSheet');
      let cache = documents.get(document);
      const cached = cache?.get(kind);
      if (cached?.realm === Constructor) {
        if (cached.text !== text) throw new Error('IKU_STYLESHEET_SOURCE_CONFLICT:' + kind);
        return cached.value;
      }
      if (cached?.count) throw new Error('IKU_STYLESHEET_REALM_CHANGED');
      const startedAt = performance.now();
      const sheet = new Constructor();
      if (typeof sheet.replaceSync !== 'function')
        throw new IkuConstructedStyleSheetUnsupportedError(kind + '.replaceSync');
      try {
        sheet.replaceSync(text);
      } catch (cause) {
        throw new Error('IKU_CONSTRUCTED_STYLESHEET_PARSE_FAILED:' + kind, { cause });
      }
      const value = Object.freeze({ kind, sheet });
      if (!cache) {
        cache = new Map();
        documents.set(document, cache);
      }
      cache.set(kind, { realm: Constructor, value, text, roots: new WeakMap(), count: 0 });
      performance.measure('1KU startup: ' + kind + '-style.replaceSync', {
        start: startedAt,
        end: performance.now(),
      });
      return value;
    },
    adopt(root: StyleRoot, value: IkuStyleSheet) {
      attach(root, value).usage.implicit = true;
    },
    /** Independent components may share one root; each closes only its own adoption. */
    retain(root: StyleRoot, value: IkuStyleSheet) {
      const { entry, usage } = attach(root, value);
      usage.users++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        usage.users--;
        removeUnusedRoot(root, entry);
      };
    },
    clear(root: StyleRoot, kind: IkuStyleKind) {
      const entry = documents.get(rootDocument(root))?.get(kind);
      const usage = entry?.roots.get(root);
      if (!entry || !usage) return;
      usage.implicit = false;
      removeUnusedRoot(root, entry);
    },
  };
}
export type IkuStyleSheets = ReturnType<typeof createIkuStyleSheets>;
