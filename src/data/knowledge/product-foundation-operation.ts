/**
 * OWNER CONTRACT — Product released database lineage inside the one DB Worker.
 * Owns fresh schema publication, current admission, authorized schema/FK integrity repair,
 * development schema rebuild and version facts.
 * Does not own C02 connection/backup/recovery, Worker transport, or Domain continuation.
 * Disposable development schemas are rebuilt here; consumers never back up or migrate them.
 */
import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  PRODUCT_DATABASE_VERSION_TOO_NEW,
  type DatabaseProductPreservationKind,
} from '@/core/database/database-port';
import { drizzle } from 'drizzle-orm/node-sqlite';
import { TAG_CANONICAL_RECIPE_VERSION } from '@/core/tags/tag';
import { parseLibraryId, type LibraryId } from '@/core/knowledge/library-id';
import { parseSourceId } from '@/core/knowledge/product-model';
import { validateProductSourceParentTopology } from '@/core/knowledge/product-source-contract';
import {
  MATERIALIZATION_RECIPE_VERSION,
  PRODUCT_SCHEMA_VERSION,
  PRODUCT_DURABLE_TABLES,
} from './product-schema';
import productFoundationSchemaSql from './product-foundation-schema.sql?raw';

const MIN_SUPPORTED_VERSION = 1;
const COMPATIBILITY_VERSION = PRODUCT_SCHEMA_VERSION;
type IntegrityMode = 'CHECK_ONLY' | 'FIX_ALLOWED' | 'SKIP_RECONCILE';
const REPAIR_MARKER = 'product_integrity_check_required';

// Zotero's schema reconcile reads its authored SQL. This generated SQL is the one Product schema source.
const CURRENT_SCHEMA_OBJECTS = productFoundationSchemaSql
  .replace(/^--.*$/gmu, '')
  .split(';')
  .map((part) => {
    const statement = part.trim();
    if (!statement) return null;
    const match = /^CREATE\s+(?:UNIQUE\s+)?(TABLE|INDEX)\s+[`"]([^`"]+)[`"]/iu.exec(statement);
    if (!match) throw new Error('PRODUCT_GENERATED_SCHEMA_UNSUPPORTED');
    return { type: match[1]!.toLowerCase(), name: match[2]!, statement };
  })
  .filter((entry): entry is { type: string; name: string; statement: string } => entry !== null);

export type ProductFoundationPreflight =
  | { readonly kind: 'FRESH'; readonly targetVersion: string }
  | {
      readonly kind: 'CURRENT';
      readonly targetVersion: string;
      readonly protectedTarget: string | null;
      readonly integrityCheckRequired: boolean;
    }
  | {
      readonly kind: 'UPGRADE';
      readonly fromVersion: string;
      readonly targetVersion: string;
      readonly protectedTarget: string | null;
      readonly integrityCheckRequired: boolean;
    };

export type ProductFoundationInitializationResult =
  | {
      readonly status: 'READY';
      readonly productGenerationId: string;
      readonly createdFresh: boolean;
    }
  | { readonly status: 'REPAIR_NOT_READY' };

interface FoundationInput {
  readonly expectedLibraryId: LibraryId;
  readonly allowFresh: boolean;
  readonly preflight?: ProductFoundationPreflight | undefined;
  readonly preservationVerified?: string | undefined;
  readonly preservationKind?: DatabaseProductPreservationKind | undefined;
}

function fail(code: string): never {
  throw new Error(code);
}

class RepairNotReady extends Error {}
class ConcreteFixFailure extends Error {}

