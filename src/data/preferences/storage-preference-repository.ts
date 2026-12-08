/**
 * OWNER CONTRACT — Preferences persistence and observable normalized values.
 * Owns one Zustand snapshot and one serialized persistence queue. Initialization publishes
 * normalized reads before maintenance; user writes publish only after durable commit.
 * Consumers use this repository, never a second preference cache or writer.
 * @hard-rule This Owner fences new calls/subscriptions and drains complete accepted operations,
 * initialization and the original p-queue before releasing snapshots. Host owns disposal ordering;
 * UI consumers retain the PreferenceRepository port, not a second writer or shutdown controller.
 */
import PQueuePackage from 'p-queue';
import { createStore, type StoreApi } from 'zustand/vanilla';
import {
  APP_PREFERENCES_DEFAULTS,
  APP_PREFERENCES_STORAGE_KEYS,
  freezeAppPreferences,
  migrateAppPreferences,
  type AppPreferences,
  type PreferenceRepository,
  type PreferenceValidators,
} from '../../core/preferences/preferences';
import type { KeyValueStorage } from '../../core/storage/key-value-storage';

const PQueue =
  (PQueuePackage as unknown as { readonly default?: typeof PQueuePackage }).default ??
  PQueuePackage;

const {
  canonical: CANONICAL_KEY,
  v2: LEGACY_V2_KEY,
  v1: LEGACY_V1_KEY,
} = APP_PREFERENCES_STORAGE_KEYS;
const LEGACY_KEYS = [LEGACY_V2_KEY, LEGACY_V1_KEY] as const;

interface PreferenceStoreState {
  readonly preferences: AppPreferences;
}

export class StoragePreferenceRepository implements PreferenceRepository {
  private readonly store: StoreApi<PreferenceStoreState> = createStore<PreferenceStoreState>(
    () => ({
      preferences: APP_PREFERENCES_DEFAULTS,
    }),
  );
  private readonly writes = new PQueue({ concurrency: 1 });
  private ready: Promise<AppPreferences> | null;
  private initializationFailure: { cause: unknown } | undefined;
  private initialized = false;
  private maintenanceRequired = true;
  private maintenanceAttempt: Promise<void> | null = null;
  private disposed = false;
  private disposal: Promise<void> | null = null;
  private readonly acceptedWork = new Set<Promise<unknown>>();
  private readonly subscriptions = new Set<() => void>();

  constructor(
    private readonly storage: KeyValueStorage,
    private readonly validators?: PreferenceValidators,
    onInitializationFailed?: (cause: unknown) => void,
  ) {
    this.ready = (async () => {
      const canonical = await this.storage.get<unknown>(CANONICAL_KEY);
      const v2 = canonical === null ? await this.storage.get<unknown>(LEGACY_V2_KEY) : null;
      const v1 =
        canonical === null && v2 === null ? await this.storage.get<unknown>(LEGACY_V1_KEY) : null;
      const normalized = migrateAppPreferences(canonical ?? v2 ?? v1, this.validators);

      // Folder disclosure belongs to the running plugin session: cold initialization folds it,
      // while subsequent loads/Space switches/View remounts retain this repository's snapshot.
      // Non-folder navigation containers keep their existing persisted disclosure.
      const committed = freezeAppPreferences({
        ...normalized,
        sidebarTree: {
          openFolderIds: [],
          openNodeState: Object.fromEntries(
            Object.entries(normalized.sidebarTree.openNodeState).map(([id, open]) => [
              id,
              id.startsWith('source:') ? false : open,
            ]),
          ),
        },
      });
      this.initialized = true;
      this.store.setState({ preferences: committed }, true);
      return committed;
    })().catch((cause: unknown) => {
      this.initializationFailure = { cause };
      onInitializationFailed?.(cause);
      throw cause;
    });
    void this.ready.then(
      () => this.scheduleMaintenance(),
      () => undefined,
    );
  }

  private scheduleMaintenance(): void {
    if (!this.maintenanceRequired || this.maintenanceAttempt) return;
    const attempt = this.writes.add(async () => {
      await this.storage.set(CANONICAL_KEY, this.store.getState().preferences);
      for (const key of LEGACY_KEYS) await this.storage.remove(key);
      this.maintenanceRequired = false;
    }) as Promise<void>;
    this.maintenanceAttempt = attempt;
    void attempt.then(
      () => {
        this.maintenanceAttempt = null;
      },
      () => {
        this.maintenanceAttempt = null;
      },
    );
  }

  private accept<T>(operation: () => Promise<T>): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('PREFERENCE_REPOSITORY_DISPOSED'));
    const work = operation();
    this.acceptedWork.add(work);
    const settled = () => this.acceptedWork.delete(work);
    void work.then(settled, settled);
    return work;
  }

  /**
   * ARCHITECTURE INVARIANT — one preference writer.
   * Zustand owns in-process state/subscription; PQueue owns generic write serialization;
   * KeyValueStorage remains the platform persistence port and legacy keys are migration inputs only.
   */
  getCommitted(): AppPreferences | undefined {
    if (this.initialized && !this.disposed) return this.store.getState().preferences;
  }

  load(): Promise<AppPreferences> {
    if (this.initializationFailure) return Promise.reject(this.initializationFailure.cause);
    return this.accept(async () => {
      await this.ready;
      this.scheduleMaintenance();
      return this.store.getState().preferences;
    });
  }

  save(value: AppPreferences): Promise<void> {
    return this.accept(async () => {
      await this.ready;
      this.scheduleMaintenance();
      await this.writes.add(async () => {
        const normalized = freezeAppPreferences(migrateAppPreferences(value, this.validators));
        await this.storage.set(CANONICAL_KEY, normalized);
        this.store.setState({ preferences: normalized }, true);
      });
    });
  }

  update(transform: (current: AppPreferences) => AppPreferences): Promise<AppPreferences> {
    return this.accept(async () => {
      await this.ready;
      this.scheduleMaintenance();
      return (await this.writes.add(async () => {
        const current = this.store.getState().preferences;
        const normalized = freezeAppPreferences(
          migrateAppPreferences(transform(current), this.validators),
        );
        await this.storage.set(CANONICAL_KEY, normalized);
        this.store.setState({ preferences: normalized }, true);
        return normalized;
      })) as AppPreferences;
    });
  }

  subscribe(listener: (value: AppPreferences) => void): () => void {
    if (this.disposed) throw new Error('PREFERENCE_REPOSITORY_DISPOSED');
    const unsubscribe = this.store.subscribe((state, previous) => {
      if (!this.disposed && state.preferences !== previous.preferences) listener(state.preferences);
    });
    const stop = () => {
      if (!this.subscriptions.delete(stop)) return;
      unsubscribe();
    };
    this.subscriptions.add(stop);
    return stop;
  }

  /** Host calls after producer exit; already accepted writes keep their original error contract. */
  async whenIdle(): Promise<void> {
    await Promise.allSettled([this.ready]);
    while (this.acceptedWork.size) await Promise.allSettled(this.acceptedWork);
    await this.writes.onIdle();
  }

  /** Final Host exit fences every consumer; Workspace exit can drain without retiring media. */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true;
    for (const stop of this.subscriptions) stop();
    this.disposal = (async () => {
      // Initialization may still enqueue its original maintenance, and accepted calls may
      // still await ready before entering writes. Native queue idle alone misses that work.
      await this.whenIdle();
      this.ready = null;
      this.maintenanceAttempt = null;
      this.maintenanceRequired = false;
      this.store.setState({ preferences: APP_PREFERENCES_DEFAULTS }, true);
    })();
    return this.disposal;
  }
}
