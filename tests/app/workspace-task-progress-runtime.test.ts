import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceTaskProgressRuntime } from '@/app/wiring/workspace-task-progress-runtime';

describe('workspace task progress', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('keeps the rebuild open when an import joins its completion countdown', () => {
    const progress = createWorkspaceTaskProgressRuntime();
    const listener = vi.fn();
    const unsubscribe = progress.capability.subscribe(listener);
    const rebuild = progress.begin('rebuild');
    rebuild.start('prepare')();
    rebuild.finish();
    vi.advanceTimersByTime(1000);

    const folder = progress.begin('import');
    const finishScan = folder.start('scan');
    const finishCover = folder.start('covers');
    folder.finish();
    finishScan();
    vi.advanceTimersByTime(1500);
    expect(progress.capability.getSnapshot()).toMatchObject({
      kind: 'rebuild',
      state: 'running',
      steps: expect.arrayContaining([{ id: 'covers', state: 'in-progress' }]),
    });
    finishCover();
    finishCover('warn');
    expect(progress.capability.getSnapshot()?.state).toBe('done');
    vi.advanceTimersByTime(1500);
    expect(progress.capability.getSnapshot()).toBeNull();

    listener.mockClear();
    progress.begin('import');
    expect(listener).toHaveBeenCalledOnce();
    expect(progress.capability.getSnapshot()?.kind).toBe('import');
    unsubscribe();
    progress.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives a failed run five seconds and prevents stale callbacks touching its replacement', () => {
    const progress = createWorkspaceTaskProgressRuntime();
    const rebuild = progress.begin('rebuild');
    const rejected = rebuild.start('covers');
    rebuild.finish();
    rejected('warn');
    vi.advanceTimersByTime(4999);
    expect(progress.capability.getSnapshot()?.state).toBe('warn');

    const folder = progress.begin('import');
    const finish = folder.start('scan');
    expect(rebuild.isActive()).toBe(false);
    expect(folder.isActive()).toBe(true);
    rebuild.start('scan')('failed');
    vi.advanceTimersByTime(1);
    expect(progress.capability.getSnapshot()).toMatchObject({ kind: 'import', state: 'running' });
    finish('warn');
    folder.finish();
    vi.advanceTimersByTime(4999);
    expect(progress.capability.getSnapshot()?.state).toBe('warn');
    vi.advanceTimersByTime(1);
    expect(progress.capability.getSnapshot()).toBeNull();
    progress.dispose();
  });

  it('prevents mid-stream step regression, lets relations finish ahead of geocode and covers, and deduplicates file counts', () => {
    const progress = createWorkspaceTaskProgressRuntime();
    const task = progress.begin('import');
    const releaseScanFeed = task.holdFeed('scan');
    const settleScan = task.start('scan');
    const releaseContentFeed = task.holdFeed('content');

    // Batch 1 arrives: scan + content + relations finish batch 1 while feeds stay open.
    task.advance('scan', ['f1', 'f1', 'f2']);
    task.advance('content', ['f1']);
    const settleRel1 = task.start('relations');
    task.advance('relations', ['f1', 'f1']);
    settleRel1('done');
    vi.advanceTimersByTime(100);

    // Even though relations.pending === 0 and outcome === 'done', open feeds keep it in-progress (0/4, no 1/4 -> 0/4 regression).
    expect(progress.capability.getSnapshot()?.steps).toEqual([
      { id: 'scan', state: 'in-progress', count: 2 },
      { id: 'content', state: 'in-progress', count: 1 },
      { id: 'relations', state: 'in-progress', count: 1 },
      { id: 'covers', state: 'pending' },
    ]);

    // Scan finishes first -> Step 1 checks off immediately with deduped count 2 (1/4).
    settleScan('done');
    releaseScanFeed();
    expect(progress.capability.getSnapshot()?.steps[0]).toEqual({
      id: 'scan',
      state: 'done',
      count: 2,
    });

    // Geocode (Step 2) and covers (Step 4) are still running when content feed closes.
    const settleGeocode = task.start('content');
    const settleCover = task.start('covers');
    task.advance('content', ['f2']);
    releaseContentFeed();

    // Relations (Step 3) immediately checks off ahead of Step 2 geocode and Step 4 covers (2/4).
    expect(progress.capability.getSnapshot()?.steps).toEqual([
      { id: 'scan', state: 'done', count: 2 },
      { id: 'content', state: 'in-progress', count: 2 },
      { id: 'relations', state: 'done', count: 1 },
      { id: 'covers', state: 'in-progress' },
    ]);

    // Geocode finishes -> Step 2 checks off ahead of Step 4 covers (3/4).
    settleGeocode('done');
    expect(progress.capability.getSnapshot()?.steps[1]).toEqual({
      id: 'content',
      state: 'done',
      count: 2,
    });

    // Two shared observers report the same media item -> counted once.
    task.advance('covers', ['f1']);
    task.advance('covers', ['f1']);
    settleCover('done');
    task.finish();
    expect(progress.capability.getSnapshot()).toEqual({
      kind: 'import',
      state: 'done',
      steps: [
        { id: 'scan', state: 'done', count: 2 },
        { id: 'content', state: 'done', count: 2 },
        { id: 'relations', state: 'done', count: 1 },
        { id: 'covers', state: 'done', count: 1 },
      ],
    });
    progress.dispose();
  });

  it('holds rebuild content step until geocode runs without blocking relations', () => {
    const progress = createWorkspaceTaskProgressRuntime();
    const rebuild = progress.begin('rebuild');
    const releaseGeocodeFeed = rebuild.holdFeed('geocode');
    const releaseCoversFeed = rebuild.holdFeed('covers');
    rebuild.start('prepare')('done');
    const releaseScan = rebuild.holdFeed('scan');
    const settleScan = rebuild.start('scan');
    rebuild.advance('scan', ['a']);
    const releaseContent = rebuild.holdFeed('content');
    settleScan('done');
    releaseScan();
    rebuild.advance('content', ['a']);
    const settleRel = rebuild.start('relations');
    rebuild.advance('relations', ['a']);
    settleRel('done');
    releaseContent();

    // Content stays in-progress waiting for scanMediaGeocode, covers stays pending until scanMediaCovers starts, while relations is already done.
    expect(progress.capability.getSnapshot()?.steps).toEqual([
      { id: 'prepare', state: 'done' },
      { id: 'scan', state: 'done', count: 1 },
      { id: 'content', state: 'in-progress', count: 1 },
      { id: 'relations', state: 'done', count: 1 },
      { id: 'covers', state: 'pending' },
    ]);

    releaseCoversFeed();
    expect(progress.capability.getSnapshot()?.steps[4]).toEqual({
      id: 'covers',
      state: 'skipped',
    });

    releaseGeocodeFeed();
    rebuild.finish();
    expect(progress.capability.getSnapshot()?.state).toBe('done');
    progress.dispose();
  });

  it('keeps deduplication across 2B rebuild completion merge and releases seenItems on close', () => {
    const progress = createWorkspaceTaskProgressRuntime();
    const rebuild = progress.begin('rebuild');
    rebuild.start('prepare')('done');
    rebuild.start('scan')('done');
    rebuild.advance('content', ['f1']);
    rebuild.advance('relations', ['f1']);
    rebuild.advance('covers', ['f1']);
    rebuild.finish();
    expect(progress.capability.getSnapshot()?.state).toBe('done');

    // Within 1.5s rebuild completion countdown, a 2B merged import reuses the run without double-counting f1.
    vi.advanceTimersByTime(1000);
    const merged = progress.begin('import');
    merged.advance('content', ['f1', 'f2']);
    merged.advance('relations', ['f1']);
    merged.advance('covers', ['f1']);
    merged.finish();
    expect(progress.capability.getSnapshot()).toEqual({
      kind: 'rebuild',
      state: 'done',
      steps: [
        { id: 'prepare', state: 'done' },
        { id: 'scan', state: 'done' },
        { id: 'content', state: 'done', count: 2 },
        { id: 'relations', state: 'done', count: 1 },
        { id: 'covers', state: 'done', count: 1 },
      ],
    });

    // After the 1.5s countdown closes the run, seenItems is released and a fresh import counts cleanly.
    vi.advanceTimersByTime(1500);
    expect(progress.capability.getSnapshot()).toBeNull();
    const next = progress.begin('import');
    next.advance('content', ['f1']);
    next.finish();
    expect(progress.capability.getSnapshot()?.steps[1]).toEqual({
      id: 'content',
      state: 'done',
      count: 1,
    });
    progress.dispose();
  });
});
