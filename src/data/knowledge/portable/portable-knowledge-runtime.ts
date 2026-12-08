import {
  applyYjsUpdate,
  createYjsDocument,
  encodeYjsDelta,
  encodeYjsState,
  encodeYjsStateVector,
  initializeYjsRuntime,
  yjsMap,
} from './yjs-runtime';

export interface YjsQualificationUpdates {
  readonly base: Uint8Array;
  readonly left: Uint8Array;
  readonly right: Uint8Array;
}

export interface YjsQualificationEvidence {
  readonly converged: boolean;
  readonly duplicateSafe: boolean;
  readonly coldRebuild: boolean;
  readonly invalidBytesRejected: boolean;
  readonly scalarValue: unknown;
  readonly membershipValue: unknown;
  readonly deleteUpdateValue: unknown;
}

export async function initializePortableKnowledgeRuntime(providerVersion: string): Promise<void> {
  await initializeYjsRuntime(providerVersion);
}

function snapshot(updates: readonly Uint8Array[]) {
  const document = createYjsDocument();
  for (const update of updates) applyYjsUpdate(document, update);
  return yjsMap<unknown>(document, 'fixture').toJSON();
}

export function createYjsQualificationUpdates(): YjsQualificationUpdates {
  const base = createYjsDocument(1);
  const fixture = yjsMap<unknown>(base, 'fixture');
  fixture.set('rating', 1);
  fixture.set('membership', true);
  fixture.set('deleteUpdate', 'base');
  const baseUpdate = encodeYjsState(base);

  const left = createYjsDocument(2);
  applyYjsUpdate(left, baseUpdate);
  const leftVector = encodeYjsStateVector(left);
  const leftFixture = yjsMap<unknown>(left, 'fixture');
  leftFixture.set('rating', 4);
  leftFixture.set('membership', true);
  leftFixture.set('deleteUpdate', 'updated');

  const right = createYjsDocument(3);
  applyYjsUpdate(right, baseUpdate);
  const rightVector = encodeYjsStateVector(right);
  const rightFixture = yjsMap<unknown>(right, 'fixture');
  rightFixture.set('rating', 5);
  rightFixture.delete('membership');
  rightFixture.delete('deleteUpdate');

  return {
    base: baseUpdate,
    left: encodeYjsDelta(left, leftVector),
    right: encodeYjsDelta(right, rightVector),
  };
}

export function qualifyYjsUpdates(updates: YjsQualificationUpdates): YjsQualificationEvidence {
  const ordered = [updates.base, updates.left, updates.right];
  const expected = JSON.stringify(snapshot(ordered));
  const orders = [
    ordered,
    [updates.right, updates.base, updates.left],
    [updates.left, updates.right, updates.base],
  ];
  const converged = orders.every((order) => JSON.stringify(snapshot(order)) === expected);
  const duplicateSafe =
    JSON.stringify(snapshot([...ordered, updates.left, updates.base])) === expected;
  const rebuilt = snapshot(ordered.map((bytes) => Uint8Array.from(bytes)));
  let invalidBytesRejected = false;
  try {
    snapshot([new Uint8Array([0, 1, 2, 3])]);
  } catch {
    invalidBytesRejected = true;
  }
  return {
    converged,
    duplicateSafe,
    coldRebuild: JSON.stringify(rebuilt) === expected,
    invalidBytesRejected,
    scalarValue: rebuilt.rating ?? null,
    membershipValue: rebuilt.membership ?? null,
    deleteUpdateValue: rebuilt.deleteUpdate ?? null,
  };
}
