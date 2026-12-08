import { mediaResourceUrl, type MediaResourceTarget } from './kanban-attachment-files';
/**
 * @hard-rule Host cover adapter owns local image qualification and browser resource URI handoff only.
 * D02 owns syntax, Main/E01 own committed values, D03 owns decode/resize/cache; Library owns visibility.
 * It does not own Product target containment, registration, watcher, DB truth or scheduling.
 * Existing local files use the Host resource entry, not full-file Blob/ObjectURL presentation.
 * Extend the injected KnowledgeLibraryCoverLoader; consumers may not resolve/read images themselves.
 */
import { realpath, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve } from 'node:path';
import { FileSystemAdapter, TFile, type App } from 'obsidian';
import { qualifyMarkdownLocalTarget, resolveMarkdownLocalTarget } from './markdown/local-link-host';
import type {
  KnowledgeLibraryCoverLoader,
  KnowledgeLibraryCoverPreparation,
  KnowledgeLibraryCoverResource,
  KnowledgeLibraryCoverSource,
  KnowledgeLibraryMediaFact,
  KnowledgeItemDisplayLocation,
} from '@/core/knowledge/query-contract';
import { isLibraryCoverRawTargetAdmissible } from '@/core/knowledge/query-contract';
import { isLibraryVideoReference, isLibraryVideoPath } from '@/core/knowledge/query-contract';
import { nativeDocumentFormat } from '@/core/knowledge/native-file-open';
import {
  imagePreviewAnimationMimeType,
  imagePreviewMimeType,
  type CoverPreviewInput,
  type CoverPreviewMode,
  type ImagePreviewResult,
} from '@/sources/media';

export function libraryCoverCacheRoot(cacheRoot: string, canonicalMainPath: string): string {
  return join(
    cacheRoot,
    'media',
    'libraries',
    createHash('sha256').update(canonicalMainPath).digest('hex'),
  );
}

function unpreparedPoster(
  { path, size, mtimeMs }: KnowledgeLibraryCoverSource,
  pendingPreparation: KnowledgeLibraryCoverPreparation,
): KnowledgeLibraryCoverResource {
  return {
    source: { path, size, mtimeMs },
    uri: null,
    animation: 'unavailable',
    pendingPreparation,
  };
}

/** Literal item coordinates only; Markdown link interpretation stays in the existing cover branch. */
export function resolveLibraryMediaPath(
  app: App,
  location: KnowledgeItemDisplayLocation,
): string | undefined {
  return location.kind === 'VAULT'
    ? app.vault.adapter instanceof FileSystemAdapter
      ? resolve(app.vault.adapter.getBasePath(), location.path)
      : undefined
    : isAbsolute(location.path)
      ? location.path
      : undefined;
}

/** Shared Host qualification for imported production and card reads of the same physical version. */
export async function qualifyLibraryMediaFile(
  path: string,
  signal: AbortSignal,
  expected?: { readonly size: number; readonly mtimeMs: number },
  readLocalLink?: () => ReturnType<typeof qualifyMarkdownLocalTarget>,
): Promise<import('@/core/knowledge/query-contract').KnowledgeLibraryCoverSource | null> {
  signal.throwIfAborted();
  if (isNetworkPath(path)) return null;
  try {
    const file = readLocalLink ? await readLocalLink() : undefined;
    if (readLocalLink && !file) return null;
    const canonical = file?.sourcePath ?? (await realpath(path));
    if (isNetworkPath(canonical)) return null;
    const info = file?.info ?? (await stat(canonical));
    signal.throwIfAborted();
    if (
      !info.isFile() ||
      (expected &&
        (info.size !== expected.size ||
          (Number.isInteger(expected.mtimeMs) ? Math.round(info.mtimeMs) : info.mtimeMs) !==
            expected.mtimeMs))
    )
      return null;
    return { path: canonical, size: info.size, mtimeMs: info.mtimeMs };
  } catch (error) {
    signal.throwIfAborted();
    if (!(error && typeof error === 'object' && 'code' in error)) throw error;
    return null;
  }
}

function isNetworkPath(path: string) {
  return /^(?:\/\/|\\\\)/.test(path);
}

