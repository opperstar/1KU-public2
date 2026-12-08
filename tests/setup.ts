if (process.env.IKU_RETIREMENT_GC_REQUIRED === '1' && typeof globalThis.gc !== 'function')
  throw new Error('RETIREMENT_GC_REQUIRED');

// Unit modules use installed official imports. The production Build-mapped test
// exercises actual dependency preparation; this fixture represents only its handoff.
Object.defineProperty(globalThis, 'IKU_PREPARE_UI_DEPENDENCIES', {
  configurable: true,
  value: async () => {},
});

// jsdom has no layout observer. Shell tests do not assert geometry; windowing
// tests provide native VirtuosoMockContext measurements in their own fixtures.
if (typeof window !== 'undefined' && typeof ResizeObserver === 'undefined') {
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    value: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  });
}

if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value(query: string): MediaQueryList {
      const target = new EventTarget();
      return {
        matches: false,
        media: query,
        onchange: null,
        addEventListener: target.addEventListener.bind(target),
        removeEventListener: target.removeEventListener.bind(target),
        addListener(listener) {
          target.addEventListener('change', listener as EventListener);
        },
        removeListener(listener) {
          target.removeEventListener('change', listener as EventListener);
        },
        dispatchEvent: target.dispatchEvent.bind(target),
      } as MediaQueryList;
    },
  });
}
