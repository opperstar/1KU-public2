import type {
  WorkspaceTaskProgressCapability,
  WorkspaceTaskProgressSnapshot,
  WorkspaceTaskRunKind,
  WorkspaceTaskStepId,
  WorkspaceTaskStepOutcome,
} from '@/core/knowledge/workspace-task-progress-contract';

export type SettleWorkspaceTaskStep = (outcome?: WorkspaceTaskStepOutcome, count?: number) => void;
export type WorkspaceTaskFeedChannel = 'scan' | 'content' | 'geocode' | 'covers';

export interface WorkspaceTaskProgressAdmission {
  readonly run: object;
  isActive(): boolean;
  retain(): () => void;
  holdFeed(channel: WorkspaceTaskFeedChannel): () => void;
  advance(step: WorkspaceTaskStepId, countOrItems: number | Iterable<string>): void;
  start(step: WorkspaceTaskStepId): SettleWorkspaceTaskStep;
  finish(): void;
}

interface Step {
  readonly id: WorkspaceTaskStepId;
  pending: number;
  started: boolean;
  outcome: WorkspaceTaskStepOutcome;
  count?: number;
  seenItems?: Set<string>;
}

interface Run {
  readonly kind: WorkspaceTaskRunKind;
  readonly steps: Step[];
  admissions: number;
  feeds: { scan: number; content: number; geocode: number; covers: number };
  state: WorkspaceTaskProgressSnapshot['state'];
}

const importSteps = ['scan', 'content', 'relations', 'covers'] as const;
const rebuildSteps = ['prepare', ...importSteps] as const;
const priority = { skipped: 0, done: 1, warn: 2, failed: 3 } as const;
const noWork = () => {};

