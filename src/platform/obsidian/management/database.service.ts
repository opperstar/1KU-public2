import type { OnApplicationShutdown } from '@nestjs/common';
import { dirname } from 'node:path';
import { OnEvent } from '@/app/runtime/management/decorators';
import type { DatabaseLifecycleInteractionRuntime } from '@/app/wiring/database-lifecycle-interaction-runtime';
import { ProductWorkerBridge } from '@/data/knowledge/product-worker-bridge';
import {
  prepareC01Activation,
  ProductSourceC01Runtime,
} from '@/data/knowledge/portable/product-source-c01-runtime';
import {
  PRODUCT_DATABASE_VERSION_TOO_NEW,
  type DatabaseRecoveryOutcome,
  type DatabasePhysicalRecoveryResult,
} from '@/core/database/database-port';
import type { DatabaseMaintenanceConnection } from '@/platform/sqlite/database-worker-runtime';
import type { LazyDatabaseRuntime } from '@/platform/sqlite/lazy-database-runtime';
import { recoveryFailure } from '@/platform/sqlite/recovery-policy';
import { DatabaseRepository, type LibraryFoundation } from './database.repository';

export interface LibraryMain extends LibraryFoundation {
  readonly database: LazyDatabaseRuntime;
  readonly product: ProductWorkerBridge;
  readonly rebuiltMain: boolean;
}

/** Adapted from Immich 4aa31d server/src/services/database.service.ts:
 * onBootstrap -> exclusive maintenance -> schema/version admission -> later services.
 * PostgreSQL/vector checks are replaced by the existing SQLite Product preflight/initialize Owners.
 * Immich's maintenance-worker split uses the original 1KU recovery interaction in this Host.
 */
export class DatabaseService implements OnApplicationShutdown {
  private startup: Promise<LibraryMain | null> | null = null;
  private closing: Promise<void> | null = null;
  private recovery: Promise<DatabasePhysicalRecoveryResult> | null = null;
  private recoveryPreparation: Promise<void> | null = null;
  private unregisterCorruption: (() => void) | null = null;
  private restoreProgress: (() => void) | null = null;

  constructor(
    private readonly databaseRepository: DatabaseRepository,
    private readonly interaction: DatabaseLifecycleInteractionRuntime,
    private readonly restartPlugin: () => Promise<void>,
    private readonly onFailureAcknowledge?: () => void,
    private readonly onTerminal?: () => void,
  ) {}

  async onBootstrap(): Promise<void> {
    await this.getReady();
  }

  getReady(): Promise<LibraryMain | null> {
    this.databaseRepository.signal.throwIfAborted();
    return (this.startup ??= this.start());
  }

  onProgress(phase: 'CHECKING' | 'REPAIRING' | null): void {
    this.restoreProgress?.();
    this.restoreProgress = null;
    if (phase && !this.databaseRepository.signal.aborted)
      this.restoreProgress = this.interaction.showProgress(false, phase === 'REPAIRING');
  }

  private async initializeProduct(
    foundation: LibraryFoundation,
    connection: DatabaseMaintenanceConnection,
    recovery?: DatabaseRecoveryOutcome,
  ) {
    const product = new ProductWorkerBridge(connection);
    const freshRecovery = recovery?.source === 'NEW_EMPTY';
    const allowFresh = foundation.allowFreshMain || freshRecovery;
    const preflight = await product.preflight(foundation.portable.libraryId, allowFresh);
    if (
      foundation.c01BootstrapRequired &&
      !freshRecovery &&
      !allowFresh &&
      preflight.kind === 'FRESH'
    )
      await prepareC01Activation(foundation.portable, true);
    let preservationKind;
    let restore =
      preflight.kind === 'CURRENT' &&
      (preflight.protectedTarget !== null || preflight.integrityCheckRequired)
        ? this.interaction.showProgress()
        : () => {};
    const upgradeProgress =
      preflight.kind === 'UPGRADE'
        ? setTimeout(() => {
            restore = this.interaction.showProgress(true);
          }, 500)
        : undefined;
    try {
      if (
        preflight.kind === 'UPGRADE' ||
        (preflight.kind === 'CURRENT' &&
          (preflight.protectedTarget !== null || preflight.integrityCheckRequired))
      ) {
        const preservation = await connection.preserveForProductMutation({
          libraryId: foundation.portable.libraryId,
          fromVersion:
            preflight.kind === 'UPGRADE' ? preflight.fromVersion : preflight.targetVersion,
          targetVersion: preflight.targetVersion,
          protectedTarget: preflight.protectedTarget,
        });
        if (preservation) preservationKind = preservation.kind;
      }
      const initialized = await product.initialize(
        foundation.portable.libraryId,
        allowFresh,
        preflight,
        preservationKind ? preflight.targetVersion : undefined,
        preservationKind,
      );
      if (initialized.status !== 'READY') throw new Error('DATABASE_RECOVERY_PRODUCT_NOT_READY');
      if (freshRecovery || foundation.identity.compatibilityLibrary?.pending)
        await new ProductSourceC01Runtime(
          foundation.portable.libraryId,
          product,
          foundation.portable,
        ).activate(false);
      return initialized;
    } finally {
      clearTimeout(upgradeProgress);
      restore();
    }
  }

