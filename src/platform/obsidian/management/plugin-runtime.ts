/**
 * OWNER CONTRACT — Obsidian registration shell.
 * Immich BaseModule owns the Nest lifecycle; HostService owns shared native resources.
 * Workspace Session owns View admissions; Workspace Nest owns its business services.
 * @hard-rule Registration and unused disposal must not create a session or read Preferences.
 * Disposal fences demand before draining the captured session and its native consumers.
 */
import { Notice, type Plugin } from 'obsidian';
import type { DiagnosticStartOptions } from '../diagnostic-session';
import { createSearchHostScheduling } from '../knowledge-search-host-scheduling';
import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
import { msg, SOURCE_MESSAGES } from '@/i18n';
import { IKU_WORKSPACE_VIEW_TYPE, IkuWorkspaceView } from '../view/iku-view';
import type { IkuWorkspaceSession } from '../workspace-session';
import { loadWorkspaceSession } from '../workspace-code';
import { createNativeMarkdownStatusBar } from '../view/native-markdown-status-bar';
import { createHostManagementApplication } from './host.module';
import { HostService } from './host.service';

export interface IkuPluginRuntime {
  readonly openViewCount: number;
  openOrFocusWorkspace(): Promise<void>;
  dispose(): Promise<void>;
  startDiagnostics(options: DiagnosticStartOptions): Promise<string>;
  stopDiagnostics(): Promise<string>;
  discardDiagnostics(): Promise<void>;
}

