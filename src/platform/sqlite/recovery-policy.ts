/**
 * OWNER CONTRACT — C02 raw SQLite family repair/restore primitives.
 * Owns only exact lifecycle artifacts, validation, and bounded physical replacement ordering.
 * Does not own user decisions, Product/P008/Search currentness, or cross-runtime coordination.
 */
import {
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  readSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import type {
  DatabaseRecoveryOutcome,
  DatabaseRecoveryFailureReason,
  DatabasePhysicalRecoveryResult,
  DatabaseProgressListener,
} from '@/core/database/database-port';
export type {
  DatabaseRecoveryOutcome,
  DatabaseRecoveryFailureReason,
  DatabasePhysicalRecoveryResult,
} from '@/core/database/database-port';

export function recoveryFailure(
  cause: unknown,
  fallback: DatabaseRecoveryFailureReason = 'UNKNOWN',
): Extract<DatabasePhysicalRecoveryResult, { status: 'FAILED' | 'DEFERRED' }> {
  const error = cause as { code?: string; message?: string; errcode?: number } | null;
  const primary = typeof error?.errcode === 'number' ? error.errcode & 0xff : null;
  const transported = (/^DATABASE_OPEN_(PERMISSION|NO_SPACE|IN_USE|IO|VALIDATION)$/u.exec(
    error?.code ?? '',
  ) ??
    /^DATABASE_OPEN_(PERMISSION|NO_SPACE|IN_USE|IO|VALIDATION)$/u.exec(
      error?.message ?? '',
    ))?.[1] as DatabaseRecoveryFailureReason | undefined;
  const reason =
    transported ??
    (error?.code === 'ENOSPC' || primary === 13
      ? 'NO_SPACE'
      : ['EACCES', 'EPERM', 'EROFS'].includes(error?.code ?? '') || primary === 8 || primary === 3
        ? 'PERMISSION'
        : error?.code === 'EBUSY' || primary === 5 || primary === 6
          ? 'IN_USE'
          : ['EIO', 'ENOENT', 'ENODEV'].includes(error?.code ?? '') ||
              primary === 10 ||
              primary === 14
            ? 'IO'
            : isSqliteCorruptionError(cause)
              ? 'VALIDATION'
              : fallback);
  return {
    status: reason === 'IN_USE' ? 'DEFERRED' : 'FAILED',
    reason,
    message: cause instanceof Error ? cause.message : String(cause),
  };
}

export function readRecoveryOutcome(databasePath: string): DatabaseRecoveryOutcome | undefined {
  let text: string;
  try {
    text = readFileSync(createRecoveryMarkerPath(databasePath), 'utf8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw cause;
  }
  if (!text.trim()) return;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return;
  }
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (!['REPAIR', 'BACKUP', 'NEW_EMPTY'].includes(String(record.source))) return;
  return {
    source: record.source as DatabaseRecoveryOutcome['source'],
    ...(record.reason === 'NO_BACKUP' || record.reason === 'INVALID_BACKUP'
      ? { reason: record.reason }
      : {}),
    ...(typeof record.backupModifiedAt === 'number' && Number.isFinite(record.backupModifiedAt)
      ? { backupModifiedAt: record.backupModifiedAt }
      : {}),
    ...(typeof record.damagedPath === 'string' &&
    record.damagedPath.startsWith(`${databasePath}.quarantine-`) &&
    !/[\\/]/u.test(record.damagedPath.slice(`${databasePath}.quarantine-`.length))
      ? { damagedPath: record.damagedPath }
      : {}),
  };
}

function recordRecoveryOutcome(databasePath: string, outcome: DatabaseRecoveryOutcome): void {
  const marker = createRecoveryMarkerPath(databasePath);
  writeFileSync(`${marker}.tmp`, JSON.stringify(outcome), 'utf8');
  renameSync(`${marker}.tmp`, marker);
}

export function hasPendingMainRecovery(databasePath: string): boolean {
  return (
    existsSync(createRecoveryMarkerPath(databasePath)) || existsSync(`${databasePath}.repair.tmp`)
  );
}

export function readRecoveryBackupModifiedAt(databasePath: string): number | undefined {
  try {
    return statSync(`${databasePath}.bak`).mtimeMs;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw cause;
  }
}

export function isSqliteCorruptionError(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null) return false;
  const error = cause as { readonly code?: unknown; readonly errcode?: unknown };
  if (error.code !== 'ERR_SQLITE_ERROR' || typeof error.errcode !== 'number') return false;
  const primaryCode = error.errcode & 0xff;
  return primaryCode === 11 || primaryCode === 26;
}

