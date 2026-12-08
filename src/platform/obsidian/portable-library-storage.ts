/**
 * OWNER CONTRACT: the Obsidian platform owns Portable artifact paths and atomic file I/O here.
 * This file does not own Yjs semantics, product schemas, transport, or LocalInstance identity.
 * Consumers provide a Core-validated LibraryId boundary through this entry.
 */
import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { link, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { createLibraryId, parseLibraryId, type LibraryId } from '@/core/knowledge/library-id';
import {
  SPACE_LOGO_MAX_BYTES,
  C01_V4_ACTIVATION_WITNESS_BYTES,
  type PortableProductSourceArtifact,
  type PortableArtifactReceipt,
  type PortableUpdateObservationBatch,
  type PortableUpdateObservationOrigin,
  type PortableUpdatePhysicalFailure,
} from '@/core/knowledge/product-source-contract';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const ARTIFACT = /^([a-f0-9]{64})\.yjs$/u;
const PORTABLE_VERSIONS = ['v1', 'v2', 'v3', 'v4'] as const;
const ASSET_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp'] as const;
const V4_ACTIVATION_WITNESS_FILE = 'portable-v4-activation.json';

type AssetExtension = (typeof ASSET_EXTENSIONS)[number];

interface LibraryMetadata {
  readonly schemaVersion: 1;
  readonly libraryId: LibraryId;
}

export interface PortableLibraryStorage {
  readonly transportRoot: string;
  /** UUID seed only; the admitted writer identity is persisted exclusively in Main. */
  readonly writerId: string;
  readonly libraryId: LibraryId;
  readLocalUpdateObservation(): Promise<PortableUpdateObservationBatch>;
  observeTransportUpdateArtifacts(
    known?: readonly PortableArtifactReceipt[],
  ): Promise<PortableUpdateObservationBatch>;
  readC01ActivationWitness(): Promise<boolean>;
  publishC01Artifact(input: {
    readonly writerId: string;
    readonly artifactKind: 'UPDATE' | 'FULL' | 'EPOCH_FENCE';
    readonly artifactHash: string;
    readonly artifactBytes: Uint8Array;
  }): Promise<void>;
  publishAsset(
    bytes: Uint8Array,
    extension: 'png' | 'jpg' | 'jpeg' | 'webp',
  ): Promise<{ readonly ref: string; readonly created: boolean }>;
  readAsset(ref: string): Promise<Uint8Array>;
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function fileStamp(value: BigIntStats): string {
  return JSON.stringify(
    [value.size, value.mtimeNs, value.ctimeNs, value.ino, value.dev, value.mode].map(String),
  );
}

function childPath(root: string, ...segments: string[]): string {
  const absoluteRoot = resolve(root);
  const target = resolve(absoluteRoot, ...segments);
  const relation = relative(absoluteRoot, target);
  if (relation.startsWith('..') || isAbsolute(relation)) throw new Error('PORTABLE_PATH_ESCAPE');
  return target;
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, 'utf8')) as unknown;
}

async function createJsonOnce(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
  }
}

async function hasFinalArtifacts(portableRoot: string): Promise<boolean> {
  try {
    const entries = await readdir(childPath(portableRoot, 'updates'), { recursive: true });
    return entries.some((entry) => entry.endsWith('.yjs'));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw cause;
  }
}

function parseLibraryMetadata(value: unknown): LibraryMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('PORTABLE_LIBRARY_METADATA_INVALID');
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1) throw new Error('PORTABLE_LIBRARY_SCHEMA_UNSUPPORTED');
  return { schemaVersion: 1, libraryId: parseLibraryId(record.libraryId) };
}

export function resolvePortableRoot(pluginDirectory: string): string {
  if (!isAbsolute(pluginDirectory)) throw new Error('PLUGIN_DIRECTORY_ABSOLUTE_REQUIRED');
  return childPath(pluginDirectory, 'portable');
}

export interface PortableLibraryIdentity {
  readonly portableRoot: string;
  readonly libraryId: LibraryId;
  readonly identityMode: 'FRESH' | 'EXISTING';
  readonly compatibilityLibrary?: { readonly pending: boolean };
}

