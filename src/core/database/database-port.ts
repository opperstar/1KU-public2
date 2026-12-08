/**
 * OWNER CONTRACT
 * Owns the platform-neutral async database request contract and transport-safe failures.
 * Does not own Workers, SQLite, paths, schema, migrations, repositories, or lifecycle.
 * Consumers send build-known operation names and structured-clone-safe payloads only.
 */
export interface DatabasePort {
  request<T>(operation: string, payload?: unknown): Promise<T>;
}

export type DatabaseWorkerOpenResult =
  | 'DATABASE_OPEN_READY'
  | 'DATABASE_OPEN_RECOVERY_REQUIRED'
  | 'DATABASE_MAIN_CORRUPTION_CONFIRMED';
export type DatabaseWorkerOpenMode = 'NORMAL' | 'RECOVERY_ADMISSION';
export const PRODUCT_DATABASE_VERSION_TOO_NEW = 'PRODUCT_DATABASE_VERSION_TOO_NEW';

export type DatabaseWorkerCloseMode = 'HEALTHY' | 'CONFIRMED_CORRUPT';
export type DatabaseProgressPhase = 'CHECKING' | 'REPAIRING';
export type DatabaseProgressListener = (phase: DatabaseProgressPhase) => void;

export interface DatabaseRecoveryOutcome {
  readonly source: 'LIVE' | 'REPAIR' | 'BACKUP' | 'NEW_EMPTY';
  readonly reason?: 'NO_BACKUP' | 'INVALID_BACKUP' | 'INCOMPATIBLE_VERSION';
  readonly backupModifiedAt?: number;
  readonly damagedPath?: string;
}

export type DatabaseRecoveryFailureReason =
  | 'PERMISSION'
  | 'NO_SPACE'
  | 'IN_USE'
  | 'IO'
  | 'VALIDATION'
  | 'ADMISSION'
  | 'CONTINUATION'
  | 'UNKNOWN';

export type DatabasePhysicalRecoveryResult =
  | ({ readonly status: 'RECOVERED' } & DatabaseRecoveryOutcome)
  | {
      readonly status: 'DEFERRED' | 'FAILED';
      readonly message: string;
      readonly reason?: DatabaseRecoveryFailureReason;
      readonly directory?: string;
    };

export interface DatabaseMainCorruptionInfo {
  readonly repairCandidateAvailable: boolean;
  readonly backupModifiedAt?: number;
}

export type DatabaseRegularBackupResult =
  | { readonly status: 'COMPLETED' }
  | { readonly status: 'SKIPPED_UNCHANGED' | 'SKIPPED_INTERVAL' | 'DEFERRED' }
  | { readonly status: 'FAILED'; readonly message: string };

export interface DatabaseProductPreservationRequest {
  readonly libraryId: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly protectedTarget: string | null;
}

export type DatabaseProductPreservationKind = 'UPGRADE_PRESTATE' | 'CURRENT_REPAIR_PRESTATE';

/** Thin RPC surface exposed by the one dedicated database Worker. */
export interface DatabaseWorkerApi {
  prepareMainRecoveryRestart(databasePath: string, acceptRestore?: boolean): void;
  inspectMainCorruption(
    databasePath: string,
    onProgress?: DatabaseProgressListener,
  ): DatabaseMainCorruptionInfo;
  recoverMainDatabase(
    databasePath: string,
    onProgress?: DatabaseProgressListener,
  ): Promise<DatabasePhysicalRecoveryResult>;
  open(
    databasePath: string,
    mode?: DatabaseWorkerOpenMode,
    onProgress?: DatabaseProgressListener,
  ): DatabaseWorkerOpenResult;
  request(operation: string, payload?: unknown): unknown;
  regularBackup(nowMs?: number): Promise<DatabaseRegularBackupResult>;
  preserveForProductMutation(
    request: DatabaseProductPreservationRequest,
  ): Promise<{ readonly kind: DatabaseProductPreservationKind } | false>;
  close(mode?: DatabaseWorkerCloseMode): Promise<void>;
}

export class DatabasePortError extends Error {
  override readonly name = 'DatabasePortError';

  constructor(
    readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
