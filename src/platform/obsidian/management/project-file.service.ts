import { createHash } from 'node:crypto';
import { isAbsolute, relative, sep } from 'node:path';
import { externalFileLocator, relativeMarkdownFileTarget } from '../external-file-locator';
import { FileSystemAdapter } from 'obsidian';
import type { App, MarkdownView, TFile } from 'obsidian';
import { OnEvent } from '@/app/runtime/management/decorators';
import type { ProductWorkerBridge } from '@/data/knowledge/product-worker-bridge';
import type { ProductSourceIngestionRuntime } from '@/app/wiring/product-source-ingestion-runtime';
import type { IkuKanbanAttachmentRecoveryTarget } from '@/core/1ku-kanban/attachment-contract';
import {
  isPendingKanbanBodyCreation,
  type IkuKanbanFileWork,
} from '@/core/1ku-kanban/body-contract';
import type { KnowledgeVaultFileLink } from '@/core/knowledge/query-contract';
import { parseItemId } from '@/core/items/item-id';
import { parseSourceId } from '@/core/knowledge/product-model';
import { parseRelativeLocatorKey } from '@/core/sources/relative-locator-key';
import { filesystemRelation } from '@/core/sources/physical-path';
import { normalizeTag } from '@/core/tags/tag';
import { readMarkdownFrontmatterTags, applyMarkdownSemanticOperation } from '@/data/markdown';
import * as diagnostics from '@/core/diagnostics/runtime-diagnostics';
import { processCurrentMarkdownSemanticOperation, readCurrentMarkdownSource } from '../markdown';
import type { MarkdownSemanticOperation } from '@/core/markdown';
import type { createKanbanBodyFiles } from '../product-source-platform-capabilities';

type BodyFiles = ReturnType<typeof createKanbanBodyFiles>;
type LabelTarget = { file: TFile; source: string; tags: readonly string[] };

/** Raw publication operations for one already-admitted, serialized business command. */
export interface ProjectFilePublication {
  ensureCardBody(id: string): Promise<KnowledgeVaultFileLink>;
  labelTarget(id: string): Promise<LabelTarget>;
  publishFileWork(work: IkuKanbanFileWork, recovering: boolean): Promise<void>;
  resumeCardFileWrites(id: string): Promise<void>;
  settleFileWrites(): Promise<void>;
}

/** The original Session's file publication moves intact; Nest owns service lifetime only.
 * Main owns journals/groups/undo, D02 owns syntax, the native editor owns its live buffer.
 */
export class ProjectFileService {
  private context:
    | {
        product: ProductWorkerBridge;
        source: ProductSourceIngestionRuntime;
        files: BodyFiles;
        openViews: (path?: string) => readonly MarkdownView[];
      }
    | undefined;
  private readonly accepted = new Set<Promise<unknown>>();
  private readonly openings = new Map<
    string,
    {
      pending?: Promise<KnowledgeVaultFileLink>;
      completion?: Promise<KnowledgeVaultFileLink>;
      file?: TFile;
    }
  >();
  private tail: Promise<unknown> = Promise.resolve();
  private replay: Promise<void> | undefined;
  private stopRenames: (() => void) | undefined;
  private stopped = false;
  private closing: Promise<void> | undefined;
  private readonly onAbort = () => {
    this.stopped = true;
  };

  constructor(
    private readonly app: App,
    private readonly signal: AbortSignal,
  ) {
    signal.addEventListener('abort', this.onAbort, { once: true });
    if (signal.aborted) this.onAbort();
  }

  bind(
    product: ProductWorkerBridge,
    source: ProductSourceIngestionRuntime,
    files: BodyFiles,
    openViews: (path?: string) => readonly MarkdownView[],
    onAttachmentsMoved?: (cards: ReadonlySet<string>) => void,
  ): void {
    if (this.stopped || this.signal.aborted) throw new Error('PROJECT_FILE_SERVICE_CLOSED');
    if (this.context) throw new Error('PROJECT_FILE_SERVICE_ALREADY_BOUND');
    this.context = { product, source, files, openViews };
    this.stopRenames = files.observeRenames((from, to, directory) => {
      if (this.stopped) return;
      void this.accept(async () => {
        const fromRelative = parseRelativeLocatorKey(from);
        const toRelative = parseRelativeLocatorKey(to);
        const cards = await product.relocateIkuKanbanVaultFiles({
          fromRelative,
          toRelative,
          fromPath: files.absoluteTargetPath(fromRelative),
          toPath: files.absoluteTargetPath(toRelative),
          directory,
          separator: sep as '/' | '\\',
        });
        if (!this.stopped && cards.length) onAttachmentsMoved?.(new Set(cards));
      }).catch((cause) => diagnostics.error('KANBAN_BODY_RENAME_FAILED', cause));
    });
  }

