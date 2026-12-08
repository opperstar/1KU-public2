/** Owns native MD coordinates and anchor admission shared by both editor entries.
 * Consumers use this lifecycle; CodeMirror retains measurement and scroll writes.
 */
import type { MarkdownView } from 'obsidian';

// Obsidian 1.14.4 private seam, confined to the admitted editor instance.
type NativeScrollEditor = {
  readonly scrollDOM: HTMLElement;
  readonly contentDOM: HTMLElement;
  readonly viewState: {
    readonly scrollParent: Element | null;
    readonly scaleY: number;
    scrollOffset: number;
    scrollAnchorPos: number;
    scrollAnchorHeight: number;
    getScrollOffset(): number;
    scrollAnchorAt(offset: number): { from: number; top: number };
  };
};

export function mountNativeMarkdownScroll(view: MarkdownView) {
  let current: { editor: NativeScrollEditor; state: NativeScrollEditor['viewState'] } | undefined;
  let restore: (() => void) | undefined;
  let disposed = false;
  const synchronize = (enabled = true) => {
    if (disposed) return;
    const editor = enabled
      ? (view.editor as unknown as { cm?: NativeScrollEditor } | undefined)?.cm
      : undefined;
    if (editor === current?.editor && editor?.viewState === current?.state) return;
    restore?.();
    restore = undefined;
    current = undefined;
    if (!editor) return;
    const state = editor.viewState;
    if (
      !state ||
      typeof state.scrollAnchorAt !== 'function' ||
      typeof state.getScrollOffset !== 'function'
    )
      throw new Error('NATIVE_MD_SCROLL_ANCHOR_UNAVAILABLE');
    const original = state.scrollAnchorAt;
    const descriptor = Object.getOwnPropertyDescriptor(state, 'scrollAnchorAt');
    const originalOffset = state.getScrollOffset;
    const offsetDescriptor = Object.getOwnPropertyDescriptor(state, 'getScrollOffset');
    let bound: NativeScrollEditor | undefined = editor;
    const adapted = (offset: number) => {
      // Native title/properties precede contentDOM but are absent from its height map.
      if (bound && state.scrollParent === bound.scrollDOM)
        offset -=
          bound.contentDOM.getBoundingClientRect().top -
          bound.scrollDOM.getBoundingClientRect().top +
          bound.scrollDOM.scrollTop * state.scaleY;
      return original.call(state, offset);
    };
    const adaptedOffset = () => {
      const offset = originalOffset.call(state);
      if (
        bound &&
        state.scrollParent === bound.scrollDOM &&
        state.scrollAnchorHeight < 0 &&
        Math.abs(offset - state.scrollOffset) <= 1
      ) {
        const { scrollDOM } = bound;
        const remaining = scrollDOM.scrollHeight - scrollDOM.clientHeight - scrollDOM.scrollTop;
        // CM's 4px bottom tolerance must not capture a viewport still above the bottom.
        if (remaining > 1 && remaining < 4) {
          const anchor = state.scrollAnchorAt(offset);
          state.scrollAnchorPos = anchor.from;
          state.scrollAnchorHeight = anchor.top;
        }
      }
      return offset;
    };
    state.scrollAnchorAt = adapted;
    state.getScrollOffset = adaptedOffset;
    current = { editor, state };
    restore = () => {
      bound = undefined;
      if (state.getScrollOffset === adaptedOffset) {
        if (offsetDescriptor) Object.defineProperty(state, 'getScrollOffset', offsetDescriptor);
        else Reflect.deleteProperty(state, 'getScrollOffset');
      }
      if (state.scrollAnchorAt !== adapted) return;
      if (descriptor) Object.defineProperty(state, 'scrollAnchorAt', descriptor);
      else Reflect.deleteProperty(state, 'scrollAnchorAt');
    };
  };
  return {
    synchronize,
    dispose() {
      if (disposed) return;
      synchronize(false);
      disposed = true;
    },
  };
}
