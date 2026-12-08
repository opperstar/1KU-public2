/** Original native attachment facts shared across cold consumers; never another View lifecycle. */
import type { MarkdownView } from 'obsidian';
import type { NativeFeatureSource } from '@/core/preferences/native-feature-selection';
import type { NativeMarkdownStyleTarget } from './native-markdown-presentation';
import type { readNativeAudioDocument } from './native-audio-references';

export interface NativeMarkdownLinkSurface extends HTMLElement {
  ikuLivePreviewImageSource?: (image: HTMLElement) => string | undefined;
}

export function nativeMarkdownWidget(element: Element) {
  const widget = (
    element as Element & {
      cmTile?: { widget?: { containerEl?: Element; start?: number; end?: number } };
    }
  ).cmTile?.widget;
  return widget?.containerEl === element ? widget : undefined;
}

const explicitMarkdownImages = new WeakMap<HTMLElement, string>();

/** Obsidian may run postprocessors before the rendered section enters its owning view. */
export function rememberExplicitMarkdownImagePaths(section: HTMLElement) {
  if (section.isConnected && !section.closest('[data-iku-native-md]')) return;
  for (const image of section.querySelectorAll<HTMLElement>('img[src]')) {
    const source = image.getAttribute('src');
    if (source && /^file:/iu.test(source)) explicitMarkdownImages.set(image, source);
  }
}

export function explicitMarkdownImagePath(image: HTMLElement) {
  return explicitMarkdownImages.get(image);
}

export interface NativeMarkdownSurface {
  readonly view: MarkdownView;
  readonly source: NativeFeatureSource;
  readonly content: HTMLElement;
  readonly signal?: AbortSignal | undefined;
  readonly trackExit?: ((completion: Promise<void>) => void) | undefined;
}
export interface NativeMarkdownSurfaceHost {
  resolve(element: Element): NativeMarkdownSurface | undefined;
  readAudioDocument(
    view: MarkdownView,
    source: string,
  ): ReturnType<typeof readNativeAudioDocument> | undefined;
  attachField(
    view: MarkdownView,
    target: NativeMarkdownStyleTarget,
  ): { synchronize(): void; dispose(): void };
}
export interface NativePresentationContext {
  readonly controls: import('./native-markdown-status-bar').NativeMarkdownHost;
  readonly styles: import('./style-sheets').IkuStyleSheets;
  readonly views: import('./native-markdown-views').NativeMarkdownViews;
  readonly splitMarkdownLinks?: import('./native-markdown-links').NativeMarkdownLinkPort;
}
export interface NativeMarkdownBindings {
  readonly surfaces: NativeMarkdownSurfaceHost;
  readonly scroll: ReturnType<typeof import('./native-markdown-scroll').mountNativeMarkdownScroll>;
}
export function nativeParent(node: Node): Node | null {
  return node.parentNode ?? ((node as ShadowRoot).host || null);
}
export function nativeEventTarget(event: Event): HTMLElement | undefined {
  return event
    .composedPath()
    .find(
      (node): node is HTMLElement =>
        !!node &&
        (node as Node).nodeType === 1 &&
        typeof (node as HTMLElement).closest === 'function',
    );
}
export function nativeContains(parent: Node, candidate: Node | null) {
  for (let node = candidate; node; node = nativeParent(node)) if (node === parent) return true;
  return false;
}
