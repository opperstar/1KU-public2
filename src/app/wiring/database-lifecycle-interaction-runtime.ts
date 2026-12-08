import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
/**
 * OWNER CONTRACT — transient presentation bridge for one C02 recovery interaction.
 * Owns presenter selection and in-memory Alert/Progress state only.
 * Does not own database truth, mutation permission, persistence, or recovery mechanics.
 * Consumers register one presenter and invoke the exposed intents; they must not copy this state.
 */
import type {
  DatabasePhysicalRecoveryResult,
  DatabaseMainCorruptionInfo,
} from '@/core/database/database-port';

export type DatabaseLifecycleInteractionSnapshot =
  | { readonly state: 'IDLE' }
  | { readonly state: 'DECISION'; readonly backupModifiedAt?: number }
  | {
      readonly state: 'VERSION_INCOMPATIBLE';
      readonly pluginVersion: string;
      readonly page: 'ERROR' | 'HELP' | 'UPDATE' | 'CONFIRM';
    }
  | {
      readonly state: 'PROGRESS';
      readonly continuing?: boolean;
      readonly upgrading?: boolean;
      readonly repairing?: boolean;
    }
  | { readonly state: 'DEFERRED'; readonly result?: DatabasePhysicalRecoveryResult }
  | {
      readonly state: 'SUCCESS';
      readonly result?: Extract<DatabasePhysicalRecoveryResult, { status: 'RECOVERED' }>;
    }
  | { readonly state: 'FAILURE'; readonly result?: DatabasePhysicalRecoveryResult };

export interface DatabaseLifecycleInteractionRuntime {
  readonly locked: boolean;
  observe(listener: (snapshot: DatabaseLifecycleInteractionSnapshot) => void): () => void;
  showProgress(upgrading?: boolean, repairing?: boolean): () => void;
  registerPresenter(
    listener: (snapshot: DatabaseLifecycleInteractionSnapshot) => void,
    isActive?: () => boolean,
  ): () => void;
  refreshPresenters(): void;
  presentVersionIncompatibility(
    pluginVersion: string,
    create: () => Promise<void | DatabasePhysicalRecoveryResult>,
    onCancel: () => void,
    onFailureAcknowledge?: () => void,
  ): void;
  showVersionIncompatibilityPage(
    page: Extract<DatabaseLifecycleInteractionSnapshot, { state: 'VERSION_INCOMPATIBLE' }>['page'],
  ): void;
  confirmVersionAlternative(): void;
  presentStartupFailure(
    result: Extract<DatabasePhysicalRecoveryResult, { status: 'FAILED' | 'DEFERRED' }>,
    onAcknowledge?: () => void,
  ): void;
  presentMainCorruption(
    restart: () => Promise<void | DatabasePhysicalRecoveryResult>,
    onCancel?: () => void,
    onFailureAcknowledge?: () => void,
    info?: DatabaseMainCorruptionInfo,
  ): void;
  resumeAcceptedRecovery(
    recover: () => Promise<DatabasePhysicalRecoveryResult>,
    acknowledgeRecovery?: () => void | Promise<void>,
    onFailureAcknowledge?: () => void,
  ): void;
  cancelRecovery(): void;
  startRecovery(): void;
  acknowledge(): void;
  dispose(): void;
}

const IDLE = { state: 'IDLE' } as const;

