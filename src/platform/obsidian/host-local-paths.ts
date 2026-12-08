import { physicalChild } from '@/core/sources/physical-path';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { posix, win32 } from 'node:path';

type SupportedPlatform = 'win32' | 'darwin' | 'linux';
type PathApi = typeof posix;

export interface HostLocalPathInputs {
  readonly platform: SupportedPlatform;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
  readonly tempDirectory: string;
}

export interface HostLocalRootLayout {
  readonly dataRoot: string;
  readonly cacheRoot: string;
  readonly runtimeBase: string;
}

/**
 * OWNER CONTRACT
 * Owns OS-local data/cache/runtime root mapping and cleanup of this load's exact runtimeRoot.
 * Does not own Library/Instance/Source identity, DB namespaces, portable data, or broad cleanup.
 * Consumers use these roots and must not choose parallel OS-local roots or infer identity from them.
 */
export interface HostLocalPaths extends HostLocalRootLayout {
  readonly runtimeRoot: string;
  cleanupRuntimeRoot(): Promise<void>;
}

function pathApiFor(platform: SupportedPlatform): PathApi {
  return platform === 'win32' ? win32 : posix;
}

function requiredBasePath(value: string | undefined, pathApi: PathApi, code: string): string {
  const candidate = value?.trim() ?? '';
  if (!candidate || !pathApi.isAbsolute(candidate)) throw new Error(code);
  const normalized = pathApi.normalize(candidate);
  if (normalized === pathApi.parse(normalized).root) throw new Error(code);
  return normalized;
}

function optionalBasePath(value: string | undefined, pathApi: PathApi): string | null {
  const candidate = value?.trim() ?? '';
  if (!candidate || !pathApi.isAbsolute(candidate)) return null;
  const normalized = pathApi.normalize(candidate);
  return normalized === pathApi.parse(normalized).root ? null : normalized;
}

export function resolveHostLocalRoots(inputs: HostLocalPathInputs): HostLocalRootLayout {
  const pathApi = pathApiFor(inputs.platform);
  const temporaryBase = requiredBasePath(
    inputs.tempDirectory,
    pathApi,
    'HOST_LOCAL_PATHS_TEMP_INVALID',
  );

  if (inputs.platform === 'win32') {
    const localAppData = requiredBasePath(
      inputs.environment.LOCALAPPDATA,
      pathApi,
      'HOST_LOCAL_PATHS_LOCALAPPDATA_INVALID',
    );
    return {
      dataRoot: pathApi.join(localAppData, '1KU', 'data'),
      cacheRoot: pathApi.join(localAppData, '1KU', 'cache'),
      runtimeBase: pathApi.join(temporaryBase, '1KU', 'runs'),
    };
  }

  const home = requiredBasePath(inputs.homeDirectory, pathApi, 'HOST_LOCAL_PATHS_HOME_INVALID');
  if (inputs.platform === 'darwin') {
    return {
      dataRoot: pathApi.join(home, 'Library', 'Application Support', '1KU'),
      cacheRoot: pathApi.join(home, 'Library', 'Caches', '1KU'),
      runtimeBase: pathApi.join(temporaryBase, '1KU', 'runs'),
    };
  }

  const dataBase =
    optionalBasePath(inputs.environment.XDG_STATE_HOME, pathApi) ??
    pathApi.join(home, '.local', 'state');
  const cacheBase =
    optionalBasePath(inputs.environment.XDG_CACHE_HOME, pathApi) ?? pathApi.join(home, '.cache');
  const runtimeBase =
    optionalBasePath(inputs.environment.XDG_RUNTIME_DIR, pathApi) ?? temporaryBase;
  return {
    dataRoot: pathApi.join(dataBase, '1ku'),
    cacheRoot: pathApi.join(cacheBase, '1ku'),
    runtimeBase: pathApi.join(runtimeBase, '1ku', 'runs'),
  };
}

function currentInputs(): HostLocalPathInputs {
  if (
    process.platform !== 'win32' &&
    process.platform !== 'darwin' &&
    process.platform !== 'linux'
  ) {
    throw new Error(`HOST_LOCAL_PATHS_PLATFORM_UNSUPPORTED:${process.platform}`);
  }
  return {
    platform: process.platform,
    environment: process.env,
    homeDirectory: homedir(),
    tempDirectory: tmpdir(),
  };
}
/** Read the original root mapping without creating a second runtime directory/lifetime. */
export function resolveCurrentHostLocalRoots(): HostLocalRootLayout {
  return resolveHostLocalRoots(currentInputs());
}

function assertContained(parent: string, child: string): void {
  if (!physicalChild(parent, child)) throw new Error('HOST_LOCAL_PATHS_RUNTIME_CONTAINMENT_FAILED');
}

export async function createHostLocalPaths(
  inputs: HostLocalPathInputs = currentInputs(),
): Promise<HostLocalPaths> {
  if (inputs.platform !== process.platform) {
    throw new Error('HOST_LOCAL_PATHS_PLATFORM_MISMATCH');
  }
  const pathApi = pathApiFor(inputs.platform);
  const roots = resolveHostLocalRoots(inputs);
  await Promise.all([
    mkdir(roots.dataRoot, { recursive: true }),
    mkdir(roots.cacheRoot, { recursive: true }),
    mkdir(roots.runtimeBase, { recursive: true }),
  ]);

  const actualRuntimeBase = await realpath(roots.runtimeBase);
  const runtimeRoot = await realpath(await mkdtemp(pathApi.join(actualRuntimeBase, 'run-')));
  assertContained(actualRuntimeBase, runtimeRoot);
  let cleaned = false;

  return {
    dataRoot: roots.dataRoot,
    cacheRoot: roots.cacheRoot,
    runtimeBase: actualRuntimeBase,
    runtimeRoot,
    async cleanupRuntimeRoot() {
      if (cleaned) return;
      assertContained(actualRuntimeBase, runtimeRoot);
      await rm(runtimeRoot, { recursive: true, force: true });
      cleaned = true;
    },
  };
}