export function createWorkspaceTaskProgressRuntime() {
  const listeners = new Set<() => void>();
  let run: Run | null = null;
  let snapshot: WorkspaceTaskProgressSnapshot | null = null;
  let publishTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const releaseSeenItems = (target: Run | null) => {
    if (!target) return;
    for (const step of target.steps) {
      step.seenItems?.clear();
      delete step.seenItems;
    }
  };

  const computeSteps = (current: Run): WorkspaceTaskProgressSnapshot['steps'] => {
    const running = current.state === 'running';
    const prepareStep = current.steps.find((entry) => entry.id === 'prepare');
    const scanStep = current.steps.find((entry) => entry.id === 'scan');
    const prepareOpen =
      running && current.kind === 'rebuild' && (!prepareStep?.started || prepareStep.pending > 0);
    const scanOpen =
      running &&
      (prepareOpen || current.feeds.scan > 0 || !scanStep?.started || scanStep.pending > 0);
    const contentFeedOpen = running && (scanOpen || current.feeds.content > 0);
    const contentStepOpen = running && (contentFeedOpen || current.feeds.geocode > 0);
    const coversStepOpen = running && (contentFeedOpen || current.feeds.covers > 0);

    return current.steps.map(({ id, pending, started, outcome, count }) => {
      let state: WorkspaceTaskProgressSnapshot['steps'][number]['state'];
      if (pending > 0) {
        state = 'in-progress';
      } else if (!running) {
        state = outcome;
      } else if (id === 'prepare') {
        state = started ? outcome : 'pending';
      } else if (id === 'scan') {
        state =
          prepareOpen || current.feeds.scan > 0
            ? started
              ? 'in-progress'
              : 'pending'
            : started
              ? outcome
              : 'pending';
      } else if (id === 'content') {
        state = contentStepOpen ? (started ? 'in-progress' : 'pending') : outcome;
      } else if (id === 'covers') {
        state = coversStepOpen ? (started ? 'in-progress' : 'pending') : outcome;
      } else {
        // relations settles independently once scan and content-commit feeds close;
        // it never waits on content geocode or covers.
        state = contentFeedOpen ? (started ? 'in-progress' : 'pending') : outcome;
      }
      return {
        id,
        state,
        ...(count === undefined ? {} : { count }),
      };
    });
  };

  const publish = (precomputedSteps?: WorkspaceTaskProgressSnapshot['steps']) => {
    clearTimeout(publishTimer);
    publishTimer = undefined;
    snapshot = run && {
      kind: run.kind,
      state: run.state,
      steps: precomputedSteps ?? computeSteps(run),
    };
    for (const listener of listeners) listener();
  };

  const clear = () => {
    clearTimeout(closeTimer);
    closeTimer = undefined;
    releaseSeenItems(run);
    run = null;
    publish();
  };

  const stateChanged = (current: Run, nextSteps: WorkspaceTaskProgressSnapshot['steps']) =>
    !snapshot ||
    snapshot.kind !== current.kind ||
    snapshot.state !== current.state ||
    snapshot.steps.length !== nextSteps.length ||
    nextSteps.some((step, index) => step.state !== snapshot!.steps[index]?.state);

  const update = (current: Run, immediate = false) => {
    if (run !== current) return;
    if (
      !current.admissions &&
      !current.feeds.scan &&
      !current.feeds.content &&
      !current.feeds.geocode &&
      !current.feeds.covers &&
      !current.steps.some(({ pending }) => pending)
    ) {
      current.state = current.steps.some(({ outcome }) => outcome === 'failed')
        ? 'failed'
        : current.steps.some(({ outcome }) => outcome === 'warn')
          ? 'warn'
          : 'done';
      if (!(current.kind === 'rebuild' && current.state === 'done')) releaseSeenItems(current);
      clearTimeout(closeTimer);
      closeTimer = setTimeout(
        () => {
          if (run === current) clear();
        },
        current.state === 'done' ? 1500 : 5000,
      );
      publish();
      return;
    }
    const nextSteps = computeSteps(current);
    if (immediate || stateChanged(current, nextSteps)) publish(nextSteps);
    else publishTimer ??= setTimeout(() => publish(), 100);
  };

  const begin = (kind: WorkspaceTaskRunKind): WorkspaceTaskProgressAdmission => {
    if (disposed)
      return {
        run: noWork,
        isActive: () => false,
        retain: () => noWork,
        holdFeed: () => noWork,
        advance: noWork,
        start: () => noWork,
        finish: noWork,
      };
    clearTimeout(closeTimer);
    closeTimer = undefined;
    if (
      kind === 'rebuild' ||
      !run ||
      (run.state !== 'running' && !(run.kind === 'rebuild' && run.state === 'done'))
    ) {
      releaseSeenItems(run);
      run = {
        kind,
        steps: (kind === 'rebuild' ? rebuildSteps : importSteps).map((id) => ({
          id,
          pending: 0,
          started: false,
          outcome: 'skipped',
        })),
        admissions: 0,
        feeds: { scan: 0, content: 0, geocode: 0, covers: 0 },
        state: 'running',
      };
    }
    const current = run;
    current.state = 'running';
    const isActive = () => run === current && current.state === 'running';
    const retain = () => {
      if (!isActive()) return noWork;
      current.admissions++;
      let released = false;
      return () => {
        if (released || !isActive()) return;
        released = true;
        current.admissions--;
        update(current);
      };
    };
    const holdFeed = (channel: WorkspaceTaskFeedChannel) => {
      if (!isActive()) return noWork;
      current.feeds[channel]++;
      let released = false;
      return () => {
        if (released || !isActive()) return;
        released = true;
        current.feeds[channel]--;
        update(current);
      };
    };
    const finish = retain();
    publish();
    return {
      run: current,
      isActive,
      retain,
      holdFeed,
      advance(id, countOrItems) {
        const step = run === current && current.steps.find((entry) => entry.id === id);
        if (!step || current.state !== 'running') return;
        let delta = 0;
        if (typeof countOrItems === 'number') {
          delta = countOrItems > 0 ? countOrItems : 0;
        } else {
          const seen = (step.seenItems ??= new Set());
          for (const item of countOrItems) {
            if (seen.has(item)) continue;
            seen.add(item);
            delta++;
          }
        }
        if (!delta) return;
        step.started = true;
        step.count = (step.count ?? 0) + delta;
        if (priority.done > priority[step.outcome]) step.outcome = 'done';
        update(current);
      },
      start(id) {
        const step = run === current && current.steps.find((entry) => entry.id === id);
        if (!step || current.state !== 'running') return noWork;
        step.started = true;
        step.pending++;
        update(current);
        let settled = false;
        return (outcome = 'done', count) => {
          if (settled || run !== current) return;
          settled = true;
          step.pending--;
          const changed = priority[outcome] > priority[step.outcome];
          if (changed) step.outcome = outcome;
          if (count !== undefined) step.count = (step.count ?? 0) + count;
          update(current, changed && (outcome === 'warn' || outcome === 'failed'));
        };
      },
      finish,
    };
  };

  const capability: WorkspaceTaskProgressCapability = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (disposed) return noWork;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    capability,
    begin,
    clear,
    dispose() {
      disposed = true;
      clear();
      listeners.clear();
    },
  };
}