function payload(input: unknown): FoundationInput {
  if (typeof input !== 'object' || input === null || !('expectedLibraryId' in input)) {
    fail('PRODUCT_FOUNDATION_INITIALIZATION_PAYLOAD_INVALID');
  }
  const value = input as {
    readonly expectedLibraryId: unknown;
    readonly allowFresh?: unknown;
    readonly preflight?: ProductFoundationPreflight;
    readonly preservationVerified?: string;
    readonly preservationKind?: DatabaseProductPreservationKind;
  };
  if (typeof value.allowFresh !== 'boolean') fail('PRODUCT_FOUNDATION_FRESH_ADMISSION_REQUIRED');
  return {
    expectedLibraryId: parseLibraryId(value.expectedLibraryId),
    allowFresh: value.allowFresh,
    preflight: value.preflight,
    preservationVerified: value.preservationVerified,
    preservationKind: value.preservationKind,
  };
}

function tableExists(database: DatabaseSync, table: string): boolean {
  return Boolean(
    database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
  );
}

function readMeta(database: DatabaseSync): Map<string, string> {
  if (!tableExists(database, 'knowledge_meta')) return new Map();
  return new Map(
    (
      database.prepare('SELECT key, value FROM knowledge_meta').all() as {
        readonly key: string;
        readonly value: string;
      }[]
    ).map((row) => [row.key, row.value]),
  );
}

function releasedVersion(value: string | undefined, code: string): number {
  if (!value || !/^[1-9][0-9]*$/u.test(value)) fail(code);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) fail(code);
  return parsed;
}

function repairRequired(meta: Map<string, string>): boolean {
  const value = meta.get(REPAIR_MARKER);
  if (value === undefined) return false;
  if (value === '1') return true;
  fail('PRODUCT_INTEGRITY_MARKER_INVALID');
}

function classify(database: DatabaseSync, input: FoundationInput): ProductFoundationPreflight {
  const meta = readMeta(database);
  if (meta.size === 0) {
    const hasObjects = Boolean(
      database
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type IN ('table','view','trigger','index') AND name NOT LIKE 'sqlite_%' LIMIT 1",
        )
        .get(),
    );
    if (!input.allowFresh || hasObjects) fail('TARGET_BASELINE_COLLISION');
    return { kind: 'FRESH', targetVersion: PRODUCT_SCHEMA_VERSION };
  }
  if (meta.get('library_id') !== input.expectedLibraryId) fail('KNOWLEDGE_LIBRARY_ID_MISMATCH');
  const from = releasedVersion(
    meta.get('product_schema_version'),
    'PRODUCT_SCHEMA_VERSION_UNSUPPORTED',
  );
  const compatibility = releasedVersion(
    meta.get('db_compatibility_version'),
    'DB_COMPATIBILITY_VERSION_UNSUPPORTED',
  );
  const current = Number(PRODUCT_SCHEMA_VERSION);
  if (compatibility >= MIN_SUPPORTED_VERSION && compatibility <= from && from > current)
    fail(PRODUCT_DATABASE_VERSION_TOO_NEW);
  if (
    from < MIN_SUPPORTED_VERSION ||
    compatibility < MIN_SUPPORTED_VERSION ||
    compatibility > from
  ) {
    fail('PRODUCT_DATABASE_VERSION_UNSUPPORTED');
  }
  // Current development data is disposable: re-create this owned Main, never migrate or back it up.
  if (from < current || compatibility !== current)
    return { kind: 'FRESH', targetVersion: PRODUCT_SCHEMA_VERSION };
  if (!/^[0-9a-f]{32}$/u.test(meta.get('product_generation_id') ?? '')) {
    fail('PRODUCT_GENERATION_ID_INVALID');
  }
  const integrityCheckRequired = repairRequired(meta);
  const protectedTarget = meta.get('last_schema_update_target') ?? null;
  if (protectedTarget && !/^[1-9][0-9]*$/u.test(protectedTarget)) {
    fail('PRODUCT_UPGRADE_PROTECTION_INVALID');
  }
  if (from === current) {
    if (meta.get('materialization_recipe_version') !== MATERIALIZATION_RECIPE_VERSION) {
      fail('MATERIALIZATION_RECIPE_VERSION_UNSUPPORTED');
    }
    if (meta.get('tag_canonical_recipe_version') !== TAG_CANONICAL_RECIPE_VERSION) {
      fail('TAG_CANONICAL_RECIPE_VERSION_UNSUPPORTED');
    }
    return {
      kind: 'CURRENT',
      targetVersion: PRODUCT_SCHEMA_VERSION,
      protectedTarget,
      integrityCheckRequired,
    };
  }
  return fail('PRODUCT_DATABASE_VERSION_UNSUPPORTED');
}

