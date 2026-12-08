import type { Plugin } from 'obsidian';
import { createManagementApplication } from '@/app/runtime/management/app.module';
import { HostService } from './host.service';

/** Immich BaseModule lifecycle, adapted to the existing Obsidian resource Owners. */
export function createHostManagementApplication(
  plugin: Plugin,
  workspaceInUse: () => boolean,
  workspaceExit: () => Promise<void> = async () => {},
) {
  return createManagementApplication({
    worker: 'host',
    jobs: [],
    services: [HostService],
    providers: [
      {
        provide: HostService,
        useFactory: () => new HostService(plugin, workspaceInUse, workspaceExit),
      },
    ],
  });
}
