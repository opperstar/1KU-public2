/** Bounded observations only. This module never owns or releases business resources. */
export interface DiagnosticBudget {
  readonly maxEvents: number;
  readonly maxBytes: number;
  readonly maxEventBytes: number;
  readonly maxOperations: number;
}
export interface DiagnosticToken {
  readonly runId: string;
  readonly id: number;
}
export type DiagnosticPhase = 'begin' | 'complete' | 'cancel' | 'failure' | 'sample';
export interface DiagnosticEvent {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly eventId: number;
  readonly epochMs: number;
  readonly monotonicMs: number;
  readonly producerId: 'renderer';
  readonly owner: string;
  readonly name: string;
  readonly phase: DiagnosticPhase;
  readonly operationId?: number;
  readonly durationMs?: number;
  readonly sourceRef?: string;
  readonly metrics?: Readonly<Record<string, number>>;
}

type Operation = {
  owner: string;
  name: string;
  sourceRef: string;
  started: number;
  metrics: Record<string, number>;
};

export function createDiagnosticCapture(runId: string, budget: DiagnosticBudget) {
  for (const value of [
    budget.maxEvents,
    budget.maxBytes,
    budget.maxEventBytes,
    budget.maxOperations,
  ])
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('DIAGNOSTIC_INVALID_BUDGET');
  if (budget.maxEventBytes > budget.maxBytes) throw new Error('DIAGNOSTIC_INVALID_BUDGET');
  const encoder = new TextEncoder();
  const lines: { text: string; size: number; critical: boolean }[] = [];
  const operations = new Map<number, Operation>();
  const databaseSeconds = new Map<
    string,
    { name: string; sourceRef: string; metrics: Record<string, number> }
  >();
  const databaseInFlight = new Map<string, number>();
  // Reserve for the admitted-operation ceiling plus Renderer/Blink final samples, within the same budget.
  const reserved = Math.min(budget.maxEvents - 1, budget.maxOperations + 2);
  const ordinaryEventLimit = budget.maxEvents - reserved;
  const ordinaryByteLimit = Math.floor((budget.maxBytes * ordinaryEventLimit) / budget.maxEvents);
  let ordinaryEvents = 0;
  let ordinaryBytes = 0;
  let sequence = 0;
  let nextOperation = 0;
  let bytes = 0;
  let dropped = 0;
  let late = 0;
  let stale = 0;
  let truncated = false;
  let recording = true;
  let stopping = false;
  let selfTimeMs = 0;

  function emit(
    input: Omit<
      DiagnosticEvent,
      'schemaVersion' | 'runId' | 'eventId' | 'epochMs' | 'monotonicMs' | 'producerId'
    >,
    critical = input.phase === 'failure' || input.phase === 'cancel' || input.phase === 'complete',
  ) {
    if (!recording) {
      late++;
      return;
    }
    const start = performance.now();
    const event: DiagnosticEvent = {
      schemaVersion: 1,
      runId,
      eventId: ++sequence,
      epochMs: performance.timeOrigin + start,
      monotonicMs: start,
      producerId: 'renderer',
      ...input,
    };
    const text = JSON.stringify(event);
    const size = encoder.encode(text).byteLength + 1;
    if (
      size > budget.maxEventBytes ||
      size > budget.maxBytes ||
      (!critical &&
        (ordinaryEvents >= ordinaryEventLimit || ordinaryBytes + size > ordinaryByteLimit))
    ) {
      truncated = true;
      dropped++;
      selfTimeMs += performance.now() - start;
      return;
    }
    while (lines.length >= budget.maxEvents || bytes + size > budget.maxBytes) {
      if (!critical) {
        truncated = true;
        dropped++;
        selfTimeMs += performance.now() - start;
        return;
      }
      const index = lines.findIndex((line) => !line.critical);
      const [removed] = lines.splice(index < 0 ? 0 : index, 1);
      bytes -= removed!.size;
      if (!removed!.critical) {
        ordinaryEvents--;
        ordinaryBytes -= removed!.size;
      }
      truncated = true;
      dropped++;
    }
    lines.push({ text, size, critical });
    bytes += size;
    if (!critical) {
      ordinaryEvents++;
      ordinaryBytes += size;
    }
    selfTimeMs += performance.now() - start;
  }

  function databaseBucket(operation: Operation) {
    const secondEpochMs = Math.floor((performance.timeOrigin + performance.now()) / 1000) * 1000;
    const key = `${secondEpochMs}:${operation.name}`;
    let bucket = databaseSeconds.get(key);
    if (!bucket) {
      if (databaseSeconds.size >= budget.maxEvents) {
        dropped++;
        truncated = true;
        return;
      }
      const inFlight = databaseInFlight.get(operation.name) ?? 0;
      bucket = {
        name: operation.name,
        sourceRef: operation.sourceRef,
        metrics: {
          secondEpochMs,
          started: 0,
          completed: 0,
          canceled: 0,
          failed: 0,
          durationTotalMs: 0,
          inFlight,
          peakInFlight: inFlight,
        },
      };
      databaseSeconds.set(key, bucket);
    }
    return bucket.metrics;
  }
  function flushDatabaseSeconds() {
    for (const bucket of databaseSeconds.values())
      emit(
        {
          owner: 'database.request',
          name: bucket.name,
          sourceRef: bucket.sourceRef,
          phase: 'sample',
          metrics: bucket.metrics,
        },
        false,
      );
    databaseSeconds.clear();
  }

  function begin(
    owner: string,
    name: string,
    sourceRef: string,
    exitObservation = false,
  ): DiagnosticToken | undefined {
    if (!recording || (stopping && !exitObservation)) return undefined;
    if (
      !/^[\w.:-]{1,100}$/u.test(owner) ||
      !/^[\w.:-]{1,100}$/u.test(name) ||
      !/^src\/[\w./-]{1,200}$/u.test(sourceRef) ||
      sourceRef.includes('..')
    ) {
      dropped++;
      truncated = true;
      return undefined;
    }
    if (operations.size >= budget.maxOperations) {
      dropped++;
      truncated = true;
      return undefined;
    }
    const id = ++nextOperation;
    const operation = { owner, name, sourceRef, started: performance.now(), metrics: {} };
    operations.set(id, operation);
    if (owner === 'database.request') {
      const active = (databaseInFlight.get(name) ?? 0) + 1;
      const bucket = databaseBucket(operation);
      databaseInFlight.set(name, active);
      if (bucket) {
        bucket.started!++;
        bucket.inFlight = active;
        bucket.peakInFlight = Math.max(bucket.peakInFlight!, active);
      }
    } else emit({ owner, name, sourceRef, phase: 'begin', operationId: id }, exitObservation);
    return { runId, id };
  }

  function end(token: DiagnosticToken, phase: 'complete' | 'cancel' | 'failure') {
    if (token.runId !== runId) {
      stale++;
      return;
    }
    if (!recording) {
      late++;
      return;
    }
    const operation = operations.get(token.id);
    if (!operation) return;
    operations.delete(token.id);
    const durationMs = performance.now() - operation.started;
    if (operation.owner === 'database.request') {
      const bucket = databaseBucket(operation);
      const active = (databaseInFlight.get(operation.name) ?? 1) - 1;
      if (active) databaseInFlight.set(operation.name, active);
      else databaseInFlight.delete(operation.name);
      if (bucket) {
        bucket[phase === 'complete' ? 'completed' : phase === 'cancel' ? 'canceled' : 'failed']!++;
        bucket.durationTotalMs! += durationMs;
        bucket.inFlight = active;
      }
      if (phase === 'complete') return;
    }
    emit({
      owner: operation.owner,
      name: operation.name,
      sourceRef: operation.sourceRef,
      phase,
      operationId: token.id,
      durationMs,
      metrics: operation.metrics,
    });
  }

  return {
    accepting: () => recording && !stopping,
    begin,
    end,
    sample(owner: string, name: string, metrics: Readonly<Record<string, number>>) {
      if (!recording) return;
      flushDatabaseSeconds();
      const entries = Object.entries(metrics);
      if (
        !/^[\w.:-]{1,100}$/u.test(owner) ||
        !/^[\w.:-]{1,100}$/u.test(name) ||
        entries.length > 32 ||
        entries.some(([key, value]) => !/^[\w.-]{1,64}$/u.test(key) || !Number.isFinite(value))
      ) {
        dropped++;
        truncated = true;
        return;
      }
      emit({ owner, name, phase: 'sample', metrics: Object.fromEntries(entries) }, stopping);
    },
    count(token: DiagnosticToken, key: string) {
      if (token.runId !== runId || !recording) return;
      const operation = operations.get(token.id);
      if (!operation) return;
      if (
        !/^[\w.-]{1,64}$/u.test(key) ||
        (!(key in operation.metrics) && Object.keys(operation.metrics).length >= 16)
      ) {
        dropped++;
        truncated = true;
        return;
      }
      operation.metrics[key] = (operation.metrics[key] ?? 0) + 1;
    },
    stopAdmission() {
      stopping = true;
    },
    freeze() {
      if (recording) flushDatabaseSeconds();
      stopping = true;
      recording = false;
    },
    snapshot() {
      return {
        schemaVersion: 1 as const,
        runId,
        events: lines.map((line) => line.text).join('\n') + (lines.length ? '\n' : ''),
        captureHealth: {
          received: sequence,
          retained: lines.length,
          bytes,
          dropped,
          late,
          stale,
          truncated,
          selfTimeMs,
        },
        pending: [...operations].map(([id, op]) => ({
          id,
          owner: op.owner,
          name: op.name,
          sourceRef: op.sourceRef,
        })),
      };
    },
  };
}
