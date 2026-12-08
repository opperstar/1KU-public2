import type { Plugin, MarkdownView } from 'obsidian';
import { createManagementApplication } from '@/app/runtime/management/app.module';
import { DatabaseService } from './database.service';
import { DatabaseRepository } from './database.repository';
import type { DatabaseLifecycleInteractionRuntime } from '@/app/wiring/database-lifecycle-interaction-runtime';
import {
  createProductSourcePlatformCapabilities,
  createKanbanBodyFiles,
} from '../product-source-platform-capabilities';
import { createKanbanAttachmentActions } from '../kanban-attachment-actions';
import { LibraryService, LIBRARY_SCAN_JOB, type LibraryServiceOptions } from './library.service';
import {
  MediaService,
  MEDIA_GENERATE_JOB,
  MEDIA_SCAN_JOB,
  MEDIA_CACHE_MAINTENANCE_JOB,
} from './media.service';
import { JobService } from '@/app/runtime/management/job.service';
import { JobStatus } from '@/app/runtime/management/enum';
import { LoggingRepository } from '@/app/runtime/management/logging.repository';
import { SearchService } from './search.service';
import { NotificationService } from './notification.service';
import { EventRepository } from '@/app/runtime/management/event.repository';
import { NotificationSupport } from './notification-support';
import { DatabaseBackupService, DATABASE_BACKUP_JOB } from './database-backup.service';
import { ProjectFileService } from './project-file.service';
import { MapRepository } from './map.repository';
import {
  MetadataService,
  METADATA_GEOCODE_JOB,
  METADATA_GEOCODE_SCAN_JOB,
} from './metadata.service';

export const WORKSPACE_SOURCE_HOST = Symbol('workspace-source-host');

