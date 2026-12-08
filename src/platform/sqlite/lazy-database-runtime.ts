/**
 * OWNER CONTRACT — generic lazy lifecycle for one DatabasePort runtime.
 * Owns only memoized lazy open and one dispose boundary.
 * Does not own Product initialization, SQL, schema, transactions, retry policy, or Worker transport.
 */
import type { DatabasePort, DatabaseRegularBackupResult } from '@/core/database/database-port';
import type { DatabaseMaintenanceConnection } from './database-worker-runtime';
import type { DatabasePhysicalRecoveryResult } from './recovery-policy';

export interface DatabaseMainCorruptionState {
  readonly repairCandidateAvailable: boolean;
  readonly backupModifiedAt?: number;
}

export interface LazyDatabaseRuntime extends DatabasePort {
  prepareMainRecoveryRestart(acceptRestore?: boolean): Promise<void>;
  reconnect(): Promise<void>;
  regularBackup(nowMs?: number): Promise<DatabaseRegularBackupResult>;
  withMaintenance<T>(work: (connection: DatabaseMaintenanceConnection) => Promise<T>): Promise<T>;
  onConnect(callback: (connection: DatabasePort) => void | Promise<void>): () => void;
  onDerivedCorruption(callback: (operation: string) => void | Promise<void>): () => void;
  onMainCorruption(
    callback: (state: DatabaseMainCorruptionState) => void | Promise<void>,
  ): () => void;
  recoverMainDatabase(
    admitRecoveredConnection: (
      connection: DatabaseMaintenanceConnection,
      result: Extract<DatabasePhysicalRecoveryResult, { status: 'RECOVERED' }>,
    ) => Promise<void>,
    requireAcknowledgement?: boolean,
  ): Promise<DatabasePhysicalRecoveryResult>;
  acknowledgeMainRecovery(): Promise<void>;
  admitDerivedRawCleanup(): Promise<'ADMITTED' | 'DEFERRED'>;
  dispose(): Promise<void>;
}

interface ClosableDatabasePort extends DatabasePort {
  prepareMainRecoveryRestart?(acceptRestore?: boolean): Promise<void>;
  reconnect?(): Promise<void>;
  regularBackup?(nowMs?: number): Promise<DatabaseRegularBackupResult>;
  withMaintenance?<T>(work: (connection: DatabaseMaintenanceConnection) => Promise<T>): Promise<T>;
  onConnect?(callback: (connection: DatabasePort) => void | Promise<void>): () => void;
  onDerivedCorruption?(callback: (operation: string) => void | Promise<void>): () => void;
  onMainCorruption?(
    callback: (state: DatabaseMainCorruptionState) => void | Promise<void>,
  ): () => void;
  recoverMainDatabase?(
    admitRecoveredConnection: (
      connection: DatabaseMaintenanceConnection,
      result: Extract<DatabasePhysicalRecoveryResult, { status: 'RECOVERED' }>,
    ) => Promise<void>,
    requireAcknowledgement?: boolean,
  ): Promise<DatabasePhysicalRecoveryResult>;
  acknowledgeMainRecovery?(): void;
  admitDerivedRawCleanup?(): 'ADMITTED' | 'DEFERRED';
  dispose(): Promise<void>;
}

