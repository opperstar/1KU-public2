import { existsSync, lstatSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FileSystemAdapter, type Plugin } from 'obsidian';
import type { DatabaseProgressListener } from '@/core/database/database-port';
import { PRODUCT_SCHEMA_VERSION } from '@/data/knowledge/product-schema-version';
import {
  createLazyDatabaseRuntime,
  type LazyDatabaseRuntime,
} from '@/platform/sqlite/lazy-database-runtime';
import { createDedicatedDatabaseRuntime } from '@/platform/sqlite/database-worker-runtime';
import { initializePortableKnowledgeRuntime } from '@/data/knowledge/portable/portable-knowledge-runtime';
import { prepareC01Activation } from '@/data/knowledge/portable/product-source-c01-runtime';
import {
  acquireLocalMainExclusiveSession,
  type LocalMainExclusiveSession,
} from '@/platform/sqlite/local-main-exclusive-session';
import { hasPendingMainRecovery } from '@/platform/sqlite/recovery-policy';
import { createHostLocalPaths, type HostLocalPaths } from '../host-local-paths';
import {
  acceptCompatibilityLibrary,
  acknowledgeCompatibilityLibrary,
  openPortableLibraryStorage,
  preparePortableLibraryIdentityForAdmission,
  type PortableLibraryIdentity,
  type PortableLibraryStorage,
} from '../portable-library-storage';

export interface LibraryFoundation {
  readonly paths: HostLocalPaths;
  readonly portable: PortableLibraryStorage;
  readonly canonicalMainPath: string;
  readonly allowFreshMain: boolean;
  readonly c01BootstrapRequired: boolean;
  readonly identity: PortableLibraryIdentity;
}

/** SQLite/Host adaptation of Immich DatabaseRepository's connection and shutdown boundary.
 * Composes the original path/C04/C01/Worker Owners; no SQL, schema or recovery rules are copied here.
 * A supplied parent C04 admission is borrowed; only its original Host Session releases it.
 */
export class DatabaseRepository {
  private readonly stopping = new AbortController();
  readonly signal: AbortSignal;
  private opening: Promise<LibraryFoundation | null> | null = null;
  private closing: Promise<void> | null = null;
  private paths: HostLocalPaths | null = null;
  private lease: LocalMainExclusiveSession | null = null;
  private database: LazyDatabaseRuntime | null = null;
  private connecting: Promise<LazyDatabaseRuntime | null> | null = null;

  constructor(
    private readonly plugin: Plugin,
    signal: AbortSignal,
    private onProgress?: (phase: Parameters<DatabaseProgressListener>[0] | null) => void,
    private readonly borrowMainSession?: typeof acquireLocalMainExclusiveSession,
  ) {
    this.signal = AbortSignal.any([signal, this.stopping.signal]);
  }

  getFoundation(): Promise<LibraryFoundation | null> {
    this.signal.throwIfAborted();
    return (this.opening ??= this.prepare());
  }

  get pluginVersion(): string {
    return this.plugin.manifest.version;
  }

  acceptVersionAlternative(identity: PortableLibraryIdentity): Promise<void> {
    this.signal.throwIfAborted();
    if (identity.compatibilityLibrary) throw new Error('LIBRARY_COMPATIBILITY_ALREADY_SELECTED');
    return acceptCompatibilityLibrary(identity, PRODUCT_SCHEMA_VERSION);
  }

  acknowledgeVersionAlternative(identity: PortableLibraryIdentity): Promise<void> {
    this.signal.throwIfAborted();
    if (!identity.compatibilityLibrary?.pending)
      throw new Error('LIBRARY_COMPATIBILITY_ADMISSION_INVALID');
    return acknowledgeCompatibilityLibrary(identity.portableRoot);
  }

  setProgressListener(
    listener: (phase: Parameters<DatabaseProgressListener>[0] | null) => void,
  ): void {
    this.onProgress = listener;
  }

  getDatabase(): Promise<LazyDatabaseRuntime | null> {
    this.signal.throwIfAborted();
    return (this.connecting ??= this.connect());
  }

