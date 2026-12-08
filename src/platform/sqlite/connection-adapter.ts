import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, realpathSync, rmSync, statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * OWNER CONTRACT: C02 owns Main connection qualification and configuration.
 * Row120 delegates macOS statfs/F_GETLK selection to SQLite's native auto-lock VFS,
 * not a consumer classifier. The sibling probe is disposable, never business storage.
 * Main migration/recovery remains with the Worker and existing recovery policy.
 */

/** Zotero row120 equivalent: qualify before opening a possibly unsafe WAL Main. */
export function canUseWAL(databasePath: string): boolean {
  if (process.platform !== 'darwin') return true;
  let probePath: string | undefined;
  let probe: DatabaseSync | undefined;
  try {
    let physicalPath: string;
    try {
      physicalPath = realpathSync(databasePath);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
      physicalPath = join(realpathSync(dirname(databasePath)), 'main.sqlite');
    }
    const directory = dirname(physicalPath);
    // Missing filesystem facts must not qualify WAL, even if SQLite could fall back.
    statfsSync(directory);
    const candidate = join(directory, `.1ku-wal-probe-${randomUUID()}.sqlite`);
    const fd = openSync(candidate, 'wx', 0o600);
    probePath = candidate;
    closeSync(fd);
    probe = new DatabaseSync(candidate);
    // macOS defaults do not appear in compile_options. Verify the actual native VFS,
    // which is registered only by SQLite's Apple locking-style implementation.
    probe.exec("ATTACH DATABASE 'file::memory:?vfs=unix-nfs' AS locking_style");
    probe.exec('DETACH DATABASE locking_style');
    // EXCLUSIVE bypasses SQLite's shared-memory eligibility check: NEVER use it here.
    if (String(scalar(probe, 'PRAGMA locking_mode=NORMAL')).toLowerCase() !== 'normal')
      return false;
    return String(scalar(probe, 'PRAGMA journal_mode=WAL')).toLowerCase() === 'wal';
  } catch {
    // Zotero denies WAL on missing facts, read-only media or failed lock probes.
    return false;
  } finally {
    try {
      probe?.close();
    } finally {
      if (probePath)
        for (const suffix of ['', '-wal', '-shm', '-journal'])
          rmSync(`${probePath}${suffix}`, { force: true });
    }
  }
}

function scalar(database: DatabaseSync, sql: string): unknown {
  return Object.values(database.prepare(sql).get() as Record<string, unknown>)[0];
}

/**
 * One C02 open/reopen policy. Zotero applies NORMAL only with WAL; rollback mode keeps SQLite defaults.
 * The optional branch keeps qualification fixtures source-compatible.
 */
export function configureDatabase(
  database: DatabaseSync | { exec(sql: string): void },
  policy?: { readonly physicalFresh: boolean; readonly useWAL: boolean },
): void {
  if (!policy) {
    database.exec('PRAGMA busy_timeout = 5000');
    database.exec('PRAGMA journal_mode = WAL');
    database.exec('PRAGMA synchronous = NORMAL');
    database.exec('PRAGMA foreign_keys = ON');
    return;
  }
  const main = database as DatabaseSync;
  main.exec('PRAGMA busy_timeout = 5000');
  if (Number(scalar(main, 'PRAGMA busy_timeout')) !== 5000)
    throw new Error('DATABASE_BUSY_TIMEOUT_READBACK_FAILED');
  if (policy.physicalFresh) {
    main.exec('PRAGMA page_size=4096');
    main.exec("PRAGMA encoding='UTF-8'");
    if (
      Number(scalar(main, 'PRAGMA page_size')) !== 4096 ||
      String(scalar(main, 'PRAGMA encoding')).toUpperCase() !== 'UTF-8'
    ) {
      throw new Error('DATABASE_FRESH_FORMAT_READBACK_FAILED');
    }
  }
  const pageSize = Number(scalar(main, 'PRAGMA page_size'));
  if (!Number.isSafeInteger(pageSize) || pageSize <= 0)
    throw new Error('DATABASE_PAGE_SIZE_INVALID');
  const cachePages = Math.max(1, Math.floor(8192000 / pageSize));
  main.exec(`PRAGMA cache_size=${cachePages}`);
  if (Number(scalar(main, 'PRAGMA cache_size')) !== cachePages)
    throw new Error('DATABASE_CACHE_READBACK_FAILED');
  if (String(scalar(main, 'PRAGMA main.locking_mode=EXCLUSIVE')).toLowerCase() !== 'exclusive') {
    throw new Error('DATABASE_EXCLUSIVE_READBACK_FAILED');
  }
  const expectedMode = policy.useWAL ? 'wal' : 'delete';
  if (
    String(scalar(main, `PRAGMA journal_mode=${expectedMode.toUpperCase()}`)).toLowerCase() !==
    expectedMode
  ) {
    throw new Error('DATABASE_JOURNAL_MODE_READBACK_FAILED');
  }
  if (policy.useWAL) {
    main.exec('PRAGMA synchronous=NORMAL');
    if (Number(scalar(main, 'PRAGMA synchronous')) !== 1)
      throw new Error('DATABASE_SYNCHRONOUS_READBACK_FAILED');
  }
  main.exec('PRAGMA foreign_keys=ON');
  if (Number(scalar(main, 'PRAGMA foreign_keys')) !== 1)
    throw new Error('DATABASE_FOREIGN_KEYS_READBACK_FAILED');
}