/** Demand-created Nest business context; Session supplies View admissions and parent resources. */
export async function createWorkspaceManagementApplication(
  plugin: Plugin,
  signal: AbortSignal,
  interaction: DatabaseLifecycleInteractionRuntime,
  restartPlugin: () => Promise<void>,
  sourceConsumers: Omit<LibraryServiceOptions, 'host'>,
  ownerDocument: Document,
  openMarkdownViews: (path?: string) => readonly MarkdownView[],
  preparedRepository?: DatabaseRepository,
  onFailureAcknowledge?: () => void,
  onTerminal?: () => void,
  previewOwner?: () => ReturnType<MediaService['getPreviewSession']>,
  subscribeClipboardEdits?: import('../view/native-markdown-views').SubscribeMarkdownClipboard,
  protectedRoots?: import('../product-source-platform-capabilities').ProtectedSourceRoots,
) {
  let repository: DatabaseRepository | undefined;
  let service: DatabaseService | undefined;
  let library: LibraryService | undefined;
  let media: MediaService | undefined;
  let metadata: MetadataService | undefined;
  let search: SearchService | undefined;
  let notifications: NotificationService | undefined;
  let support: NotificationSupport | undefined;
  let backup: DatabaseBackupService | undefined;
  let files: ProjectFileService | undefined;
  let app: Awaited<ReturnType<typeof createManagementApplication>> | undefined;
  const runMediaHandoff = async (handoff: () => Promise<unknown> | undefined) => {
    if (signal.aborted || library?.signal.aborted) return;
    await handoff();
  };
  const host = createProductSourcePlatformCapabilities(
    plugin.app.vault,
    undefined,
    plugin.app.metadataCache,
    subscribeClipboardEdits,
    protectedRoots,
  );
  try {
    app = await createManagementApplication({
      worker: 'workspace',
      shutdownWitnesses: [
        async () => {
          await service?.close();
        },
      ],
      jobs: [
        LIBRARY_SCAN_JOB,
        MEDIA_GENERATE_JOB,
        MEDIA_SCAN_JOB,
        MEDIA_CACHE_MAINTENANCE_JOB,
        METADATA_GEOCODE_JOB,
        METADATA_GEOCODE_SCAN_JOB,
        DATABASE_BACKUP_JOB,
      ],
      services: [
        DatabaseService,
        DatabaseBackupService,
        SearchService,
        NotificationService,
        NotificationSupport,
        ProjectFileService,
        LibraryService,
        MediaService,
        MetadataService,
      ],
      providers: [
        { provide: WORKSPACE_SOURCE_HOST, useValue: host },
        { provide: MapRepository, useFactory: () => new MapRepository() },
        {
          provide: MetadataService,
          inject: [DatabaseService, LibraryService, MapRepository, NotificationSupport],
          useFactory: (
            db: DatabaseService,
            source: LibraryService,
            maps: MapRepository,
            owner: NotificationSupport,
          ) => (metadata = new MetadataService(db, source, maps, owner, signal)),
        },
        {
          provide: DatabaseRepository,
          useFactory: () =>
            (repository = preparedRepository ?? new DatabaseRepository(plugin, signal)),
        },
        {
          provide: DatabaseService,
          inject: [DatabaseRepository],
          useFactory: (repo: DatabaseRepository) => {
            service = new DatabaseService(
              repo,
              interaction,
              restartPlugin,
              onFailureAcknowledge,
              onTerminal,
            );
            repo.setProgressListener((phase) => service?.onProgress(phase));
            return service;
          },
        },
        {
          provide: SearchService,
          inject: [DatabaseService],
          useFactory: (databaseService: DatabaseService) =>
            (search = new SearchService(databaseService, host, signal)),
        },
        {
          provide: NotificationSupport,
          useFactory: () => (support = new NotificationSupport()),
        },
        {
          provide: DatabaseBackupService,
          inject: [DatabaseService, JobService],
          useFactory: (databaseService: DatabaseService, jobs: JobService) =>
            (backup = new DatabaseBackupService(databaseService, interaction, jobs, signal)),
        },
        {
          provide: ProjectFileService,
          useFactory: () => (files = new ProjectFileService(plugin.app, signal)),
        },
        {
          provide: LibraryService,
          inject: [DatabaseService, JobService, SearchService, ProjectFileService],
          useFactory: (
            databaseService: DatabaseService,
            jobs: JobService,
            searchService: SearchService,
            projectFiles: ProjectFileService,
          ) =>
            (library = new LibraryService(
              databaseService,
              {
                ...sourceConsumers,
                beforeWriterLeaseRelease: async () => {
                  const exits = await Promise.allSettled([
                    searchService.close(),
                    backup?.close(),
                    metadata?.close(),
                    Promise.resolve().then(() => sourceConsumers.beforeWriterLeaseRelease?.()),
                  ]);
                  const failures = exits.flatMap((exit) =>
                    exit.status === 'rejected' ? [exit.reason] : [],
                  );
                  if (failures.length)
                    throw new AggregateError(failures, 'SOURCE_DEPENDENT_EXIT_FAILED');
                },
                onCommittedItems: async (ingestion, readTarget) => {
                  // Source owns and drains this full handoff, including task completion notifications.
                  const itemIds = ingestion.changedItemIds ?? ingestion.itemIds;
                  const progress = ingestion.progress;
                  const trackContent = ingestion.stage === 'CONTENT' && !ingestion.referencesOnly;
                  const generate = async () => {
                    const settle = progress?.settleCovers;
                    let succeeded = false;
                    let failed = false;
                    try {
                      await media?.generateItems(
                        itemIds,
                        false,
                        { notify: true },
                        settle &&
                          ((id, status) => {
                            if (!progress?.itemIds.has(id)) return;
                            if (status === JobStatus.Success) {
                              succeeded = true;
                              progress.task.advance('covers', [id]);
                            }
                            if (status === JobStatus.Failed) failed = true;
                          }),
                      );
                    } catch (cause) {
                      failed = true;
                      throw cause;
                    } finally {
                      settle?.(
                        signal.aborted
                          ? 'skipped'
                          : failed
                            ? 'warn'
                            : succeeded
                              ? 'done'
                              : 'skipped',
                      );
                    }
                  };
                  const geocode = async () => {
                    const settle = progress?.settleGeocode;
                    let worked = false;
                    const observe =
                      settle &&
                      ((id: (typeof itemIds)[number]) => {
                        if (!progress?.itemIds.has(id)) return;
                        worked = true;
                        progress.task.advance('content', [id]);
                      });
                    try {
                      await jobs.run({
                        name: METADATA_GEOCODE_JOB,
                        data: { itemIds, ...(observe ? { observe } : {}) },
                      });
                      settle?.(signal.aborted || !worked ? 'skipped' : 'done');
                    } catch (cause) {
                      settle?.(signal.aborted ? 'skipped' : 'warn');
                      throw cause;
                    }
                  };
                  const synchronizeAttachments = async () => {
                    const settle = progress?.settleAttachments;
                    let outcome: 'done' | 'warn' | 'skipped' = 'skipped';
                    try {
                      await notifications!.onCommittedItems(
                        ingestion,
                        readTarget,
                        settle &&
                          ((result, syncedItemIds) => {
                            if (result === 'warn') outcome = 'warn';
                            else if (syncedItemIds?.length && progress) {
                              const matched = syncedItemIds.filter((id) =>
                                progress.itemIds.has(id),
                              );
                              if (matched.length) {
                                outcome = 'done';
                                progress.task.advance('relations', matched);
                              }
                            }
                          }),
                      );
                      settle?.(signal.aborted ? 'skipped' : outcome);
                    } catch (cause) {
                      settle?.(signal.aborted ? 'skipped' : 'warn');
                      throw cause;
                    }
                  };
                  const results = await Promise.allSettled([
                    trackContent ? runMediaHandoff(generate) : undefined,
                    trackContent ? runMediaHandoff(geocode) : undefined,
                    Promise.resolve().then(() =>
                      sourceConsumers.onCommittedItems?.(ingestion, readTarget),
                    ),
                    synchronizeAttachments(),
                  ]);
                  const failures = results.flatMap((result) =>
                    result.status === 'rejected' ? [result.reason] : [],
                  );
                  if (failures.length)
                    throw new AggregateError(failures, 'SOURCE_CONSUMER_HANDOFF_FAILED');
                },
                onActivitySnapshot: (snapshot) => {
                  support?.publishActivity(snapshot);
                  sourceConsumers.onActivitySnapshot?.(snapshot);
                },
                onCommittedSource: async (ingestion) => {
                  if (!ingestion.stage) support?.collection();
                  await sourceConsumers.onCommittedSource?.(ingestion);
                },
                onSpaceUiSnapshotCommitted: async (change) => {
                  notifications!.onSnapshot(change);
                  await sourceConsumers.onSpaceUiSnapshotCommitted?.(change);
                },
                onFileFieldsCommitted: async (fields, targets) => {
                  await notifications!.onFields(fields, targets);
                  await sourceConsumers.onFileFieldsCommitted?.(fields, targets);
                },
                onMetadataCoverCandidatesCommitted: async (ids) => {
                  notifications!.onMetadataCovers(ids);
                  await sourceConsumers.onMetadataCoverCandidatesCommitted?.(ids);
                },
                onWaveformVersionsRetired: (versions) => media?.retireWaveformVersions(versions),
                onPhysicalSourceRetired: async (sourceId) => {
                  notifications!.onRetired();
                  await sourceConsumers.onPhysicalSourceRetired?.(sourceId);
                },
                onSourceConsumersChanged: async (sourceIds) => {
                  const results = await Promise.allSettled([
                    runMediaHandoff(() =>
                      jobs.run({ name: MEDIA_SCAN_JOB, data: { sourceIds, notify: true } }),
                    ),
                    Promise.resolve().then(() =>
                      sourceConsumers.onSourceConsumersChanged?.(sourceIds),
                    ),
                  ]);
                  const failures = results.flatMap((result) =>
                    result.status === 'rejected' ? [result.reason] : [],
                  );
                  if (failures.length)
                    throw new AggregateError(failures, 'SOURCE_CONSUMER_HANDOFF_FAILED');
                },
                host,
              },
              signal,
              projectFiles,
            )),
        },
        {
          provide: NotificationService,
          inject: [MediaService, EventRepository, NotificationSupport],
          useFactory: (
            mediaService: MediaService,
            events: EventRepository,
            notificationSupport: NotificationSupport,
          ) =>
            (notifications = new NotificationService(
              mediaService,
              events,
              signal,
              notificationSupport,
            )),
        },
        {
          provide: MediaService,
          inject: [DatabaseService, LibraryService, LoggingRepository, JobService],
          useFactory: (
            db: DatabaseService,
            source: LibraryService,
            logger: LoggingRepository,
            jobs: JobService,
          ) =>
            (media = new MediaService(
              db,
              source,
              plugin.app,
              ownerDocument,
              logger,
              jobs,
              previewOwner,
            )),
        },
      ],
    });
    const main = await app.get(DatabaseService).getReady();
    const runtime = await app.get(LibraryService).getRuntime();
    if (main && runtime) {
      const bodyFiles = createKanbanBodyFiles(plugin.app);
      files!.bind(main.product, runtime, bodyFiles, openMarkdownViews, (cards) =>
        support?.cards(cards, true),
      );
      notifications!.bind(
        main.product,
        createKanbanAttachmentActions(
          main.product,
          bodyFiles,
          host,
          signal,
          runtime,
          (work) => files!.withDocumentWrite(work),
          (cardId, itemId, filename) =>
            files!.prepareAttachmentReferences(cardId, itemId, filename),
        ),
      );
    }
    return app;
  } catch (cause) {
    // A server worker can exit; a rejected plugin bootstrap must explicitly release Host resources.
    const failures: unknown[] = [cause];
    if (app) {
      try {
        await app.close();
      } catch (cleanupCause) {
        // Both failures are retained; cause stays the original bootstrap failure.
        // eslint-disable-next-line preserve-caught-error
        throw new AggregateError([cause, cleanupCause], 'WORKSPACE_BOOTSTRAP_EXIT_FAILED', {
          cause,
        });
      }
      throw cause;
    }
    // Initialization failed before Nest handed over a context; release captured Owners.
    notifications?.close();
    try {
      await files?.close();
    } catch (cleanupCause) {
      failures.push(cleanupCause);
    }
    try {
      await backup?.close();
    } catch (cleanupCause) {
      failures.push(cleanupCause);
    }
    try {
      await support?.close();
    } catch (cleanupCause) {
      failures.push(cleanupCause);
    }
    try {
      await search?.quiesce();
    } catch (cleanupCause) {
      failures.push(cleanupCause);
    }
    try {
      await library?.close();
    } catch (cleanupCause) {
      failures.push(cleanupCause);
    }
    try {
      await search?.close();
    } catch (cleanupCause) {
      failures.push(cleanupCause);
    }
    try {
      await media?.close();
    } catch (cleanupCause) {
      failures.push(cleanupCause);
    }
    try {
      await metadata?.close();
    } catch (cleanupCause) {
      failures.push(cleanupCause);
    }
    try {
      if (service) await service.close();
      else await repository?.shutdown();
    } catch (cleanupCause) {
      failures.push(cleanupCause);
    }
    if (failures.length > 1)
      throw new AggregateError(failures, 'WORKSPACE_BOOTSTRAP_EXIT_FAILED', { cause });
    throw cause;
  }
}
