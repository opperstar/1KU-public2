import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
import { PRODUCT_WORKER_OPERATION } from '@/data/knowledge/product-worker-bridge';
import { proxy, releaseProxy, wrap, type Remote } from 'comlink';
import {
  DatabasePortError,
  PRODUCT_DATABASE_VERSION_TOO_NEW,
  type DatabasePort,
  type DatabaseRegularBackupResult,
  type DatabaseProductPreservationKind,
  type DatabaseProductPreservationRequest,
  type DatabaseWorkerApi,
  type DatabaseProgressPhase,
  type DatabaseProgressListener,
} from '@/core/database/database-port';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  clearRecoveryMarker,
  recoveryFailure,
  requiresOfflineBackup,
  type DatabasePhysicalRecoveryResult,
} from './recovery-policy';

export type DedicatedDatabaseRuntimeState =
  | 'CREATING'
  | 'READY'
  | 'MAINTENANCE'
  | 'RECONNECTING'
  | 'RECOVERY_REQUIRED'
  | 'RECOVERING'
  | 'RECOVERY_ACK_REQUIRED'
  | 'CLOSING'
  | 'CLOSED'
  | 'FAILED';

/** The same C02 connection, admitted only for the lifetime of its maintenance callback. */
export interface DatabaseMaintenanceConnection extends DatabasePort {
  preserveForProductMutation(
    request: DatabaseProductPreservationRequest,
  ): Promise<{ readonly kind: DatabaseProductPreservationKind } | false>;
}

export interface DedicatedDatabaseRuntime extends DatabasePort {
  prepareMainRecoveryRestart(acceptRestore?: boolean): Promise<void>;
  readonly state: DedicatedDatabaseRuntimeState;
  reconnect(): Promise<void>;
  regularBackup(nowMs?: number): Promise<DatabaseRegularBackupResult>;
  withMaintenance<T>(work: (connection: DatabaseMaintenanceConnection) => Promise<T>): Promise<T>;
  onConnect(callback: (connection: DatabasePort) => void | Promise<void>): () => void;
  onDerivedCorruption(callback: (operation: string) => void | Promise<void>): () => void;
  onMainCorruption(
    callback: (state: {
      readonly repairCandidateAvailable: boolean;
      readonly backupModifiedAt?: number;
    }) => void | Promise<void>,
  ): () => void;
  recoverMainDatabase(
    admitRecoveredConnection: (
      connection: DatabaseMaintenanceConnection,
      result: Extract<DatabasePhysicalRecoveryResult, { status: 'RECOVERED' }>,
    ) => Promise<void>,
    requireAcknowledgement?: boolean,
  ): Promise<DatabasePhysicalRecoveryResult>;
  acknowledgeMainRecovery(): void;
  admitDerivedRawCleanup(): 'ADMITTED' | 'DEFERRED';
  dispose(): Promise<void>;
}

export interface DedicatedDatabaseRuntimeOptions {
  readonly dataRoot: string;
  readonly databasePath: string;
  readonly loadWorkerSource: () => Promise<string>;
  readonly signal?: AbortSignal;
  readonly closeTimeoutMs?: number;
  readonly onProgress?: (phase: DatabaseProgressPhase | null) => void;
}

function asError(cause: unknown, code: string): DatabasePortError {
  return cause instanceof DatabasePortError
    ? cause
    : new DatabasePortError(
        cause instanceof Error &&
          /^DATABASE_OPEN_(PERMISSION|NO_SPACE|IN_USE|IO|VALIDATION)$/u.test(cause.message)
          ? cause.message
          : code,
        cause instanceof Error ? cause.message : String(cause),
        {
          cause,
        },
      );
}

function assertDatabasePath(dataRoot: string, databasePath: string): void {
  if (!isAbsolute(dataRoot) || !isAbsolute(databasePath)) {
    throw new DatabasePortError('DATABASE_PATH_NOT_ABSOLUTE', databasePath);
  }
  const path = relative(resolve(dataRoot), resolve(databasePath));
  if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new DatabasePortError('DATABASE_PATH_OUTSIDE_DATA_ROOT', databasePath);
  }
}