  private async start(): Promise<LibraryMain | null> {
    let foundation: LibraryFoundation | null = null;
    try {
      foundation = await this.databaseRepository.getFoundation();
      if (!foundation) return null;
      const database = await this.databaseRepository.getDatabase();
      if (!database) return null;
      const { identity } = foundation;
      const { signal } = this.databaseRepository;
      let finishRecovery!: (
        result: DatabasePhysicalRecoveryResult | { status: 'CANCELLED' },
      ) => void;
      const waitForDecision = () => {
        const { promise, resolve } = Promise.withResolvers<
          DatabasePhysicalRecoveryResult | { status: 'CANCELLED' }
        >();
        finishRecovery = resolve;
        return promise;
      };
      const recovered = waitForDecision();
      let usedPhysicalRecovery = false;
      let rebuiltMain = false;
      const initialize = async (
        connection: DatabaseMaintenanceConnection,
        outcome?: DatabaseRecoveryOutcome,
      ) => {
        const initialized = await this.initializeProduct(foundation!, connection, outcome);
        rebuiltMain =
          initialized.createdFresh &&
          ((identity.identityMode === 'EXISTING' && !identity.compatibilityLibrary?.pending) ||
            outcome?.source === 'NEW_EMPTY');
      };
      const cancel = () => finishRecovery({ status: 'CANCELLED' });
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      let verifiedRepairPending = false;
      const recover = () =>
        (this.recovery ??= (async () => {
          signal.throwIfAborted();
          const result = await database.recoverMainDatabase(async (connection, outcome) => {
            await initialize(connection, outcome);
          }, true);
          if (result.status === 'RECOVERED' || result.reason === 'VALIDATION')
            verifiedRepairPending = false;
          if (result.status !== 'RECOVERED') finishRecovery({ ...result, status: 'FAILED' });
          return result;
        })());
      const acknowledge = async () => {
        try {
          const result = await this.recovery;
          if (result?.status !== 'RECOVERED') return;
          signal.throwIfAborted();
          await database.acknowledgeMainRecovery();
          signal.throwIfAborted();
          finishRecovery(result);
        } catch (cause) {
          finishRecovery({ ...recoveryFailure(cause), status: 'FAILED' });
          throw cause;
        }
      };
      this.unregisterCorruption = database.onMainCorruption((info) => {
        if (signal.aborted) return;
        verifiedRepairPending = info?.repairCandidateAvailable ?? false;
        this.interaction.presentMainCorruption(
          async () => {
            try {
              signal.throwIfAborted();
              await (this.recoveryPreparation =
                database.prepareMainRecoveryRestart(!verifiedRepairPending));
              signal.throwIfAborted();
              // Restart closes this context: never join the restart itself to its own exit drain.
              await this.restartPlugin();
            } catch (cause) {
              this.onTerminal?.();
              const failed = {
                ...recoveryFailure(cause),
                directory: dirname(foundation!.canonicalMainPath),
              };
              finishRecovery({ ...failed, status: 'FAILED' });
              return failed;
            }
          },
          cancel,
          this.onFailureAcknowledge,
          info,
        );
      });
      try {
        try {
          await database.withMaintenance((connection) => initialize(connection));
        } catch (cause) {
          signal.throwIfAborted();
          const code = (cause as { code?: unknown }).code;
          if (code === PRODUCT_DATABASE_VERSION_TOO_NEW && !identity.compatibilityLibrary) {
            this.interaction.presentVersionIncompatibility(
              this.databaseRepository.pluginVersion,
              async () => {
                try {
                  signal.throwIfAborted();
                  await (this.recoveryPreparation =
                    this.databaseRepository.acceptVersionAlternative(identity));
                  signal.throwIfAborted();
                  await this.restartPlugin();
                } catch (shutdownCause) {
                  this.onTerminal?.();
                  const failure = recoveryFailure(shutdownCause);
                  finishRecovery({ ...failure, status: 'FAILED' });
                  return failure;
                }
              },
              () => {
                this.onTerminal?.();
                cancel();
                this.onFailureAcknowledge?.();
              },
              this.onFailureAcknowledge,
            );
            const outcome = await recovered;
            signal.throwIfAborted();
            if (outcome.status === 'CANCELLED') return null;
            throw cause;
          }
          if (
            code !== 'DATABASE_OPEN_RECOVERY_REQUIRED' &&
            code !== 'DATABASE_MAIN_CORRUPTION_CONFIRMED' &&
            code !== 'DATABASE_OPERATION_ABORTED_AFTER_RECOVERY'
          )
            throw cause;
          if (code === 'DATABASE_OPEN_RECOVERY_REQUIRED')
            this.interaction.resumeAcceptedRecovery(
              recover,
              acknowledge,
              this.onFailureAcknowledge,
            );
          const outcome = await recovered;
          signal.throwIfAborted();
          if (outcome.status !== 'RECOVERED')
            throw new Error(
              outcome.status === 'CANCELLED' ? 'DATABASE_RECOVERY_CANCELLED' : outcome.message,
              { cause },
            );
          usedPhysicalRecovery = true;
        }
        if (identity.compatibilityLibrary?.pending && usedPhysicalRecovery) {
          await (this.recoveryPreparation =
            this.databaseRepository.acknowledgeVersionAlternative(identity));
        } else if (identity.compatibilityLibrary?.pending) {
          signal.throwIfAborted();
          const confirmed = waitForDecision();
          const complete = {
            status: 'RECOVERED',
            source: 'NEW_EMPTY',
            reason: 'INCOMPATIBLE_VERSION',
          } as const;
          this.interaction.resumeAcceptedRecovery(
            async () => complete,
            async () => {
              try {
                await (this.recoveryPreparation =
                  this.databaseRepository.acknowledgeVersionAlternative(identity));
                finishRecovery(complete);
              } catch (cause) {
                finishRecovery({ ...recoveryFailure(cause), status: 'FAILED' });
                throw cause;
              }
            },
            this.onFailureAcknowledge,
          );
          const outcome = await confirmed;
          signal.throwIfAborted();
          if (outcome.status !== 'RECOVERED') throw new Error('DATABASE_COMPATIBILITY_NOT_READY');
        }
        signal.throwIfAborted();
        return { ...foundation, database, product: new ProductWorkerBridge(database), rebuiltMain };
      } finally {
        signal.removeEventListener('abort', cancel);
      }
    } catch (cause) {
      if (!this.databaseRepository.signal.aborted)
        this.interaction.presentStartupFailure(
          {
            ...recoveryFailure(cause),
            ...(foundation ? { directory: dirname(foundation.canonicalMainPath) } : {}),
          },
          this.onFailureAcknowledge,
        );
      try {
        await this.release();
      } catch (cleanupCause) {
        throw new AggregateError([cause, cleanupCause], 'DATABASE_ADMISSION_EXIT_FAILED', {
          cause: cleanupCause,
        });
      }
      throw cause;
    }
  }

  private async release(): Promise<void> {
    const failures: unknown[] = [];
    const unregister = this.unregisterCorruption;
    this.unregisterCorruption = null;
    try {
      unregister?.();
    } catch (cause) {
      failures.push(cause);
    }
    await Promise.allSettled([this.recovery, this.recoveryPreparation]);
    try {
      this.restoreProgress?.();
    } catch (cause) {
      failures.push(cause);
    }
    this.restoreProgress = null;
    try {
      await this.databaseRepository.shutdown();
    } catch (cause) {
      failures.push(cause);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'DATABASE_SERVICE_EXIT_FAILED');
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.databaseRepository.stop();
    return (this.closing = (async () => {
      await this.startup?.catch(() => undefined);
      await this.release();
    })());
  }

  async onApplicationShutdown(): Promise<void> {
    // Nest invokes this after BaseModule's awaited AppShutdown, so accepted business work drains first.
    await this.close();
  }
}

OnEvent({ name: 'AppBootstrap', priority: -200 })(
  DatabaseService.prototype,
  'onBootstrap',
  Object.getOwnPropertyDescriptor(DatabaseService.prototype, 'onBootstrap')!,
);
