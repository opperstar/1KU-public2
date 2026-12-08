/** Host demand factory. Bootstrap shares/disposes this one original Preference Owner. */
import type { FileSystemAdapter, Plugin } from 'obsidian';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isTemplateTypographyProfileId } from '@/app/typography/typography-profile-contract';
import { isAppearanceThemeId } from '@/core/preferences/appearance-theme-catalog.generated';
import { StoragePreferenceRepository } from '@/data/preferences/storage-preference-repository';
import { UserService } from '@/data/preferences/user.service';
import { UserRepository } from './management/user.repository';

export function createHostPreferences(plugin: Plugin, onInitializationFailed?: () => void) {
  if (!plugin.manifest.dir) throw new Error('PREFERENCE_PLUGIN_DIRECTORY_MISSING');
  const directory = realpathSync(
    resolve((plugin.app.vault.adapter as FileSystemAdapter).getBasePath(), plugin.manifest.dir),
  );
  const storage = new UserRepository(join(directory, 'preferences.sqlite'), () =>
    plugin.loadData(),
  );
  const writer = new StoragePreferenceRepository(
    storage,
    {
      isThemeId: isAppearanceThemeId,
      isTemplateProfileId: isTemplateTypographyProfileId,
    },
    onInitializationFailed,
  );
  return new UserService(writer, () => storage.dispose());
}
