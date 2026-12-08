/** Immich 4aa31d38bfde5cb1949837307d521840126af400, server/src/repositories/user.repository.ts.
 * Vault-local adaptation of getMetadata/upsertMetadata: the DB identity replaces userId.
 * Owns only metadata persistence and first import; no Main, business schema, cache or queue.
 */
import { DatabaseSync } from 'node:sqlite';
import { normalizeStorageKey, type KeyValueStorage } from '@/core/storage/key-value-storage';
import { APP_PREFERENCES_STORAGE_KEYS } from '@/core/preferences/preferences';

const { canonical: PREFERENCES_KEY } = APP_PREFERENCES_STORAGE_KEYS;

export class UserRepository implements KeyValueStorage {
  private opening: Promise<DatabaseSync> | undefined;
  private closed = false;

  constructor(
    private readonly path: string,
    private readonly readLegacy: () => Promise<unknown>,
  ) {}

  /** Admission must distinguish this approved settings file from a stranded Library database. */
  static isPreferenceDatabase(path: string): boolean {
    let database: DatabaseSync | undefined;
    try {
      database = new DatabaseSync(path, { readOnly: true });
      if (database.prepare('PRAGMA user_version').get()!.user_version !== 1) return false;
      const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      if (tables.length !== 1 || tables[0]!.name !== 'user_metadata') return false;
      const columns = database.prepare('PRAGMA table_info(user_metadata)').all();
      if (columns.length !== 2 || columns[0]!.name !== 'key' || columns[1]!.name !== 'value')
        return false;
      return database
        .prepare('SELECT key, value FROM user_metadata')
        .all()
        .every((row) => {
          if (row.key !== PREFERENCES_KEY || typeof row.value !== 'string') return false;
          const value = JSON.parse(row.value) as unknown;
          return value !== null && typeof value === 'object' && !Array.isArray(value);
        });
    } catch {
      return false;
    } finally {
      database?.close();
    }
  }

  private open(): Promise<DatabaseSync> {
    if (this.closed) return Promise.reject(new Error('USER_REPOSITORY_CLOSED'));
    return (this.opening ??= this.initialize());
  }

  private async initialize(): Promise<DatabaseSync> {
    const database = new DatabaseSync(this.path);
    try {
      const version = Number(database.prepare('PRAGMA user_version').get()!.user_version);
      if (version !== 0 && version !== 1) throw new Error('USER_METADATA_SCHEMA_UNSUPPORTED');
      if (version === 0) {
        database.exec('BEGIN IMMEDIATE');
        try {
          database.exec('CREATE TABLE user_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
          database.exec('PRAGMA user_version = 1');
          database.exec('COMMIT');
        } catch (cause) {
          database.exec('ROLLBACK');
          throw cause;
        }
      }
      if (!database.prepare('SELECT key FROM user_metadata WHERE key = ?').get(PREFERENCES_KEY)) {
        const legacy = await this.readLegacy();
        const data =
          legacy && typeof legacy === 'object' ? (legacy as Record<string, unknown>) : {};
        const value =
          data[PREFERENCES_KEY] ??
          data[APP_PREFERENCES_STORAGE_KEYS.v2] ??
          data[APP_PREFERENCES_STORAGE_KEYS.v1] ??
          {};
        database
          .prepare(
            'INSERT INTO user_metadata (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING',
          )
          .run(PREFERENCES_KEY, JSON.stringify(value));
      }
      return database;
    } catch (cause) {
      database.close();
      throw cause;
    }
  }

  async get<T>(key: string): Promise<T | null> {
    const database = await this.open();
    const row = database
      .prepare('SELECT value FROM user_metadata WHERE key = ?')
      .get(normalizeStorageKey(key));
    if (!row) return null;
    if (typeof row.value !== 'string') throw new Error('USER_METADATA_VALUE_INVALID');
    return JSON.parse(row.value) as T;
  }

  async set<T>(key: string, value: T): Promise<void> {
    const database = await this.open();
    database
      .prepare(`INSERT INTO user_metadata (key, value) VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
      WHERE user_metadata.value <> excluded.value`)
      .run(normalizeStorageKey(key), JSON.stringify(value));
  }

  async remove(key: string): Promise<void> {
    const database = await this.open();
    database.prepare('DELETE FROM user_metadata WHERE key = ?').run(normalizeStorageKey(key));
  }

  async dispose(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const database = await this.opening?.catch(() => undefined);
    database?.close();
    this.opening = undefined;
  }
}