export function createDatabaseLifecycleInteractionRuntime(): DatabaseLifecycleInteractionRuntime {
  const presenters = new Map<
    symbol,
    { listener: (snapshot: DatabaseLifecycleInteractionSnapshot) => void; isActive?: () => boolean }
  >();
  const observers = new Set<(snapshot: DatabaseLifecycleInteractionSnapshot) => void>();
  let generation = 0;
  let progressOwner = 0;
  let snapshot: DatabaseLifecycleInteractionSnapshot = IDLE;
  let recover: (() => Promise<DatabasePhysicalRecoveryResult>) | null = null;
  let acknowledgeRecovery: (() => void | Promise<void>) | null = null;
  let onCancel: (() => void) | null = null;
  let onFailureAcknowledge: (() => void) | null = null;
  let recovery: Promise<void> | null = null;
  let disposed = false;
  let restart: (() => Promise<void | DatabasePhysicalRecoveryResult>) | null = null;

  const notify = (): void => {
    for (const observer of observers) observer(snapshot);
    const selected =
      [...presenters].find(([, entry]) => entry.isActive?.())?.[0] ??
      presenters.keys().next().value;
    for (const [token, entry] of presenters) entry.listener(token === selected ? snapshot : IDLE);
  };
  const publish = (next: DatabaseLifecycleInteractionSnapshot): void => {
    progressOwner = ++generation;
    snapshot = next;
    notify();
  };

  const startRecovery = (): void => {
    if ((!recover && !restart) || recovery) return;
    publish({ state: 'PROGRESS' });
    const runRecovery = restart ?? recover!;
    recovery = Promise.resolve()
      .then<DatabasePhysicalRecoveryResult | void>(() => runRecovery())
      .then(async (result) => {
        if (disposed || !result) return;
        if (
          result.status === 'RECOVERED' &&
          (result.source === 'LIVE' || result.source === 'REPAIR')
        ) {
          await acknowledgeRecovery?.();
          recover = null;
          acknowledgeRecovery = null;
          onCancel = null;
          onFailureAcknowledge = null;
          if (!disposed) publish(IDLE);
          return;
        }
        publish(
          result.status === 'RECOVERED'
            ? { state: 'SUCCESS', result }
            : result.status === 'DEFERRED'
              ? { state: 'DEFERRED', result }
              : { state: 'FAILURE', result },
        );
      })
      .catch((cause) => {
        runtimeDiagnostics.error('IKU_DATABASE_RECOVERY_INTERACTION_FAILED', cause);
        if (!disposed)
          publish({
            state: 'FAILURE',
            result: { status: 'FAILED', reason: 'UNKNOWN', message: String(cause) },
          });
      })
      .finally(() => {
        recovery = null;
      });
  };

  return {
    get locked() {
      return snapshot.state !== 'IDLE';
    },
    observe(listener) {
      if (disposed) throw new Error('DATABASE_LIFECYCLE_INTERACTION_DISPOSED');
      observers.add(listener);
      listener(snapshot);
      return () => {
        observers.delete(listener);
      };
    },
    showProgress(upgrading = false, repairing = false) {
      const previous = snapshot;
      const previousOwner = progressOwner;
      publish({
        state: 'PROGRESS',
        ...(upgrading ? { upgrading: true } : {}),
        ...(repairing ? { repairing: true } : {}),
      });
      const owner = progressOwner;
      return () => {
        if (disposed || progressOwner !== owner) return;
        publish(previous);
        progressOwner = previousOwner;
      };
    },
    refreshPresenters() {
      if (!disposed) notify();
    },
    presentVersionIncompatibility(pluginVersion, create, cancel, failureAcknowledge) {
      if (disposed || snapshot.state !== 'IDLE') return;
      restart = create;
      onCancel = cancel;
      onFailureAcknowledge = failureAcknowledge ?? null;
      publish({ state: 'VERSION_INCOMPATIBLE', pluginVersion, page: 'ERROR' });
    },
    showVersionIncompatibilityPage(page) {
      if (!disposed && snapshot.state === 'VERSION_INCOMPATIBLE') publish({ ...snapshot, page });
    },
    confirmVersionAlternative() {
      if (snapshot.state === 'VERSION_INCOMPATIBLE' && snapshot.page === 'CONFIRM') startRecovery();
    },
    presentStartupFailure(result, onAcknowledge) {
      if (disposed || snapshot.state !== 'IDLE') return;
      onFailureAcknowledge = onAcknowledge ?? null;
      publish(
        result.status === 'DEFERRED' ? { state: 'DEFERRED', result } : { state: 'FAILURE', result },
      );
    },
    registerPresenter(listener, isActive) {
      if (disposed) throw new Error('DATABASE_LIFECYCLE_INTERACTION_DISPOSED');
      const token = Symbol('database-recovery-presenter');
      presenters.set(token, { listener, ...(isActive ? { isActive } : {}) });
      notify();
      return () => {
        presenters.delete(token);
        notify();
      };
    },
    presentMainCorruption(nextRestart, nextOnCancel, nextOnFailureAcknowledge, info) {
      if (disposed || recover || restart) return;
      restart = nextRestart;
      onCancel = nextOnCancel ?? null;
      onFailureAcknowledge = nextOnFailureAcknowledge ?? null;
      if (info?.repairCandidateAvailable) startRecovery();
      else
        publish({
          state: 'DECISION',
          ...(info?.backupModifiedAt !== undefined
            ? { backupModifiedAt: info.backupModifiedAt }
            : {}),
        });
    },
    resumeAcceptedRecovery(nextRecover, nextAcknowledgeRecovery, nextOnFailureAcknowledge) {
      if (disposed || recover || restart) return;
      recover = nextRecover;
      restart = null;
      acknowledgeRecovery = nextAcknowledgeRecovery ?? null;
      onFailureAcknowledge = nextOnFailureAcknowledge ?? null;
      startRecovery();
    },
    cancelRecovery() {
      if (snapshot.state === 'VERSION_INCOMPATIBLE' && snapshot.page !== 'ERROR') {
        publish({ ...snapshot, page: 'ERROR' });
        return;
      }
      if (snapshot.state !== 'DECISION' && snapshot.state !== 'VERSION_INCOMPATIBLE') return;
      onCancel?.();
      recover = null;
      restart = null;
      acknowledgeRecovery = null;
      onCancel = null;
      onFailureAcknowledge = null;
      publish(IDLE);
    },
    startRecovery() {
      if (snapshot.state !== 'DECISION' || !restart || recovery) return;
      startRecovery();
    },
    acknowledge() {
      if (recovery) return;
      if (
        snapshot.state !== 'SUCCESS' &&
        snapshot.state !== 'FAILURE' &&
        snapshot.state !== 'DEFERRED'
      )
        return;
      if (snapshot.state === 'SUCCESS' && acknowledgeRecovery) {
        publish({ state: 'PROGRESS', continuing: true });
        recovery = Promise.resolve()
          .then(() => acknowledgeRecovery?.())
          .then(() => {
            recover = null;
            acknowledgeRecovery = null;
            onCancel = null;
            onFailureAcknowledge = null;
            if (!disposed) publish(IDLE);
          })
          .catch((cause) => {
            runtimeDiagnostics.error('IKU_DATABASE_RECOVERY_ACKNOWLEDGEMENT_FAILED', cause);
            if (!disposed)
              publish({
                state: 'FAILURE',
                result: { status: 'FAILED', reason: 'CONTINUATION', message: String(cause) },
              });
          })
          .finally(() => {
            recovery = null;
          });
        return;
      }
      const acknowledgeFailure =
        snapshot.state === 'FAILURE' || snapshot.state === 'DEFERRED' ? onFailureAcknowledge : null;
      recover = null;
      restart = null;
      acknowledgeRecovery = null;
      onCancel = null;
      onFailureAcknowledge = null;
      publish(IDLE);
      acknowledgeFailure?.();
    },
    dispose() {
      disposed = true;
      restart = null;
      presenters.clear();
      observers.clear();
      recover = null;
      acknowledgeRecovery = null;
      onCancel = null;
      onFailureAcknowledge = null;
    },
  };
}