export function createRecoveryMarkerPath(databasePath: string): string {
  return `${databasePath}.is.corrupt`;
}

/** Zotero Linux network-filesystem backup branch, using the owning Main mount only. */
export function requiresOfflineBackup(databasePath: string): boolean {
  if (process.platform !== 'linux') return false;
  const mainPath = resolve(databasePath);
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8');
  let longest = -1;
  let fsType = '';
  for (const line of mounts.split('\n')) {
    const [before, after] = line.split(' - ');
    if (!before || !after) continue;
    const mount = before
      .split(' ')[4]
      ?.replace(/\\(040|011|012|134)/gu, (_, code: string) =>
        String.fromCharCode(Number.parseInt(code, 8)),
      );
    if (!mount || !(mount === sep || mainPath === mount || mainPath.startsWith(`${mount}${sep}`)))
      continue;
    if (mount.length > longest) {
      longest = mount.length;
      fsType = after.split(' ')[0] ?? '';
    }
  }
  if (longest < 0) throw new Error('DATABASE_MAIN_MOUNT_UNKNOWN');
  return ['cifs', 'smb', 'smb2', 'nfs'].includes(fsType);
}

export function createQuarantinePath(databasePath: string, now = Date.now()): string {
  return `${databasePath}.quarantine-${now}-${randomUUID()}`;
}

function removeRequired(path: string): void {
  rmSync(path, { force: true });
}

function removeReplaySidecars(path: string): void {
  removeRequired(`${path}-journal`);
  removeRequired(`${path}-wal`);
  try {
    removeRequired(`${path}-shm`);
  } catch (cause) {
    console.error('IKU_DATABASE_SHM_CLEANUP_FAILED', cause);
  }
}

function integrity(path: string, quick = false): boolean {
  let database: DatabaseSync | null = null;
  try {
    database = new DatabaseSync(path, { readOnly: true });
    const row = database
      .prepare(`PRAGMA ${quick ? 'quick_check' : 'integrity_check'}(1)`)
      .get() as Record<string, unknown>;
    return Object.values(row)[0] === 'ok';
  } catch (cause) {
    if (isSqliteCorruptionError(cause)) return false;
    throw cause;
  } finally {
    database?.close();
  }
}

function copyBaseForValidation(source: string, target: string): boolean {
  removeRequired(target);
  removeRequired(`${target}.verified`);
  removeReplaySidecars(target);
  copyFileSync(source, target);
  return integrity(target);
}

export function prepareBaseOnlyRepairCandidate(databasePath: string): boolean {
  const candidatePath = `${databasePath}.repair.tmp`;
  const witnessPath = `${candidatePath}.verified`;
  let valid = false;
  try {
    if (!existsSync(databasePath)) return false;
    valid = copyBaseForValidation(databasePath, candidatePath);
    if (!valid) return false;
    const candidate = statSync(candidatePath);
    writeFileSync(
      witnessPath,
      JSON.stringify({ size: candidate.size, lastModified: candidate.mtimeMs }),
      'utf8',
    );
    return true;
  } finally {
    if (!valid) {
      rmSync(candidatePath, { force: true });
      rmSync(witnessPath, { force: true });
    }
  }
}

function verifiedRepairCandidate(
  databasePath: string,
  onProgress?: DatabaseProgressListener,
): string | null {
  const candidatePath = `${databasePath}.repair.tmp`;
  const witnessPath = `${candidatePath}.verified`;
  if (!existsSync(candidatePath)) {
    rmSync(witnessPath, { force: true });
    removeReplaySidecars(candidatePath);
    return null;
  }
  let valid = false;
  try {
    const witness = JSON.parse(readFileSync(witnessPath, 'utf8')) as {
      readonly size?: unknown;
      readonly lastModified?: unknown;
    };
    const candidate = statSync(candidatePath);
    valid = witness.size === candidate.size && witness.lastModified === candidate.mtimeMs;
  } catch {
    // Missing or stale witness requires a full revalidation below.
  }
  if (!valid) {
    onProgress?.('CHECKING');
    valid = integrity(candidatePath);
  }
  rmSync(witnessPath, { force: true });
  if (valid) return candidatePath;
  rmSync(candidatePath, { force: true });
  removeReplaySidecars(candidatePath);
  return null;
}