  private current() {
    if (!this.context) throw new Error('PROJECT_FILE_SERVICE_NOT_READY');
    return this.context;
  }

  getBodyFiles(): BodyFiles {
    return this.current().files;
  }

  /** All document callers share the original accepted-write tail and shutdown drain. */
  withDocumentWrite<T>(operation: () => Promise<T>): Promise<T> {
    return this.accept(() => this.serialize(operation));
  }

  async prepareAttachmentReferences(
    cardId: string,
    target: IkuKanbanAttachmentRecoveryTarget,
    filename: string,
  ) {
    const { product, source, files, openViews } = this.current();
    const card = (await product.readIkuKanbanBodies('attachment', cardId))[0];
    if (!card?.bodyFileItemId) throw new Error('KANBAN_BODY_REFERENCE_NOT_FOUND');
    const bodyItemId = parseItemId(card.bodyFileItemId);
    const targets =
      typeof target === 'string'
        ? (await product.readBodyAttachments(bodyItemId, parseItemId(target))).flatMap(
            (reference) => reference.targets ?? [reference.target],
          )
        : await this.currentBodyAttachmentTargets(cardId, target.bodyTarget);
    if (!targets.length) throw new Error('KANBAN_BODY_REFERENCE_NOT_FOUND');
    const item = (await product.readItemsById([parseItemId(card.bodyFileItemId)]))[0];
    if (!item || item.assetKind !== 'MARKDOWN') throw new Error('KANBAN_BODY_REFERENCE_NOT_FOUND');
    const location = (
      await source.readItemDisplayLocations([
        {
          itemId: item.itemId,
          sourceId: item.sourceId,
          relativeLocator: item.relativeLocatorKey,
          assetKind: item.assetKind,
          availability: item.continuity === 'PRESENT' ? 'PRESENT' : 'MISSING_ON_DEVICE',
        },
      ])
    )[0]?.location;
    if (!location) throw new Error('KANBAN_BODY_REFERENCE_NOT_FOUND');
    let path = files.absoluteTargetPath(location.path);
    const vaultPath = await source.resolveVaultItem(item.sourceId, item.itemId);
    const file = vaultPath ? this.app.vault.getFileByPath(vaultPath) : null;
    if (vaultPath && !file) throw new Error('KANBAN_BODY_REFERENCE_NOT_FOUND');
    const getViews = () => openViews(file?.path ?? externalFileLocator(path));
    const read = () => readCurrentMarkdownSource(this.app.vault, file ?? path, getViews);
    const write = (operation: MarkdownSemanticOperation) =>
      processCurrentMarkdownSemanticOperation(
        this.app.vault,
        file ?? path,
        file ? getViews : () => openViews(),
        operation,
      );
    const before = await read();
    const preflight = applyMarkdownSemanticOperation(before, {
      type: 'RENAME_BODY_REFERENCES',
      targets,
      filename,
    });
    if (preflight.status === 'REJECTED') throw new Error(preflight.reason);
    const externalRoot =
      typeof target !== 'string' && location.kind === 'EXTERNAL'
        ? await product
            .readItemDisplayFacts([item.itemId])
            .then(({ sources, state }) =>
              sources.find(({ sourceId }) => sourceId === item.sourceId)?.targetKind === 'DIRECTORY'
                ? state.sources[item.sourceId]?.binding?.rootRealPath
                : undefined,
            )
        : undefined;
    let original: string | undefined;
    let rollback: MarkdownSemanticOperation | undefined;
    return {
      commit: async (destination: string) => {
        if (item.itemId === target) path = destination;
        original = await read();
        const adapter = this.app.vault.adapter;
        const vaultRelative =
          typeof target !== 'string' && file && adapter instanceof FileSystemAdapter
            ? relative(adapter.getBasePath(), destination)
            : undefined;
        const insideVault =
          vaultRelative !== undefined &&
          !isAbsolute(vaultRelative) &&
          vaultRelative !== '..' &&
          !vaultRelative.startsWith(`..${sep}`);
        const sameExternalSource =
          externalRoot && filesystemRelation(destination, externalRoot) === 'CANDIDATE_CHILD_OF';
        const link = relativeMarkdownFileTarget(
          path,
          destination,
          typeof target !== 'string' && !insideVault && !sameExternalSource,
        );
        const operation: MarkdownSemanticOperation = {
          type: 'RENAME_BODY_REFERENCES',
          targets,
          filename,
          destination: link,
          sourceGuard: original,
        };
        const planned = applyMarkdownSemanticOperation(original, operation);
        if (planned.status === 'REJECTED') throw new Error(planned.reason);
        rollback = planned.status === 'APPLIED' ? planned.rollback : undefined;
        const result = await write(operation);
        if (result.status === 'REJECTED') throw new Error(result.reason);
        await source.refreshItems([item.itemId]);
      },
      rollback: async () => {
        if (!rollback || (await read()) === original) return;
        const result = await write(rollback);
        if (result.status === 'REJECTED') throw new Error(result.reason);
        await source.refreshItems([item.itemId]);
      },
    };
  }