export async function createIkuRuntime(
  plugin: Plugin,
  restartPlugin: () => Promise<void> = async () => {
    throw new Error('IKU_HOST_PLUGIN_RESTART_UNAVAILABLE');
  },
  signal?: AbortSignal,
): Promise<IkuPluginRuntime> {
  signal?.throwIfAborted();
  runtimeDiagnostics.resetSession();
  let disposed = false;
  let session: IkuWorkspaceSession | null = null;
  const markdownLinkListeners = new Set<
    (ids: readonly import('@/core/items/item-id').ItemId[]) => void
  >();
  const splitMarkdownLinks: import('../view/native-markdown-links').NativeMarkdownLinkPort = {
    read: (path, targets, callerSignal) =>
      session?.openViewCount
        ? session.markdownLinks.read(path, targets, callerSignal)
        : Promise.resolve(undefined),
    subscribe(listener) {
      markdownLinkListeners.add(listener);
      return () => {
        markdownLinkListeners.delete(listener);
      };
    },
  };
  let sessionPreparation: Promise<typeof import('../workspace-session')> | null = null;
  let disposal: Promise<void> | null = null;
  let sessionExit: Promise<void> | null = null;
  let consumerExit: Promise<void> | undefined;
  let diagnosticModule: typeof import('../diagnostic-session') | undefined;
  let diagnosticPreparation: Promise<string> | undefined;
  const startDiagnostics = async (options: DiagnosticStartOptions) => {
    if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
    if (diagnosticPreparation) throw new Error('DIAGNOSTIC_START_IN_PROGRESS');
    const preparation = (async () => {
      diagnosticModule ??= await import('../diagnostic-session');
      if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
      return diagnosticModule.startDiagnosticSession(plugin, options);
    })();
    diagnosticPreparation = preparation;
    try {
      return await preparation;
    } finally {
      if (diagnosticPreparation === preparation) diagnosticPreparation = undefined;
    }
  };
  const stopDiagnostics = async () => {
    if (!diagnosticModule) throw new Error('DIAGNOSTIC_NO_ACTIVE_RUN');
    return diagnosticModule.exportDiagnosticSession();
  };
  const preparingViews = new Set<IkuWorkspaceView>();
  const management = await createHostManagementApplication(
    plugin,
    () => Boolean(session || sessionPreparation || sessionExit || preparingViews.size),
    () => consumerExit ?? sessionExit ?? Promise.resolve(),
  );
  if (signal?.aborted) {
    await management.close();
    signal.throwIfAborted();
  }
  const host = management.get(HostService);
  let nativeMarkdownHost: ReturnType<typeof createNativeMarkdownStatusBar> | undefined;
  let searchHostScheduling: ReturnType<typeof createSearchHostScheduling>;
  const getSession = async (requestSignal: AbortSignal): Promise<IkuWorkspaceSession> => {
    await sessionExit;
    requestSignal.throwIfAborted();
    if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
    if (session) return session;
    const preparation = (sessionPreparation ??= loadWorkspaceSession());
    try {
      const { createIkuWorkspaceSession } = await preparation;
      requestSignal.throwIfAborted();
      if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
      const sharedPreferences = await host.getPreferences();
      requestSignal.throwIfAborted();
      if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
      return (session ??= createIkuWorkspaceSession(
        plugin,
        searchHostScheduling,
        sharedPreferences,
        host.getMediaHost,
        host.views.openViews,
        restartPlugin,
        host.views.subscribeClipboardEdits,
        markdownLinkListeners,
      ));
    } finally {
      if (sessionPreparation === preparation) sessionPreparation = null;
    }
  };
  const releaseSession = (): Promise<void> => {
    if (sessionExit) return sessionExit;
    const current = session;
    session = null;
    return (sessionExit = (async () => {
      if (current) await current.dispose();
      else await Promise.allSettled([sessionPreparation]);
    })().finally(async () => {
      sessionExit = null;
      await host.releaseUnused();
    }));
  };
  const dispose = (): Promise<void> => {
    if (disposal) return disposal;
    disposed = true;
    diagnosticModule?.stopDiagnosticSessionAdmission();
    // Obsidian unload is synchronous; fence native demand before Nest starts async hooks.
    host.stopAdmission();
    const controlsExit = (async () => nativeMarkdownHost?.dispose())();
    const preparation = sessionPreparation;
    const views = new Set([
      ...preparingViews,
      ...plugin.app.workspace.getLeavesOfType(IKU_WORKSPACE_VIEW_TYPE).map((leaf) => leaf.view),
    ]);
    // Session must capture its consumer exits before the shell closes remaining native Views.
    const drain = releaseSession();
    const exits = [...views].map(async (view) => {
      if (view instanceof IkuWorkspaceView) await view.onClose();
    });
    consumerExit = Promise.allSettled([drain, controlsExit, ...exits]).then((results) => {
      const failure = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failure) throw failure.reason;
    });
    const hostExit = management.close();
    return (disposal = Promise.allSettled([preparation, consumerExit, hostExit])
      .then((results) => {
        const failure = results
          .slice(1)
          .find((result): result is PromiseRejectedResult => result.status === 'rejected');
        if (failure) throw failure.reason;
      })
      .finally(async () => {
        // An admitted start may still be verifying its output path during unload.
        if (diagnosticPreparation) await diagnosticPreparation.catch(() => undefined);
        if (diagnosticModule) {
          try {
            if (runtimeDiagnostics.diagnosticEnabled())
              await diagnosticModule.exportDiagnosticSession();
          } catch {
            runtimeDiagnostics.error('DIAGNOSTIC_EXPORT_FAILED_DURING_UNLOAD');
          } finally {
            diagnosticModule.clearDiagnosticSession();
          }
        }
        runtimeDiagnostics.resetSession();
        session = null;
        sessionPreparation = null;
        preparingViews.clear();
      }));
  };
  try {
    const controls = (nativeMarkdownHost = createNativeMarkdownStatusBar(
      plugin.app,
      () => plugin.app.workspace.getActiveViewOfType(IkuWorkspaceView) !== null,
    ));
    searchHostScheduling = createSearchHostScheduling(plugin.app.workspace);
    const nativePresentation = {
      controls,
      styles: host.styles,
      views: host.views,
      splitMarkdownLinks,
    };
    const openKnowledgeSearchCommandId = 'open-knowledge-search';
    const globalSearchCommandId = `${plugin.manifest.id}:${openKnowledgeSearchCommandId}`;
    plugin.registerView(IKU_WORKSPACE_VIEW_TYPE, (leaf) => {
      if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
      return new IkuWorkspaceView(
        leaf,
        async (view, viewSignal) => {
          preparingViews.add(view);
          const current = await getSession(viewSignal);
          viewSignal.throwIfAborted();
          if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
          return current.bindView(view);
        },
        async (view) => {
          preparingViews.delete(view);
          if (!disposed && preparingViews.size === 0) await releaseSession();
        },
        nativePresentation,
        globalSearchCommandId,
      );
    });
    const openOrFocusWorkspace = async (): Promise<void> => {
      if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
      const existing = plugin.app.workspace.getLeavesOfType(IKU_WORKSPACE_VIEW_TYPE)[0];
      if (existing) {
        await plugin.app.workspace.revealLeaf(existing);
        session?.syncWorkspaceChrome();
        return;
      }
      await sessionExit;
      await session?.prepareReopen();
      if (disposed) throw new Error('1KU_RUNTIME_DISPOSED');
      const leaf = plugin.app.workspace.getLeaf(true);
      await leaf.setViewState({ type: IKU_WORKSPACE_VIEW_TYPE, active: true });
      if (disposed) return;
      await plugin.app.workspace.revealLeaf(leaf);
      session?.syncWorkspaceChrome();
    };
    plugin.addCommand({
      id: 'open-1ku-workspace',
      name: msg(SOURCE_MESSAGES.appCommandOpenWorkspace),
      callback: openOrFocusWorkspace,
    });
    plugin.addCommand({
      id: openKnowledgeSearchCommandId,
      name: msg(SOURCE_MESSAGES.appCommandOpenKnowledgeSearch),
      checkCallback: (checking) => {
        if (disposed) return false;
        const activeLeaf = plugin.app.workspace.activeLeaf;
        const activeView =
          activeLeaf?.view instanceof IkuWorkspaceView
            ? activeLeaf.view
            : (plugin.app.workspace
                .getLeavesOfType(IKU_WORKSPACE_VIEW_TYPE)
                .map((leaf) => leaf.view)
                .find(
                  (view): view is IkuWorkspaceView =>
                    view instanceof IkuWorkspaceView &&
                    Boolean(activeLeaf?.view?.containerEl) &&
                    view.containerEl.contains(activeLeaf!.view.containerEl),
                ) ?? null);
        if (!activeView?.canToggleKnowledgeSearch()) return false;
        if (!checking) activeView.toggleKnowledgeSearch();
        return true;
      },
    });
    plugin.addCommand({
      id: 'restore-markdown-properties',
      name: msg(SOURCE_MESSAGES.propertyRestoreCommand),
      checkCallback: (checking) => host.views.restoreProperties(checking),
    });
    plugin.addCommand({
      id: 'diagnostics-stop-export',
      name: msg(SOURCE_MESSAGES.diagnosticsStopExport),
      callback: () => {
        void stopDiagnostics().then(
          () => new Notice('1KU diagnostics exported'),
          () =>
            new Notice(
              '1KU diagnostic export failed; inspect the diagnostic command result or console',
            ),
        );
      },
    });
    plugin.registerEvent(
      plugin.app.workspace.on('active-leaf-change', () => {
        session?.syncWorkspaceChrome();
        controls.synchronize();
      }),
    );
    return {
      get openViewCount() {
        return session?.openViewCount ?? 0;
      },
      openOrFocusWorkspace,
      dispose,
      startDiagnostics,
      stopDiagnostics,
      async discardDiagnostics() {
        await diagnosticModule?.discardDiagnosticSession();
      },
    };
  } catch (cause) {
    try {
      await dispose();
    } catch (cleanupCause) {
      // Both failures are retained; cause stays the original bootstrap failure.
      // eslint-disable-next-line preserve-caught-error
      throw new AggregateError([cause, cleanupCause], 'HOST_BOOTSTRAP_EXIT_FAILED', { cause });
    }
    throw cause;
  }
}

export function disposeIkuRuntime(runtime: IkuPluginRuntime | null): Promise<void> {
  return runtime?.dispose() ?? Promise.resolve();
}
