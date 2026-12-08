/**
 * OWNER CONTRACT — borrowing an existing Host control within one Document.
 * Owns destination arbitration, one original restoration point and stale-handle safety.
 * Adapters supply eligibility and presentation; never activates pages or destroys controls.
 */
export interface NativeControlPlacement<T> {
  readonly target: HTMLElement;
  readonly presentation: T;
}
export function createNativeControlHandoff<T>(
  resource: HTMLElement,
  adapter: {
    capture(): () => void;
    present(target: HTMLElement, presentation: T): void;
    conflict(): void;
  },
) {
  const claims = new Set<() => NativeControlPlacement<T> | undefined>();
  let current: (() => NativeControlPlacement<T> | undefined) | undefined;
  let destination: HTMLElement | undefined;
  let presentation: T | undefined;
  let restore: (() => void) | undefined;
  let disposed = false;
  let transactionDepth = 0;
  const synchronize = () => {
    if (transactionDepth) return;
    let selected: (() => NativeControlPlacement<T> | undefined) | undefined;
    let placement: NativeControlPlacement<T> | undefined;
    for (const claim of claims) {
      const candidate = claim();
      if (
        !candidate?.target.isConnected ||
        candidate.target.ownerDocument !== resource.ownerDocument
      )
        continue;
      if (selected) {
        adapter.conflict();
        const retained = current?.();
        selected =
          current &&
          claims.has(current) &&
          retained?.target.isConnected &&
          retained.target.ownerDocument === resource.ownerDocument
            ? current
            : undefined;
        placement = selected ? retained : undefined;
        break;
      }
      selected = claim;
      placement = candidate;
    }
    if (!placement) {
      if (restore) {
        restore();
        restore = undefined;
      }
      current = undefined;
      destination = undefined;
      presentation = undefined;
      return;
    }
    const { target } = placement;
    if (
      current === selected &&
      destination === target &&
      resource.parentNode === target &&
      Object.is(presentation, placement.presentation)
    )
      return;
    restore ??= adapter.capture();
    adapter.present(target, placement.presentation);
    current = selected;
    destination = target;
    presentation = placement.presentation;
  };
  return {
    synchronize,
    get hasBorrower() {
      return !!current;
    },
    get isTransacting() {
      return transactionDepth > 0;
    },
    reserve(resolvePlacement: () => NativeControlPlacement<T> | undefined) {
      if (disposed) throw new Error('NATIVE_CONTROL_HANDOFF_DISPOSED');
      claims.add(resolvePlacement);
      let resolve: typeof resolvePlacement | undefined = resolvePlacement;
      return {
        synchronize,
        release() {
          if (!resolve) return;
          claims.delete(resolve);
          resolve = undefined;
          synchronize();
        },
      };
    },
    /** Coalesce only this adapter's facts around synchronous Host create/restore. */
    transaction<TResult>(operation: () => TResult): TResult {
      transactionDepth++;
      try {
        return operation();
      } finally {
        transactionDepth--;
        if (!transactionDepth) synchronize();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      claims.clear();
      synchronize();
    },
  };
}
