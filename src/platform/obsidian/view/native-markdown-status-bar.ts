/**
 * @hard-rule Native Markdown adapter's Host status-bar placement.
 * Obsidian remains the only status-item/data/callback Owner; reuse its original DOM.
 * Only the active owned native Leaf or its reading-body owner may borrow the bar in the same Document.
 * Release restores original placement/overridden geometry before any viewer is removed.
 * Consumers must not clone items, force their visibility or create another status runtime.
 */
import type { App, WorkspaceLeaf } from 'obsidian';
import { createNativeControlHandoff } from './native-control-handoff';
import * as diagnostics from '@/core/diagnostics/runtime-diagnostics';

const geometry = ['position', 'bottom', 'right', 'max-width'] as const;

/** Bootstrap supplies both this instance and the original page-activation fact. */
export function createNativeMarkdownStatusBar(
  app: App,
  isWorkspacePage: () => boolean = () => false,
) {
  let control: ReturnType<typeof createNativeControlHandoff<boolean>> | undefined;
  let nativeDisplay: { value: string; priority: string } | undefined;
  let disposed = false;
  const bar = () =>
    (app as App & { statusBar?: { containerEl?: HTMLElement } }).statusBar?.containerEl;
  const hidden = (value: boolean) => {
    const element = bar();
    if (!element) return;
    if (value) {
      nativeDisplay ??= {
        value: element.style.getPropertyValue('display'),
        priority: element.style.getPropertyPriority('display'),
      };
      if (
        element.style.display !== 'none' ||
        element.style.getPropertyPriority('display') !== 'important'
      )
        element.style.setProperty('display', 'none', 'important');
    } else if (nativeDisplay) {
      if (nativeDisplay.value)
        element.style.setProperty('display', nativeDisplay.value, nativeDisplay.priority);
      else element.style.removeProperty('display');
      nativeDisplay = undefined;
    }
  };
  const fallback = () =>
    hidden(
      !disposed &&
        isWorkspacePage() &&
        app.workspace.activeLeaf?.view.containerEl.ownerDocument === bar()?.ownerDocument,
    );
  const ensure = () => {
    if (control) return control;
    const element = bar();
    if (!element) return;
    return (control = createNativeControlHandoff<boolean>(element, {
      capture() {
        const parent = element.parentNode;
        if (!parent) throw new Error('NATIVE_MD_STATUS_BAR_ORIGIN_REQUIRED');
        const next = element.nextSibling;
        const prior = geometry.map((name) => ({
          name,
          value: element.style.getPropertyValue(name),
          priority: element.style.getPropertyPriority(name),
        }));
        return () => {
          fallback();
          for (const { name, value, priority } of prior) {
            if (value) element.style.setProperty(name, value, priority);
            else element.style.removeProperty(name);
          }
          parent.insertBefore(element, next?.parentNode === parent ? next : null);
        };
      },
      present(target, hide) {
        if (element.parentNode !== target) {
          target.append(element);
          element.style.position = 'absolute';
          element.style.bottom = '0';
          element.style.right = '0';
          element.style.maxWidth = '100%';
        }
        hidden(hide);
      },
      conflict: () =>
        diagnostics.error(
          'NATIVE_MD_STATUS_BAR_OWNER_CONFLICT',
          new Error('Multiple eligible native viewers'),
        ),
    }));
  };
  const synchronize = () => {
    if (disposed) return;
    const shared = ensure();
    if (shared?.isTransacting) return;
    shared?.synchronize();
    if (!shared?.hasBorrower) fallback();
  };
  return {
    synchronize,
    reserve(target: HTMLElement, ownerLeaf: WorkspaceLeaf, signal?: AbortSignal) {
      if (disposed || !target.isConnected) throw new Error('NATIVE_MD_SLOT_DISPOSED');
      signal?.throwIfAborted();
      let ready:
        | { leaf: WorkspaceLeaf; host: HTMLElement; editing: boolean; body: boolean }
        | undefined;
      let released = false;
      const shared = ensure();
      const claim = shared?.reserve(() => {
        if (released || signal?.aborted || !target.isConnected || !ready) return;
        const active = app.workspace.activeLeaf;
        if (active === ready.leaf || (ready.body && !ready.editing && active === ownerLeaf))
          return { target: ready.host, presentation: ready.body && !ready.editing };
      });
      const release = () => {
        if (released) return;
        released = true;
        signal?.removeEventListener('abort', abort);
        ready = undefined;
        abort = release;
        claim?.release();
        if (!disposed) synchronize();
      };
      let abort = release;
      signal?.addEventListener('abort', abort, { once: true });
      return {
        bindReady(
          leaf: WorkspaceLeaf,
          host: HTMLElement,
          body: boolean,
          editing: boolean,
          onAbort = release,
        ) {
          signal?.throwIfAborted();
          if (released || disposed || !target.isConnected)
            throw new Error('NATIVE_MD_SLOT_DISPOSED');
          if (host.ownerDocument !== target.ownerDocument)
            throw new Error('NATIVE_MD_DOCUMENT_CHANGED');
          ready = { leaf, host, body, editing };
          // A ready viewer owns cancellation so page restoration and control return commit together.
          signal?.removeEventListener('abort', abort);
          abort = onAbort;
          signal?.addEventListener('abort', abort, { once: true });
          synchronize();
        },
        setEnabled(editing: boolean) {
          if (ready && ready.editing !== editing) {
            ready.editing = editing;
            synchronize();
          }
        },
        synchronize,
        transaction<T>(operation: () => T): T {
          try {
            return shared ? shared.transaction(operation) : operation();
          } finally {
            if (!disposed && !shared?.isTransacting && !shared?.hasBorrower) fallback();
          }
        },
        dispose: release,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        control?.dispose();
      } finally {
        control = undefined;
        hidden(false);
      }
    },
  };
}
export type NativeMarkdownHost = ReturnType<typeof createNativeMarkdownStatusBar>;
export type NativeMarkdownPreparation = ReturnType<NativeMarkdownHost['reserve']>;