function exactFailureCode(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null) return undefined;
  const error = cause as { readonly code?: unknown; readonly message?: unknown };
  for (const candidate of [error.code, error.message]) {
    if (
      candidate === 'DATABASE_ATTACHED_CORRUPTION' ||
      candidate === 'DATABASE_MAIN_CORRUPTION_CONFIRMED' ||
      candidate === 'DATABASE_MAIN_HEALTH_UNKNOWN_OPERATIONAL_FAILURE' ||
      candidate === PRODUCT_DATABASE_VERSION_TOO_NEW
    ) {
      return candidate;
    }
  }
  return undefined;
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new DatabasePortError('DATABASE_WORKER_CLOSE_TIMEOUT', `${milliseconds}ms`)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

/** Creates the one browser Web Worker that owns one pinned DatabaseSync connection. */
async function acquireWorkerUrl(options: DedicatedDatabaseRuntimeOptions): Promise<string> {
  options.signal?.throwIfAborted();
  let source = await options.loadWorkerSource();
  try {
    options.signal?.throwIfAborted();
    if (!source.trim())
      throw new DatabasePortError('DATABASE_WORKER_SOURCE_EMPTY', 'loadWorkerSource');
    return URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  } finally {
    source = '';
  }
}

export async function createDedicatedDatabaseRuntime(
  options: DedicatedDatabaseRuntimeOptions,
): Promise<DedicatedDatabaseRuntime> {
  assertDatabasePath(options.dataRoot, options.databasePath);
  let workerUrl: string | undefined = await acquireWorkerUrl(options);
  const releaseSourceUrl = () => {
    const url = workerUrl;
    workerUrl = undefined;
    if (url) URL.revokeObjectURL(url);
  };
  if (options.signal?.aborted) {
    releaseSourceUrl();
    options.signal.throwIfAborted();
  }
  let worker: Worker;
  try {
    worker = new Worker(workerUrl, { name: '1ku-dedicated-database' });
  } catch (cause) {
    releaseSourceUrl();
    throw asError(cause, 'DATABASE_WORKER_CREATE_FAILED');
  }

  const remote: Remote<DatabaseWorkerApi> = wrap<DatabaseWorkerApi>(worker);
  const withProgress = async <T>(
    work: (listener?: DatabaseProgressListener) => Promise<T>,
  ): Promise<T> => {
    let active = true;
    const listener = options.onProgress
      ? proxy((phase: DatabaseProgressPhase) => {
          if (active && !options.signal?.aborted) options.onProgress?.(phase);
        })
      : undefined;
    try {
      return await work(listener);
    } finally {
      active = false;
      options.onProgress?.(null);
    }
  };
  let state: DedicatedDatabaseRuntimeState = 'CREATING';
  let terminal = false;
  let disposal: Promise<void> | null = null;
  let reconnectPromise: Promise<void> | null = null;
  const connectCallbacks = new Set<(connection: DatabasePort) => void | Promise<void>>();
  const derivedCorruptionCallbacks = new Set<(operation: string) => void | Promise<void>>();
  const mainCorruptionCallbacks = new Set<
    (state: {
      readonly repairCandidateAvailable: boolean;
      readonly backupModifiedAt?: number;
    }) => void | Promise<void>
  >();
  let mainConfirmedCorrupt = false;
  let acceptedRecovery = false;
  let mainCorruptionCallbackScheduled = false;
  let recoveryPromise: Promise<DatabasePhysicalRecoveryResult> | null = null;
  let physicalExclusionWindow = false;
  // Node AsyncLocalStorage and Blink share embedder context data in this renderer.
  // Explicit callback admission avoids the real-host V8 fatal error without opening ordinary IO.
  const runLifecycleWork = async <T>(
    work: (connection: DatabaseMaintenanceConnection) => Promise<T>,
  ): Promise<T> => {
    const admittedState = state;
    let active = true;
    const operations = new Set<Promise<unknown>>();
    const assertAdmission = () => {
      if (!active || terminal || disposal || state !== admittedState) {
        throw new DatabasePortError('DATABASE_RUNTIME_NOT_READY', state);
      }
    };
    const track = <R>(operation: Promise<R>): Promise<R> => {
      operations.add(operation);
      void operation.finally(() => operations.delete(operation)).catch(() => undefined);
      return operation;
    };
    const connection: DatabaseMaintenanceConnection = {
      async request<R>(operation: string, payload?: unknown): Promise<R> {
        assertAdmission();
        return track(sendRequest<R>(operation, payload, true));
      },
      async preserveForProductMutation(input) {
        assertAdmission();
        if (state !== 'MAINTENANCE' && state !== 'RECOVERING') {
          throw new DatabasePortError('DATABASE_MAINTENANCE_REQUIRED', state);
        }
        return track(
          withSession<{ readonly kind: DatabaseProductPreservationKind } | false>(
            remote.preserveForProductMutation(input),
          ).catch((cause) => {
            if ((cause as Error).message === 'DATABASE_OFFLINE_REOPEN_FAILED') {
              throw fail(cause, 'DATABASE_OFFLINE_REOPEN_FAILED');
            }
            throw asError(cause, 'DATABASE_UPGRADE_PRESERVATION_FAILED');
          }),
        );
      },
    };
    try {
      return await work(connection);
    } finally {
      active = false;
      await Promise.allSettled(operations);
    }
  };
  const activeOperations = new Set<Promise<unknown>>();
  let sessionError: Error | null = null;
  const sessionRequests = new Set<(error: Error) => void>();

  const finish = (nextState: 'CLOSED' | 'FAILED', error?: Error) => {
    if (terminal) return;
    terminal = true;
    state = nextState;
    sessionError = error ?? new DatabasePortError('DATABASE_RUNTIME_CLOSED', nextState);
    for (const reject of sessionRequests) reject(sessionError);
    sessionRequests.clear();
    worker.removeEventListener('error', onError);
    worker.removeEventListener('messageerror', onMessageError);
    try {
      remote[releaseProxy]();
    } catch {
      // Worker teardown below is authoritative.
    }
    worker.terminate();
    releaseSourceUrl();
  };

  const fail = (cause: unknown, code: string) => {
    const error = asError(cause, code);
    finish('FAILED', error);
    return error;
  };

  const onError = (event: ErrorEvent) => fail(new Error(event.message), 'DATABASE_WORKER_ERROR');
  const onMessageError = () => fail(new Error('messageerror'), 'DATABASE_WORKER_MESSAGE_ERROR');
  worker.addEventListener('error', onError);
  worker.addEventListener('messageerror', onMessageError);

  const withSession = <T>(operation: Promise<T>): Promise<T> =>
    new Promise<T>((resolveRequest, reject) => {
      // Retain only pending RPCs; racing a session-long Promise retains completed results.
      if (sessionError) reject(sessionError);
      else sessionRequests.add(reject);
      void operation.then(
        (value) => {
          sessionRequests.delete(reject);
          resolveRequest(value);
        },
        (cause) => {
          sessionRequests.delete(reject);
          reject(cause);
        },
      );
    });

  const runDerivedCorruptionCallbacks = (operation: string) => {
    for (const callback of derivedCorruptionCallbacks) {
      Promise.resolve()
        .then(() => callback(operation))
        .catch((cause) =>
          runtimeDiagnostics.error('IKU_DATABASE_DERIVED_CORRUPTION_HANDLER_FAILED', cause),
        );
    }
  };

  const runMainCorruptionCallbacks = async () => {
    await Promise.allSettled(activeOperations);
    if (terminal || disposal || state !== 'RECOVERY_REQUIRED') return;
    const info = await withSession(
      withProgress((listener) => remote.inspectMainCorruption(options.databasePath, listener)),
    );
    if (terminal || disposal || state !== 'RECOVERY_REQUIRED') return;
    for (const callback of mainCorruptionCallbacks) {
      Promise.resolve(callback(info)).catch((cause) =>
        runtimeDiagnostics.error('IKU_DATABASE_MAIN_CORRUPTION_HANDLER_FAILED', cause),
      );
    }
  };

  const scheduleMainCorruptionCallbacks = () => {
    if (mainCorruptionCallbackScheduled || acceptedRecovery || state !== 'RECOVERY_REQUIRED')
      return;
    mainCorruptionCallbackScheduled = true;
    setTimeout(() => {
      mainCorruptionCallbackScheduled = false;
      void runMainCorruptionCallbacks().catch((cause) =>
        runtimeDiagnostics.error('IKU_DATABASE_RECOVERY_INSPECTION_FAILED', cause),
      );
    }, 0);
  };

  const sendRequest = <T>(operation: string, payload?: unknown, admitted = false): Promise<T> => {
    const lifecycleRequest =
      admitted && (state === 'RECONNECTING' || state === 'RECOVERING' || state === 'MAINTENANCE');
    if (state !== 'READY' && !lifecycleRequest) {
      if (state === 'RECOVERY_REQUIRED') scheduleMainCorruptionCallbacks();
      const code =
        state === 'RECOVERY_REQUIRED'
          ? acceptedRecovery
            ? 'DATABASE_OPEN_RECOVERY_REQUIRED'
            : 'DATABASE_MAIN_CORRUPTION_CONFIRMED'
          : 'DATABASE_RUNTIME_NOT_READY';
      return Promise.reject(new DatabasePortError(code, state));
    }
    // Product's original bridge records its build-known kind, not this shared envelope name.
    const observation =
      operation === PRODUCT_WORKER_OPERATION
        ? undefined
        : runtimeDiagnostics.diagnosticBegin(
            'database.request',
            operation,
            'src/platform/sqlite/database-worker-runtime.ts',
          );
    const request = withSession(remote.request(operation, payload) as Promise<T>).catch((cause) => {
      const code = exactFailureCode(cause);
      if (!code) throw asError(cause, 'DATABASE_WORKER_OPERATION_FAILED');
      if (code === 'DATABASE_MAIN_CORRUPTION_CONFIRMED') {
        mainConfirmedCorrupt = true;
        state = 'RECOVERY_REQUIRED';
        scheduleMainCorruptionCallbacks();
        throw new DatabasePortError(
          'DATABASE_OPERATION_ABORTED_AFTER_RECOVERY',
          'DATABASE_OPERATION_ABORTED_AFTER_RECOVERY',
          { cause },
        );
      }
      if (code === 'DATABASE_ATTACHED_CORRUPTION') {
        setTimeout(() => runDerivedCorruptionCallbacks(operation), 0);
      }
      throw new DatabasePortError(code, code, { cause });
    });
    if (observation)
      void request.then(
        () => runtimeDiagnostics.diagnosticEnd(observation, 'complete'),
        () => runtimeDiagnostics.diagnosticEnd(observation, 'failure'),
      );
    activeOperations.add(request);
    void request.finally(() => activeOperations.delete(request)).catch(() => undefined);
    return request;
  };
  const runtime: DedicatedDatabaseRuntime = {
    async prepareMainRecoveryRestart(acceptRestore = true) {
      if (terminal || disposal || state !== 'RECOVERY_REQUIRED')
        throw new DatabasePortError('DATABASE_RECOVERY_NOT_REQUIRED', state);
      await Promise.allSettled(activeOperations);
      if (terminal || disposal || state !== 'RECOVERY_REQUIRED')
        throw new DatabasePortError('DATABASE_RUNTIME_NOT_READY', state);
      await withSession(remote.prepareMainRecoveryRestart(options.databasePath, acceptRestore));
      if (acceptRestore) acceptedRecovery = true;
    },
    get state() {
      return state;
    },
    request: (operation, payload) => sendRequest(operation, payload),
    reconnect(): Promise<void> {
      if (reconnectPromise) return reconnectPromise;
      if (terminal || disposal || state !== 'READY') {
        return Promise.reject(new DatabasePortError('DATABASE_RUNTIME_NOT_READY', state));
      }
      state = 'RECONNECTING';
      const attempt = (async () => {
        await withSession(remote.close(mainConfirmedCorrupt ? 'CONFIRMED_CORRUPT' : 'HEALTHY'));
        const result = await withSession(remote.open(options.databasePath));
        if (result === 'DATABASE_MAIN_CORRUPTION_CONFIRMED') {
          mainConfirmedCorrupt = true;
          acceptedRecovery = false;
          state = 'RECOVERY_REQUIRED';
          scheduleMainCorruptionCallbacks();
          throw new DatabasePortError(result, options.databasePath);
        }
        if (result === 'DATABASE_OPEN_RECOVERY_REQUIRED') {
          throw new DatabasePortError(result, options.databasePath);
        }
        if (disposal || terminal) return;
        mainConfirmedCorrupt = false;
        await runLifecycleWork(async (connection) => {
          for (const callback of connectCallbacks) {
            try {
              await callback(connection);
            } catch (cause) {
              runtimeDiagnostics.error('IKU_DATABASE_ON_CONNECT_FAILED', cause);
            }
          }
        });
        if (state !== 'RECONNECTING')
          throw new DatabasePortError('DATABASE_RUNTIME_NOT_READY', state);
        state = 'READY';
      })()
        .catch((cause) => {
          if (state === 'RECOVERY_REQUIRED' && !acceptedRecovery) throw cause;
          throw fail(cause, 'DATABASE_WORKER_RECONNECT_FAILED');
        })
        .finally(() => {
          if (reconnectPromise === attempt) reconnectPromise = null;
        });
      reconnectPromise = attempt;
      return attempt;
    },
    regularBackup(nowMs?: number): Promise<DatabaseRegularBackupResult> {
      if (state !== 'READY') {
        return Promise.reject(new DatabasePortError('DATABASE_RUNTIME_NOT_READY', state));
      }
      if (requiresOfflineBackup(options.databasePath)) {
        return runtime.withMaintenance(async () => {
          try {
            return await withSession(
              remote.regularBackup(nowMs) as Promise<DatabaseRegularBackupResult>,
            );
          } catch (cause) {
            if ((cause as Error).message === 'DATABASE_OFFLINE_REOPEN_FAILED') {
              throw fail(cause, 'DATABASE_OFFLINE_REOPEN_FAILED');
            }
            throw asError(cause, 'DATABASE_WORKER_BACKUP_FAILED');
          }
        });
      }
      const backupWork = withSession(
        remote.regularBackup(nowMs) as Promise<DatabaseRegularBackupResult>,
      ).catch((cause) => {
        throw asError(cause, 'DATABASE_WORKER_BACKUP_FAILED');
      });
      activeOperations.add(backupWork);
      void backupWork.finally(() => activeOperations.delete(backupWork)).catch(() => undefined);
      return backupWork;
    },
    async withMaintenance<T>(
      work: (connection: DatabaseMaintenanceConnection) => Promise<T>,
    ): Promise<T> {
      if (terminal || disposal || state !== 'READY') {
        if (state === 'RECOVERY_REQUIRED') {
          scheduleMainCorruptionCallbacks();
          throw new DatabasePortError(
            acceptedRecovery
              ? 'DATABASE_OPEN_RECOVERY_REQUIRED'
              : 'DATABASE_MAIN_CORRUPTION_CONFIRMED',
            state,
          );
        }
        throw new DatabasePortError('DATABASE_RUNTIME_NOT_READY', state);
      }
      state = 'MAINTENANCE';
      try {
        await Promise.allSettled(activeOperations);
        if (terminal || disposal || state !== 'MAINTENANCE') {
          throw new DatabasePortError('DATABASE_RUNTIME_NOT_READY', state);
        }
        return await runLifecycleWork(work);
      } finally {
        if (state === 'MAINTENANCE') state = 'READY';
      }
    },
    onConnect(callback): () => void {
      if (terminal || disposal) throw new DatabasePortError('DATABASE_RUNTIME_NOT_READY', state);
      connectCallbacks.add(callback);
      return () => connectCallbacks.delete(callback);
    },
    onDerivedCorruption(callback): () => void {
      if (terminal || disposal) throw new DatabasePortError('DATABASE_RUNTIME_NOT_READY', state);
      derivedCorruptionCallbacks.add(callback);
      return () => derivedCorruptionCallbacks.delete(callback);
    },
    onMainCorruption(callback): () => void {
      if (terminal || disposal) throw new DatabasePortError('DATABASE_RUNTIME_NOT_READY', state);
      mainCorruptionCallbacks.add(callback);
      return () => mainCorruptionCallbacks.delete(callback);
    },
    recoverMainDatabase(
      admitRecoveredConnection,
      requireAcknowledgement = false,
    ): Promise<DatabasePhysicalRecoveryResult> {
      if (recoveryPromise) return recoveryPromise;
      if (terminal || disposal || (state !== 'RECOVERY_REQUIRED' && !mainConfirmedCorrupt)) {
        return Promise.resolve({
          status: 'FAILED',
          message: 'DATABASE_RECOVERY_NOT_REQUIRED',
        });
      }
      acceptedRecovery = true;
      state = 'RECOVERING';
      const attempt = (async (): Promise<DatabasePhysicalRecoveryResult> => {
        await Promise.allSettled(activeOperations);
        const result = await withSession<DatabasePhysicalRecoveryResult>(
          withProgress<DatabasePhysicalRecoveryResult>((listener) =>
            remote.recoverMainDatabase(options.databasePath, listener),
          ),
        );
        if (result.status !== 'RECOVERED') {
          state = 'RECOVERY_REQUIRED';
          return result;
        }
        physicalExclusionWindow = true;
        const opened = await withSession(
          withProgress((listener) =>
            remote.open(options.databasePath, 'RECOVERY_ADMISSION', listener),
          ),
        );
        if (opened !== 'DATABASE_OPEN_READY') {
          state = 'RECOVERY_REQUIRED';
          return { status: 'FAILED', message: opened, reason: 'VALIDATION' };
        }
        await runLifecycleWork(async (connection) => {
          for (const callback of connectCallbacks) {
            try {
              await callback(connection);
            } catch (cause) {
              runtimeDiagnostics.error('IKU_DATABASE_ON_CONNECT_FAILED', cause);
            }
          }
          await admitRecoveredConnection(connection, result);
        });
        if (terminal || disposal || state !== 'RECOVERING') {
          throw new DatabasePortError('DATABASE_RUNTIME_NOT_READY', state);
        }
        if (!requireAcknowledgement) {
          clearRecoveryMarker(options.databasePath);
          acceptedRecovery = false;
        }
        physicalExclusionWindow = false;
        mainConfirmedCorrupt = false;
        state = requireAcknowledgement ? 'RECOVERY_ACK_REQUIRED' : 'READY';
        return result;
      })()
        .catch((cause) => {
          if (!terminal && !disposal) state = 'RECOVERY_REQUIRED';
          physicalExclusionWindow = false;
          return recoveryFailure(
            cause,
            exactFailureCode(cause) === 'DATABASE_MAIN_CORRUPTION_CONFIRMED'
              ? 'VALIDATION'
              : 'ADMISSION',
          );
        })
        .finally(() => {
          if (recoveryPromise === attempt) recoveryPromise = null;
        });
      recoveryPromise = attempt;
      return attempt;
    },
    acknowledgeMainRecovery(): void {
      if (state === 'RECOVERY_ACK_REQUIRED') {
        clearRecoveryMarker(options.databasePath);
        acceptedRecovery = false;
        state = 'READY';
      }
    },
    admitDerivedRawCleanup(): 'ADMITTED' | 'DEFERRED' {
      return physicalExclusionWindow ? 'ADMITTED' : 'DEFERRED';
    },
    dispose(): Promise<void> {
      if (disposal) return disposal;
      if (terminal) return Promise.resolve();
      state = 'CLOSING';
      disposal = (async () => {
        let closeError: Error | undefined;
        try {
          await reconnectPromise?.catch(() => undefined);
          if (terminal) return;
          await withTimeout(
            withSession(remote.close(mainConfirmedCorrupt ? 'CONFIRMED_CORRUPT' : 'HEALTHY')),
            options.closeTimeoutMs ?? 5000,
          );
        } catch (cause) {
          closeError = asError(cause, 'DATABASE_WORKER_CLOSE_FAILED');
        } finally {
          finish(closeError ? 'FAILED' : 'CLOSED', closeError);
        }
        if (closeError) throw closeError;
      })();
      return disposal;
    },
  };

  const closeOpening = () => {
    // Let the worker complete synchronous physical Open/repair before the original close deadline.
    void runtime.dispose().catch(() => undefined);
  };
  options.signal?.addEventListener('abort', closeOpening, { once: true });
  try {
    options.signal?.throwIfAborted();
    const result = await withProgress((listener) =>
      withSession(remote.open(options.databasePath, 'NORMAL', listener)),
    );
    options.signal?.throwIfAborted();
    releaseSourceUrl();
    if (!terminal) {
      state = result === 'DATABASE_OPEN_READY' ? 'READY' : 'RECOVERY_REQUIRED';
      mainConfirmedCorrupt = result !== 'DATABASE_OPEN_READY';
      acceptedRecovery = result === 'DATABASE_OPEN_RECOVERY_REQUIRED';
    }
    return runtime;
  } catch (cause) {
    if (options.signal?.aborted) {
      try {
        await runtime.dispose();
      } catch (closeError) {
        runtimeDiagnostics.error('DATABASE_WORKER_OPEN_CANCEL_EXIT_FAILED', closeError);
      }
      throw options.signal.reason;
    }
    throw fail(cause, 'DATABASE_WORKER_OPEN_FAILED');
  } finally {
    options.signal?.removeEventListener('abort', closeOpening);
  }
}
