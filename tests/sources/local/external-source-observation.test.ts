import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
// @ts-expect-error Production Build writer is JavaScript, not a runtime public API.
import { buildWatchpackArtifact } from '../../../config/esbuild-watchpack.mjs';
import {
  createExternalSourceObservationRuntime,
  type ExternalSourceObservationResult,
} from '@/sources/local';

const cleanup: string[] = [];
let Watchpack: typeof import('watchpack');

beforeAll(async () => {
  const artifact = await buildWatchpackArtifact();
  vi.stubGlobal('IKU_WATCHPACK_SOURCE', artifact.source);
  vi.stubGlobal('IKU_WATCHPACK_SOURCE_SHA256', artifact.sha256);
  createExternalSourceObservationRuntime({ onTraversalResult() {} }).dispose();
  Watchpack = (globalThis as unknown as Record<symbol, typeof import('watchpack')>)[
    Symbol.for(`1KU.watchpack.${artifact.sha256}`)
  ]!;
});
afterAll(() => vi.unstubAllGlobals());

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), '1ku-d01-observation-'));
  cleanup.push(root);
  return root;
}

async function eventually(assertion: () => void, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      assertion();
      return;
    } catch (cause) {
      if (Date.now() - started >= timeoutMs) throw cause;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
  }
}

function latestExact(results: readonly ExternalSourceObservationResult[]) {
  return results.findLast(
    (result): result is Extract<ExternalSourceObservationResult, { readonly status: 'exact' }> =>
      result.status === 'exact',
  );
}

async function waitForExact(
  results: ExternalSourceObservationResult[],
  assertion: (
    result: Extract<ExternalSourceObservationResult, { readonly status: 'exact' }>,
  ) => void,
): Promise<void> {
  await eventually(() => {
    const result = latestExact(results);
    expect(result).toBeDefined();
    assertion(result!);
  });
}