function compatibilityLibraryRoot(primary: PortableLibraryIdentity, schema: string): string {
  if (!/^[1-9][0-9]*$/u.test(schema)) throw new Error('PRODUCT_SCHEMA_VERSION_UNSUPPORTED');
  return childPath(primary.portableRoot, `compatibility-${primary.libraryId}-${schema}`);
}

async function optionalStat(path: string) {
  try {
    return await lstat(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    return null;
  }
}

/** A separate directory, like Zotero's alternate data directory, owns a separate Library. */
export async function acceptCompatibilityLibrary(
  primary: PortableLibraryIdentity,
  schema: string,
): Promise<void> {
  // mkdir is the durable record of the explicit choice. An interrupted first open can resume.
  await mkdir(compatibilityLibraryRoot(primary, schema));
}

const COMPATIBILITY_READY = 'database-admitted';

export async function acknowledgeCompatibilityLibrary(portableRoot: string): Promise<void> {
  await writeFile(childPath(portableRoot, COMPATIBILITY_READY), '', { flag: 'wx' });
}

async function readCompatibilityLibrary(
  primary: PortableLibraryIdentity,
  schema: string,
): Promise<PortableLibraryIdentity> {
  const portableRoot = compatibilityLibraryRoot(primary, schema);
  const directory = await optionalStat(portableRoot);
  if (!directory) return primary;
  if (!directory.isDirectory()) throw new Error('LIBRARY_COMPATIBILITY_DIRECTORY_INVALID');
  const ready = await optionalStat(childPath(portableRoot, COMPATIBILITY_READY));
  if (ready && !ready.isFile()) throw new Error('LIBRARY_COMPATIBILITY_ADMISSION_INVALID');

  const identityPath = childPath(portableRoot, 'library.json');
  if (!ready && !(await optionalStat(identityPath))) {
    if (await hasFinalArtifacts(portableRoot))
      throw new Error('PORTABLE_LIBRARY_METADATA_MISSING_WITH_ARTIFACTS');
    await createJsonOnce(identityPath, { schemaVersion: 1, libraryId: createLibraryId() });
  }
  const identity = parseLibraryMetadata(await readJson(identityPath));
  if (identity.libraryId === primary.libraryId) throw new Error('PORTABLE_LIBRARY_ID_MISMATCH');
  return {
    ...identity,
    portableRoot,
    identityMode: 'EXISTING',
    compatibilityLibrary: { pending: !ready },
  };
}

/** Reads only Library identity before C04; a new Library creates only its identity file. */
export async function preparePortableLibraryIdentityForAdmission(
  libraryRoot: string,
  compatibilitySchema?: string,
): Promise<PortableLibraryIdentity> {
  if (!isAbsolute(libraryRoot)) throw new Error('PORTABLE_STORAGE_ABSOLUTE_ROOT_REQUIRED');
  const portableRoot = resolvePortableRoot(libraryRoot);
  const libraryPath = childPath(portableRoot, 'library.json');
  try {
    const primary: PortableLibraryIdentity = {
      ...parseLibraryMetadata(await readJson(libraryPath)),
      portableRoot,
      identityMode: 'EXISTING',
    };
    // A compatible release keeps the original binding. Only a schema explicitly selected
    // by the user opens an alternate directory.
    return compatibilitySchema === undefined
      ? primary
      : readCompatibilityLibrary(primary, compatibilitySchema);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
  }
  const entries = await readdir(libraryRoot, { withFileTypes: true });
  const freshFiles = new Set(['main.js', 'manifest.json', 'styles.css']);
  const preferenceFiles = new Set(['preferences.sqlite', 'preferences.sqlite-journal']);
  const qualifiedPreferences =
    entries.some((entry) => entry.name === 'preferences.sqlite') &&
    (await import('./management/user.repository')).UserRepository.isPreferenceDatabase(
      childPath(libraryRoot, 'preferences.sqlite'),
    );
  if (
    entries.filter((entry) => freshFiles.has(entry.name)).length !== freshFiles.size ||
    entries.some(
      (entry) =>
        !entry.isFile() ||
        (!freshFiles.has(entry.name) &&
          entry.name !== 'data.json' &&
          !(qualifiedPreferences && preferenceFiles.has(entry.name))),
    )
  ) {
    throw new Error('LIBRARY_IDENTITY_MISSING_WITH_DURABLE_ARTIFACTS');
  }
  // Obsidian saveData may persist settings before the first Library admission.
  if (entries.some((entry) => entry.name === 'data.json')) {
    const settings = await readJson(childPath(libraryRoot, 'data.json'));
    if (
      !settings ||
      typeof settings !== 'object' ||
      Array.isArray(settings) ||
      Object.entries(settings).some(
        ([key, value]) =>
          !/^1ku\.app-preferences(?:\.v[12])?$/u.test(key) ||
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value),
      )
    )
      throw new Error('LIBRARY_IDENTITY_MISSING_WITH_DURABLE_ARTIFACTS');
  }
  await mkdir(portableRoot);
  await writeFile(
    libraryPath,
    `${JSON.stringify({ schemaVersion: 1, libraryId: createLibraryId() }, null, 2)}\n`,
    { encoding: 'utf8', flag: 'wx' },
  );
  return {
    ...parseLibraryMetadata(await readJson(libraryPath)),
    portableRoot,
    identityMode: 'FRESH',
  };
}