  private async currentBodyAttachmentTargets(cardId: string, target: string) {
    const card = await this.current().product.getIkuKanbanCard(cardId, ['attachments']);
    const bound = card?.bodyAttachments?.find(
      (file) => file.target === target || file.targets?.includes(target),
    );
    if (bound) return bound.targets ?? [bound.target];
    return card?.bodyUnboundFiles?.some((file) => file.target === target) ? [target] : [];
  }

  private accept<T>(operation: () => Promise<T>): Promise<T> {
    if (this.stopped || this.signal.aborted)
      return Promise.reject(new Error('PROJECT_FILE_SERVICE_CLOSED'));
    let work: Promise<T>;
    try {
      work = operation();
    } catch (cause) {
      return Promise.reject(cause);
    }
    this.accepted.add(work);
    const settled = () => this.accepted.delete(work);
    void work.then(settled, settled);
    return work;
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const pending = this.tail.then(operation);
    this.tail = pending.catch(() => {});
    return pending;
  }

  private readonly publication: ProjectFilePublication = {
    ensureCardBody: (id) => this.ensureBody(id),
    labelTarget: (id) => this.labelTarget(id),
    publishFileWork: (work, recovering) => this.publish(work, recovering),
    resumeCardFileWrites: (id) => this.resumeCard(id),
    settleFileWrites: async () => {
      const { product } = this.current();
      for (const work of await product.readIkuKanbanFileWork())
        await this.resumeCard(work.effect.cardId);
    },
  };

  withLabelWrite<T>(
    _id: string,
    operation: (publication: ProjectFilePublication) => Promise<T>,
  ): Promise<T> {
    return this.accept(() => this.serialize(() => operation(this.publication)));
  }

  ensureCardBody(id: string): Promise<KnowledgeVaultFileLink> {
    return this.accept(() => this.ensureBody(id));
  }

  pendingBodyCompletion(id: string): Promise<KnowledgeVaultFileLink> | undefined {
    return this.openings.get(id)?.completion;
  }

  private ensureBody(id: string): Promise<KnowledgeVaultFileLink> {
    const entry = this.openings.get(id) ?? {};
    if (entry.completion) return entry.completion;
    this.openings.set(id, entry);
    const completion = (async () => {
      const link = await this.materializeBody(id);
      const { product } = this.current();
      const pending = (await product.readIkuKanbanFileWork(id)).filter(isPendingKanbanBodyCreation);
      for (const work of pending) await this.publish(work, true, link);
      for (const work of pending) await product.finishIkuKanbanFileWork(work.id);
      return link;
    })();
    entry.completion = completion;
    void completion.then(
      () => this.openings.delete(id),
      () => {
        delete entry.completion;
        if (!entry.file) this.openings.delete(id);
      },
    );
    return completion;
  }

