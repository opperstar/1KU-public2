import { OnEvent, OnJob } from '@/app/runtime/management/decorators';
import { JobService } from '@/app/runtime/management/job.service';
import type { KnowledgeSearchHostSchedulingCapabilities } from '@/app/wiring/knowledge-search-runtime';
import type { DatabaseLifecycleInteractionRuntime } from '@/app/wiring/database-lifecycle-interaction-runtime';
import type { DatabaseRegularBackupResult } from '@/core/database/database-port';
import * as diagnostics from '@/core/diagnostics/runtime-diagnostics';
import { DatabaseService } from './database.service';

export const DATABASE_BACKUP_JOB = 'DatabaseBackup';

/** Immich 4aa31d DatabaseBackupService's task boundary; the original Host owns idle admission.
 * SQLite owns backup/rotation/intervals. The frozen Session is retired at the Host cutover.
 */
export class DatabaseBackupService {
  private cancelAdmission: (() => void) | undefined;
  private eligible: (() => boolean) | undefined;
  private work: Promise<DatabaseRegularBackupResult> | undefined;
  private stopping = false;
  private closing: Promise<void> | undefined;
  private readonly onAbort = () => this.stop();

  constructor(
    private readonly database: DatabaseService,
    private readonly interaction: DatabaseLifecycleInteractionRuntime,
    private readonly jobs: JobService,
    private readonly signal: AbortSignal,
  ) {
    signal.addEventListener('abort', this.onAbort, { once: true });
    if (signal.aborted) this.stop();
  }

  start(scheduling: KnowledgeSearchHostSchedulingCapabilities, eligible: () => boolean): void {
    if (this.stopping || this.cancelAdmission) return;
    this.eligible = eligible;
    this.cancelAdmission = scheduling.scheduleBackgroundAdmission(
      { delayMs: 0, purpose: 'REGULAR_BACKUP' },
      (result) => {
        if (result !== 'ELIGIBLE' || !this.admitted()) return;
        void this.jobs
          .run({ name: DATABASE_BACKUP_JOB, data: undefined })
          .catch((cause) => diagnostics.error('IKU_DATABASE_REGULAR_BACKUP_FAILED', cause));
      },
    );
  }

  private admitted(): boolean {
    return (
      !this.stopping &&
      !this.signal.aborted &&
      !this.interaction.locked &&
      this.eligible?.() === true
    );
  }

  handleBackupDatabase(): Promise<DatabaseRegularBackupResult> {
    if (!this.admitted()) return Promise.resolve({ status: 'DEFERRED' });
    if (this.work) return this.work;
    const work = (async (): Promise<DatabaseRegularBackupResult> => {
      const main = await this.database.getReady();
      if (!main || !this.admitted()) return { status: 'DEFERRED' };
      const result = await main.database.regularBackup();
      if (result.status === 'FAILED')
        diagnostics.error('IKU_DATABASE_REGULAR_BACKUP_FAILED', result.message);
      return result;
    })();
    this.work = work;
    const settled = () => {
      if (this.work === work) this.work = undefined;
    };
    void work.then(settled, settled);
    return work;
  }

  stop(): void {
    this.stopping = true;
    this.cancelAdmission?.();
    this.cancelAdmission = undefined;
    this.eligible = undefined;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stop();
    this.signal.removeEventListener('abort', this.onAbort);
    return (this.closing = (async () => {
      await this.work?.catch(() => undefined);
    })());
  }
}

OnJob({ name: DATABASE_BACKUP_JOB, queue: 'backupDatabase' })(
  DatabaseBackupService.prototype,
  'handleBackupDatabase',
  Object.getOwnPropertyDescriptor(DatabaseBackupService.prototype, 'handleBackupDatabase')!,
);
// Stop early, but drain after Source's accepted handoffs and before its Writer is released.
OnEvent({ name: 'AppShutdown' })(
  DatabaseBackupService.prototype,
  'stop',
  Object.getOwnPropertyDescriptor(DatabaseBackupService.prototype, 'stop')!,
);