  private async connect(): Promise<LazyDatabaseRuntime | null> {
    const foundation = await this.getFoundation();
    if (!foundation) return null;
    if (!this.plugin.app.workspace.layoutReady) {
      await new Promise<void>((resolveReady, rejectReady) => {
        const finish = () => {
          this.signal.removeEventListener('abort', abort);
          resolveReady();
        };
        const abort = () => {
          this.signal.removeEventListener('abort', abort);
          rejectReady(this.signal.reason);
        };
        this.signal.addEventListener('abort', abort, { once: true });
        if (this.signal.aborted) abort();
        else this.plugin.app.workspace.onLayoutReady(finish);
      });
    }
    this.signal.throwIfAborted();
    return (this.database = createLazyDatabaseRuntime({
      open: (signal) =>
        createDedicatedDatabaseRuntime({
          dataRoot: foundation.paths.dataRoot,
          databasePath: foundation.canonicalMainPath,
          loadWorkerSource: IKU_READ_DATABASE_WORKER_SOURCE,
          signal: AbortSignal.any([signal, this.signal]),
          ...(this.onProgress ? { onProgress: this.onProgress } : {}),
        }),
    }));
  }

  private async prepare(): Promise<LibraryFoundation | null> {
    try {
      const { plugin, signal } = this;
      signal.throwIfAborted();
      if (!(plugin.app.vault.adapter instanceof FileSystemAdapter) || !plugin.manifest.dir)
        return null;
      const pluginDirectory = await realpath(
        resolve(plugin.app.vault.adapter.getBasePath(), plugin.manifest.dir),
      );
      signal.throwIfAborted();
      const identity = await preparePortableLibraryIdentityForAdmission(
        pluginDirectory,
        PRODUCT_SCHEMA_VERSION,
      );
      signal.throwIfAborted();
      const paths = (this.paths = await createHostLocalPaths());
      signal.throwIfAborted();
      const canonicalMainPath = join(paths.dataRoot, 'libraries', identity.libraryId, '1ku.sqlite');
      const admission = (this.borrowMainSession ?? acquireLocalMainExclusiveSession)(
        paths.dataRoot,
        canonicalMainPath,
      );
      if (admission.status === 'DENIED') throw new Error('LIBRARY_MAIN_IN_USE');
      if (!this.borrowMainSession) this.lease = admission.session;
      if (lstatSync(canonicalMainPath, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error('LIBRARY_MAIN_FILE_SYMLINK_UNSUPPORTED');
      if (identity.identityMode === 'FRESH' && existsSync(canonicalMainPath))
        throw new Error('TARGET_BASELINE_COLLISION');
      const mainAbsent = !existsSync(canonicalMainPath);
      const portable = await openPortableLibraryStorage({
        portableRoot: identity.portableRoot,
        dataRoot: paths.dataRoot,
        libraryId: identity.libraryId,
        identityAlreadyAdmitted: true,
      });
      signal.throwIfAborted();
      await initializePortableKnowledgeRuntime(IKU_YJS_VERSION);
      signal.throwIfAborted();
      // Existing identity alone cannot authorize creating a replacement business Main.
      if (
        identity.identityMode === 'EXISTING' &&
        !identity.compatibilityLibrary?.pending &&
        mainAbsent &&
        !hasPendingMainRecovery(canonicalMainPath)
      )
        await prepareC01Activation(portable, true);
      signal.throwIfAborted();
      return {
        paths,
        portable,
        canonicalMainPath,
        allowFreshMain: mainAbsent || identity.compatibilityLibrary?.pending === true,
        c01BootstrapRequired:
          identity.identityMode === 'EXISTING' && !identity.compatibilityLibrary?.pending,
        identity,
      };
    } catch (cause) {
      try {
        await this.release();
      } catch (cleanupCause) {
        throw new AggregateError([cause, cleanupCause], 'LIBRARY_ADMISSION_EXIT_FAILED', {
          cause: cleanupCause,
        });
      }
      throw cause;
    }
  }

  private async release(): Promise<void> {
    const paths = this.paths;
    const lease = this.lease;
    this.paths = null;
    this.lease = null;
    try {
      await paths?.cleanupRuntimeRoot();
    } finally {
      lease?.release();
    }
  }

  stop(): void {
    this.stopping.abort(new Error('LIBRARY_ADMISSION_CLOSED'));
  }

  shutdown(): Promise<void> {
    if (this.closing) return this.closing;
    this.stop();
    return (this.closing = (async () => {
      await this.connecting?.catch(() => undefined);
      await this.opening?.catch(() => undefined);
      try {
        await this.database?.dispose();
      } finally {
        this.database = null;
        await this.release();
      }
    })());
  }
}