export async function openPortableLibraryStorage(options: {
  readonly portableRoot: string;
  readonly dataRoot: string;
  readonly libraryId?: unknown;
  readonly identityAlreadyAdmitted?: true;
}): Promise<PortableLibraryStorage> {
  if (!isAbsolute(options.portableRoot) || !isAbsolute(options.dataRoot)) {
    throw new Error('PORTABLE_STORAGE_ABSOLUTE_ROOT_REQUIRED');
  }
  const pluginPortableRoot = resolve(options.portableRoot);
  await mkdir(pluginPortableRoot, { recursive: true });
  const libraryPath = childPath(pluginPortableRoot, 'library.json');
  const requestedLibraryId =
    options.libraryId === undefined ? undefined : parseLibraryId(options.libraryId);
  try {
    await readFile(libraryPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    if (options.identityAlreadyAdmitted)
      throw new Error('PORTABLE_LIBRARY_IDENTITY_CHANGED', { cause });
    if (await hasFinalArtifacts(pluginPortableRoot)) {
      throw new Error('PORTABLE_LIBRARY_METADATA_MISSING_WITH_ARTIFACTS', { cause });
    }
    const libraryId = requestedLibraryId ?? createLibraryId();
    await createJsonOnce(libraryPath, { schemaVersion: 1, libraryId });
  }
  const metadata = parseLibraryMetadata(await readJson(libraryPath));
  if (requestedLibraryId !== undefined && requestedLibraryId !== metadata.libraryId) {
    throw new Error('PORTABLE_LIBRARY_ID_MISMATCH');
  }

  // Old files are activation donors only. Opening transport creates no Host-local working set.
  const legacyPortableRoot = childPath(
    options.dataRoot,
    'libraries',
    metadata.libraryId,
    'c01',
    'portable',
  );
  async function publishImmutableAt(
    root: string,
    fileName: string,
    bytes: Uint8Array,
    expectedHash: string,
  ): Promise<{ readonly created: boolean }> {
    const finalPath = childPath(root, fileName);
    const temporaryPath = childPath(root, `${fileName}.${globalThis.crypto.randomUUID()}.tmp`);
    await mkdir(root, { recursive: true });
    await writeFile(temporaryPath, bytes, { flag: 'wx' });
    if (sha256(await readFile(temporaryPath)) !== expectedHash)
      throw new Error('PORTABLE_TEMP_HASH_MISMATCH');
    try {
      await link(temporaryPath, finalPath);
      return { created: true } as const;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
      if (sha256(await readFile(finalPath)) !== expectedHash) {
        throw new Error('PORTABLE_EXISTING_ARTIFACT_HASH_MISMATCH', { cause });
      }
      return { created: false } as const;
    } finally {
      await rm(temporaryPath, { force: true });
    }
  }

  async function readUpdateObservationAt(
    portableRoot: string,
    origin: PortableUpdateObservationOrigin,
    known: readonly PortableArtifactReceipt[] = [],
  ): Promise<PortableUpdateObservationBatch> {
    const receipts = new Map(
      known.map((receipt) => [`${receipt.writerId}/${receipt.artifactHash}`, receipt]),
    );
    const unchangedArtifacts: PortableArtifactReceipt[] = [];
    const updatesRoot = childPath(portableRoot, 'updates');
    let versions;
    try {
      versions = await readdir(updatesRoot, { withFileTypes: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT')
        return { origin, artifacts: [], failures: [] };
      throw cause;
    }
    const failures: PortableUpdatePhysicalFailure[] = [];
    for (const entry of versions) {
      if (!entry.isDirectory() || !(PORTABLE_VERSIONS as readonly string[]).includes(entry.name)) {
        failures.push({ origin, epoch: 'FUTURE_UNKNOWN', code: 'VERSION_UNSUPPORTED' });
      }
    }
    const artifacts: PortableProductSourceArtifact[] = [];
    for (const versionName of PORTABLE_VERSIONS) {
      const versionRoot = childPath(updatesRoot, versionName);
      let writers;
      try {
        writers = await readdir(versionRoot, { withFileTypes: true });
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT') continue;
        failures.push({
          origin,
          epoch: Number(versionName.slice(1)) as 1 | 2 | 3 | 4,
          code: 'ARTIFACT_READ_FAILED',
        });
        continue;
      }
      const version = Number(versionName.slice(1)) as 1 | 2 | 3 | 4;
      for (const writerEntry of writers) {
        if (!writerEntry.isDirectory() || !UUID.test(writerEntry.name)) {
          failures.push({ origin, epoch: version, code: 'WRITER_NAMESPACE_INVALID' });
          continue;
        }
        const directory = childPath(versionRoot, writerEntry.name);
        let artifactEntries;
        try {
          artifactEntries = await readdir(directory, { withFileTypes: true });
        } catch {
          failures.push({ origin, epoch: version, code: 'ARTIFACT_READ_FAILED' });
          continue;
        }
        for (const artifactEntry of artifactEntries) {
          if (artifactEntry.name.endsWith('.tmp')) continue;
          const match = ARTIFACT.exec(artifactEntry.name);
          if (!artifactEntry.isFile() || !match?.[1]) {
            failures.push({ origin, epoch: version, code: 'ARTIFACT_NAME_INVALID' });
            continue;
          }
          let bytes;
          let stamp: string | undefined;
          try {
            const path = childPath(directory, artifactEntry.name);
            const before = await lstat(path, { bigint: true });
            if (!before.isFile()) throw new Error('C01_ARTIFACT_NOT_REGULAR_FILE');
            const signature = fileStamp(before);
            // Git's racy-stat rule: ambiguous/future timestamps never authorize skipping a read.
            const boundary = BigInt(Math.floor(Date.now() / 1000));
            const stableTime =
              before.mtimeNs / 1000000000n < boundary && before.ctimeNs / 1000000000n < boundary;
            const prior =
              version === 4 ? receipts.get(`${writerEntry.name}/${match[1]}`) : undefined;
            if (stableTime && prior?.fileStamp === signature) {
              unchangedArtifacts.push(prior);
              continue;
            }
            bytes = await readFile(path);
            const after = await lstat(path, { bigint: true });
            if (fileStamp(after) !== signature) throw new Error('C01_ARTIFACT_CHANGED_DURING_READ');
            if (stableTime) stamp = signature;
          } catch {
            failures.push({ origin, epoch: version, code: 'ARTIFACT_READ_FAILED' });
            continue;
          }
          if (sha256(bytes) !== match[1]) {
            failures.push({ origin, epoch: version, code: 'ARTIFACT_HASH_MISMATCH' });
            continue;
          }
          artifacts.push({
            version,
            writerId: writerEntry.name,
            hash: match[1],
            bytes: Uint8Array.from(bytes),
            ...(stamp ? { fileStamp: stamp } : {}),
          });
        }
      }
    }
    artifacts.sort(
      (left, right) =>
        left.version - right.version ||
        left.writerId.localeCompare(right.writerId) ||
        left.hash.localeCompare(right.hash),
    );
    return { origin, artifacts, failures, unchangedArtifacts };
  }

  async function readC01ActivationWitness(): Promise<boolean> {
    try {
      const value = await readJson(childPath(pluginPortableRoot, V4_ACTIVATION_WITNESS_FILE));
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('C01_ACTIVATION_WITNESS_INVALID');
      const witness = value as Record<string, unknown>;
      if (typeof witness.portableEpoch === 'number' && witness.portableEpoch > 4)
        throw new Error('PORTABLE_ARTIFACT_VERSION_UNSUPPORTED');
      if (
        Object.keys(witness).length !== 3 ||
        witness.schemaVersion !== 1 ||
        witness.portableEpoch !== 4 ||
        witness.productSourceSchemaVersion !== 6
      )
        throw new Error('C01_ACTIVATION_WITNESS_INVALID');
      return true;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw cause;
    }
  }

  return {
    transportRoot: pluginPortableRoot,
    libraryId: metadata.libraryId,
    writerId: globalThis.crypto.randomUUID(),
    async readLocalUpdateObservation() {
      const batch = await readUpdateObservationAt(legacyPortableRoot, 'HOST_LOCAL');
      return { ...batch, artifacts: batch.artifacts.filter((artifact) => artifact.version < 4) };
    },
    observeTransportUpdateArtifacts(known) {
      return readUpdateObservationAt(pluginPortableRoot, 'TRANSPORT', known);
    },
    readC01ActivationWitness,
    async publishC01Artifact(input) {
      if (!UUID.test(input.writerId) || sha256(input.artifactBytes) !== input.artifactHash)
        throw new Error('C01_PUBLICATION_INVALID');
      if (input.artifactKind === 'EPOCH_FENCE') {
        if (input.artifactHash !== sha256(C01_V4_ACTIVATION_WITNESS_BYTES))
          throw new Error('C01_ACTIVATION_WITNESS_INVALID');
        await publishImmutableAt(
          pluginPortableRoot,
          V4_ACTIVATION_WITNESS_FILE,
          input.artifactBytes,
          input.artifactHash,
        );
        await readC01ActivationWitness();
      } else {
        await publishImmutableAt(
          childPath(pluginPortableRoot, 'updates', 'v4', input.writerId),
          `${input.artifactHash}.yjs`,
          input.artifactBytes,
          input.artifactHash,
        );
      }
    },
    async publishAsset(bytes, extension) {
      if (bytes.byteLength > SPACE_LOGO_MAX_BYTES) throw new Error('PORTABLE_ASSET_TOO_LARGE');
      const hash = sha256(bytes);
      const safeExtension = extension.toLowerCase() as AssetExtension;
      if (!(ASSET_EXTENSIONS as readonly string[]).includes(safeExtension))
        throw new Error('PORTABLE_ASSET_EXTENSION_UNSUPPORTED');
      const root = childPath(pluginPortableRoot, 'assets', 'sha256', hash.slice(0, 2));
      const publication = await publishImmutableAt(root, `${hash}.${safeExtension}`, bytes, hash);
      return { ref: `sha256:${hash}:${safeExtension}`, created: publication.created };
    },
    async readAsset(ref) {
      const match = /^sha256:([a-f0-9]{64}):(png|jpg|jpeg|webp)$/u.exec(ref);
      if (!match?.[1] || !match[2]) throw new Error('PORTABLE_ASSET_REF_INVALID');
      const path = childPath(
        pluginPortableRoot,
        'assets',
        'sha256',
        match[1].slice(0, 2),
        `${match[1]}.${match[2]}`,
      );
      let bytes;
      try {
        bytes = await readFile(path);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
        // One-time logo donor fallback; never rebuild a local working truth or enumerate assets.
        bytes = await readFile(
          childPath(
            legacyPortableRoot,
            'assets',
            'sha256',
            match[1].slice(0, 2),
            `${match[1]}.${match[2]}`,
          ),
        );
        if (sha256(bytes) !== match[1]) throw new Error('PORTABLE_ASSET_HASH_MISMATCH', { cause });
        await publishImmutableAt(dirname(path), `${match[1]}.${match[2]}`, bytes, match[1]);
      }
      if (sha256(bytes) !== match[1]) throw new Error('PORTABLE_ASSET_HASH_MISMATCH');
      return Uint8Array.from(bytes);
    },
  };
}
