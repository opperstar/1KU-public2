import {
  filesystemRelation,
  hasHiddenPathSegment,
  physicalPathKey,
} from '@/core/sources/physical-path';
import { basename, relative, resolve, sep } from 'node:path';
import { lstat } from 'node:fs/promises';
import type { ProductSourceLinkObservationScope } from '@/core/knowledge/query-contract';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import type { ExternalSourceTraversalResult } from './external-source-reconcile';

/**
 * OWNER CONTRACT — D01 External Source observation has one canonical Owner here.
 * @hard-rule Consumers must use this D01 entry; dependency execution and instance lifecycle
 * must not be copied or overridden in an observation consumer.
 * Owns: one Watchpack lifecycle, Source roots and transport wake-only roots, native aggregation/drain.
 * Does not own: Product Source identity, durable delete, DB/UI, Import Queue, or Vault events.
 * Consumers use @/sources/local; they must not create or fork another Watchpack path.
 * Load the complete trusted Build artifact only on observation demand. Its independent native
 * scope and same-Host/content reuse preserve upstream shims without retaining the 1KU graph.
 * Only the small dependency export is Host-retained; observation instances/callbacks exit here.
 * App/React/Worker payloads and consumer-provided code must never enter this execution boundary.
 * Extend this canonical capability when Source observation behavior changes.
 */

export type ExternalSourceRoot = string;

export interface ExternalSourceObservationOptions {
  readonly onTraversalResult: (result: ExternalSourceObservationResult) => void | Promise<void>;
}

export type ExternalSourceObservationResult =
  | ExternalSourceTraversalResult
  | {
      readonly status: 'exact';
      readonly root: string;
      readonly changedPaths: readonly string[];
      readonly removedPaths: readonly string[];
      readonly requiresReconcile: boolean;
    };

export interface ReplaceExternalSourceRootsOptions {
  readonly startTime?: number;
  readonly reconcileAddedRoots?: boolean;
  readonly files?: Iterable<string>;
  /** Existing missing targets retain native existence observation without recursive traversal. */
  readonly missing?: Iterable<string>;
  /** Transport hints trigger admission/rescan; they never authorize filesystem materialization. */
  readonly wakeOnlyRoots?: Iterable<string>;
}

export interface ExternalSourceObservationRuntime {
  replaceRoots(
    roots: Iterable<ExternalSourceRoot>,
    options?: ReplaceExternalSourceRootsOptions,
  ): Promise<void>;
  dispose(): void;
  waitForPendingLinks(
    root: string,
    scopes: readonly ProductSourceLinkObservationScope[],
    targets: readonly string[],
    signal: AbortSignal,
  ): Promise<boolean>;
}

const AGGREGATE_TIMEOUT_MS = 200;

function getWatchpack(): typeof import('watchpack') {
  const key = Symbol.for(`1KU.watchpack.${IKU_WATCHPACK_SOURCE_SHA256}`);
  const realm = globalThis as typeof globalThis & { [key: symbol]: unknown };
  const existing = realm[key];
  if (existing !== undefined) {
    if (typeof existing !== 'function') throw new Error('D01_WATCHPACK_EXPORT_INVALID');
    return existing as typeof import('watchpack');
  }
  const module = { exports: {} as unknown };
  // Standard native resolution only: never pass the plugin's require or its lexical context.
  compileFunction(IKU_WATCHPACK_SOURCE, ['require', 'module', 'exports'], {
    filename: '1KU-watchpack.cjs',
  })(createRequire(process.execPath), module, module.exports);
  if (typeof module.exports !== 'function') throw new Error('D01_WATCHPACK_EXPORT_INVALID');
  realm[key] = module.exports;
  return module.exports as typeof import('watchpack');
}
function normalizeRoot(root: string): string {
  return resolve(root);
}

function isWithinRoot(root: string, item: string): boolean {
  const relation = filesystemRelation(normalizeRoot(item), root);
  return relation === 'SAME' || relation === 'CANDIDATE_CHILD_OF';
}

function unionRoots(...sets: ReadonlySet<string>[]): Set<string> {
  const merged = new Set<string>();
  for (const set of sets) for (const root of set) merged.add(root);
  return merged;
}