  private materializeBody(id: string): Promise<KnowledgeVaultFileLink> {
    const { product, source, files } = this.current();
    const entry = this.openings.get(id) ?? {};
    if (entry.pending) return entry.pending;
    const opening = (async (): Promise<KnowledgeVaultFileLink> => {
      let record = (await product.readIkuKanbanBodies('card', id))[0];
      if (!record) throw new Error('卡片不存在。');
      let file: TFile;
      if (record.bodyFileItemId) {
        if (!record.bodyFileSourceId) throw new Error('正文文件来源不存在。');
        const path = await source.resolveVaultItem(
          parseSourceId(record.bodyFileSourceId),
          parseItemId(record.bodyFileItemId),
        );
        if (!path) throw new Error('正文笔记无法定位，请先恢复文件。');
        file = await files.ensure({ ...record, bodyPath: path });
      } else {
        const work =
          (await product.readIkuKanbanFileWork(id)).find(
            (pending) => pending.effect.kind === 'body-create',
          ) ?? (await product.prepareIkuKanbanBodyCreation(id));
        if (work.effect.kind !== 'body-create' || work.status === 'undoing')
          throw new Error('KANBAN_BODY_CREATION_TARGET_INVALID');
        let path = work.effect.path;
        if (!path) {
          for (let index = 0; index < 1000; index++) {
            const candidate = await files.planCreation(record, index);
            if (!candidate) continue;
            try {
              await product.reserveIkuKanbanBodyPath(work.id, candidate);
              path = candidate;
              break;
            } catch (cause) {
              if (!(cause instanceof Error && cause.message.includes('KANBAN_BODY_PATH_RESERVED')))
                throw cause;
            }
          }
          if (!path) throw new Error('正文文件重名过多，请调整卡片标题。');
        }
        if (await files.pathExists(path)) {
          file = await files.ensure({ ...record, bodyPath: path });
          if (entry.file !== file)
            throw new Error('正文目标已被占用，已保留现有文件；请移开文件后重试。');
        } else {
          file = await files.createReserved(path, work.bodySeed ?? '');
          entry.file = file;
        }
        const itemId = (
          await source.admitPhysicalTarget({ kind: 'VAULT_RELATIVE', locator: file.path })
        ).itemId;
        if (!itemId) throw new Error('正文文件公共身份未建立。');
        record = (await product.readIkuKanbanBodies('card', id))[0]!;
        if (!(await product.bindIkuKanbanBody(id, record.bodyPath, file.path, itemId)))
          throw new Error('正文文件已创建，但关联未完成，请重试。');
        const sourceId = (await product.readItemsById([itemId]))[0]!.sourceId;
        await source.refreshSourceConsumers({ sourceIds: [sourceId] });
      }
      return { kind: 'VAULT_FILE', path: file.path, name: file.name, extension: file.extension };
    })();
    entry.pending = opening;
    this.openings.set(id, entry);
    void opening.then(
      () => {
        delete entry.pending;
        if (!entry.completion) this.openings.delete(id);
      },
      () => {
        delete entry.pending;
        if (!entry.completion && !entry.file) this.openings.delete(id);
      },
    );
    return opening;
  }

  private async labelTarget(id: string): Promise<LabelTarget> {
    const { product, files, openViews } = this.current();
    const link = await this.ensureBody(id);
    const record = (await product.readIkuKanbanBodies('card', id))[0]!;
    const file = await files.ensure({ ...record, bodyPath: link.path });
    const views = openViews(file.path);
    const source = views[0]?.getViewData() ?? (await this.app.vault.read(file));
    if (views.some((view) => view.getViewData() !== source))
      throw new Error('STALE_CURRENT_SOURCE');
    return { file, source, tags: readMarkdownFrontmatterTags(source) };
  }