export function applyPendingRepairBeforeOpen(
  databasePath: string,
  onProgress?: DatabaseProgressListener,
): boolean {
  for (const suffix of ['.check.tmp', '.bak.reindex.tmp'] as const) {
    const temporaryPath = `${databasePath}${suffix}`;
    try {
      removeRequired(temporaryPath);
      removeReplaySidecars(temporaryPath);
    } catch (cause) {
      console.error('IKU_DATABASE_INTERRUPTED_REPAIR_CLEANUP_FAILED', cause);
    }
  }

  const candidatePath = verifiedRepairCandidate(databasePath, onProgress);
  if (!candidatePath) return false;
  // A stale journal must never be replayed into the verified replacement.
  removeReplaySidecars(databasePath);
  renameSync(candidatePath, databasePath);
  removeRequired(createRecoveryMarkerPath(databasePath));
  return true;
}

function mainHasWALHeader(databasePath: string): boolean | null {
  let fd: number;
  try {
    fd = openSync(databasePath, 'r');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw cause;
  }
  try {
    const header = Buffer.alloc(20);
    return readSync(fd, header, 0, header.length, 0) >= 20 && header[18] === 2;
  } finally {
    closeSync(fd);
  }
}

function revertWALHeader(databasePath: string): void {
  const fd = openSync(databasePath, 'r+');
  try {
    if (writeSync(fd, Buffer.from([1, 1]), 0, 2, 18) !== 2) {
      throw new Error('DATABASE_ROLLBACK_HEADER_WRITE_FAILED');
    }
  } finally {
    closeSync(fd);
  }
}

/** Row065: convert an unsafe WAL family before opening the live Main. */
export function normalizeMainToRollbackBeforeOpen(databasePath: string): void {
  const walHeader = mainHasWALHeader(databasePath);
  if (walHeader === null) return;
  let walSize: number | null;
  try {
    walSize = statSync(`${databasePath}-wal`).size;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    walSize = null;
  }
  if (!walHeader && walSize === null) return;

  if (walSize !== null && walSize > 0) {
    const candidatePath = join(tmpdir(), `1ku.${randomUUID()}.sqlite`);
    const swapPath = `${databasePath}.convert-tmp`;
    try {
      copyFileSync(databasePath, candidatePath);
      copyFileSync(`${databasePath}-wal`, `${candidatePath}-wal`);
      let valid = false;
      try {
        const candidate = new DatabaseSync(candidatePath);
        try {
          const mode = candidate.prepare('PRAGMA journal_mode=DELETE').get() as Record<
            string,
            unknown
          >;
          if (String(Object.values(mode)[0]).toLowerCase() !== 'delete') {
            throw new Error('DATABASE_ROLLBACK_CONVERSION_FAILED');
          }
        } finally {
          candidate.close();
        }
        valid = integrity(candidatePath);
      } catch (cause) {
        if (!isSqliteCorruptionError(cause)) throw cause;
      }
      if (!valid) {
        removeRequired(candidatePath);
        removeReplaySidecars(candidatePath);
        copyFileSync(databasePath, candidatePath);
        revertWALHeader(candidatePath);
        if (!integrity(candidatePath)) throw new Error('DATABASE_ROLLBACK_CANDIDATE_INVALID');
      }
      copyFileSync(candidatePath, swapPath);
      renameSync(swapPath, databasePath);
    } finally {
      removeRequired(candidatePath);
      removeReplaySidecars(candidatePath);
      removeRequired(swapPath);
    }
  } else if (walHeader) {
    revertWALHeader(databasePath);
  }
  removeRequired(`${databasePath}-wal`);
  removeRequired(`${databasePath}-shm`);
}

function validatedBackupCandidate(
  databasePath: string,
  onProgress?: DatabaseProgressListener,
): string | null {
  const backupPath = `${databasePath}.bak`;
  if (!existsSync(backupPath)) return null;
  removeReplaySidecars(backupPath);
  let sourcePath = backupPath;
  if (!integrity(backupPath)) {
    if (!integrity(backupPath, true)) return null;
    const reindexPath = `${databasePath}.bak.reindex.tmp`;
    removeRequired(reindexPath);
    removeReplaySidecars(reindexPath);
    copyFileSync(backupPath, reindexPath);
    const repair = new DatabaseSync(reindexPath);
    try {
      onProgress?.('REPAIRING');
      repair.exec('REINDEX');
    } catch (cause) {
      if (!isSqliteCorruptionError(cause) && !/constraint/iu.test(String(cause))) throw cause;
      return null;
    } finally {
      repair.close();
      removeReplaySidecars(reindexPath);
    }
    onProgress?.('CHECKING');
    if (!integrity(reindexPath)) return null;
    sourcePath = reindexPath;
  }
  const restorePath = `${databasePath}.restore.tmp`;
  removeRequired(restorePath);
  removeReplaySidecars(restorePath);
  copyFileSync(sourcePath, restorePath);
  return restorePath;
}

