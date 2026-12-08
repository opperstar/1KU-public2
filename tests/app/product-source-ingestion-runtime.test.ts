import { collectAcquisition } from '../helpers/product-source-acquisition';
import { createWorkspaceTaskProgressRuntime } from '@/app/wiring/workspace-task-progress-runtime';
import * as runtimeDiagnostics from '@/core/diagnostics/runtime-diagnostics';
import { runProductWorkerOperation } from '@/data/knowledge/product-worker-operation';
import { configureDatabase } from '@/platform/sqlite/connection-adapter';
import {
  ProductSourceC01Runtime,
  type ProductSourceC01Transport,
} from '@/data/knowledge/portable/product-source-c01-runtime';
import { stageCommittedC01Mutation } from '@/data/knowledge/portable/product-source-c01-runtime';
import type { DatabasePort } from '@/core/database/database-port';
import { createItemId, type ItemId } from '@/core/items/item-id';
import { createLibraryId, type LibraryId } from '@/core/knowledge/library-id';
import {
  createContentSpaceId,
  createSourceId,
  parseSourceId,
  type SourceId,
} from '@/core/knowledge/product-model';
import type {
  ProductSourceIngestionRuntime,
  ProductSourceIngestionRuntimeOptions,
  ProductSourceRegistrationRequest,
} from '@/app/wiring/product-source-ingestion-runtime';
import {
  parseRelativeLocatorKey,
  parseRelativeLocatorScopeKey,
} from '@/core/sources/relative-locator-key';
import {
  PRODUCT_WORKER_OPERATION,
  ProductWorkerBridge,
} from '@/data/knowledge/product-worker-bridge';
import {
  knowledgeSpaceMountProjectionSemanticFingerprint,
  type KnowledgeSpaceMountProjectionInput,
} from '@/data/knowledge/space-mount-projection';
import type { PortableProductSourceArtifact } from '@/core/knowledge/product-source-contract';
import {
  createProductSourceIngestionRuntime,
  type ProductSourceHostCapabilities,
  type ProductSourceExternalObservationEvent,
  type ProductSourceVaultObservationEvent,
  type ProductSourceVaultObservationSourceInput,
} from '@/app/wiring/product-source-ingestion-runtime';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
// @ts-expect-error The production Build producer is JavaScript, not a runtime API.
import { buildWatchpackArtifact } from '../../config/esbuild-watchpack.mjs';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => ({
  FileSystemAdapter: vi.fn(),
  TFile: class {
    constructor(public path: string) {}
  },
  TFolder: vi.fn(),
  normalizePath: (value: string) =>
    (value.replace(/([\\/])+/gu, '/').replace(/^\/+|\/+$/gu, '') || '/').normalize('NFC'),
  parseLinktext: (value: string) => ({ path: value.split('#')[0]!, subpath: '' }),
  debounce: (callback: (...args: unknown[]) => void) => callback,
}));

const sourceReadinessQuery = (sourceId: import('@/core/knowledge/product-model').SourceId) => ({
  scope: { kind: 'SOURCE' as const, sourceId },
  filters: [],
  sort: [
    {
      field: { kind: 'ASSET_KIND' as const, valueKind: 'TEXT' as const },
      direction: 'ASC' as const,
    },
  ],
  includeEmptyBuckets: false,
  limit: 80,
});

function productOptions<T extends DatabasePort>(database: T) {
  return { database, product: new ProductWorkerBridge(database) };
}

// Discovery requests are distinct from the same seam's final stat revalidation and content pages.
function sourceAcquisitions(acquire: {
  mock: { calls: Parameters<ProductSourceHostCapabilities['acquire']>[] };
}) {
  return acquire.mock.calls.filter(
    ([, device, , , prior]) => device.stage === 'DISCOVERY' && prior !== undefined,
  );
}

async function coverFixture(
  callback?: (itemIds: readonly import('@/core/items/item-id').ItemId[]) => void,
  onSourceConsumersChanged?: () => void,
) {
  const capability = host();
  const acquire = capability.acquire;
  capability.acquire = async function* (...args) {
    const result = await collectAcquisition(acquire(...args));
    if (result.status !== 'candidate') {
      yield result;
      return;
    }
    {
      yield {
        ...result,
        candidate: {
          ...result.candidate,
          items: result.candidate.items.map((item) => ({
            ...item,
            contentSha256: 'a'.repeat(64),
            markdown: {
              status: 'VALID' as const,
              inlineTags: [],
              entries: [
                {
                  propertyKey: 'cover',
                  value: { kind: 'Text' as const, raw: 'photo.png', value: 'photo.png' },
                },
              ],
              facts: {
                version: 1 as const,
                propertiesCoverage: 'COMPLETE' as const,
                referencesCoverage: 'COMPLETE' as const,
                references: [],
              },
            },
          })),
        },
      };
      return;
    }
  };
  const database = new FakeDatabase(),
    product = new ProductWorkerBridge(database),
    store = new MemoryPortableStore();
  const libraryId = createLibraryId();
  const runtime = await createRuntime({
    libraryId,
    portableStore: store,
    mainFixture: new MainFixture(),
    database,
    product,
    host: capability,
    observationInitiallyActive: false,
    ...(callback ? { onMetadataCoverCandidatesCommitted: callback } : {}),
    ...(onSourceConsumersChanged ? { onSourceConsumersChanged } : {}),
  });
  const sourceId = await registerMountedSource(runtime, {
    binding: { kind: 'VAULT_RELATIVE', locator: 'notes' },
    enabled: true,
  });
  await runtime.ingestSource(sourceId);
  return { database, product, runtime, libraryId, sourceId };
}

describe('Product metadata cover representation lifecycle', () => {
  it('publishes committed cover metadata without refreshing downstream media after observation stops', async () => {
    const published = vi.fn();
    const refresh = vi.fn();
    const f = await coverFixture(published, refresh);
    const entered = deferred();
    const release = deferred();
    try {
      vi.spyOn(f.product, 'readFileReferenceSourceIds').mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return [f.sourceId];
      });
      await f.runtime.setObservationActive(true);
      const work = f.runtime.ensureMetadataCoverCandidates();
      await entered.promise;
      await f.runtime.setObservationActive(false);
      release.resolve();
      await work;
      await f.runtime.dispose();
      expect(published).toHaveBeenCalledOnce();
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await f.runtime.dispose();
      await f.database.dispose();
    }
  });

  it('re-reads a stale candidate through the original work set', async () => {
    const f = await coverFixture();
    try {
      const nativeRead = f.product.readMetadataCoverCandidateInputs.bind(f.product);
      vi.spyOn(f.product, 'readMetadataCoverCandidateInputs').mockImplementationOnce(
        async (request) => {
          const snapshot = await nativeRead(request);
          return {
            ...snapshot,
            inputs: snapshot.inputs.map((input) => ({ ...input, expectedToken: 'stale-snapshot' })),
          };
        },
      );
      const commit = vi.spyOn(f.product, 'commitMetadataCoverCandidates');
      await f.runtime.setObservationActive(true);
      await f.runtime.ensureMetadataCoverCandidates();
      expect(commit).toHaveBeenCalledTimes(2);
      expect(
        (await f.product.readMetadataCoverCandidateInputs({ libraryId: f.libraryId, mode: 'SCAN' }))
          .inputs,
      ).toEqual([]);
    } finally {
      await f.runtime.dispose();
      await f.database.dispose();
    }
  });
  it('stops rather than hot-looping an unchanged stale candidate', async () => {
    const f = await coverFixture();
    try {
      await f.runtime.setObservationActive(true);
      const commit = vi
        .spyOn(f.product, 'commitMetadataCoverCandidates')
        .mockImplementation(async (input) => ({
          committedItemIds: [],
          alreadyCurrentItemIds: [],
          staleItemIds: input.entries.map((entry) => entry.itemId),
        }));
      await f.runtime.ensureMetadataCoverCandidates();
      expect(commit).toHaveBeenCalledTimes(1);
    } finally {
      await f.runtime.dispose();
      await f.database.dispose();
    }
  });
  it('processes current-page identities in the original Product lane without a global cover scan', async () => {
    const published = vi.fn();
    const f = await coverFixture(published);
    try {
      const pending = await f.product.readMetadataCoverCandidateInputs({
        libraryId: f.libraryId,
        mode: 'SCAN',
      });
      const itemId = pending.inputs[0]!.itemId;
      const before = f.database.rowsFor(f.sourceId);
      const revision = f.database.committedRevision(f.sourceId);
      const read = vi.spyOn(f.product, 'readMetadataCoverCandidateInputs');
      await f.runtime.setObservationActive(true);
      await f.runtime.ensureMetadataCoverCandidates([itemId, itemId]);
      expect(read.mock.calls[0]![0]).toEqual({
        libraryId: f.libraryId,
        mode: 'ITEMS',
        itemIds: [itemId],
      });
      expect(read.mock.calls.some(([request]) => request.mode === 'SCAN')).toBe(false);
      expect(published).toHaveBeenCalledTimes(1);
      expect(f.database.rowsFor(f.sourceId)).toEqual(before);
      expect(f.database.committedRevision(f.sourceId)).toBe(revision);
      expect(
        (await f.product.readMetadataCoverCandidateInputs({ libraryId: f.libraryId, mode: 'SCAN' }))
          .inputs,
      ).toEqual([]);
    } finally {
      await f.runtime.dispose();
      await f.database.dispose();
    }
  });

  it('keeps a new request for the same identity while its snapshot is still being read', async () => {
    const f = await coverFixture();
    const entered = deferred(),
      release = deferred();
    try {
      const itemId = (
        await f.product.readMetadataCoverCandidateInputs({ libraryId: f.libraryId, mode: 'SCAN' })
      ).inputs[0]!.itemId;
      const nativeRead = f.product.readMetadataCoverCandidateInputs.bind(f.product);
      const read = vi
        .spyOn(f.product, 'readMetadataCoverCandidateInputs')
        .mockImplementationOnce(async (request) => {
          const snapshot = await nativeRead(request);
          entered.resolve();
          await release.promise;
          return snapshot;
        });
      await f.runtime.setObservationActive(true);
      const first = f.runtime.ensureMetadataCoverCandidates([itemId]);
      await entered.promise;
      const second = f.runtime.ensureMetadataCoverCandidates([itemId]);
      release.resolve();
      await Promise.all([first, second]);
      expect(read.mock.calls.filter(([request]) => request.mode === 'ITEMS')).toHaveLength(2);
      expect(read.mock.calls.some(([request]) => request.mode === 'SCAN')).toBe(false);
    } finally {
      release.resolve();
      await f.runtime.dispose();
      await f.database.dispose();
    }
  });

  it('lets both later cover requests finish after a previous read fails', async () => {
    const f = await coverFixture();
    const firstEntered = deferred();
    const failFirst = deferred();
    const laterEntered = deferred();
    const finishLater = deferred();
    try {
      const nativeRead = f.product.readMetadataCoverCandidateInputs.bind(f.product);
      const itemId = (await nativeRead({ libraryId: f.libraryId, mode: 'SCAN' })).inputs[0]!.itemId;
      vi.spyOn(f.product, 'readMetadataCoverCandidateInputs')
        .mockImplementationOnce(async () => {
          firstEntered.resolve();
          await failFirst.promise;
          throw new Error('First cover read failed');
        })
        .mockImplementationOnce(async (request) => {
          laterEntered.resolve();
          await finishLater.promise;
          return nativeRead(request);
        });
      await f.runtime.setObservationActive(true);
      const first = expect(f.runtime.ensureMetadataCoverCandidates([itemId])).rejects.toThrow(
        'First cover read failed',
      );
      await firstEntered.promise;
      let settled = 0;
      const later = [
        f.runtime.ensureMetadataCoverCandidates([itemId]).then(() => settled++),
        f.runtime.ensureMetadataCoverCandidates([itemId]).then(() => settled++),
      ];
      failFirst.resolve();
      await first;
      await laterEntered.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(0);
      finishLater.resolve();
      await Promise.all(later);
      expect(settled).toBe(2);
    } finally {
      failFirst.resolve();
      finishLater.resolve();
      await f.runtime.dispose();
      await f.database.dispose();
    }
  });

  it('commits derived data without rewriting Main facts, even if consumer publication fails', async () => {
    const published = vi.fn(() => {
      throw new Error('TEST_CONSUMER_GONE');
    });
    const f = await coverFixture(published);
    try {
      const before = f.database.rowsFor(f.sourceId),
        revision = f.database.committedRevision(f.sourceId);
      await f.runtime.setObservationActive(true);
      await f.runtime.ensureMetadataCoverCandidates();
      expect(published).toHaveBeenCalledTimes(1);
      expect(f.database.rowsFor(f.sourceId)).toEqual(before);
      expect(f.database.committedRevision(f.sourceId)).toBe(revision);
      expect(
        (await f.product.readMetadataCoverCandidateInputs({ libraryId: f.libraryId, mode: 'SCAN' }))
          .inputs,
      ).toEqual([]);
      await f.runtime.ensureMetadataCoverCandidates();
      expect(published).toHaveBeenCalledTimes(1);
    } finally {
      await f.runtime.dispose();
      await f.database.dispose();
    }
  });

  it('keeps committed facts and durable pending on failure; only a later legitimate request resumes', async () => {
    const published = vi.fn(),
      f = await coverFixture(published);
    try {
      const before = f.database.rowsFor(f.sourceId);
      const commit = vi
        .spyOn(f.product, 'commitMetadataCoverCandidates')
        .mockRejectedValueOnce(new Error('TEST_DERIVED_WRITE_FAILED'));
      await f.runtime.setObservationActive(true);
      await expect(f.runtime.ensureMetadataCoverCandidates()).rejects.toThrow(
        'TEST_DERIVED_WRITE_FAILED',
      );
      expect(commit).toHaveBeenCalledTimes(1);
      expect(published).not.toHaveBeenCalled();
      expect(f.database.rowsFor(f.sourceId)).toEqual(before);
      expect(
        (await f.product.readMetadataCoverCandidateInputs({ libraryId: f.libraryId, mode: 'SCAN' }))
          .inputs,
      ).toHaveLength(1);
      await f.runtime.ensureMetadataCoverCandidates();
      expect(commit).toHaveBeenCalledTimes(2);
      expect(published).toHaveBeenCalledTimes(1);
    } finally {
      await f.runtime.dispose();
      await f.database.dispose();
    }
  });

  it('allows an already computed Product commit to finish after its View exits', async () => {
    const f = await coverFixture(),
      entered = deferred(),
      release = deferred();
    try {
      const nativeCommit = f.product.commitMetadataCoverCandidates.bind(f.product);
      vi.spyOn(f.product, 'commitMetadataCoverCandidates').mockImplementation(async (input) => {
        entered.resolve();
        await release.promise;
        return nativeCommit(input);
      });
      await f.runtime.setObservationActive(true);
      const work = f.runtime.ensureMetadataCoverCandidates();
      await entered.promise;
      await f.runtime.setObservationActive(false);
      release.resolve();
      await work;
      expect(
        (await f.product.readMetadataCoverCandidateInputs({ libraryId: f.libraryId, mode: 'SCAN' }))
          .inputs,
      ).toEqual([]);
    } finally {
      release.resolve();
      await f.runtime.dispose();
      await f.database.dispose();
    }
  });

  it('waits for an outstanding snapshot at Core disposal and prevents its late commit', async () => {
    const f = await coverFixture(),
      entered = deferred(),
      release = deferred();
    try {
      const nativeRead = f.product.readMetadataCoverCandidateInputs.bind(f.product);
      vi.spyOn(f.product, 'readMetadataCoverCandidateInputs').mockImplementation(async (input) => {
        const result = await nativeRead(input);
        entered.resolve();
        await release.promise;
        return result;
      });
      const commit = vi.spyOn(f.product, 'commitMetadataCoverCandidates');
      await f.runtime.setObservationActive(true);
      const work = f.runtime.ensureMetadataCoverCandidates();
      const rejected = expect(work).rejects.toThrow('PRODUCT_SOURCE_INGESTION_RUNTIME_DISPOSED');
      await entered.promise;
      let closed = false;
      const closing = f.runtime.dispose().then(() => {
        closed = true;
      });
      await Promise.resolve();
      expect(closed).toBe(false);
      release.resolve();
      await rejected;
      await closing;
      expect(commit).not.toHaveBeenCalled();
      expect(f.database.rowsFor(f.sourceId)[0]?.contentSha256).toBe('a'.repeat(64));
    } finally {
      release.resolve();
      await f.runtime.dispose();
      await f.database.dispose();
    }
  });
});

function deferred() {
  let resolvePending!: () => void;
  const promise = new Promise<void>((complete) => {
    resolvePending = complete;
  });
  return { promise, resolve: resolvePending };
}

// A DIRECTORY participates in observation only through an actual committed Space mount.
const fixtureSpaces = new WeakMap<
  ProductSourceIngestionRuntime,
  ReturnType<typeof createContentSpaceId>
>();
const fixtureProducts = new WeakMap<ProductSourceIngestionRuntime, ProductWorkerBridge>();
it('adds external LINKs through real Host admission and Main despite an unrelated missing source, without hash dedup or permanent activation', async () => {
  const { createProductSourcePlatformCapabilities } =
    await import('@/platform/obsidian/product-source-platform-capabilities');
  const { createKanbanAttachmentFiles } =
    await import('@/platform/obsidian/kanban-attachment-files');
  const { createKanbanAttachmentActions } =
    await import('@/platform/obsidian/kanban-attachment-actions');
  const root = await mkdtemp(join(tmpdir(), 'external-link-80-'));
  const vault = { adapter: { getBasePath: () => root }, getAbstractFileByPath: () => null };
  const physical = createProductSourcePlatformCapabilities(vault as never);
  const resolveRegistration = vi.fn(physical.resolveRegistration);
  const acquire = vi.fn(physical.acquire);
  const replaceRoots = vi.fn<
    ReturnType<ProductSourceHostCapabilities['createExternalObservation']>['replaceRoots']
  >(async () => {});
  const base = host();
  const database = new FakeDatabase();
  const runtime = await createRuntime({
    libraryId: createLibraryId(),
    portableStore: new MemoryPortableStore(),
    mainFixture: new MainFixture(),
    ...productOptions(database),
    host: {
      ...physical,
      resolveRegistration,
      acquire,
      createVaultObservation: base.createVaultObservation,
      createExternalObservation: () => ({ replaceRoots, dispose() {} }),
    },
  });
  try {
    const product = fixtureProducts.get(runtime)!;
    const board = await product.mutateIkuKanban({ type: 'board.create', name: 'LINKs' });
    const list = await product.mutateIkuKanban({
      type: 'list.create',
      boardId: board.id,
      name: 'Files',
    });
    const card = await product.mutateIkuKanban({
      type: 'card.create',
      listId: list.id,
      title: 'Files',
    });
    const oldPath = join(root, 'old.txt');
    await writeFile(oldPath, 'old');
    const old = await runtime.registerSource({
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: oldPath },
      enabled: false,
    });
    await rm(oldPath);
    const parentPath = join(root, 'parent');
    await mkdir(parentPath);
    const parent = await runtime.registerSource({
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: parentPath },
      enabled: false,
    });
    const beforeBinding = (await product.readDeviceSourceState()).sources[parent]!.binding;
    const childPath = join(parentPath, 'child.txt');
    await writeFile(childPath, 'child');
    resolveRegistration.mockClear();
    acquire.mockClear();
    const covered = await runtime.admitPhysicalTarget(childPath);
    expect(covered.sourceId).toBe(parent);
    expect(resolveRegistration).toHaveBeenCalledTimes(1);
    expect(sourceAcquisitions(acquire)).toHaveLength(1);
    expect(acquire.mock.calls[0]?.[3]).toMatchObject({
      kind: 'ITEM_HINTS',
      changes: [{ relativeLocatorKey: 'child.txt' }],
    });
    expect((await product.readDeviceSourceState()).sources[parent]!.binding).toEqual(beforeBinding);

    let selected: string | undefined;
    const files = createKanbanAttachmentFiles(
      { vault } as never,
      async () => {},
      () => ({ remote: { shell: {} } }) as never,
      {
        file: async () => {
          throw new Error('LINK must not hash through attachment IO');
        },
        bytes: () => '0'.repeat(64),
      },
    );
    const fingerprint = vi.spyOn(files, 'fingerprintAttachment');
    const actions = createKanbanAttachmentActions(
      product,
      files as never,
      { ...physical, pickProductFiles: async () => (selected ? [selected] : []) } as never,
      new AbortController().signal,
      runtime,
      (work) => work(),
    );
    const attachments = [];
    for (const name of [
      'a.txt',
      'b.docx',
      'c.pptx',
      'd.zip',
      'copy.txt',
      'image.png',
      'video.mp4',
    ]) {
      selected = join(root, name);
      await writeFile(selected, 'identical bytes');
      resolveRegistration.mockClear();
      const attachment = (await actions.addAttachment({ cardId: card.id, purpose: 'reference' }))!;
      expect(resolveRegistration).toHaveBeenCalledTimes(1);
      expect(attachment.localPath?.toLowerCase()).toBe(selected.toLowerCase());
      expect(attachment.itemId).toBeTruthy();
      attachments.push(attachment);
    }
    expect(new Set(attachments.map((a) => a.itemId)).size).toBe(7);
    expect(fingerprint).not.toHaveBeenCalled();
    const target = { kind: 'ITEM' as const, itemId: attachments[0]!.itemId! };
    const project = await product.mutateIkuKanban({
      type: 'project.create',
      name: 'Other project',
    });
    const board2 = await product.mutateIkuKanban({
      type: 'board.create',
      projectId: project.id,
      name: 'Shared',
    });
    const list2 = await product.mutateIkuKanban({
      type: 'list.create',
      boardId: board2.id,
      name: 'Files',
    });
    const card2 = await product.mutateIkuKanban({
      type: 'card.create',
      listId: list2.id,
      title: 'Shared',
    });
    selected = join(root, 'a.txt');
    const shared = (await actions.addAttachment({ cardId: card2.id, purpose: 'reference' }))!;
    expect(shared.itemId).toBe(target.itemId);
    const fields = {
      note: 'One shared note',
      tags: ['SharedTag', 'MediaTag'],
      custom: { rating: 5, labels: ['one'] },
    };
    const fieldEntered = deferred(),
      fieldRelease = deferred();
    const commitFields = product.commitKnowledgeMutation.bind(product);
    const fieldCommit = vi
      .spyOn(product, 'commitKnowledgeMutation')
      .mockImplementation(async (input) => {
        if (input.domainOperations.some((operation) => operation.kind === 'PATCH_FILE_FIELDS')) {
          fieldEntered.resolve();
          await fieldRelease.promise;
        }
        return commitFields(input);
      });
    try {
      const saving = runtime.writeFileFields(target, fields);
      await fieldEntered.promise;
      fields.note = 'Changed after admission';
      fields.tags.push('MustNotLeak');
      fields.custom.rating = 999;
      fieldRelease.resolve();
      await saving;
    } finally {
      fieldRelease.resolve();
      fieldCommit.mockRestore();
    }
    expect(await runtime.readFileFields(target)).toEqual({
      note: 'One shared note',
      tags: ['SharedTag', 'MediaTag'],
      custom: { rating: 5, labels: ['one'] },
    });
    expect((await runtime.readFileFields(target)).tags).toEqual(['SharedTag', 'MediaTag']);
    expect((await product.listGlobalTags()).map((tag) => tag.canonicalKey)).toEqual([
      'mediatag',
      'sharedtag',
    ]);
    for (const attachment of attachments.slice(-2)) {
      const mediaTarget = { kind: 'ITEM' as const, itemId: attachment.itemId! };
      await runtime.writeFileFields(mediaTarget, { tags: ['SharedTag'] });
      expect((await runtime.readFileFields(mediaTarget)).tags).toEqual(['SharedTag']);
    }
    expect(
      (await product.listGlobalTags()).find((tag) => tag.canonicalKey === 'sharedtag')?.fileCount,
    ).toBe(3);
    expect(
      (await product.getIkuKanbanCard(card.id))!.attachments.find((a) => a.itemId === target.itemId)
        ?.note,
    ).toBe('One shared note');
    expect((await product.getIkuKanbanCard(card2.id))!.attachments[0]?.note).toBe(
      'One shared note',
    );
    await actions.editAttachment({
      kind: 'file',
      cardId: card2.id,
      id: shared.id,
      note: 'Edited elsewhere',
    });
    expect((await runtime.readFileFields(target)).note).toBe('Edited elsewhere');
    await writeFile(selected, 'changed file content');
    const source = (await product.readItemsById([target.itemId as never]))[0]!.sourceId;
    await runtime.ingestSource(source);
    expect(await runtime.readFileFields(target)).toMatchObject({
      note: 'Edited elsewhere',
      tags: ['SharedTag', 'MediaTag'],
      custom: { rating: 5, labels: ['one'] },
    });
    const queryTaggedFile = async (tag?: string, sourceId = source) => {
      const result = await product.query({
        scope: { kind: 'SOURCE', sourceId },
        filters: tag ? [{ kind: 'TAG', tag }] : [],
        sort: [{ field: { kind: 'ASSET_KIND', valueKind: 'TEXT' }, direction: 'ASC' }],
        includeEmptyBuckets: false,
        limit: 10,
        display: { tags: true, propertyKeys: [], propertyCatalog: false },
      });
      if (result.kind !== 'ROWS') throw new Error('EXPECTED_ROWS');
      return result.rows;
    };
    expect(
      (await queryTaggedFile()).find((row) => row.reference.itemId === target.itemId)?.display
        ?.tags,
    ).toEqual(['mediatag', 'sharedtag']);
    const sharedTag = (await product.listGlobalTags()).find(
      (tag) => tag.canonicalKey === 'sharedtag',
    )!;
    await product.updateGlobalTag(sharedTag.id, { name: 'RenamedTag' });
    expect((await runtime.readFileFields(target)).tags).toEqual(['RenamedTag', 'MediaTag']);
    for (const attachment of attachments.slice(-2)) {
      const mediaTarget = { kind: 'ITEM' as const, itemId: attachment.itemId! };
      const mediaSource = (await product.readItemsById([mediaTarget.itemId as never]))[0]!.sourceId;
      await runtime.ingestSource(mediaSource);
      expect((await runtime.readFileFields(mediaTarget)).tags).toEqual(['RenamedTag']);
      expect(
        (await queryTaggedFile('RenamedTag', mediaSource)).map((row) => row.reference.itemId),
      ).toContain(mediaTarget.itemId);
    }
    expect(
      (await queryTaggedFile()).find((row) => row.reference.itemId === target.itemId)?.display
        ?.tags,
    ).toEqual(['mediatag', 'renamedtag']);
    expect((await queryTaggedFile('RenamedTag')).map((row) => row.reference.itemId)).toContain(
      target.itemId,
    );
    expect((await queryTaggedFile('SharedTag')).map((row) => row.reference.itemId)).not.toContain(
      target.itemId,
    );
    await expect(runtime.writeFileFields(target, { tags: ['Valid', '251'] })).rejects.toThrow(
      'INVALID_TAG_NAME',
    );
    expect((await runtime.readFileFields(target)).tags).toEqual(['RenamedTag', 'MediaTag']);
    expect((await product.listGlobalTags()).some((tag) => tag.canonicalKey === 'valid')).toBe(
      false,
    );
    await expect(runtime.writeFileFields(target, { filename: 'shadow.txt' })).rejects.toThrow(
      'FILE_FIELD_OWNED_BY_SOURCE',
    );
    const boards = await product.listIkuKanbanBoards();
    await runtime.createSpace('Another Space');
    expect(await product.listIkuKanbanBoards()).toEqual(boards);
    await product.mutateIkuKanban({ type: 'attachment.delete', id: shared.id });
    expect((await product.readDomainSnapshot()).sources.some((s) => s.sourceId === old)).toBe(true);
    expect(JSON.stringify(replaceRoots.mock.calls.at(-1))).toContain('a.txt');
    selected = join(root, 'a.txt');
    expect((await actions.addAttachment({ cardId: card.id, purpose: 'reference' }))?.id).toBe(
      attachments[0]!.id,
    );
    const item = (await product.readItemsById([attachments[0]!.itemId! as never]))[0]!;
    await product.mutateIkuKanban({ type: 'attachment.delete', id: attachments[0]!.id });
    await runtime.refreshSourceConsumers();
    expect((await product.readDeviceSourceState()).sources[item.sourceId]?.enabled).toBe(false);
    expect(JSON.stringify(replaceRoots.mock.calls.at(-1))).not.toContain('a.txt');
    await runtime.registerSource({
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: selected },
      enabled: true,
    });
    const independent = (await actions.addAttachment({ cardId: card.id, purpose: 'reference' }))!;
    await product.mutateIkuKanban({ type: 'attachment.delete', id: independent.id });
    expect((await product.readDeviceSourceState()).sources[item.sourceId]?.enabled).toBe(true);
    selected = undefined;
    resolveRegistration.mockClear();
    expect(await actions.addAttachment({ cardId: card.id, purpose: 'reference' })).toBeNull();
    expect(resolveRegistration).not.toHaveBeenCalled();
  } finally {
    await runtime.dispose();
    await database.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
async function registerMountedSource(
  runtime: ProductSourceIngestionRuntime,
  request: ProductSourceRegistrationRequest,
) {
  let spaceId = fixtureSpaces.get(runtime);
  if (!spaceId) {
    spaceId = await runtime.createSpace('Fixture');
    fixtureSpaces.set(runtime, spaceId);
  }
  const sourceId = await runtime.registerSource(request);
  if (
    (await fixtureProducts.get(runtime)!.readDomainSnapshot()).sources.find(
      (source) => source.sourceId === sourceId,
    )?.targetKind === 'FILE'
  )
    return sourceId;
  await runtime.addSpaceRootMount(spaceId, sourceId);
  return sourceId;
}

class MemoryPortableStore implements ProductSourceC01Transport {
  product!: ProductWorkerBridge;
  libraryId!: LibraryId;
  readonly artifacts: PortableProductSourceArtifact[] = [];
  readonly writerId = crypto.randomUUID();
  c01Witness = false;
  async readC01ActivationWitness() {
    return this.c01Witness;
  }
  async publishC01Artifact(input: {
    artifactKind: 'UPDATE' | 'FULL' | 'EPOCH_FENCE';
    artifactHash: string;
    artifactBytes: Uint8Array;
    writerId: string;
  }) {
    if (this.failNextPublish) {
      this.failNextPublish = false;
      throw new Error('TEST_PORTABLE_PUBLISH_FAILED');
    }
    if (input.artifactKind === 'EPOCH_FENCE') {
      this.c01Witness = true;
      return;
    }
    if (!this.artifacts.some((artifact) => artifact.hash === input.artifactHash))
      this.artifacts.push({
        version: 4,
        writerId: input.writerId,
        hash: input.artifactHash,
        bytes: Uint8Array.from(input.artifactBytes),
      });
  }
  failNextPublish = false;

  async readUpdateArtifacts(): Promise<readonly PortableProductSourceArtifact[]> {
    return this.artifacts.map((artifact) => ({
      ...artifact,
      bytes: Uint8Array.from(artifact.bytes),
    }));
  }

  async readLocalUpdateObservation() {
    return {
      origin: 'HOST_LOCAL' as const,
      artifacts: (await this.readUpdateArtifacts()).filter((artifact) => artifact.version < 4),
      failures: [],
    };
  }
  async observeTransportUpdateArtifacts() {
    return {
      origin: 'TRANSPORT' as const,
      artifacts: (await this.readUpdateArtifacts()).filter((artifact) => artifact.version === 4),
      failures: [],
    };
  }
}

class MainFixture {
  product!: ProductWorkerBridge;
  pendingTrashCleanup?: import('@/core/knowledge/product-source-contract').PendingTrashCleanup;
}

class FakeDatabase implements DatabasePort {
  private main: DatabaseSync | null = null;
  private readonly seeds: { sourceId: SourceId; revision: number; parent: SourceId | null }[] = [];
  failMaterializeCount = 0;
  constructor(private readonly events: string[] = []) {}
  seed(sourceId: SourceId, revision: number, parent: SourceId | null = null) {
    this.seeds.push({ sourceId, revision, parent });
  }
  seedWaveform(itemId: string, sourceRealPath: string, path: string) {
    this.main!.prepare(
      "INSERT INTO item_media(item_id, media_kind, format, cover_derivation_json) VALUES (?,'AUDIO','mp3',?)",
    ).run(
      itemId,
      JSON.stringify({
        version: 1,
        status: 'READY',
        mode: 'waveform-json',
        path,
        sourceRealPath,
        recipeVersion: 'waveform-test',
        input: { item: { sizeBytes: 1024, mtimeMs: 100 } },
      }),
    );
  }
  parentSourceId(sourceId: SourceId) {
    return (
      this.main
        ?.prepare('SELECT parent_source_id AS parent FROM sources WHERE source_id=?')
        .get(sourceId) as { parent: SourceId | null } | undefined
    )?.parent;
  }
  committedRevision(sourceId: SourceId) {
    return (
      this.main
        ?.prepare('SELECT revision FROM source_materialization WHERE source_id=?')
        .get(sourceId) as { revision: number } | undefined
    )?.revision;
  }
  rowsFor(sourceId: SourceId): readonly any[] {
    return (
      this.main
        ?.prepare(
          'SELECT item_id AS itemId, source_id AS sourceId, relative_locator_key AS relativeLocatorKey, presence, content_sha256 AS contentSha256, mtime_ms AS mtimeMs FROM items WHERE source_id=?',
        )
        .all(sourceId) ?? []
    );
  }
  mutateProjectionAfterNextRead(_snapshot: KnowledgeSpaceMountProjectionInput['snapshot']) {
    throw new Error('RETIRED_PORTABLE_PROJECTION_WRITER');
  }
  async request<T>(operation: string, payload?: unknown): Promise<T> {
    if (operation !== PRODUCT_WORKER_OPERATION)
      throw new Error('TEST_UNEXPECTED_DATABASE_OPERATION');
    const input = payload as { kind: string; payload?: any };
    if (!this.main) {
      if (input.kind === 'read-c01-runtime-state') return null as T;
      if (input.kind !== 'commit-knowledge-mutation') throw new Error('TEST_MAIN_NOT_INITIALIZED');
      this.main = new DatabaseSync(':memory:');
      configureDatabase(this.main);
      runProductWorkerOperation(this.main, {
        kind: 'initialize',
        payload: { expectedLibraryId: input.payload.libraryId, allowFresh: true },
      });
      for (const seed of this.seeds) {
        this.main
          .prepare(
            "INSERT INTO sources(source_id, target_kind, binding_kind, availability) VALUES (?, 'DIRECTORY', 'VAULT_RELATIVE', 'AVAILABLE')",
          )
          .run(seed.sourceId);
        this.main
          .prepare('INSERT INTO source_materialization(source_id, revision) VALUES (?, ?)')
          .run(seed.sourceId, seed.revision);
      }
    }
    const batches =
      input.kind === 'commit-knowledge-mutation' ? input.payload.materializationBatches : [];
    if (batches.length && this.failMaterializeCount > 0) {
      this.failMaterializeCount--;
      throw new Error('TEST_MATERIALIZE_FAILED');
    }
    if (
      input.kind === 'continuity' &&
      input.payload.mode !== 'list-revisions' &&
      input.payload.mode !== 'read-items-by-id' &&
      input.payload.mode !== 'read-content-baselines-by-id'
    )
      this.events.push('continuity:' + (this.committedRevision(input.payload.sourceId) ?? 0));
    const result = runProductWorkerOperation(this.main, input) as any;
    for (const materialization of result?.materializations ?? [])
      this.events.push('materialize:' + materialization.committedRevision);
    return result as T;
  }
  async dispose() {
    this.main?.close();
  }
}

class BlockingMaterializeDatabase extends FakeDatabase {
  private releaseMaterialize!: () => void;
  private markMaterializeStarted!: () => void;
  readonly materializeStarted = new Promise<void>((resolvePromise) => {
    this.markMaterializeStarted = resolvePromise;
  });
  private readonly materializeRelease = new Promise<void>((resolvePromise) => {
    this.releaseMaterialize = resolvePromise;
  });

  finishMaterialize() {
    this.releaseMaterialize();
  }

  override async request<T>(operation: string, payload?: unknown): Promise<T> {
    const productKind =
      operation === PRODUCT_WORKER_OPERATION && typeof payload === 'object' && payload !== null
        ? (payload as { readonly kind?: string }).kind
        : undefined;
    if (
      productKind === 'commit-knowledge-mutation' &&
      (payload as any).payload.materializationBatches.length
    ) {
      this.markMaterializeStarted();
      await this.materializeRelease;
    }
    return super.request(operation, payload);
  }
}

async function createRuntime(
  options: Parameters<typeof createProductSourceIngestionRuntime>[0] & { mainFixture: MainFixture },
) {
  (options.portableStore as MemoryPortableStore).product = options.product;
  (options.portableStore as MemoryPortableStore).libraryId = options.libraryId;
  const { mainFixture, ...runtimeOptions } = options;
  mainFixture.product = options.product;
  if (mainFixture.pendingTrashCleanup) {
    const c01 = new ProductSourceC01Runtime(
      options.libraryId,
      options.product,
      options.portableStore,
    );
    await c01.activate();
    await options.product.commitKnowledgeMutation({
      libraryId: options.libraryId,
      domainOperations: [],
      materializationBatches: [],
      c01: { mode: 'NONE' },
      devicePatch: { trash: { kind: 'PREPARE', pending: mainFixture.pendingTrashCleanup } },
    });
  }
  const runtime = await createProductSourceIngestionRuntime({
    ...runtimeOptions,
    host: new Proxy(runtimeOptions.host, {
      get(target, key, receiver) {
        if (key !== 'acquire') return Reflect.get(target, key, receiver);
        return async function* (...args: Parameters<ProductSourceHostCapabilities['acquire']>) {
          for await (const page of target.acquire(...args)) {
            if (page.status !== 'candidate' || page.candidate.stage !== undefined) {
              yield page;
              continue;
            }
            const stage = args[1].stage ?? 'CONTENT',
              intent = args[3];
            const candidate = page.candidate;
            const items = candidate.items.filter(
              (item) =>
                !intent ||
                intent.changes.some(
                  (change) =>
                    change.relativeLocatorKey === item.relativeLocatorKey &&
                    change.expectedPresence !== 'ABSENT',
                ),
            );
            const projected = {
              ...page,
              candidate: {
                ...candidate,
                stage,
                scopeResult: intent ? ('POSITIVE_ONLY' as const) : candidate.scopeResult,
                negativeAdmission: 'NONE' as const,
                items:
                  stage === 'DISCOVERY'
                    ? items.map(
                        ({
                          markdown: _markdown,
                          media: _media,
                          contentSha256: _digest,
                          contentChanged: _changed,
                          ...item
                        }) => ({
                          ...item,
                          contentRequired: true,
                          ...(args[1].reliableChanges ? { contentChanged: true } : {}),
                        }),
                      )
                    : items,
                confirmedAbsentLocatorKeys:
                  (candidate.confirmedAbsentLocatorKeys?.length
                    ? candidate.confirmedAbsentLocatorKeys
                    : undefined) ??
                  (candidate.availability === 'AVAILABLE'
                    ? (intent?.changes ?? [])
                        .filter(
                          (change) =>
                            change.expectedPresence !== 'PRESENT' &&
                            !items.some(
                              (item) => item.relativeLocatorKey === change.relativeLocatorKey,
                            ),
                        )
                        .map((change) => change.relativeLocatorKey)
                    : []),
              },
            };
            if (stage === 'DISCOVERY' && !intent && candidate.scopeResult === 'COMPLETE_SUCCESS') {
              if (projected.candidate.items.length)
                yield {
                  ...projected,
                  candidate: { ...projected.candidate, scopeResult: 'INCOMPLETE' },
                };
              yield { ...projected, candidate: { ...projected.candidate, items: [] } };
            } else yield projected;
          }
        };
      },
    }),
  });
  fixtureProducts.set(runtime, options.product);
  return runtime;
}

// Remote/admission fixtures author the current protocol through a real isolated Main, not a legacy writer.
async function applyFixtureOperations(
  store: MemoryPortableStore,
  operations: readonly import('@/core/knowledge/product-source-contract').ProductSourceDomainOperation[],
) {
  if (!store.product) {
    const database = new FakeDatabase();
    const product = new ProductWorkerBridge(database);
    const libraryId = createLibraryId();
    const c01 = new ProductSourceC01Runtime(libraryId, product, store);
    await c01.activate();
    store.product = product;
    store.libraryId = libraryId;
  }
  const state = (await store.product.readC01RuntimeState())!;
  const snapshot = await store.product.readDomainSnapshot();
  await store.product.commitKnowledgeMutation({
    libraryId: store.libraryId,
    domainOperations: operations,
    materializationBatches: [],
    c01: stageCommittedC01Mutation(state, snapshot, operations),
  });
  await new ProductSourceC01Runtime(store.libraryId, store.product, store).publishPending();
}

function locatorDepth(value: string): number {
  return value.split('/').filter(Boolean).length;
}

function host(events: string[] = []): ProductSourceHostCapabilities {
  return {
    projectItemDisplayLocation() {
      throw new Error('TEST_HOST_DISPLAY_NOT_CONFIGURED');
    },
    async resolveProductTarget() {
      throw new Error('TEST_NATIVE_TARGET_NOT_CONFIGURED');
    },
    async pickProductTarget() {
      return null;
    },
    async openProductTarget() {
      throw new Error('TEST_NATIVE_ACTION_NOT_CONFIGURED');
    },
    async resolveRegistration(input, existing) {
      return input.kind === 'VAULT_RELATIVE'
        ? {
            kind: 'VAULT_RELATIVE',
            portableVaultLocator: input.locator as any,
            devicePhysicalRoot: `/vault/${input.locator}`,
            comparisons: existing.map(({ source }) => ({
              existingSourceId: source.sourceId,
              relation:
                source.vaultLocator === input.locator ? ('SAME' as const) : ('DISTINCT' as const),
            })),
          }
        : {
            kind: 'EXTERNAL_ABSOLUTE',
            externalLocator: input.locator,
            devicePhysicalRoot: input.locator,
            comparisons: [],
          };
    },
    async resolveRuntimeRoute(devicePhysicalRoot, _kind, source) {
      devicePhysicalRoot =
        source?.bindingKind === 'EXTERNAL_ABSOLUTE'
          ? (source.externalLocator ?? devicePhysicalRoot)
          : source?.vaultLocator !== undefined
            ? `/vault/${source.vaultLocator}`
            : devicePhysicalRoot;
      if (!devicePhysicalRoot) return { kind: 'UNAVAILABLE' };
      if (devicePhysicalRoot.startsWith('/vault/')) {
        return {
          kind: 'VAULT_API',
          rootRealPath: devicePhysicalRoot,
          currentVaultLocator: devicePhysicalRoot.slice('/vault/'.length),
        };
      }
      return { kind: 'EXTERNAL_FS', rootRealPath: devicePhysicalRoot };
    },
    async *acquire(source, device) {
      if (!device.route || device.route.kind === 'UNAVAILABLE')
        throw new Error('TEST_ROUTE_REQUIRED');
      events.push('acquire');
      {
        yield {
          status: 'candidate',
          candidate: {
            source,
            availability: 'AVAILABLE',
            binding: {
              kind: source.bindingKind,
              locator: source.vaultLocator ?? source.externalLocator ?? device.route.rootRealPath,
              locatorKey:
                source.vaultLocator ?? source.externalLocator ?? device.route.rootRealPath,
              rootRealPath: device.route.rootRealPath,
            },
            scopeResult: 'COMPLETE_SUCCESS',
            negativeAdmission: 'CONFIRMED_LOCAL_ABSENCE',
            items: [
              {
                relativeLocator: 'a.md',
                relativeLocatorKey: 'a.md' as any,
                assetKind: 'MARKDOWN',
                markdown: { status: 'NONE', inlineTags: [] },
              },
            ],
          },
        };
        return;
      }
    },
    async readCommittedMarkdownSource() {
      return null;
    },
    acknowledgeRenameWitnesses() {},
    async systemTrashTarget() {},
    createVaultObservation() {
      return { async replaceSources() {}, dispose() {} };
    },
    createExternalObservation() {
      return { async replaceRoots() {}, dispose() {} };
    },
  };
}

it('serializes background cover commits and lets explicit writes pass the backlog', async () => {
  const database = new FakeDatabase();
  const runtime = await createRuntime({
    ...productOptions(database),
    libraryId: createLibraryId(),
    portableStore: new MemoryPortableStore(),
    mainFixture: new MainFixture(),
    host: host(),
  });
  const lifetime = new AbortController();
  const pendingCancel = new AbortController();
  const runningCancel = new AbortController();
  const entered = deferred();
  const release = deferred();
  const order: string[] = [];
  const commit = (label: string) => async () => {
    order.push(label);
  };
  const first = runtime.runCoverWrite(async () => {
    order.push('first started');
    entered.resolve();
    await release.promise;
    order.push('first committed');
  }, runningCancel.signal);
  try {
    await entered.promise;
    const ordinary = runtime.runCoverWrite(commit('ordinary'), lifetime.signal);
    const skipped = runtime.runCoverWrite(commit('canceled'), pendingCancel.signal);
    void skipped.catch(() => undefined);
    const explicit = runtime.runCoverWrite(commit('explicit'), lifetime.signal, true);
    pendingCancel.abort();
    runningCancel.abort();
    expect(order).toEqual(['first started']);
    release.resolve();
    await Promise.all([first, explicit, ordinary]);
    await expect(skipped).rejects.toMatchObject({ name: 'AbortError' });
    expect(order).toEqual(['first started', 'first committed', 'explicit', 'ordinary']);
  } finally {
    release.resolve();
    await runtime.dispose();
    await database.dispose();
  }
});

it('bounds CONTENT across Sources and commits each completed file without a batch barrier', async () => {
  const database = new FakeDatabase();
  const base = host();
  const started: string[] = [];
  const held = new Map<string, ReturnType<typeof deferred>>();
  const committed = vi.fn();
  let running = 0,
    maximum = 0,
    released = false;
  const runtime = await createRuntime({
    libraryId: createLibraryId(),
    portableStore: new MemoryPortableStore(),
    mainFixture: new MainFixture(),
    ...productOptions(database),
    onCommittedSource: committed,
    host: {
      ...base,
      async *acquire(...args) {
        const [source, device, , intent] = args;
        const original = await collectAcquisition(base.acquire(...args));
        if (original.status !== 'candidate') {
          yield original;
          return;
        }
        const names = intent
          ? intent.changes.map((change) => change.relativeLocatorKey)
          : Array.from({ length: 6 }, (_, index) => `${index}.md`);
        if (device.stage === 'CONTENT') {
          const key = `${source.sourceId}/${names[0]}`;
          const gate = deferred();
          held.set(key, gate);
          started.push(key);
          maximum = Math.max(maximum, ++running);
          try {
            if (!released) await gate.promise;
          } finally {
            running--;
          }
        }
        yield {
          status: 'candidate',
          candidate: {
            ...original.candidate,
            items: names.map((name) => ({
              ...original.candidate.items[0]!,
              relativeLocator: name,
              relativeLocatorKey: parseRelativeLocatorKey(name),
            })),
          },
        };
      },
    },
  });
  try {
    const sources = [];
    for (const locator of ['Left', 'Right'])
      sources.push(
        await registerMountedSource(runtime, {
          binding: { kind: 'VAULT_RELATIVE', locator },
          enabled: true,
        }),
      );
    const work = Promise.all(sources.map((sourceId) => runtime.ingestSource(sourceId)));
    await vi.waitFor(() => expect(started).toHaveLength(5));
    expect(maximum).toBe(5);
    held.get(started[2]!)!.resolve();
    await vi.waitFor(() => {
      expect(committed.mock.calls.filter(([handoff]) => handoff.stage === 'CONTENT')).toHaveLength(
        1,
      );
      expect(started).toHaveLength(6);
    });
    released = true;
    held.forEach((gate) => gate.resolve());
    expect((await work).map((result) => result.status)).toEqual(['COMMITTED', 'COMMITTED']);
    expect(new Set(started).size).toBe(12);
    expect(started).toHaveLength(12);
    expect(maximum).toBe(5);
    expect(running).toBe(0);
    expect(sources.map((sourceId) => database.rowsFor(sourceId).length)).toEqual([6, 6]);
  } finally {
    released = true;
    held.forEach((gate) => gate.resolve());
    await runtime.dispose();
    await database.dispose();
  }
});

it('discards one unchanged stale CONTENT input without stopping siblings or hot-looping', async () => {
  const database = new FakeDatabase();
  const base = host();
  const content: string[] = [];
  const runtime = await createRuntime({
    libraryId: createLibraryId(),
    portableStore: new MemoryPortableStore(),
    mainFixture: new MainFixture(),
    ...productOptions(database),
    host: {
      ...base,
      async *acquire(...args) {
        const original = await collectAcquisition(base.acquire(...args));
        if (original.status !== 'candidate') {
          yield original;
          return;
        }
        const names = args[3]
          ? args[3].changes.map((change) => change.relativeLocatorKey)
          : ['a.md', 'b.md'];
        if (args[1].stage === 'CONTENT') {
          content.push(names[0]!);
          if (names[0] === 'a.md') {
            yield { status: 'stale' };
            return;
          }
        }
        yield {
          status: 'candidate',
          candidate: {
            ...original.candidate,
            items: names.map((name) => ({
              ...original.candidate.items[0]!,
              relativeLocator: name,
              relativeLocatorKey: parseRelativeLocatorKey(name),
            })),
          },
        };
      },
    },
  });
  try {
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Stale' },
      enabled: true,
    });
    expect((await runtime.ingestSource(sourceId)).status).toBe('STALE_DISCARDED');
    expect(content.toSorted()).toEqual(['a.md', 'b.md']);
    const pending = await fixtureProducts
      .get(runtime)!
      .readSourceIngestionItems({ sourceId, pendingOnly: true });
    expect(pending.items.map((item) => item.relativeLocatorKey)).toEqual(['a.md']);
  } finally {
    await runtime.dispose();
    await database.dispose();
  }
});

it('warns for unreadable Markdown in an import while committing its readable sibling', async () => {
  const { createProductSourcePlatformCapabilities } =
    await import('@/platform/obsidian/product-source-platform-capabilities');
  const root = await mkdtemp(join(tmpdir(), '1ku-unreadable-import-'));
  const database = new FakeDatabase();
  const progress = createWorkspaceTaskProgressRuntime();
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  try {
    await writeFile(join(root, 'readable.md'), '# Readable');
    await writeFile(join(root, 'invalid.md'), new Uint8Array([0xc3, 0x28]));
    runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: {
        ...createProductSourcePlatformCapabilities({} as any),
        createExternalObservation: () => ({ async replaceRoots() {}, dispose() {} }),
        createVaultObservation: host().createVaultObservation,
      },
      beginFolderImportProgress: () => progress.begin('import'),
    });
    const space = await runtime.createSpace('Unreadable import');
    await runtime.addSpaceRootMounts(space, [{ kind: 'EXTERNAL_ABSOLUTE', locator: root }]);
    await vi.waitFor(() =>
      expect(progress.capability.getSnapshot()).toMatchObject({
        state: 'warn',
        steps: expect.arrayContaining([
          { id: 'scan', state: 'done', count: 2 },
          { id: 'content', state: 'warn', count: 1 },
        ]),
      }),
    );
  } finally {
    await runtime?.dispose();
    await database.dispose();
    progress.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('retains rebuild progress between discovery completion and the first CONTENT admission', async () => {
  const { createProductSourcePlatformCapabilities } =
    await import('@/platform/obsidian/product-source-platform-capabilities');
  const root = await mkdtemp(join(tmpdir(), '1ku-rebuild-progress-'));
  const database = new FakeDatabase();
  const progress = createWorkspaceTaskProgressRuntime();
  const pendingContentRead = deferred();
  const resumeContent = deferred();
  const capability = createProductSourcePlatformCapabilities({} as any);
  const options = {
    libraryId: createLibraryId(),
    portableStore: new MemoryPortableStore(),
    mainFixture: new MainFixture(),
    ...productOptions(database),
    observationInitiallyActive: false,
    host: {
      ...capability,
      createExternalObservation: () => ({ async replaceRoots() {}, dispose() {} }),
      createVaultObservation: host().createVaultObservation,
    },
  };
  let runtime = await createRuntime(options);
  let scan: Promise<void> | undefined;
  try {
    const space = await runtime.createSpace('Rebuild');
    await runtime.addSpaceRootMounts(space, [{ kind: 'EXTERNAL_ABSOLUTE', locator: root }]);
    await runtime.dispose();
    await writeFile(join(root, 'text.md'), '# Only text');
    runtime = await createRuntime({ ...options, rebuiltMain: true });
    expect(runtime.hasPendingRebuild?.()).toBe(true);
    const read = options.product.readSourceIngestionItems.bind(options.product);
    vi.spyOn(options.product, 'readSourceIngestionItems').mockImplementation(async (request) => {
      if (request.pendingOnly) {
        pendingContentRead.resolve();
        await resumeContent.promise;
      }
      return read(request);
    });
    await runtime.setObservationActive(true);

    const rebuild = progress.begin('rebuild');
    scan = runtime.reconcileEnabledSources(new AbortController().signal, rebuild);
    await scan;
    await pendingContentRead.promise;
    rebuild.finish();
    expect(progress.capability.getSnapshot()).toMatchObject({
      state: 'running',
      steps: expect.arrayContaining([expect.objectContaining({ id: 'scan', count: 1 })]),
    });

    progress.clear();
    const replacement = progress.begin('rebuild');
    await runtime.reconcileEnabledSources(new AbortController().signal, replacement);
    replacement.finish();
    expect(progress.capability.getSnapshot()?.state).toBe('running');

    resumeContent.resolve();
    await vi.waitFor(() =>
      expect(progress.capability.getSnapshot()).toMatchObject({
        state: 'done',
        steps: expect.arrayContaining([
          { id: 'content', state: 'done', count: 1 },
          { id: 'relations', state: 'skipped' },
          { id: 'covers', state: 'skipped' },
        ]),
      }),
    );
  } finally {
    resumeContent.resolve();
    await scan?.catch(() => undefined);
    await runtime.dispose();
    await database.dispose();
    progress.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('admits multi-page subdirectory hints while page 1 content runs, finishes scan with file count, and lets relations settle ahead of blocked geocode and covers', async () => {
  const { createProductSourcePlatformCapabilities } =
    await import('@/platform/obsidian/product-source-platform-capabilities');
  const root = await mkdtemp(join(tmpdir(), '1ku-sub-multipage-progress-'));
  const sub = join(root, 'Sub');
  await mkdir(sub, { recursive: true });
  await writeFile(join(root, 'kept.md'), '# kept');
  const database = new FakeDatabase();
  const progress = createWorkspaceTaskProgressRuntime();
  const page1ContentEntered = deferred();
  const releasePage1Content = deferred();
  const releaseGeocode = deferred();
  const releaseCovers = deferred();
  let holdDownstream = false;
  let sourceMountHintCalls = 0;
  const observedStates: string[][] = [];
  const unsubscribe = progress.capability.subscribe(() => {
    const snap = progress.capability.getSnapshot();
    if (snap) observedStates.push(snap.steps.map((step) => `${step.id}:${step.state}`));
  });
  const capability = createProductSourcePlatformCapabilities({} as any);
  const hostApi = {
    ...capability,
    createExternalObservation: () => ({ async replaceRoots() {}, dispose() {} }),
    createVaultObservation: host().createVaultObservation,
    async *sourceMountHints(
      route: Parameters<NonNullable<typeof capability.sourceMountHints>>[0],
      scope: Parameters<NonNullable<typeof capability.sourceMountHints>>[1],
      shadows: Parameters<NonNullable<typeof capability.sourceMountHints>>[2],
      signal: AbortSignal,
      onIncomplete?: (reason: 'unavailable' | 'stale') => void,
    ) {
      sourceMountHintCalls += 1;
      const collected = [];
      for await (const page of capability.sourceMountHints!(
        route,
        scope,
        shadows,
        signal,
        onIncomplete,
      ))
        collected.push(...page);
      if (collected.length >= 3) {
        yield collected.slice(0, 2);
        yield collected.slice(2);
      } else if (collected.length) {
        yield collected;
      }
    },
    async *acquire(
      source: Parameters<typeof capability.acquire>[0],
      device: Parameters<typeof capability.acquire>[1],
      shadows: Parameters<typeof capability.acquire>[2],
      intent?: Parameters<typeof capability.acquire>[3],
      prior?: Parameters<typeof capability.acquire>[4],
    ) {
      if (
        device.stage === 'CONTENT' &&
        intent?.changes.some((change) => change.relativeLocatorKey === 'Sub/a.md')
      ) {
        page1ContentEntered.resolve();
        await releasePage1Content.promise;
      }
      yield* capability.acquire(source, device, shadows, intent, prior);
    },
  };
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  try {
    const options = productOptions(database);
    runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...options,
      host: hostApi,
      beginFolderImportProgress: () => progress.begin('import'),
      onCommittedItems: async (ingestion) => {
        const p = ingestion.progress;
        if (!p || !holdDownstream) return;
        const holdCovers = p.settleCovers;
        const holdGeocode = p.settleGeocode;
        const holdAttachments = p.settleAttachments;
        // Attachments finish immediately (simulating kanban/body relations done),
        // while geocode and covers stay blocked to prove independent async check-off.
        if (ingestion.stage === 'CONTENT' && p.itemIds.size) {
          p.task.advance('relations', p.itemIds);
          holdAttachments?.('done');
        } else {
          holdAttachments?.('skipped');
        }
        await Promise.all([
          holdGeocode
            ? releaseGeocode.promise.then(() => holdGeocode('skipped'))
            : Promise.resolve(),
          holdCovers
            ? releaseCovers.promise.then(() => {
                p.task.advance('covers', p.itemIds);
                holdCovers('done');
              })
            : Promise.resolve(),
        ]);
      },
    });
    const spaceA = await runtime.createSpace('A');
    const spaceB = await runtime.createSpace('B');
    await runtime.addSpaceRootMounts(spaceA, [{ kind: 'EXTERNAL_ABSOLUTE', locator: root }]);
    await vi.waitFor(async () => {
      expect((await options.product.readDomainSnapshot()).items).toHaveLength(1);
      expect(runtime!.getActivitySnapshot().activeSourceIds).toEqual([]);
      expect(progress.capability.getSnapshot()?.state).toBe('done');
    });
    progress.clear();
    observedStates.length = 0;
    holdDownstream = true;

    await writeFile(join(sub, 'a.md'), '# A');
    await writeFile(join(sub, 'b.md'), '# B');
    await writeFile(join(sub, 'c.md'), '# C');
    await runtime.addSpaceRootMounts(spaceB, [{ kind: 'EXTERNAL_ABSOLUTE', locator: sub }]);
    await page1ContentEntered.promise;
    releasePage1Content.resolve();

    // All 3 files across both pages must be discovered & committed (Page 2 must not be dropped).
    await vi.waitFor(async () => {
      const locators = (await options.product.readDomainSnapshot()).items.map(
        (item) => item.relativeLocatorKey,
      );
      expect(locators).toEqual(expect.arrayContaining(['Sub/a.md', 'Sub/b.md', 'Sub/c.md']));
    });
    expect(sourceMountHintCalls).toBe(1);

    // While geocode and covers are STILL blocked, scan (count=3) and relations (count=3) must already be done!
    await vi.waitFor(() =>
      expect(progress.capability.getSnapshot()).toMatchObject({
        kind: 'import',
        state: 'running',
        steps: [
          { id: 'scan', state: 'done', count: 3 },
          { id: 'content', state: 'in-progress', count: 3 },
          { id: 'relations', state: 'done', count: 3 },
          { id: 'covers', state: 'in-progress' },
        ],
      }),
    );
    // Relations must NEVER have checked off while scan was still in-progress.
    expect(
      observedStates.some(
        (states) => states.includes('scan:in-progress') && states.includes('relations:done'),
      ),
    ).toBe(false);

    // Release geocode -> Step 2 checks off ahead of Step 4 covers!
    releaseGeocode.resolve();
    await vi.waitFor(() =>
      expect(progress.capability.getSnapshot()?.steps[1]).toEqual({
        id: 'content',
        state: 'done',
        count: 3,
      }),
    );
    expect(progress.capability.getSnapshot()?.steps[3]?.state).toBe('in-progress');

    // Release covers -> all 4 steps done with deduped count 3.
    releaseCovers.resolve();
    await vi.waitFor(() =>
      expect(progress.capability.getSnapshot()).toEqual({
        kind: 'import',
        state: 'done',
        steps: [
          { id: 'scan', state: 'done', count: 3 },
          { id: 'content', state: 'done', count: 3 },
          { id: 'relations', state: 'done', count: 3 },
          { id: 'covers', state: 'done', count: 3 },
        ],
      }),
    );
  } finally {
    releasePage1Content.resolve();
    releaseGeocode.resolve();
    releaseCovers.resolve();
    unsubscribe();
    await runtime?.dispose();
    await database.dispose();
    progress.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('marks folder import scan as warn when a subdirectory becomes unreadable mid-scan', async () => {
  const { createProductSourcePlatformCapabilities } =
    await import('@/platform/obsidian/product-source-platform-capabilities');
  const root = await mkdtemp(join(tmpdir(), '1ku-sub-unreadable-progress-'));
  const sub = join(root, 'Sub');
  await mkdir(sub, { recursive: true });
  await writeFile(join(root, 'kept.md'), '# kept');
  const database = new FakeDatabase();
  const progress = createWorkspaceTaskProgressRuntime();
  const capability = createProductSourcePlatformCapabilities({} as any);
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  try {
    const options = productOptions(database);
    let incompleteCalls = 0;
    runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...options,
      host: {
        ...capability,
        createExternalObservation: () => ({ async replaceRoots() {}, dispose() {} }),
        createVaultObservation: host().createVaultObservation,
        async *sourceMountHints(_route, _scope, _shadows, _signal, onIncomplete) {
          incompleteCalls += 1;
          onIncomplete?.('unavailable');
          yield* [];
        },
      },
      beginFolderImportProgress: () => progress.begin('import'),
    });
    const spaceA = await runtime.createSpace('A');
    const spaceB = await runtime.createSpace('B');
    await runtime.addSpaceRootMounts(spaceA, [{ kind: 'EXTERNAL_ABSOLUTE', locator: root }]);
    await vi.waitFor(async () => {
      expect((await options.product.readDomainSnapshot()).items).toHaveLength(1);
      expect(runtime!.getActivitySnapshot().activeSourceIds).toEqual([]);
      expect(progress.capability.getSnapshot()?.state).toBe('done');
    });
    progress.clear();

    await runtime.addSpaceRootMounts(spaceB, [{ kind: 'EXTERNAL_ABSOLUTE', locator: sub }]);
    await vi.waitFor(() =>
      expect(progress.capability.getSnapshot()).toMatchObject({
        kind: 'import',
        state: 'warn',
        steps: expect.arrayContaining([{ id: 'scan', state: 'warn' }]),
      }),
    );
    expect(incompleteCalls).toBe(1);
  } finally {
    await runtime?.dispose();
    await database.dispose();
    progress.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['complete', 'stale', 'incomplete'] as const)(
  'keeps scan and content progress when discovery races watcher sync (%s)',
  async (firstScan) => {
    const { createProductSourcePlatformCapabilities } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    const root = await mkdtemp(join(tmpdir(), '1ku-mount-query-start-'));
    const database = new FakeDatabase();
    const progress = createWorkspaceTaskProgressRuntime();
    const finishObservation = deferred();
    const firstContent = deferred();
    const finishFirstContent = deferred();
    const catchUpRead = deferred();
    let resumingObservation = false;
    let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
    let query: Promise<void> | undefined;
    let enumerations = 0;
    const observed = new Set<string>();
    try {
      const files = firstScan === 'complete' ? 129 : 3;
      await Promise.all(
        Array.from({ length: files }, (_, index) => writeFile(join(root, `${index}.md`), '# File')),
      );
      const options = productOptions(database);
      const listRevisions = options.product.listCommittedRevisions.bind(options.product);
      vi.spyOn(options.product, 'listCommittedRevisions').mockImplementation(async (...args) => {
        const revisions = await listRevisions(...args);
        if (resumingObservation) catchUpRead.resolve();
        return revisions;
      });
      const capability = createProductSourcePlatformCapabilities({} as any);
      runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        ...options,
        host: {
          ...capability,
          createVaultObservation: host().createVaultObservation,
          createExternalObservation: () => ({
            async replaceRoots(roots) {
              if ([...roots].length) await finishObservation.promise;
            },
            dispose() {},
          }),
          async *acquire(...args) {
            const [source, device, shadows, intent, prior] = args;
            const discovery = device.discovery;
            if (firstScan === 'incomplete' && device.stage === 'CONTENT' && enumerations === 1) {
              firstContent.resolve();
              await finishFirstContent.promise;
            }
            if (discovery?.kind === 'ENUMERATE_NEW' && ++enumerations === 1) {
              if (firstScan === 'stale') {
                yield { status: 'stale' };
                return;
              }
              if (firstScan === 'incomplete') {
                const { onEnumeratedPage, ...scanInput } = discovery;
                for await (const page of capability.acquire(
                  source,
                  { ...device, discovery: scanInput },
                  shadows,
                  intent,
                  prior,
                )) {
                  if (page.status !== 'candidate') {
                    yield page;
                    continue;
                  }
                  const candidate = page.candidate;
                  if (candidate.scopeResult === 'COMPLETE_SUCCESS') {
                    yield { ...page, candidate: { ...candidate, scopeResult: 'INCOMPLETE' } };
                  } else {
                    const items = candidate.items.slice(0, 1);
                    onEnumeratedPage?.(items);
                    yield { ...page, candidate: { ...candidate, items } };
                  }
                }
                return;
              }
            }
            yield* capability.acquire(...args);
          },
        },
        beginFolderImportProgress: () => progress.begin('import'),
        onSpaceUiSnapshotCommitted(change) {
          if (!change?.domainOperationKinds?.includes('ADD_SPACE_ROOT_MOUNT')) return;
          query = options.product
            .readDomainSnapshot('MOUNT_TOPOLOGY')
            .then(({ sources }) =>
              runtime!.ensureQuerySourceReady(sourceReadinessQuery(sources[0]!.sourceId)),
            );
          void query.catch(() => undefined);
        },
        onCommittedItems(ingestion) {
          if (ingestion.stage !== 'CONTENT' || ingestion.referencesOnly) return;
          for (const itemId of ingestion.progress?.itemIds ?? []) observed.add(itemId);
        },
      });
      const space = await runtime.createSpace('Mount notification');
      await runtime.addSpaceRootMounts(space, [{ kind: 'EXTERNAL_ABSOLUTE', locator: root }]);
      if (firstScan === 'complete') {
        await query;
      } else {
        if (firstScan === 'stale') {
          await query?.catch(() => undefined);
          await vi.waitFor(() =>
            expect(runtime!.getActivitySnapshot().activeSourceIds).toEqual([]),
          );
        } else await firstContent.promise;
        resumingObservation = true;
        finishObservation.resolve();
        if (firstScan === 'incomplete') {
          await catchUpRead.promise;
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(enumerations).toBe(1);
          finishFirstContent.resolve();
        }
      }
      await vi.waitFor(() => expect(observed.size).toBe(files), { timeout: 25_000 });
      expect(progress.capability.getSnapshot()?.steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'scan', count: files }),
          expect.objectContaining({ id: 'content', count: files }),
        ]),
      );
      finishObservation.resolve();
      await vi.waitFor(() => expect(progress.capability.getSnapshot()?.state).toBe('done'));
      expect(enumerations).toBe(firstScan === 'complete' ? 1 : 2);
    } finally {
      finishObservation.resolve();
      finishFirstContent.resolve();
      await query?.catch(() => undefined);
      await runtime?.dispose();
      await database.dispose();
      progress.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
  35_000,
);

it('keeps the committed mount and releases progress when observation stops during notification', async () => {
  const { createProductSourcePlatformCapabilities } =
    await import('@/platform/obsidian/product-source-platform-capabilities');
  const root = await mkdtemp(join(tmpdir(), '1ku-cancel-mount-notification-'));
  const database = new FakeDatabase();
  const progress = createWorkspaceTaskProgressRuntime();
  const options = productOptions(database);
  const capability = createProductSourcePlatformCapabilities({} as any);
  let stopped: Promise<void> | undefined;
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  try {
    await writeFile(join(root, 'note.md'), '# Note');
    runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...options,
      host: {
        ...capability,
        createVaultObservation: host().createVaultObservation,
        createExternalObservation: () => ({ async replaceRoots() {}, dispose() {} }),
      },
      beginFolderImportProgress: () => progress.begin('import'),
      onSpaceUiSnapshotCommitted(change) {
        if (change?.domainOperationKinds?.includes('ADD_SPACE_ROOT_MOUNT'))
          stopped = runtime!.setObservationActive(false);
      },
    });
    const spaceId = await runtime.createSpace('Cancelled observation mount');
    const [mount] = await runtime.addSpaceRootMounts(spaceId, [
      { kind: 'EXTERNAL_ABSOLUTE', locator: root },
    ]);
    expect(stopped).toBeDefined();
    await stopped;
    expect((await options.product.readDomainSnapshot('MOUNT_TOPOLOGY')).sources).toEqual([
      expect.objectContaining({ sourceId: mount!.sourceId }),
    ]);
    expect(progress.capability.getSnapshot()?.steps[0]).toEqual({ id: 'scan', state: 'skipped' });

    progress.clear();
    await runtime.setObservationActive(true);
    expect(await runtime.ingestSource(mount!.sourceId)).toMatchObject({ status: 'COMMITTED' });
    expect(progress.capability.getSnapshot()).toBeNull();
  } finally {
    await runtime?.dispose();
    await database.dispose();
    progress.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('counts all in-scope scanned files before known-file filtering, excludes hidden files, and stays silent on redundant mounts', async () => {
  const { createProductSourcePlatformCapabilities } =
    await import('@/platform/obsidian/product-source-platform-capabilities');
  const root = await mkdtemp(join(tmpdir(), '1ku-immich-scan-count-'));
  const sub = join(root, 'Sub');
  const hiddenDir = join(sub, '.secret');
  await mkdir(hiddenDir, { recursive: true });
  await writeFile(join(root, 'root.md'), '# root');
  await writeFile(join(sub, 'already1.md'), '# already 1');
  await writeFile(join(sub, 'already2.md'), '# already 2');
  await writeFile(join(sub, '.hidden.md'), '# hidden');
  await writeFile(join(hiddenDir, 'dot.md'), '# hidden dir');
  const database = new FakeDatabase();
  const progress = createWorkspaceTaskProgressRuntime();
  const capability = createProductSourcePlatformCapabilities({} as any);
  let mountHintsCompleted = 0;
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  try {
    const options = productOptions(database);
    runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...options,
      host: {
        ...capability,
        createExternalObservation: () => ({ async replaceRoots() {}, dispose() {} }),
        createVaultObservation: host().createVaultObservation,
        async *sourceMountHints(route, scope, shadows, signal, onIncomplete) {
          try {
            const collected = [];
            for await (const page of capability.sourceMountHints!(
              route,
              scope,
              shadows,
              signal,
              onIncomplete,
            ))
              collected.push(...page);
            // Yield already-known files on page 1 and newly added files on page 2 to verify buffered flush.
            const knownFirst = collected.filter((change) =>
              change.relativeLocatorKey.includes('already'),
            );
            const rest = collected.filter(
              (change) => !change.relativeLocatorKey.includes('already'),
            );
            if (knownFirst.length) yield knownFirst;
            if (rest.length) yield rest;
          } finally {
            mountHintsCompleted += 1;
          }
        },
      },
      beginFolderImportProgress: () => progress.begin('import'),
    });
    const spaceA = await runtime.createSpace('A');
    const spaceB = await runtime.createSpace('B');
    const spaceC = await runtime.createSpace('C');

    // Initial full mount: 3 non-hidden files (root.md, Sub/already1.md, Sub/already2.md); hidden files excluded.
    await runtime.addSpaceRootMounts(spaceA, [{ kind: 'EXTERNAL_ABSOLUTE', locator: root }]);
    await vi.waitFor(() =>
      expect(progress.capability.getSnapshot()).toMatchObject({
        kind: 'import',
        state: 'done',
        steps: expect.arrayContaining([
          { id: 'scan', state: 'done', count: 3 },
          { id: 'content', state: 'done', count: 3 },
        ]),
      }),
    );
    progress.clear();

    // Redundant subdirectory mount with 0 new files must stay strictly silent.
    await runtime.addSpaceRootMounts(spaceB, [{ kind: 'EXTERNAL_ABSOLUTE', locator: sub }]);
    await vi.waitFor(() => expect(mountHintsCompleted).toBe(1));
    await Promise.resolve();
    expect(progress.capability.getSnapshot()).toBeNull();

    // Add 2 new files + 1 hidden file; mount Sub in spaceC:
    // Step 1 scans 4 in-scope files (2 already-known + 2 new, excluding hidden), Step 2 processes only the 2 new files.
    await writeFile(join(sub, 'new1.md'), '# new 1');
    await writeFile(join(sub, 'new2.md'), '# new 2');
    await writeFile(join(sub, '.ignored.md'), '# ignored');
    await runtime.addSpaceRootMounts(spaceC, [{ kind: 'EXTERNAL_ABSOLUTE', locator: sub }]);
    await vi.waitFor(() =>
      expect(progress.capability.getSnapshot()).toMatchObject({
        kind: 'import',
        state: 'done',
        steps: [
          { id: 'scan', state: 'done', count: 4 },
          { id: 'content', state: 'done', count: 2 },
          { id: 'relations', state: 'skipped' },
          { id: 'covers', state: 'skipped' },
        ],
      }),
    );
  } finally {
    await runtime?.dispose();
    await database.dispose();
    progress.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { name: 'whole source', scope: '', nextScope: null, firstCount: 2, finalCount: 4 },
  { name: 'filtered scope', scope: 'Subset', nextScope: null, finalCount: 1 },
  { name: 'overlapping observers', scope: '', nextScope: '', firstCount: 2, finalCount: 4 },
  { name: 'disjoint observers', scope: 'Subset', nextScope: 'Other', finalCount: 2 },
  {
    name: 'unreadable file outside the scope',
    scope: 'Subset',
    nextScope: null,
    finalCount: 1,
    invalid: true,
  },
  {
    name: 'unreadable file in the second scope',
    scope: 'Subset',
    nextScope: 'Other',
    finalCount: 2,
    invalid: true,
  },
  {
    name: 'indexed link to the observed file',
    scope: 'Subset',
    nextScope: null,
    finalCount: 1,
    observedLink: 'indexed',
  },
  {
    name: 'explicit link to the observed file',
    scope: 'Subset',
    nextScope: null,
    finalCount: 1,
    observedLink: 'explicit',
  },
])(
  'reports only eligible pages for late mounts ($name)',
  async ({ scope, nextScope, firstCount, finalCount, invalid, observedLink }) => {
    const { createProductSourcePlatformCapabilities } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    const root = await mkdtemp(join(tmpdir(), '1ku-late-mount-'));
    const database = new FakeDatabase();
    const progress = createWorkspaceTaskProgressRuntime();
    const firstPage = deferred();
    const nextPage = deferred();
    let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
    let scan: Promise<unknown> | undefined;
    let enumerateCalls = 0;
    let resolveLateLinks = false;
    const options = productOptions(database);
    const capability = createProductSourcePlatformCapabilities({} as any);
    try {
      await mkdir(join(root, 'Subset'));
      await mkdir(join(root, 'Other'));
      await writeFile(join(root, 'outside.md'), '# Outside');
      await writeFile(join(root, 'Subset', 'first.md'), '# First');
      const insideFile = observedLink ? 'inside-second.md' : 'second.md';
      const outsideFile = observedLink ? 'outside-second.md' : 'second.md';
      await writeFile(join(root, 'Subset', insideFile), '# Second');
      await writeFile(
        join(root, 'Other', outsideFile),
        invalid ? Buffer.from([0xc3, 0x28]) : '# Other',
      );
      if (observedLink) {
        await writeFile(
          join(root, 'inside-owner.md'),
          observedLink === 'indexed' ? `[[${insideFile}]]` : `[inside](./Subset/${insideFile})`,
        );
        await writeFile(
          join(root, 'outside-owner.md'),
          observedLink === 'explicit' ? `[[${outsideFile}]]` : `[outside](./Other/${outsideFile})`,
        );
      }
      runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        ...options,
        host: {
          ...capability,
          createExternalObservation: () => ({ async replaceRoots() {}, dispose() {} }),
          createVaultObservation: host().createVaultObservation,
          resolveBodyAttachment: (...args) =>
            !observedLink || resolveLateLinks
              ? capability.resolveBodyAttachment!(...args)
              : Promise.resolve(null),
          async *acquire(source, device, shadows, intent, prior) {
            const { discovery } = device;
            if (discovery?.kind !== 'ENUMERATE_NEW') {
              yield* capability.acquire(source, device, shadows, intent, prior);
              return;
            }
            enumerateCalls++;
            const { onEnumeratedPage, ...scanInput } = discovery;
            for await (const page of capability.acquire(
              source,
              { ...device, discovery: scanInput },
              shadows,
              intent,
              prior,
            )) {
              if (page.status !== 'candidate' || page.candidate.items.length === 0) {
                yield page;
                continue;
              }
              const before = page.candidate.items.filter(
                (item) => !item.relativeLocatorKey.endsWith('second.md'),
              );
              const after = page.candidate.items.filter((item) =>
                item.relativeLocatorKey.endsWith('second.md'),
              );
              onEnumeratedPage?.(before);
              yield { ...page, candidate: { ...page.candidate, items: before } };
              firstPage.resolve();
              await nextPage.promise;
              onEnumeratedPage?.(after);
              yield { ...page, candidate: { ...page.candidate, items: after } };
            }
          },
        },
        beginFolderImportProgress: () => progress.begin('import'),
      });
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: root },
        enabled: true,
      });
      const targetSpace = await runtime.createSpace('Late mount');
      const secondSpace = await runtime.createSpace('Additional late mount');
      scan = runtime.ingestSource(sourceId);
      await firstPage.promise;
      expect(progress.capability.getSnapshot()).toBeNull();
      const owners = new Map<string, ItemId>();
      if (observedLink) {
        await vi.waitFor(async () => {
          const { items } = await options.product.readSourceIngestionItems({
            sourceId,
            locators: ['inside-owner.md', 'outside-owner.md'].map(parseRelativeLocatorKey),
          });
          expect(items).toHaveLength(2);
          for (const item of items) {
            expect(await options.product.readBodyReferences(item.itemId)).toMatchObject([
              { targetItemId: null },
            ]);
            owners.set(item.relativeLocatorKey, item.itemId);
          }
        });
      }
      const [target] = await runtime.addSpaceRootMounts(targetSpace, [
        { kind: 'EXTERNAL_ABSOLUTE', locator: join(root, scope) },
      ]);
      expect(target?.sourceId).toBe(sourceId);
      await vi.waitFor(() => {
        const step = progress.capability.getSnapshot()?.steps[0];
        expect(step?.state).toBe('in-progress');
        expect(step?.count).toBe(firstCount);
      });
      if (nextScope !== null) {
        const [other] = await runtime.addSpaceRootMounts(secondSpace, [
          { kind: 'EXTERNAL_ABSOLUTE', locator: join(root, nextScope) },
        ]);
        expect(other?.sourceId).toBe(sourceId);
        expect(progress.capability.getSnapshot()?.steps[0]?.count).toBe(firstCount);
      }
      resolveLateLinks = true;
      nextPage.resolve();
      await scan;
      const outcome = invalid && nextScope === 'Other' ? 'warn' : 'done';
      await vi.waitFor(() =>
        expect(progress.capability.getSnapshot()).toMatchObject({
          state: outcome,
          steps: expect.arrayContaining([{ id: 'scan', state: 'done', count: finalCount }]),
        }),
      );
      if (invalid) expect(progress.capability.getSnapshot()?.steps[1]?.state).toBe(outcome);
      if (observedLink) {
        const { items } = await options.product.readSourceIngestionItems({
          sourceId,
          locators: [`Subset/${insideFile}`, `Other/${outsideFile}`].map(parseRelativeLocatorKey),
        });
        const ids = new Map(items.map((item) => [item.relativeLocatorKey, item.itemId]));
        const inside = ids.get(parseRelativeLocatorKey(`Subset/${insideFile}`));
        const outside = ids.get(parseRelativeLocatorKey(`Other/${outsideFile}`));
        expect(inside).toBeTypeOf('string');
        expect(outside).toBeTypeOf('string');
        await expect(
          options.product.readBodyReferences(owners.get('inside-owner.md')!),
        ).resolves.toMatchObject([{ targetItemId: inside }]);
        await expect(
          options.product.readBodyReferences(owners.get('outside-owner.md')!),
        ).resolves.toMatchObject([{ targetItemId: outside }]);
        expect(progress.capability.getSnapshot()?.steps[2]).toEqual({
          id: 'relations',
          state: 'done',
          count: 1,
        });
      }
      expect(enumerateCalls).toBe(1);
    } finally {
      nextPage.resolve();
      await scan?.catch(() => undefined);
      await runtime?.dispose();
      await database.dispose();
      progress.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('excludes hidden paths and Space-excluded subfolders from rebuild scan and content counts', async () => {
  const { createProductSourcePlatformCapabilities } =
    await import('@/platform/obsidian/product-source-platform-capabilities');
  const root = await mkdtemp(join(tmpdir(), '1ku-rebuild-exclusions-progress-'));
  const excludedDir = join(root, 'Excluded');
  const hiddenDir = join(root, '.hidden');
  await mkdir(excludedDir, { recursive: true });
  await mkdir(hiddenDir, { recursive: true });
  await writeFile(join(root, 'kept.md'), '# kept');
  await writeFile(join(excludedDir, 'skip.md'), '# excluded subfolder');
  await writeFile(join(hiddenDir, 'dot.md'), '# hidden');
  const database = new FakeDatabase();
  const progress = createWorkspaceTaskProgressRuntime();
  const capability = createProductSourcePlatformCapabilities({} as any);
  const options = {
    libraryId: createLibraryId(),
    portableStore: new MemoryPortableStore(),
    mainFixture: new MainFixture(),
    ...productOptions(database),
    observationInitiallyActive: false,
    host: {
      ...capability,
      createExternalObservation: () => ({ async replaceRoots() {}, dispose() {} }),
      createVaultObservation: host().createVaultObservation,
    },
  };
  let runtime = await createRuntime(options);
  try {
    const space = await runtime.createSpace('RebuildExclusions');
    const [mounted] = await runtime.addSpaceRootMounts(space, [
      { kind: 'EXTERNAL_ABSOLUTE', locator: root },
    ]);
    await runtime.addSpaceMountExclusion(space, mounted!.sourceId, '', 'Excluded');
    await runtime.dispose();

    runtime = await createRuntime({ ...options, rebuiltMain: true });
    await runtime.setObservationActive(true);
    const rebuild = progress.begin('rebuild');
    rebuild.start('prepare')('done');
    const releaseScan = rebuild.holdFeed('scan');
    const settleScan = rebuild.start('scan');
    await runtime.reconcileEnabledSources(new AbortController().signal, rebuild);
    settleScan('done');
    releaseScan();
    rebuild.finish();

    await vi.waitFor(() =>
      expect(progress.capability.getSnapshot()).toMatchObject({
        kind: 'rebuild',
        state: 'done',
        steps: [
          { id: 'prepare', state: 'done' },
          { id: 'scan', state: 'done', count: 1 },
          { id: 'content', state: 'done', count: 1 },
          { id: 'relations', state: 'skipped' },
          { id: 'covers', state: 'skipped' },
        ],
      }),
    );
  } finally {
    await runtime.dispose();
    await database.dispose();
    progress.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('keeps full-source scan open when a same-source ITEM_HINTS sub-request finishes before page 2', async () => {
  const { createProductSourcePlatformCapabilities } =
    await import('@/platform/obsidian/product-source-platform-capabilities');
  const root = await mkdtemp(join(tmpdir(), '1ku-subrequest-scan-order-'));
  const realRoot = await realpath(root);
  await writeFile(join(root, 'a.md'), '# A');
  await writeFile(join(root, 'b.md'), '# B');
  const database = new FakeDatabase();
  const progress = createWorkspaceTaskProgressRuntime();
  const capability = createProductSourcePlatformCapabilities({} as any);
  const page2Blocked = deferred();
  const releasePage2 = deferred();
  let externalEvents:
    | Parameters<ProductSourceHostCapabilities['createExternalObservation']>[0]
    | undefined;
  let subRequestDone = false;
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  try {
    const options = productOptions(database);
    runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...options,
      beginFolderImportProgress: () => progress.begin('import'),
      host: {
        ...capability,
        createExternalObservation: (callback) => {
          externalEvents = callback;
          return { async replaceRoots() {}, dispose() {} };
        },
        createVaultObservation: host().createVaultObservation,
        async *acquire(source, device, shadows, intent, prior) {
          if (device.stage === 'DISCOVERY' && !intent) {
            const pages = [];
            for await (const outcome of capability.acquire(
              source,
              device,
              shadows,
              intent,
              prior,
            )) {
              pages.push(outcome);
            }
            const firstData = pages.find(
              (entry) => entry.status === 'candidate' && entry.candidate.items.length > 0,
            );
            const terminalPage = pages.find(
              (entry) =>
                entry.status === 'candidate' && entry.candidate.scopeResult === 'COMPLETE_SUCCESS',
            );
            if (
              firstData &&
              firstData.status === 'candidate' &&
              firstData.candidate.items.length >= 2
            ) {
              const [firstItem, ...restItems] = firstData.candidate.items;
              // Enqueue a same-source ITEM_HINTS sub-request so drainPriorityTargets runs it
              // right after page 1 commits, before page 2 is pulled.
              void externalEvents?.({
                kind: 'EXACT',
                root: realRoot,
                changedLocatorKeys: [parseRelativeLocatorKey('a.md')],
                removedLocatorKeys: [],
              });
              yield {
                status: 'candidate',
                candidate: { ...firstData.candidate, items: [firstItem!] },
              };
              page2Blocked.resolve();
              await releasePage2.promise;
              yield {
                status: 'candidate',
                candidate: { ...firstData.candidate, items: restItems },
              };
              if (terminalPage) yield terminalPage;
              return;
            }
            for (const entry of pages) yield entry;
            return;
          }
          if (device.stage === 'DISCOVERY' && intent?.kind === 'ITEM_HINTS') {
            for await (const outcome of capability.acquire(source, device, shadows, intent, prior))
              yield outcome;
            subRequestDone = true;
            return;
          }
          yield* capability.acquire(source, device, shadows, intent, prior);
        },
      },
    });
    const space = await runtime.createSpace('SubReqOrder');
    await runtime.addSpaceRootMounts(space, [{ kind: 'EXTERNAL_ABSOLUTE', locator: root }]);
    await page2Blocked.promise;

    // By the time page 2 is pulled, drainPriorityTargets has already completed the ITEM_HINTS sub-request;
    // full-source scan MUST stay in-progress until page 2 finishes!
    expect(subRequestDone).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(progress.capability.getSnapshot()?.steps[0]?.state).toBe('in-progress');

    releasePage2.resolve();
    await vi.waitFor(() =>
      expect(progress.capability.getSnapshot()).toMatchObject({
        kind: 'import',
        state: 'done',
        steps: expect.arrayContaining([
          { id: 'scan', state: 'done', count: 2 },
          { id: 'content', state: 'done', count: 2 },
        ]),
      }),
    );
  } finally {
    releasePage2.resolve();
    await runtime?.dispose();
    await database.dispose();
    progress.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('marks folder import scan as warn when discovery is STALE_DISCARDED before commit', async () => {
  const { createProductSourcePlatformCapabilities } =
    await import('@/platform/obsidian/product-source-platform-capabilities');
  const root = await mkdtemp(join(tmpdir(), '1ku-stale-discarded-scan-'));
  await writeFile(join(root, 'changed.md'), '# initial');
  const database = new FakeDatabase();
  const progress = createWorkspaceTaskProgressRuntime();
  const capability = createProductSourcePlatformCapabilities({} as any);
  let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
  try {
    const options = productOptions(database);
    runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...options,
      beginFolderImportProgress: () => progress.begin('import'),
      host: {
        ...capability,
        createExternalObservation: () => ({ async replaceRoots() {}, dispose() {} }),
        createVaultObservation: host().createVaultObservation,
        async *acquire(source, device, shadows, intent, prior) {
          if (device.stage === 'DISCOVERY' && !intent) {
            // Simulate a file/directory mutation right after enumeration before commit -> STALE_DISCARDED.
            if (device.discovery?.kind === 'ENUMERATE_NEW') {
              device.discovery.onEnumeratedPage?.([
                { relativeLocatorKey: parseRelativeLocatorKey('changed.md') },
              ]);
            }
            yield { status: 'stale' };
            return;
          }
          yield* capability.acquire(source, device, shadows, intent, prior);
        },
      },
    });
    const space = await runtime.createSpace('StaleScan');
    await runtime.addSpaceRootMounts(space, [{ kind: 'EXTERNAL_ABSOLUTE', locator: root }]);

    await vi.waitFor(() =>
      expect(progress.capability.getSnapshot()).toMatchObject({
        kind: 'import',
        state: 'warn',
        steps: expect.arrayContaining([{ id: 'scan', state: 'warn', count: 1 }]),
      }),
    );
  } finally {
    await runtime?.dispose();
    await database.dispose();
    progress.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it('shares an already running pending Item with exact demand instead of rediscovering it', async () => {
  const database = new FakeDatabase();
  const base = host();
  const entered = deferred(),
    release = deferred();
  let physical = 0;
  const runtime = await createRuntime({
    libraryId: createLibraryId(),
    portableStore: new MemoryPortableStore(),
    mainFixture: new MainFixture(),
    ...productOptions(database),
    host: {
      ...base,
      async *acquire(...args) {
        if (args[1].stage === 'CONTENT') {
          physical++;
          entered.resolve();
          await release.promise;
        }
        yield* base.acquire(...args);
      },
    },
  });
  try {
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Shared' },
      enabled: true,
    });
    const bulk = runtime.ingestSource(sourceId);
    await entered.promise;
    const reads = vi.spyOn(fixtureProducts.get(runtime)!, 'readSourceIngestionContext');
    const exact = runtime.refreshItems([database.rowsFor(sourceId)[0]!.itemId]);
    await vi.waitFor(() =>
      expect(
        reads.mock.calls.filter(([input]) => input.locators?.includes('a.md')).length,
      ).toBeGreaterThanOrEqual(2),
    );
    release.resolve();
    await exact;
    expect((await bulk).status).toBe('COMMITTED');
    expect(physical).toBe(1);
  } finally {
    release.resolve();
    await runtime.dispose();
    await database.dispose();
  }
});

it('shares a pending Item even when the same exact request also refreshes an already completed sibling', async () => {
  const database = new FakeDatabase();
  const base = host();
  const gates = new Map(['a.md', 'b.md'].map((name) => [name, deferred()]));
  const physical = new Map<string, number>();
  const runtime = await createRuntime({
    libraryId: createLibraryId(),
    portableStore: new MemoryPortableStore(),
    mainFixture: new MainFixture(),
    ...productOptions(database),
    host: {
      ...base,
      async *acquire(...args) {
        const outcome = await collectAcquisition(base.acquire(...args));
        if (outcome.status !== 'candidate') {
          yield outcome;
          return;
        }
        const names = args[3]
          ? args[3].changes.map((change) => change.relativeLocatorKey)
          : ['a.md', 'b.md'];
        if (args[1].stage === 'CONTENT') {
          const name = names[0]!;
          physical.set(name, (physical.get(name) ?? 0) + 1);
          await gates.get(name)!.promise;
        }
        yield {
          ...outcome,
          candidate: {
            ...outcome.candidate,
            items: names.map((name) => ({
              ...outcome.candidate.items[0]!,
              relativeLocator: name,
              relativeLocatorKey: parseRelativeLocatorKey(name),
            })),
          },
        };
      },
    },
  });
  try {
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Mixed' },
      enabled: true,
    });
    const bulk = runtime.ingestSource(sourceId);
    await vi.waitFor(() => expect(physical.size).toBe(2));
    gates.get('a.md')!.resolve();
    const product = fixtureProducts.get(runtime)!;
    await vi.waitFor(async () =>
      expect(
        (await product.readSourceIngestionItems({ sourceId, pendingOnly: true })).items.map(
          (item) => item.relativeLocatorKey,
        ),
      ).toEqual(['b.md']),
    );
    const reads = vi.spyOn(product, 'readSourceIngestionContext');
    const rows = database.rowsFor(sourceId);
    const exact = runtime.refreshItems(
      ['a.md', 'b.md'].map((name) => rows.find((row) => row.relativeLocatorKey === name)!.itemId),
    );
    await vi.waitFor(() =>
      expect(
        reads.mock.calls.filter(([input]) => input.locators?.includes('b.md')).length,
      ).toBeGreaterThanOrEqual(2),
    );
    gates.get('b.md')!.resolve();
    await exact;
    expect((await bulk).status).toBe('COMMITTED');
    expect(physical.get('a.md')).toBe(2);
    expect(physical.get('b.md')).toBe(1);
  } finally {
    gates.forEach((gate) => gate.resolve());
    await runtime.dispose();
    await database.dispose();
  }
});

it('commits Markdown tags before directory discovery ends and shares pending CONTENT with final catch-up', async () => {
  const database = new FakeDatabase();
  const base = host();
  const scanned = deferred(),
    finishScan = deferred(),
    finishVideo = deferred();
  const content = new Map<string, number>();
  const runtime = await createRuntime({
    libraryId: createLibraryId(),
    portableStore: new MemoryPortableStore(),
    mainFixture: new MainFixture(),
    ...productOptions(database),
    host: {
      ...base,
      async *acquire(...args) {
        const [, device, , intent] = args;
        const original = await collectAcquisition(base.acquire(...args));
        if (original.status !== 'candidate') {
          yield original;
          return;
        }
        const names = intent
          ? intent.changes
              .filter((change) => change.expectedPresence !== 'ABSENT')
              .map((change) => change.relativeLocatorKey)
          : ['a.md', 'b.md'];
        const candidate = {
          ...original.candidate,
          items: names.map((name) => ({
            ...original.candidate.items[0]!,
            relativeLocator: name,
            relativeLocatorKey: parseRelativeLocatorKey(name),
            markdown: {
              status: 'NONE' as const,
              inlineTags: [{ canonicalKey: 'early' }],
              facts: {
                version: 1 as const,
                propertiesCoverage: 'COMPLETE' as const,
                referencesCoverage: 'COMPLETE' as const,
                references: [],
              },
            },
          })),
        };
        if (device.stage === 'CONTENT') {
          const name = names[0]!;
          content.set(name, (content.get(name) ?? 0) + 1);
          if (name === 'b.md') await finishVideo.promise;
        }
        if (device.stage === 'DISCOVERY' && !intent) {
          yield {
            status: 'candidate',
            candidate: {
              ...candidate,
              items: candidate.items.slice(0, 1),
              scopeResult: 'INCOMPLETE',
              negativeAdmission: 'NONE',
            },
          };
          scanned.resolve();
          await finishScan.promise;
          yield {
            status: 'candidate',
            candidate: {
              ...candidate,
              items: candidate.items.slice(1),
              scopeResult: 'INCOMPLETE',
              negativeAdmission: 'NONE',
            },
          };
          yield { status: 'candidate', candidate: { ...candidate, items: [] } };
        } else yield { status: 'candidate', candidate };
      },
    },
  });
  try {
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Stream' },
      enabled: true,
    });
    const work = runtime.ingestSource(sourceId);
    await scanned.promise;
    const query = {
      scope: { kind: 'SOURCE' as const, sourceId },
      filters: [],
      sort: [
        {
          field: { kind: 'FILE_NAME' as const, valueKind: 'TEXT' as const },
          direction: 'ASC' as const,
        },
      ],
      includeEmptyBuckets: false,
      limit: 100,
      display: { tags: true, propertyKeys: [], propertyCatalog: false },
    };
    await vi.waitFor(async () => {
      const rows = await fixtureProducts.get(runtime)!.query(query);
      expect(content.get('a.md')).toBe(1);
      expect(rows.kind === 'ROWS' && rows.rows.map((row) => row.display?.tags)).toContainEqual([
        'early',
      ]);
    });
    expect(
      (await fixtureProducts.get(runtime)!.readQuerySourceBaselines(query))[0]
        ?.completedDiscoveryRevision,
    ).toBeNull();
    finishScan.resolve();
    await vi.waitFor(() => expect(content.get('b.md')).toBe(1));
    expect(runtime.getActivitySnapshot().activeSourceIds).toContain(sourceId);
    finishVideo.resolve();
    expect((await work).status).toBe('COMMITTED');
    expect([...content.values()]).toEqual([1, 1]);
  } finally {
    finishScan.resolve();
    finishVideo.resolve();
    await runtime.dispose();
    await database.dispose();
  }
});

it('hands committed text to Search independently and retains reference-consumer activity until it settles', async () => {
  const database = new FakeDatabase();
  const entered = deferred(),
    release = deferred();
  const search = vi.fn();
  const runtime = await createRuntime({
    libraryId: createLibraryId(),
    portableStore: new MemoryPortableStore(),
    mainFixture: new MainFixture(),
    host: host(),
    ...productOptions(database),
    onCommittedSource: search,
    onCommittedItems: async (handoff) => {
      if (handoff.stage === 'CONTENT') {
        entered.resolve();
        await release.promise;
      }
    },
  });
  try {
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Text' },
      enabled: true,
    });
    await runtime.ingestSource(sourceId);
    await entered.promise;
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ sourceId, stage: 'CONTENT' }));
    expect(runtime.getActivitySnapshot().activeSourceIds).toContain(sourceId);
    release.resolve();
    await vi.waitFor(() =>
      expect(runtime.getActivitySnapshot().activeSourceIds).not.toContain(sourceId),
    );
  } finally {
    release.resolve();
    await runtime.dispose();
    await database.dispose();
  }
});

it.each(['query', 'vault', 'external'] as const)(
  'keeps deferred background admission outside CONTENT slots and lets exact %s demand proceed',
  async (origin) => {
    const database = new FakeDatabase();
    const base = host();
    const waiting: ((result: 'ELIGIBLE' | 'DEFERRED') => void)[] = [];
    let eligible = false,
      content = 0;
    let vaultEvent!: (event: ProductSourceVaultObservationEvent) => void | Promise<void>;
    let externalEvent!: (event: ProductSourceExternalObservationEvent) => void | Promise<void>;
    const committed = vi.fn();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(database),
      onCommittedItems: committed,
      host: {
        ...base,
        createVaultObservation(callback) {
          vaultEvent = callback;
          return base.createVaultObservation(callback);
        },
        createExternalObservation(callback) {
          externalEvent = callback;
          return base.createExternalObservation(callback);
        },
        async *acquire(...args) {
          if (args[1].stage === 'CONTENT') content++;
          yield* base.acquire(...args);
        },
      },
      hostScheduling: {
        scheduleBackgroundAdmission(request, finish) {
          let cancelled = false;
          const run = (result: 'ELIGIBLE' | 'DEFERRED') => {
            if (!cancelled) finish(result);
          };
          if (request.purpose === 'SOURCE_CONTENT') {
            if (eligible) queueMicrotask(() => run('ELIGIBLE'));
            else waiting.push(run);
          }
          return () => {
            cancelled = true;
          };
        },
      },
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding:
          origin === 'external'
            ? { kind: 'EXTERNAL_ABSOLUTE', locator: '/Idle' }
            : { kind: 'VAULT_RELATIVE', locator: 'Idle' },
        enabled: true,
      });
      const work = runtime.ingestSource(sourceId);
      await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      expect(content).toBe(0);
      const itemId = database.rowsFor(sourceId)[0]!.itemId;
      if (origin === 'query') await runtime.refreshItems([itemId]);
      else if (origin === 'vault')
        await vaultEvent({
          kind: 'DIRTY',
          sourceId,
          itemHints: [
            { relativeLocatorKey: parseRelativeLocatorKey('a.md'), expectedPresence: 'PRESENT' },
          ],
        });
      else
        await externalEvent({
          kind: 'EXACT',
          root: '/Idle',
          changedLocatorKeys: [parseRelativeLocatorKey('a.md')],
          removedLocatorKeys: [],
        });
      expect(content).toBe(1);
      await vi.waitFor(() =>
        expect(committed).toHaveBeenCalledWith(
          expect.objectContaining({ stage: 'CONTENT', itemIds: [itemId] }),
          expect.any(Function),
        ),
      );
      eligible = true;
      waiting.splice(0).forEach((finish) => finish('ELIGIBLE'));
      expect((await work).status).toBe('COMMITTED');
      expect(content).toBe(1);
    } finally {
      eligible = true;
      waiting.splice(0).forEach((finish) => finish('ELIGIBLE'));
      await runtime.dispose();
      await database.dispose();
    }
  },
);

it('admits a Vault file through the shared target entry and reuses its public identity', async () => {
  const database = new FakeDatabase();
  const base = host();
  const resolveRegistration = vi.fn<ProductSourceHostCapabilities['resolveRegistration']>(
    async (input, existing) => ({
      ...(await base.resolveRegistration(input, existing)),
      targetKind: 'FILE',
      fileLocatorKey: parseRelativeLocatorKey('a.md'),
    }),
  );
  const acquire = vi.fn(base.acquire);
  const replaceSources = vi.fn(
    async (_sources: readonly ProductSourceVaultObservationSourceInput[]) => {},
  );
  const runtime = await createRuntime({
    libraryId: createLibraryId(),
    portableStore: new MemoryPortableStore(),
    mainFixture: new MainFixture(),
    ...productOptions(database),
    host: {
      ...base,
      resolveRegistration,
      acquire,
      createVaultObservation: () => ({ replaceSources, dispose() {} }),
    },
  });
  try {
    const binding = { kind: 'VAULT_RELATIVE' as const, locator: 'notes/a.md' };
    const first = await runtime.admitPhysicalTarget(binding);
    const product = fixtureProducts.get(runtime)!;
    const fullSnapshot = vi.spyOn(product, 'readDomainSnapshot');
    const repeated = await runtime.admitPhysicalTarget(binding);
    expect(first).toMatchObject({ targetKind: 'FILE', name: 'notes/a.md' });
    expect(first.itemId).toBeDefined();
    expect(repeated).toEqual(first);
    expect(fullSnapshot).not.toHaveBeenCalled();
    fullSnapshot.mockRestore();
    expect(resolveRegistration).toHaveBeenCalledWith(binding, expect.any(Array));
    expect(sourceAcquisitions(acquire)).toHaveLength(1);
    expect((await product.readDomainSnapshot()).mounts).toEqual([]);
    expect((await product.readDomainSnapshot()).sources).toHaveLength(1);
    expect((await product.readItemsById([first.itemId!]))[0]?.continuity).toBe('PRESENT');
    const board = await product.mutateIkuKanban({ type: 'board.create', name: 'Body observer' });
    const list = await product.mutateIkuKanban({
      type: 'list.create',
      boardId: board.id,
      name: 'Tasks',
    });
    const card = await product.mutateIkuKanban({
      type: 'card.create',
      listId: list.id,
      title: 'A',
    });
    await product.bindIkuKanbanBody(card.id, null, 'notes/a.md', first.itemId!);
    await runtime.refreshSourceConsumers();
    expect(
      replaceSources.mock.calls.at(-1)?.[0].find((source) => source.sourceId === first.sourceId),
    ).toMatchObject({ enabled: true });
    await runtime.refreshItems([first.itemId!]);
    expect(acquire.mock.calls.at(-1)?.[3]).toEqual({
      kind: 'ITEM_HINTS',
      changes: [{ relativeLocatorKey: 'a.md', expectedPresence: 'PRESENT' }],
    });
    expect((await product.readDomainSnapshot()).mounts).toEqual([]);
    await product.mutateIkuKanban({ type: 'card.delete', id: card.id, deleteFilesConfirmed: true });
    await runtime.refreshSourceConsumers();
    expect(
      replaceSources.mock.calls.at(-1)?.[0].find((source) => source.sourceId === first.sourceId),
    ).toMatchObject({ enabled: false });
  } finally {
    await runtime.dispose();
    await database.dispose();
  }
});

beforeAll(async () => {
  vi.stubGlobal('IKU_YJS_VERSION', 'test-version');
  const artifact = await buildWatchpackArtifact();
  vi.stubGlobal('IKU_WATCHPACK_SOURCE', artifact.source);
  vi.stubGlobal('IKU_WATCHPACK_SOURCE_SHA256', artifact.sha256);
});

// Host fixture supplies explicit path facts; the production writer/Portable/Product/Device chain runs below.
function relinkFixtureHost(directories: Map<string, string[]>, files: Set<string>) {
  const base = host();
  const pick = vi.fn<() => Promise<string | null>>().mockResolvedValue(null);
  const open = vi.fn(async () => undefined);
  const acquire = vi.fn<ProductSourceHostCapabilities['acquire']>(
    async function* (source, device, _shadows, intent) {
      if (!device.route || device.route.kind === 'UNAVAILABLE')
        throw new Error('TEST_ROUTE_REQUIRED');
      const root = device.route.rootRealPath;
      const locators =
        source.targetKind === 'FILE' ? [root.split('/').at(-1)!] : (directories.get(root) ?? []);
      const outcome = await collectAcquisition(base.acquire(source, device, []));
      if (outcome.status !== 'candidate') throw new Error('TEST_CANDIDATE_REQUIRED');
      {
        yield {
          status: 'candidate',
          candidate: {
            ...outcome.candidate,
            ...(source.targetKind === 'FILE' && !files.has(root)
              ? { confirmedAbsentLocatorKeys: locators.map(parseRelativeLocatorKey) }
              : {}),
            ...(intent ? { scopeResult: 'POSITIVE_ONLY' as const } : {}),
            items: locators
              .filter((locator) =>
                files.has(source.targetKind === 'FILE' ? root : `${root}/${locator}`),
              )
              .map((locator) => ({
                relativeLocator: locator,
                relativeLocatorKey: parseRelativeLocatorKey(locator),
                assetKind: 'MARKDOWN',
                markdown: { status: 'NONE', inlineTags: [] },
              })),
          },
        };
        return;
      }
    },
  );
  const capability: ProductSourceHostCapabilities = {
    ...base,
    acquire,
    async resolveRegistration(input, existing) {
      const targetKind = directories.has(input.locator) ? 'DIRECTORY' : 'FILE';
      return {
        kind: 'EXTERNAL_ABSOLUTE',
        externalLocator: input.locator,
        targetKind,
        devicePhysicalRoot: input.locator,
        ...(targetKind === 'FILE'
          ? { fileLocatorKey: parseRelativeLocatorKey(input.locator.split('/').at(-1)!) }
          : {}),
        comparisons: existing.flatMap(({ source, devicePhysicalRoot }) =>
          !devicePhysicalRoot
            ? []
            : [
                {
                  existingSourceId: source.sourceId,
                  relation:
                    devicePhysicalRoot === input.locator
                      ? 'SAME'
                      : source.targetKind === 'DIRECTORY' &&
                          input.locator.startsWith(`${devicePhysicalRoot}/`)
                        ? 'CANDIDATE_CHILD_OF'
                        : 'DISTINCT',
                  existingDepth: locatorDepth(devicePhysicalRoot),
                  existingDevicePhysicalRoot: devicePhysicalRoot,
                  ...(input.locator.startsWith(`${devicePhysicalRoot}/`)
                    ? {
                        relativeLocatorKey: parseRelativeLocatorKey(
                          input.locator.slice(devicePhysicalRoot.length + 1),
                        ),
                      }
                    : {}),
                },
              ],
        ),
      };
    },
    async resolveProductTarget(route, kind, locator = '') {
      if (route.kind === 'UNAVAILABLE') return null;
      const path = locator ? `${route.rootRealPath}/${locator}` : route.rootRealPath;
      return (kind === 'FILE' ? files.has(path) : directories.has(path)) ? path : null;
    },
    pickProductTarget: pick,
    openProductTarget: open,
  };
  return { capability, acquire, pick, open };
}

describe('P008 Product Source ingestion runtime', () => {
  it('skips rejected cover and body targets without losing later bindings or late processing', async () => {
    const rejected = new Map([
      ['/outside/hidden.png', 'P008_HIDDEN_SOURCE'],
      ['/outside/protected.png', 'P008_PROTECTED_SOURCE'],
    ]);
    const notes = new Map([
      [
        'a.md',
        '---\ncover: [../outside/hidden.png, ../outside/protected.png, ../outside/cover.png]\n---\n' +
          '![[../outside/hidden.png]]\n![[../outside/protected.png]]\n![[../outside/cover.png]]',
      ],
      ['b.md', '![[../outside/second.png]]'],
    ]);
    const base = relinkFixtureHost(
      new Map([['/folder', [...notes.keys()]]]),
      new Set(['/folder/a.md', '/folder/b.md', '/outside/cover.png', '/outside/second.png']),
    ).capability;
    const database = new FakeDatabase();
    const product = new ProductWorkerBridge(database);
    const { projectMarkdown } = await import('@/data/markdown');
    const { projectProductItemDisplayLocation } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    const resolveRegistration = vi.fn<ProductSourceHostCapabilities['resolveRegistration']>(
      async (input, existing) => {
        const code = rejected.get(input.locator);
        if (code) throw new Error(code);
        return base.resolveRegistration(input, existing);
      },
    );
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      database,
      product,
      observationInitiallyActive: false,
      host: {
        ...base,
        projectItemDisplayLocation: projectProductItemDisplayLocation,
        resolveRegistration,
        resolveBodyAttachment: async (_origin, target) => target.replace(/^\.\./, ''),
        async *acquire(...args) {
          const result = await collectAcquisition(base.acquire(...args));
          if (result.status !== 'candidate') {
            yield result;
            return;
          }
          yield {
            ...result,
            candidate: {
              ...result.candidate,
              items: result.candidate.items.map((item) => {
                const text = notes.get(item.relativeLocator);
                if (!text) {
                  const { markdown: _markdown, ...file } = item;
                  return args[1].stage === 'DISCOVERY'
                    ? { ...file, assetKind: 'OTHER_FILE' }
                    : {
                        ...file,
                        assetKind: 'IMAGE',
                        media: {
                          status: 'supported',
                          kind: 'image',
                          facts: {
                            format: 'png',
                            isAnimated: false,
                            embeddedPreviewAvailable: false,
                          },
                        },
                      };
                }
                const parsed = projectMarkdown(text);
                return {
                  ...item,
                  contentSha256: createHash('sha256').update(text).digest('hex'),
                  markdown: {
                    ...(parsed.frontmatter.status === 'VALID'
                      ? {
                          status: 'VALID' as const,
                          entries: parsed.frontmatter.entries.map(({ key, value }) => ({
                            propertyKey: key,
                            value,
                          })),
                        }
                      : { status: parsed.frontmatter.status }),
                    inlineTags: parsed.inlineTags,
                    facts: parsed.facts!,
                  },
                };
              }),
            },
          };
        },
      },
    });
    const late = vi.spyOn(product, 'readPendingLocalLinkOwners');
    const covers = vi.spyOn(product, 'commitMetadataCoverCandidates');
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/folder' },
      });
      await runtime.setObservationActive(true);
      await runtime.ingestSource(sourceId);
      const items = database.rowsFor(sourceId);
      const first = items.find((item) => item.relativeLocatorKey === 'a.md')!;
      const second = items.find((item) => item.relativeLocatorKey === 'b.md')!;
      await runtime.ensureMetadataCoverCandidates([first.itemId]);
      await vi.waitFor(async () => {
        expect(
          (await product.readBodyAttachments(first.itemId)).map(({ filename }) => filename),
        ).toEqual(['cover.png']);
        expect(
          (await product.readBodyAttachments(second.itemId)).map(({ filename }) => filename),
        ).toEqual(['second.png']);
        expect(late).toHaveBeenCalledWith(expect.arrayContaining([first.itemId]), undefined);
        expect(covers.mock.calls.flatMap(([request]) => request.entries)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              itemId: first.itemId,
              representation: expect.objectContaining({
                targets: expect.arrayContaining(['../outside/cover.png']),
              }),
            }),
          ]),
        );
        expect(
          (await product.readUnboundCoverLinks(first.itemId, -1)).map(({ target }) => target),
        ).not.toContain('../outside/cover.png');
      });
      for (const locator of rejected.keys())
        expect(resolveRegistration).toHaveBeenCalledWith(
          expect.objectContaining({ locator }),
          expect.anything(),
        );
    } finally {
      await runtime.dispose();
      await database.dispose();
    }
  });

  it('releases five parent CONTENT slots before admitting their same-Source unseen child', async () => {
    const database = new FakeDatabase();
    const parents = Array.from({ length: 5 }, (_, index) => `parent${index}.md`);
    const directories = new Map([['/folder', parents]]);
    const base = relinkFixtureHost(
      directories,
      new Set([...parents, 'child.md'].map((name) => `/folder/${name}`)),
    );
    const { projectMarkdown } = await import('@/data/markdown');
    const { projectProductItemDisplayLocation } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    const parentsEntered = deferred();
    let started = 0;
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(database),
      observationInitiallyActive: false,
      host: {
        ...base.capability,
        projectItemDisplayLocation: projectProductItemDisplayLocation,
        async resolveBodyAttachment() {
          directories.set('/folder', [...parents, 'child.md']);
          return '/folder/child.md';
        },
        async *acquire(...args) {
          const outcome = await collectAcquisition(base.capability.acquire(...args));
          if (outcome.status !== 'candidate') {
            yield outcome;
            return;
          }
          const parent = args[3]?.changes[0]?.relativeLocatorKey.startsWith('parent');
          if (args[1].stage === 'CONTENT' && parent) {
            if (++started === 5) parentsEntered.resolve();
            await parentsEntered.promise;
          }
          yield {
            ...outcome,
            candidate: {
              ...outcome.candidate,
              items: outcome.candidate.items.map((item) => ({
                ...item,
                contentSha256: 'a'.repeat(64),
                markdown: {
                  status: 'NONE',
                  inlineTags: [],
                  facts: projectMarkdown(
                    item.relativeLocator.startsWith('parent') ? '[child](./child.md)' : '',
                  ).facts!,
                },
              })),
            },
          };
        },
      },
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/folder' },
      });
      expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
      const product = fixtureProducts.get(runtime)!;
      await vi.waitFor(async () => {
        const items = (await product.readDomainSnapshot()).items;
        const owners = items.filter((item) => item.relativeLocatorKey.startsWith('parent'));
        expect(owners).toHaveLength(5);
        const references = await Promise.all(
          owners.map((item) => product.readBodyAttachments(item.itemId)),
        );
        expect(references.map((rows) => rows.length)).toEqual([1, 1, 1, 1, 1]);
        expect(new Set(references.map((rows) => rows[0]!.reference.itemId)).size).toBe(1);
        expect(items).toHaveLength(6);
        expect(runtime.getActivitySnapshot().activeSourceIds).not.toContain(sourceId);
      });
      expect((await product.readDomainSnapshot()).sources).toHaveLength(1);
    } finally {
      parentsEntered.resolve();
      await runtime.dispose();
      await database.dispose();
    }
  });

  it('repairs a missing retained Vault body binding from the native destination without re-reading the note', async () => {
    const root = '/vault/notes';
    const original = '/vault/clip.mp4';
    const current = '/vault/media-lib/clip.mp4';
    const outside = '/outside/other.pdf';
    const files = new Set([`${root}/a.md`, original, outside]);
    const base = relinkFixtureHost(new Map([[root, ['a.md']]]), files);
    const { projectMarkdown } = await import('@/data/markdown');
    const { projectProductItemDisplayLocation } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    const text =
      '![[clip.mp4]]\n[24:51](file:///vault/clip.mp4#t=24:51)\n[External](file:///outside/other.pdf)';
    let nativePath: string | null = null;
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(new FakeDatabase()),
      observationInitiallyActive: false,
      host: {
        ...base.capability,
        projectItemDisplayLocation: projectProductItemDisplayLocation,
        async resolveRegistration(input, existing) {
          if (input.kind === 'EXTERNAL_ABSOLUTE')
            return base.capability.resolveRegistration(input, existing);
          const { externalLocator: _path, ...registration } =
            await base.capability.resolveRegistration(
              { kind: 'EXTERNAL_ABSOLUTE', locator: `/vault/${input.locator}` },
              existing,
            );
          return {
            ...registration,
            kind: 'VAULT_RELATIVE',
            portableVaultLocator: parseRelativeLocatorKey(input.locator),
          };
        },
        resolveBodyAttachment: async (_origin, target, purpose) =>
          purpose === 'vault-locator'
            ? target === 'clip.mp4'
              ? nativePath
              : null
            : target.includes('clip.mp4')
              ? original
              : outside,
        async *acquire(...args) {
          const outcome = await collectAcquisition(base.capability.acquire(...args));
          if (outcome.status !== 'candidate' || args[0].vaultLocator !== 'notes') {
            yield outcome;
            return;
          }
          yield {
            ...outcome,
            candidate: {
              ...outcome.candidate,
              items: outcome.candidate.items.map((item) => ({
                ...item,
                contentSha256: 'a'.repeat(64),
                markdown: { status: 'NONE', inlineTags: [], facts: projectMarkdown(text).facts! },
              })),
            },
          };
        },
      },
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'notes' },
      });
      await runtime.ingestSource(sourceId);
      const product = fixtureProducts.get(runtime)!;
      const note = (await product.readDomainSnapshot()).items.find(
        (item) => item.sourceId === sourceId,
      )!;
      await vi.waitFor(async () =>
        expect(await product.readBodyAttachments(note.itemId)).toHaveLength(2),
      );
      const before = await product.readBodyAttachments(note.itemId);
      files.delete(original);
      files.delete(outside);
      files.add(current);
      for (const attachment of before) await runtime.ingestSource(attachment.reference.sourceId);
      const signal = new AbortController().signal;
      base.acquire.mockClear();
      expect(await runtime.repairMissingBodyReferences(note.itemId, signal)).toBe(false);

      nativePath = 'media-lib/clip.mp4';
      const other = before.find(({ filename }) => filename === 'other.pdf')!;
      expect(
        await runtime.repairMissingBodyReferences(note.itemId, signal, [other.reference.itemId]),
      ).toBe(false);
      const clip = before.find(({ filename }) => filename === 'clip.mp4')!;
      expect(
        await runtime.repairMissingBodyReferences(note.itemId, signal, [clip.reference.itemId]),
      ).toBe(true);
      const after = await product.readBodyAttachments(note.itemId);
      expect(after).toHaveLength(2);
      expect(after.find(({ filename }) => filename === 'clip.mp4')).toMatchObject({
        reference: { availability: 'PRESENT' },
        displayBinding: { kind: 'VAULT', root: nativePath },
        targets: ['clip.mp4', 'file:///vault/clip.mp4#t=24:51'],
      });
      expect(after.find(({ filename }) => filename === 'other.pdf')?.reference.availability).toBe(
        'MISSING_ON_DEVICE',
      );
      expect(await runtime.repairMissingBodyReferences(note.itemId, signal)).toBe(false);
      expect(base.acquire.mock.calls.some(([source]) => source.sourceId === sourceId)).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });

  it('binds a late explicit YAML attachment only when the Vault event matches its physical path', async () => {
    const files = new Set(['/folder/note.md', '/vault/cover.webp', '/vault/other/cover.webp']);
    const base = relinkFixtureHost(new Map([['/folder', ['note.md']]]), files);
    const { projectMarkdown } = await import('@/data/markdown');
    const { projectProductItemDisplayLocation } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    let dispatch!: Parameters<ProductSourceHostCapabilities['createVaultObservation']>[0];
    let available = false;
    const notify = vi.fn();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(new FakeDatabase()),
      onCommittedItems: notify,
      host: {
        ...base.capability,
        projectItemDisplayLocation: projectProductItemDisplayLocation,
        async resolveBodyAttachment(_origin, target) {
          return available && target === '../vault/other/cover.webp'
            ? '/vault/other/cover.webp'
            : null;
        },
        async *acquire(...args) {
          for await (const outcome of base.capability.acquire(...args)) {
            if (outcome.status === 'candidate' && args[0].externalLocator === '/folder')
              for (const item of outcome.candidate.items)
                Object.assign(item, {
                  contentSha256: 'a'.repeat(64),
                  markdown: {
                    status: 'NONE',
                    inlineTags: [],
                    facts: projectMarkdown('---\nCover: "![[../vault/other/cover.webp]]"\n---\n')
                      .facts!,
                  },
                });
            yield outcome;
          }
        },
        createVaultObservation(callback) {
          dispatch = callback;
          return { async replaceSources() {}, dispose() {} };
        },
      },
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/folder' },
      });
      await runtime.ingestSource(sourceId);
      const product = fixtureProducts.get(runtime)!;
      const [owner] = (await product.readDomainSnapshot()).items;
      expect(await product.readBodyReferences(owner!.itemId)).toMatchObject([
        { referenceKind: 'PROPERTY', propertyKey: 'Cover', targetItemId: null },
      ]);
      available = true;
      await dispatch({
        kind: 'FILE_AVAILABLE',
        locator: parseRelativeLocatorKey('cover.webp'),
        physicalPath: '/vault/cover.webp',
      });
      expect(await product.readBodyAttachments(owner!.itemId)).toEqual([]);
      expect((await product.readDomainSnapshot()).sources).toHaveLength(1);
      await dispatch({
        kind: 'FILE_AVAILABLE',
        locator: parseRelativeLocatorKey('other/cover.webp'),
        physicalPath: '/vault/other/cover.webp',
      });
      expect(await product.readBodyReferences(owner!.itemId)).toMatchObject([
        { referenceKind: 'PROPERTY', ordinal: 0, targetItemId: expect.any(String) },
      ]);
      expect(notify).toHaveBeenCalledWith(
        expect.objectContaining({
          itemIds: [owner!.itemId],
          referencesOnly: true,
          sourceChanged: false,
        }),
        expect.any(Function),
      );
    } finally {
      await runtime.dispose();
    }
  });

  it('resolves a folder Markdown attachment through the same admission, derives demand and clears it after source removal', async () => {
    const database = new FakeDatabase();
    const files = new Set(['/folder/a.md', '/outside/evidence.pdf']);
    const base = relinkFixtureHost(new Map([['/folder', ['a.md']]]), files);
    const { projectMarkdown } = await import('@/data/markdown');
    const { projectProductItemDisplayLocation } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    let body = '[evidence](../outside/evidence.pdf)';
    const resolveBodyAttachment = vi.fn(async (_origin, target: string) =>
      target.endsWith('evidence.pdf') ? '/outside/evidence.pdf' : null,
    );
    const visibility = vi.fn(async (_sourceIds: readonly SourceId[]) => {});
    const bound = vi.fn();
    const observationStarted = deferred();
    const releaseObservation = deferred();
    let rejectInitialContentNotification = true;
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(database),
      observationInitiallyActive: false,
      onSourceConsumersChanged: visibility,
      onCommittedItems: (handoff) => {
        if (handoff.referencesOnly) bound(handoff.itemIds);
        else if (handoff.stage === 'CONTENT' && rejectInitialContentNotification) {
          rejectInitialContentNotification = false;
          throw new Error('TEST_CONTENT_CONSUMER_FAILED');
        }
      },
      host: {
        ...base.capability,
        projectItemDisplayLocation: projectProductItemDisplayLocation,
        resolveBodyAttachment,
        async *acquire(...args) {
          const outcome = await collectAcquisition(base.capability.acquire(...args));
          if (outcome.status !== 'candidate' || args[0].externalLocator !== '/folder') {
            yield outcome;
            return;
          }
          {
            yield {
              ...outcome,
              candidate: {
                ...outcome.candidate,
                items: outcome.candidate.items.map((item) => ({
                  ...item,
                  contentSha256: 'a'.repeat(64),
                  markdown: {
                    status: 'NONE' as const,
                    inlineTags: [],
                    facts: projectMarkdown(body).facts!,
                  },
                })),
              },
            };
            return;
          }
        },
      },
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/folder' },
      });
      const product = fixtureProducts.get(runtime)!;
      await runtime.setObservationActive(true);
      const readSnapshot = product.readDomainSnapshot.bind(product);
      const snapshot = vi.spyOn(product, 'readDomainSnapshot').mockImplementation(async (scope) => {
        if (scope === 'MOUNT_TOPOLOGY') {
          observationStarted.resolve();
          await releaseObservation.promise;
        }
        return readSnapshot(scope);
      });
      await runtime.ingestSource(sourceId);
      await observationStarted.promise;
      const owner = (await product.readDomainSnapshot()).items.find(
        (item) => item.sourceId === sourceId,
      )!;
      expect(rejectInitialContentNotification).toBe(false);
      expect(bound).toHaveBeenCalledWith([owner.itemId]);
      const attachment = (await product.readBodyAttachments(owner.itemId))[0]!;
      expect(attachment.filename).toBe('evidence.pdf');
      releaseObservation.resolve();
      snapshot.mockRestore();
      expect(resolveBodyAttachment).toHaveBeenCalledWith(
        { kind: 'EXTERNAL', path: resolve('/folder', 'a.md'), folder: resolve('/folder') },
        '../outside/evidence.pdf',
        'automatic',
        expect.any(AbortSignal),
      );
      expect(
        (await product.readDeviceSourceState()).sources[attachment.reference.sourceId]?.enabled,
      ).toBe(true);
      expect((await product.readDomainSnapshot()).mounts).toHaveLength(1);
      body = 'Removed the attachment link';
      await runtime.ingestSource(sourceId);
      await vi.waitFor(async () => {
        expect(await product.readBodyAttachments(owner.itemId)).toEqual([]);
        expect(
          (await product.readDeviceSourceState()).sources[attachment.reference.sourceId]?.enabled,
        ).toBe(false);
        expect(visibility).toHaveBeenCalledWith(
          expect.arrayContaining([attachment.reference.sourceId]),
        );
      });
      expect((await product.readItemsById([attachment.reference.itemId]))[0]).toBeDefined();
      const board = await product.mutateIkuKanban({
        type: 'board.create',
        name: 'Folder attachment',
      });
      const list = await product.mutateIkuKanban({
        type: 'list.create',
        boardId: board.id,
        name: 'Tasks',
      });
      const card = await product.mutateIkuKanban({
        type: 'card.create',
        listId: list.id,
        title: 'Linked MD',
      });
      await product.addIkuKanbanAttachment({
        id: crypto.randomUUID(),
        cardId: card.id,
        filename: 'a.md',
        relPath: 'a.md',
        localPath: '/folder/a.md',
        itemId: owner.itemId,
        purpose: 'reference',
        mime: 'text/markdown',
        size: 1,
        sourceUrl: null,
        sourceTitle: null,
      });
      await runtime.removeSpaceRootMount(fixtureSpaces.get(runtime)!, sourceId, '');
      body = '[evidence](../outside/evidence.pdf)';
      await runtime.ingestSource(sourceId);
      await vi.waitFor(async () =>
        expect(await product.readBodyAttachments(owner.itemId)).toHaveLength(1),
      );
      expect((await product.readDomainSnapshot()).mounts).toHaveLength(0);
      expect(
        (await product.readIkuKanbanBodyConsumers([attachment.reference.itemId])).map(
          (record) => record.id,
        ),
      ).toContain(card.id);
      expect(
        (await product.readIkuKanbanBodyConsumers([], [attachment.reference.sourceId])).map(
          (record) => record.id,
        ),
      ).toContain(card.id);
      const projection = await product.resolveBoundedItems(
        attachment.reference.sourceId,
        database.committedRevision(attachment.reference.sourceId)!,
        [attachment.reference.itemId],
      );
      expect(projection.rows[0]?.businessHits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            target: expect.objectContaining({
              cardId: card.id,
              linkedItemId: attachment.reference.itemId,
            }),
          }),
        ]),
      );
    } finally {
      releaseObservation.resolve();
      await runtime.dispose();
      await database.dispose();
    }
  });
  it('reads a page of current item locations once and qualifies each distinct Source once without per-item stat or writes', async () => {
    const store = new MemoryPortableStore();
    const database = new FakeDatabase();
    const base = host();
    const route = vi.fn(base.resolveRuntimeRoute);
    const target = vi.fn(base.resolveProductTarget);
    const acquire = vi.fn<ProductSourceHostCapabilities['acquire']>(async function* (...args) {
      const outcome = await collectAcquisition(base.acquire(...args));
      if (outcome.status !== 'candidate') {
        yield outcome;
        return;
      }
      {
        yield {
          ...outcome,
          candidate: {
            ...outcome.candidate,
            items: [
              ...outcome.candidate.items,
              {
                ...outcome.candidate.items[0]!,
                relativeLocator: 'b.md',
                relativeLocatorKey: 'b.md' as any,
              },
            ],
          },
        };
        return;
      }
    });
    const projection = vi.fn<ProductSourceHostCapabilities['projectItemDisplayLocation']>(
      (qualified, _kind, key) =>
        qualified.kind === 'VAULT_API'
          ? {
              kind: 'VAULT',
              path: `${qualified.currentVaultLocator}/${key}`,
              folder: qualified.currentVaultLocator,
            }
          : null,
    );
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: {
        ...base,
        resolveRuntimeRoute: route,
        resolveProductTarget: target,
        projectItemDisplayLocation: projection,
        acquire,
      },
    });
    try {
      for (const locator of ['Notes', 'Notes/Child']) {
        const sourceId = await registerMountedSource(runtime, {
          binding: { kind: 'VAULT_RELATIVE', locator },
          enabled: true,
        });
        await runtime.ingestSource(sourceId);
      }
      const snapshot = await store.product.readDomainSnapshot();
      const references = snapshot.items.map((item) => ({
        itemId: item.itemId,
        sourceId: item.sourceId,
        relativeLocator: 'untrusted-old-name.md',
        assetKind: 'MARKDOWN' as const,
        availability: 'PRESENT' as const,
      }));
      expect(references).toHaveLength(4);
      // Drain post-commit derived work before measuring this display-location operation.
      await runtime.ensureMetadataCoverCandidates();
      const read = vi.spyOn(store.product, 'readItemDisplayFacts');
      const fullSnapshot = vi.spyOn(store.product, 'readDomainSnapshot');
      const statements = vi.spyOn((database as any).main as DatabaseSync, 'prepare');
      route.mockClear();
      target.mockClear();
      acquire.mockClear();
      const writes = store.artifacts.length;
      const result = await runtime.readItemDisplayLocations(references);
      expect(read).toHaveBeenCalledExactlyOnceWith(references.map((item) => item.itemId));
      expect(fullSnapshot).not.toHaveBeenCalled();
      const itemReads = statements.mock.calls
        .map(([sql]) => sql)
        .filter((sql) => /from\s+"?items"?/i.test(sql));
      expect(itemReads.length).toBeGreaterThan(0);
      expect(itemReads.every((sql) => /where\s+"?items"?\."?item_id"?\s+in\s*\(/i.test(sql))).toBe(
        true,
      );
      statements.mockRestore();
      expect(route).toHaveBeenCalledTimes(2);
      expect(result.map((entry) => entry.location.path).toSorted()).toEqual(
        ['Notes/Child/a.md', 'Notes/Child/b.md', 'Notes/a.md', 'Notes/b.md'].toSorted(),
      );
      expect(projection).toHaveBeenCalledTimes(4);
      expect(target).not.toHaveBeenCalled();
      expect(acquire).not.toHaveBeenCalled();
      expect(store.artifacts).toHaveLength(writes);
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['MARKDOWN', 'OTHER_FILE'] as const)(
    'resolves native %s from current committed identity without opening or ingesting',
    async (assetKind) => {
      const filename = assetKind === 'MARKDOWN' ? 'a.md' : 'a.bin';
      const store = new MemoryPortableStore();
      const base = host();
      const target = vi.fn<ProductSourceHostCapabilities['resolveProductTarget']>(
        async (route, _kind, key) =>
          route.kind === 'UNAVAILABLE' ? null : `${route.rootRealPath}/${key}`,
      );
      const acquire = vi.fn<ProductSourceHostCapabilities['acquire']>(async function* (...args) {
        const result = await collectAcquisition(base.acquire(...args));
        if (result.status !== 'candidate') {
          yield result;
          return;
        }
        {
          yield {
            ...result,
            candidate: {
              ...result.candidate,
              items: result.candidate.items.map(({ markdown, ...item }) => ({
                ...item,
                relativeLocator: filename,
                relativeLocatorKey: filename as any,
                assetKind,
                ...(assetKind === 'MARKDOWN' && markdown ? { markdown } : {}),
              })),
            },
          };
          return;
        }
      });
      const open = vi.fn(base.openProductTarget);
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: store,
        mainFixture: new MainFixture(),
        ...productOptions(new FakeDatabase()),
        host: { ...base, resolveProductTarget: target, acquire, openProductTarget: open },
      });
      try {
        const sourceId = await registerMountedSource(runtime, {
          binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
          enabled: true,
        });
        await runtime.ingestSource(sourceId);
        const item = (await store.product.readDomainSnapshot()).items.find(
          (candidate) => candidate.sourceId === sourceId,
        )!;
        const writes = store.artifacts.length;
        const scans = sourceAcquisitions(acquire).length;
        expect(await runtime.resolveVaultItem(sourceId, item.itemId)).toBe(`Notes/${filename}`);
        expect(target).toHaveBeenLastCalledWith(
          expect.objectContaining({ kind: 'VAULT_API', currentVaultLocator: 'Notes' }),
          'FILE',
          filename,
          undefined,
        );
        expect(open).not.toHaveBeenCalled();
        expect(sourceAcquisitions(acquire)).toHaveLength(scans);
        expect(store.artifacts).toHaveLength(writes);
        const cancellation = new AbortController();
        const wrongSource = createSourceId();
        target.mockClear();
        expect(
          await runtime.resolveItemFile(wrongSource, item.itemId, cancellation.signal),
        ).toBeNull();
        expect(target).not.toHaveBeenCalled();
        expect(
          await runtime.resolveItemFile(sourceId, item.itemId, cancellation.signal),
        ).toMatchObject({
          vaultLocator: `Notes/${filename}`,
        });
        expect(target).toHaveBeenLastCalledWith(
          expect.anything(),
          'FILE',
          filename,
          cancellation.signal,
        );
        target.mockResolvedValueOnce(null);
        expect(await runtime.resolveVaultItem(sourceId, item.itemId)).toBeNull();
        expect(open).not.toHaveBeenCalled();
      } finally {
        await runtime.dispose();
      }
    },
  );
  it('qualifies local mount positions from existing resolved routes before enabling an independent child observer', async () => {
    const portableStore = new MemoryPortableStore();
    const database = new FakeDatabase();
    const product = new ProductWorkerBridge(database);
    const projectionCommitted = vi.fn(async () => {});
    const base = host();
    const compare = vi.fn<NonNullable<ProductSourceHostCapabilities['compareResolvedSourceRoots']>>(
      (roots, owners) =>
        roots.flatMap((owner) =>
          owners.includes(owner.sourceId)
            ? roots.flatMap((child) =>
                child.rootRealPath === `${owner.rootRealPath}/sub`
                  ? [
                      {
                        owningSourceId: owner.sourceId,
                        resolvedSourceId: child.sourceId,
                        owningRelativeScopeKey: 'sub',
                        resolvedRelativeScopeKey: '',
                      },
                    ]
                  : [],
              )
            : [],
        ),
    );
    const replaceRoots = vi.fn(async () => {});
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      database,
      product,
      observationInitiallyActive: false,
      onSpaceMountProjectionCommitted: projectionCommitted,
      host: {
        ...base,
        compareResolvedSourceRoots: compare,
        createExternalObservation() {
          return { replaceRoots, dispose() {} };
        },
      },
    });
    try {
      const space = await runtime.createSpace('Positions');
      const owner = await runtime.registerSource({
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/outside' },
      });
      const child = await runtime.registerSource({
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/outside/sub' },
      });
      await runtime.addSpaceRootMount(space, owner, 'sub');
      await runtime.setObservationActive(true);
      await runtime.ingestSource(child);
      expect(compare).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ sourceId: owner, rootRealPath: '/outside' }),
          expect.objectContaining({ sourceId: child, rootRealPath: '/outside/sub' }),
        ]),
        [owner],
      );
      expect((await product.readSpaceMountProjection()).scopes).toContainEqual(
        expect.objectContaining({
          owningMountSourceId: owner,
          resolvedSourceId: child,
          resolvedRelativeScopeKey: '',
        }),
      );
      expect(projectionCommitted).toHaveBeenCalledWith(expect.arrayContaining([child]));
      const rows = await product.query({
        scope: {
          kind: 'FOLDER',
          spaceId: space,
          sourceId: owner,
          mountRelativeScopeKey: parseRelativeLocatorScopeKey('sub'),
          relativeScopeKey: parseRelativeLocatorScopeKey('sub'),
        },
        filters: [],
        sort: [{ field: { kind: 'ASSET_KIND', valueKind: 'TEXT' }, direction: 'ASC' }],
        includeEmptyBuckets: false,
        limit: 10,
      });
      expect(rows.rows).toContainEqual(
        expect.objectContaining({ reference: expect.objectContaining({ sourceId: child }) }),
      );
      expect(replaceRoots).toHaveBeenCalledWith(
        expect.arrayContaining(['/outside/sub']),
        expect.anything(),
      );
    } finally {
      await runtime.dispose();
    }
  });

  it('allows another Source to finish while unrelated acquisition is blocked and fences later work on close', async () => {
    const capabilities = host();
    const acquire = vi.fn(capabilities.acquire);
    let onEvent!: (event: ProductSourceVaultObservationEvent) => void | Promise<void>;
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      observationInitiallyActive: false,
      host: {
        ...capabilities,
        acquire,
        createVaultObservation(callback) {
          onEvent = callback;
          return { async replaceSources() {}, dispose() {} };
        },
      },
      ...productOptions(new FakeDatabase()),
    });
    const release = deferred();
    try {
      const a = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'A' },
      });
      const b = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'B' },
      });
      await runtime.ingestSource(a);
      await runtime.ingestSource(b);
      await runtime.setObservationActive(true);
      acquire.mockClear();
      const started = deferred();
      acquire.mockImplementationOnce(async function* (...args) {
        started.resolve();
        await release.promise;
        {
          yield collectAcquisition(capabilities.acquire(...args));
          return;
        }
      });
      const first = onEvent({ kind: 'DIRTY', sourceId: a });
      await started.promise;
      const waiting = onEvent({ kind: 'DIRTY', sourceId: b });
      await waiting;
      expect(sourceAcquisitions(acquire).some(([source]) => source.sourceId === b)).toBe(true);
      await runtime.setObservationActive(false);
      release.resolve();
      await Promise.all([first, waiting]);
      expect(sourceAcquisitions(acquire).filter(([source]) => source.sourceId === a)).toHaveLength(
        1,
      );
      expect(acquire.mock.calls[0]![0].sourceId).toBe(a);
      expect(runtime.getActivitySnapshot().activeSourceIds).toEqual([]);
    } finally {
      release.resolve();
      await runtime.dispose();
    }
  });
  it.each(['none', 'before-background', 'after-background'] as const)(
    'drops closed-session pending scans while preserving explicit commands: %s',
    async (commandOrder) => {
      const capabilities = host();
      const acquire = vi.fn(capabilities.acquire);
      let onEvent!: (event: ProductSourceVaultObservationEvent) => void | Promise<void>;
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        observationInitiallyActive: false,
        host: {
          ...capabilities,
          acquire,
          createVaultObservation(callback) {
            onEvent = callback;
            return { async replaceSources() {}, dispose() {} };
          },
        },
        ...productOptions(new FakeDatabase()),
      });
      const release = deferred();
      try {
        const sourceId = await registerMountedSource(runtime, {
          binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
        });
        await runtime.ingestSource(sourceId);
        await runtime.setObservationActive(true);
        const started = deferred();
        const originalAcquire = capabilities.acquire;
        acquire.mockClear();
        acquire.mockImplementationOnce(async function* (...args) {
          started.resolve();
          await release.promise;
          {
            yield collectAcquisition(originalAcquire(...args));
            return;
          }
        });
        const event = { kind: 'DIRTY', sourceId } as const;
        const first = onEvent(event);
        await started.promise;
        let command: ReturnType<typeof runtime.ingestSource> | undefined;
        if (commandOrder === 'before-background') command = runtime.ingestSource(sourceId);
        const second = onEvent(event);
        await vi.waitFor(() =>
          expect(runtime.getActivitySnapshot().queuedSourceIds).toContain(sourceId),
        );
        if (commandOrder === 'after-background') {
          command = runtime.ingestSource(sourceId);
          // Allow the command to join the existing single-flight before closing observation.
          await Promise.resolve();
        }
        await runtime.setObservationActive(false);
        release.resolve();
        await Promise.all([first, second, command]);
        expect(sourceAcquisitions(acquire)).toHaveLength(commandOrder === 'none' ? 1 : 2);
        expect(runtime.getActivitySnapshot().queuedSourceIds).toEqual([]);
        expect(runtime.getActivitySnapshot().lastTerminal?.status).toBe('COMMITTED');
        await runtime.setObservationActive(true);
        const view = new AbortController();
        await runtime.reconcileEnabledSources(view.signal);
        expect(sourceAcquisitions(acquire)).toHaveLength(commandOrder === 'none' ? 2 : 3);
      } finally {
        release.resolve();
        await runtime.dispose();
      }
    },
  );
  it.each(['Vault', 'External', 'reopen'] as const)(
    'rejects a %s session closed during async route resolution, then admits a new session',
    async (origin) => {
      const capabilities = host();
      const acquire = vi.fn(capabilities.acquire);
      const resolveRuntimeRoute = vi.fn(capabilities.resolveRuntimeRoute);
      let onVault!: (event: ProductSourceVaultObservationEvent) => void | Promise<void>;
      let onExternal!: (event: ProductSourceExternalObservationEvent) => void | Promise<void>;
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        observationInitiallyActive: false,
        host: {
          ...capabilities,
          acquire,
          resolveRuntimeRoute,
          createVaultObservation(callback) {
            onVault = callback;
            return { async replaceSources() {}, dispose() {} };
          },
          createExternalObservation(callback) {
            onExternal = callback;
            return { async replaceRoots() {}, dispose() {} };
          },
        },
        ...productOptions(new FakeDatabase()),
      });
      const release = deferred();
      try {
        const sourceId = await registerMountedSource(runtime, {
          binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/outside' },
        });
        await runtime.ingestSource(sourceId);
        await runtime.setObservationActive(true);
        acquire.mockClear();
        const started = deferred();
        resolveRuntimeRoute.mockImplementationOnce(async (...args) => {
          started.resolve();
          await release.promise;
          return capabilities.resolveRuntimeRoute(...args);
        });
        const view = new AbortController();
        const work =
          origin === 'Vault'
            ? onVault({ kind: 'DIRTY', sourceId })
            : origin === 'External'
              ? onExternal({ kind: 'RECONCILE', root: '/outside' })
              : runtime.reconcileEnabledSources(view.signal);
        await started.promise;
        await runtime.setObservationActive(false);
        const reopen = runtime.setObservationActive(true);
        release.resolve();
        await Promise.all([work, reopen]);
        expect(acquire).not.toHaveBeenCalled();
        expect(runtime.getActivitySnapshot().lastTerminal?.status).toBe('COMMITTED');
        await runtime.reconcileEnabledSources(new AbortController().signal);
        expect(sourceAcquisitions(acquire)).toHaveLength(1);
      } finally {
        release.resolve();
        await runtime.dispose();
      }
    },
  );
  it('retains unavailable directory demand through reconfiguration and reattaches after a recovery event', async () => {
    const base = host();
    let available = true;
    let callback: (event: ProductSourceExternalObservationEvent) => void | Promise<void> = vi.fn();
    const replaceRoots = vi.fn(
      async (_roots: Iterable<string>, _options?: { missing?: Iterable<string> }) => {},
    );
    const create = vi.fn((onEvent: typeof callback) => {
      callback = onEvent;
      return { replaceRoots, dispose: vi.fn() };
    });
    const acquire = vi.fn(base.acquire);
    const portableStore = new MemoryPortableStore();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      ...productOptions(new FakeDatabase()),
      host: {
        ...base,
        acquire,
        createExternalObservation: create,
        async resolveRuntimeRoute() {
          return available
            ? { kind: 'EXTERNAL_FS', rootRealPath: '/outside' }
            : { kind: 'UNAVAILABLE', devicePhysicalRoot: '/outside', observationRoot: '/outside' };
        },
      },
    });
    try {
      const sourceId = await runtime.registerSource({
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/outside' },
        enabled: true,
      });
      await runtime.ingestSource(sourceId);
      const before = await portableStore.product.readDomainSnapshot();
      await runtime.createSpace('Unrelated to the independently enabled directory');
      expect(replaceRoots).toHaveBeenLastCalledWith(
        ['/outside'],
        expect.objectContaining({ missing: [] }),
      );
      available = false;
      await runtime.refreshSourceConsumers();
      expect(replaceRoots).toHaveBeenLastCalledWith(
        ['/outside'],
        expect.objectContaining({ missing: ['/outside'] }),
      );
      expect((await portableStore.product.readDomainSnapshot()).items).toEqual(before.items);
      acquire.mockClear();
      available = true;
      await callback({ kind: 'RECONCILE', root: '/outside' });
      await vi.waitFor(() =>
        expect(replaceRoots).toHaveBeenLastCalledWith(
          ['/outside'],
          expect.objectContaining({ missing: [] }),
        ),
      );
      expect(acquire).toHaveBeenCalled();
      expect(create).toHaveBeenCalledTimes(1);
      expect((await portableStore.product.readDomainSnapshot()).items).toEqual(before.items);
      await runtime.rebindSource(sourceId, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/outside' },
        enabled: false,
      });
      expect(replaceRoots).toHaveBeenLastCalledWith([], expect.objectContaining({ missing: [] }));
      acquire.mockClear();
      await callback({ kind: 'RECONCILE', root: '/outside' });
      expect(acquire).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it('recovers a real external directory through Main, Host and the same native watcher after offline reconfiguration', async () => {
    const { createProductSourcePlatformCapabilities } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    const parent = await mkdtemp(join(tmpdir(), '1ku-external-return-'));
    const root = join(parent, 'linked');
    await mkdir(root);
    await writeFile(join(root, 'kept.md'), '# before');
    const capabilities = createProductSourcePlatformCapabilities({} as any);
    const create = vi.fn(capabilities.createExternalObservation);
    const database = new FakeDatabase();
    const product = new ProductWorkerBridge(database);
    const portableStore = new MemoryPortableStore();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      database,
      product,
      host: {
        ...capabilities,
        createExternalObservation: create,
        createVaultObservation: host().createVaultObservation,
      },
    });
    try {
      const sourceId = await runtime.registerSource({
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: root },
        enabled: true,
      });
      await runtime.ingestSource(sourceId);
      const before = await product.readDomainSnapshot();
      const kept = before.items.find(
        (item) => item.sourceId === sourceId && item.relativeLocatorKey === 'kept.md',
      )!;
      expect(kept).toBeDefined();
      await rm(root, { recursive: true, force: true });
      await runtime.refreshSourceConsumers(sourceId);
      expect((await product.readDomainSnapshot()).items).toContainEqual(kept);
      await mkdir(root);
      await writeFile(join(root, 'kept.md'), '# after');
      await writeFile(join(root, 'new.md'), '# new');
      await vi.waitFor(
        async () => {
          const facts = await product.readItemsById([kept.itemId]);
          expect(facts[0]?.continuity).toBe('PRESENT');
          expect(
            (await product.readDomainSnapshot()).items.some(
              (item) => item.sourceId === sourceId && item.relativeLocatorKey === 'new.md',
            ),
          ).toBe(true);
        },
        { timeout: 8000 },
      );
      await writeFile(join(root, 'later.md'), '# directory contents are observed again');
      await vi.waitFor(
        async () => {
          expect(
            (await product.readDomainSnapshot()).items.some(
              (item) => item.sourceId === sourceId && item.relativeLocatorKey === 'later.md',
            ),
          ).toBe(true);
        },
        { timeout: 8000 },
      );
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.dispose();
      await rm(parent, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    'mounts live external parents and children through the same command (child first: %s)',
    async (childFirst) => {
      const { createProductSourcePlatformCapabilities } =
        await import('@/platform/obsidian/product-source-platform-capabilities');
      const root = await mkdtemp(join(tmpdir(), '1ku-external-mount-'));
      const child = join(root, 'Sub');
      const file = join(child, 'kept.md');
      await mkdir(child);
      await writeFile(file, '# kept');
      const capabilities = createProductSourcePlatformCapabilities({} as any);
      const replaceRoots = vi.fn(async (_roots: Iterable<string>) => {});
      const sourceMountHints = vi.fn(capabilities.sourceMountHints!);
      const taskProgress = createWorkspaceTaskProgressRuntime();
      const publication = Promise.withResolvers<void>();
      let holdPublication = false;
      let scopedContentEntered = false;
      const database = new FakeDatabase();
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        ...productOptions(database),
        beginFolderImportProgress: () => taskProgress.begin('import'),
        async onCommittedItems(ingestion) {
          if (holdPublication && ingestion.stage === 'CONTENT' && ingestion.progress) {
            scopedContentEntered = true;
            await publication.promise;
          }
        },
        host: {
          ...capabilities,
          sourceMountHints,
          createExternalObservation: () => ({ replaceRoots, dispose() {} }),
          createVaultObservation: host().createVaultObservation,
        },
      });
      try {
        const product = fixtureProducts.get(runtime)!;
        const a = await runtime.createSpace('A');
        const b = await runtime.createSpace('B');
        const mount = (spaceId: typeof a, ...locators: string[]) =>
          runtime.addSpaceRootMounts(
            spaceId,
            locators.map((locator) => ({ kind: 'EXTERNAL_ABSOLUTE', locator })),
          );
        const first = (await mount(a, childFirst ? child : root))[0]!;
        const key = childFirst ? 'kept.md' : 'Sub/kept.md';
        await vi.waitFor(async () => {
          expect((await product.readDomainSnapshot()).items).toHaveLength(1);
          expect(runtime.getActivitySnapshot().activeSourceIds).toEqual([]);
        });
        const kept = (await product.readDomainSnapshot()).items.find(
          ({ relativeLocatorKey }) => relativeLocatorKey === key,
        )!;
        expect(kept).toBeDefined();
        if (childFirst) {
          await runtime.setObservationActive(false);
        } else {
          await rm(file);
          await runtime.ingestSource(first.sourceId);
          expect((await product.readItemsById([kept.itemId]))[0]?.continuity).toBe(
            'ADMITTED_MISSING',
          );
          await writeFile(file, '# kept');
          await writeFile(join(child, 'new.md'), '# inside');
          await writeFile(join(root, 'outside.md'), '# outside');
        }
        holdPublication = !childFirst;
        const second = (await mount(a, childFirst ? root : child))[0]!;
        if (childFirst) {
          const result = await product.query({
            ...sourceReadinessQuery(second.sourceId),
            scope: {
              kind: 'FOLDER',
              spaceId: a,
              sourceId: second.sourceId,
              mountRelativeScopeKey: '',
              relativeScopeKey: '',
            },
          });
          expect(result.kind === 'ROWS' && result.rows.map((row) => row.reference.itemId)).toEqual([
            kept.itemId,
          ]);
          expect((await product.readDomainSnapshot()).sources).toContainEqual(
            expect.objectContaining({ sourceId: first.sourceId, parentSourceId: second.sourceId }),
          );
          return;
        }
        expect(second).toEqual({ sourceId: first.sourceId, relativeScopeKey: 'Sub' });
        await vi.waitFor(() => expect(scopedContentEntered).toBe(true));
        expect(taskProgress.capability.getSnapshot()).toMatchObject({
          kind: 'import',
          state: 'running',
        });
        publication.resolve();
        await vi.waitFor(async () => {
          expect((await product.readItemsById([kept.itemId]))[0]?.continuity).toBe('PRESENT');
          expect(
            (await product.readDomainSnapshot()).items.map((item) => item.relativeLocatorKey),
          ).toEqual(expect.arrayContaining(['Sub/new.md']));
          expect(runtime.getActivitySnapshot().activeSourceIds).toEqual([]);
          expect(taskProgress.capability.getSnapshot()?.state).toBe('done');
        });
        expect(
          (await product.readDomainSnapshot()).items.map((item) => item.relativeLocatorKey),
        ).not.toContain('outside.md');
        expect(await mount(a, child)).toEqual([second]);
        expect(sourceMountHints).toHaveBeenCalledOnce();
        expect(await mount(b, child, root, join(child, '.'))).toEqual([first, second]);
        expect((await product.readDomainSnapshot()).sources).toHaveLength(1);
        await runtime.removeSpaceRootMount(a, first.sourceId, '');
        await runtime.removeSpaceRootMount(a, second.sourceId, 'Sub');
        await runtime.removeSpaceRootMount(b, first.sourceId, '');
        expect([...replaceRoots.mock.lastCall![0]]).toContain(await realpath(root));
        await runtime.removeSpaceRootMount(b, second.sourceId, 'Sub');
        expect([...replaceRoots.mock.lastCall![0]]).not.toContain(await realpath(root));
      } finally {
        publication.resolve();
        await runtime.dispose();
        taskProgress.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    'keeps a Vault child under an external Source as a separate binding (parent routes to Vault: %s)',
    async (vaultRoute) => {
      const { FileSystemAdapter, TFolder } = await import('obsidian');
      const { createProductSourcePlatformCapabilities } =
        await import('@/platform/obsidian/product-source-platform-capabilities');
      const root = await mkdtemp(join(tmpdir(), '1ku-mixed-mount-'));
      const parent = join(root, 'Parent');
      const vaultPath = vaultRoute ? parent : join(parent, 'Vault');
      let base = join(root, 'OtherVault');
      await mkdir(base);
      await mkdir(join(vaultPath, 'Notes'), { recursive: true });
      const child = Object.assign(new (TFolder as any)(), { path: 'Notes', children: [] });
      const vaultRoot = Object.assign(new (TFolder as any)(), { path: '/', children: [child] });
      const adapter = Object.assign(new (FileSystemAdapter as any)(), { getBasePath: () => base });
      const capabilities = createProductSourcePlatformCapabilities({
        adapter,
        getRoot: () => vaultRoot,
        getAbstractFileByPath: (path: string) => (path === 'Notes' ? child : null),
      } as any);
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        ...productOptions(new FakeDatabase()),
        host: {
          ...capabilities,
          createExternalObservation: host().createExternalObservation,
          createVaultObservation: host().createVaultObservation,
        },
      });
      try {
        await runtime.setObservationActive(false);
        const space = await runtime.createSpace('Mixed folder');
        const [first] = await runtime.addSpaceRootMounts(space, [
          { kind: 'EXTERNAL_ABSOLUTE', locator: parent },
        ]);
        base = vaultPath;
        expect((await capabilities.resolveRuntimeRoute(parent)).kind).toBe(
          vaultRoute ? 'VAULT_API' : 'EXTERNAL_FS',
        );
        const [second] = await runtime.addSpaceRootMounts(space, [
          { kind: 'EXTERNAL_ABSOLUTE', locator: join(vaultPath, 'Notes') },
        ]);
        expect(second!.sourceId).not.toBe(first!.sourceId);
        const product = fixtureProducts.get(runtime)!;
        expect((await product.readDomainSnapshot()).sources).toContainEqual(
          expect.objectContaining({
            sourceId: second!.sourceId,
            bindingKind: 'VAULT_RELATIVE',
            vaultLocator: 'Notes',
            parentSourceId: first!.sourceId,
          }),
        );
      } finally {
        await runtime.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('releases observation without replacing Core, rejects old callbacks, and reconciles changes made while closed', async () => {
    const files = new Set(['/outside/a.md']);
    const fixture = relinkFixtureHost(new Map([['/outside', ['a.md', 'b.md']]]), files);
    const callbacks: ((event: ProductSourceExternalObservationEvent) => void | Promise<void>)[] =
      [];
    const controls: {
      replaceRoots: ReturnType<typeof vi.fn>;
      dispose: ReturnType<typeof vi.fn>;
    }[] = [];
    const create = vi.fn((callback: (typeof callbacks)[number]) => {
      callbacks.push(callback);
      const control = { replaceRoots: vi.fn(async () => {}), dispose: vi.fn() };
      controls.push(control);
      return control;
    });
    const portableStore = new MemoryPortableStore();
    const runtimeOptionsDatabase = new FakeDatabase();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      host: { ...fixture.capability, createExternalObservation: create },
      observationInitiallyActive: false,
      ...productOptions(runtimeOptionsDatabase),
    });
    try {
      expect(create).not.toHaveBeenCalled();
      const spaceId = await runtime.createSpace('space');
      const sourceId = await runtime.registerSource({
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/outside' },
      });
      await runtime.addSpaceRootMount(spaceId, sourceId);
      await runtime.ingestSource(sourceId);
      await runtime.setObservationActive(true);
      await runtime.setObservationActive(true);
      expect(create).toHaveBeenCalledTimes(1);
      await runtime.setObservationActive(false);
      expect(controls[0]!.dispose).toHaveBeenCalledTimes(1);
      files.delete('/outside/a.md');
      files.add('/outside/b.md');
      fixture.acquire.mockClear();
      await callbacks[0]!({ kind: 'RECONCILE', root: '/outside' });
      expect(sourceAcquisitions(fixture.acquire)).toHaveLength(0);
      await runtime.setObservationActive(true);
      expect(create).toHaveBeenCalledTimes(2);
      await runtime.reconcileTransport();
      await runtime.reconcileEnabledSources();
      const snapshot = await portableStore.product.readDomainSnapshot();
      expect(snapshot.spaces.map(({ spaceId: id }) => id)).toEqual([spaceId]);
      const committed = await new ProductWorkerBridge(runtimeOptionsDatabase).read(sourceId);
      expect(committed?.itemRows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ relativeLocatorKey: 'a.md', presence: 'MISSING_ON_DEVICE' }),
          expect.objectContaining({ relativeLocatorKey: 'b.md', presence: 'PRESENT' }),
        ]),
      );
      const controller = new AbortController();
      controller.abort();
      fixture.acquire.mockClear();
      await runtime.reconcileEnabledSources(controller.signal);
      expect(sourceAcquisitions(fixture.acquire)).toHaveLength(0);
    } finally {
      await runtime.dispose();
    }
  });

  it('routes transport hints through the existing C01 admission and Product projection, never Source acquisition', async () => {
    const portableStore = new MemoryPortableStore();
    Object.defineProperty(portableStore, 'transportRoot', { value: '/portable' });
    const remote = new MemoryPortableStore();
    portableStore.observeTransportUpdateArtifacts = async () => ({
      origin: 'TRANSPORT' as const,
      artifacts: [...(await remote.readUpdateArtifacts())],
      failures: [],
    });
    let onEvent!: (event: ProductSourceExternalObservationEvent) => void | Promise<void>;
    const replaceRoots = vi.fn(async () => {});
    const capabilities = host();
    const acquire = vi.spyOn(capabilities, 'acquire');
    const fieldCommit = vi.fn(async () => {});
    const spaceCommit = vi.fn(async () => {});
    const database = new FakeDatabase();
    const product = new ProductWorkerBridge(database);
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      database,
      product,
      onFileFieldsCommitted: fieldCommit,
      onSpaceUiSnapshotCommitted: spaceCommit,
      host: {
        ...capabilities,
        createExternalObservation(callback) {
          onEvent = callback;
          return { replaceRoots, dispose() {} };
        },
      },
    });
    try {
      expect(replaceRoots).toHaveBeenCalledWith(
        ['/portable'],
        expect.objectContaining({ wakeOnlyRoots: ['/portable'], reconcileAddedRoots: false }),
      );
      await vi.waitFor(() => expect(portableStore.c01Witness).toBe(true));
      remote.artifacts.push(...(await portableStore.readUpdateArtifacts()));
      remote.c01Witness = true;
      const spaceId = createContentSpaceId();
      const sourceId = createSourceId();
      await applyFixtureOperations(remote, [
        {
          kind: 'CREATE_SPACE',
          spaceId,
          name: 'Remote',
        },
        {
          kind: 'REGISTER_SOURCE',
          sourceId,
          bindingKind: 'EXTERNAL_ABSOLUTE',
          externalLocator: '/remote-only',
          parentSourceId: null,
        },
      ]);
      const observeTransport = vi.spyOn(portableStore, 'observeTransportUpdateArtifacts');
      observeTransport.mockRejectedValueOnce(new Error('TRANSPORT_TEMPORARILY_UNAVAILABLE'));
      await expect(onEvent({ kind: 'RECONCILE', root: '/portable' })).resolves.toBeUndefined();
      await onEvent({ kind: 'RECONCILE', root: '/portable' });
      await vi.waitFor(async () => {
        const snapshot = await portableStore.product.readDomainSnapshot();
        expect(snapshot.spaces).toContainEqual(
          expect.objectContaining({ spaceId, name: 'Remote' }),
        );
        expect((await product.readSpaceMountProjection()).semanticFingerprint).toBe(
          knowledgeSpaceMountProjectionSemanticFingerprint(snapshot),
        );
      });
      expect(spaceCommit).toHaveBeenCalledWith(expect.objectContaining({ sourceChanged: true }));
      expect(acquire).not.toHaveBeenCalled();
      await runtime.reconcileTransport();
      fieldCommit.mockClear();
      spaceCommit.mockClear();
      replaceRoots.mockClear();
      await applyFixtureOperations(remote, [
        {
          kind: 'PATCH_FILE_FIELDS',
          target: { kind: 'DIRECTORY', sourceId, relativeScopeKey: '' },
          fields: { note: 'Remote shared note', unknownFutureField: ['one'] },
        },
      ]);
      await onEvent({ kind: 'RECONCILE', root: '/portable' });
      // The D01 wake releases its callback before the accepted Main continuation finishes.
      await vi.waitFor(async () => {
        expect(
          await runtime.readFileFields({ kind: 'DIRECTORY', sourceId, relativeScopeKey: '' }),
        ).toEqual({ note: 'Remote shared note', unknownFutureField: ['one'] });
        expect(fieldCommit).toHaveBeenCalledOnce();
      });
      expect(spaceCommit).not.toHaveBeenCalled();
      expect(replaceRoots).not.toHaveBeenCalled();
      expect(acquire).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['reopen', 'live'] as const)(
    'converges C01 mount changes into current observation roots, Product and committed Search handoff: %s',
    async (mode) => {
      // Flat, independent DIRECTORY Sources in this fixture: visibility follows root mounts.
      class MountedSourceDatabase extends FakeDatabase {
        override async request<T>(operation: string, payload?: unknown): Promise<T> {
          const input = payload as
            | { kind?: string; payload?: { sourceIds: SourceId[] } }
            | undefined;
          if (
            operation === PRODUCT_WORKER_OPERATION &&
            input?.kind === 'read-space-mount-visibility'
          ) {
            const projection = await super.request<{ mounts: { sourceId: SourceId }[] }>(
              PRODUCT_WORKER_OPERATION,
              { kind: 'read-space-mount-projection' },
            );
            return input.payload!.sourceIds.map((sourceId) => ({
              sourceId,
              visibilityFingerprint: '0'.repeat(64),
              globallyVisible: projection.mounts.some((mount) => mount.sourceId === sourceId),
            })) as T;
          }
          return super.request<T>(operation, payload);
        }
      }
      const directories = new Map([
        ['/outside-a', ['a.md']],
        ['/outside-b', ['b.md']],
      ]);
      const files = new Set(['/outside-a/a.md', '/outside-b/b.md']);
      const fixture = relinkFixtureHost(directories, files);
      const portableStore = new MemoryPortableStore();
      Object.defineProperty(portableStore, 'transportRoot', { value: '/portable' });
      const remote = new MemoryPortableStore();
      let remoteReady = false;
      portableStore.observeTransportUpdateArtifacts = async () => ({
        origin: 'TRANSPORT' as const,
        artifacts: remoteReady ? [...(await remote.readUpdateArtifacts())] : [],
        failures: [],
      });
      let onEvent!: (event: ProductSourceExternalObservationEvent) => void | Promise<void>;
      let callbackDrained = Promise.resolve();
      const roots: string[][] = [];
      const replaceRoots = vi.fn(async (next: string[]) => {
        // Native reconfiguration waits for the publishing callback to return.
        await callbackDrained;
        roots.push(next);
      });
      const database = new MountedSourceDatabase();
      const product = new ProductWorkerBridge(database);
      const committed = vi.fn(async () => {});
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore,
        mainFixture: new MainFixture(),
        database,
        product,
        observationInitiallyActive: false,
        onCommittedSource: committed,
        host: {
          ...fixture.capability,
          createExternalObservation(callback) {
            onEvent = callback;
            return { replaceRoots, dispose() {} };
          },
        },
      });
      try {
        const spaceId = await runtime.createSpace('space');
        const a = await runtime.registerSource({
          binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/outside-a' },
          enabled: false,
        });
        const b = await runtime.registerSource({
          binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/outside-b' },
          enabled: false,
        });
        await runtime.addSpaceRootMount(spaceId, a);
        await runtime.addSpaceRootMount(spaceId, b);
        await runtime.ingestSource(a);
        await runtime.ingestSource(b);
        await runtime.removeSpaceRootMount(spaceId, b, '');
        await runtime.setObservationActive(true);
        await runtime.reconcileTransport();
        expect(roots.at(-1)).toEqual(['/outside-a', '/portable']);
        if (mode === 'reopen') await runtime.setObservationActive(false);
        remote.artifacts.push(...(await portableStore.readUpdateArtifacts()));
        remote.c01Witness = true;
        await applyFixtureOperations(remote, [
          { kind: 'REMOVE_SPACE_ROOT_MOUNT', spaceId, sourceId: a, relativeScopeKey: '' },
          { kind: 'ADD_SPACE_ROOT_MOUNT', spaceId, sourceId: b, relativeScopeKey: '' },
        ]);
        directories.set('/outside-b', ['b.md', 'new.md']);
        files.add('/outside-b/new.md');
        fixture.acquire.mockClear();
        committed.mockClear();
        remoteReady = true;
        if (mode === 'reopen') {
          await runtime.setObservationActive(true);
          await runtime.reconcileTransport();
          await runtime.reconcileEnabledSources(new AbortController().signal);
        } else {
          callbackDrained = Promise.resolve(onEvent({ kind: 'RECONCILE', root: '/portable' }));
          await callbackDrained;
        }
        await vi.waitFor(async () => {
          expect(roots.at(-1)).toEqual(['/outside-b', '/portable']);
          expect((await product.read(b))?.itemRows).toContainEqual(
            expect.objectContaining({ relativeLocatorKey: 'new.md', presence: 'PRESENT' }),
          );
          expect(committed).toHaveBeenCalledWith(expect.objectContaining({ sourceId: b }));
        });
        expect(sourceAcquisitions(fixture.acquire)).toHaveLength(1);
        expect(fixture.acquire.mock.calls[0]![0].sourceId).toBe(b);
        fixture.acquire.mockClear();
        for (const artifact of await portableStore.readUpdateArtifacts())
          if (!remote.artifacts.some(({ hash }) => hash === artifact.hash))
            remote.artifacts.push(artifact);
        const emptySpaceId = createContentSpaceId();
        await applyFixtureOperations(remote, [
          {
            kind: 'CREATE_SPACE',
            spaceId: emptySpaceId,
            name: 'Empty remote Space',
          },
        ]);
        callbackDrained = Promise.resolve(onEvent({ kind: 'RECONCILE', root: '/portable' }));
        await callbackDrained;
        await vi.waitFor(async () => {
          expect((await product.readSpaceMountProjection()).spaces).toContainEqual({
            spaceId: emptySpaceId,
          });
          expect(roots.at(-1)).toEqual(['/outside-b', '/portable']);
        });
        expect(sourceAcquisitions(fixture.acquire)).toHaveLength(0);
      } finally {
        await runtime.dispose();
      }
    },
  );
  it.each(['OS', 'Product', 'restart'] as const)(
    'physical file deletion preserves commit boundaries after %s failure',
    async (failure) => {
      class FailingDeleteDatabase extends FakeDatabase {
        failDelete = false;
        override async request<T>(operation: string, payload?: unknown): Promise<T> {
          if (
            this.failDelete &&
            operation === PRODUCT_WORKER_OPERATION &&
            (payload as any)?.kind === 'commit-knowledge-mutation' &&
            (payload as any).payload.domainOperations.some(
              (entry: any) => entry.kind === 'RETIRE_ITEM',
            )
          ) {
            this.failDelete = false;
            throw new Error('TEST_DELETE_PROJECTION_FAILED');
          }
          return super.request<T>(operation, payload);
        }
      }
      const f = relinkFixtureHost(
        new Map([['/directory', ['a.md', 'b.md']]]),
        new Set(['/directory/a.md', '/directory/b.md']),
      );
      const store = new MemoryPortableStore(),
        database = new FailingDeleteDatabase(),
        storage = new MainFixture();
      const libraryId = createLibraryId();
      let observation:
        | ((event: ProductSourceExternalObservationEvent) => void | Promise<void>)
        | undefined;
      const trash = vi.fn(async (_path: string) => {
        expect((await storage.product.readDeviceSourceState()).pendingTrashCleanup?.phase).toBe(
          'PREPARED',
        );
        const acquisitions = sourceAcquisitions(f.acquire).length;
        await observation?.({ kind: 'RECONCILE', root: '/directory' });
        expect(sourceAcquisitions(f.acquire).length).toBe(acquisitions);
        if (failure === 'OS') throw new Error('OS_TRASH_REJECTED');
      });
      const retired = vi.fn();
      const options = {
        onWaveformVersionsRetired: retired,
        libraryId,
        portableStore: store,
        mainFixture: storage,
        host: {
          ...f.capability,
          systemTrashTarget: trash,
          createExternalObservation(callback: typeof observation) {
            observation = callback;
            return { async replaceRoots() {}, dispose() {} };
          },
        },
        ...productOptions(database),
      };
      let runtime = await createRuntime(options);
      try {
        const sourceId = await registerMountedSource(runtime, {
          binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/directory' },
          enabled: true,
        });
        await runtime.ingestSource(sourceId);
        const before = await store.product.readDomainSnapshot();
        const item = before.items.find((row) => row.relativeLocatorKey === 'a.md')!;
        const target = { sourceId, itemId: item.itemId };
        const sourcePath = resolve('.build/delete-test/a.mp3');
        const cachePath = resolve('.build/delete-test/waveform.json');
        database.seedWaveform(item.itemId, sourcePath, cachePath);
        const preview = await runtime.previewPhysicalDelete(target);
        expect(preview).toMatchObject({
          targetPath: '/directory/a.md',
          retiredItemCount: 1,
          retiredSourceIds: [],
        });
        expect(trash).not.toHaveBeenCalled();
        await expect(runtime.deletePhysicalTarget(target, '/wrong')).rejects.toThrow(
          'PRODUCT_TRASH_TARGET_CHANGED',
        );
        expect((await storage.product.readDeviceSourceState()).pendingTrashCleanup).toBeUndefined();
        expect(retired).not.toHaveBeenCalled();
        if (failure === 'OS') {
          await expect(runtime.deletePhysicalTarget(target, preview.targetPath)).rejects.toThrow(
            'OS_TRASH_REJECTED',
          );
          expect(await store.product.readDomainSnapshot()).toEqual(before);
          expect(database.rowsFor(sourceId)).toHaveLength(2);
          expect(retired).not.toHaveBeenCalled();
          expect(
            (await storage.product.readDeviceSourceState()).pendingTrashCleanup,
          ).toBeUndefined();
        } else {
          database.failDelete = true;
          await expect(runtime.deletePhysicalTarget(target, preview.targetPath)).rejects.toThrow(
            'TEST_DELETE_PROJECTION_FAILED',
          );
          expect((await store.product.readDomainSnapshot()).items).toEqual(before.items);
          expect((await storage.product.readDeviceSourceState()).pendingTrashCleanup?.phase).toBe(
            'TRASH_CONFIRMED',
          );
          expect(database.rowsFor(sourceId)).toHaveLength(2);
          expect(retired).not.toHaveBeenCalled();
          if (failure === 'restart') {
            await runtime.dispose();
            runtime = await createRuntime(options);
          } else {
            await runtime.deletePhysicalTarget(target, preview.targetPath);
          }
          expect(database.rowsFor(sourceId).map((row) => row.relativeLocatorKey)).toEqual(['b.md']);
          expect(retired).toHaveBeenCalledExactlyOnceWith([
            { sourcePath, size: 1024, mtimeMs: 100, recipeVersion: 'waveform-test' },
          ]);
          expect(
            (await storage.product.readDeviceSourceState()).pendingTrashCleanup,
          ).toBeUndefined();
          expect(
            (await store.product.readDomainSnapshot()).items.some(
              (entry) => entry.itemId === target.itemId,
            ),
          ).toBe(false);
        }
        expect(trash).toHaveBeenCalledTimes(1);
      } finally {
        await runtime.dispose();
        await database.dispose();
      }
    },
  );
  it('Related physical selection reuses committed Items, admits uncovered FILE once and keeps admission after relation projection failure', async () => {
    const files = new Set(['/directory/a.md', '/directory/b.md', '/outside/c.md']);
    const f = relinkFixtureHost(new Map([['/directory', ['a.md', 'b.md']]]), files);
    const pick = vi.fn<() => Promise<readonly string[]>>().mockResolvedValue([]);
    f.capability.pickProductFiles = pick;
    const store = new MemoryPortableStore(),
      database = new FakeDatabase();
    let failRelation = false;
    const request = database.request.bind(database);
    vi.spyOn(database, 'request').mockImplementation(async (operation, payload) => {
      const input = payload as { kind?: string; payload?: unknown };
      if (
        failRelation &&
        input.kind === 'commit-knowledge-mutation' &&
        (input.payload as any).domainOperations.some(
          (entry: any) => entry.kind === 'ADD_RELATED_ITEM',
        )
      ) {
        failRelation = false;
        throw new Error('TEST_RELATED_PROJECTION_FAILURE');
      }
      return request(operation, payload);
    });
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: f.capability,
    });
    try {
      const directory = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/directory' },
      });
      await runtime.ingestSource(directory);
      const snapshot = await store.product.readDomainSnapshot();
      const a = snapshot.items.find((item) => item.relativeLocatorKey === 'a.md')!;
      const b = snapshot.items.find((item) => item.relativeLocatorKey === 'b.md')!;
      const beforeCancel = store.artifacts.length;
      expect(await runtime.relatedItems.addPhysicalRelatedItems(a.itemId)).toBe(false);
      expect(store.artifacts).toHaveLength(beforeCancel);
      f.acquire.mockClear();
      pick.mockResolvedValue(['/directory/b.md']);
      expect(await runtime.relatedItems.addPhysicalRelatedItems(a.itemId)).toBe(true);
      expect(f.acquire).not.toHaveBeenCalled();
      expect((await store.product.readDomainSnapshot()).relatedItemPairs).toHaveLength(1);
      pick.mockResolvedValue(['/outside/c.md']);
      failRelation = true;
      await expect(runtime.relatedItems.addPhysicalRelatedItems(a.itemId)).rejects.toThrow(
        'TEST_RELATED_PROJECTION_FAILURE',
      );
      const admitted = await store.product.readDomainSnapshot();
      const c = admitted.items.find((item) => item.relativeLocatorKey === 'c.md')!;
      expect(c).toBeDefined();
      expect(admitted.sources.find((source) => source.sourceId === c.sourceId)?.targetKind).toBe(
        'FILE',
      );
      expect(
        (await new ProductWorkerBridge(database).readItemsById([c.itemId]))[0]?.continuity,
      ).toBe('PRESENT');
      const acquired = sourceAcquisitions(f.acquire).length;
      expect(await runtime.relatedItems.addPhysicalRelatedItems(a.itemId)).toBe(true);
      expect(sourceAcquisitions(f.acquire)).toHaveLength(acquired);
      expect((await store.product.readDomainSnapshot()).items.map((item) => item.itemId)).toEqual(
        expect.arrayContaining([a.itemId, b.itemId, c.itemId]),
      );
      expect((await store.product.readDomainSnapshot()).relatedItemPairs).toHaveLength(2);
      pick.mockResolvedValue(['/directory/b.md', '/outside/c.md']);
      await runtime.relatedItems.addPhysicalRelatedItems(a.itemId);
      expect((await store.product.readDomainSnapshot()).relatedItemPairs).toHaveLength(2);
      pick.mockRejectedValue(new Error('INVALID_NATIVE_TARGET'));
      await expect(runtime.relatedItems.addPhysicalRelatedItems(a.itemId)).rejects.toThrow(
        'INVALID_NATIVE_TARGET',
      );
      expect((await store.product.readDomainSnapshot()).relatedItemPairs).toHaveLength(2);

      // A later admission failure must preserve earlier committed files without a partial relation batch.
      files.add('/outside/d.md');
      files.add('/outside/e.md');
      const resolveRegistration = f.capability.resolveRegistration;
      let rejectLastFile = true;
      f.capability.resolveRegistration = async (binding, existing) => {
        if (rejectLastFile && binding.locator === '/outside/e.md')
          throw new Error('TEST_LAST_FILE_ADMISSION_FAILED');
        return resolveRegistration(binding, existing);
      };
      pick.mockResolvedValue(['/outside/d.md', '/outside/e.md']);
      await expect(runtime.relatedItems.addPhysicalRelatedItems(a.itemId)).rejects.toThrow(
        'TEST_LAST_FILE_ADMISSION_FAILED',
      );
      const partial = await store.product.readDomainSnapshot();
      const d = partial.items.find((item) => item.relativeLocatorKey === 'd.md')!;
      expect(d).toBeDefined();
      expect(
        (await new ProductWorkerBridge(database).readItemsById([d.itemId]))[0]?.continuity,
      ).toBe('PRESENT');
      expect(partial.relatedItemPairs).toHaveLength(2);
      rejectLastFile = false;
      expect(await runtime.relatedItems.addPhysicalRelatedItems(a.itemId)).toBe(true);
      const retried = await store.product.readDomainSnapshot();
      expect(retried.items.filter((item) => item.relativeLocatorKey === 'd.md')).toEqual([d]);
      expect(retried.relatedItemPairs).toHaveLength(4);
      await runtime.relatedItems.removeRelatedItem(a.itemId, d.itemId);
      const unlinkedPair = await store.product.readDomainSnapshot();
      expect(unlinkedPair.relatedItemPairs).toHaveLength(3);
      expect(unlinkedPair.items).toEqual(retried.items);
      expect(unlinkedPair.sources).toEqual(retried.sources);
      expect(files.has('/outside/d.md')).toBe(true);

      let closePicker!: (paths: readonly string[]) => void;
      pick.mockImplementation(
        () =>
          new Promise((resolvePending) => {
            closePicker = resolvePending;
          }),
      );
      const afterClose = runtime.relatedItems.addPhysicalRelatedItems(a.itemId);
      await runtime.dispose();
      closePicker(['/directory/b.md']);
      await expect(afterClose).rejects.toThrow('PRODUCT_SOURCE_INGESTION_RUNTIME_DISPOSED');
      expect(await store.product.readDomainSnapshot()).toEqual(unlinkedPair);
    } finally {
      await runtime.dispose();
    }
  });
  it('relinks the same Item across DIRECTORY and uncovered FILE owners, retires an empty FILE and converges each target once', async () => {
    const directories = new Map([['/directory', ['a.md']]]),
      files = new Set(['/old/file.md', '/directory/a.md', '/outside/new.md']);
    const f = relinkFixtureHost(directories, files),
      store = new MemoryPortableStore();
    const database = new FakeDatabase();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: f.capability,
    });
    try {
      const old = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/old/file.md' },
        enabled: true,
      });
      const directory = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/directory' },
        enabled: true,
      });
      await runtime.ingestSource(old);
      await runtime.ingestSource(directory);
      const itemId = (await store.product.readDomainSnapshot()).items.find(
        (item) => item.sourceId === old,
      )!.itemId;
      // Publication of prior commits is asynchronous; test this command's durable delta,
      // not whether an older committed artifact happened to reach transport during the command.
      const writes = (await store.product.readC01RuntimeState())!.lastDeltaSequence,
        scans = sourceAcquisitions(f.acquire).length;
      await expect(
        runtime.relinkProductTargets([{ itemId, path: '/directory/a.md' }]),
      ).rejects.toThrow('PRODUCT_RELINK_TARGET_OCCUPIED');
      expect((await store.product.readC01RuntimeState())!.lastDeltaSequence).toBe(writes);
      expect(sourceAcquisitions(f.acquire)).toHaveLength(scans);
      directories.set('/directory', ['a.md', 'moved.md']);
      files.add('/directory/moved.md');
      await runtime.relinkProductTargets([{ itemId, path: '/directory/moved.md' }]);
      expect(sourceAcquisitions(f.acquire)).toHaveLength(scans + 1);
      let snapshot = await store.product.readDomainSnapshot();
      expect(snapshot.items.find((item) => item.itemId === itemId)).toMatchObject({
        sourceId: directory,
        relativeLocatorKey: 'moved.md',
      });
      expect(snapshot.sources.some((source) => source.sourceId === old)).toBe(false);
      expect(database.rowsFor(directory).find((item) => item.itemId === itemId)?.presence).toBe(
        'PRESENT',
      );
      expect(files.has('/old/file.md')).toBe(true);
      await runtime.relinkProductTargets([{ itemId, path: '/outside/new.md' }]);
      snapshot = await store.product.readDomainSnapshot();
      const relocated = snapshot.items.find((item) => item.itemId === itemId)!;
      expect(relocated.sourceId).not.toBe(directory);
      expect(
        snapshot.sources.find((source) => source.sourceId === relocated.sourceId)?.targetKind,
      ).toBe('FILE');
      expect(sourceAcquisitions(f.acquire)).toHaveLength(scans + 2);
      expect(database.rowsFor(directory).some((item) => item.itemId === itemId)).toBe(false);
      const fileSource = relocated.sourceId;
      files.add('/outside/renamed.md');
      await runtime.relinkProductTargets([{ itemId, path: '/outside/renamed.md' }]);
      expect(
        (await store.product.readDomainSnapshot()).items.find((item) => item.itemId === itemId),
      ).toMatchObject({ sourceId: fileSource, relativeLocatorKey: 'renamed.md' });
      expect(sourceAcquisitions(f.acquire)).toHaveLength(scans + 3);
    } finally {
      await runtime.dispose();
    }
  });

  it('preserves a linked cover through tracked and uncovered native Vault moves using exact file hints', async () => {
    const directories = new Map([
      ['/vault/A', ['cover.png']],
      ['/vault/B', []],
    ]);
    const files = new Set(['/vault/A/cover.png']);
    const fixture = relinkFixtureHost(directories, files);
    const store = new MemoryPortableStore();
    let observe!: (event: ProductSourceVaultObservationEvent) => void | Promise<void>;
    const acquire = vi.fn<ProductSourceHostCapabilities['acquire']>(async function* (...args) {
      const outcome = await collectAcquisition(fixture.capability.acquire(...args));
      if (outcome.status !== 'candidate') {
        yield outcome;
        return;
      }
      const changes = args[3]?.changes;
      const items = (
        changes
          ? outcome.candidate.items.filter(({ relativeLocatorKey }) =>
              changes.some(
                (hint) =>
                  hint.relativeLocatorKey === relativeLocatorKey &&
                  hint.expectedPresence === 'PRESENT',
              ),
            )
          : outcome.candidate.items
      ).map(({ markdown: _markdown, ...item }) => ({ ...item, assetKind: 'OTHER_FILE' as const }));
      yield {
        ...outcome,
        candidate: {
          ...outcome.candidate,
          items,
          ...(changes
            ? {
                negativeAdmission: 'NONE' as const,
                confirmedAbsentLocatorKeys: changes
                  .filter((hint) => hint.expectedPresence === 'ABSENT')
                  .map((hint) => hint.relativeLocatorKey),
              }
            : {}),
        },
      };
    });
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      ...productOptions(new FakeDatabase()),
      host: {
        ...fixture.capability,
        acquire,
        async resolveRegistration(input, existing) {
          const locator = input.locator;
          const { externalLocator: _externalLocator, ...resolved } =
            await fixture.capability.resolveRegistration(
              { kind: 'EXTERNAL_ABSOLUTE', locator: `/vault/${locator}` },
              existing,
            );
          return {
            ...resolved,
            kind: 'VAULT_RELATIVE',
            portableVaultLocator: parseRelativeLocatorKey(locator),
          };
        },
        createVaultObservation(callback) {
          observe = callback;
          return { async replaceSources() {}, dispose() {} };
        },
      },
    });
    try {
      const mount = (locator: string) =>
        registerMountedSource(runtime, {
          binding: { kind: 'VAULT_RELATIVE', locator },
          enabled: true,
        });
      const a = await mount('A');
      const b = await mount('B');
      await runtime.ingestSource(a);
      await runtime.ingestSource(b);
      const product = fixtureProducts.get(runtime)!;
      const itemId = (await product.readDomainSnapshot()).items.find(
        ({ sourceId }) => sourceId === a,
      )!.itemId;
      const board = await product.mutateIkuKanban({ type: 'board.create', name: 'Vault moves' });
      const list = await product.mutateIkuKanban({
        type: 'list.create',
        boardId: board.id,
        name: 'Cards',
      });
      const card = await product.mutateIkuKanban({
        type: 'card.create',
        listId: list.id,
        title: 'Cover',
      });
      const cover = await product.addIkuKanbanAttachment({
        id: crypto.randomUUID(),
        cardId: card.id,
        itemId,
        filename: 'cover.png',
        relPath: 'links/cover.png',
        localPath: '/vault/A/cover.png',
        purpose: 'reference',
        mime: 'image/png',
        size: null,
        sourceUrl: null,
        sourceTitle: null,
      });
      await product.mutateIkuKanban({
        type: 'card.update',
        id: card.id,
        patch: { coverAttachmentId: cover.id },
      });

      for (const [from, to, previousSourceId, destinationSourceId] of [
        ['A', 'B', a, b],
        ['B', 'Untracked', b, undefined],
      ] as const) {
        files.delete(`/vault/${from}/cover.png`);
        files.add(`/vault/${to}/cover.png`);
        directories.set(`/vault/${from}`, []);
        if (destinationSourceId) directories.set(`/vault/${to}`, ['cover.png']);
        acquire.mockClear();
        const loc = parseRelativeLocatorKey('cover.png');
        await observe({
          kind: 'SOURCE_LAYOUT_RENAMED',
          updates: [],
          trustedMove: {
            oldPath: parseRelativeLocatorKey(`${from}/cover.png`),
            newPath: parseRelativeLocatorKey(`${to}/cover.png`),
          },
          fileMove: {
            previousSourceId,
            previousLocator: loc,
            ...(destinationSourceId
              ? { destination: { sourceId: destinationSourceId, locator: loc } }
              : {}),
          },
        });
        const snapshot = await product.readDomainSnapshot();
        expect(snapshot.items).toHaveLength(1);
        const moved = snapshot.items.find((item) => item.itemId === itemId)!;
        expect(moved.sourceId).not.toBe(previousSourceId);
        if (destinationSourceId) expect(moved.sourceId).toBe(destinationSourceId);
        else
          expect(
            snapshot.sources.find(({ sourceId }) => sourceId === moved.sourceId),
          ).toMatchObject({ targetKind: 'FILE', vaultLocator: `${to}/cover.png` });
        const reads = sourceAcquisitions(acquire);
        expect(reads).toHaveLength(2);
        expect(reads.every(([, , , intent]) => intent?.kind === 'ITEM_HINTS')).toBe(true);
        expect(await product.getIkuKanbanAttachment(cover.id)).toMatchObject({ itemId });
        expect((await product.getIkuKanbanCard(card.id))?.coverAttachmentId).toBe(cover.id);
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('locates one explicitly selected child directory with retained Item identities and leaves siblings at the original root', async () => {
    const directories = new Map([
      ['/base', ['合同/a.md', '合同/missing.md', '图片/pic.md']],
      ['/found', ['a.md']],
    ]);
    const files = new Set(['/base/合同/a.md', '/base/合同/missing.md', '/base/图片/pic.md']);
    const f = relinkFixtureHost(directories, files),
      store = new MemoryPortableStore();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      ...productOptions(new FakeDatabase()),
      host: f.capability,
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/base' },
        enabled: true,
      });
      await runtime.ingestSource(sourceId);
      const original = await store.product.readDomainSnapshot();
      const members = original.items
        .filter((item) => item.relativeLocatorKey.startsWith('合同/'))
        .map((item) => ({
          itemId: item.itemId,
          relativeLocatorKey: item.relativeLocatorKey.slice('合同/'.length),
        }));
      const request = {
        recordedPath: '/base/合同',
        targetKind: 'DIRECTORY' as const,
        items: members,
      };
      const product = fixtureProducts.get(runtime)!;
      const board = await product.mutateIkuKanban({ type: 'board.create', name: 'Attachments' });
      const list = await product.mutateIkuKanban({
        type: 'list.create',
        boardId: board.id,
        name: 'Files',
      });
      const card = await product.mutateIkuKanban({
        type: 'card.create',
        listId: list.id,
        title: 'Client',
      });
      const metadata = (filename: string, scope: string) => ({
        id: crypto.randomUUID(),
        cardId: card.id,
        filename,
        relPath: `links/${filename}`,
        localPath: `/base/${scope}`,
        sourceId,
        relativeScopeKey: scope,
        mime: 'inode/directory',
        size: null,
        purpose: 'reference' as const,
        sourceUrl: null,
        sourceTitle: null,
      });
      const root = await product.addIkuKanbanAttachment(metadata('客户资料', ''));
      const child = metadata('合同', '合同'),
        sibling = metadata('图片', '图片');
      await product.syncIkuKanbanFolderAttachments(root.id, [
        { attachment: child, relativePath: '合同' },
        { attachment: sibling, relativePath: '图片' },
        ...members.map((item) => ({
          attachment: {
            ...metadata(item.relativeLocatorKey, ''),
            sourceId: null,
            itemId: item.itemId,
            relativeScopeKey: null,
            mime: 'text/markdown',
          },
          relativePath: `合同/${item.relativeLocatorKey}`,
        })),
      ]);
      const { createKanbanAttachmentActions } =
        await import('@/platform/obsidian/kanban-attachment-actions');
      const actions = createKanbanAttachmentActions(
        product,
        {
          absoluteTargetPath: (path: string) => path.replaceAll('\\', '/'),
          recordedAttachmentPath: (attachment: { localPath: string }) => attachment.localPath,
        } as never,
        {} as never,
        new AbortController().signal,
        runtime,
        (work) => work(),
      );
      const writes = store.artifacts.length;
      expect(await actions.locateAttachment(card.id, child.id, new AbortController().signal)).toBe(
        false,
      );
      expect(store.artifacts).toHaveLength(writes);
      files.delete('/base/合同/a.md');
      files.delete('/base/合同/missing.md');
      files.add('/found/a.md');
      f.pick.mockResolvedValue('/found');
      expect(await actions.locateAttachment(card.id, child.id, new AbortController().signal)).toBe(
        true,
      );
      const recovered = (await product.getIkuKanbanAttachment(child.id))!;
      const found = { sourceId: recovered.sourceId! };
      const after = await store.product.readDomainSnapshot();
      for (const item of members)
        expect(after.items.find((row) => row.itemId === item.itemId)).toMatchObject({
          sourceId: found.sourceId,
          relativeLocatorKey: item.relativeLocatorKey,
        });
      expect(after.items.find((row) => row.relativeLocatorKey === '图片/pic.md')).toEqual(
        original.items.find((row) => row.relativeLocatorKey === '图片/pic.md'),
      );
      expect(after.sources.find((row) => row.sourceId === sourceId)?.externalLocator).toBe('/base');
      expect(after.items).toHaveLength(original.items.length);
      expect((await product.getIkuKanbanAttachment(root.id))?.sourceId).toBe(sourceId);
      expect((await product.getIkuKanbanAttachment(sibling.id))?.sourceId).toBe(sourceId);
      expect(recovered).toMatchObject({ directLink: false, relativeScopeKey: '' });
      expect((await product.readDeviceSourceState()).sources[found.sourceId]?.enabled).toBe(true);
      directories.set('/found', ['a.md', 'later.md']);
      files.add('/found/later.md');
      await runtime.ingestSource(parseSourceId(found.sourceId));
      await actions.synchronizeSource({
        sourceId: parseSourceId(found.sourceId),
        revision: 3,
        scopeResult: 'COMPLETE_SUCCESS',
      });
      expect(
        (await product.getIkuKanbanCard(card.id))!.attachments.some(
          (row) => row.filename === 'later.md',
        ),
      ).toBe(true);
      directories.set('/occupied', ['a.md']);
      files.add('/occupied/a.md');
      const occupied = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/occupied' },
        enabled: true,
      });
      await runtime.ingestSource(occupied);
      const beforeConflict = await product.readDomainSnapshot(),
        writesBeforeConflict = store.artifacts.length;
      f.pick.mockResolvedValue('/occupied');
      await expect(runtime.locateProductTarget(request)).rejects.toThrow(
        'PRODUCT_RELINK_TARGET_OCCUPIED',
      );
      expect(await product.readDomainSnapshot()).toEqual(beforeConflict);
      expect(store.artifacts).toHaveLength(writesBeforeConflict);
      await product.mutateIkuKanban({ type: 'attachment.delete', id: root.id });
      await runtime.refreshSourceConsumers();
      expect((await product.getIkuKanbanCard(card.id))!.attachments).toEqual([]);
      expect((await product.readDeviceSourceState()).sources[found.sourceId]?.enabled).toBe(false);
      await product.undoIkuKanban(board.id);
      expect((await product.getIkuKanbanAttachment(child.id))?.sourceId).toBe(found.sourceId);
      expect(
        (await product.getIkuKanbanCard(card.id))!.attachments.some(
          (row) => row.filename === 'later.md',
        ),
      ).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });
  it('reports only the recorded path; manual Cancel/occupied targets are read-only and successful relocation keeps Related identity', async () => {
    const directories = new Map([['/base', ['old/a.md', 'old/b.md', 'old/c.md', 'c.md']]]);
    const files = new Set(['/base/old/a.md', '/base/old/b.md', '/base/old/c.md', '/base/c.md']);
    const f = relinkFixtureHost(directories, files),
      store = new MemoryPortableStore();
    const database = new FakeDatabase();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: f.capability,
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/base' },
        enabled: true,
      });
      await runtime.ingestSource(sourceId);
      const itemId = (await store.product.readDomainSnapshot()).items.find(
        (item) => item.relativeLocatorKey === 'old/a.md',
      )!.itemId;
      const otherId = (await store.product.readDomainSnapshot()).items.find(
        (item) => item.relativeLocatorKey === 'c.md',
      )!.itemId;
      await runtime.relatedItems.addRelatedItems(itemId, [otherId]);
      const relatedPairs = (await store.product.readDomainSnapshot()).relatedItemPairs;
      files.delete('/base/old/a.md');
      files.delete('/base/old/b.md');
      files.delete('/base/old/c.md');
      files.add('/base/a.md');
      files.add('/base/b.md');
      await runtime.ingestSource(sourceId);
      const writes = store.artifacts.length,
        scans = sourceAcquisitions(f.acquire).length;
      const recovery = await runtime.queryProductTargetRecovery(sourceId, itemId);
      expect(recovery).toEqual({ sourceId, itemId, targetKind: 'FILE', oldPath: '/base/old/a.md' });
      expect(
        (await store.product.readDomainSnapshot()).items.find((item) => item.itemId === itemId)
          ?.relativeLocatorKey,
      ).toBe('old/a.md');
      expect(await runtime.locateProductTarget(sourceId, itemId)).toBe(false);
      expect(await runtime.openResolvedProductTarget(sourceId)).toBe(true);
      expect(f.open.mock.calls.map((call) => call)).toEqual([['/base']]);
      expect(await runtime.openResolvedProductTarget(sourceId, '', itemId)).toBe(false);
      expect(store.artifacts).toHaveLength(writes);
      expect(sourceAcquisitions(f.acquire)).toHaveLength(scans);
      f.pick.mockResolvedValue('/base/c.md');
      await expect(runtime.locateProductTarget(sourceId, itemId)).rejects.toThrow(
        'PRODUCT_RELINK_TARGET_OCCUPIED',
      );
      expect(store.artifacts).toHaveLength(writes);
      expect(sourceAcquisitions(f.acquire)).toHaveLength(scans);
      f.pick.mockResolvedValue('/base/a.md');
      await runtime.locateProductTarget(sourceId, itemId);
      expect(
        sourceAcquisitions(f.acquire)
          .slice(scans)
          .filter((call) => !call[3]),
      ).toHaveLength(1);
      expect(
        (await store.product.readDomainSnapshot()).items.find((item) => item.itemId === itemId),
      ).toMatchObject({ sourceId, relativeLocatorKey: 'a.md' });
      expect((await store.product.readDomainSnapshot()).relatedItemPairs).toEqual(relatedPairs);
    } finally {
      await runtime.dispose();
    }
  });
  it('Related and Source mutations use one writer without acquisition and Unlink removes touching pairs', async () => {
    const portableStore = new MemoryPortableStore();
    const baseHost = host();
    const acquire = vi.fn(baseHost.acquire);
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      ...productOptions(new FakeDatabase()),
      host: { ...baseHost, acquire },
    });
    try {
      const first = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
        enabled: true,
      });
      const second = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Other' },
        enabled: true,
      });
      await runtime.ingestSource(first);
      await runtime.ingestSource(second);
      const snapshot = await portableStore.product.readDomainSnapshot();
      const a = snapshot.items.find((item) => item.sourceId === first)!.itemId;
      const b = snapshot.items.find((item) => item.sourceId === second)!.itemId;
      const scans = sourceAcquisitions(acquire).length;
      let inFlight = 0,
        peak = 0;
      const commit = portableStore.product.commitKnowledgeMutation.bind(portableStore.product);
      vi.spyOn(portableStore.product, 'commitKnowledgeMutation').mockImplementation(
        async (mutation) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          try {
            await Promise.resolve();
            return await commit(mutation);
          } finally {
            inFlight--;
          }
        },
      );
      await Promise.all([
        runtime.relatedItems.addRelatedItems(b, [a]),
        runtime.registerSource({
          binding: { kind: 'VAULT_RELATIVE', locator: 'Third' },
          enabled: false,
        }),
      ]);
      expect(peak).toBe(1);
      expect(sourceAcquisitions(acquire)).toHaveLength(scans);
      expect((await portableStore.product.readDomainSnapshot()).relatedItemPairs).toHaveLength(1);
      await runtime.relatedItems.removeRelatedItem(a, b);
      expect((await portableStore.product.readDomainSnapshot()).items).toHaveLength(2);
      await runtime.relatedItems.addRelatedItems(a, [b]);
      await runtime.unlinkDirectorySource(first);
      expect((await portableStore.product.readDomainSnapshot()).relatedItemPairs).toEqual([]);
      const remaining = (await portableStore.product.readDomainSnapshot()).items;
      expect(remaining.some((item) => item.itemId === b)).toBe(true);
      expect(remaining.some((item) => item.sourceId === first || item.itemId === a)).toBe(false);
    } finally {
      await runtime.dispose();
    }
  });
  it.each(['Main', 'publication'] as const)(
    'converges DIRECTORY retirement after %s failure without a second truth',
    async (failure) => {
      class FailingMain extends FakeDatabase {
        rejectRetirement = false;
        override async request<T>(operation: string, payload?: unknown): Promise<T> {
          const envelope = payload as any;
          if (
            this.rejectRetirement &&
            envelope.kind === 'commit-knowledge-mutation' &&
            envelope.payload.domainOperations.some(
              (op: any) => op.kind === 'RETIRE_PHYSICAL_SOURCE',
            )
          ) {
            this.rejectRetirement = false;
            throw new Error('MAIN_FAILED');
          }
          return super.request<T>(operation, payload);
        }
      }
      const database = new FailingMain(),
        store = new MemoryPortableStore();
      const options = {
        libraryId: createLibraryId(),
        portableStore: store,
        mainFixture: new MainFixture(),
        host: host(),
        ...productOptions(database),
      };
      let runtime = await createRuntime(options);
      try {
        const sourceId = await registerMountedSource(runtime, {
          binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
        });
        await runtime.ingestSource(sourceId);
        const before = await store.product.readDomainSnapshot(),
          c01Before = await store.product.readC01RuntimeState();
        if (failure === 'Main') {
          database.rejectRetirement = true;
          await expect(runtime.unlinkDirectorySource(sourceId)).rejects.toThrow('MAIN_FAILED');
          expect(await store.product.readDomainSnapshot()).toEqual(before);
          expect(await store.product.readC01RuntimeState()).toMatchObject({
            writerId: c01Before!.writerId,
            lastDeltaSequence: c01Before!.lastDeltaSequence,
            frontierStateVector: c01Before!.frontierStateVector,
          });
          expect(database.rowsFor(sourceId)).toHaveLength(1);
        } else store.failNextPublish = true;
        await runtime.unlinkDirectorySource(sourceId);
        expect(database.rowsFor(sourceId)).toEqual([]);
        expect((await store.product.readDeviceSourceState()).sources[sourceId]).toBeUndefined();
        expect(await store.product.readSourceRetirements()).toEqual([
          { sourceId, targetKind: 'DIRECTORY' },
        ]);
        const committedSequence = (await store.product.readC01RuntimeState())!.lastDeltaSequence;
        await runtime.dispose();
        runtime = await createRuntime(options);
        await runtime.unlinkDirectorySource(sourceId);
        await runtime.unlinkDirectorySource(sourceId);
        expect((await store.product.readC01RuntimeState())!.lastDeltaSequence).toBe(
          committedSequence,
        );
        expect((await store.product.readDomainSnapshot()).sources).toEqual([]);
        await expect(runtime.ingestSource(sourceId)).resolves.toMatchObject({
          status: 'STALE_DISCARDED',
        });
      } finally {
        await runtime.dispose();
        await database.dispose();
      }
    },
  );

  it('never infers retirement from UNKNOWN or retired FILE and isolates Search handoff failure', async () => {
    const portableStore = new MemoryPortableStore();
    const database = new FakeDatabase();
    const baseHost = host();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      ...productOptions(database),
      onPhysicalSourceRetired: async () => {
        throw new Error('TEST_SEARCH_HANDOFF_FAILED');
      },
      host: {
        ...baseHost,
        async resolveRegistration(input, existing) {
          const resolved = await baseHost.resolveRegistration(input, existing);
          return input.locator === 'a.md'
            ? { ...resolved, targetKind: 'FILE', fileLocatorKey: parseRelativeLocatorKey('a.md') }
            : resolved;
        },
      },
    });
    try {
      const file = await runtime.registerSource({
        binding: { kind: 'VAULT_RELATIVE', locator: 'a.md' },
        enabled: false,
      });
      await applyFixtureOperations(portableStore, [
        { kind: 'RETIRE_PHYSICAL_SOURCE', sourceId: file },
      ]);
      const writes = portableStore.artifacts.length;
      await expect(runtime.unlinkDirectorySource(file)).rejects.toThrow(
        'UNLINK_DIRECTORY_REQUIRED',
      );
      await expect(runtime.unlinkDirectorySource(createSourceId())).rejects.toThrow(
        'NOT_REGISTERED',
      );
      expect(portableStore.artifacts).toHaveLength(writes);
      const directory = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
        enabled: true,
      });
      await runtime.ingestSource(directory);
      await expect(runtime.unlinkDirectorySource(directory)).resolves.toBeUndefined();
      expect(database.rowsFor(directory)).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it('preserves Source/Item identity and revisions across Missing, runtime reopen and reappearance', async () => {
    const libraryId = createLibraryId();
    const portableStore = new MemoryPortableStore();
    const mainFixture = new MainFixture();
    const database = new FakeDatabase();
    const baseHost = host();
    let present = true;
    const testHost: ProductSourceHostCapabilities = {
      ...baseHost,
      async *acquire(source, device, shadows, intent, prior) {
        const outcome = await collectAcquisition(
          baseHost.acquire(source, device, shadows, intent, prior),
        );
        {
          yield outcome.status === 'candidate' && !present
            ? { status: 'candidate', candidate: { ...outcome.candidate, items: [] } }
            : outcome;
          return;
        }
      },
    };
    const inputs = {
      libraryId,
      portableStore,
      mainFixture,
      host: testHost,
      ...productOptions(database),
    };
    let runtime = await createRuntime(inputs);
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
        enabled: true,
      });
      await runtime.ingestSource(sourceId);
      const before = await portableStore.product.readDomainSnapshot();
      const itemId = before.items[0]!.itemId;
      present = false;
      const missing = await runtime.ingestSource(sourceId);
      expect(database.rowsFor(sourceId)).toEqual([
        expect.objectContaining({ itemId, presence: 'MISSING_ON_DEVICE' }),
      ]);
      expect((await portableStore.product.readDomainSnapshot()).items).toEqual(before.items);
      await runtime.dispose();
      runtime = await createRuntime(inputs);
      present = true;
      const returned = await runtime.ingestSource(sourceId);
      expect(returned.status).toBe('COMMITTED');
      if (missing.status === 'COMMITTED' && returned.status === 'COMMITTED')
        expect(returned.revision).toBeGreaterThan(missing.revision);
      expect((await portableStore.product.readDomainSnapshot()).items).toEqual(before.items);
      expect(database.rowsFor(sourceId)).toEqual([
        expect.objectContaining({ itemId, presence: 'PRESENT' }),
      ]);
    } finally {
      await runtime.dispose();
    }
  });

  it('unlinks DIRECTORY through existing retirement while rejecting FILE before writes and never trashing bytes', async () => {
    const portableStore = new MemoryPortableStore();
    const mainFixture = new MainFixture();
    const libraryId = createLibraryId();
    const database = new FakeDatabase();
    const baseHost = host();
    const trash = vi.fn(baseHost.systemTrashTarget);
    const retired: SourceId[] = [];
    const runtime = await createRuntime({
      libraryId,
      portableStore,
      mainFixture,
      ...productOptions(database),
      onPhysicalSourceRetired: (sourceId) => {
        retired.push(sourceId);
      },
      host: {
        ...baseHost,
        systemTrashTarget: trash,
        async resolveRegistration(input, existing) {
          const resolved = await baseHost.resolveRegistration(input, existing);
          return input.locator === 'a.md'
            ? { ...resolved, targetKind: 'FILE', fileLocatorKey: parseRelativeLocatorKey('a.md') }
            : resolved;
        },
      },
    });
    try {
      const directory = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
        enabled: true,
      });
      await runtime.ingestSource(directory);
      const file = await runtime.registerSource({
        binding: { kind: 'VAULT_RELATIVE', locator: 'a.md' },
        enabled: false,
      });
      const before = await portableStore.product.readDomainSnapshot();
      const writes = portableStore.artifacts.length;
      await expect(runtime.unlinkDirectorySource(file)).rejects.toThrow(
        'UNLINK_DIRECTORY_REQUIRED',
      );
      expect(portableStore.artifacts).toHaveLength(writes);
      expect(await portableStore.product.readDomainSnapshot()).toEqual(before);
      await runtime.unlinkDirectorySource(directory);
      const after = await portableStore.product.readDomainSnapshot();
      expect(after.sources.map((source) => source.sourceId)).toEqual([file]);
      expect(after.items.some((item) => item.sourceId === directory)).toBe(false);
      expect(after.mounts.some((mount) => mount.sourceId === directory)).toBe(false);
      expect(database.rowsFor(directory)).toEqual([]);
      const device = await portableStore.product.readDeviceSourceState();
      expect(device.sources[directory]).toBeUndefined();
      expect(device.sources[file]).toBeDefined();
      expect(retired).toEqual([directory]);
      expect(trash).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps standalone FILE identity, exact binding and Space membership across one trusted Vault rename convergence', async () => {
    const libraryId = createLibraryId();
    const portableStore = new MemoryPortableStore();
    const mainFixture = new MainFixture();
    const database = new FakeDatabase();
    const baseHost = host();
    let onVaultEvent:
      | ((event: ProductSourceVaultObservationEvent) => void | Promise<void>)
      | undefined;
    let acquisitions = 0;
    const resolveRoute = vi.fn(baseHost.resolveRuntimeRoute);
    const runtime = await createRuntime({
      libraryId,
      portableStore,
      mainFixture,
      ...productOptions(database),
      host: {
        ...baseHost,
        resolveRuntimeRoute: resolveRoute,
        async resolveRegistration(input) {
          if (input.kind !== 'VAULT_RELATIVE') throw new Error('EXPECTED_VAULT');
          return {
            kind: 'VAULT_RELATIVE',
            targetKind: 'FILE',
            fileLocatorKey: parseRelativeLocatorKey(input.locator.split('/').at(-1)),
            portableVaultLocator: parseRelativeLocatorKey(input.locator),
            devicePhysicalRoot: `/vault/${input.locator}`,
            comparisons: [],
          };
        },
        async *acquire(source, device, _shadows, _intent, priorItems) {
          if (device.stage === 'DISCOVERY' && priorItems !== undefined) acquisitions += 1;
          if (device.route?.kind !== 'VAULT_API') throw new Error('EXPECTED_EXACT_ROUTE');
          const locator = parseRelativeLocatorKey(
            device.route.currentVaultLocator.split('/').at(-1),
          );
          {
            yield {
              status: 'candidate',
              candidate: {
                source,
                availability: 'AVAILABLE',
                binding: {
                  kind: 'VAULT_RELATIVE',
                  targetKind: 'FILE',
                  locator: device.route.currentVaultLocator,
                  locatorKey: device.route.currentVaultLocator,
                },
                scopeResult: 'COMPLETE_SUCCESS',
                negativeAdmission: 'CONFIRMED_LOCAL_ABSENCE',
                items: [
                  {
                    relativeLocator: locator,
                    relativeLocatorKey: locator,
                    assetKind: 'MARKDOWN',
                    markdown: { status: 'NONE', inlineTags: [] },
                  },
                ],
              },
            };
            return;
          }
        },
        createVaultObservation(callback) {
          onVaultEvent = callback;
          return { async replaceSources() {}, dispose() {} };
        },
      },
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'one.md' },
        enabled: true,
      });
      const before = await portableStore.product.readDomainSnapshot();
      const itemId = before.items.find((item) => item.sourceId === sourceId)!.itemId;
      const beforeCount = acquisitions;
      await onVaultEvent?.({
        kind: 'SOURCE_LAYOUT_RENAMED',
        trustedMove: {
          oldPath: parseRelativeLocatorKey('one.md'),
          newPath: parseRelativeLocatorKey('Folder/renamed.md'),
        },
        updates: [
          {
            sourceId,
            vaultLocator: parseRelativeLocatorKey('Folder/renamed.md'),
            devicePhysicalRoot: '/vault/Folder/renamed.md',
            comparisons: [],
          },
        ],
      });
      const after = await portableStore.product.readDomainSnapshot();
      expect(after.sources).toHaveLength(1);
      expect(after.sources[0]).toMatchObject({
        sourceId,
        targetKind: 'FILE',
        parentSourceId: null,
        vaultLocator: 'Folder/renamed.md',
      });
      expect(after.items).toEqual([{ itemId, sourceId, relativeLocatorKey: 'renamed.md' }]);
      expect(after.mounts).toEqual(before.mounts);
      expect(acquisitions - beforeCount).toBe(1);
      expect(resolveRoute).toHaveBeenCalledWith(
        '/vault/Folder/renamed.md',
        'FILE',
        expect.objectContaining({ vaultLocator: 'Folder/renamed.md' }),
      );
      const device = await portableStore.product.readDeviceSourceState();
      expect(device.sources[sourceId]?.binding?.locator).toBe('Folder/renamed.md');
      expect(database.rowsFor(sourceId)).toEqual([
        expect.objectContaining({ itemId, relativeLocatorKey: 'renamed.md' }),
      ]);
    } finally {
      await runtime.dispose();
    }
  });

  it.each(['missing', 'unverifiable', 'relocated', 'present'] as const)(
    'revalidates PREPARED on restart and retains uncertainty for %s targets',
    async (status) => {
      const libraryId = createLibraryId();
      const sourceId = createSourceId();
      const store = new MemoryPortableStore();
      await applyFixtureOperations(store, [
        {
          kind: 'REGISTER_SOURCE',
          sourceId,
          targetKind: 'DIRECTORY',
          bindingKind: 'VAULT_RELATIVE',
          parentSourceId: null,
          vaultLocator: parseRelativeLocatorKey('Notes'),
        },
      ]);
      const storage = new MainFixture();
      const database = new FakeDatabase();
      storage.pendingTrashCleanup = {
        phase: 'PREPARED',
        operationId: 'pending-trash',
        targetBindingKind: 'VAULT_RELATIVE',
        targetCanonicalLocator: 'Notes',
        nativeAbsolutePath: '/vault/Notes',
        target: { sourceId, relativeScopeKey: '' },
        affectedSourceIds: [sourceId],
        retirementOperations: [{ kind: 'RETIRE_PHYSICAL_SOURCE', sourceId }],
      };
      const base = host();
      const systemTrashTarget = vi.fn(base.systemTrashTarget);
      const resolveProductTarget = vi.fn(async () => {
        if (status === 'unverifiable') throw new Error('EACCES');
        return status === 'missing'
          ? null
          : status === 'relocated'
            ? '/elsewhere/Notes'
            : '/vault/Notes';
      });
      const inputs = {
        libraryId,
        portableStore: store,
        mainFixture: storage,
        host: { ...base, resolveProductTarget, systemTrashTarget },
        ...productOptions(database),
      };
      let runtime = await createRuntime(inputs);
      try {
        expect(resolveProductTarget).toHaveBeenCalledWith(
          { kind: 'EXTERNAL_FS', rootRealPath: '/vault/Notes' },
          'DIRECTORY',
        );
        const snapshot = await store.product.readDomainSnapshot();
        expect(snapshot.sources).toHaveLength(1);
        expect((await store.product.readDeviceSourceState()).pendingTrashCleanup).toEqual(
          status === 'present' ? undefined : storage.pendingTrashCleanup,
        );
        expect(systemTrashTarget).not.toHaveBeenCalled();
        await runtime.dispose();
        delete storage.pendingTrashCleanup;
        // Reopen the same Main: unresolved evidence persists; no second OS call/retirement.
        runtime = await createRuntime(inputs);
        expect(await store.product.readDomainSnapshot()).toEqual(snapshot);
        expect((await store.product.readDeviceSourceState()).pendingTrashCleanup?.phase).toBe(
          status === 'present' ? undefined : 'PREPARED',
        );
        expect(systemTrashTarget).not.toHaveBeenCalled();
        if (status !== 'present') {
          await expect(runtime.deletePhysicalTarget({ sourceId }, '/vault/Notes')).rejects.toThrow(
            'DEVICE_SOURCE_TRASH_OPERATION_ALREADY_PENDING',
          );
          expect(systemTrashTarget).not.toHaveBeenCalled();
        }
      } finally {
        await runtime.dispose();
        await database.dispose();
      }
    },
  );

  it.each(['none', 'acquisition', 'references'] as const)(
    'hands off first-import covers only after a newly added folder commits (failure=%s)',
    async (failure) => {
      const baseHost = host();
      const entered = deferred();
      const release = deferred();
      const database = new FakeDatabase();
      const store = new MemoryPortableStore();
      const options = productOptions(database);
      const referenceError = new Error('TEST_FOLDER_REFERENCE_READ_FAILED');
      const log = vi.spyOn(runtimeDiagnostics, 'error').mockImplementation(() => {});
      const readReferences = vi.spyOn(options.product, 'readBodyReferences');
      if (failure === 'references') readReferences.mockRejectedValueOnce(referenceError);
      const selectCovers =
        vi.fn<
          NonNullable<ProductSourceIngestionRuntimeOptions['onInitialFolderCoverCandidates']>
        >();
      const contentConsumer = deferred();
      const metadataConsumer = deferred();
      const acquire = vi.fn<ProductSourceHostCapabilities['acquire']>(async function* (...args) {
        entered.resolve();
        await release.promise;
        if (failure === 'acquisition') throw new Error('TEST_FOLDER_CATCH_UP_FAILED');
        const acquisition = await collectAcquisition(baseHost.acquire(...args));
        yield acquisition.status === 'candidate' && args[1].stage === 'CONTENT'
          ? {
              ...acquisition,
              candidate: {
                ...acquisition.candidate,
                items: acquisition.candidate.items.map((item) => ({
                  ...item,
                  contentSha256: 'a'.repeat(64),
                })),
              },
            }
          : acquisition;
      });
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: store,
        mainFixture: new MainFixture(),
        host: {
          ...baseHost,
          acquire,
          async resolveBodyAttachment() {
            return null;
          },
        },
        onInitialFolderCoverCandidates: selectCovers,
        onCommittedItems: async (ingestion) => {
          if (ingestion.stage === 'CONTENT' && !ingestion.referencesOnly)
            await contentConsumer.promise;
        },
        onMetadataCoverCandidatesCommitted: () => metadataConsumer.promise,
        ...options,
      });
      try {
        const spaceId = await runtime.createSpace('Research');
        const targets = await runtime.addVaultRootMounts(spaceId, ['Notes']);
        await entered.promise;
        expect(targets).toHaveLength(1);
        const committed = await store.product.readDomainSnapshot();
        expect(committed.mounts).toHaveLength(1);
        expect(runtime.getActivitySnapshot().activeSourceIds).toContain(targets[0]!.sourceId);
        release.resolve();
        let finishCover: (() => void) | undefined;
        if (failure === 'none') {
          await vi.waitFor(() => expect(selectCovers).toHaveBeenCalledOnce());
          const [cover] = selectCovers.mock.calls[0]![0];
          expect(cover?.mountCurrent?.()).toBe(true);
          finishCover = cover?.watchMount?.(new AbortController());
          expect(finishCover).toBeTypeOf('function');
          cover?.releaseDemand?.();
          expect(cover?.mountCurrent?.()).toBe(true);
        }
        contentConsumer.resolve();
        metadataConsumer.resolve();
        await vi.waitFor(() => expect(runtime.getActivitySnapshot().activeSourceIds).toEqual([]));
        expect(runtime.getActivitySnapshot().lastTerminal?.status).toBe(
          failure === 'acquisition' ? 'FAILED' : 'COMMITTED',
        );
        expect((await store.product.readDomainSnapshot()).mounts).toEqual(committed.mounts);
        if (failure === 'references') {
          await vi.waitFor(() =>
            expect(log).toHaveBeenCalledWith('IKU_PRODUCT_SEARCH_HANDOFF_FAILED', referenceError),
          );
          const [item] = (await options.product.readDomainSnapshot()).items;
          expect(readReferences).toHaveBeenCalledOnce();
          await runtime.refreshItems([item!.itemId]);
          await vi.waitFor(() => {
            expect(readReferences).toHaveBeenCalledTimes(2);
            expect(runtime.getActivitySnapshot().activeSourceIds).toEqual([]);
          });
          expect(selectCovers).not.toHaveBeenCalled();
        } else if (failure === 'acquisition') {
          expect(selectCovers).not.toHaveBeenCalled();
        } else {
          const [cover] = selectCovers.mock.calls[0]![0];
          expect(cover?.mountCurrent?.()).toBe(true);
          finishCover?.();
          await vi.waitFor(() => expect(cover?.mountCurrent?.()).toBe(false));
          await runtime.ingestSource(targets[0]!.sourceId);
          expect(selectCovers).toHaveBeenCalledOnce();
        }
      } finally {
        release.resolve();
        contentConsumer.resolve();
        metadataConsumer.resolve();
        await runtime.dispose();
        await database.dispose();
        log.mockRestore();
      }
    },
  );

  it.each(['same import', 'changed import', 'daily URL'] as const)(
    'keeps only eligible cover candidates when a later body binding wins (%s)',
    async (scenario) => {
      const { projectProductItemDisplayLocation } =
        await import('@/platform/obsidian/product-source-platform-capabilities');
      const baseHost = host();
      const database = new FakeDatabase();
      const { product } = productOptions(database);
      const coverCandidates = vi.fn();
      const bindingEntered = deferred();
      const bindingRelease = deferred();
      const readItems = product.readItemsById.bind(product);
      const delayBinding = () => {
        vi.spyOn(product, 'readItemsById').mockImplementationOnce(async (ids) => {
          bindingEntered.resolve();
          await bindingRelease.promise;
          return readItems(ids);
        });
      };
      const url = 'https://example.com/cover';
      let referenceAdded = false;
      let digest = 'a'.repeat(64);
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        database,
        product,
        onInitialFolderCoverCandidates: coverCandidates,
        host: {
          ...baseHost,
          projectItemDisplayLocation: projectProductItemDisplayLocation,
          async resolveBodyAttachment() {
            return null;
          },
          async *acquire(...args) {
            for await (const page of baseHost.acquire(...args)) {
              yield page.status === 'candidate' && args[1].stage === 'CONTENT'
                ? {
                    ...page,
                    candidate: {
                      ...page.candidate,
                      items: page.candidate.items.map((item) => ({
                        ...item,
                        contentSha256: digest,
                        markdown: {
                          status: 'VALID',
                          inlineTags: [],
                          entries: [],
                          facts: {
                            version: 1,
                            propertiesCoverage: 'COMPLETE',
                            referencesCoverage: 'COMPLETE',
                            references: referenceAdded
                              ? [
                                  {
                                    target: url,
                                    raw: `[Preview](${url})`,
                                    syntax: 'MARKDOWN_LINK',
                                    label: 'Preview',
                                    isEmbed: false,
                                  },
                                ]
                              : [],
                          },
                        },
                      })),
                    },
                  }
                : page;
            }
          },
        },
      });
      try {
        if (scenario !== 'daily URL') delayBinding();
        const spaceId = await runtime.createSpace('Research');
        await runtime.addVaultRootMounts(spaceId, ['Notes']);
        if (scenario === 'daily URL')
          await vi.waitFor(() => expect(coverCandidates).toHaveBeenCalledOnce());
        else await bindingEntered.promise;
        const { itemId } = (await product.readDomainSnapshot()).items[0]!;
        if (scenario === 'daily URL') {
          coverCandidates.mockClear();
          referenceAdded = true;
          digest = 'b'.repeat(64);
          const read = vi.spyOn(product, 'readItemsById');
          read.mockImplementationOnce(readItems); // refreshItems resolves the item before binding it.
          delayBinding();
          await runtime.refreshItems([itemId]);
          await bindingEntered.promise;
        }
        if (scenario !== 'same import') digest = 'c'.repeat(64);
        const before = (await readItems([itemId]))[0]!.lastSeenRevision!;
        await runtime.refreshItems([itemId]);
        expect((await readItems([itemId]))[0]!.lastSeenRevision).toBeGreaterThan(before);
        bindingRelease.resolve();
        await vi.waitFor(() => expect(runtime.getActivitySnapshot().activeSourceIds).toEqual([]));
        if (scenario === 'changed import') expect(coverCandidates).not.toHaveBeenCalled();
        else {
          expect(coverCandidates).toHaveBeenCalledExactlyOnceWith(
            [
              expect.objectContaining({
                itemId,
                bodySha256: (scenario === 'daily URL' ? 'b' : 'a').repeat(64),
                ...(scenario === 'daily URL'
                  ? { addedWebUrls: [url], observedAt: expect.any(Number) }
                  : {}),
              }),
            ],
            expect.any(AbortSignal),
          );
        }
      } finally {
        bindingRelease.resolve();
        await runtime.dispose();
        await database.dispose();
      }
    },
  );

  it.each([
    ['', false],
    ['', true],
    ['Notes', false],
    ['Notes', true],
  ] as const)(
    'mounts parent %s and child in either order (child first: %s) through the physical Host',
    async (parent, childFirst) => {
      const { TFolder, TFile, FileSystemAdapter } = await import('obsidian');
      const { createProductSourcePlatformCapabilities } =
        await import('@/platform/obsidian/product-source-platform-capabilities');
      const directory = await mkdtemp(join(tmpdir(), 'nested-vault-mount-'));
      const child = parent ? `${parent}/sub` : 'sub';
      await mkdir(join(directory, child), { recursive: true });
      const bodies = new Map([
        [parent ? `${parent}/root.md` : 'root.md', '# root'],
        [`${child}/child.md`, '#shared\n[attachment](attachment.txt)'],
        [`${child}/attachment.txt`, 'evidence'],
      ]);
      const root = Object.assign(new (TFolder as any)(), {
        path: '/',
        name: 'Vault',
        children: [],
      });
      const entries = new Map<string, any>([['', root]]);
      for (const folderPath of [parent, child].filter(Boolean)) {
        const folder = Object.assign(new (TFolder as any)(), {
          path: folderPath,
          name: folderPath.split('/').at(-1),
          children: [],
        });
        entries.set(folderPath, folder);
        entries.get(folderPath.split('/').slice(0, -1).join('/')).children.push(folder);
      }
      for (const [path, body] of bodies) {
        await writeFile(join(directory, path), body);
        const facts = await stat(join(directory, path));
        const file = Object.assign(new (TFile as any)(path), {
          extension: path.split('.').at(-1),
          name: path.split('/').at(-1),
          stat: { size: facts.size, mtime: facts.mtimeMs, ctime: facts.birthtimeMs },
        });
        entries.set(path, file);
        entries.get(path.split('/').slice(0, -1).join('/')).children.push(file);
      }
      const adapter = Object.assign(new (FileSystemAdapter as any)(), {
        getBasePath: () => directory,
      });
      const handlers = new Map<string, (...args: any[]) => void>();
      const contentReads = new Map<string, number>();
      const platform = createProductSourcePlatformCapabilities({
        adapter,
        getRoot: () => root,
        getAbstractFileByPath: (path: string) =>
          path === '' ? null : path === '/' ? root : (entries.get(path) ?? null),
        read: (file: { path: string }) => {
          contentReads.set(file.path, (contentReads.get(file.path) ?? 0) + 1);
          return readFile(join(directory, file.path), 'utf8');
        },
        on(name: string, callback: (...args: any[]) => void) {
          handlers.set(name, callback);
          return name;
        },
        offref: (name: string) => handlers.delete(name),
      } as any);
      const database = new FakeDatabase();
      const store = new MemoryPortableStore();
      const coverCandidates =
        vi.fn<
          NonNullable<ProductSourceIngestionRuntimeOptions['onInitialFolderCoverCandidates']>
        >();
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: store,
        mainFixture: new MainFixture(),
        ...productOptions(database),
        host: platform,
        onInitialFolderCoverCandidates: coverCandidates,
      });
      try {
        const a = await runtime.createSpace('A'),
          b = await runtime.createSpace('B');
        const first = await runtime.addVaultRootMounts(a, [childFirst ? child : parent]);
        const product = fixtureProducts.get(runtime)!;
        await vi.waitFor(
          async () => {
            expect(database.rowsFor(first[0]!.sourceId).length).toBeGreaterThan(0);
            expect(runtime.getActivitySnapshot().activeSourceIds).toEqual([]);
          },
          { timeout: 3_000 },
        );
        const before = await product.readDomainSnapshot();
        const shared = before.items.find((item) => item.relativeLocatorKey.endsWith('child.md'))!;
        expect(shared).toBeDefined();
        await vi.waitFor(async () =>
          expect(await product.readBodyAttachments(shared.itemId)).toHaveLength(1),
        );
        const attachmentIds = (await product.readBodyAttachments(shared.itemId)).map(
          (item) => item.reference.itemId,
        );
        const initialReads = contentReads.get(`${child}/child.md`);
        const extraPath = `${child}/newly-imported.md`;
        const coverDemand = new AbortController();
        if (!childFirst) {
          await writeFile(join(directory, extraPath), '[Web](https://example.com/cover)');
          const facts = await stat(join(directory, extraPath));
          const file = Object.assign(new (TFile as any)(extraPath), {
            extension: 'md',
            name: 'newly-imported.md',
            stat: { size: facts.size, mtime: facts.mtimeMs, ctime: facts.birthtimeMs },
          });
          entries.set(extraPath, file);
          entries.get(child).children.push(file);
        }
        const second = await runtime.addVaultRootMounts(a, [childFirst ? parent : child]);
        await vi.waitFor(async () => {
          expect((await product.readDomainSnapshot()).items).toHaveLength(childFirst ? 3 : 4);
          expect(runtime.getActivitySnapshot().activeSourceIds).toEqual([]);
        });
        if (!childFirst) {
          const added = (await product.readDomainSnapshot()).items.find(({ relativeLocatorKey }) =>
            relativeLocatorKey.endsWith('newly-imported.md'),
          )!;
          await vi.waitFor(() =>
            expect(coverCandidates).toHaveBeenCalledWith(
              [expect.objectContaining({ itemId: added.itemId })],
              expect.any(AbortSignal),
            ),
          );
          expect(
            coverCandidates.mock.calls.filter(([items]) =>
              items.some(({ itemId }) => itemId === added.itemId),
            ),
          ).toHaveLength(1);
          const candidate = coverCandidates.mock.calls
            .flatMap(([items]) => items)
            .find(({ itemId }) => itemId === added.itemId);
          expect(candidate?.watchMount).toBeDefined();
          candidate?.watchMount?.(coverDemand);
        }
        expect((await product.readDomainSnapshot()).mounts).toHaveLength(2);
        expect(await runtime.addVaultRootMounts(b, [parent, child])).toHaveLength(2);
        expect(await runtime.addVaultRootMounts(a, [parent, child])).toHaveLength(2);
        const after = await product.readDomainSnapshot();
        for (const item of before.items)
          expect(after.items.some((row) => row.itemId === item.itemId)).toBe(true);
        expect(after.mounts).toHaveLength(4);
        expect(after.sources).toHaveLength(childFirst ? 2 : 1);
        const parentTarget = childFirst ? second[0]! : first[0]!;
        const childTarget = childFirst ? first[0]! : second[0]!;
        expect((await product.readSpaceMountProjection()).scopes).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              owningSpaceId: a,
              owningMountSourceId: childTarget.sourceId,
              owningMountRelativeScopeKey: childTarget.relativeScopeKey,
              scopeEffect: 'INCLUDE',
              resolvedSourceId: parentTarget.sourceId,
              resolvedRelativeScopeKey: 'sub',
            }),
          ]),
        );
        expect(contentReads.get(`${child}/child.md`)).toBe(initialReads);
        expect(
          (await product.readBodyAttachments(shared.itemId)).map((item) => item.reference.itemId),
        ).toEqual(attachmentIds);
        const readTags = async (
          spaceId: import('@/core/knowledge/product-model').ContentSpaceId,
        ) => {
          const result = await product.query({
            ...sourceReadinessQuery(shared.sourceId),
            scope: { kind: 'SPACE', spaceId },
            display: { tags: true, propertyKeys: [], propertyCatalog: false },
          });
          if (result.kind !== 'ROWS') throw new Error('Expected Space rows');
          return result.rows.find((item) => item.reference.itemId === shared.itemId)?.display?.tags;
        };
        expect(await readTags(a)).toEqual(['shared']);
        expect(await readTags(b)).toEqual(['shared']);
        await writeFile(
          join(directory, child, 'child.md'),
          '#updated\n[attachment](attachment.txt)',
        );
        const facts = await stat(join(directory, child, 'child.md'));
        entries.get(`${child}/child.md`).stat = {
          size: facts.size,
          mtime: facts.mtimeMs,
          ctime: facts.birthtimeMs,
        };
        handlers.get('modify')!(entries.get(`${child}/child.md`));
        await vi.waitFor(async () => expect(await readTags(a)).toEqual(['updated']));
        expect(await readTags(b)).toEqual(['updated']);
        await vi.waitFor(async () =>
          expect(
            (await product.readBodyAttachments(shared.itemId)).map((item) => item.reference.itemId),
          ).toEqual(attachmentIds),
        );
        await runtime.removeSpaceRootMount(a, parentTarget.sourceId, parentTarget.relativeScopeKey);
        expect((await product.readDomainSnapshot()).mounts).toHaveLength(3);
        expect(await readTags(a)).toEqual(['updated']);
        expect(await readTags(b)).toEqual(['updated']);
        expect(second).toHaveLength(1);
        if (!childFirst) {
          expect(coverDemand.signal.aborted).toBe(false);
          if (parent)
            await runtime.removeSpaceRootMount(
              a,
              childTarget.sourceId,
              childTarget.relativeScopeKey,
            );
          else await runtime.deleteSpace(a);
          expect(coverDemand.signal.aborted).toBe(true);
          expect(await readTags(b)).toEqual(['updated']);
          if (parent) {
            const locator = `${child}/uncommitted.png`;
            const path = join(directory, locator);
            await writeFile(path, 'preview');
            const info = await stat(path);
            entries.set(
              locator,
              Object.assign(new (TFile as any)(locator), {
                extension: 'png',
                name: 'uncommitted.png',
                stat: { size: info.size, mtime: info.mtimeMs, ctime: info.birthtimeMs },
              }),
            );
            const admitted = await runtime.admitPhysicalTarget(path);
            expect((await product.readItemsById([admitted.itemId!]))[0]?.continuity).toBe(
              'PRESENT',
            );
            await rm(path);
            entries.delete(locator);
            await runtime.reconcileUncommittedCover(locator);
            expect((await product.readItemsById([admitted.itemId!]))[0]?.continuity).not.toBe(
              'PRESENT',
            );
            const visible = child + '/child.md',
              hidden = child + '/.archive/child.md';
            const move = async (from: string, to: string) => {
              await rename(join(directory, from), join(directory, to));
              const moved = entries.get(from);
              entries.delete(from);
              moved.path = to;
              entries.set(to, moved);
              handlers.get('rename')!(moved, from);
            };
            await mkdir(join(directory, child, '.archive'));
            await move(visible, hidden);
            await vi.waitFor(async () =>
              expect((await product.readItemsById([shared.itemId]))[0]?.continuity).toBe(
                'ADMITTED_MISSING',
              ),
            );
            await move(hidden, visible);
            await vi.waitFor(async () =>
              expect((await product.readItemsById([shared.itemId]))[0]?.continuity).toBe('PRESENT'),
            );
          }
        }
      } finally {
        await runtime.dispose();
        await database.dispose();
        await rm(directory, { recursive: true, force: true });
      }
      expect(handlers.size).toBe(0);
    },
  );

  it('shares one Vault root, file and body attachments across repeated and cross-Space mounts', async () => {
    const database = new FakeDatabase();
    const base = host();
    const linked = relinkFixtureHost(
      new Map(),
      new Set(['/outside/evidence.pdf', '/outside/updated.pdf']),
    );
    const { projectMarkdown } = await import('@/data/markdown');
    const { projectProductItemDisplayLocation, createProductSourcePlatformCapabilities } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    let body = '#before\n[evidence](evidence.pdf)',
      contentReads = 0;
    const store = new MemoryPortableStore();
    const libraryId = createLibraryId();
    let onVaultEvent:
      | ((event: ProductSourceVaultObservationEvent) => void | Promise<void>)
      | undefined;
    const capability: ProductSourceHostCapabilities = {
      ...base,
      projectItemDisplayLocation: projectProductItemDisplayLocation,
      compareResolvedSourceRoots: createProductSourcePlatformCapabilities({} as any)
        .compareResolvedSourceRoots!,
      createVaultObservation(callback) {
        onVaultEvent = callback;
        return { async replaceSources() {}, dispose() {} };
      },
      resolveBodyAttachment: async (_origin, target) => `/outside/${target}`,
      async resolveRegistration(input, existing) {
        if (input.kind !== 'VAULT_RELATIVE')
          return linked.capability.resolveRegistration(input, existing);
        const resolved = await base.resolveRegistration(input, existing);
        return {
          ...resolved,
          comparisons: resolved.comparisons.map((comparison) => {
            const owner = existing.find(
              (row) => row.source.sourceId === comparison.existingSourceId,
            )!;
            return input.locator === 'sub' && owner.source.vaultLocator === ''
              ? {
                  ...comparison,
                  relation: 'CANDIDATE_CHILD_OF',
                  existingDepth: 0,
                  relativeLocatorKey: parseRelativeLocatorKey('sub'),
                }
              : comparison;
          }),
        };
      },
      async *acquire(...args) {
        const outcome = await collectAcquisition(
          (args[0].bindingKind === 'VAULT_RELATIVE' ? base : linked.capability).acquire(...args),
        );
        if (outcome.status !== 'candidate' || args[0].bindingKind !== 'VAULT_RELATIVE') {
          yield outcome;
          return;
        }
        if (args[1].stage === 'CONTENT') contentReads++;
        const projection = projectMarkdown(body);
        yield {
          ...outcome,
          candidate: {
            ...outcome.candidate,
            items: outcome.candidate.items.map((item) => ({
              ...item,
              contentSha256: createHash('sha256').update(body).digest('hex'),
              markdown: {
                status: 'NONE',
                inlineTags: projection.inlineTags,
                facts: projection.facts!,
              },
            })),
          },
        };
      },
    };
    const runtime = await createRuntime({
      libraryId,
      portableStore: store,
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: capability,
    });
    try {
      const a = await runtime.createSpace('A'),
        b = await runtime.createSpace('B');
      const first = await runtime.addVaultRootMounts(a, ['']);
      const sourceId = first[0]!.sourceId;
      const product = fixtureProducts.get(runtime)!;
      await vi.waitFor(async () => {
        const item = database.rowsFor(sourceId)[0];
        expect(item).toBeDefined();
        expect(await product.readBodyAttachments(item.itemId)).toHaveLength(1);
        expect(runtime.getActivitySnapshot().activeSourceIds).toEqual([]);
      });
      const itemId = database.rowsFor(sourceId)[0]!.itemId;
      expect(contentReads).toBe(1);
      expect(await runtime.addVaultRootMounts(a, [''])).toEqual(first);
      expect(await runtime.addVaultRootMounts(b, [''])).toEqual(first);
      expect(await runtime.addVaultRootMounts(a, ['sub'])).toEqual([
        { sourceId, relativeScopeKey: 'sub' },
      ]);
      expect(contentReads).toBe(1);
      expect((await product.readDomainSnapshot()).mounts).toHaveLength(3);
      const read = async (spaceId: import('@/core/knowledge/product-model').ContentSpaceId) => {
        const result = await product.query({
          ...sourceReadinessQuery(sourceId),
          scope: { kind: 'SPACE', spaceId },
          display: { tags: true, propertyKeys: [], propertyCatalog: false },
        });
        if (result.kind !== 'ROWS') throw new Error('Expected Space rows');
        const row = result.rows.find((candidate) => candidate.reference.itemId === itemId)!;
        return {
          itemId: row.reference.itemId,
          tags: row.display?.tags,
          attachments: (await product.readBodyAttachments(row.reference.itemId)).map(
            (attachment) => [attachment.reference.itemId, attachment.filename],
          ),
        };
      };
      expect(await read(a)).toEqual(await read(b));
      expect((await read(a)).tags).toEqual(['before']);
      const rootRows = await product.query({
        ...sourceReadinessQuery(sourceId),
        scope: {
          kind: 'FOLDER',
          spaceId: a,
          sourceId,
          mountRelativeScopeKey: '',
          relativeScopeKey: '',
        },
      });
      expect(
        rootRows.kind === 'ROWS' && rootRows.rows.some((row) => row.reference.itemId === itemId),
      ).toBe(true);
      const detailId = await product.ensureFileDetails(itemId);
      const [original] = await product.readBodyAttachments(itemId);
      const selected = await product.addIkuKanbanCoverAttachment({
        cardId: detailId,
        id: crypto.randomUUID(),
        itemId: original!.reference.itemId,
        filename: 'evidence.pdf',
        relPath: 'links/evidence.pdf',
        localPath: '/outside/evidence.pdf',
        linked: true,
        directLink: true,
        purpose: 'reference',
        mime: 'application/pdf',
        size: null,
        sourceUrl: null,
        sourceTitle: null,
      });
      expect((await product.getIkuKanbanCard(detailId))?.coverAttachmentId).toBe(
        selected.attachmentId,
      );
      body = '#after\n[evidence](updated.pdf)';
      await runtime.refreshItems([itemId]);
      await vi.waitFor(async () => {
        expect((await read(a)).attachments[0]?.[1]).toBe('updated.pdf');
        expect((await product.getIkuKanbanCard(detailId))?.coverAttachmentId).toBeNull();
      });
      expect(await read(a)).toEqual(await read(b));
      expect((await read(b)).tags).toEqual(['after']);
      expect(database.rowsFor(sourceId).map((row) => row.itemId)).toEqual([itemId]);
      expect(contentReads).toBe(2);
      await runtime.addSpaceMountExclusion(a, sourceId, '', 'sub/hidden');
      await onVaultEvent?.({
        kind: 'SOURCE_LAYOUT_RENAMED',
        updates: [],
        trustedMove: {
          oldPath: parseRelativeLocatorKey('sub'),
          newPath: parseRelativeLocatorKey('renamed'),
        },
      });
      const moved = await product.readDomainSnapshot();
      expect(moved.mounts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ spaceId: a, sourceId, relativeScopeKey: '' }),
          expect.objectContaining({ spaceId: a, sourceId, relativeScopeKey: 'renamed' }),
        ]),
      );
      expect(moved.exclusions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sourceId,
            mountRelativeScopeKey: '',
            excludedRelativeScopeKey: 'renamed/hidden',
          }),
        ]),
      );
      await expect(
        runtime.previewPhysicalDelete({ sourceId, relativeScopeKey: '' }),
      ).rejects.toThrow('PRODUCT_TRASH_VAULT_ROOT_FORBIDDEN');
      await runtime.dispose();
      const reopened = await createRuntime({
        libraryId,
        portableStore: store,
        mainFixture: new MainFixture(),
        ...productOptions(database),
        host: capability,
        observationInitiallyActive: false,
      });
      try {
        expect(
          (await fixtureProducts.get(reopened)!.readDomainSnapshot()).sources.find(
            (source) => source.sourceId === sourceId,
          )?.vaultLocator,
        ).toBe('');
        expect(database.rowsFor(sourceId).map((row) => row.itemId)).toEqual([itemId]);
      } finally {
        await reopened.dispose();
      }
    } finally {
      await runtime.dispose();
      await database.dispose();
    }
  });

  it('resolves only explicitly selected mount targets', async () => {
    const baseHost = host();
    let resolveRegistrationCount = 0;
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      host: {
        ...baseHost,
        async resolveRegistration(input, existing) {
          resolveRegistrationCount += 1;
          return baseHost.resolveRegistration(input, existing);
        },
      },
      ...productOptions(new FakeDatabase()),
    });
    const spaceId = await runtime.createSpace('Research');
    const sourceId = await runtime.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      enabled: false,
    });
    await runtime.addSpaceRootMount(spaceId, sourceId);

    resolveRegistrationCount = 0;
    expect(resolveRegistrationCount).toBe(0);

    await runtime.addVaultRootMounts(spaceId, ['Notes']);
    expect(resolveRegistrationCount).toBe(1);
    await runtime.dispose();
  });

  it('classifies exact External evidence from committed continuity before acquisition', async () => {
    const intents: unknown[] = [];
    let onExternalEvent:
      | ((event: ProductSourceExternalObservationEvent) => void | Promise<void>)
      | undefined;
    const baseHost = host();
    const observingHost: ProductSourceHostCapabilities = {
      ...baseHost,
      async *acquire(source, device, shadowSources, intent, priorItems) {
        if (device.stage === 'DISCOVERY' && priorItems !== undefined) intents.push(intent);
        const acquired = await collectAcquisition(
          baseHost.acquire(source, device, shadowSources, intent, priorItems),
        );
        if (acquired.status !== 'candidate') {
          yield acquired;
          return;
        }
        {
          yield {
            ...acquired,
            candidate: {
              ...acquired.candidate,
              binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/root', locatorKey: '/root' },
              items: acquired.candidate.items.map((item) => ({
                ...item,
                relativeLocator: 'dir/a.md',
                relativeLocatorKey: 'dir/a.md' as any,
              })),
            },
          };
          return;
        }
      },
      createExternalObservation(callback) {
        onExternalEvent = callback;
        return { async replaceRoots() {}, dispose() {} };
      },
    };
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      host: observingHost,
      ...productOptions(new FakeDatabase()),
    });
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/root' },
      enabled: true,
    });
    await runtime.ingestSource(sourceId);
    intents.length = 0;

    await onExternalEvent?.({
      kind: 'EXACT',
      root: '/root',
      changedLocatorKeys: ['b.md' as any],
      removedLocatorKeys: ['dir/a.md' as any],
    });
    expect(intents).toEqual([
      {
        kind: 'ITEM_HINTS',
        changes: [
          { relativeLocatorKey: 'b.md', expectedPresence: 'PRESENT' },
          { relativeLocatorKey: 'dir/a.md', expectedPresence: 'ABSENT' },
        ],
      },
    ]);

    await runtime.ingestSource(sourceId);
    intents.length = 0;
    await onExternalEvent?.({
      kind: 'EXACT',
      root: '/root',
      changedLocatorKeys: [],
      removedLocatorKeys: ['unknown.md' as any],
    });
    expect(intents).toEqual([]);

    await onExternalEvent?.({
      kind: 'EXACT',
      root: '/root',
      changedLocatorKeys: [],
      removedLocatorKeys: ['dir' as any],
    });
    expect(intents).toEqual([undefined]);
    await runtime.dispose();
  });

  it.each([true, false])(
    'passes Vault hints through the original enabled=%s admission',
    async (enabled) => {
      const intents: unknown[] = [];
      let onVaultEvent:
        | ((event: ProductSourceVaultObservationEvent) => void | Promise<void>)
        | undefined;
      const baseHost = host();
      const observingHost: ProductSourceHostCapabilities = {
        ...baseHost,
        async *acquire(source, device, shadowSources, intent, priorItems) {
          if (device.stage === 'DISCOVERY' && priorItems !== undefined) intents.push(intent);
          {
            yield collectAcquisition(baseHost.acquire(source, device, shadowSources, intent));
            return;
          }
        },
        createVaultObservation(callback) {
          onVaultEvent = callback;
          return { async replaceSources() {}, dispose() {} };
        },
      };
      const mainFixture = new MainFixture();
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture,
        host: observingHost,
        ...productOptions(new FakeDatabase()),
      });
      const request: ProductSourceRegistrationRequest = {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
        enabled,
      };
      const sourceId = enabled
        ? await registerMountedSource(runtime, request)
        : await runtime.registerSource(request);
      const hint = {
        relativeLocatorKey: 'changed.md' as any,
        expectedPresence: 'PRESENT' as const,
      };
      await onVaultEvent?.({ kind: 'DIRTY', sourceId, itemHints: [hint] });
      expect(intents).toEqual(enabled ? [{ kind: 'ITEM_HINTS', changes: [hint] }] : []);
      expect(
        (await mainFixture.product.readDeviceSourceState()).sources[sourceId],
      ).not.toHaveProperty('lastSuccessfulFullAt');
      await runtime.dispose();
    },
  );

  it('recovers a stale item-hint acquisition through the existing FULL path', async () => {
    const intents: unknown[] = [];
    let onVaultEvent:
      | ((event: ProductSourceVaultObservationEvent) => void | Promise<void>)
      | undefined;
    const baseHost = host();
    const recoveringHost: ProductSourceHostCapabilities = {
      ...baseHost,
      async *acquire(source, device, shadowSources, intent, priorItems) {
        if (device.stage === 'DISCOVERY' && priorItems !== undefined) intents.push(intent);
        if (
          intent?.kind === 'ITEM_HINTS' &&
          device.stage === 'DISCOVERY' &&
          device.reliableChanges !== false
        ) {
          yield { status: 'stale' };
          return;
        }
        {
          yield collectAcquisition(baseHost.acquire(source, device, shadowSources, intent));
          return;
        }
      },
      createVaultObservation(callback) {
        onVaultEvent = callback;
        return { async replaceSources() {}, dispose() {} };
      },
    };
    const mainFixture = new MainFixture();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture,
      host: recoveringHost,
      ...productOptions(new FakeDatabase()),
    });
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      enabled: true,
    });

    await onVaultEvent?.({
      kind: 'DIRTY',
      sourceId,
      itemHints: [{ relativeLocatorKey: 'changed.md' as any, expectedPresence: 'PRESENT' }],
    });

    expect(intents).toEqual([
      {
        kind: 'ITEM_HINTS',
        changes: [{ relativeLocatorKey: 'changed.md', expectedPresence: 'PRESENT' }],
      },
      undefined,
    ]);
    expect(
      (await mainFixture.product.readDeviceSourceState()).sources[sourceId]?.lastSuccessfulFullAt,
    ).toBeTypeOf('number');
    await runtime.dispose();
  });

  it.each([
    { busy: false, drawer: true },
    { busy: true, drawer: true },
    { busy: true, drawer: false },
  ])(
    'settles folder import after recovery (same source busy: $busy, drawer: $drawer)',
    async ({ busy, drawer }) => {
      const { createProductSourcePlatformCapabilities } =
        await import('@/platform/obsidian/product-source-platform-capabilities');
      const root = await mkdtemp(join(tmpdir(), '1ku-folder-source-recovery-'));
      const database = new FakeDatabase();
      const progress = createWorkspaceTaskProgressRuntime();
      const scanHeld = deferred();
      const resumeScan = deferred();
      const recoveryStarted = deferred();
      const resumeRecovery = deferred();
      const hintRead = deferred();
      let hintsFinished = false;
      let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
      let initialScan: Promise<unknown> | undefined;
      let holdScan = false;
      let rejectHint = false;
      let needsRecovery = false;
      let recoveryCalls = 0;
      const capability = createProductSourcePlatformCapabilities({} as any);
      const step = (id: string) =>
        progress.capability.getSnapshot()?.steps.find((candidate) => candidate.id === id);
      try {
        const subset = join(root, 'Subset');
        await mkdir(subset);
        await writeFile(join(root, 'existing.md'), '# Existing');
        const options = productOptions(database);
        const readContext = options.product.readSourceIngestionContext.bind(options.product);
        vi.spyOn(options.product, 'readSourceIngestionContext').mockImplementation(
          async (input) => {
            const context = await readContext(input);
            if (rejectHint && input.locators?.includes(parseRelativeLocatorKey('Subset/new.md')))
              hintRead.resolve();
            return context;
          },
        );
        runtime = await createRuntime({
          libraryId: createLibraryId(),
          portableStore: new MemoryPortableStore(),
          mainFixture: new MainFixture(),
          ...options,
          host: {
            ...capability,
            createExternalObservation: () => ({ async replaceRoots() {}, dispose() {} }),
            createVaultObservation: host().createVaultObservation,
            async *sourceMountHints(...args) {
              try {
                yield* capability.sourceMountHints!(...args);
              } finally {
                hintsFinished = true;
              }
            },
            async *acquire(...args) {
              const [, device, , intent] = args;
              if (
                rejectHint &&
                device.stage === 'DISCOVERY' &&
                device.reliableChanges &&
                intent?.changes.some((item) => item.relativeLocatorKey === 'Subset/new.md')
              ) {
                rejectHint = false;
                needsRecovery = true;
                yield { status: 'stale' };
                return;
              }
              if (needsRecovery && device.discovery?.kind === 'ENUMERATE_NEW') {
                needsRecovery = false;
                recoveryCalls++;
                recoveryStarted.resolve();
                await resumeRecovery.promise;
              }
              for await (const page of capability.acquire(...args)) {
                if (
                  holdScan &&
                  device.discovery?.kind === 'ENUMERATE_NEW' &&
                  page.status === 'candidate' &&
                  page.candidate.scopeResult === 'COMPLETE_SUCCESS'
                ) {
                  holdScan = false;
                  scanHeld.resolve();
                  await resumeScan.promise;
                }
                yield page;
              }
            },
          },
          beginFolderImportProgress: () => (drawer ? progress.begin('import') : undefined),
        });
        const sourceId = await registerMountedSource(runtime, {
          binding: { kind: 'EXTERNAL_ABSOLUTE', locator: root },
          enabled: true,
        });
        await runtime.ingestSource(sourceId);
        const spaceId = await runtime.createSpace('Mount recovery');
        if (busy) {
          holdScan = true;
          initialScan = runtime.ingestSource(sourceId);
          await scanHeld.promise;
        }
        await writeFile(join(subset, 'new.md'), '# New');
        rejectHint = true;
        await runtime.addSpaceRootMounts(spaceId, [{ kind: 'EXTERNAL_ABSOLUTE', locator: subset }]);
        await hintRead.promise;
        if (drawer) await vi.waitFor(() => expect(step('scan')?.count).toBe(1));
        resumeScan.resolve();
        await recoveryStarted.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(hintsFinished).toBe(false);
        if (drawer) expect(progress.capability.getSnapshot()?.state).toBe('running');
        resumeRecovery.resolve();
        await initialScan;
        await vi.waitFor(() => {
          expect(hintsFinished).toBe(true);
          if (drawer) {
            expect(progress.capability.getSnapshot()?.state).toBe('done');
            expect(step('content')).toMatchObject({ state: 'done', count: 1 });
          }
        });
        expect(recoveryCalls).toBe(1);
      } finally {
        resumeScan.resolve();
        resumeRecovery.resolve();
        await initialScan?.catch(() => undefined);
        await runtime?.dispose();
        await database.dispose();
        progress.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each(
    (['VAULT_RELATIVE', 'EXTERNAL_ABSOLUTE'] as const).flatMap((kind) =>
      (['ACQUIRE', 'COMMIT'] as const).map((failure) => ({ kind, failure })),
    ),
  )(
    'keeps $kind observation alive after $failure failure and reconciles on the next event',
    async ({ kind, failure }) => {
      const { TFile } = await import('obsidian');
      const { createProductSourcePlatformCapabilities } =
        await import('@/platform/obsidian/product-source-platform-capabilities');
      const directory = await mkdtemp(join(tmpdir(), '1ku-source-recovery-'));
      const callbacks = new Map<string, (...args: any[]) => void>();
      const vault = {
        on(name: string, callback: (...args: any[]) => void) {
          callbacks.set(name, callback);
          return { name };
        },
        offref(ref: { name: string }) {
          callbacks.delete(ref.name);
        },
      };
      const platform = createProductSourcePlatformCapabilities(vault as any);
      const baseHost = host();
      const database = new FakeDatabase();
      const mainFixture = new MainFixture();
      const handoff = vi.fn();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      const intents: Array<{ sourceId: SourceId; intent: unknown }> = [];
      let failAcquisition = false;
      let runtime: ProductSourceIngestionRuntime | undefined;
      try {
        await mkdir(join(directory, 'first'));
        await mkdir(join(directory, 'second'));
        const roots =
          kind === 'VAULT_RELATIVE'
            ? ['First', 'Second']
            : await Promise.all(['first', 'second'].map((name) => realpath(join(directory, name))));
        runtime = await createRuntime({
          libraryId: createLibraryId(),
          portableStore: new MemoryPortableStore(),
          mainFixture,
          ...productOptions(database),
          onCommittedSource: handoff,
          host: {
            ...baseHost,
            createVaultObservation: platform.createVaultObservation,
            createExternalObservation: platform.createExternalObservation,
            async *acquire(source, device, shadows, intent, priorItems) {
              if (device.stage === 'DISCOVERY' && priorItems !== undefined)
                intents.push({ sourceId: source.sourceId, intent });
              if (failAcquisition) {
                failAcquisition = false;
                throw new Error('TEST_ACQUISITION_RUNTIME_FATAL');
              }
              {
                yield collectAcquisition(baseHost.acquire(source, device, shadows, intent));
                return;
              }
            },
          },
        });
        const first = await registerMountedSource(runtime, {
          binding: { kind, locator: roots[0]! },
          enabled: true,
        });
        const second = await registerMountedSource(runtime, {
          binding: { kind, locator: roots[1]! },
          enabled: true,
        });
        await runtime.ingestSource(first);
        await runtime.ingestSource(second);
        handoff.mockClear();
        intents.length = 0;
        const revisionBefore = database.committedRevision(first);
        const emit = async (root: string, name: string) => {
          if (kind === 'VAULT_RELATIVE')
            callbacks.get('modify')?.(new (TFile as any)(`${root}/${name}`));
          else await writeFile(join(root, name), name);
        };

        if (failure === 'COMMIT') database.failMaterializeCount = 1;
        else failAcquisition = true;
        await emit(roots[0]!, 'failed.md');
        await vi.waitFor(() =>
          expect(runtime!.getActivitySnapshot().lastTerminal).toMatchObject({
            sourceId: first,
            status: 'FAILED',
          }),
        );
        expect(database.committedRevision(first)).toBe(revisionBefore);
        expect(handoff).not.toHaveBeenCalled();
        const attemptsAfterFailure = intents.length;
        await new Promise((resolvePending) => setTimeout(resolvePending, 350));
        expect(intents).toHaveLength(attemptsAfterFailure);

        await emit(roots[1]!, 'healthy.md');
        await vi.waitFor(() =>
          expect(handoff).toHaveBeenCalledWith(
            expect.objectContaining({
              sourceId: second,
            }),
          ),
        );
        expect(handoff.mock.calls.some(([event]) => event.sourceId === first)).toBe(false);

        await emit(roots[0]!, 'next.md');
        await vi.waitFor(() =>
          expect(handoff).toHaveBeenCalledWith(
            expect.objectContaining({
              sourceId: first,
            }),
          ),
        );
        expect(intents.filter((entry) => entry.sourceId === first).at(-1)?.intent).toBeUndefined();
        expect(database.committedRevision(first)).toBeGreaterThan(revisionBefore!);
        expect(errors).toHaveBeenCalledWith(
          'IKU_PRODUCT_SOURCE_OBSERVATION_FAILED',
          first,
          expect.objectContaining({
            message:
              failure === 'COMMIT' ? 'TEST_MATERIALIZE_FAILED' : 'TEST_ACQUISITION_RUNTIME_FATAL',
          }),
        );
        await runtime.dispose();
        const attemptsBeforeLateEvent = intents.length;
        await emit(roots[0]!, 'late.md');
        await new Promise((resolvePending) => setTimeout(resolvePending, 300));
        expect(intents).toHaveLength(attemptsBeforeLateEvent);
      } finally {
        await runtime?.dispose();
        await database.dispose();
        errors.mockRestore();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('reports an acquisition failure without committing and preserves explicit caller rejection', async () => {
    let onVaultEvent:
      | ((event: ProductSourceVaultObservationEvent) => void | Promise<void>)
      | undefined;
    const fatalHost: ProductSourceHostCapabilities = {
      ...host(),
      async *acquire() {
        yield await Promise.reject(new Error('TEST_ACQUISITION_RUNTIME_FATAL'));
      },
      createVaultObservation(callback) {
        onVaultEvent = callback;
        return { async replaceSources() {}, dispose() {} };
      },
    };
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      host: fatalHost,
      ...productOptions(new FakeDatabase()),
    });
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      enabled: true,
    });

    await onVaultEvent?.({
      kind: 'DIRTY',
      sourceId,
      itemHints: [{ relativeLocatorKey: 'changed.md' as any, expectedPresence: 'PRESENT' }],
    });
    expect(runtime.getActivitySnapshot().lastTerminal).toMatchObject({
      sourceId,
      status: 'FAILED',
      error: expect.objectContaining({ message: 'TEST_ACQUISITION_RUNTIME_FATAL' }),
    });
    await expect(runtime.ingestSource(sourceId)).rejects.toThrow('TEST_ACQUISITION_RUNTIME_FATAL');
    await runtime.dispose();
  });

  it.each([true, false])('coalesces active item hints with queued FULL=%s', async (queueFull) => {
    const intents: unknown[] = [];
    let onVaultEvent:
      | ((event: ProductSourceVaultObservationEvent) => void | Promise<void>)
      | undefined;
    let releaseSecondAcquire!: () => void;
    let markSecondAcquireStarted!: () => void;
    const secondAcquireStarted = new Promise<void>((resolvePromise) => {
      markSecondAcquireStarted = resolvePromise;
    });
    const secondAcquireRelease = new Promise<void>((resolvePromise) => {
      releaseSecondAcquire = resolvePromise;
    });
    const baseHost = host();
    let acquireCount = 0;
    const observingHost: ProductSourceHostCapabilities = {
      ...baseHost,
      async *acquire(source, device, shadowSources, intent, priorItems) {
        if (device.stage === 'DISCOVERY' && priorItems !== undefined) {
          acquireCount += 1;
          intents.push(intent);
        }
        if (acquireCount === 2) {
          markSecondAcquireStarted();
          await secondAcquireRelease;
        }
        {
          yield collectAcquisition(baseHost.acquire(source, device, shadowSources, intent));
          return;
        }
      },
      createVaultObservation(callback) {
        onVaultEvent = callback;
        return { async replaceSources() {}, dispose() {} };
      },
    };
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      host: observingHost,
      ...productOptions(new FakeDatabase()),
    });
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      enabled: true,
    });
    intents.length = 0;
    acquireCount = 1;
    const first = onVaultEvent?.({
      kind: 'DIRTY',
      sourceId,
      itemHints: [{ relativeLocatorKey: 'a.md' as any, expectedPresence: 'PRESENT' }],
    });
    await secondAcquireStarted;
    const second = onVaultEvent?.({
      kind: 'DIRTY',
      sourceId,
      itemHints: [{ relativeLocatorKey: 'b.md' as any, expectedPresence: 'ABSENT' }],
    });
    const third = onVaultEvent?.({
      kind: 'DIRTY',
      sourceId,
      itemHints: [{ relativeLocatorKey: 'c.md' as any, expectedPresence: 'PRESENT' }],
    });
    const full = queueFull ? runtime.ingestSource(sourceId) : undefined;
    releaseSecondAcquire();
    await Promise.all([first, second, third, full]);

    expect(intents).toEqual([
      {
        kind: 'ITEM_HINTS',
        changes: [{ relativeLocatorKey: 'a.md', expectedPresence: 'PRESENT' }],
      },
      queueFull
        ? undefined
        : {
            kind: 'ITEM_HINTS',
            changes: [
              { relativeLocatorKey: 'b.md', expectedPresence: 'ABSENT' },
              { relativeLocatorKey: 'c.md', expectedPresence: 'PRESENT' },
            ],
          },
    ]);
    await runtime.dispose();
  });

  it('orders atomic Main materialization/device commit before UI and identity-only COMPLETE handoff', async () => {
    const libraryId = createLibraryId();
    const events: string[] = [];
    const portableStore = new MemoryPortableStore();
    const mainFixture = new MainFixture();
    const database = new FakeDatabase(events);
    const handoffs: any[] = [];
    const runtime = await createRuntime({
      libraryId,
      portableStore,
      mainFixture,
      host: host(),
      ...productOptions(database),
      onSpaceUiSnapshotCommitted: () => {
        events.push('space-ui');
      },
      onCommittedSource: async (handoff) => {
        events.push(`handoff:${handoff.revision}`);
        handoffs.push(handoff);
      },
    });
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      enabled: true,
    });
    events.length = 0;
    const result = await runtime.ingestSource(sourceId);

    expect(result).toMatchObject({ status: 'COMMITTED', revision: expect.any(Number) });
    if (result.status !== 'COMMITTED') throw new Error('expected committed discovery');
    for (const handoff of handoffs) {
      const commit = events.indexOf(`materialize:${handoff.revision}`);
      expect(commit).toBeGreaterThanOrEqual(0);
      expect(events.indexOf(`handoff:${handoff.revision}`)).toBeGreaterThan(commit);
      expect('items' in handoff).toBe(false);
    }
    expect(handoffs).toContainEqual(
      expect.objectContaining({
        sourceId,
        revision: result.revision,
        stage: 'DISCOVERY',
        scopeResult: 'COMPLETE_SUCCESS',
      }),
    );
    await runtime.dispose();
  });

  it('continues CONTENT while accepted media work retains the original Writer through exit', async () => {
    const database = new FakeDatabase();
    const entered = deferred(),
      release = deferred();
    const sourceNotified = vi.fn();
    let startMedia: (() => void) | undefined;
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: host(),
      onCommittedSource: sourceNotified,
      onCommittedItems: (ingestion) => {
        if (ingestion.stage === 'CONTENT') startMedia?.();
      },
    });
    let started = false;
    startMedia = () => {
      if (started) return;
      started = true;
      void runtime.runMediaCoverProduction(async () => {
        entered.resolve();
        await release.promise;
      });
    };
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/folder' },
      });
      const ingestion = runtime.ingestSource(sourceId);
      await entered.promise;
      await vi.waitFor(() =>
        expect(sourceNotified).toHaveBeenCalledWith(expect.objectContaining({ stage: 'CONTENT' })),
      );
      await ingestion;
      // Native work owns the Writer lifetime, not its short mutation lane or CONTENT iteration.
      expect(await runtime.createSpace('While media waits')).toBeTruthy();
      let closed = false;
      const closing = runtime.dispose().then(() => {
        closed = true;
      });
      await Promise.resolve();
      expect(closed).toBe(false);
      release.resolve();
      await closing;
    } finally {
      release.resolve();
      await runtime.dispose();
      await database.dispose();
    }
  });

  it('hands positive committed Items to attachments without changing Search payloads and drains the consumer on exit', async () => {
    const database = new FakeDatabase();
    const base = host();
    const entered = deferred(),
      release = deferred();
    const received: string[][] = [];
    const search = vi.fn();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: {
        ...base,
        async resolveRegistration(input, existing) {
          const result = await base.resolveRegistration(input, existing);
          return {
            ...result,
            comparisons: existing.map(({ source }) => ({
              existingSourceId: source.sourceId,
              relation:
                source.externalLocator === input.locator
                  ? ('SAME' as const)
                  : ('DISTINCT' as const),
            })),
          };
        },
      },
      onCommittedSource: search,
      onCommittedItems: async ({ sourceId, itemIds }, readTarget) => {
        received.push([...itemIds]);
        entered.resolve();
        await release.promise;
        expect((await readTarget(sourceId)).sourceId).toBe(sourceId);
      },
    });
    try {
      const admitted = await runtime.admitPhysicalTarget('/folder');
      const product = fixtureProducts.get(runtime)!;
      const board = await product.mutateIkuKanban({ type: 'board.create', name: 'Attachments' });
      const list = await product.mutateIkuKanban({
        type: 'list.create',
        boardId: board.id,
        name: 'Files',
      });
      const card = await product.mutateIkuKanban({
        type: 'card.create',
        listId: list.id,
        title: 'Files',
      });
      const folder = await product.addIkuKanbanAttachment({
        id: crypto.randomUUID(),
        cardId: card.id,
        filename: 'folder',
        relPath: 'links/folder',
        localPath: '/folder',
        sourceId: admitted.sourceId,
        relativeScopeKey: '',
        mime: 'inode/directory',
        size: null,
        purpose: 'reference',
        sourceUrl: null,
        sourceTitle: null,
      });
      expect((await product.readDomainSnapshot()).mounts).toEqual([]);
      expect((await product.readDeviceSourceState()).sources[admitted.sourceId]?.enabled).toBe(
        true,
      );
      await runtime.refreshSourceConsumers(admitted.sourceId);
      await entered.promise;
      expect(received[0]).toEqual(
        (await product.readIkuKanbanSourceItemPage(admitted.sourceId)).map((item) => item.itemId),
      );
      expect(received[0]!.length).toBeGreaterThan(0);
      const repeated = await runtime.admitPhysicalTarget('/folder');
      expect(repeated.sourceId).toBe(admitted.sourceId);
      expect((await product.readDomainSnapshot()).sources).toHaveLength(1);
      await product.mutateIkuKanban({ type: 'attachment.delete', id: folder.id });
      await runtime.refreshSourceConsumers();
      expect((await product.readDeviceSourceState()).sources[admitted.sourceId]?.enabled).toBe(
        false,
      );
      const closing = runtime.dispose();
      await expect(runtime.queryProductTargetRecovery(admitted.sourceId)).rejects.toThrow(
        'DISPOSED',
      );
      release.resolve();
      await closing;
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceId: admitted.sourceId,
          revision: expect.any(Number),
          scopeResult: 'COMPLETE_SUCCESS',
          stage: 'DISCOVERY',
        }),
      );
    } finally {
      release.resolve();
      await runtime.dispose();
      await database.dispose();
    }
  });

  it('adopts an unbound recorded target through the same picker/admission and leaves Main unchanged on cancel', async () => {
    const database = new FakeDatabase();
    const { capability, pick } = relinkFixtureHost(new Map(), new Set(['/new/file.pdf']));
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      host: capability,
      ...productOptions(database),
    });
    try {
      const product = fixtureProducts.get(runtime)!;
      const before = await product.readDomainSnapshot();
      const request = { recordedPath: '/missing/file.pdf', targetKind: 'FILE' as const };
      expect(await runtime.locateProductTarget(request)).toBe(false);
      expect(await product.readDomainSnapshot()).toEqual(before);
      pick.mockResolvedValueOnce('/new/file.pdf');
      const admitted = await runtime.locateProductTarget(request);
      expect(admitted).toMatchObject({
        targetKind: 'FILE',
        itemId: expect.any(String),
        sourceId: expect.any(String),
      });
      if (!admitted || typeof admitted !== 'object' || !admitted.itemId)
        throw new Error('PUBLIC_ITEM_REQUIRED');
      expect((await product.readItemsById([admitted.itemId]))[0]).toMatchObject({
        itemId: admitted.itemId,
        sourceId: admitted.sourceId,
        continuity: 'PRESENT',
      });
    } finally {
      await runtime.dispose();
      await database.dispose();
    }
  });

  it('reconciles Sources enabled by current Space visibility when explicitly requested', async () => {
    const base = host();
    const acquiredSources: string[] = [];
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      host: {
        ...base,
        async *acquire(source, device, shadowSources, _intent, priorItems) {
          if (device.stage === 'DISCOVERY' && priorItems !== undefined)
            acquiredSources.push(source.vaultLocator ?? '');
          {
            yield collectAcquisition(base.acquire(source, device, shadowSources));
            return;
          }
        },
      },
      ...productOptions(new FakeDatabase()),
    });
    const notes = await runtime.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      enabled: true,
    });
    const archive = await runtime.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'Archive' },
      enabled: false,
    });

    expect(acquiredSources).toEqual([]);
    const spaceId = await runtime.createSpace('Mounted');
    await runtime.addSpaceRootMount(spaceId, notes);
    await runtime.addSpaceRootMount(spaceId, archive);
    acquiredSources.length = 0;
    await runtime.reconcileEnabledSources();
    expect(acquiredSources.toSorted()).toEqual(['Archive', 'Notes']);
    await runtime.dispose();
  });

  it('emits the existing post-commit handoff for COMPLETE, POSITIVE_ONLY, and INCOMPLETE scopes', async () => {
    for (const scopeResult of ['COMPLETE_SUCCESS', 'POSITIVE_ONLY', 'INCOMPLETE'] as const) {
      const base = host();
      const scopedHost: ProductSourceHostCapabilities = {
        ...base,
        async *acquire(source, device, shadows) {
          const acquired = await collectAcquisition(base.acquire(source, device, shadows));
          if (acquired.status !== 'candidate') {
            yield acquired;
            return;
          }
          {
            yield {
              status: 'candidate' as const,
              candidate: {
                ...acquired.candidate,
                scopeResult,
                negativeAdmission:
                  scopeResult === 'COMPLETE_SUCCESS'
                    ? ('CONFIRMED_LOCAL_ABSENCE' as const)
                    : ('NONE' as const),
              },
            };
            return;
          }
        },
      };
      const handoffs: any[] = [];
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        host: scopedHost,
        ...productOptions(new FakeDatabase()),
        onCommittedSource: (handoff) => {
          handoffs.push(handoff);
        },
      });
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
        enabled: true,
      });
      await runtime.ingestSource(sourceId);
      expect(handoffs.filter((entry) => entry.stage === 'DISCOVERY').at(-1)?.scopeResult).toBe(
        scopeResult,
      );
      expect('items' in handoffs.at(-1)).toBe(false);
      await runtime.dispose();
    }
  });

  it('reads a committed scope and its locations before an unrelated long acquisition finishes, but still requires its own baseline', async () => {
    const database = new FakeDatabase(),
      store = new MemoryPortableStore(),
      base = host();
    let blocked = false,
      incomplete = true,
      release!: () => void,
      started!: () => void;
    const waiting = new Promise<void>((resolvePending) => {
      release = resolvePending;
    });
    const entered = new Promise<void>((resolvePending) => {
      started = resolvePending;
    });
    const acquire = vi.fn<ProductSourceHostCapabilities['acquire']>(async function* (...args) {
      const result = await collectAcquisition(base.acquire(...args));
      if (args[0].vaultLocator === 'Slow' && blocked) {
        started();
        await waiting;
      }
      if (args[0].vaultLocator === 'Pending' && incomplete && result.status === 'candidate') {
        yield {
          status: 'candidate',
          candidate: { ...result.candidate, scopeResult: 'INCOMPLETE', negativeAdmission: 'NONE' },
        };
        return;
      }
      {
        yield result;
        return;
      }
    });
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: {
        ...base,
        acquire,
        projectItemDisplayLocation: (route, _kind, key) =>
          route.kind === 'VAULT_API'
            ? {
                kind: 'VAULT',
                path: `${route.currentVaultLocator}/${key}`,
                folder: route.currentVaultLocator,
              }
            : null,
      },
    });
    let running: Promise<unknown> | undefined;
    try {
      const ready = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Ready' },
      });
      await runtime.ingestSource(ready);
      const pending = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Pending' },
      });
      const slow = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Slow' },
      });
      expect(await runtime.prepareControlledProductRebuild()).toBe(true);
      await expect(runtime.ensureQuerySourceReady(sourceReadinessQuery(pending))).rejects.toThrow(
        'PRODUCT_INITIAL_BASELINE_PENDING',
      );
      expect(
        (
          await fixtureProducts
            .get(runtime)!
            .readSourceIngestionContext({ sourceId: pending, locators: [] })
        ).completedDiscoveryRevision,
      ).toBeNull();
      incomplete = false;
      await runtime.ensureQuerySourceReady(sourceReadinessQuery(pending));
      expect(database.committedRevision(pending)).toBeGreaterThan(0);
      const product = fixtureProducts.get(runtime)!;
      const controller = new AbortController();
      const readBaselines = product.readQuerySourceBaselines.bind(product);
      const baselines = vi
        .spyOn(product, 'readQuerySourceBaselines')
        .mockImplementationOnce(async (query) => {
          const result = await readBaselines(query);
          controller.abort();
          return result;
        });
      const readDevice = vi.spyOn(product, 'readDeviceSourceState');
      try {
        await expect(
          runtime.ensureQuerySourceReady(sourceReadinessQuery(pending), controller.signal),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(readDevice).not.toHaveBeenCalled();
      } finally {
        baselines.mockRestore();
        readDevice.mockRestore();
      }
      const references = await store.product!.query(sourceReadinessQuery(ready));
      if (references.kind !== 'ROWS') throw new Error('ROWS_REQUIRED');
      blocked = true;
      running = runtime.ingestSource(slow);
      await entered;
      const reads = sourceAcquisitions(acquire).length;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await Promise.race([
          (async () => {
            await runtime.ensureQuerySourceReady(sourceReadinessQuery(ready));
            return runtime.readItemDisplayLocations(references.rows.map((row) => row.reference));
          })(),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error('READY_SCOPE_BLOCKED_BY_UNRELATED_ACQUISITION')),
              2000,
            );
          }),
        ]);
        expect(result).toMatchObject([{ location: { path: 'Ready/a.md' } }]);
        expect(sourceAcquisitions(acquire)).toHaveLength(reads);
      } finally {
        clearTimeout(timeout);
      }
    } finally {
      release();
      await running;
      await runtime.dispose();
    }
  });

  it('retains incomplete source facts without certifying discovery or blocking other sources', async () => {
    for (const availability of ['AVAILABLE', 'SOURCE_UNAVAILABLE'] as const) {
      const base = host();
      const initialHost: ProductSourceHostCapabilities = {
        ...base,
        async *acquire(source) {
          {
            yield {
              status: 'candidate' as const,
              candidate: {
                source,
                availability,
                binding: { kind: 'VAULT_RELATIVE', locator: 'Notes', locatorKey: 'Notes' },
                scopeResult: 'INCOMPLETE' as const,
                negativeAdmission: 'NONE' as const,
                items: [],
              },
            };
            return;
          }
        },
      };
      const database = new FakeDatabase();
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        host: initialHost,
        ...productOptions(database),
      });
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
        enabled: true,
      });

      expect(await runtime.prepareControlledProductRebuild()).toBe(true);
      await expect(runtime.reconcileEnabledSources()).rejects.toThrow(
        'PRODUCT_INITIAL_BASELINE_PENDING',
      );
      expect(
        (await fixtureProducts.get(runtime)!.readSourceIngestionContext({ sourceId, locators: [] }))
          .completedDiscoveryRevision,
      ).toBeNull();
      await runtime.dispose();
    }
  });

  it('reopens legacy hidden sources without acquiring them or waiting for their discovery baseline', async () => {
    const database = new FakeDatabase();
    const options = {
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(database),
    };
    const base = host();
    const first = await createRuntime({ ...options, host: base });
    let hidden: SourceId;
    try {
      hidden = await registerMountedSource(first, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes/.private/Archive' },
        enabled: true,
      });
    } finally {
      await first.dispose();
    }
    const acquire = vi.fn(base.acquire);
    const watched: string[] = [];
    const reopened = await createRuntime({
      ...options,
      host: {
        ...base,
        acquire,
        createVaultObservation() {
          return {
            async replaceSources(sources) {
              watched.push(...sources.map((source) => source.sourceId));
            },
            dispose() {},
          };
        },
      },
    });
    try {
      expect(await reopened.prepareControlledProductRebuild()).toBe(false);
      await reopened.reconcileEnabledSources();
      expect(acquire.mock.calls.some(([source]) => source.sourceId === hidden)).toBe(false);
      expect(watched).not.toContain(hidden);
      expect(
        (await options.product.readDomainSnapshot()).sources.some(
          (source) => source.sourceId === hidden,
        ),
      ).toBe(true);
    } finally {
      await reopened.dispose();
      await database.dispose();
    }
  });

  it('keeps initial Product baseline pending across restart until a COMPLETE acquisition succeeds', async () => {
    const libraryId = createLibraryId();
    const portableStore = new MemoryPortableStore();
    const mainFixture = new MainFixture();
    const database = new FakeDatabase();
    const base = host();
    let complete = false;
    const initialHost: ProductSourceHostCapabilities = {
      ...base,
      async *acquire(source, device, shadowSources, intent, priorItems) {
        const acquired = await collectAcquisition(
          base.acquire(source, device, shadowSources, intent, priorItems),
        );
        if (acquired.status !== 'candidate' || complete) {
          yield acquired;
          return;
        }
        {
          yield {
            status: 'candidate' as const,
            candidate: {
              ...acquired.candidate,
              scopeResult: 'INCOMPLETE' as const,
              negativeAdmission: 'NONE' as const,
              items: [],
            },
          };
          return;
        }
      },
    };
    const first = await createRuntime({
      libraryId,
      portableStore,
      mainFixture,
      host: initialHost,
      ...productOptions(database),
    });
    const sourceId = await registerMountedSource(first, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      enabled: true,
    });
    expect(await first.prepareControlledProductRebuild()).toBe(true);
    await expect(first.reconcileEnabledSources()).rejects.toThrow(
      'PRODUCT_INITIAL_BASELINE_PENDING',
    );
    expect(
      (await fixtureProducts.get(first)!.readSourceIngestionContext({ sourceId, locators: [] }))
        .completedDiscoveryRevision,
    ).toBeNull();
    await first.dispose();

    const recovered = await createRuntime({
      libraryId,
      portableStore,
      mainFixture,
      host: initialHost,
      ...productOptions(database),
    });
    await recovered.ingestSource(sourceId);
    expect(
      (await fixtureProducts.get(recovered)!.readSourceIngestionContext({ sourceId, locators: [] }))
        .completedDiscoveryRevision,
    ).toBeNull();
    complete = true;
    await recovered.reconcileEnabledSources();
    expect(
      (await fixtureProducts.get(recovered)!.readSourceIngestionContext({ sourceId, locators: [] }))
        .completedDiscoveryRevision,
    ).toBeGreaterThan(0);
    expect(await recovered.prepareControlledProductRebuild()).toBe(false);
    await recovered.dispose();
  });

  it('retries a failed atomic materialization after reopen without DeviceState partial progress', async () => {
    const store = new MemoryPortableStore(),
      database = new FakeDatabase(),
      storage = new MainFixture();
    const options = {
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: storage,
      host: host(),
      ...productOptions(database),
    };
    let runtime = await createRuntime(options);
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      });
      const before = await store.product.readDomainSnapshot(),
        deviceBefore = await store.product.readDeviceSourceState(),
        stateBefore = await store.product.readC01RuntimeState();
      database.failMaterializeCount = 1;
      await expect(runtime.ingestSource(sourceId)).rejects.toThrow('TEST_MATERIALIZE_FAILED');
      expect(await store.product.readDomainSnapshot()).toEqual(before);
      expect(await store.product.readDeviceSourceState()).toEqual(deviceBefore);
      expect(await store.product.readC01RuntimeState()).toEqual(stateBefore);
      await runtime.dispose();
      runtime = await createRuntime(options);
      await expect(runtime.ingestSource(sourceId)).resolves.toMatchObject({
        status: 'COMMITTED',
        revision: expect.any(Number),
      });
      expect((await store.product.readDomainSnapshot()).items).toHaveLength(1);
      expect(
        (await store.product.readDeviceSourceState()).sources[sourceId]?.binding?.locator,
      ).toBe('Notes');
      expect((await storage.product.readDeviceSourceState()).sources[sourceId]).toEqual(
        (await store.product.readDeviceSourceState()).sources[sourceId],
      );
    } finally {
      await runtime.dispose();
      await database.dispose();
    }
  });

  it('preserves complete Main business, device and C01 truth during controlled rebuild preflight', async () => {
    const store = new MemoryPortableStore(),
      database = new FakeDatabase();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      host: host(),
      ...productOptions(database),
    });
    try {
      const left = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Left' },
      });
      const right = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Right' },
      });
      await runtime.ingestSource(left);
      await runtime.ingestSource(right);
      const before = await store.product.readDomainSnapshot(),
        device = await store.product.readDeviceSourceState(),
        sequence = (await store.product.readC01RuntimeState())!.lastDeltaSequence;
      expect(await runtime.prepareControlledProductRebuild()).toBe(false);
      expect(await store.product.readDomainSnapshot()).toEqual(before);
      expect(await store.product.readDeviceSourceState()).toEqual(device);
      expect((await store.product.readC01RuntimeState())!.lastDeltaSequence).toBe(sequence);
      expect(database.rowsFor(left)).toHaveLength(1);
      expect(database.rowsFor(right)).toHaveLength(1);
    } finally {
      await runtime.dispose();
      await database.dispose();
    }
  });

  it('fails a second same-process Writer before observation activation', async () => {
    const libraryId = createLibraryId();
    const first = await createRuntime({
      libraryId,
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      host: host(),
      ...productOptions(new FakeDatabase()),
    });
    let observationCreated = false;
    const secondHost = host();
    const guardedHost: ProductSourceHostCapabilities = {
      ...secondHost,
      createVaultObservation(callback) {
        observationCreated = true;
        return secondHost.createVaultObservation(callback);
      },
    };
    await expect(
      createProductSourceIngestionRuntime({
        libraryId,
        portableStore: new MemoryPortableStore(),
        host: guardedHost,
        ...productOptions(new FakeDatabase()),
      }),
    ).rejects.toThrow('PRODUCT_SOURCE_LIBRARY_WRITER_ALREADY_ACTIVE');
    expect(observationCreated).toBe(false);
    await first.dispose();
  });

  it('projects prior Product facts onto a Portable-relocated target so unchanged content is preserved', async () => {
    const portableStore = new MemoryPortableStore();
    const database = new FakeDatabase();
    const digest = 'a'.repeat(64);
    const observedPrior: Array<Readonly<Record<string, unknown>> | undefined> = [];
    const relocationHost: ProductSourceHostCapabilities = {
      ...host(),
      async *acquire(source, _device, _shadowSources, _intent, priorItems) {
        observedPrior.push(priorItems as Readonly<Record<string, unknown>> | undefined);
        const locator = source.vaultLocator === 'Target' ? 'moved.md' : 'original.md';
        const prior = priorItems?.[locator];
        {
          yield {
            status: 'candidate',
            candidate: {
              source,
              availability: 'AVAILABLE',
              binding: {
                kind: 'VAULT_RELATIVE',
                locator: source.vaultLocator ?? '',
                locatorKey: source.vaultLocator ?? '',
              },
              scopeResult: 'COMPLETE_SUCCESS',
              negativeAdmission: 'CONFIRMED_LOCAL_ABSENCE',
              items: [
                {
                  relativeLocator: locator,
                  relativeLocatorKey: locator as any,
                  assetKind: 'MARKDOWN',
                  sizeBytes: 10,
                  mtimeMs: 1000,
                  contentSha256: digest,
                  markdown: { status: 'NONE', inlineTags: [] },
                  ...(prior?.contentSha256 === digest ? { contentChanged: false as const } : {}),
                },
              ],
            },
          };
          return;
        }
      },
    };
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      host: relocationHost,
      ...productOptions(database),
    });
    const sourceA = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Origin' },
      enabled: true,
    });
    const sourceB = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Target' },
      enabled: true,
    });
    await runtime.ingestSource(sourceA);
    const beforeMove = await portableStore.product.readDomainSnapshot();
    const item = beforeMove.items.find((candidate) => candidate.sourceId === sourceA)!;
    await applyFixtureOperations(portableStore, [
      {
        kind: 'SET_ITEM_LOCATION',
        itemId: item.itemId,
        sourceId: sourceB,
        relativeLocatorKey: parseRelativeLocatorKey('moved.md'),
      },
    ]);
    expect(await portableStore.product.readItemsById([item.itemId])).toEqual([]);

    const result = await runtime.ingestSource(sourceB);
    expect(result.status).toBe('COMMITTED');
    const targetPrior = observedPrior
      .map((page) => page?.['moved.md'])
      .find((fact) => fact !== undefined);
    expect(targetPrior).toMatchObject({ itemId: item.itemId, contentFactsRevision: null });
    const targetRow = database.rowsFor(sourceB).find((row) => row.itemId === item.itemId);
    expect(targetRow).toMatchObject({
      itemId: item.itemId,
      sourceId: sourceB,
      relativeLocatorKey: 'moved.md',
      contentSha256: digest,
    });
    expect(database.rowsFor(sourceA).some((row) => row.itemId === item.itemId)).toBe(false);
    await runtime.dispose();
  });

  it('reparents the direct child when a new nested Source becomes the deepest owner', async () => {
    const libraryId = createLibraryId();
    const portableStore = new MemoryPortableStore();
    const nestedHost = host();
    const runtime = await createRuntime({
      libraryId,
      portableStore,
      mainFixture: new MainFixture(),
      host: {
        ...nestedHost,
        async resolveRegistration(input, existing) {
          if (input.kind !== 'VAULT_RELATIVE')
            return nestedHost.resolveRegistration(input, existing);
          const candidate = input.locator.replace(/^\/+|\/+$/gu, '');
          return {
            kind: 'VAULT_RELATIVE' as const,
            portableVaultLocator: candidate as any,
            devicePhysicalRoot: `/vault/${candidate}`,
            comparisons: existing.map(({ source }) => {
              const current = source.vaultLocator ?? '';
              const relation =
                current === candidate
                  ? ('SAME' as const)
                  : candidate.startsWith(`${current}/`)
                    ? ('CANDIDATE_CHILD_OF' as const)
                    : current.startsWith(`${candidate}/`)
                      ? ('CANDIDATE_PARENT_OF' as const)
                      : ('DISTINCT' as const);
              return {
                existingSourceId: source.sourceId,
                relation,
                existingDepth: locatorDepth(current),
              };
            }),
          };
        },
      },
      ...productOptions(new FakeDatabase()),
    });

    const parent = await runtime.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      enabled: false,
    });
    const child = await runtime.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'Notes/Sub/Deep' },
      enabled: false,
    });
    const middle = await runtime.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'Notes/Sub' },
      enabled: false,
    });

    const snapshot = await portableStore.product.readDomainSnapshot();
    expect(snapshot.sources.find((source) => source.sourceId === middle)?.parentSourceId).toBe(
      parent,
    );
    expect(snapshot.sources.find((source) => source.sourceId === child)?.parentSourceId).toBe(
      middle,
    );
    await runtime.dispose();
  });

  it('projects a comparison-only External child reparent into Product without ingesting the disabled child', async () => {
    const database = new FakeDatabase();
    const portableStore = new MemoryPortableStore();
    let onVaultEvent:
      | ((event: ProductSourceVaultObservationEvent) => void | Promise<void>)
      | undefined;
    const baseHost = host();
    const layoutHost: ProductSourceHostCapabilities = {
      ...baseHost,
      createVaultObservation(callback) {
        onVaultEvent = callback;
        return { async replaceSources() {}, dispose() {} };
      },
    };
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      host: layoutHost,
      ...productOptions(database),
    });
    const vaultSourceId = await runtime.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'VaultRoot' },
      enabled: false,
    });
    const externalSourceId = await runtime.registerSource({
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/external-child' },
      enabled: false,
    });
    database.seed(vaultSourceId, 1);
    database.seed(externalSourceId, 1);

    await onVaultEvent?.({
      kind: 'SOURCE_LAYOUT_RENAMED',
      trustedMove: { oldPath: 'VaultRoot' as any, newPath: 'MovedVaultRoot' as any },
      updates: [
        {
          sourceId: vaultSourceId,
          vaultLocator: 'MovedVaultRoot' as any,
          devicePhysicalRoot: '/vault/MovedVaultRoot',
          comparisons: [
            {
              existingSourceId: externalSourceId,
              relation: 'CANDIDATE_PARENT_OF',
            },
          ],
        },
      ],
    });

    const snapshot = await portableStore.product.readDomainSnapshot();
    expect(
      snapshot.sources.find((source) => source.sourceId === externalSourceId)?.parentSourceId,
    ).toBe(vaultSourceId);
    expect(database.parentSourceId(externalSourceId)).toBe(vaultSourceId);
    await runtime.dispose();
  });

  it('reprojects parent topology after controlled rebuild creates missing Product Source rows', async () => {
    const libraryId = createLibraryId();
    const portableStore = new MemoryPortableStore();
    const mainFixture = new MainFixture();
    const database = new FakeDatabase();
    const first = await createRuntime({
      libraryId,
      portableStore,
      mainFixture,
      host: host(),
      ...productOptions(database),
    });
    const parentSourceId = await registerMountedSource(first, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Parent' },
      enabled: true,
    });
    const childSourceId = await first.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'Child' },
      enabled: true,
    });
    await applyFixtureOperations(portableStore, [
      {
        kind: 'SET_SOURCE_PARENT',
        sourceId: childSourceId,
        parentSourceId,
      },
    ]);
    await first.dispose();

    const recovered = await createRuntime({
      libraryId,
      portableStore,
      mainFixture,
      host: host(),
      ...productOptions(database),
    });
    expect(database.parentSourceId(childSourceId)).toBe(parentSourceId);
    expect(await recovered.prepareControlledProductRebuild()).toBe(true);
    await recovered.reconcileEnabledSources();
    expect(database.parentSourceId(childSourceId)).toBe(parentSourceId);
    await recovered.dispose();
  });

  it('reprojects parent topology after ordinary first materialization creates a Product Source row', async () => {
    const libraryId = createLibraryId();
    const portableStore = new MemoryPortableStore();
    const database = new FakeDatabase();
    const runtime = await createRuntime({
      libraryId,
      portableStore,
      mainFixture: new MainFixture(),
      host: host(),
      ...productOptions(database),
    });
    const parentSourceId = await runtime.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'Parent' },
      enabled: true,
    });
    const childSourceId = await runtime.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'Child' },
      enabled: true,
    });
    await applyFixtureOperations(portableStore, [
      {
        kind: 'SET_SOURCE_PARENT',
        sourceId: childSourceId,
        parentSourceId,
      },
    ]);
    await runtime.reconcileEnabledSources();

    await runtime.ingestSource(parentSourceId);
    await runtime.ingestSource(childSourceId);

    expect(database.parentSourceId(childSourceId)).toBe(parentSourceId);
    await runtime.dispose();
  });

  it('reprojects current Portable parent topology on startup without Source ownership transfer', async () => {
    const libraryId = createLibraryId();
    const portableStore = new MemoryPortableStore();
    const mainFixture = new MainFixture();
    const database = new FakeDatabase();
    const first = await createRuntime({
      libraryId,
      portableStore,
      mainFixture,
      host: host(),
      ...productOptions(database),
    });
    const parentSourceId = await first.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'Parent' },
      enabled: false,
    });
    const childSourceId = await first.registerSource({
      binding: { kind: 'VAULT_RELATIVE', locator: 'Child' },
      enabled: false,
    });
    database.seed(parentSourceId, 1);
    database.seed(childSourceId, 1);
    await applyFixtureOperations(portableStore, [
      {
        kind: 'SET_SOURCE_PARENT',
        sourceId: childSourceId,
        parentSourceId,
      },
    ]);
    await first.dispose();

    const recovered = await createRuntime({
      libraryId,
      portableStore,
      mainFixture,
      host: host(),
      ...productOptions(database),
    });
    expect(database.parentSourceId(childSourceId)).toBe(parentSourceId);
    await recovered.dispose();
  });

  it('converges overlapping observation syncs so a stale apply cannot become final', async () => {
    let releaseStaleApply!: () => void;
    let markStaleApplyStarted!: () => void;
    const staleApplyStarted = new Promise<void>((resolvePromise) => {
      markStaleApplyStarted = resolvePromise;
    });
    const staleApplyRelease = new Promise<void>((resolvePromise) => {
      releaseStaleApply = resolvePromise;
    });
    let blockFirstSingleRoot = true;
    const appliedExternalRoots: string[][] = [];
    let appliedVaultSources: readonly ProductSourceVaultObservationSourceInput[] = [];
    const baseHost = host();
    const observationHost: ProductSourceHostCapabilities = {
      ...baseHost,
      createExternalObservation() {
        return {
          async replaceRoots(roots) {
            const current = [...roots];
            if (blockFirstSingleRoot && current.length === 1) {
              blockFirstSingleRoot = false;
              markStaleApplyStarted();
              await staleApplyRelease;
            }
            appliedExternalRoots.push(current);
          },
          dispose() {},
        };
      },
      createVaultObservation() {
        return {
          async replaceSources(sources) {
            appliedVaultSources = structuredClone(sources);
          },
          dispose() {},
        };
      },
    };
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      host: observationHost,
      ...productOptions(new FakeDatabase()),
    });

    const firstRegistration = registerMountedSource(runtime, {
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/root-a' },
      enabled: true,
    });
    await staleApplyStarted;
    const secondSourceId = await registerMountedSource(runtime, {
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/root-b' },
      enabled: true,
    });
    releaseStaleApply();
    const firstSourceId = await firstRegistration;

    expect(appliedExternalRoots.at(-1)).toEqual(['/root-a', '/root-b']);
    expect(
      appliedVaultSources
        .filter((source) => source.bindingKind === 'EXTERNAL_ABSOLUTE')
        .map((source) => source.sourceId)
        .toSorted(),
    ).toEqual([firstSourceId, secondSourceId].toSorted());
    await runtime.dispose();
  });

  it('releases P008 Writer ownership without disposing the shared DatabasePort', async () => {
    const libraryId = createLibraryId();
    const database = new FakeDatabase();
    const databaseDispose = vi.spyOn(database, 'dispose');
    let releaseDependents!: () => void;
    let markDependentsStarted!: () => void;
    const dependentsStarted = new Promise<void>(
      (resolvePending) => (markDependentsStarted = resolvePending),
    );
    const dependentsReleased = new Promise<void>(
      (resolvePending) => (releaseDependents = resolvePending),
    );
    const first = await createRuntime({
      libraryId,
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      host: host(),
      ...productOptions(database),
      beforeWriterLeaseRelease: async () => {
        markDependentsStarted();
        await dependentsReleased;
      },
    });
    const firstDisposal = first.dispose();
    await dependentsStarted;
    expect(databaseDispose).not.toHaveBeenCalled();

    let takeoverResolved = false;
    const takeoverWork = createProductSourceIngestionRuntime({
      libraryId,
      portableStore: new MemoryPortableStore(),
      host: host(),
      ...productOptions(new FakeDatabase()),
    }).then((runtime) => {
      takeoverResolved = true;
      return runtime;
    });
    await Promise.resolve();
    expect(takeoverResolved).toBe(false);
    releaseDependents();
    await firstDisposal;
    const takeover = await takeoverWork;
    await takeover.dispose();
  });

  it('rebinds an External Source then converges once, preserving Source identity and omitted enabled', async () => {
    const libraryId = createLibraryId();
    const portableStore = new MemoryPortableStore();
    const mainFixture = new MainFixture();
    const snapshot = vi.fn();
    const runtime = await createRuntime({
      libraryId,
      portableStore,
      mainFixture,
      onSpaceUiSnapshotCommitted: snapshot,
      host: host(),
      ...productOptions(new FakeDatabase()),
    });
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/old-root' },
      enabled: true,
    });
    const portableBefore = await portableStore.product.readDomainSnapshot();
    const sequenceBefore = (await portableStore.product.readC01RuntimeState())!.lastDeltaSequence;
    snapshot.mockClear();

    await runtime.rebindSource(sourceId, {
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/new-root' },
    });
    expect(snapshot).toHaveBeenCalledWith(
      expect.objectContaining({ bindingChangedSourceIds: [sourceId] }),
    );

    const state = await mainFixture.product.readDeviceSourceState();
    expect(state.sources[sourceId]).toMatchObject({
      enabled: true,
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/new-root' },
    });
    const after = await portableStore.product.readDomainSnapshot();
    expect(after.sources).toEqual(
      portableBefore.sources.map((source) => ({ ...source, externalLocator: '/new-root' })),
    );
    expect(after.items).toHaveLength(1);
    expect((await portableStore.product.readC01RuntimeState())!.lastDeltaSequence).toBe(
      sequenceBefore + 2,
    );
    await runtime.dispose();
  });

  it('publishes concurrent Space mutations through one Main transaction/projection Owner', async () => {
    const store = new MemoryPortableStore(),
      database = new FakeDatabase();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      host: host(),
      ...productOptions(database),
    });
    try {
      const readDomain = vi.spyOn(store.product, 'readDomainSnapshot');
      const [left, right] = await Promise.all([
        runtime.createSpace('Left'),
        runtime.createSpace('Right'),
      ]);
      await Promise.all([
        runtime.updateSpaceProfile(left, 'L'),
        runtime.updateSpaceProfile(right, 'R'),
      ]);
      expect(readDomain).not.toHaveBeenCalled();
      const domain = await store.product.readDomainSnapshot(),
        projection = await store.product.readSpaceMountProjection();
      expect(domain.spaces.map((space) => space.name).toSorted()).toEqual(['L', 'R']);
      expect(projection.semanticFingerprint).toBe(
        knowledgeSpaceMountProjectionSemanticFingerprint(domain),
      );
      expect(projection.spaces.map((space) => space.spaceId).toSorted()).toEqual(
        [left, right].toSorted(),
      );
    } finally {
      await runtime.dispose();
      await database.dispose();
    }
  });

  it('initializes neutral Main device facts without a retired cross-database watermark', async () => {
    const store = new MemoryPortableStore(),
      storage = new MainFixture(),
      database = new FakeDatabase(),
      libraryId = createLibraryId();
    const runtime = await createRuntime({
      libraryId,
      portableStore: store,
      mainFixture: storage,
      host: host(),
      ...productOptions(database),
    });
    expect((await store.product.readSpaceMountProjection()).projectionRevision).toBe(1);
    expect(await store.product.readDeviceSourceState()).not.toHaveProperty(
      'lastAppliedProjectionRevision',
    );
    expect((await storage.product.readDeviceSourceState()).sources).toEqual({});
    await runtime.dispose();
    await database.dispose();
  });

  it('does not report Main rollback when a postcommit UI consumer fails', async () => {
    const store = new MemoryPortableStore(),
      database = new FakeDatabase();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      host: host(),
      ...productOptions(database),
      onSpaceUiSnapshotCommitted: () => {
        throw new Error('UI_FAILED');
      },
    });
    const spaceId = await runtime.createSpace('Committed');
    expect((await store.product.readDomainSnapshot()).spaces).toContainEqual(
      expect.objectContaining({ spaceId, name: 'Committed' }),
    );
    expect((await store.product.readSpaceMountProjection()).spaces).toContainEqual(
      expect.objectContaining({ spaceId }),
    );
    await runtime.dispose();
    await database.dispose();
  });

  it('resolves a copied Vault Source from its synced relative path without mandatory manual rebinding', async () => {
    const store = new MemoryPortableStore(),
      sourceId = createSourceId(),
      spaceId = createContentSpaceId();
    await applyFixtureOperations(store, [
      { kind: 'CREATE_SPACE', spaceId, name: 'Space' },
      {
        kind: 'REGISTER_SOURCE',
        sourceId,
        targetKind: 'DIRECTORY',
        bindingKind: 'VAULT_RELATIVE',
        parentSourceId: null,
        vaultLocator: parseRelativeLocatorKey('src'),
      },
      { kind: 'ADD_SPACE_ROOT_MOUNT', spaceId, sourceId, relativeScopeKey: '' },
    ]);
    const database = new FakeDatabase(),
      base = host(),
      acquire = vi.fn(base.acquire);
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      host: { ...base, acquire },
      ...productOptions(database),
    });
    try {
      await runtime.reconcileEnabledSources();
      expect(sourceAcquisitions(acquire)).toHaveLength(1);
      expect(acquire.mock.calls[0]![1].route).toMatchObject({
        kind: 'VAULT_API',
        rootRealPath: '/vault/src',
      });
      expect((await store.product.readDomainSnapshot()).sources[0]?.sourceId).toBe(sourceId);
      expect(
        (await store.product.readDeviceSourceState()).sources[sourceId]?.binding,
      ).toMatchObject({ locator: 'src', rootRealPath: '/vault/src' });
    } finally {
      await runtime.dispose();
      await database.dispose();
    }
  });

  it('rejects an External rebind canonicalized to a Vault Source before device-state mutation', async () => {
    const baseHost = host();
    const mainFixture = new MainFixture();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture,
      host: {
        ...baseHost,
        async resolveRegistration(input, existing) {
          if (input.locator === '/visible-vault-alias') {
            return {
              kind: 'VAULT_RELATIVE',
              portableVaultLocator: 'Notes' as any,
              devicePhysicalRoot: '/vault/Notes',
              comparisons: [],
            };
          }
          return baseHost.resolveRegistration(input, existing);
        },
      },
      ...productOptions(new FakeDatabase()),
    });
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/external-root' },
      enabled: true,
    });
    const before = await mainFixture.product.readDeviceSourceState();
    await expect(
      runtime.rebindSource(sourceId, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/visible-vault-alias' },
      }),
    ).rejects.toThrow('PRODUCT_SOURCE_REBIND_EXTERNAL_BINDING_INVALID');
    expect(await mainFixture.product.readDeviceSourceState()).toEqual(before);
    await runtime.dispose();
  });

  it('converges a rebound current-device entry to current Space visibility', async () => {
    const libraryId = createLibraryId();
    const portableStore = new MemoryPortableStore();
    const firstDeviceState = new MainFixture();
    const first = await createRuntime({
      libraryId,
      portableStore,
      mainFixture: firstDeviceState,
      host: host(),
      ...productOptions(new FakeDatabase()),
    });
    const sourceId = await registerMountedSource(first, {
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/first-device-root' },
      enabled: true,
    });
    await first.reconcileTransport();
    await first.dispose();

    const newDeviceState = new MainFixture();
    const rebound = await createRuntime({
      libraryId,
      portableStore,
      mainFixture: newDeviceState,
      host: host(),
      ...productOptions(new FakeDatabase()),
    });
    await rebound.rebindSource(sourceId, {
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/second-device-root' },
    });
    const state = await newDeviceState.product.readDeviceSourceState();
    expect(state.sources[sourceId]).toMatchObject({
      enabled: true,
      binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/second-device-root' },
    });
    await rebound.dispose();
  });

  it('registers a standalone FILE through the production writer and retains one Item on repeat', async () => {
    const portableStore = new MemoryPortableStore();
    const base = host();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      host: {
        ...base,
        async resolveRegistration(input, existing) {
          return {
            kind: 'EXTERNAL_ABSOLUTE',
            targetKind: 'FILE',
            fileLocatorKey: parseRelativeLocatorKey('file.lnk'),
            devicePhysicalRoot: input.locator,
            comparisons: existing.map(({ source, devicePhysicalRoot }) => ({
              existingSourceId: source.sourceId,
              relation: devicePhysicalRoot === input.locator ? 'SAME' : 'DISTINCT',
            })),
          };
        },
      },
      ...productOptions(new FakeDatabase()),
    });
    try {
      const first = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/external/file.lnk' },
      });
      const repeated = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/external/file.lnk' },
      });
      expect(repeated).toBe(first);
      const snapshot = await portableStore.product.readDomainSnapshot();
      expect(snapshot.sources).toEqual([
        {
          sourceId: first,
          targetKind: 'FILE',
          bindingKind: 'EXTERNAL_ABSOLUTE',
          parentSourceId: null,
        },
      ]);
      expect(snapshot.items).toHaveLength(1);
      expect(snapshot.items[0]).toMatchObject({ sourceId: first, relativeLocatorKey: 'file.lnk' });
    } finally {
      await runtime.dispose();
    }
  });

  it('keeps unchanged FILE discovery item rows stable and revalidates changes and absence before commit', async () => {
    const { createProductSourcePlatformCapabilities } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    const parent = await mkdtemp(join(tmpdir(), '1ku-file-discovery-'));
    const file = join(parent, 'a.md');
    await writeFile(file, '# First');
    const database = new FakeDatabase();
    const base = createProductSourcePlatformCapabilities({} as any);
    let invalidateWitness = false;
    const acquire: ProductSourceHostCapabilities['acquire'] = async function* (...args) {
      if (invalidateWitness && args[1].stage === 'DISCOVERY' && !args[1].discovery && args[3]) {
        yield { status: 'stale' };
        return;
      }
      yield* base.acquire(...args);
    };
    const committed = vi.fn();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: { ...base, acquire },
      observationInitiallyActive: false,
      onCommittedSource: committed,
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: file },
      });
      await runtime.ingestSource(sourceId);
      const first = database.rowsFor(sourceId)[0]!;
      committed.mockClear();
      expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
      expect(committed.mock.calls.filter(([entry]) => entry.stage === 'DISCOVERY')).toHaveLength(1);
      expect(database.rowsFor(sourceId)).toEqual([first]);

      await writeFile(file, '# Updated with a different size');
      invalidateWitness = true;
      committed.mockClear();
      expect((await runtime.ingestSource(sourceId)).status).toBe('STALE_DISCARDED');
      expect(database.rowsFor(sourceId)).toEqual([first]);
      expect(committed).not.toHaveBeenCalled();

      invalidateWitness = false;
      await rm(file);
      expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
      const missing = database.rowsFor(sourceId)[0]!;
      expect(missing).toMatchObject({ itemId: first.itemId, presence: 'MISSING_ON_DEVICE' });
      expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
      expect(database.rowsFor(sourceId)).toEqual([missing]);

      await writeFile(file, '# Returned');
      expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
      expect(database.rowsFor(sourceId)).toEqual([
        expect.objectContaining({ itemId: first.itemId, presence: 'PRESENT' }),
      ]);
    } finally {
      await runtime.dispose();
      await database.dispose();
      await rm(parent, { recursive: true, force: true });
    }
  });

  it.each(['directory', 'alias'] as const)(
    'reconciles a changed sibling after a stable %s and retains the restored file identity',
    async (replacement) => {
      const { createProductSourcePlatformCapabilities } =
        await import('@/platform/obsidian/product-source-platform-capabilities');
      const root = await mkdtemp(join(tmpdir(), '1ku-reconcile-existing-'));
      for (const folder of ['one', 'two']) {
        await mkdir(join(root, folder));
        await writeFile(join(root, folder, 'note.md'), '# First');
      }
      const database = new FakeDatabase();
      const base = createProductSourcePlatformCapabilities({} as any);
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        ...productOptions(database),
        host: base,
        observationInitiallyActive: false,
      });
      try {
        const sourceId = await registerMountedSource(runtime, {
          binding: { kind: 'EXTERNAL_ABSOLUTE', locator: root },
        });
        await runtime.ingestSource(sourceId);
        const product = fixtureProducts.get(runtime)!;
        const initial = (await product.readSourceIngestionItems({ sourceId })).items;
        expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
        expect((await product.readSourceIngestionItems({ sourceId })).items).toEqual(initial);
        const [bad, good] = initial;
        if (!bad || !good) throw new Error('EXPECTED_TWO_ITEMS');
        const badPath = join(root, bad.relativeLocatorKey);
        const goodPath = join(root, good.relativeLocatorKey);
        if (replacement === 'alias') {
          await rm(badPath);
          await rm(dirname(badPath), { recursive: true });
          await symlink(
            dirname(goodPath),
            dirname(badPath),
            process.platform === 'win32' ? 'junction' : 'dir',
          );
          const source = (await product.readSourcesById([sourceId]))[0]!;
          const route = await base.resolveRuntimeRoute(root, 'DIRECTORY', source);
          const change = {
            relativeLocatorKey: bad.relativeLocatorKey,
            expectedPresence: 'PRESENT' as const,
          };
          expect(
            await collectAcquisition(
              base.acquire(
                source,
                {
                  route,
                  stage: 'DISCOVERY',
                  discovery: { kind: 'ITEM_HINTS' },
                },
                [],
                { kind: 'ITEM_HINTS', changes: [change] },
              ),
            ),
          ).toEqual({ status: 'stale' });
          for (const expectedPresence of ['PRESENT', 'ABSENT'] as const) {
            expect(
              await collectAcquisition(
                base.acquire(
                  source,
                  {
                    route,
                    stage: 'DISCOVERY',
                    reliableChanges: false,
                  },
                  [],
                  { kind: 'ITEM_HINTS', changes: [{ ...change, expectedPresence }] },
                ),
              ),
            ).toEqual({ status: 'stale' });
          }
        } else {
          await rm(badPath);
          await mkdir(badPath);
        }
        await writeFile(goodPath, '# Changed size');
        expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
        const next = (await product.readSourceIngestionItems({ sourceId })).items;
        expect(next[0]).toEqual(bad);
        expect(next[1]).toMatchObject({ itemId: good.itemId, presence: 'PRESENT' });
        expect(next[1]!.lastSeenRevision).toBeGreaterThan(good.lastSeenRevision);

        if (replacement === 'directory') {
          await rm(goodPath);
          expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
          const missing = (await product.readSourceIngestionItems({ sourceId })).items;
          expect(missing[1]).toMatchObject({ itemId: good.itemId, presence: 'MISSING_ON_DEVICE' });
          expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
          expect((await product.readSourceIngestionItems({ sourceId })).items).toEqual(missing);

          await writeFile(goodPath, '# Returned');
          expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
          expect((await product.readSourceIngestionItems({ sourceId })).items[1]).toMatchObject({
            itemId: good.itemId,
            presence: 'PRESENT',
          });
        }
      } finally {
        await runtime.dispose();
        await database.dispose();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it('reconciles the old file and directory spelling after an offline case-only rename and child deletion', async () => {
    const { createProductSourcePlatformCapabilities } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    const root = await mkdtemp(join(tmpdir(), '1ku-reconcile-case-'));
    await mkdir(join(root, 'Sub'));
    await writeFile(join(root, 'Notes.md'), '# Original');
    await writeFile(join(root, 'Sub', 'a.md'), '# Child');
    await writeFile(join(root, 'Sub', 'removed.md'), '# Removed while offline');
    const database = new FakeDatabase();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: createProductSourcePlatformCapabilities({} as any),
      observationInitiallyActive: false,
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: root },
      });
      expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
      const product = fixtureProducts.get(runtime)!;
      const before = (await product.readSourceIngestionItems({ sourceId })).items;
      for (const [oldName, newName] of [
        ['Notes.md', 'notes.md'],
        ['Sub', 'sub'],
      ] as const) {
        const intermediate = join(root, 'rename-intermediate');
        await rename(join(root, oldName), intermediate);
        await rename(intermediate, join(root, newName));
      }
      await rm(join(root, 'sub', 'removed.md'));
      expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
      const after = (await product.readSourceIngestionItems({ sourceId })).items;
      expect(
        after
          .filter((row) => row.presence === 'PRESENT')
          .map((row) => row.relativeLocatorKey)
          .toSorted(),
      ).toEqual(['notes.md', 'sub/a.md']);
      expect(
        after.filter((row) => row.presence === 'MISSING_ON_DEVICE').map((row) => row.itemId),
      ).toEqual(before.map((row) => row.itemId));
      expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
      expect((await product.readSourceIngestionItems({ sourceId })).items).toEqual(after);
    } finally {
      await runtime.dispose();
      await database.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reconciles C01 UNKNOWN at revision zero and does not reacquire a newly discovered item', async () => {
    const { createProductSourcePlatformCapabilities } =
      await import('@/platform/obsidian/product-source-platform-capabilities');
    const root = await mkdtemp(join(tmpdir(), '1ku-reconcile-unknown-'));
    await writeFile(join(root, 'new.md'), '# New');
    const database = new FakeDatabase();
    const portableStore = new MemoryPortableStore();
    const base = createProductSourcePlatformCapabilities({} as any);
    const acquire = vi.fn(base.acquire.bind(base));
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: { ...base, acquire },
      observationInitiallyActive: false,
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: root },
      });
      const relativeLocatorKey = parseRelativeLocatorKey('unknown.md');
      const itemId = createItemId();
      await applyFixtureOperations(portableStore, [
        { kind: 'REGISTER_ITEM', sourceId, itemId, relativeLocatorKey },
      ]);
      const product = fixtureProducts.get(runtime)!;
      expect(await product.readSourceIngestionItems({ sourceId })).toMatchObject({
        revision: 0,
        items: [{ itemId, continuity: 'UNKNOWN', lastSeenRevision: 1 }],
      });
      acquire.mockClear();
      expect((await runtime.ingestSource(sourceId)).status).toBe('COMMITTED');
      const existing = acquire.mock.calls.filter(
        ([, device]) => device.discovery?.kind === 'RECONCILE_EXISTING',
      );
      expect(existing.map(([, , , intent]) => intent?.changes)).toEqual([
        [{ relativeLocatorKey, expectedPresence: 'UNKNOWN' }],
      ]);
      expect((await product.readSourceIngestionItems({ sourceId })).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ itemId, continuity: 'UNKNOWN', lastSeenRevision: 1 }),
          expect.objectContaining({ relativeLocatorKey: 'new.md', continuity: 'PRESENT' }),
        ]),
      );
    } finally {
      await runtime.dispose();
      await database.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serializes concurrent registration against one current Portable snapshot', async () => {
    const portableStore = new MemoryPortableStore();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      host: host(),
      ...productOptions(new FakeDatabase()),
    });

    const results = await Promise.allSettled([
      runtime.registerSource({ binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' } }),
      runtime.registerSource({ binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' } }),
    ]);

    expect(results.every(({ status }) => status === 'fulfilled')).toBe(true);
    expect(
      new Set(results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : [])))
        .size,
    ).toBe(1);
    expect((await portableStore.product.readDomainSnapshot()).sources).toHaveLength(1);
    await runtime.dispose();
  });

  it.each(['activation', 'trash recovery'] as const)(
    'stops startup at the next boundary when the session closes during %s',
    async (phase) => {
      const database = new FakeDatabase();
      const { product } = productOptions(database);
      const entered = deferred();
      const finish = deferred();
      const closing = new AbortController();
      const beforeWriterLeaseRelease = vi.fn(async () => undefined);
      const readBaseline = vi.spyOn(product, 'readDomainSnapshot');
      const readTrash = vi.spyOn(product, 'readDeviceSourceState');
      const activate = ProductSourceC01Runtime.prototype.activate;
      const pause = async () => {
        readBaseline.mockClear();
        readTrash.mockClear();
        entered.resolve();
        await finish.promise;
      };
      const pausedActivation =
        phase === 'activation'
          ? vi
              .spyOn(ProductSourceC01Runtime.prototype, 'activate')
              .mockImplementationOnce(async function (this: ProductSourceC01Runtime, ...args) {
                await activate.apply(this, args);
                await pause();
              })
          : undefined;
      if (phase === 'trash recovery') {
        const read = product.readDeviceSourceState.bind(product);
        readTrash.mockImplementationOnce(async (...args) => {
          const state = await read(...args);
          await pause();
          return state;
        });
      }
      try {
        const opening = createRuntime({
          libraryId: createLibraryId(),
          portableStore: new MemoryPortableStore(),
          mainFixture: new MainFixture(),
          database,
          product,
          host: host(),
          beforeWriterLeaseRelease,
          disposalSignal: closing.signal,
        });
        const rejected = expect(opening).rejects.toMatchObject({ name: 'AbortError' });
        await entered.promise;
        closing.abort();
        finish.resolve();
        await rejected;
        expect(readBaseline).not.toHaveBeenCalled();
        expect(readTrash).not.toHaveBeenCalled();
        expect(beforeWriterLeaseRelease).toHaveBeenCalledOnce();
      } finally {
        finish.resolve();
        pausedActivation?.mockRestore();
        await database.dispose();
      }
    },
  );

  it('rolls back partial runtime creation even when an acquired observation cleanup throws', async () => {
    const database = new FakeDatabase();
    const libraryId = createLibraryId();
    const startupCause = new Error('TEST_VAULT_OBSERVER_STARTUP_FAILED');
    const cleanupCause = new Error('TEST_EXTERNAL_OBSERVER_EXIT_FAILED');
    const externalExit = vi.fn(() => {
      throw cleanupCause;
    });
    const beforeWriterLeaseRelease = vi.fn(async () => undefined);
    try {
      const options = {
        libraryId,
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        ...productOptions(database),
        beforeWriterLeaseRelease,
      };
      await expect(
        createRuntime({
          ...options,
          host: {
            ...host(),
            createExternalObservation: () => ({ async replaceRoots() {}, dispose: externalExit }),
            createVaultObservation() {
              throw startupCause;
            },
          },
        }),
      ).rejects.toMatchObject({ errors: [startupCause, cleanupCause] });
      expect(externalExit).toHaveBeenCalledOnce();
      expect(beforeWriterLeaseRelease).toHaveBeenCalledOnce();
      const reopened = await createRuntime({ ...options, host: host() });
      await reopened.dispose();
    } finally {
      await database.dispose();
    }
  });

  it('continues both observation cleanup and accepted drain after an observation disposer throws', async () => {
    const database = new BlockingMaterializeDatabase();
    const cause = new Error('TEST_EXTERNAL_EXIT_FAILED');
    const externalExit = vi.fn(() => {
      throw cause;
    });
    const vaultExit = vi.fn();
    const beforeWriterLeaseRelease = vi.fn(async () => undefined);
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: {
        ...host(),
        createExternalObservation: () => ({ async replaceRoots() {}, dispose: externalExit }),
        createVaultObservation: () => ({ async replaceSources() {}, dispose: vaultExit }),
      },
      beforeWriterLeaseRelease,
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      });
      const ingestion = runtime.ingestSource(sourceId);
      await database.materializeStarted;
      const closing = runtime.dispose();
      const rejected = expect(closing).rejects.toBe(cause);
      expect(runtime.dispose()).toBe(closing);
      expect(externalExit).toHaveBeenCalledOnce();
      expect(vaultExit).toHaveBeenCalledOnce();
      expect(beforeWriterLeaseRelease).not.toHaveBeenCalled();
      database.finishMaterialize();
      expect((await ingestion).status).toBe('COMMITTED');
      await rejected;
      expect(beforeWriterLeaseRelease).toHaveBeenCalledOnce();
    } finally {
      database.finishMaterialize();
      await runtime.dispose().catch(() => undefined);
      await database.dispose();
    }
  });

  it('coalesces edit sends while transport I/O permits Main edits and exit cancels unsent timers', async () => {
    const database = new FakeDatabase();
    const store = new MemoryPortableStore();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      host: host(),
      ...productOptions(database),
    });
    await runtime.reconcileTransport();
    await runtime.setObservationActive(false);
    const checkpointStatus = vi.spyOn(store.product, 'readC01CheckpointStatus');
    const entered = deferred(),
      release = deferred();
    const readEntered = deferred(),
      readRelease = deferred();
    const nativeSetTimeout = setTimeout,
      nativeClearTimeout = clearTimeout;
    const originalPublish = store.publishC01Artifact;
    const publish = vi.spyOn(store, 'publishC01Artifact').mockImplementationOnce(async (input) => {
      entered.resolve();
      await release.promise;
      await originalPublish.call(store, input);
    });
    let observe: ReturnType<typeof vi.spyOn> | undefined;
    const withinDeadline = async (work: Promise<unknown>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          work,
          new Promise<never>((_, reject) => {
            timer = nativeSetTimeout(
              () => reject(new Error('C01_TRANSPORT_BLOCKED_MAIN_EDIT')),
              1500,
            );
          }),
        ]);
      } finally {
        nativeClearTimeout(timer);
      }
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await runtime.setObservationActive(true);
      const spaceId = await runtime.createSpace('A');
      expect(runtime.isSyncInProgress()).toBe(false);
      await vi.advanceTimersByTimeAsync(2999);
      expect(publish).not.toHaveBeenCalled();
      await runtime.updateSpaceProfile(spaceId, 'B');
      await vi.advanceTimersByTimeAsync(2999);
      expect(publish).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await entered.promise;
      await withinDeadline(runtime.updateSpaceProfile(spaceId, 'C'));
      expect((await store.product.readDomainSnapshot()).spaces[0]?.name).toBe('C');
      const checks = checkpointStatus.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1000);
      expect(checkpointStatus.mock.calls.length).toBeGreaterThan(checks);
      release.resolve();
      await vi.advanceTimersByTimeAsync(0);
      await runtime.reconcileTransport();
      expect(await store.product.readPendingC01Publications()).toEqual([]);

      const originalObserve = store.observeTransportUpdateArtifacts;
      observe = vi
        .spyOn(store, 'observeTransportUpdateArtifacts')
        .mockImplementationOnce(async () => {
          readEntered.resolve();
          await readRelease.promise;
          return originalObserve.call(store);
        });
      const reconciling = runtime.reconcileTransport();
      await readEntered.promise;
      await withinDeadline(runtime.updateSpaceProfile(spaceId, 'D'));
      readRelease.resolve();
      await reconciling;
      expect((await store.product.readDomainSnapshot()).spaces[0]?.name).toBe('D');

      await runtime.createSpace('Saved, not sent');
      const count = publish.mock.calls.length;
      await runtime.dispose();
      const maintenanceCount = checkpointStatus.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3000);
      expect(publish.mock.calls.length).toBe(count);
      expect(checkpointStatus.mock.calls.length).toBe(maintenanceCount);
      expect((await store.product.readPendingC01Publications()).length).toBeGreaterThan(0);
    } finally {
      release.resolve();
      readRelease.resolve();
      vi.useRealTimers();
      await runtime.dispose();
      observe?.mockRestore();
      publish.mockRestore();
      checkpointStatus.mockRestore();
      await database.dispose();
    }
  });

  it.each([false, true])(
    'drains accepted C01 publication before releasing the writer (failure=%s)',
    async (failure) => {
      const database = new FakeDatabase();
      const store = new MemoryPortableStore();
      const entered = deferred();
      const release = deferred();
      const beforeWriterLeaseRelease = vi.fn(async () => undefined);
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: store,
        mainFixture: new MainFixture(),
        host: host(),
        ...productOptions(database),
        beforeWriterLeaseRelease,
      });
      // Settle startup publication before blocking the command's accepted continuation.
      await runtime.reconcileTransport();
      const originalPublish = store.publishC01Artifact;
      const publish = vi.spyOn(store, 'publishC01Artifact');
      publish.mockImplementationOnce(async (input) => {
        entered.resolve();
        await release.promise;
        if (failure) throw new Error('TEST_C01_PUBLICATION_FAILED');
        await originalPublish.call(store, input);
      });
      try {
        const spaceId = await runtime.createSpace('Committed before publication');
        await entered.promise;
        expect((await store.product.readDomainSnapshot()).spaces).toContainEqual(
          expect.objectContaining({ spaceId }),
        );
        const closing = runtime.dispose();
        expect(runtime.dispose()).toBe(closing);
        await expect(runtime.createSpace('Rejected after close')).rejects.toThrow(
          'PRODUCT_SOURCE_INGESTION_RUNTIME_DISPOSED',
        );
        expect(beforeWriterLeaseRelease).not.toHaveBeenCalled();
        release.resolve();
        await closing;
        expect(beforeWriterLeaseRelease).toHaveBeenCalledOnce();
        const pending = await store.product.readPendingC01Publications();
        expect(pending.length > 0).toBe(failure);
      } finally {
        release.resolve();
        await runtime.dispose();
        publish.mockRestore();
        await database.dispose();
      }
    },
  );

  it.each([
    ['DISCOVERY', 'cancel'],
    ['CONTENT', 'cancel'],
    ['DISCOVERY', 'failure'],
    ['CONTENT', 'failure'],
    ['DISCOVERY', 'unrelated-abort'],
    ['CONTENT', 'unrelated-abort'],
  ] as const)(
    'classifies %s iterator exit by its own cancellation reason (%s)',
    async (stage, outcome) => {
      const database = new FakeDatabase();
      const base = host();
      const entered = deferred(),
        release = deferred();
      const controller = new AbortController();
      const failure =
        outcome === 'unrelated-abort'
          ? new DOMException('Independent acquisition failure', 'AbortError')
          : new Error('TEST_ACQUISITION_EXIT_FAILED');
      const log = vi.spyOn(runtimeDiagnostics, 'error').mockImplementation(() => {});
      const beforeWriterLeaseRelease = vi.fn(async () => {});
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        ...productOptions(database),
        beforeWriterLeaseRelease,
        observationInitiallyActive: false,
        host: {
          ...base,
          async *acquire(...args) {
            if (args[1].stage !== stage) {
              yield* base.acquire(...args);
              return;
            }
            entered.resolve();
            await release.promise;
            if (outcome !== 'cancel') throw failure;
            try {
              yield* base.acquire(...args);
            } finally {
              // Exercise a Host cancellation that races with a completed content failure.
              // eslint-disable-next-line no-unsafe-finally
              if (args[1].signal?.aborted) throw args[1].signal.reason;
            }
          },
        },
      });
      try {
        const sourceId = await registerMountedSource(runtime, {
          binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
          enabled: true,
        });
        const scan = runtime.reconcileEnabledSources(controller.signal).then(
          () => undefined,
          (cause: unknown) => cause,
        );
        await entered.promise;
        controller.abort();
        release.resolve();
        await runtime.dispose();
        const result = await scan;
        if (outcome === 'cancel') {
          expect(result).toBeUndefined();
          expect(runtime.getActivitySnapshot().lastTerminal?.status).not.toBe('FAILED');
          expect(log).not.toHaveBeenCalledWith(
            'IKU_PRODUCT_SOURCE_CONTENT_FAILED',
            expect.anything(),
            expect.anything(),
          );
        } else {
          expect(runtime.getActivitySnapshot().lastTerminal).toMatchObject({
            sourceId,
            status: 'FAILED',
            error: failure,
          });
          expect(log).toHaveBeenCalledWith('IKU_PRODUCT_SOURCE_CONTENT_FAILED', sourceId, failure);
        }
        expect(runtime.getActivitySnapshot().activeSourceIds).toEqual([]);
        expect(beforeWriterLeaseRelease).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        await runtime.dispose();
        await database.dispose();
        log.mockRestore();
      }
    },
  );

  it('drains an accepted queued command before releasing the writer and fences new commands', async () => {
    const database = new BlockingMaterializeDatabase();
    const store = new MemoryPortableStore();
    const beforeWriterLeaseRelease = vi.fn(async () => undefined);
    const controller = new AbortController();
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      host: host(),
      ...productOptions(database),
      disposalSignal: controller.signal,
      beforeWriterLeaseRelease,
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      });
      const ingestion = runtime.ingestSource(sourceId);
      await database.materializeStarted;
      const command = runtime.createSpace('Accepted before close');
      controller.abort();
      const closing = runtime.dispose();
      expect(runtime.dispose()).toBe(closing);
      await expect(runtime.createSpace('Rejected after close')).rejects.toBe(
        controller.signal.reason,
      );
      expect(beforeWriterLeaseRelease).not.toHaveBeenCalled();
      database.finishMaterialize();
      expect((await ingestion).status).toBe('COMMITTED');
      const spaceId = await command;
      await closing;
      expect((await store.product.readDomainSnapshot()).spaces).toContainEqual(
        expect.objectContaining({ spaceId, name: 'Accepted before close' }),
      );
      expect(beforeWriterLeaseRelease).toHaveBeenCalledTimes(1);
    } finally {
      database.finishMaterialize();
      await runtime.dispose();
      await database.dispose();
    }
  });

  it('preserves an already accepted coalesced ingestion when closing stops observation', async () => {
    const database = new FakeDatabase();
    const entered = deferred();
    const release = deferred();
    const capability = host();
    const acquire = vi.fn(capability.acquire);
    acquire.mockImplementationOnce(async function* (...args) {
      entered.resolve();
      await release.promise;
      {
        yield collectAcquisition(capability.acquire(...args));
        return;
      }
    });
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      host: { ...capability, acquire },
      ...productOptions(database),
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      });
      const first = runtime.ingestSource(sourceId);
      await entered.promise;
      const coalesced = runtime.ingestSource(sourceId);
      expect(runtime.getActivitySnapshot().queuedSourceIds).toEqual([sourceId]);
      const closing = runtime.dispose();
      release.resolve();
      expect((await first).status).toBe('COMMITTED');
      expect((await coalesced).status).toBe('COMMITTED');
      await closing;
      expect(sourceAcquisitions(acquire)).toHaveLength(2);
      expect(runtime.getActivitySnapshot().queuedSourceIds).toEqual([]);
    } finally {
      release.resolve();
      await runtime.dispose();
      await database.dispose();
    }
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    'cancels target selection before mutation and consumes late native results (reject=%s, caller=%s)',
    async (rejectPicker, cancelCaller) => {
      const database = new FakeDatabase();
      const entered = deferred();
      const release = deferred();
      const error = new Error('NATIVE_PICKER_FAILED');
      const beforeWriterLeaseRelease = vi.fn(async () => undefined);
      const capability = host();
      capability.pickProductTarget = async () => {
        entered.resolve();
        await release.promise;
        if (rejectPicker) throw error;
        return '/selected/late';
      };
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        host: capability,
        ...productOptions(database),
        beforeWriterLeaseRelease,
      });
      try {
        const sourceId = await registerMountedSource(runtime, {
          binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
        });
        const product = fixtureProducts.get(runtime)!;
        const before = await product.readDomainSnapshot();
        const caller = new AbortController();
        const command = runtime.locateProductTarget(sourceId, undefined, caller.signal);
        const result = expect(command).rejects.toThrow('PRODUCT_SOURCE_INGESTION_RUNTIME_DISPOSED');
        await entered.promise;
        if (cancelCaller) caller.abort();
        const closing = cancelCaller ? Promise.resolve() : runtime.dispose();
        await result;
        await closing;
        expect(beforeWriterLeaseRelease).toHaveBeenCalledTimes(cancelCaller ? 0 : 1);
        release.resolve();
        await Promise.resolve();
        expect(await product.readDomainSnapshot()).toEqual(before);
      } finally {
        release.resolve();
        await runtime.dispose();
        await database.dispose();
      }
    },
  );

  it('waits for an accepted observation read before disposing its dependent runtime', async () => {
    const database = new FakeDatabase();
    const product = new ProductWorkerBridge(database);
    const entered = deferred();
    const release = deferred();
    const beforeWriterLeaseRelease = vi.fn(async () => undefined);
    let onEvent!: (event: ProductSourceExternalObservationEvent) => void | Promise<void>;
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: new MemoryPortableStore(),
      mainFixture: new MainFixture(),
      database,
      product,
      host: {
        ...host(),
        createExternalObservation(callback) {
          onEvent = callback;
          return { async replaceRoots() {}, dispose() {} };
        },
      },
      beforeWriterLeaseRelease,
    });
    try {
      await registerMountedSource(runtime, {
        binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/external' },
      });
      const nativeRead = product.readPendingTrashCleanup.bind(product);
      vi.spyOn(product, 'readPendingTrashCleanup').mockImplementationOnce(async (...args) => {
        const result = await nativeRead(...args);
        entered.resolve();
        await release.promise;
        return result;
      });
      const observation = onEvent({ kind: 'RECONCILE', root: '/external' });
      await entered.promise;
      const closing = runtime.dispose();
      await Promise.resolve();
      expect(beforeWriterLeaseRelease).not.toHaveBeenCalled();
      release.resolve();
      await observation;
      await closing;
      expect(beforeWriterLeaseRelease).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await runtime.dispose();
      await database.dispose();
    }
  });

  it.each(['Vault', 'External', 'missing External'] as const)(
    'blocks %s observation during pending trash without loading unrelated source state',
    async (origin) => {
      const database = new FakeDatabase();
      const product = new ProductWorkerBridge(database);
      const capabilities = host();
      const acquire = vi.fn(capabilities.acquire);
      let available = true;
      let onVault!: (event: ProductSourceVaultObservationEvent) => void | Promise<void>;
      let onExternal!: (event: ProductSourceExternalObservationEvent) => void | Promise<void>;
      const libraryId = createLibraryId();
      const runtime = await createRuntime({
        libraryId,
        portableStore: new MemoryPortableStore(),
        mainFixture: new MainFixture(),
        database,
        product,
        host: {
          ...capabilities,
          acquire,
          async resolveRuntimeRoute() {
            return available
              ? { kind: 'EXTERNAL_FS', rootRealPath: '/outside' }
              : {
                  kind: 'UNAVAILABLE',
                  devicePhysicalRoot: '/outside',
                  observationRoot: '/outside',
                };
          },
          createVaultObservation(callback) {
            onVault = callback;
            return { async replaceSources() {}, dispose() {} };
          },
          createExternalObservation(callback) {
            onExternal = callback;
            return { async replaceRoots() {}, dispose() {} };
          },
        },
      });
      try {
        const sourceId = await registerMountedSource(runtime, {
          binding: { kind: 'EXTERNAL_ABSOLUTE', locator: '/outside' },
        });
        await runtime.ingestSource(sourceId);
        if (origin === 'missing External') {
          available = false;
          await runtime.refreshSourceConsumers();
        }
        await product.commitKnowledgeMutation({
          libraryId,
          domainOperations: [],
          materializationBatches: [],
          c01: { mode: 'NONE' },
          devicePatch: {
            trash: {
              kind: 'PREPARE',
              pending: {
                phase: 'PREPARED',
                operationId: 'observation-pending-trash',
                targetBindingKind: 'EXTERNAL_ABSOLUTE',
                targetCanonicalLocator: '/outside',
                nativeAbsolutePath: '/outside',
                target: { sourceId, relativeScopeKey: '' },
                affectedSourceIds: [sourceId],
                retirementOperations: [{ kind: 'RETIRE_PHYSICAL_SOURCE', sourceId }],
              },
            },
          },
        });
        const before = await product.readDomainSnapshot();
        const fullRead = vi.spyOn(product, 'readDeviceSourceState');
        const pendingRead = vi.spyOn(product, 'readPendingTrashCleanup');
        acquire.mockClear();
        if (origin === 'Vault') await onVault({ kind: 'DIRTY', sourceId });
        else await onExternal({ kind: 'RECONCILE', root: '/outside' });
        await vi.waitFor(() => expect(pendingRead).toHaveBeenCalled());
        await runtime.dispose();
        expect(acquire).not.toHaveBeenCalled();
        expect(fullRead).not.toHaveBeenCalled();
        expect(await product.readDomainSnapshot()).toEqual(before);
        expect((await product.readPendingTrashCleanup())?.phase).toBe('PREPARED');
      } finally {
        await runtime.dispose();
        await database.dispose();
      }
    },
  );

  it.each([false, true])(
    'completes Product terminal before delayed/rejected Search handoff (reject=%s)',
    async (rejectSearch) => {
      const database = new BlockingMaterializeDatabase();
      let releaseHandoff!: () => void;
      let markHandoffStarted!: () => void;
      const handoffStarted = new Promise<void>((resolvePromise) => {
        markHandoffStarted = resolvePromise;
      });
      const handoffRelease = new Promise<void>((resolvePromise) => {
        releaseHandoff = resolvePromise;
      });
      const onActivitySnapshot = vi.fn();
      const beforeWriterLeaseRelease = vi.fn(async () => undefined);
      const portableStore = new MemoryPortableStore();
      const runtime = await createRuntime({
        libraryId: createLibraryId(),
        portableStore,
        mainFixture: new MainFixture(),
        host: host(),
        ...productOptions(database),
        onActivitySnapshot,
        beforeWriterLeaseRelease,
        onCommittedSource: async () => {
          markHandoffStarted();
          await handoffRelease;
          if (rejectSearch) throw new Error('SEARCH_CONSUMER_FAILURE');
        },
      });
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
        enabled: true,
      });
      const ingestion = runtime.ingestSource(sourceId);
      await database.materializeStarted;
      let registrationResolved = false;
      const registration = runtime
        .registerSource({ binding: { kind: 'VAULT_RELATIVE', locator: 'Other' }, enabled: false })
        .then(() => {
          registrationResolved = true;
        });
      await Promise.resolve();
      expect(registrationResolved).toBe(false);

      database.finishMaterialize();
      await handoffStarted;
      await registration;
      expect(registrationResolved).toBe(true);
      const result = await ingestion;
      expect(result.status).toBe('COMMITTED');
      expect(runtime.getActivitySnapshot().activeSourceIds).toEqual([]);
      expect(runtime.getActivitySnapshot().lastTerminal).toEqual({ sourceId, status: 'COMMITTED' });
      expect(
        onActivitySnapshot.mock.calls.some(([snapshot]) =>
          snapshot.activeSourceIds.includes(sourceId),
        ),
      ).toBe(true);
      const committed = await portableStore.product.readDomainSnapshot();
      let disposalFinished = false;
      const closing = runtime.dispose();
      expect(runtime.dispose()).toBe(closing);
      void closing.then(() => {
        disposalFinished = true;
      });
      await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 0));
      expect(disposalFinished).toBe(false);
      expect(beforeWriterLeaseRelease).not.toHaveBeenCalled();
      releaseHandoff();
      await closing;
      expect(beforeWriterLeaseRelease).toHaveBeenCalledTimes(1);
      expect(await portableStore.product.readDomainSnapshot()).toEqual(committed);
      expect(runtime.getActivitySnapshot().lastTerminal?.status).toBe('COMMITTED');
      expect(runtime.dispose()).toBe(closing);
    },
  );

  it('uses latest Host truth so a surviving independent child Source is not retired by parent trash', async () => {
    const portableStore = new MemoryPortableStore();
    const parentSourceId = createSourceId();
    const childSourceId = createSourceId();
    const spaceId = createContentSpaceId();
    await applyFixtureOperations(portableStore, [
      { kind: 'CREATE_SPACE', spaceId, name: 'Space' },
      {
        kind: 'REGISTER_SOURCE',
        sourceId: parentSourceId,
        targetKind: 'DIRECTORY' as const,
        bindingKind: 'VAULT_RELATIVE',
        parentSourceId: null,
        vaultLocator: 'A' as any,
      },
      {
        kind: 'REGISTER_SOURCE',
        sourceId: childSourceId,
        targetKind: 'DIRECTORY' as const,
        bindingKind: 'VAULT_RELATIVE',
        parentSourceId: parentSourceId,
        vaultLocator: 'A/B' as any,
      },
      { kind: 'ADD_SPACE_ROOT_MOUNT', spaceId, sourceId: childSourceId, relativeScopeKey: '' },
      { kind: 'ADD_SPACE_ROOT_MOUNT', spaceId, sourceId: parentSourceId, relativeScopeKey: '' },
    ]);

    let trashConfirmed = false;
    const retired: SourceId[] = [];
    const baseHost = host();
    const latestTruthHost: ProductSourceHostCapabilities = {
      ...baseHost,
      async resolveProductTarget(route, _kind, scope) {
        if (route.kind === 'UNAVAILABLE') throw new Error('TEST_ROUTE_REQUIRED');
        return [route.rootRealPath, scope].filter(Boolean).join('/');
      },
      async resolveRegistration(input, existing) {
        if (input.kind === 'VAULT_RELATIVE') return baseHost.resolveRegistration(input, existing);
        return {
          kind: 'VAULT_RELATIVE',
          portableVaultLocator: 'A' as any,
          devicePhysicalRoot: '/vault/A',
          comparisons: existing.map(({ source, devicePhysicalRoot }) => ({
            existingSourceId: source.sourceId,
            relation:
              devicePhysicalRoot === input.locator ? ('SAME' as const) : ('DISTINCT' as const),
          })),
        };
      },
      async systemTrashTarget(path) {
        expect(path).toBe('/vault/A');
        trashConfirmed = true;
      },
      async *acquire(source, device) {
        if (!device.route || device.route.kind === 'UNAVAILABLE')
          throw new Error('TEST_ROUTE_REQUIRED');
        {
          yield {
            status: 'candidate',
            candidate: {
              source,
              availability: 'AVAILABLE',
              binding: {
                kind: 'VAULT_RELATIVE',
                locator: source.vaultLocator ?? '',
                locatorKey: source.vaultLocator ?? '',
                rootRealPath: device.route.rootRealPath,
              },
              scopeResult: 'COMPLETE_SUCCESS',
              negativeAdmission: 'CONFIRMED_LOCAL_ABSENCE',
              items: [],
            },
          };
          return;
        }
      },
    };
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      host: latestTruthHost,
      ...productOptions(new FakeDatabase()),
      onPhysicalSourceRetired(sourceId) {
        retired.push(sourceId);
      },
    });

    await runtime.rebindSource(parentSourceId, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'A' },
      enabled: true,
    });
    await runtime.rebindSource(childSourceId, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'SurvivingB' },
      enabled: true,
    });

    const target = { sourceId: parentSourceId };
    await runtime.deletePhysicalTarget(
      target,
      (await runtime.previewPhysicalDelete(target)).targetPath,
    );

    expect(trashConfirmed).toBe(true);
    const snapshot = await portableStore.product.readDomainSnapshot();
    expect(snapshot.sources.map(({ sourceId }) => sourceId)).toEqual([childSourceId]);
    expect(snapshot.sources[0]?.parentSourceId).toBeNull();
    expect(snapshot.mounts).toEqual([{ spaceId, sourceId: childSourceId, relativeScopeKey: '' }]);
    expect(retired).toEqual([parentSourceId]);
    await runtime.dispose();
  });

  it('reuses one replacement identity across Product failures after a rename witness was acknowledged', async () => {
    const database = new FakeDatabase();
    const portableStore = new MemoryPortableStore();
    let renamed = false;
    let witnessAcknowledged = false;
    const baseHost = host();
    const renameHost: ProductSourceHostCapabilities = {
      ...baseHost,
      async *acquire(source, device, shadows) {
        const acquired = await collectAcquisition(baseHost.acquire(source, device, shadows));
        if (!renamed || acquired.status !== 'candidate') {
          yield acquired;
          return;
        }
        const base = acquired.candidate.items[0]!;
        {
          yield {
            status: 'candidate',
            candidate: {
              ...acquired.candidate,
              items: [
                { ...base, relativeLocator: 'a.md', relativeLocatorKey: 'a.md' as any },
                {
                  ...base,
                  relativeLocator: 'b.md',
                  relativeLocatorKey: 'b.md' as any,
                  ...(witnessAcknowledged
                    ? {}
                    : {
                        trustedPreviousLocatorKey: 'a.md' as any,
                        trustedRenameWitnessId: 'rename-retry',
                      }),
                },
              ],
            },
          };
          return;
        }
      },
      acknowledgeRenameWitnesses(witnessIds) {
        if (witnessIds.includes('rename-retry')) witnessAcknowledged = true;
      },
    };
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore,
      mainFixture: new MainFixture(),
      host: renameHost,
      ...productOptions(database),
    });
    const sourceId = await registerMountedSource(runtime, {
      binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      enabled: true,
    });
    await runtime.ingestSource(sourceId);
    const original = (await portableStore.product.readDomainSnapshot()).items[0]!.itemId;
    renamed = true;
    database.failMaterializeCount = 2;
    await expect(runtime.ingestSource(sourceId)).rejects.toThrow('TEST_MATERIALIZE_FAILED');
    await expect(runtime.ingestSource(sourceId)).rejects.toThrow('TEST_MATERIALIZE_FAILED');
    await runtime.ingestSource(sourceId);

    const items = (await portableStore.product.readDomainSnapshot()).items;
    const moved = items.find((item) => item.relativeLocatorKey === 'b.md');
    const replacement = items.find((item) => item.relativeLocatorKey === 'a.md');
    expect(witnessAcknowledged).toBe(true);
    expect(moved?.itemId).toBe(original);
    expect(replacement?.itemId).not.toBe(original);
    expect(items).toHaveLength(2);
    await runtime.dispose();
  });

  it('acknowledges a rename only after Main COMMIT, independently of later publication failure', async () => {
    const store = new MemoryPortableStore(),
      database = new FakeDatabase(),
      acknowledgements: string[][] = [],
      base = host();
    let renamed = false;
    let witnessAcknowledged = false;
    const runtime = await createRuntime({
      libraryId: createLibraryId(),
      portableStore: store,
      mainFixture: new MainFixture(),
      ...productOptions(database),
      host: {
        ...base,
        async *acquire(source, device, shadows) {
          const acquired = await collectAcquisition(base.acquire(source, device, shadows));
          if (!renamed || acquired.status !== 'candidate') {
            yield acquired;
            return;
          }
          {
            yield {
              ...acquired,
              candidate: {
                ...acquired.candidate,
                items: [
                  {
                    ...acquired.candidate.items[0]!,
                    relativeLocator: 'b.md',
                    relativeLocatorKey: parseRelativeLocatorKey('b.md'),
                    ...(witnessAcknowledged
                      ? {}
                      : {
                          trustedPreviousLocatorKey: parseRelativeLocatorKey('a.md'),
                          trustedRenameWitnessId: 'rename-1',
                        }),
                  },
                ],
              },
            };
            return;
          }
        },
        acknowledgeRenameWitnesses: (ids) => {
          acknowledgements.push([...ids]);
          if (ids.includes('rename-1')) witnessAcknowledged = true;
        },
      },
    });
    try {
      const sourceId = await registerMountedSource(runtime, {
        binding: { kind: 'VAULT_RELATIVE', locator: 'Notes' },
      });
      await runtime.ingestSource(sourceId);
      acknowledgements.length = 0;
      renamed = true;
      database.failMaterializeCount = 1;
      await expect(runtime.ingestSource(sourceId)).rejects.toThrow('TEST_MATERIALIZE_FAILED');
      expect(acknowledgements).toEqual([]);
      store.failNextPublish = true;
      await expect(runtime.ingestSource(sourceId)).resolves.toMatchObject({ status: 'COMMITTED' });
      expect(acknowledgements).toEqual([['rename-1']]);
      expect((await store.product.readDomainSnapshot()).items[0]?.relativeLocatorKey).toBe('b.md');
      expect((await store.product.readPendingC01Publications()).length).toBeGreaterThan(0);
    } finally {
      await runtime.dispose();
      await database.dispose();
    }
  });
});