export function createLibraryCoverLoader(
  app: App,
  cacheRoot: string,
  disposalSignal: () => AbortSignal,
  loadCover: (
    input: CoverPreviewInput,
    mode: CoverPreviewMode,
  ) => Promise<ImagePreviewResult | null>,
  readAudioWaveform?: (
    input: import('@/sources/media').AudioWaveformInput,
  ) => Promise<import('@/sources/media').AudioWaveformResult | null>,
  refreshMedia?: (
    media: Pick<KnowledgeLibraryMediaFact, 'itemId' | 'revision'>,
    source: KnowledgeLibraryCoverSource,
    signal: AbortSignal,
  ) => void,
  findLocalCover?: (
    itemId: KnowledgeLibraryMediaFact['itemId'],
    target: string,
    signal: AbortSignal,
  ) => Promise<KnowledgeItemDisplayLocation | undefined>,
): KnowledgeLibraryCoverLoader {
  const originalResource = (
    path: string,
    location?: KnowledgeItemDisplayLocation,
  ): MediaResourceTarget => {
    const file = location?.kind === 'VAULT' ? app.vault.getAbstractFileByPath(location.path) : null;
    return file instanceof TFile
      ? { kind: 'vault', file, vault: app.vault }
      : { kind: 'external', path };
  };
  return async (row, selectedSource, callerSignal, posterTarget, requestedDemand) => {
    const signal = AbortSignal.any([callerSignal, disposalSignal()]);
    signal.throwIfAborted();
    const mode = requestedDemand ?? (row.display?.coverAttachment ? 'prepare' : 'display');
    const cover = row.display?.coverAttachment;
    const original = row;
    if (cover) {
      const location = row.hostDisplay?.coverLocation;
      if (!location) return null;
      row = {
        reference: cover.reference,
        hostDisplay: { location },
      };
    }
    const kind = row.reference.assetKind;
    if (mode === 'read' && kind === 'AUDIO') return null;
    const location = row.hostDisplay?.location;
    if (
      (kind !== 'MARKDOWN' &&
        kind !== 'IMAGE' &&
        kind !== 'OTHER_FILE' &&
        kind !== 'VIDEO' &&
        kind !== 'AUDIO') ||
      row.reference.availability !== 'PRESENT' ||
      !location
    )
      return null;
    if (selectedSource) {
      if (
        kind === 'VIDEO' ||
        kind === 'AUDIO' ||
        !imagePreviewAnimationMimeType(selectedSource.path)
      )
        return null;
      const file = await qualifyLibraryMediaFile(selectedSource.path, signal, selectedSource);
      return file?.path === selectedSource.path && file.mtimeMs === selectedSource.mtimeMs
        ? {
            source: selectedSource,
            uri: mediaResourceUrl(
              originalResource(
                file.path,
                resolveLibraryMediaPath(app, location) === file.path ? location : undefined,
              ),
              selectedSource,
            ),
            animation: 'available',
          }
        : null;
    }
    const ownMedia =
      original.reference.assetKind === 'AUDIO' || isLibraryVideoReference(original.reference);
    type Image = KnowledgeLibraryCoverSource & {
      readonly media?: KnowledgeLibraryMediaFact;
      readonly refreshMedia?: Extract<KnowledgeLibraryCoverPreparation, { kind: 'refresh' }>;
      readonly automaticTarget?: string;
      readonly original?: MediaResourceTarget;
    };
    const matchMedia = async (source: Image, bound?: KnowledgeItemDisplayLocation) => {
      const media = bound?.media;
      if (!bound || !media) return undefined;
      const path = resolveLibraryMediaPath(app, bound);
      if (!path) return undefined;
      const qualified = path === source.path ? source : await qualifyLibraryMediaFile(path, signal);
      if (
        qualified?.path !== source.path ||
        qualified.size !== source.size ||
        qualified.mtimeMs !== source.mtimeMs
      )
        return undefined;
      const mtimeMs = Number.isInteger(media.mtimeMs) ? Math.round(source.mtimeMs) : source.mtimeMs;
      if (media.sizeBytes === source.size && media.mtimeMs === mtimeMs) return { media };
      if (mode === 'read')
        return {
          refreshMedia: {
            kind: 'refresh' as const,
            media: { itemId: media.itemId, revision: media.revision },
            source: { path: source.path, size: source.size, mtimeMs: source.mtimeMs },
          },
        };
      refreshMedia?.(media, source, signal);
      return undefined;
    };
    const facts = new Map<string, Image | null>();
    const qualifyPath = async (
      path: string,
      allowVideo = false,
      allowPdf = false,
      local?: NonNullable<ReturnType<typeof resolveMarkdownLocalTarget>>,
    ): Promise<Image | null> => {
      signal.throwIfAborted();
      if (
        (!imagePreviewMimeType(path) &&
          !(allowVideo && isLibraryVideoPath(path)) &&
          !(allowPdf && nativeDocumentFormat(path) === 'pdf') &&
          !(kind === 'AUDIO' && readAudioWaveform)) ||
        isNetworkPath(path)
      )
        return null;
      // A cached media read cannot substitute for checking the authored link's path.
      const key = local ? `link:${path}` : path;
      if (facts.has(key)) return facts.get(key)!;
      const image = await qualifyLibraryMediaFile(
        path,
        signal,
        undefined,
        local ? () => qualifyMarkdownLocalTarget(app.vault, local, signal) : undefined,
      );
      facts.set(key, image);
      return image;
    };
    const qualify = async (
      target: string,
      origin: KnowledgeItemDisplayLocation,
    ): Promise<Image | null> => {
      signal.throwIfAborted();
      const locations = row.hostDisplay?.coverFileLocations;
      const rawAllowed = isLibraryCoverRawTargetAdmissible(target);
      const bound =
        (locations && Object.hasOwn(locations, target) ? locations[target] : undefined) ??
        (rawAllowed && origin.kind === 'EXTERNAL'
          ? await findLocalCover?.(row.reference.itemId, target, signal)
          : undefined);
      if (bound) {
        const path = resolveLibraryMediaPath(app, bound);
        const found = path && (await qualifyPath(path, true, true));
        if (!found) return null;
        const mediaFacts = isLibraryVideoPath(found.path)
          ? await matchMedia(found, bound)
          : undefined;
        return {
          ...found,
          ...mediaFacts,
          automaticTarget: target,
          original: originalResource(found.path, bound),
        };
      }
      const local = rawAllowed && resolveMarkdownLocalTarget(app, origin, target);
      if (!local) return null;
      const found = await qualifyPath(local.path, true, true, local);
      if (!found) return null;
      return {
        ...found,
        automaticTarget: target,
        original: local.vaultFile
          ? { kind: 'vault', file: local.vaultFile, vault: app.vault }
          : originalResource(found.path),
      };
    };
    const preview = async (image: Image): Promise<KnowledgeLibraryCoverResource | null> => {
      signal.throwIfAborted();
      if (image.refreshMedia) return unpreparedPoster(image, image.refreshMedia);
      if (kind === 'AUDIO' && readAudioWaveform) {
        const result = await readAudioWaveform({
          sourcePath: image.path,
          size: image.size,
          mtimeMs: image.mtimeMs,
          cacheRoot,
          signal,
        });
        signal.throwIfAborted();
        if ((!result && !image.media) || result?.status === 'stale') return null;
        const current = await stat(image.path);
        if (current.size !== image.size || current.mtimeMs !== image.mtimeMs) return null;
        signal.throwIfAborted();
        return {
          source: { path: image.path, size: image.size, mtimeMs: image.mtimeMs },
          uri: null,
          animation: 'unavailable',
          playback: {
            kind: 'audio',
            uri: mediaResourceUrl(image.original ?? originalResource(image.path), {
              ...image,
              revision: image.media?.revision,
            }),
            ...(image.media ? { media: image.media } : {}),
          },
          ...(result?.status === 'ready'
            ? { waveform: { rms: result.rms, durationSeconds: result.durationSeconds } }
            : result
              ? { unavailable: true as const }
              : {}),
        };
      }
      const video = kind === 'VIDEO' || isLibraryVideoPath(image.path);
      const videoCodec = video ? image.media?.videoCodec : undefined;
      const result = await loadCover(
        {
          sourcePath: image.path,
          size: image.size,
          mtimeMs: image.mtimeMs,
          qualifiedSource: true,
          cacheRoot,
          purpose: 'card-cover',
          ...(video ? { assetKind: 'VIDEO' as const } : {}),
          ...(videoCodec ? { videoCodec } : {}),
          ...(posterTarget ? { target: posterTarget } : {}),
          signal,
        },
        mode,
      );
      signal.throwIfAborted();
      if (mode === 'read' && result === null) {
        // A cold candidate may win once prepared. Keep it ahead of a later cached fallback.
        return unpreparedPoster(image, {
          kind: 'local',
          ...(video ? { assetKind: 'VIDEO' } : {}),
          ...(videoCodec ? { videoCodec } : {}),
        });
      }
      if (!result) return null;
      const source = { path: image.path, size: image.size, mtimeMs: image.mtimeMs };
      const unavailable =
        (result.status === 'unavailable' && result.reason !== 'unsupported') ||
        result.status === 'io-error';
      if (result.status !== 'ready' && !unavailable) return null;
      try {
        if (result.status !== 'ready') {
          const current = await stat(image.path);
          signal.throwIfAborted();
          if (current.size !== image.size || current.mtimeMs !== image.mtimeMs) return null;
        }
        if (result.status !== 'ready')
          return { source, uri: null, animation: 'unavailable', unavailable: true };
        // Same encoding as OB's native FileSystemAdapter. External/cache files have no Vault TFile.
        // Source identity adds currentness even when the Vault API's mtime is rounded to milliseconds.
        const supportsAnimation =
          !ownMedia && !video && !!imagePreviewAnimationMimeType(image.path);
        const resource: KnowledgeLibraryCoverResource = {
          source,
          uri: mediaResourceUrl({ kind: 'derived', path: result.path }, source),
          ...(image.automaticTarget ? { automaticTarget: image.automaticTarget } : {}),
          animation: supportsAnimation && result.animated === true ? 'available' : 'unavailable',
          ...(mode === 'read' && supportsAnimation && result.animated === undefined
            ? { pendingPreparation: { kind: 'local' as const } }
            : {}),
          ...(video
            ? {
                playback: {
                  kind: 'video' as const,
                  uri: mediaResourceUrl(image.original ?? originalResource(image.path), {
                    ...source,
                    revision: image.media?.revision,
                  }),
                  ...(image.media ? { media: image.media } : {}),
                },
              }
            : {}),
        };
        if (cover && original.reference.availability === 'PRESENT' && ownMedia) {
          const ownLocation = original.hostDisplay?.location;
          const ownPath = ownLocation && resolveLibraryMediaPath(app, ownLocation);
          const own = ownPath && (await qualifyLibraryMediaFile(ownPath, signal));
          const attachmentFacts = own ? await matchMedia(own, ownLocation) : undefined;
          if (attachmentFacts?.refreshMedia)
            return unpreparedPoster(image, attachmentFacts.refreshMedia);
          const { playback: _coverPlayback, ...poster } = resource;
          return {
            ...poster,
            ...(own
              ? {
                  playback: {
                    kind: original.reference.assetKind === 'AUDIO' ? 'audio' : 'video',
                    uri: mediaResourceUrl(originalResource(own.path, ownLocation), {
                      ...own,
                      revision: attachmentFacts?.media?.revision,
                    }),
                    source: own,
                    ...(attachmentFacts?.media ? { media: attachmentFacts.media } : {}),
                  },
                }
              : {}),
          };
        }
        return resource;
      } catch {
        signal.throwIfAborted();
        return null;
      }
    };
    if (kind !== 'MARKDOWN') {
      // Host-qualified item paths are literal filenames, never Markdown links or URL escapes.
      const path = resolveLibraryMediaPath(app, location);
      const image = path
        ? await qualifyPath(path, isLibraryVideoReference(row.reference), true)
        : null;
      if (!image) return null;
      const imageFacts = await matchMedia(image, location);
      return preview({ ...image, ...imageFacts, original: originalResource(image.path, location) });
    }
    const candidates = row.display?.coverCandidates;
    // Null is unknown order; do not select a body cover ahead of an unprojected property region.
    if (candidates?.status !== 'READY' || candidates.properties === null) return null;
    for (const target of candidates.properties) {
      const image = await qualify(target, location);
      if (image) {
        const resource = await preview(image);
        if (resource) return resource;
      }
    }
    const seen = new Set<string>();
    const deferred: Image[] = [];
    for (const target of candidates.body) {
      const image = await qualify(target, location);
      if (!image || seen.has(image.path)) continue;
      seen.add(image.path);
      if (candidates.chronological) {
        const resource = await preview(image);
        if (resource?.uri || resource?.pendingPreparation) return resource;
        continue;
      }
      if (isLibraryVideoPath(image.path) || nativeDocumentFormat(image.path) === 'pdf') {
        deferred.push(image);
        continue;
      }
      const resource = await preview(image);
      if (resource) return resource;
    }
    for (const candidate of deferred) {
      const resource = await preview(candidate);
      if (
        resource &&
        (nativeDocumentFormat(candidate.path) !== 'pdf' ||
          resource.uri ||
          resource.pendingPreparation)
      )
        return resource;
    }
    return null;
  };
}
