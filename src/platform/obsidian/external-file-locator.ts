import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { realpath, stat } from 'node:fs/promises';
import { markdownLocalFileUrlPath } from '@/core/markdown/markdown-contract';
import { filesystemRelation, physicalPathKey } from '@/core/sources/physical-path';
import type { TExternalFile, TFile, Vault } from 'obsidian';

/** Obsidian external file locators contain a native absolute path, not an encoded file URL. */
export function externalFileLocator(path: string): string {
  if (!isAbsolute(path)) throw new Error('D02_EXTERNAL_ABSOLUTE_PATH_REQUIRED');
  return 'file:' + (sep === '\\' ? path.replaceAll('\\', '/') : path);
}

export function externalFilePath(locator: string): string | undefined {
  return locator.startsWith('file:') ? locator.slice('file:'.length) : undefined;
}

/** The existing Markdown writer escapes Markdown syntax after this path is selected. */
export function relativeMarkdownFileTarget(notePath: string, filePath: string, absolute = false) {
  const path = relative(dirname(notePath), filePath);
  return absolute || isAbsolute(path)
    ? pathToFileURL(filePath).href
    : sep === '\\'
      ? path.replaceAll('\\', '/')
      : path;
}

export { hasAsciiControlCharacter } from '@/core/markdown/markdown-contract';

export function parseMarkdownLocalFileUrl(target: string): string | null {
  return markdownLocalFileUrlPath(target, fileURLToPath, process.platform === 'win32');
}

/** Read physical identity from the Host object, never from its display locator. */
export function hostExternalFilePath(file: TFile): string | undefined {
  const external = file as Partial<TExternalFile>;
  return typeof external.getRealPath === 'function' ? external.getRealPath() : undefined;
}

export function resolveHostExternalFile(vault: Vault, locator: string): TFile | null {
  const expected = externalFilePath(locator);
  if (!expected || !isAbsolute(expected)) return null;
  const file = vault.getFileByPath(locator);
  const actual = file && hostExternalFilePath(file);
  return actual && isAbsolute(actual) && filesystemRelation(actual, expected) === 'SAME'
    ? file
    : null;
}

export async function qualifyExternalFile(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const sourcePath = await realpath(path);
  signal?.throwIfAborted();
  const info = await stat(sourcePath);
  signal?.throwIfAborted();
  return info.isFile() ? { sourcePath, info } : null;
}

type LocalFileShell = {
  openPath(path: string): Promise<string>;
  showItemInFolder?(path: string): void;
};

/** Shared Platform handoff for system opening and reveal, including ordinary Obsidian tabs. */
export async function openPhysicalTarget(
  path: string,
  intent?: 'open',
  getShell: () => LocalFileShell = () => require('electron').remote.shell,
) {
  if (!isAbsolute(path)) throw new Error('SOURCE_TARGET_ABSOLUTE_REQUIRED');
  const target = resolve(path);
  const metadata = await stat(target);
  const shell = getShell();
  if (metadata.isDirectory() || intent === 'open') {
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
  } else {
    shell.showItemInFolder!(target);
  }
}

export function markdownDocumentIdentity(file: TFile | string): string | undefined {
  const locator = typeof file === 'string' ? file : file.path;
  if (externalFilePath(locator) === undefined) return `vault:${locator}`;
  const path = typeof file === 'string' ? externalFilePath(file) : hostExternalFilePath(file);
  return path && isAbsolute(path) ? `file:${physicalPathKey(path)}` : undefined;
}
