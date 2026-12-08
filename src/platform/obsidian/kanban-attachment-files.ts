/** File IO behind createKanbanBodyFiles; no database, subscriptions or independent lifetime. */
import { physicalChild, physicalPathKey } from '@/core/sources/physical-path';
import {
  externalFileLocator,
  openPhysicalTarget,
  resolveHostExternalFile,
} from './external-file-locator';
import { execFile } from 'node:child_process';
import { constants, type Stats } from 'node:fs';
import {
  access,
  copyFile,
  lstat,
  mkdtemp,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { FileSystemAdapter, TFile, type App } from 'obsidian';
import { Platform } from 'obsidian';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { imagePreviewMimeType } from '@/sources/media';
import { parseRelativeLocatorKey } from '@/core/sources/relative-locator-key';
import { createOfficeDocumentFiles } from './office-document-files';
import type {
  IkuKanbanAttachment,
  IkuKanbanCardDetail,
} from '@/core/1ku-kanban/card-detail-contract';
import type { IkuKanbanAttachmentExportRequest } from '@/core/1ku-kanban/attachment-contract';
import {
  ikuKanbanAttachmentName,
  matchesIkuKanbanManagedAttachmentPath,
  type IkuKanbanAttachmentRelocation,
} from '@/core/1ku-kanban/attachment-contract';

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  csv: 'text/csv',
};

export function attachmentMime(filename: string) {
  return MIME[extname(filename).slice(1).toLowerCase()] ?? null;
}
function filenameFor(name: string) {
  // oxlint-disable-next-line no-control-regex -- Single portable filename, matching Kanbini.
  let filename = name.replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').replace(/^[.\s]+|[.\s]+$/gu, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(filename)) filename = `_${filename}`;
  const extension = extname(filename).slice(0, 16);
  if (filename.length > 200) filename = filename.slice(0, 200 - extension.length) + extension;
  return filename || 'attachment';
}
function managedKey(attachment: IkuKanbanAttachment) {
  const key = parseRelativeLocatorKey(attachment.relPath);
  if (!matchesIkuKanbanManagedAttachmentPath(attachment, key, extname(attachment.filename)))
    throw new Error('KANBAN_ATTACHMENT_PATH_INVALID');
  return key;
}
interface NativeFiles {
  clipboard?: { writeBuffer(format: string, data: Buffer): void };
  remote: {
    shell: { openPath(path: string): Promise<string>; trashItem(path: string): Promise<void> };
  };
}

/** Host URL handoff: preserve Vault resource resolution, replace request clocks with file versions.
 * Callers qualify current paths first; this function does not admit files or own caches. */
export type MediaResourceTarget =
  | { readonly kind: 'vault'; readonly file: TFile; readonly vault: App['vault'] }
  | { readonly kind: 'external' | 'derived'; readonly path: string };

export const mediaResourceUrl = (
  target: MediaResourceTarget,
  version?: { size: number; mtimeMs: number; revision?: number | undefined },
) => {
  let uri: string;
  if (target.kind === 'vault') uri = target.vault.getResourcePath(target.file);
  else {
    const url = pathToFileURL(target.path).href;
    const path = url.startsWith('file:///')
      ? url.slice('file:///'.length)
      : '%5C%5C' + url.slice('file://'.length);
    uri = Platform.resourcePathPrefix + path;
  }
  if (version) uri = uri.replace(/\?\d+(?:\.\d+)?$/u, '');
  return version
    ? uri +
        (uri.includes('?') ? '&' : '?') +
        version.size +
        '-' +
        version.mtimeMs +
        (version.revision === undefined ? '' : `-${version.revision}`)
    : uri;
};
const execFileAsync = promisify(execFile);

const checkLinkedKind = (attachment: IkuKanbanAttachment, info: Stats) => {
  if (
    !info.isFile() &&
    !(
      info.isDirectory() &&
      attachment.mime === 'inode/directory' &&
      attachment.purpose === 'reference'
    )
  )
    throw new Error('KANBAN_ATTACHMENT_NOT_FILE');
};

const linkedFileMetadata = (
  path: string,
  info: { size: number; mtimeMs: number },
  directory = false,
) => ({
  filename: basename(path),
  relPath: `links/${filenameFor(basename(path))}`,
  localPath: path,
  mime: directory ? 'inode/directory' : attachmentMime(path),
  contentSha256: null,
  contentMtimeMs: info.mtimeMs,
  identityKey: physicalPathKey(path),
  size: directory ? null : info.size,
});