async function waitForFileChange(
  results: readonly ExternalSourceObservationResult[],
  root: string,
  file: string,
): Promise<void> {
  // Native Watchpack batches can ask Product to reconcile the directory without a leaf path.
  await eventually(() =>
    expect(
      results.some(
        (result) =>
          result.status === 'exact' &&
          result.root === root &&
          (result.requiresReconcile || result.changedPaths.includes(file)),
      ),
    ).toBe(true),
  );
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('D01 external source observation', () => {
  it('fences a rejected observer across roots and restores delivery through a fresh instance', async () => {
    const first = await makeRoot();
    const second = await makeRoot();
    const failure = new Error('TEST_OBSERVER_PUBLICATION_REJECTED');
    // This exercises the D01 boundary, not the reachability of this rejection in Product.
    const rejected = vi.fn(async () => {
      throw failure;
    });
    let runtime = createExternalSourceObservationRuntime({ onTraversalResult: rejected });
    const nativeEvents = vi.spyOn(Watchpack.prototype, 'emit');
    try {
      await expect(runtime.replaceRoots([first, second])).rejects.toBe(failure);
      expect(rejected).toHaveBeenCalledOnce();
      nativeEvents.mockClear();
      await writeFile(join(first, 'after-failure.md'), 'changed');
      await writeFile(join(second, 'other-root.md'), 'changed');
      await eventually(() =>
        expect(nativeEvents.mock.calls.some(([name]) => name === 'aggregated')).toBe(true),
      );
      expect(rejected).toHaveBeenCalledOnce();
      await expect(runtime.replaceRoots([first, second])).rejects.toBe(failure);
      runtime.dispose();

      const results: ExternalSourceObservationResult[] = [];
      runtime = createExternalSourceObservationRuntime({
        onTraversalResult: (result) => {
          results.push(result);
        },
      });
      // Use Watchpack's startup scan as the readiness check on both native watchers.
      const startTime = Date.now();
      const firstReady = join(first, 'ready.md');
      const secondReady = join(second, 'ready.md');
      await Promise.all([writeFile(firstReady, 'ready'), writeFile(secondReady, 'ready')]);
      await runtime.replaceRoots([first, second], { startTime });
      expect(new Set(results.map((result) => result.root))).toEqual(new Set([first, second]));
      await eventually(() => {
        const changes = nativeEvents.mock.calls.filter(([name]) => name === 'change');
        expect(changes.map(([, path]) => path)).toEqual(
          expect.arrayContaining([firstReady, secondReady]),
        );
      });
      await runtime.replaceRoots([first, second]);
      results.length = 0;
      const nextFirst = join(first, 'fresh-first.md');
      const nextSecond = join(second, 'fresh-second.md');
      await writeFile(nextFirst, 'fresh');
      await writeFile(nextSecond, 'fresh');
      await Promise.all([
        waitForFileChange(results, first, nextFirst),
        waitForFileChange(results, second, nextSecond),
      ]);
      expect(await readFile(nextFirst, 'utf8')).toBe('fresh');
      expect(await readFile(nextSecond, 'utf8')).toBe('fresh');
    } finally {
      runtime.dispose();
      nativeEvents.mockRestore();
    }
  });

  it('observes a missing directory returning and switches back to recursive content observation', async () => {
    const parent = await makeRoot();
    const root = join(parent, 'linked');
    const results: ExternalSourceObservationResult[] = [];
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult(result) {
        results.push(result);
      },
    });
    try {
      await runtime.replaceRoots([root], { missing: [root], reconcileAddedRoots: false });
      await runtime.replaceRoots([root], { missing: [root], reconcileAddedRoots: false });
      await mkdir(root);
      await waitForExact(results, (result) => {
        expect(result.root).toBe(root);
        expect(result.requiresReconcile).toBe(true);
      });
      await runtime.replaceRoots([root], { reconcileAddedRoots: false, startTime: Date.now() });
      results.length = 0;
      const file = join(root, 'returned.md');
      await writeFile(file, '# returned');
      await waitForExact(results, (result) => expect(result.changedPaths).toContain(file));
      await expect(runtime.replaceRoots([], { missing: [root] })).rejects.toThrow(
        'D01_MISSING_TARGET_NOT_REGISTERED',
      );
      await runtime.replaceRoots([]);
    } finally {
      runtime.dispose();
    }
  });

  it('uses the same native watcher for transport wake-only roots without an initial traversal', async () => {
    const root = await makeRoot();
    const transport = join(root, '.obsidian', 'plugins', 'transport');
    await mkdir(transport, { recursive: true });
    const results: ExternalSourceObservationResult[] = [];
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult: (result) => {
        results.push(result);
      },
    });
    try {
      await runtime.replaceRoots([root, transport], {
        wakeOnlyRoots: [transport],
        startTime: Date.now(),
      });
      expect(results).toContainEqual(
        expect.objectContaining({
          status: 'exact',
          root: transport,
          requiresReconcile: true,
        }),
      );
      expect(results.some((result) => result.status === 'complete')).toBe(false);
      results.length = 0;
      const writer = join(transport, 'writer');
      await mkdir(writer);
      await writeFile(join(writer, 'update.bin'), 'immutable bytes');
      await waitForExact(results, (result) => {
        expect(result.root).toBe(transport);
        expect(result.requiresReconcile).toBe(true);
      });
      expect(results.some((event) => event.root === root)).toBe(false);
      runtime.dispose();
    } finally {
      runtime.dispose();
    }
  });
  it('uses native files alongside directories, ignores siblings, and observes delete/reappearance without traversal', async () => {
    const root = await makeRoot();
    const file = join(root, 'exact.md');
    const directory = join(root, 'directory');
    await writeFile(file, 'initial');
    await mkdir(directory);
    const watch = vi.spyOn(Watchpack.prototype, 'watch');
    const results: ExternalSourceObservationResult[] = [];
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult: (result) => {
        results.push(result);
      },
    });
    try {
      await runtime.replaceRoots([file, directory], { files: [file], startTime: Date.now() });
      expect(watch).toHaveBeenCalledWith(
        expect.objectContaining({ files: new Set([file]), directories: [directory] }),
      );
      expect(results.find((result) => result.root === file)).toMatchObject({
        status: 'exact',
        changedPaths: [file],
        requiresReconcile: true,
      });
      results.length = 0;
      await writeFile(join(root, 'sibling.md'), 'sibling');
      await writeFile(file, 'changed');
      await eventually(() =>
        expect(results).toContainEqual(
          expect.objectContaining({
            status: 'exact',
            root: file,
            changedPaths: [file],
            requiresReconcile: false,
          }),
        ),
      );
      expect(results.some((result) => result.root !== file)).toBe(false);
      results.length = 0;
      await rm(file);
      await eventually(() =>
        expect(results).toContainEqual(
          expect.objectContaining({
            status: 'exact',
            root: file,
            removedPaths: [file],
            requiresReconcile: false,
          }),
        ),
      );
      results.length = 0;
      await writeFile(file, 'reappeared');
      await eventually(() =>
        expect(results).toContainEqual(
          expect.objectContaining({
            status: 'exact',
            root: file,
            changedPaths: [file],
            requiresReconcile: false,
          }),
        ),
      );
      results.length = 0;
      await writeFile(join(directory, 'child.md'), 'directory preserved');
      await waitForExact(results, (result) =>
        expect(result.changedPaths).toContain(join(directory, 'child.md')),
      );
      runtime.dispose();
      const count = results.length;
      await writeFile(file, 'after dispose');
      expect(results).toHaveLength(count);
    } finally {
      runtime.dispose();
      watch.mockRestore();
    }
  });

  it('can attach a root without an initial traversal and still observes later changes', async () => {
    const root = await makeRoot();
    const results: ExternalSourceObservationResult[] = [];
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult: (result) => {
        results.push(result);
      },
    });
    await runtime.replaceRoots([root], {
      startTime: Date.now(),
      reconcileAddedRoots: false,
    });
    expect(results).toEqual([]);

    await writeFile(join(root, 'later.txt'), 'later');
    await waitForExact(results, (result) => {
      expect(result.changedPaths).toContain(join(root, 'later.txt'));
    });
    runtime.dispose();
  });

  it('requests initial reconciliation and delivers all 50 changes across native aggregate batches', async () => {
    const root = await makeRoot();
    const results: ExternalSourceObservationResult[] = [];
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult: (result) => {
        results.push(result);
      },
    });
    try {
      await runtime.replaceRoots([root], { startTime: Date.now() });
      expect(results.at(-1)).toMatchObject({
        status: 'exact',
        root,
        changedPaths: [root],
        requiresReconcile: true,
      });
      results.length = 0;
      const paths = Array.from({ length: 50 }, (_, index) => join(root, `file-${index}.txt`));
      for (const [index, path] of paths.entries()) await writeFile(path, String(index));
      // Native aggregate windows may split a slow filesystem burst; no path may be lost.
      await eventually(() => {
        const changed = new Set<string>();
        for (const result of results) {
          expect(result).toMatchObject({ status: 'exact', root, removedPaths: [] });
          if (result.status === 'exact') result.changedPaths.forEach((path) => changed.add(path));
        }
        expect([...changed].toSorted()).toEqual(paths.toSorted());
      });
    } finally {
      runtime.dispose();
    }
  });

  it('reconciles add, content change, delete, rename, atomic replace, and nested add', async () => {
    const root = await makeRoot();
    const results: ExternalSourceObservationResult[] = [];
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult: (result) => {
        results.push(result);
      },
    });
    await runtime.replaceRoots([root], { startTime: Date.now() });

    const file = join(root, 'a.txt');
    results.length = 0;
    await writeFile(file, 'a');
    await waitForFileChange(results, root, file);
    expect(await readFile(file, 'utf8')).toBe('a');

    results.length = 0;
    await writeFile(file, 'changed');
    await waitForFileChange(results, root, file);
    expect(await readFile(file, 'utf8')).toBe('changed');

    results.length = 0;
    await rename(file, join(root, 'renamed.txt'));
    await waitForExact(results, (result) => {
      expect(
        result.requiresReconcile ||
          (result.removedPaths.includes(file) &&
            result.changedPaths.includes(join(root, 'renamed.txt'))),
      ).toBe(true);
    });

    results.length = 0;
    await writeFile(join(root, 'replacement.tmp'), 'replacement');
    await rename(join(root, 'replacement.tmp'), join(root, 'renamed.txt'));
    await waitForFileChange(results, root, join(root, 'renamed.txt'));
    expect(await readFile(join(root, 'renamed.txt'), 'utf8')).toBe('replacement');

    results.length = 0;
    await mkdir(join(root, 'nested'));
    await writeFile(join(root, 'nested', 'child.txt'), 'nested');
    await waitForFileChange(results, root, join(root, 'nested', 'child.txt'));
    expect(await readFile(join(root, 'nested', 'child.txt'), 'utf8')).toBe('nested');

    results.length = 0;
    await rm(join(root, 'renamed.txt'));
    await waitForExact(results, (result) => {
      expect(
        result.requiresReconcile || result.removedPaths.includes(join(root, 'renamed.txt')),
      ).toBe(true);
    });
    runtime.dispose();
  });

  it('replaces the complete root set and stops publication after dispose', async () => {
    const first = await makeRoot();
    const second = await makeRoot();
    const onTraversalResult = vi.fn();
    const runtime = createExternalSourceObservationRuntime({ onTraversalResult });
    await runtime.replaceRoots([first], { startTime: Date.now() });
    onTraversalResult.mockClear();

    const startTime = Date.now();
    const ready = join(second, 'ready.txt');
    await writeFile(ready, 'ready');
    await runtime.replaceRoots([second], { startTime });
    expect(onTraversalResult).toHaveBeenCalledWith(expect.objectContaining({ root: second }));
    const results = () => onTraversalResult.mock.calls.map(([result]) => result);
    await eventually(() =>
      expect(
        results().some(
          (result) => result.status === 'exact' && result.changedPaths.includes(ready),
        ),
      ).toBe(true),
    );
    onTraversalResult.mockClear();

    await writeFile(join(first, 'ignored.txt'), 'ignored');
    await mkdir(join(second, 'nested'));
    await writeFile(join(second, 'nested', 'second.txt'), '2');
    await eventually(() => expect(onTraversalResult).toHaveBeenCalled());
    expect(onTraversalResult.mock.calls.map(([result]) => result.root)).toContain(second);
    expect(onTraversalResult.mock.calls.map(([result]) => result.root)).not.toContain(first);

    runtime.dispose();
    onTraversalResult.mockClear();
    await writeFile(join(second, 'after-dispose.txt'), '3');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    expect(onTraversalResult).not.toHaveBeenCalled();
  });

  it('serializes async publication and reconciles changes observed while publication is pending', async () => {
    const root = await makeRoot();
    const results: ExternalSourceObservationResult[] = [];
    let activePublications = 0;
    let maxConcurrentPublications = 0;
    let publicationCount = 0;
    let releasePublication!: () => void;
    let signalPublicationStarted!: () => void;
    const publicationStarted = new Promise<void>((resolvePromise) => {
      signalPublicationStarted = resolvePromise;
    });
    const publicationRelease = new Promise<void>((resolvePromise) => {
      releasePublication = resolvePromise;
    });
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult: async (result) => {
        results.push(result);
        publicationCount += 1;
        activePublications += 1;
        maxConcurrentPublications = Math.max(maxConcurrentPublications, activePublications);
        try {
          if (publicationCount === 2) {
            signalPublicationStarted();
            await publicationRelease;
          }
        } finally {
          activePublications -= 1;
        }
      },
    });

    try {
      await runtime.replaceRoots([root], { startTime: Date.now() });
      await writeFile(join(root, 'first.txt'), 'first');
      await publicationStarted;
      const open = new AbortController();
      const scopes = [{ include: root, excludes: [] }];
      let settled = false;
      const firstLink = runtime
        .waitForPendingLinks(root, scopes, ['first.txt'], open.signal)
        .then((result) => {
          settled = true;
          return result;
        });
      expect(
        await runtime.waitForPendingLinks(
          root,
          [{ include: join(root, 'elsewhere'), excludes: [] }],
          ['first.txt'],
          open.signal,
        ),
      ).toBe(false);
      expect(await runtime.waitForPendingLinks(root, scopes, ['unrelated.txt'], open.signal)).toBe(
        false,
      );
      expect(
        await runtime.waitForPendingLinks(
          root,
          [{ include: root, excludes: [join(root, 'first.txt')] }],
          ['first.txt'],
          open.signal,
        ),
      ).toBe(false);
      expect(settled).toBe(false);
      const canceled = new AbortController();
      const canceledOpen = runtime.waitForPendingLinks(
        root,
        scopes,
        ['first.txt'],
        canceled.signal,
      );
      canceled.abort();
      expect(await canceledOpen).toBe(false);
      await writeFile(join(root, 'second.txt'), 'second');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 350));
      expect(publicationCount).toBe(2);
      expect(maxConcurrentPublications).toBe(1);

      releasePublication();
      expect(await firstLink).toBe(true);
      await waitForExact(results, (result) => {
        expect(result.requiresReconcile).toBe(true);
      });
      expect(maxConcurrentPublications).toBe(1);
    } finally {
      releasePublication();
      runtime.dispose();
    }
  });

  it('wakes a later root without publishing stale traversal metadata', async () => {
    const first = await makeRoot();
    const second = await makeRoot();
    const results: ExternalSourceObservationResult[] = [];
    let blockedFirstPublication = false;
    let releasePublication!: () => void;
    let signalPublicationStarted!: () => void;
    const publicationStarted = new Promise<void>((resolvePromise) => {
      signalPublicationStarted = resolvePromise;
    });
    const publicationRelease = new Promise<void>((resolvePromise) => {
      releasePublication = resolvePromise;
    });
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult: async (result) => {
        if (result.root === first && !blockedFirstPublication) {
          blockedFirstPublication = true;
          signalPublicationStarted();
          await publicationRelease;
        }
        results.push(result);
      },
    });

    try {
      const replacement = runtime.replaceRoots([first, second], { startTime: Date.now() });
      await publicationStarted;
      await writeFile(join(second, 'changed-while-first-publishes.txt'), 'changed');
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 350));
      releasePublication();
      await replacement;

      const secondResults = results.filter(
        (result): result is Extract<ExternalSourceObservationResult, { status: 'exact' }> =>
          result.root === second && result.status === 'exact',
      );
      expect(secondResults.length).toBeGreaterThan(0);
      expect(
        secondResults.every(
          (result) =>
            result.requiresReconcile ||
            result.changedPaths.includes(join(second, 'changed-while-first-publishes.txt')),
        ),
      ).toBe(true);
      expect(secondResults.every((result) => !Object.hasOwn(result, 'entries'))).toBe(true);
    } finally {
      releasePublication();
      runtime.dispose();
    }
  });

  it('does not restart Watchpack when disposed during async publication', async () => {
    const root = await makeRoot();
    let publicationCount = 0;
    let releasePublication!: () => void;
    let signalPublicationStarted!: () => void;
    let signalPublicationReturned!: () => void;
    const publicationStarted = new Promise<void>((resolvePromise) => {
      signalPublicationStarted = resolvePromise;
    });
    const publicationRelease = new Promise<void>((resolvePromise) => {
      releasePublication = resolvePromise;
    });
    const publicationReturned = new Promise<void>((resolvePromise) => {
      signalPublicationReturned = resolvePromise;
    });
    const watchSpy = vi.spyOn(Watchpack.prototype, 'watch');
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult: async () => {
        publicationCount += 1;
        if (publicationCount === 2) {
          signalPublicationStarted();
          await publicationRelease;
          signalPublicationReturned();
        }
      },
    });

    try {
      await runtime.replaceRoots([root], { startTime: Date.now() });
      await writeFile(join(root, 'pending.txt'), 'pending');
      await publicationStarted;
      const watchCallsBeforeDispose = watchSpy.mock.calls.length;

      runtime.dispose();
      releasePublication();
      await publicationReturned;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));

      expect(watchSpy).toHaveBeenCalledTimes(watchCallsBeforeDispose);
    } finally {
      releasePublication();
      runtime.dispose();
      watchSpy.mockRestore();
    }
  });

  it('does not let pending events from an unregistered root poison the replacement root set', async () => {
    const first = await makeRoot();
    const second = await makeRoot();
    const results: ExternalSourceObservationResult[] = [];
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult: (result) => {
        results.push(result);
      },
    });
    await runtime.replaceRoots([first], { startTime: Date.now() });
    results.length = 0;

    for (let index = 0; index < 5; index += 1) {
      await writeFile(join(first, 'pending-before-unregister.txt'), String(index));
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    }

    await runtime.replaceRoots([second], { startTime: Date.now() });
    results.length = 0;
    await writeFile(join(second, 'active.txt'), 'active');
    await waitForExact(results, (result) => {
      expect(result.root).toBe(second);
      expect(result.changedPaths).toContain(join(second, 'active.txt'));
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
    expect(results.some((result) => result.root === first)).toBe(false);
    runtime.dispose();
  });

  it('requests reconciliation for an unavailable root without trusted entries or delete authority', async () => {
    const missing = join(tmpdir(), `1ku-d01-observation-missing-${Date.now()}`);
    const results: ExternalSourceObservationResult[] = [];
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult: (result) => {
        results.push(result);
      },
    });
    await runtime.replaceRoots([missing], { startTime: Date.now() });
    expect(results).toEqual([
      expect.objectContaining({ status: 'exact', root: missing, requiresReconcile: true }),
    ]);
    expect(results[0]).not.toHaveProperty('entries');
    expect(results[0]).not.toHaveProperty('delete');
    runtime.dispose();
  });

  it('keeps exact evidence bounded after a representative 500-file mutation burst', async () => {
    const root = await makeRoot();
    const results: ExternalSourceObservationResult[] = [];
    const runtime = createExternalSourceObservationRuntime({
      onTraversalResult: (result) => {
        results.push(result);
      },
    });
    await runtime.replaceRoots([root], { startTime: Date.now() });
    results.length = 0;

    await Promise.all(
      Array.from({ length: 500 }, (_, index) =>
        writeFile(join(root, `burst-${index}.txt`), `value-${index}`),
      ),
    );

    await waitForExact(results, (result) => {
      expect(result.changedPaths.length).toBeGreaterThan(0);
      expect(result.changedPaths.length).toBeLessThanOrEqual(500);
      if (result.changedPaths.length < 500) expect(result.requiresReconcile).toBe(true);
    });
    expect(results.length).toBeLessThan(500);
    runtime.dispose();
  });
});