function validateCurrent(
  database: DatabaseSync,
  expectedLibraryId: LibraryId,
  mode: IntegrityMode,
): string {
  const meta = readMeta(database);
  if (meta.get('library_id') !== expectedLibraryId) fail('KNOWLEDGE_LIBRARY_ID_MISMATCH');
  if (meta.get('product_schema_version') !== PRODUCT_SCHEMA_VERSION)
    fail('PRODUCT_SCHEMA_VERSION_UNSUPPORTED');
  const compatibility = releasedVersion(
    meta.get('db_compatibility_version'),
    'DB_COMPATIBILITY_VERSION_UNSUPPORTED',
  );
  if (compatibility < MIN_SUPPORTED_VERSION || compatibility > Number(COMPATIBILITY_VERSION)) {
    fail('DB_COMPATIBILITY_VERSION_UNSUPPORTED');
  }
  if (meta.get('materialization_recipe_version') !== MATERIALIZATION_RECIPE_VERSION) {
    fail('MATERIALIZATION_RECIPE_VERSION_UNSUPPORTED');
  }
  if (meta.get('tag_canonical_recipe_version') !== TAG_CANONICAL_RECIPE_VERSION) {
    fail('TAG_CANONICAL_RECIPE_VERSION_UNSUPPORTED');
  }
  const generation = meta.get('product_generation_id');
  if (!generation || !/^[0-9a-f]{32}$/u.test(generation)) fail('PRODUCT_GENERATION_ID_INVALID');
  if (mode === 'FIX_ALLOWED') {
    for (const object of CURRENT_SCHEMA_OBJECTS) {
      if (object.type !== 'table' || !tableExists(database, object.name)) continue;
      const parents = database
        .prepare(`PRAGMA foreign_key_list("${object.name.replaceAll('"', '""')}")`)
        .all() as { readonly table: string }[];
      if (
        parents.some((parent) => !tableExists(database, parent.table)) &&
        database.prepare(`SELECT 1 FROM "${object.name.replaceAll('"', '""')}" LIMIT 1`).get()
      ) {
        throw new RepairNotReady('PRODUCT_REPAIR_PARENT_PREREQUISITE_MISSING');
      }
    }
  }
  if (mode !== 'SKIP_RECONCILE') {
    const actual = new Set(
      (
        database
          .prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table','index','trigger')")
          .all() as {
          readonly type: string;
          readonly name: string;
        }[]
      ).map(({ type, name }) => `${type}:${name}`),
    );
    for (const object of CURRENT_SCHEMA_OBJECTS) {
      if (actual.has(`${object.type}:${object.name}`)) continue;
      if (mode !== 'FIX_ALLOWED') fail('PRODUCT_SCHEMA_INCOMPLETE');
      try {
        database.exec(object.statement);
      } catch (cause) {
        throw new ConcreteFixFailure('PRODUCT_SCHEMA_REPAIR_FAILED', { cause });
      }
      if (
        !database
          .prepare('SELECT 1 FROM sqlite_master WHERE type=? AND name=?')
          .get(object.type, object.name)
      )
        fail('PRODUCT_SCHEMA_REPAIR_FAILED');
    }
  }
  const foreignKeys = database.prepare('PRAGMA foreign_key_check');
  const violations = foreignKeys.all() as {
    readonly table: string;
    readonly rowid: number | null;
  }[];
  if (violations.length) {
    if (mode !== 'FIX_ALLOWED') fail('PRODUCT_FOREIGN_KEY_INVALID');
    const currentChildren = new Set(
      CURRENT_SCHEMA_OBJECTS.filter(
        (object) => object.type === 'table' && object.statement.includes('FOREIGN KEY'),
      ).map((object) => object.name),
    );
    for (const violation of violations) {
      if (
        PRODUCT_DURABLE_TABLES.has(violation.table) ||
        !currentChildren.has(violation.table) ||
        !Number.isSafeInteger(violation.rowid)
      ) {
        throw new RepairNotReady('PRODUCT_FOREIGN_KEY_REPAIR_UNSAFE');
      }
    }
    for (const violation of violations) {
      try {
        database
          .prepare(`DELETE FROM "${violation.table.replaceAll('"', '""')}" WHERE rowid=?`)
          .run(violation.rowid);
      } catch (cause) {
        throw new ConcreteFixFailure('PRODUCT_FOREIGN_KEY_REPAIR_FAILED', { cause });
      }
    }
  }
  try {
    validateProductSourceParentTopology(
      (
        database.prepare('SELECT source_id, parent_source_id FROM sources').all() as {
          readonly source_id: string;
          readonly parent_source_id: string | null;
        }[]
      ).map((row) => ({
        sourceId: parseSourceId(row.source_id),
        parentSourceId: row.parent_source_id === null ? null : parseSourceId(row.parent_source_id),
      })),
    );
  } catch (cause) {
    if (mode === 'FIX_ALLOWED')
      throw new RepairNotReady('PRODUCT_SOURCE_TOPOLOGY_REPAIR_NOT_READY', { cause });
    throw cause;
  }
  return generation;
}