  private async publish(
    work: IkuKanbanFileWork,
    recovering: boolean,
    body?: KnowledgeVaultFileLink,
  ): Promise<void> {
    const { product, source: runtime, files, openViews } = this.current();
    if (work.effect.kind === 'body-create') {
      if (work.published) {
        if (work.status !== 'undoing') {
          const current = (await product.readIkuKanbanBodies('card', work.effect.cardId))[0];
          if (!current?.bodyFileItemId) throw new Error('KANBAN_BODY_FILE_IDENTITY_CONFLICT');
          await runtime.refreshItems([parseItemId(current.bodyFileItemId)]);
        }
        return;
      }
      if (work.status === 'undoing') {
        const record = (await product.readIkuKanbanBodies('card', work.effect.cardId))[0];
        if (record?.bodyFileItemId) {
          const file = await files.ensure(record);
          const views = openViews(file.path);
          const text = views[0]?.getViewData() ?? (await this.app.vault.read(file));
          if (views.some((view) => view.getViewData() !== text))
            throw new Error('STALE_CURRENT_SOURCE');
          await product.captureIkuKanbanCreatedBody(work.id, text);
          const target = {
            sourceId: parseSourceId(record.bodyFileSourceId!),
            itemId: parseItemId(record.bodyFileItemId),
          };
          const preview = await runtime.previewPhysicalDelete(target);
          await runtime.deletePhysicalTarget(target, preview.targetPath);
        } else if (work.effect.path && (await files.pathExists(work.effect.path))) {
          throw new Error('正文文件身份不明，已保留文件；无法撤销创建。');
        }
        await product.publishIkuKanbanFileWork(work.id);
      } else {
        if (!body) await this.materializeBody(work.effect.cardId);
        const current = (await product.readIkuKanbanBodies('card', work.effect.cardId))[0]!;
        const file = await files.ensure(current);
        const text = await this.app.vault.read(file);
        await product.publishIkuKanbanFileWork(
          work.id,
          createHash('sha256').update(text).digest('hex'),
        );
        await runtime.refreshItems([parseItemId(current.bodyFileItemId!)]);
      }
      return;
    }
    const record = (await product.readIkuKanbanBodies('card', work.effect.cardId))[0];
    if (record?.bodyFileItemId !== work.effect.itemId)
      throw new Error('KANBAN_BODY_FILE_IDENTITY_CONFLICT');
    if (!work.published) {
      const { file, source, tags } = await this.labelTarget(work.effect.cardId);
      const currentSha = createHash('sha256').update(source).digest('hex');
      if (recovering && currentSha === work.targetSha256) {
        await product.publishIkuKanbanFileWork(work.id, currentSha);
        await runtime.refreshItems([parseItemId(work.effect.itemId)]);
        return;
      }
      const inverse = work.status === 'undoing';
      const changes = work.effect.changes.map((change) => ({
        name: change.name,
        present: inverse ? change.before : change.after,
        expectedPresent: inverse ? change.after : change.before,
      }));
      const current = new Set(tags.map(normalizeTag));
      const alreadyApplied =
        recovering &&
        changes.every((change) => current.has(normalizeTag(change.name)) === change.present);
      const operation = {
        type: 'SET_FRONTMATTER_TAGS' as const,
        changes: alreadyApplied
          ? changes.map((change) => ({ ...change, expectedPresent: change.present }))
          : changes,
        primaryTags: inverse ? work.effect.primaryBefore : work.effect.primaryAfter,
        sourceGuard: source,
      };
      const planned = applyMarkdownSemanticOperation(source, operation);
      if (planned.status === 'REJECTED') throw new Error(planned.reason);
      const nextSha = createHash('sha256')
        .update(planned.status === 'APPLIED' ? planned.nextSource : source)
        .digest('hex');
      await product.prepareIkuKanbanFilePublication(work.id, currentSha, nextSha);
      const result = await processCurrentMarkdownSemanticOperation(
        this.app.vault,
        file,
        openViews(file.path),
        operation,
      );
      if (result.status === 'REJECTED') throw new Error(result.reason);
      await product.publishIkuKanbanFileWork(work.id, nextSha);
    }
    await runtime.refreshItems([parseItemId(work.effect.itemId)]);
  }

  private async resumeCard(cardId: string): Promise<void> {
    const { product } = this.current();
    let pending = await product.readIkuKanbanFileWork(cardId);
    const groups = new Set(
      pending
        .filter((work) => work.status !== 'applying')
        .map((work) => work.groupId)
        .filter(Boolean),
    );
    if (groups.size)
      pending = (await product.readIkuKanbanFileWork()).filter(
        (work) => work.effect.cardId === cardId || groups.has(work.groupId),
      );
    const remaining: IkuKanbanFileWork[] = [];
    for (const work of pending) {
      if (isPendingKanbanBodyCreation(work)) await this.ensureBody(work.effect.cardId);
      else {
        await this.publish(work, true);
        remaining.push(work);
      }
    }
    for (const work of remaining) await product.finishIkuKanbanFileWork(work.id);
  }

  resumePendingFileWrites(): Promise<void> {
    return (this.replay ??= this.accept(async () => {
      const { product } = this.current();
      const cards = new Set(
        (await product.readIkuKanbanFileWork()).map((work) => work.effect.cardId),
      );
      for (const id of cards) {
        if (this.stopped || this.signal.aborted) return;
        await this.serialize(() => this.resumeCard(id));
      }
    })
      .catch((cause) => {
        if (!this.stopped && !this.signal.aborted)
          diagnostics.error('KANBAN_FILE_WRITE_PENDING', cause);
      })
      .finally(() => {
        this.replay = undefined;
      }));
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopped = true;
    this.signal.removeEventListener('abort', this.onAbort);
    return (this.closing = (async () => {
      try {
        this.stopRenames?.();
      } finally {
        this.stopRenames = undefined;
        while (this.accepted.size) await Promise.allSettled(this.accepted);
        this.openings.clear();
      }
    })());
  }
}

OnEvent({ name: 'AppShutdown' })(
  ProjectFileService.prototype,
  'close',
  Object.getOwnPropertyDescriptor(ProjectFileService.prototype, 'close')!,
);
