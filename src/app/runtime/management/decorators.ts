import 'reflect-metadata';
import { SetMetadata } from '@nestjs/common';
import type { MediaCoverInput } from '@/data/knowledge/media-cover-derivation-contract';

// Immich 4aa31d: decorators.ts / EventConfig and OnEvent.
export const EVENT_CONFIG = Symbol('management:event-config');
export const JOB_CONFIG = Symbol('management:job-config');
export interface JobItem {
  readonly name: string;
  readonly data: unknown;
}
export interface JobConfig {
  readonly name: string;
  readonly queue: string;
}
export const OnJob = (config: JobConfig) => SetMetadata(JOB_CONFIG, config);
export interface ManagementEventMap {
  AppBootstrap: [];
  AppShutdown: [];
  JobStart: [queue: string, job: JobItem];
  JobSuccess: [{ readonly job: JobItem; readonly response: unknown }];
  JobError: [{ readonly job: JobItem; readonly error: unknown }];
  JobComplete: [queue: string, job: JobItem];
  AssetUploadReadyV1: [{ readonly asset: MediaCoverInput }];
}
export type ManagementEvent = keyof ManagementEventMap;
export interface EventConfig {
  readonly name: ManagementEvent;
  readonly server?: boolean;
  readonly priority?: number;
  readonly workers?: readonly string[];
}
export const OnEvent = (config: EventConfig) => SetMetadata(EVENT_CONFIG, config);