export function runProductFoundationPreflightOperation(
  database: DatabaseSync,
  input: unknown,
): ProductFoundationPreflight {
  return classify(database, payload(input));
}

export function runProductIntegrityMarkerOperation(
  database: DatabaseSync,
  expectedLibraryIdInput: unknown,
): boolean {
  const expectedLibraryId = parseLibraryId(expectedLibraryIdInput);
  if (!tableExists(database, 'knowledge_meta')) return false;
  classify(database, { expectedLibraryId, allowFresh: false });
  database
    .prepare(
      `INSERT INTO knowledge_meta(key,value) VALUES ('${REPAIR_MARKER}','1')
     ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    )
    .run();
  if (readMeta(database).get(REPAIR_MARKER) !== '1') fail('PRODUCT_INTEGRITY_MARKER_WRITE_FAILED');
  return true;
}

function finishRepairTerminal(database: DatabaseSync, clearProtection: boolean): void {
  const db = drizzle({ client: database });
  db.transaction(
    () => {
      database.prepare(`DELETE FROM knowledge_meta WHERE key='${REPAIR_MARKER}'`).run();
      if (clearProtection)
        database.prepare("DELETE FROM knowledge_meta WHERE key='last_schema_update_target'").run();
      const meta = readMeta(database);
      if (
        meta.has(REPAIR_MARKER) ||
        (clearProtection && meta.has('last_schema_update_target')) ||
        (!clearProtection && meta.get('last_schema_update_target') !== PRODUCT_SCHEMA_VERSION)
      ) {
        fail('PRODUCT_REPAIR_TERMINAL_READBACK_FAILED');
      }
    },
    { behavior: 'immediate' },
  );
}

export function runProductFoundationInitializationOperation(
  database: DatabaseSync,
  input: unknown,
): ProductFoundationInitializationResult {
  const admitted = payload(input);
  const decision = classify(database, admitted);
  if (admitted.preflight && JSON.stringify(admitted.preflight) !== JSON.stringify(decision)) {
    fail('PRODUCT_FOUNDATION_PREFLIGHT_CHANGED');
  }
  const db = drizzle({ client: database });
  let createdFresh = false;
  if (decision.kind === 'FRESH') {
    const rebuild = readMeta(database).size > 0;
    if (rebuild) database.exec('PRAGMA foreign_keys=OFF');
    try {
      db.transaction(
        () => {
          if (classify(database, admitted).kind !== 'FRESH')
            fail('PRODUCT_FOUNDATION_REVALIDATION_FAILED');
          if (rebuild) {
            const tables = database
              .prepare(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
              )
              .all();
            for (const { name } of tables)
              database.exec(`DROP TABLE IF EXISTS "${String(name).replaceAll('"', '""')}"`);
          }
          database.exec(productFoundationSchemaSql);
          const generation = randomBytes(16).toString('hex');
          const upsert = database.prepare('INSERT INTO knowledge_meta(key,value) VALUES (?,?)');
          const initialMeta: readonly (readonly [string, string])[] = [
            ['library_id', admitted.expectedLibraryId],
            ['product_schema_version', PRODUCT_SCHEMA_VERSION],
            ['db_compatibility_version', COMPATIBILITY_VERSION],
            ['materialization_recipe_version', MATERIALIZATION_RECIPE_VERSION],
            ['tag_canonical_recipe_version', TAG_CANONICAL_RECIPE_VERSION],
            ['product_generation_id', generation],
            ['main_first_continuation', 'PENDING'],
          ];
          for (const [key, value] of initialMeta) upsert.run(key, value);
        },
        { behavior: 'immediate' },
      );
    } finally {
      if (rebuild) {
        database.exec('PRAGMA foreign_keys=ON');
        if (Number(Object.values(database.prepare('PRAGMA foreign_keys').get()!)[0]) !== 1)
          fail('PRODUCT_REBUILD_FK_RESTORE_FAILED');
      }
    }
    createdFresh = true;
  }
  const repairProtected =
    decision.kind === 'UPGRADE' ||
    (decision.kind === 'CURRENT' &&
      (decision.protectedTarget === PRODUCT_SCHEMA_VERSION || decision.integrityCheckRequired));
  // Zotero only records successful preservation; a best-effort backup failure does not block repair.
  const preservationVerified =
    admitted.preservationVerified === PRODUCT_SCHEMA_VERSION && !!admitted.preservationKind;
  if (
    decision.kind === 'CURRENT' &&
    decision.protectedTarget &&
    admitted.preservationKind === 'CURRENT_REPAIR_PRESTATE' &&
    !decision.integrityCheckRequired
  ) {
    fail('PRODUCT_REPAIR_MARKER_REQUIRED');
  }
  if (
    decision.kind === 'CURRENT' &&
    repairProtected &&
    preservationVerified &&
    !decision.protectedTarget
  ) {
    if (admitted.preservationKind !== 'CURRENT_REPAIR_PRESTATE')
      fail('PRODUCT_REPAIR_PRESTATE_INVALID');
    database
      .prepare("INSERT INTO knowledge_meta(key,value) VALUES ('last_schema_update_target',?)")
      .run(PRODUCT_SCHEMA_VERSION);
  }
  if (repairProtected && preservationVerified) {
    if (readMeta(database).get('last_schema_update_target') !== PRODUCT_SCHEMA_VERSION) {
      fail('PRODUCT_UPGRADE_PROTECTION_TARGET_MISMATCH');
    }
  }
  if (decision.kind === 'CURRENT' && !repairProtected && decision.protectedTarget) {
    fail('PRODUCT_REPAIR_PRESTATE_INVALID');
  }
  let productGenerationId: string;
  try {
    productGenerationId =
      repairProtected || decision.kind === 'FRESH'
        ? validateCurrent(
            database,
            admitted.expectedLibraryId,
            repairProtected ? 'FIX_ALLOWED' : 'CHECK_ONLY',
          )
        : readMeta(database).get('product_generation_id')!;
  } catch (cause) {
    if (repairProtected && cause instanceof ConcreteFixFailure) {
      finishRepairTerminal(database, admitted.preservationKind !== 'UPGRADE_PRESTATE');
      return { status: 'REPAIR_NOT_READY' };
    }
    if (repairProtected && cause instanceof RepairNotReady) return { status: 'REPAIR_NOT_READY' };
    throw cause;
  }
  if (repairProtected) finishRepairTerminal(database, true);
  return { status: 'READY', productGenerationId, createdFresh };
}
