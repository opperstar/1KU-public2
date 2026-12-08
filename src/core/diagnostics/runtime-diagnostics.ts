/**
 * OWNER CONTRACT — one Host/Main session diagnostics buffer.
 * Owns recent first-party errors and opt-in Debug Output; consumers use these logging functions.
 * Does not own Worker logs, transport, files, system facts, or error recovery.
 */
import {
  createDiagnosticCapture,
  type DiagnosticBudget,
  type DiagnosticToken,
} from './diagnostic-capture';
export type { DiagnosticBudget, DiagnosticToken } from './diagnostic-capture';

let capture: ReturnType<typeof createDiagnosticCapture> | undefined;
let metricCollectors:
  | Map<string, { read(): Readonly<Record<string, number>>; stop(): void }>
  | undefined;
/** Registers numeric observations on the existing run, never business resources. */
export function diagnosticRegisterMetrics(
  owner: string,
  start: () => { read(): Readonly<Record<string, number>>; stop(): void },
): void {
  if (!capture?.accepting() || metricCollectors?.has(owner)) return;
  if ((metricCollectors?.size ?? 0) >= 16 || !/^[\w.:-]{1,100}$/u.test(owner)) return;
  try {
    const collector = start();
    (metricCollectors ??= new Map()).set(owner, collector);
  } catch {
    capture.sample('diagnostics', 'collector.failed', { count: 1 });
  }
}
export function diagnosticReadMetrics(): void {
  if (!capture) return;
  for (const [owner, collector] of metricCollectors ?? []) {
    try {
      capture.sample(owner, 'counters', collector.read());
    } catch {
      capture.sample('diagnostics', 'collector.failed', { count: 1 });
    }
  }
}
function stopMetricCollectors(): void {
  for (const collector of metricCollectors?.values() ?? []) {
    try {
      collector.stop();
    } catch {
      capture?.sample('diagnostics', 'collector.failed', { count: 1 });
    }
  }
  metricCollectors = undefined;
}
export function beginDiagnosticRun(runId: string, budget: DiagnosticBudget): void {
  if (capture) throw new Error('DIAGNOSTIC_RUN_REQUIRES_EXPORT_OR_DISCARD');
  capture = createDiagnosticCapture(runId, budget);
}
export function diagnosticEnabled(): boolean {
  return capture !== undefined;
}
export function diagnosticBegin(
  owner: string,
  name: string,
  sourceRef: string,
  exitObservation = false,
): DiagnosticToken | undefined {
  return capture?.begin(owner, name, sourceRef, exitObservation);
}
export function diagnosticEnd(
  token: DiagnosticToken | undefined,
  phase: 'complete' | 'cancel' | 'failure',
): void {
  if (token) capture?.end(token, phase);
}
export function diagnosticCount(token: DiagnosticToken | undefined, key: string): void {
  if (token) capture?.count(token, key);
}
export function diagnosticSample(
  owner: string,
  name: string,
  metrics: Readonly<Record<string, number>>,
): void {
  capture?.sample(owner, name, metrics);
}
export function stopDiagnosticAdmission(): void {
  capture?.stopAdmission();
}
export function freezeDiagnosticRun(): void {
  diagnosticReadMetrics();
  stopMetricCollectors();
  capture?.freeze();
}
export function readDiagnosticRun() {
  return capture?.snapshot();
}
export function clearDiagnosticRun(): void {
  stopMetricCollectors();
  capture = undefined;
}

const recentErrors: string[] = [];
let debugLines: string[] = [];
let storing = false;
let lastTime: number | undefined;
const levelThreshold = 5;

function formatRecentCompactArgs(args: readonly unknown[]): string {
  return args
    .map((value) => (value instanceof Error && value.message ? value.message : String(value)))
    .join(' ');
}

function formatWarnStringArgs(args: readonly unknown[]): string {
  return args.map((value) => String(value)).join(' ');
}

function formatDebugRichArgs(args: readonly unknown[]): string {
  return args
    .map((value) => {
      if (value instanceof Error) return value.stack ?? String(value);
      if (typeof value === 'string') return value;
      try {
        return JSON.stringify(value) ?? String(value);
      } catch {
        return String(value);
      }
    })
    .join(' ');
}

function store(message: string, level: number): void {
  if (!storing || level > levelThreshold) return;
  const now = Date.now();
  const delta = lastTime === undefined ? 0 : now - lastTime;
  lastTime = now;
  if (Math.random() < 1 / 1000) {
    const overage = debugLines.length - 500000;
    if (overage > 0) debugLines.splice(0, overage);
  }
  debugLines.push(`(${level})(+${String(delta).padStart(7, '0')}): ${message}`);
}

export function resetSession(): void {
  recentErrors.length = 0;
  debugLines = [];
  storing = false;
  lastTime = undefined;
}

export function setDebugOutputEnabled(enabled: boolean): void {
  if (enabled) clearDebugOutput();
  storing = enabled;
}

export function countDebugOutput(): number {
  return debugLines.length;
}
export function clearDebugOutput(): void {
  debugLines = [];
}

export function log(message: unknown, level = 3): void {
  store(formatDebugRichArgs([message]), level);
  console.debug(message);
}

export function error(...args: unknown[]): void {
  if (capture) {
    // Only an allowlisted error code; never serialize arbitrary error messages or user content.
    const code =
      typeof args[0] === 'string' && /^[A-Z][A-Z0-9_]{0,99}$/u.test(args[0]) ? args[0] : 'reported';
    const token = capture.begin(
      'runtime.error',
      code,
      'src/core/diagnostics/runtime-diagnostics.ts',
    );
    if (token) capture.end(token, 'failure');
  }
  store(formatDebugRichArgs(args), 1);
  console.error(...args);
  recentErrors.push(formatRecentCompactArgs(args));
  if (recentErrors.length > 25) recentErrors.shift();
}

export function warn(...args: unknown[]): void {
  store(`${formatWarnStringArgs(args)}\n\n${new Error().stack ?? ''}`, 2);
  console.warn(...args);
}

export function info(...args: unknown[]): void {
  store(formatDebugRichArgs(args), 3);
  console.info(...args);
}

export function debug(...args: unknown[]): void {
  store(formatDebugRichArgs(args), 3);
  console.debug(...args);
}

export function getRecentErrors(): readonly string[] {
  return recentErrors.map((entry) =>
    entry.replace(/(https?:\/\/[^\s:/@]+:)[^\s@/]+@/gu, '$1****@'),
  );
}

export function getDebugOutput(systemInfo: string): string {
  for (let i = 0; i < debugLines.length; i += 1) {
    if (debugLines[i]!.length > 10000) debugLines[i] = debugLines[i]!.slice(0, 10000);
  }
  let output = debugLines.join('\n\n');
  if (output.length > 10000000) {
    output = output.slice(-10000000).replace(/^[\n]*\n\n/u, '');
  }
  return `${getRecentErrors().join('\n\n')}\n\n${systemInfo}\n\n=========================================================\n\n${output}`;
}