export function createLazyDatabaseRuntime(options: {
  readonly open: (signal: AbortSignal) => Promise<ClosableDatabasePort>;
}): LazyDatabaseRuntime {
  let openPromise: Promise<ClosableDatabasePort> | null = null;
  let disposePromise: Promise<void> | null = null;
  let disposed = false;
  const opening = new AbortController();
  const connectCallbacks = new Set<(connection: DatabasePort) => void | Promise<void>>();
  const callbackUnsubscribers = new Map<
    (connection: DatabasePort) => void | Promise<void>,
    () => void
  >();
  const corruptionCallbacks = new Set<(operation: string) => void | Promise<void>>();
  const corruptionUnsubscribers = new Map<
    (operation: string) => void | Promise<void>,
    () => void
  >();
  const mainCorruptionCallbacks = new Set<
    (state: DatabaseMainCorruptionState) => void | Promise<void>
  >();
  const mainCorruptionUnsubscribers = new Map<
    (state: DatabaseMainCorruptionState) => void | Promise<void>,
    () => void
  >();
  const registerCallback = (
    runtime: ClosableDatabasePort,
    callback: (connection: DatabasePort) => void | Promise<void>,
  ): void => {
    if (!disposed && connectCallbacks.has(callback) && !callbackUnsubscribers.has(callback)) {
      const unsubscribe = runtime.onConnect?.(callback);
      if (unsubscribe) callbackUnsubscribers.set(callback, unsubscribe);
    }
  };
  const registerCorruptionCallback = (
    runtime: ClosableDatabasePort,
    callback: (operation: string) => void | Promise<void>,
  ): void => {
    if (!disposed && corruptionCallbacks.has(callback) && !corruptionUnsubscribers.has(callback)) {
      const unsubscribe = runtime.onDerivedCorruption?.(callback);
      if (unsubscribe) corruptionUnsubscribers.set(callback, unsubscribe);
    }
  };
  const registerMainCorruptionCallback = (
    runtime: ClosableDatabasePort,
    callback: (state: DatabaseMainCorruptionState) => void | Promise<void>,
  ): void => {
    if (
      !disposed &&
      mainCorruptionCallbacks.has(callback) &&
      !mainCorruptionUnsubscribers.has(callback)
    ) {
      const unsubscribe = runtime.onMainCorruption?.(callback);
      if (unsubscribe) mainCorruptionUnsubscribers.set(callback, unsubscribe);
    }
  };

  const releaseRegistrations = (): unknown[] => {
    const unsubscribers = [
      ...callbackUnsubscribers.values(),
      ...corruptionUnsubscribers.values(),
      ...mainCorruptionUnsubscribers.values(),
    ];
    callbackUnsubscribers.clear();
    corruptionUnsubscribers.clear();
    mainCorruptionUnsubscribers.clear();
    const failures: unknown[] = [];
    for (const unsubscribe of unsubscribers) {
      try {
        unsubscribe();
      } catch (cause) {
        failures.push(cause);
      }
    }
    return failures;
  };

  const ensure = (): Promise<ClosableDatabasePort> => {
    if (disposed) return Promise.reject(new Error('LAZY_DATABASE_RUNTIME_DISPOSED'));
    if (!openPromise) {
      const attempt = options.open(opening.signal).then(async (runtime) => {
        try {
          for (const callback of connectCallbacks) registerCallback(runtime, callback);
          for (const callback of corruptionCallbacks) registerCorruptionCallback(runtime, callback);
          for (const callback of mainCorruptionCallbacks) {
            registerMainCorruptionCallback(runtime, callback);
          }
          return runtime;
        } catch (cause) {
          const failures = [cause, ...releaseRegistrations()];
          try {
            await runtime.dispose();
          } catch (cleanupCause) {
            failures.push(cleanupCause);
          }
          if (failures.length === 1) throw cause;
          throw new AggregateError(failures, 'LAZY_DATABASE_OPEN_EXIT_FAILED', { cause });
        }
      });
      openPromise = attempt;
      void attempt.catch(() => {
        if (openPromise === attempt) {
          openPromise = null;
          callbackUnsubscribers.clear();
          corruptionUnsubscribers.clear();
          mainCorruptionUnsubscribers.clear();
        }
      });
    }
    return openPromise;
  };

  return {
    async request<T>(operation: string, payload?: unknown): Promise<T> {
      return (await ensure()).request<T>(operation, payload);
    },
    async reconnect(): Promise<void> {
      const runtime = await ensure();
      if (!runtime.reconnect) throw new Error('DATABASE_RUNTIME_RECONNECT_UNAVAILABLE');
      await runtime.reconnect();
    },
    async regularBackup(nowMs?: number): Promise<DatabaseRegularBackupResult> {
      const runtime = await ensure();
      if (!runtime.regularBackup) throw new Error('DATABASE_RUNTIME_BACKUP_UNAVAILABLE');
      return runtime.regularBackup(nowMs);
    },
    async withMaintenance<T>(
      work: (connection: DatabaseMaintenanceConnection) => Promise<T>,
    ): Promise<T> {
      const runtime = await ensure();
      if (!runtime.withMaintenance) throw new Error('DATABASE_MAINTENANCE_UNAVAILABLE');
      return runtime.withMaintenance(work);
    },
    onConnect(callback): () => void {
      if (disposed) throw new Error('LAZY_DATABASE_RUNTIME_DISPOSED');
      connectCallbacks.add(callback);
      if (openPromise) void openPromise.then((runtime) => registerCallback(runtime, callback));
      return () => {
        connectCallbacks.delete(callback);
        const unsubscribe = callbackUnsubscribers.get(callback);
        callbackUnsubscribers.delete(callback);
        unsubscribe?.();
      };
    },
    onDerivedCorruption(callback): () => void {
      if (disposed) throw new Error('LAZY_DATABASE_RUNTIME_DISPOSED');
      corruptionCallbacks.add(callback);
      if (openPromise) {
        void openPromise.then((runtime) => registerCorruptionCallback(runtime, callback));
      }
      return () => {
        corruptionCallbacks.delete(callback);
        const unsubscribe = corruptionUnsubscribers.get(callback);
        corruptionUnsubscribers.delete(callback);
        unsubscribe?.();
      };
    },
    onMainCorruption(callback): () => void {
      if (disposed) throw new Error('LAZY_DATABASE_RUNTIME_DISPOSED');
      mainCorruptionCallbacks.add(callback);
      if (openPromise) {
        void openPromise.then((runtime) => registerMainCorruptionCallback(runtime, callback));
      }
      return () => {
        mainCorruptionCallbacks.delete(callback);
        const unsubscribe = mainCorruptionUnsubscribers.get(callback);
        mainCorruptionUnsubscribers.delete(callback);
        unsubscribe?.();
      };
    },
    async prepareMainRecoveryRestart(acceptRestore = true) {
      const runtime = await ensure();
      if (!runtime.prepareMainRecoveryRestart)
        throw new Error('DATABASE_RECOVERY_RESTART_UNAVAILABLE');
      await runtime.prepareMainRecoveryRestart(acceptRestore);
    },
    async recoverMainDatabase(
      admitRecoveredConnection,
      requireAcknowledgement = false,
    ): Promise<DatabasePhysicalRecoveryResult> {
      const runtime = await ensure();
      if (!runtime.recoverMainDatabase) {
        return { status: 'FAILED', message: 'DATABASE_RECOVERY_UNAVAILABLE' };
      }
      return runtime.recoverMainDatabase(admitRecoveredConnection, requireAcknowledgement);
    },
    async acknowledgeMainRecovery(): Promise<void> {
      const runtime = await ensure();
      runtime.acknowledgeMainRecovery?.();
    },
    async admitDerivedRawCleanup(): Promise<'ADMITTED' | 'DEFERRED'> {
      const runtime = await ensure();
      return runtime.admitDerivedRawCleanup?.() ?? 'DEFERRED';
    },
    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      disposed = true;
      opening.abort();
      connectCallbacks.clear();
      corruptionCallbacks.clear();
      mainCorruptionCallbacks.clear();
      const failures = releaseRegistrations();
      disposePromise = (async () => {
        const runtime = await openPromise?.catch(() => null);
        try {
          if (runtime) await runtime.dispose();
        } catch (cause) {
          failures.push(cause);
        } finally {
          openPromise = null;
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, 'LAZY_DATABASE_EXIT_FAILED');
      })();
      return disposePromise;
    },
  };
}
