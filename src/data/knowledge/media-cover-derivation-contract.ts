/** Product's local D03 result seam; no file IO, queue or lifecycle is owned here. */
import { isAbsolute } from 'node:path';
import type { ItemId } from '@/core/items/item-id';
import type { LibraryId } from '@/core/knowledge/library-id';
import type { SourceId } from '@/core/knowledge/product-model';

export const MEDIA_COVER_WORK_LIMIT = 32;
export const MEDIA_COVER_BATCH_CHARACTERS = 2_000_000;
export type MediaCoverKind = 'IMAGE' | 'VIDEO' | 'AUDIO';
export type MediaCoverRecipes = Readonly<Record<MediaCoverKind, string>>;
export interface MediaCoverWitness {
  readonly libraryId: LibraryId;
  readonly productGenerationId: string;
  readonly item: {
    readonly itemId: ItemId;
    readonly sourceId: SourceId;
    readonly relativeLocatorKey: string;
    readonly contentFactsRevision: number;
    readonly sizeBytes: number;
    readonly mtimeMs: number;
    readonly mediaKind: MediaCoverKind;
  };
  readonly source: {
    readonly targetKind: string;
    readonly bindingKind: string | null;
    readonly vaultLocator: string | null;
    readonly externalLocator: string | null;
  };
  readonly binding: {
    readonly bindingKind: string | null;
    readonly locatorKey: string | null;
    readonly rootRealPath: string | null;
  };
}
export type MediaCoverOutcome =
  | {
      readonly status: 'READY';
      readonly sourceRealPath: string;
      readonly mode: 'original' | 'derived-webp' | 'waveform-json';
      readonly path: string;
      /** The cache key uses the filesystem's exact timestamps, not projected Vault timestamps. */
      readonly waveformSourceFacts?: WaveformSourceFacts;
    }
  | {
      readonly status: 'UNAVAILABLE' | 'FAILED';
      readonly reason: string;
      readonly sourceRealPath?: string;
    };
export type MediaCoverRecord = MediaCoverOutcome & {
  readonly version: 1;
  readonly input: MediaCoverWitness;
  readonly recipeVersion: string;
};
export interface MediaCoverInput {
  readonly itemId: ItemId;
  readonly witness: MediaCoverWitness;
  readonly expectedToken: string;
  readonly recipeVersion: string;
  readonly durationSeconds: number | null;
  readonly codec?: string | null;
  readonly record: MediaCoverRecord | null;
  readonly recordToken: string | null;
  readonly current: boolean;
}
export type MediaCoverReadRequest = {
  readonly libraryId: LibraryId;
  readonly recipes: MediaCoverRecipes;
  readonly kinds: readonly MediaCoverKind[];
  readonly afterItemId?: ItemId;
  readonly excludeItemIds?: readonly ItemId[];
} & (
  | { readonly mode: 'PENDING' | 'SCAN'; readonly sourceIds?: readonly SourceId[] }
  | { readonly mode: 'ITEMS'; readonly itemIds: readonly ItemId[] }
);
export interface MediaCoverReadResult {
  readonly inputs: readonly MediaCoverInput[];
  readonly nextCursor?: ItemId;
  readonly exhausted: boolean;
}
export interface MediaCoverCommitRequest {
  readonly libraryId: LibraryId;
  readonly entries: readonly ({
    readonly itemId: ItemId;
    readonly expectedToken: string;
    readonly recipeVersion: string;
  } & (
    | {
        readonly outcome: MediaCoverOutcome | null;
        /** Required for invalidation, including NULL, so a stale miss cannot erase a newer result. */
        readonly expectedRecordToken?: string | null;
      }
    | {
        /** Observed by the admitted player for this precise physical/content version. */
        readonly durationSeconds: number;
        readonly expectedDurationSeconds: number | null;
      }
  ))[];
}
export interface MediaCoverCommitResult {
  readonly committedItemIds: readonly ItemId[];
  readonly alreadyCurrentItemIds: readonly ItemId[];
  readonly staleItemIds: readonly ItemId[];
  readonly retiredWaveforms?: readonly WaveformCacheVersion[];
}

export interface WaveformSourceFacts {
  readonly size: number;
  readonly mtimeMs: number;
}

export interface WaveformCacheVersion extends WaveformSourceFacts {
  readonly sourcePath: string;
  readonly recipeVersion: string;
}

export function isWaveformSourceFacts(value: unknown): value is WaveformSourceFacts {
  return (
    value !== null &&
    typeof value === 'object' &&
    'size' in value &&
    typeof value.size === 'number' &&
    Number.isSafeInteger(value.size) &&
    value.size > 0 &&
    'mtimeMs' in value &&
    typeof value.mtimeMs === 'number' &&
    Number.isFinite(value.mtimeMs)
  );
}

/** Capture only the physical cache identity from the old committed waveform. */
export function readWaveformCacheVersion(record: string | null): WaveformCacheVersion | undefined {
  if (!record) return;
  try {
    const value = JSON.parse(record) as MediaCoverRecord | null;
    if (
      value?.version !== 1 ||
      value.status !== 'READY' ||
      value.mode !== 'waveform-json' ||
      typeof value.sourceRealPath !== 'string' ||
      !isAbsolute(value.sourceRealPath) ||
      typeof value.recipeVersion !== 'string' ||
      !value.recipeVersion
    )
      return;
    const facts = value.waveformSourceFacts ?? {
      size: value.input?.item?.sizeBytes,
      mtimeMs: value.input?.item?.mtimeMs,
    };
    if (!isWaveformSourceFacts(facts)) return;
    return {
      sourcePath: value.sourceRealPath,
      size: facts.size,
      mtimeMs: facts.mtimeMs,
      recipeVersion: value.recipeVersion,
    };
  } catch {
    return;
  }
}