function preserveDamagedSidecars(databasePath: string, damagedPath: string): void {
  for (const suffix of ['-journal', '-wal'] as const) {
    const source = `${databasePath}${suffix}`;
    if (!existsSync(source)) continue;
    try {
      renameSync(source, `${damagedPath}${suffix}`);
    } catch (cause) {
      console.error('IKU_DATABASE_DAMAGED_SIDECAR_MOVE_FAILED', cause);
    }
  }
  try {
    removeRequired(`${databasePath}-shm`);
  } catch (cause) {
    console.error('IKU_DATABASE_SHM_CLEANUP_FAILED', cause);
  }
}

export function recoverMainDatabaseFiles(options: {
  readonly databasePath: string;
  readonly platform?: NodeJS.Platform;
  readonly onProgress?: DatabaseProgressListener;
}): DatabasePhysicalRecoveryResult {
  const { databasePath } = options;
  if (!existsSync(createRecoveryMarkerPath(databasePath))) {
    return { status: 'FAILED', message: 'DATABASE_RECOVERY_MARKER_REQUIRED', reason: 'ADMISSION' };
  }

  try {
    options.onProgress?.('CHECKING');
    const checkPath = `${databasePath}.check.tmp`;
    const reindexPath = `${databasePath}.bak.reindex.tmp`;
    rmSync(reindexPath, { force: true });
    removeReplaySidecars(reindexPath);

    const interrupted = readRecoveryOutcome(databasePath);
    if (existsSync(databasePath)) {
      let valid = false;
      try {
        valid = copyBaseForValidation(databasePath, checkPath);
      } finally {
        rmSync(checkPath, { force: true });
        removeReplaySidecars(checkPath);
      }
      if (valid) {
        // Zotero keeps a valid base in place: no missing-Main window or older backup rollback.
        removeRequired(`${databasePath}.repair.tmp`);
        removeRequired(`${databasePath}.repair.tmp.verified`);
        removeReplaySidecars(`${databasePath}.repair.tmp`);
        removeReplaySidecars(databasePath);
        return { status: 'RECOVERED', ...(interrupted ?? { source: 'LIVE' as const }) };
      }
    }

    let source: DatabaseRecoveryOutcome['source'] = 'REPAIR';
    let candidatePath = verifiedRepairCandidate(databasePath, options.onProgress);
    const backupPath = `${databasePath}.bak`;
    const backupExists = existsSync(backupPath);
    const backupModifiedAt = backupExists ? statSync(backupPath).mtimeMs : undefined;
    if (!candidatePath) {
      source = 'BACKUP';
      candidatePath = validatedBackupCandidate(databasePath, options.onProgress);
    }
    if (!candidatePath) {
      source = 'NEW_EMPTY';
      candidatePath = `${databasePath}.restore.tmp`;
      removeRequired(candidatePath);
      removeReplaySidecars(candidatePath);
      const fresh = new DatabaseSync(candidatePath);
      try {
        fresh.exec('PRAGMA user_version=0');
      } finally {
        fresh.close();
      }
    }

    const outcome: DatabaseRecoveryOutcome = {
      source,
      ...(source === 'NEW_EMPTY'
        ? { reason: backupExists ? ('INVALID_BACKUP' as const) : ('NO_BACKUP' as const) }
        : {}),
      ...(backupModifiedAt !== undefined ? { backupModifiedAt } : {}),
      damagedPath:
        interrupted?.damagedPath &&
        (!existsSync(databasePath) || !existsSync(interrupted.damagedPath))
          ? interrupted.damagedPath
          : createQuarantinePath(databasePath),
    };
    // Keep the selected outcome across a crash before/after the physical swap and Product admission.
    recordRecoveryOutcome(databasePath, outcome);
    if (existsSync(databasePath)) {
      try {
        renameSync(databasePath, outcome.damagedPath!);
      } catch (cause) {
        return recoveryFailure(cause);
      }
    }
    preserveDamagedSidecars(databasePath, outcome.damagedPath!);
    removeReplaySidecars(databasePath);
    renameSync(candidatePath, databasePath);
    return { status: 'RECOVERED', ...outcome };
  } catch (cause) {
    return recoveryFailure(cause);
  }
}

export function persistRecoveryMarker(databasePath: string): void {
  writeFileSync(createRecoveryMarkerPath(databasePath), '', { flag: 'a' });
}

export function clearRecoveryMarker(databasePath: string): void {
  rmSync(createRecoveryMarkerPath(databasePath), { force: true });
}

export async function quarantineDatabase(databasePath: string, now = Date.now()): Promise<string> {
  const target = createQuarantinePath(databasePath, now);
  renameSync(databasePath, target);
  return target;
}
