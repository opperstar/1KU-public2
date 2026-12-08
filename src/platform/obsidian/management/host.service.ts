import type { Plugin } from 'obsidian';
import { OnEvent } from '@/app/runtime/management/decorators';
import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
import { createNativeMarkdownViews } from '../view/native-markdown-views';
import { createIkuStyleSheets } from '../view/style-sheets';
import { registerNativeMediaEmbeds } from '../view/markdown-media';
import {
  loadHostPreferences,
  loadMediaPlaybackHost,
  loadMediaPreviewSession,
  loadNativeEditorPresentation,
} from '../workspace-code';

type Preferences = ReturnType<typeof import('../host-preferences').createHostPreferences>;
type MediaHost = ReturnType<typeof import('../view/media-player').createMediaPlaybackHost>;
type Presentation = ReturnType<
  typeof import('../view/native-markdown-presentation').createNativeMarkdownPresentation
>;

/** Plugin-scope Nest service; existing Host factories remain the resource Owners.
 * The workspace predicate includes preparation, an active session and its pending exit.
 * Host-specific adaptation: native-note/PiP consumers can outlive the workspace.
 */
export class HostService {
  readonly styles = createIkuStyleSheets();
  readonly views: ReturnType<typeof createNativeMarkdownViews>;
  private preferences: Preferences | undefined;
  private preferencePreparation: Promise<Preferences> | undefined;
  private preferenceExit: Promise<void> | undefined;
  private media: MediaHost | undefined;
  private mediaPreparation: Promise<MediaHost> | undefined;
  private presentation: Promise<Presentation> | undefined;
  private embeds: ReturnType<typeof registerNativeMediaEmbeds> | undefined;
  private closing = false;
  private disposal: Promise<void> | undefined;

  constructor(
    private readonly plugin: Plugin,
    private readonly workspaceInUse: () => boolean,
    private readonly workspaceExit: () => Promise<void> = async () => {},
  ) {
    this.views = createNativeMarkdownViews(
      plugin,
      this.getPreferences,
      this.releaseUnused,
      this.getPresentation,
    );
  }

  async start(): Promise<void> {
    try {
      this.embeds = registerNativeMediaEmbeds(
        this.plugin,
        this.getMediaHost,
        this.getPreferences,
        this.views,
      );
    } catch (cause) {
      await this.close();
      throw cause;
    }
  }

  readonly getPreferences = (): Promise<Preferences> => {
    if (this.closing) return Promise.reject(new Error('1KU_RUNTIME_DISPOSED'));
    if (this.preferencePreparation) return this.preferencePreparation;
    const pending = (async () => {
      await this.preferenceExit;
      const { createHostPreferences } = await loadHostPreferences();
      if (this.closing) throw new Error('1KU_RUNTIME_DISPOSED');
      const candidate = createHostPreferences(this.plugin, () => {
        if (this.closing || this.preferences !== candidate) return;
        void this.retirePreferences(candidate).catch((cause: unknown) => {
          runtimeDiagnostics.error('IKU_PREFERENCES_EXIT_FAILED', cause);
        });
      });
      return (this.preferences = candidate);
    })().catch((cause: unknown) => {
      if (this.preferencePreparation === pending) this.preferencePreparation = undefined;
      throw cause;
    });
    this.preferencePreparation = pending;
    return pending;
  };

  readonly getMediaHost = (): Promise<MediaHost> => {
    if (this.closing) return Promise.reject(new Error('1KU_RUNTIME_DISPOSED'));
    if (this.mediaPreparation) return this.mediaPreparation;
    const pending = (async () => {
      const { createMediaPlaybackHost } = await loadMediaPlaybackHost();
      if (this.closing) throw new Error('1KU_RUNTIME_DISPOSED');
      return (this.media ??= createMediaPlaybackHost(
        this.plugin,
        this.getPreferences,
        this.releaseUnused,
        async () => this.styles,
        loadMediaPreviewSession,
      ));
    })().catch((cause: unknown) => {
      if (this.mediaPreparation === pending) this.mediaPreparation = undefined;
      throw cause;
    });
    this.mediaPreparation = pending;
    return pending;
  };

  private readonly getPresentation = (): Promise<Presentation> => {
    if (this.closing) return Promise.reject(new Error('1KU_RUNTIME_DISPOSED'));
    return (this.presentation ??= loadNativeEditorPresentation()
      .then(({ createNativeMarkdownPresentation }) => {
        if (this.closing) throw new Error('1KU_RUNTIME_DISPOSED');
        return createNativeMarkdownPresentation(this.styles);
      })
      .catch((cause: unknown) => {
        this.presentation = undefined;
        throw cause;
      }));
  };

  readonly releaseUnused = async (): Promise<void> => {
    if (this.closing || this.workspaceInUse()) return;
    if (this.views.consumerCount || this.media?.consumerCount || !this.preferences) return;
    await this.retirePreferences(this.preferences);
  };

  private retirePreferences(current: Preferences): Promise<void> {
    this.preferences = undefined;
    this.preferencePreparation = undefined;
    return (this.preferenceExit = current.dispose().finally(() => {
      this.preferenceExit = undefined;
    }));
  }

  stopAdmission(): void {
    this.closing = true;
  }

  close(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.stopAdmission();
    return (this.disposal = (async () => {
      const exits = await Promise.allSettled([
        Promise.resolve().then(() => this.embeds?.dispose()),
        Promise.resolve().then(() => this.views.dispose()),
      ]);
      await Promise.allSettled([
        this.mediaPreparation,
        this.preferencePreparation,
        this.preferenceExit,
        this.presentation,
      ]);
      exits.push(
        ...(await Promise.allSettled([Promise.resolve().then(() => this.media?.dispose())])),
      );
      // Preferences stay alive until all native/media consumers and accepted writes have exited.
      exits.push(...(await Promise.allSettled([this.workspaceExit()])));
      exits.push(
        ...(await Promise.allSettled([Promise.resolve().then(() => this.preferences?.dispose())])),
      );
      this.preferences = undefined;
      this.preferencePreparation = undefined;
      this.presentation = undefined;
      this.media = undefined;
      this.mediaPreparation = undefined;
      this.embeds = undefined;
      const failure = exits.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failure) throw failure.reason;
    })());
  }
}

OnEvent({ name: 'AppBootstrap' })(
  HostService.prototype,
  'start',
  Object.getOwnPropertyDescriptor(HostService.prototype, 'start')!,
);
OnEvent({ name: 'AppShutdown' })(
  HostService.prototype,
  'close',
  Object.getOwnPropertyDescriptor(HostService.prototype, 'close')!,
);