function unionItems(...sets: ReadonlySet<string>[]): Set<string> {
  return unionRoots(...sets);
}

export function createExternalSourceObservationRuntime(
  options: ExternalSourceObservationOptions,
): ExternalSourceObservationRuntime {
  const Watchpack = getWatchpack();
  const watchpack = new Watchpack({
    aggregateTimeout: AGGREGATE_TIMEOUT_MS,
    followSymlinks: false,
    poll: undefined,
    ignored: (path: string) => {
      if (isWakePath(path) || registered.has(physicalPathKey(normalizeRoot(path)))) return false;
      let owner: string | undefined;
      for (const root of roots) {
        if (
          !fileRoots.has(root) &&
          isWithinRoot(root, path) &&
          (!owner || root.length > owner.length)
        )
          owner = root;
      }
      return !!owner && hasHiddenPathSegment(relative(owner, path).split(sep).join('/'));
    },
  });

  let roots = new Set<string>();
  let registered = new Map<string, string>();
  let fileRoots = new Set<string>();
  let missingRoots = new Set<string>();
  let wakeOnlyRoots = new Set<string>();
  let disposed = false;
  let activeDrain: Promise<void> = Promise.resolve();
  let fatalCause: unknown = null;
  let observedChanges = new Set<string>();
  let observedRemovals = new Set<string>();
  let observedAmbiguous = false;
  const ambiguousPaths = new Set<string>();
  const activeLinks = new Map<
    string,
    { paths: readonly string[]; directories: ReadonlySet<string> }
  >();
  const linkWaiters = new Set<{
    root: string;
    matches: (path: string, directory: boolean) => boolean;
    finish: (changed: boolean) => void;
  }>();
  const settleLinks = (changed: boolean, root?: string) => {
    const pending = root === undefined ? undefined : activeLinks.get(root);
    for (const waiter of linkWaiters)
      if (
        root === undefined ||
        (waiter.root === root &&
          pending?.paths.some((path) => waiter.matches(path, pending.directories.has(path))))
      )
        waiter.finish(changed);
  };

  const isWakePath = (path: string) => [...wakeOnlyRoots].some((root) => isWithinRoot(root, path));
  const matchesTarget = (root: string, path: string) =>
    (!isWakePath(path) || wakeOnlyRoots.has(root)) &&
    (fileRoots.has(root)
      ? filesystemRelation(normalizeRoot(path), root) === 'SAME'
      : isWithinRoot(root, path));

  const mapItemsToRoots = (
    changes: ReadonlySet<string>,
    removals: ReadonlySet<string>,
    candidateRoots: ReadonlySet<string> = roots,
  ) => {
    const dirtyRoots = new Set<string>();
    for (const item of [...changes, ...removals]) {
      const matched = [...candidateRoots].filter((root) => matchesTarget(root, item));
      if (matched.length === 0) throw new Error(`D01_UNEXPECTED_WATCHPACK_ITEM:${item}`);
      for (const root of matched) dirtyRoots.add(root);
    }
    return dirtyRoots;
  };

  // Aggregated directory signals have lost their leaf paths; exact file signals retain theirs.
  const pendingDirectories = (changes: ReadonlySet<string>, removals: ReadonlySet<string>) =>
    [...mapItemsToRoots(changes, removals)].filter((root) => !fileRoots.has(root));

  const watchCurrentRoots = (startTime?: number) => {
    watchpack.watch({
      files: fileRoots,
      missing: missingRoots,
      directories: [...roots].filter((root) => !fileRoots.has(root) && !missingRoots.has(root)),
      ...(startTime === undefined ? {} : { startTime }),
    });
  };

  const drain = async (
    initialChanges: ReadonlySet<string>,
    initialRemovals: ReadonlySet<string>,
    initialReconcileRoots: ReadonlySet<string> = new Set(),
    initialRequiresReconcile = false,
  ) => {
    if (
      disposed ||
      (initialChanges.size === 0 && initialRemovals.size === 0 && initialReconcileRoots.size === 0)
    ) {
      return;
    }
    watchpack.pause();
    let changes = new Set(initialChanges);
    let removals = new Set(initialRemovals);
    let reconcileRoots = new Set(initialReconcileRoots);
    let requiresReconcile = initialRequiresReconcile;

    while (changes.size > 0 || removals.size > 0 || reconcileRoots.size > 0) {
      const currentChanges = new Set(changes);
      const currentRemovals = new Set(removals);
      const currentReconcileRoots = new Set(reconcileRoots);
      const currentRoots = unionRoots(
        mapItemsToRoots(currentChanges, currentRemovals),
        currentReconcileRoots,
      );
      const candidates: ExternalSourceObservationResult[] = [];
      for (const root of currentRoots) {
        const changedPaths = [...currentChanges].filter((path) => matchesTarget(root, path));
        const removedPaths = [...currentRemovals].filter((path) => matchesTarget(root, path));
        const paths = [...changedPaths, ...removedPaths];
        const directories = new Set(paths.filter((path) => ambiguousPaths.has(path)));
        if (currentReconcileRoots.has(root)) {
          paths.push(root);
          directories.add(root);
        }
        activeLinks.set(root, { paths, directories });
        candidates.push({
          status: 'exact',
          root,
          changedPaths: currentReconcileRoots.has(root) ? [root] : changedPaths,
          removedPaths,
          requiresReconcile:
            currentReconcileRoots.has(root) ||
            wakeOnlyRoots.has(root) ||
            (!fileRoots.has(root) && requiresReconcile),
        });
        if (disposed) return;
      }

      const pending = watchpack.getAggregated();
      if (pending.changes.size > 0 || pending.removals.size > 0) {
        const pendingRoots = pendingDirectories(pending.changes, pending.removals);
        changes = unionItems(currentChanges, pending.changes);
        removals = unionItems(currentRemovals, pending.removals);
        reconcileRoots = new Set([...currentReconcileRoots, ...pendingRoots]);
        continue;
      }

      let publicationInvalidated = false;
      for (const candidate of candidates) {
        if (disposed) return;
        await options.onTraversalResult(candidate);
        settleLinks(true, candidate.root);
        activeLinks.delete(candidate.root);
        if (disposed) return;
        const duringPublication = watchpack.getAggregated();
        if (duringPublication.changes.size > 0 || duringPublication.removals.size > 0) {
          const pendingRoots = pendingDirectories(
            duringPublication.changes,
            duringPublication.removals,
          );
          changes = unionItems(currentChanges, duringPublication.changes);
          removals = unionItems(currentRemovals, duringPublication.removals);
          reconcileRoots = new Set([...currentReconcileRoots, ...pendingRoots]);
          publicationInvalidated = true;
          break;
        }
      }
      if (publicationInvalidated) continue;

      watchCurrentRoots();
      const afterResume = watchpack.getAggregated();
      if (afterResume.changes.size > 0 || afterResume.removals.size > 0) {
        const pendingRoots = pendingDirectories(afterResume.changes, afterResume.removals);
        watchpack.pause();
        changes = unionItems(currentChanges, afterResume.changes);
        removals = unionItems(currentRemovals, afterResume.removals);
        reconcileRoots = new Set([...currentReconcileRoots, ...pendingRoots]);
        continue;
      }
      changes.clear();
      removals.clear();
      reconcileRoots.clear();
      requiresReconcile = false;
    }
  };

  const startDrain = (
    changes: ReadonlySet<string>,
    removals: ReadonlySet<string>,
    reconcileRoots?: ReadonlySet<string>,
    requiresReconcile?: boolean,
  ) => {
    activeDrain = drain(changes, removals, reconcileRoots, requiresReconcile)
      .catch((cause: unknown) => {
        fatalCause = cause;
        if (!disposed) watchCurrentRoots();
      })
      .finally(() => {
        activeLinks.clear();
        settleLinks(false);
      });
  };

  const handleChange = (path: string, _mtime: number, type: string) => {
    observedRemovals.delete(path);
    observedChanges.add(path);
    if (
      !isWakePath(path) &&
      (type === 'rename' || registered.has(physicalPathKey(normalizeRoot(path))))
    ) {
      observedAmbiguous = true;
      ambiguousPaths.add(path);
    }
  };
  const handleRemove = (path: string, type: string) => {
    observedChanges.delete(path);
    observedRemovals.add(path);
    if (
      !isWakePath(path) &&
      (type === 'rename' || registered.has(physicalPathKey(normalizeRoot(path))))
    ) {
      observedAmbiguous = true;
      ambiguousPaths.add(path);
    }
  };
  const handleAggregated = (
    aggregatedChanges: ReadonlySet<string>,
    aggregatedRemovals: ReadonlySet<string>,
  ) => {
    if (disposed || fatalCause !== null) return;
    const changes = new Set(
      [...(observedChanges.size > 0 ? observedChanges : aggregatedChanges)].filter((item) =>
        [...roots].some((root) => matchesTarget(root, item)),
      ),
    );
    const removals = new Set(
      [...(observedRemovals.size > 0 ? observedRemovals : aggregatedRemovals)].filter((item) =>
        [...roots].some((root) => matchesTarget(root, item)),
      ),
    );
    const requiresReconcile =
      observedAmbiguous ||
      (observedChanges.size === 0 && observedRemovals.size === 0) ||
      [...changes, ...removals].some(
        (item) => !isWakePath(item) && registered.has(physicalPathKey(normalizeRoot(item))),
      );
    observedChanges = new Set();
    observedRemovals = new Set();
    observedAmbiguous = false;
    if (changes.size > 0 || removals.size > 0) {
      mapItemsToRoots(changes, removals);
      startDrain(changes, removals, undefined, requiresReconcile);
    } else settleLinks(false);
    ambiguousPaths.clear();
  };

  watchpack.on('change', handleChange);
  watchpack.on('remove', handleRemove);
  watchpack.on('aggregated', handleAggregated);

  return {
    async waitForPendingLinks(root, scopes, targets, signal) {
      const registeredRoots = roots;
      const unavailable = () =>
        disposed ||
        fatalCause !== null ||
        roots !== registeredRoots ||
        !roots.has(root) ||
        signal.aborted;
      if (unavailable()) return false;
      const names = new Set(targets.map((target) => target.toLowerCase()));
      const matchesScope = (path: string, directory: boolean) =>
        scopes.some(
          ({ include, excludes }) =>
            (isWithinRoot(include, path) || (directory && isWithinRoot(path, include))) &&
            !excludes.some((excluded) => isWithinRoot(excluded, path)),
        );
      const matchesName = (path: string) =>
        matchesTarget(root, path) &&
        names.has(basename(path).toLowerCase()) &&
        matchesScope(path, false);
      const pending = () => {
        const active = activeLinks.get(root);
        const paths = new Set([...(active?.paths ?? []), ...observedChanges, ...observedRemovals]);
        return [...paths]
          .filter((path) => matchesTarget(root, path))
          .map((path) => ({
            path,
            directoryHint: !!active?.directories.has(path) || ambiguousPaths.has(path),
          }));
      };
      const pendingAtOpen = pending();
      let directories: ReadonlySet<string> | undefined;
      if (!pendingAtOpen.some(({ path }) => matchesName(path))) {
        if (fileRoots.has(root)) return false;
        // Watchpack uses the same rename event for files and directories. Qualify only
        // observed ambiguous paths in the requested scope, without listing their contents.
        const possible = pendingAtOpen.filter(
          ({ path, directoryHint }) => directoryHint && matchesScope(path, true),
        );
        if (!possible.length) return false;
        const confirmed = await Promise.all(
          possible.map(async ({ path }) =>
            path === root || (await lstat(path).catch(() => null))?.isDirectory() ? path : null,
          ),
        );
        if (unavailable()) return false;
        directories = new Set(confirmed.filter((path) => path !== null));
        if (!directories.size) return false;
      }
      const matches = (path: string, directoryHint: boolean) =>
        matchesName(path) || (directoryHint && !!directories?.has(path));
      // The relevant publication can settle during the single-path qualification.
      if (!pending().some(({ path, directoryHint }) => matches(path, directoryHint))) return true;
      return new Promise((resolveWait) => {
        const finish = (changed: boolean) => {
          linkWaiters.delete(waiter);
          signal.removeEventListener('abort', abort);
          resolveWait(changed);
        };
        const abort = () => finish(false);
        const waiter = { root, matches, finish };
        linkWaiters.add(waiter);
        signal.addEventListener('abort', abort, { once: true });
      });
    },
    async replaceRoots(nextRoots, replaceOptions) {
      if (disposed) throw new Error('D01_OBSERVATION_RUNTIME_DISPOSED');
      await activeDrain;
      if (fatalCause !== null) throw fatalCause;
      if (disposed) throw new Error('D01_OBSERVATION_RUNTIME_DISPOSED');

      const previousRoots = roots;
      settleLinks(false);
      const names = new Map(
        [...nextRoots].map((root) => [physicalPathKey(normalizeRoot(root)), normalizeRoot(root)]),
      );
      const next = new Set(names.values());
      const registeredRoots = (paths?: Iterable<string>) =>
        new Set(
          [...(paths ?? [])].map(
            (path) => names.get(physicalPathKey(normalizeRoot(path))) ?? normalizeRoot(path),
          ),
        );
      const nextFiles = registeredRoots(replaceOptions?.files);
      const nextMissing = registeredRoots(replaceOptions?.missing);
      const nextWakeOnly = registeredRoots(replaceOptions?.wakeOnlyRoots);
      if ([...nextFiles].some((file) => !next.has(file)))
        throw new Error('D01_FILE_TARGET_NOT_REGISTERED');
      if ([...nextMissing].some((root) => !next.has(root) || nextFiles.has(root)))
        throw new Error('D01_MISSING_TARGET_NOT_REGISTERED');
      if ([...nextWakeOnly].some((root) => !next.has(root) || nextFiles.has(root)))
        throw new Error('D01_WAKE_TARGET_NOT_REGISTERED');
      if ([...nextWakeOnly].some((root) => nextMissing.has(root)))
        throw new Error('D01_WAKE_TARGET_NOT_REGISTERED');
      watchpack.pause();
      const pendingBeforeReplace = watchpack.getAggregated();
      mapItemsToRoots(pendingBeforeReplace.changes, pendingBeforeReplace.removals, previousRoots);

      const added =
        replaceOptions?.reconcileAddedRoots === false
          ? new Set<string>()
          : new Set([...next].filter((root) => !previousRoots.has(root)));
      registered = names;
      roots = next;
      fileRoots = nextFiles;
      missingRoots = nextMissing;
      wakeOnlyRoots = nextWakeOnly;
      watchCurrentRoots(replaceOptions?.startTime);

      const pendingDuringReplace = watchpack.getAggregated();
      mapItemsToRoots(
        pendingDuringReplace.changes,
        pendingDuringReplace.removals,
        unionRoots(previousRoots, next),
      );
      const retainedChanges = new Set(
        [...pendingBeforeReplace.changes, ...pendingDuringReplace.changes].filter((item) =>
          [...next].some((root) => matchesTarget(root, item)),
        ),
      );
      const retainedRemovals = new Set(
        [...pendingBeforeReplace.removals, ...pendingDuringReplace.removals].filter((item) =>
          [...next].some((root) => matchesTarget(root, item)),
        ),
      );

      if (added.size > 0 || retainedChanges.size > 0 || retainedRemovals.size > 0) {
        startDrain(retainedChanges, retainedRemovals, added);
        await activeDrain;
        if (fatalCause !== null) throw fatalCause;
      }
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      settleLinks(false);
      activeLinks.clear();
      ambiguousPaths.clear();
      watchpack.off('change', handleChange);
      watchpack.off('remove', handleRemove);
      watchpack.off('aggregated', handleAggregated);
      watchpack.close();
      registered.clear();
      roots.clear();
      fileRoots.clear();
      missingRoots.clear();
      wakeOnlyRoots.clear();
      observedChanges.clear();
      observedRemovals.clear();
      observedAmbiguous = false;
    },
  };
}
