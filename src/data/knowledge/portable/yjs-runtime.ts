/**
 * OWNER CONTRACT: Portable Metadata owns the sole Yjs dependency execution, renderer-reload singleton,
 * and update-algebra facade here.
 * This file does not own product schemas, paths, transport, identity, or SQLite projection.
 * Consumers extend this facade instead of importing Yjs directly.
 * @hard-rule Build provides only the complete trusted official dependency. Native same-realm
 * execution must not receive the Host/plugin require, business callbacks or consumer code.
 * Keep the original versioned module identity; no global deletion or parallel loader/cache.
 */
import type * as Y from 'yjs';
import { createRequire } from 'node:module';
import { compileFunction } from 'node:vm';
import { setImmediate } from 'node:timers';

type YjsModule = typeof import('yjs');

interface YjsRuntimeRecord {
  readonly version: string;
  readonly module: Promise<YjsModule>;
}

const yjsRuntimeKey = Symbol.for('1ku.yjs.runtime');
let activeYjs: YjsModule | undefined;

function loadYjsDependency(): Promise<YjsModule> {
  const module = { exports: {} as unknown };
  // lib0 preallocates Errors. Start the complete dependency in a native callback,
  // so their captured stacks cannot retain the plugin's initialization caller.
  const execute = compileFunction(
    '"use strict"; try { ' +
      IKU_YJS_SOURCE +
      '\n__1kuResolve(module.exports); } catch (cause) { __1kuReject(cause); }',
    ['require', 'module', 'exports', '__1kuResolve', '__1kuReject'],
    { filename: '1KU-yjs.cjs' },
  );
  return new Promise<YjsModule>((resolve, reject) => {
    setImmediate(
      execute as (...args: unknown[]) => void,
      createRequire(process.execPath),
      module,
      module.exports,
      resolve,
      reject,
    );
  }).then((exports) => {
    if (typeof exports.Doc !== 'function' || typeof exports.applyUpdate !== 'function')
      throw new Error('YJS_RUNTIME_EXPORT_INVALID');
    return exports;
  });
}

export async function initializeYjsRuntime(version: string): Promise<void> {
  const realm = globalThis as typeof globalThis & { [key: symbol]: unknown };
  const existing = realm[yjsRuntimeKey] as YjsRuntimeRecord | undefined;
  if (existing && existing.version !== version) {
    throw new Error(`YJS_RUNTIME_VERSION_RESTART_REQUIRED:${existing.version}:${version}`);
  }
  const runtime =
    existing ??
    ({
      version,
      module: loadYjsDependency(),
    } satisfies YjsRuntimeRecord);
  realm[yjsRuntimeKey] = runtime;
  activeYjs = await runtime.module;
}

function yjs(): YjsModule {
  if (!activeYjs) throw new Error('YJS_RUNTIME_NOT_INITIALIZED');
  return activeYjs;
}

export type YjsDocument = Y.Doc;

export function createYjsDocument(clientId?: number): YjsDocument {
  const document = new (yjs().Doc)();
  if (clientId !== undefined) document.clientID = clientId;
  return document;
}

export function applyYjsUpdate(document: YjsDocument, update: Uint8Array): void {
  yjs().applyUpdate(document, update);
}

export function encodeYjsState(document: YjsDocument): Uint8Array {
  return yjs().encodeStateAsUpdate(document);
}

export function encodeYjsDelta(document: YjsDocument, stateVector: Uint8Array): Uint8Array {
  return yjs().encodeStateAsUpdate(document, stateVector);
}

export function encodeYjsStateVector(document: YjsDocument): Uint8Array {
  return yjs().encodeStateVector(document);
}

export interface YjsRawUpdateClosure {
  readonly spans: ReadonlyMap<number, readonly { readonly from: number; readonly to: number }[]>;
  readonly deleteRanges: ReadonlyMap<
    number,
    readonly { readonly from: number; readonly to: number }[]
  >;
  readonly hasSkip: boolean;
  readonly contiguous: boolean;
}

export function decodeYjsStateVector(stateVector: Uint8Array): ReadonlyMap<number, number> {
  return yjs().decodeStateVector(stateVector);
}

export function compareYjsStateVectorRelation(
  candidate: ReadonlyMap<number, number>,
  required: ReadonlyMap<number, number>,
): 'EQUAL' | 'COVERS' | 'MISSING' {
  let greater = false;
  for (const [client, clock] of required) {
    const current = candidate.get(client) ?? 0;
    if (current < clock) return 'MISSING';
    if (current > clock) greater = true;
  }
  for (const [client, clock] of candidate) {
    if (clock > (required.get(client) ?? 0)) greater = true;
  }
  return greater ? 'COVERS' : 'EQUAL';
}

export function inspectYjsRawUpdateClosure(update: Uint8Array): YjsRawUpdateClosure {
  const Y = yjs();
  const decoded = Y.decodeUpdate(update);
  const spans = new Map<number, { from: number; to: number }[]>();
  let hasSkip = false;
  for (const struct of decoded.structs) {
    hasSkip ||= struct instanceof Y.Skip;
    const list = spans.get(struct.id.client) ?? [];
    list.push({ from: struct.id.clock, to: struct.id.clock + struct.length });
    spans.set(struct.id.client, list);
  }
  let contiguous = !hasSkip;
  for (const list of spans.values()) {
    list.sort((left, right) => left.from - right.from || left.to - right.to);
    const merged: { from: number; to: number }[] = [];
    for (const span of list) {
      const previous = merged[merged.length - 1];
      if (!previous) merged.push({ ...span });
      else if (previous.to === span.from) previous.to = span.to;
      else {
        contiguous = false;
        merged.push({ ...span });
      }
    }
    list.splice(0, list.length, ...merged);
  }
  const deleteRanges = new Map<number, { from: number; to: number }[]>();
  for (const [client, ranges] of decoded.ds.clients)
    deleteRanges.set(
      client,
      ranges.map((range) => ({ from: range.clock, to: range.clock + range.len })),
    );
  return { spans, deleteRanges, hasSkip, contiguous };
}

export function yjsMap<T>(document: YjsDocument, name: string): Y.Map<T> {
  return document.getMap<T>(name);
}

export function transactYjsDocument(document: YjsDocument, operation: () => void): void {
  document.transact(operation);
}