/**
 * OWNER CONTRACT: owns attachment file IO, path validation and managed-resource versions.
 * Callers reuse managedResourceUrl; availability, Item identity and UI failure state stay upstream.
 */
export function createKanbanAttachmentFiles(
  app: App,
  ensureFolder: (folder: string) => Promise<void>,
  native: () => NativeFiles = () => require('electron'),
  hashes: {
    file(path: string, signal?: AbortSignal): Promise<string>;
    bytes(value: Uint8Array): string;
  },
) {
  const vault = app.vault;
  const managedResourceUrl = (key: string, mtimeMs?: number | null) => {
    const path = parseRelativeLocatorKey(key);
    if (path.includes('\\') || /^[a-z]:/iu.test(path))
      throw new Error('KANBAN_ATTACHMENT_PATH_INVALID');
    const file = vault.getAbstractFileByPath(path);
    const resource =
      file instanceof TFile ? vault.getResourcePath(file) : vault.adapter.getResourcePath(path);
    // Host's Date.now fallback is a request clock, not a new version of this attachment.
    const version = mtimeMs ?? (file instanceof TFile ? file.stat.mtime : 0);
    return resource.replace(/\?\d+(?:\.\d+)?$/u, `?${version}`);
  };
  const rootPath = () => {
    if (!(vault.adapter instanceof FileSystemAdapter))
      throw new Error('KANBAN_LOCAL_VAULT_REQUIRED');
    return vault.adapter.getBasePath();
  };
  const pathFor = async (attachment: IkuKanbanAttachment) => {
    if (attachment.localPath) {
      if (!isAbsolute(attachment.localPath)) throw new Error('KANBAN_LINK_ABSOLUTE_REQUIRED');
      const path = await realpath(attachment.localPath);
      checkLinkedKind(attachment, await stat(path));
      return path;
    }
    const key = managedKey(attachment);
    const root = await realpath(rootPath());
    const candidate = resolve(root, key);
    if (!physicalChild(root, candidate) || (await lstat(candidate)).isSymbolicLink())
      throw new Error('KANBAN_ATTACHMENT_PATH_OUTSIDE_VAULT');
    const path = await realpath(candidate);
    if (
      !physicalChild(root, path) ||
      !matchesIkuKanbanManagedAttachmentPath(
        attachment,
        path.split(sep).join('/'),
        extname(attachment.filename),
      ) ||
      !(await stat(path)).isFile()
    )
      throw new Error('KANBAN_ATTACHMENT_PATH_OUTSIDE_VAULT');
    return path;
  };
  const fingerprint = async (path: string, directory: boolean, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const physical = await realpath(path);
    const before = await stat(physical);
    if (directory ? !before.isDirectory() : !before.isFile())
      throw new Error('KANBAN_ATTACHMENT_WRONG_KIND');
    const digest = directory ? null : await hashes.file(physical, signal);
    const after = await stat(physical);
    signal?.throwIfAborted();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino)
      throw new Error('KANBAN_ATTACHMENT_SOURCE_CHANGED');
    return {
      contentSha256: digest,
      contentMtimeMs: after.mtimeMs,
      identityKey: physicalPathKey(physical),
      size: directory ? null : after.size,
    };
  };
  const officeDocuments = createOfficeDocumentFiles(app, hashes, (path) =>
    fingerprint(path, false),
  );
  const attachmentDisplay = async (attachment: IkuKanbanAttachment) => {
    try {
      if (attachment.localPath && !isAbsolute(attachment.localPath))
        throw new Error('KANBAN_LINK_ABSOLUTE_REQUIRED');
      const path = attachment.localPath
        ? await realpath(attachment.localPath)
        : await pathFor(attachment);
      const info = await stat(path);
      if (attachment.localPath) {
        checkLinkedKind(attachment, info);
      }
      const image = info.isFile() && !!imagePreviewMimeType(path);
      await access(path, constants.R_OK);
      return {
        availability: 'PRESENT' as const,
        size: info.isFile() ? info.size : null,
        contentMtimeMs: info.mtimeMs,
        resourceUrl:
          image || attachment.localPath
            ? null
            : managedResourceUrl(managedKey(attachment), info.mtimeMs),
      };
    } catch (cause) {
      return {
        availability: ['ENOENT', 'ENOTDIR'].includes((cause as NodeJS.ErrnoException).code ?? '')
          ? ('MISSING_ON_DEVICE' as const)
          : ('SOURCE_UNAVAILABLE' as const),
        resourceUrl: null,
      };
    }
  };
  return {
    officeDocuments,
    attachmentDisplay,
    managedResourceUrl,
    recordedAttachmentPath(attachment: IkuKanbanAttachment) {
      return attachment.localPath ?? join(rootPath(), managedKey(attachment));
    },
    absoluteTargetPath(path: string) {
      return isAbsolute(path) ? resolve(path) : resolve(rootPath(), parseRelativeLocatorKey(path));
    },
    async attachmentAvailability(
      attachment: IkuKanbanAttachment,
    ): Promise<import('@/core/knowledge/product-model').ProductAvailability> {
      return (await attachmentDisplay(attachment)).availability;
    },
    mediaUrl: mediaResourceUrl,
    async readAttachmentOfficeDocument(attachment: IkuKanbanAttachment, signal: AbortSignal) {
      signal.throwIfAborted();
      const path = await pathFor(attachment);
      return officeDocuments.read(path, attachment.filename, signal);
    },
    async saveAttachmentOfficeDocument(
      attachment: IkuKanbanAttachment,
      bytes: Uint8Array,
      revision: string,
      sourcePath: string,
      vaultLocator?: string,
    ) {
      const locator = attachment.localPath ? vaultLocator : managedKey(attachment);
      const file = locator === undefined ? null : vault.getAbstractFileByPath(locator);
      if (vaultLocator !== undefined && !(file instanceof TFile))
        throw new Error('NATIVE_FILE_UNAVAILABLE');
      const target = file instanceof TFile ? { sourcePath, vaultFile: file } : { sourcePath };
      const identity = await officeDocuments.save(target, bytes, revision);
      return { ...identity, identityKey: attachment.localPath ? identity.identityKey : null };
    },
    async attachmentMedia(attachment: IkuKanbanAttachment | string) {
      const sourcePath = typeof attachment === 'string' ? attachment : await pathFor(attachment);
      const info = await stat(sourcePath);
      if (!info.isFile()) throw new Error('KANBAN_ATTACHMENT_NOT_FILE');
      return {
        sourcePath,
        size: info.size,
        mtimeMs: info.mtimeMs,
        uri:
          typeof attachment === 'string' || attachment.localPath
            ? mediaResourceUrl({ kind: 'external', path: sourcePath }, info)
            : managedResourceUrl(managedKey(attachment), info.mtimeMs),
      };
    },
    fingerprintBytes: hashes.bytes,
    async fingerprintAttachment(
      attachment: IkuKanbanAttachment,
      signal?: AbortSignal,
      expectedSize?: number | null,
    ) {
      const path = await pathFor(attachment);
      const info = await stat(path);
      signal?.throwIfAborted();
      if (expectedSize != null && (!info.isFile() || info.size !== expectedSize)) return null;
      if (
        attachment.contentSha256 &&
        attachment.size === info.size &&
        attachment.contentMtimeMs === info.mtimeMs
      )
        return {
          contentSha256: attachment.contentSha256,
          contentMtimeMs: info.mtimeMs,
          identityKey: attachment.localPath ? physicalPathKey(path) : null,
          size: info.size,
        };
      const value = await fingerprint(path, info.isDirectory(), signal);
      return { ...value, identityKey: attachment.localPath ? value.identityKey : null };
    },
    linkedFileMetadata,
    async linkAttachment(source: string, directory: boolean) {
      if (!isAbsolute(source)) throw new Error('KANBAN_LINK_ABSOLUTE_REQUIRED');
      const path = await realpath(source);
      const info = await stat(path);
      if (directory ? !info.isDirectory() : !info.isFile())
        throw new Error('KANBAN_ATTACHMENT_WRONG_KIND');
      return linkedFileMetadata(path, info, directory);
    },
    attachmentUrl(attachment: IkuKanbanAttachment) {
      if (attachment.localPath || imagePreviewMimeType(attachment.filename)) return null;
      try {
        return managedResourceUrl(managedKey(attachment));
      } catch {
        return null;
      }
    },
    attachmentPath: pathFor,
    async copyFileToClipboard(path: string, signal: AbortSignal) {
      if (!(await stat(path)).isFile()) throw new Error('KANBAN_ATTACHMENT_NOT_FILE');
      signal.throwIfAborted();
      if (process.platform === 'darwin' || process.platform === 'linux') {
        const clipboard = native().clipboard;
        if (!clipboard?.writeBuffer) throw new Error('KANBAN_FILE_CLIPBOARD_UNAVAILABLE');
        const uri = pathToFileURL(path).href;
        if (process.platform === 'darwin')
          clipboard.writeBuffer('public.file-url', Buffer.from(uri));
        else clipboard.writeBuffer('text/uri-list', Buffer.from(`${uri}\r\n`));
        return;
      }
      const windows = process.env.SystemRoot;
      if (process.platform !== 'win32' || !windows || !isAbsolute(windows))
        throw new Error('KANBAN_FILE_CLIPBOARD_UNAVAILABLE');
      // Windows PowerShell 5.1 publishes FileDropList. The path is data, never script text.
      await execFileAsync(
        join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-STA',
          '-Command',
          'Microsoft.PowerShell.Management\\Set-Clipboard -LiteralPath $env:IKU_CLIPBOARD_FILE -ErrorAction Stop',
        ],
        { windowsHide: true, env: { ...process.env, IKU_CLIPBOARD_FILE: path } },
      );
    },
    async nativeAttachmentFile(
      format: 'md' | 'pdf',
      attachment: IkuKanbanAttachment,
      signal: AbortSignal,
    ) {
      signal.throwIfAborted();
      const path = await pathFor(attachment);
      signal.throwIfAborted();
      const kind = format.toUpperCase();
      if (extname(path).toLowerCase() !== `.${format}`)
        throw new Error(`NATIVE_${kind}_FILE_REQUIRED`);
      const root = await realpath(rootPath());
      signal.throwIfAborted();
      // Host owns external-file creation, editing, observation and cache cleanup.
      const file = physicalChild(root, path)
        ? vault.getFileByPath(relative(root, path).split(sep).join('/'))
        : resolveHostExternalFile(vault, externalFileLocator(path));
      if (!(file instanceof TFile) || file.extension.toLowerCase() !== format)
        throw new Error(`NATIVE_${kind}_FILE_UNAVAILABLE`);
      return file;
    },
    async renameAttachment(attachment: IkuKanbanAttachment & { cardId: string }, name: string) {
      const fromPath = await pathFor(attachment);
      const directory = attachment.mime === 'inode/directory';
      const filename = name + ikuKanbanAttachmentName(attachment.filename, directory).extension;
      if (filename.length > 255) throw new Error('KANBAN_ATTACHMENT_NAME_INVALID');
      const root = await realpath(rootPath());
      if (directory && fromPath === root) throw new Error('KANBAN_ATTACHMENT_PATH_OUTSIDE_VAULT');
      let toPath = join(dirname(fromPath), filename);
      if (!attachment.localPath && basename(dirname(fromPath)) === 'thumbnail') {
        const folder = relative(root, join(dirname(dirname(fromPath)), attachment.id))
          .split(sep)
          .join('/');
        await ensureFolder(folder);
        const parent = await realpath(join(root, folder));
        if (!physicalChild(root, parent)) throw new Error('KANBAN_ATTACHMENT_PATH_OUTSIDE_VAULT');
        toPath = join(parent, filename);
      }
      const vaultRelative = (path: string) =>
        physicalChild(root, path) ? relative(root, path).split(sep).join('/') : null;
      const move = async (from: string, to: string) => {
        if (from === to) return;
        try {
          const destination = await lstat(to);
          if (
            destination.isSymbolicLink() ||
            physicalPathKey(await realpath(to)) !== physicalPathKey(await realpath(from))
          )
            throw new Error('KANBAN_ATTACHMENT_NAME_EXISTS');
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
        }
        const key = vaultRelative(from);
        const nativeFile = key ? vault.getAbstractFileByPath(key) : null;
        if (nativeFile) await app.fileManager.renameFile(nativeFile, vaultRelative(to)!);
        else await rename(from, to);
      };
      const fromRelative = vaultRelative(fromPath),
        toRelative = vaultRelative(toPath);
      const request: IkuKanbanAttachmentRelocation = {
        cardId: attachment.cardId,
        id: attachment.id,
        from: {
          filename: attachment.filename,
          relPath: attachment.relPath,
          localPath: attachment.localPath ?? null,
        },
        to: {
          filename,
          relPath: attachment.localPath ? `links/${filename}` : toRelative!,
          localPath: attachment.localPath ? toPath : null,
        },
        fromPath,
        toPath,
        fromRelative,
        toRelative,
        directory,
        separator: sep as '/' | '\\',
      };
      await move(fromPath, toPath);
      return { request, rollback: () => move(toPath, fromPath) };
    },
    async openAttachment(attachment: IkuKanbanAttachment) {
      await openPhysicalTarget(await pathFor(attachment), 'open', () => native().remote.shell);
    },
    async trashAttachment(attachment: IkuKanbanAttachment) {
      if (attachment.localPath) return;
      try {
        await native().remote.shell.trashItem(await pathFor(attachment));
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
      }
    },
    async removeUncommittedAttachment(attachment: IkuKanbanAttachment, cover = false) {
      if (attachment.localPath) return false;
      const path = await pathFor(attachment).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return null;
      });
      if (!path) return true;
      if (cover) {
        try {
          const info = await stat(path);
          const mtime = Number.isInteger(attachment.contentMtimeMs)
            ? Math.round(info.mtimeMs)
            : info.mtimeMs;
          if (info.size !== attachment.size || mtime !== attachment.contentMtimeMs) return false;
          const file = vault.getAbstractFileByPath(managedKey(attachment));
          if (file instanceof TFile) await vault.delete(file);
          else await rm(path);
        } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
        }
        return true;
      }
      await rm(path);
      try {
        await rmdir(dirname(path));
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw cause;
      }
      return true;
    },
    async exportAttachments(
      card: IkuKanbanCardDetail,
      request: IkuKanbanAttachmentExportRequest,
      destination: string,
      signal: AbortSignal,
      prepare?: (attachment: IkuKanbanAttachment) => Promise<IkuKanbanAttachment>,
    ) {
      signal.throwIfAborted();
      if (!isAbsolute(destination) || !(await stat(destination)).isDirectory())
        throw new Error('KANBAN_EXPORT_DIRECTORY_REQUIRED');
      const batches = card.attachmentBatches ?? [];
      const batch =
        request.scope === 'all'
          ? null
          : request.scope === 'latest'
            ? batches.reduce<(typeof batches)[number] | undefined>(
                (last, b) => (!last || b.number > last.number ? b : last),
                undefined,
              )
            : batches.find((b) => b.number === request.batchNumber);
      if (request.scope !== 'all' && !batch) throw new Error('KANBAN_DELIVERY_BATCH_MISSING');
      const files = card.attachments.filter((a) => a.purpose !== 'reference');
      const byId = new Map(files.map((file) => [file.id, file]));
      const ids = batch?.attachmentIds ?? files.map((a) => a.id);
      const destDir = await mkdtemp(join(await realpath(destination), `1KU-card-${card.number}-`));
      const failed: { filename: string; error: string }[] = [];
      const report: { id: string; filename: string; output?: string; error?: string }[] = [];
      let copied = 0;
      for (const id of ids) {
        let file = byId.get(id);
        const entry: (typeof report)[number] = { id, filename: file?.filename ?? id };
        try {
          signal.throwIfAborted();
          if (!file) throw new Error('文件引用已移除');
          if (prepare) file = await prepare(file);
          const source = await pathFor(file);
          if (!(await stat(source)).isFile()) throw new Error('KANBAN_ATTACHMENT_NOT_FILE');
          let name = filenameFor(file.filename);
          if (name.toLowerCase() === 'export-report.json') name = 'export-report (attachment).json';
          const extension = extname(name),
            stem = basename(name, extension);
          for (let index = 1; ; index++) {
            const output = index === 1 ? name : `${stem} (${index})${extension}`;
            try {
              await copyFile(source, join(destDir, output), constants.COPYFILE_EXCL);
              entry.output = output;
              break;
            } catch (cause) {
              if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
            }
          }
          copied++;
        } catch (cause) {
          entry.error = cause instanceof Error ? cause.message : String(cause);
          failed.push({ filename: entry.filename, error: entry.error });
        }
        report.push(entry);
      }
      await writeFile(
        join(destDir, 'export-report.json'),
        JSON.stringify(
          {
            cardId: card.id,
            scope: request.scope,
            batch,
            exportedAt: Date.now(),
            files: report,
            failed,
          },
          null,
          2,
        ),
        { flag: 'wx' },
      );
      return { destDir, copied, failed };
    },
  };
}
