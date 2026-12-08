/** Immich 4aa31d38bfde5cb1949837307d521840126af400, server/src/services/user.service.ts.
 * Preference-only local API: the existing Writer supplies normalized read/merge/commit results.
 * Owns no second snapshot, queue, defaults or persistence; Host owns admission and final drain.
 */
import type { AppPreferences, PreferenceRepository } from '@/core/preferences/preferences';
import type { StoragePreferenceRepository } from './storage-preference-repository';

export class UserService implements PreferenceRepository {
  private disposal: Promise<void> | undefined;

  constructor(
    private readonly preferences: StoragePreferenceRepository,
    private readonly closeStorage: () => Promise<void>,
  ) {}

  getMyPreferences(): Promise<AppPreferences> {
    return this.preferences.load();
  }

  updateMyPreferences(
    transform: (current: AppPreferences) => AppPreferences,
  ): Promise<AppPreferences> {
    // Keep the original atomic transform contract; normalization runs inside its single Writer.
    return this.preferences.update(transform);
  }

  load(): Promise<AppPreferences> {
    return this.getMyPreferences();
  }

  getCommitted(): AppPreferences | undefined {
    return this.preferences.getCommitted();
  }

  update(transform: (current: AppPreferences) => AppPreferences): Promise<AppPreferences> {
    return this.updateMyPreferences(transform);
  }

  save(value: AppPreferences): Promise<void> {
    return this.preferences.save(value);
  }

  subscribe(listener: (value: AppPreferences) => void): () => void {
    return this.preferences.subscribe(listener);
  }

  whenIdle(): Promise<void> {
    return this.preferences.whenIdle();
  }

  dispose(): Promise<void> {
    return (this.disposal ??= this.preferences.dispose().finally(this.closeStorage));
  }
}
