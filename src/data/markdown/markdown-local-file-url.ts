import { fileURLToPath } from 'node:url';
import { basename, sep } from 'node:path';
import { markdownLocalFileUrlPath, markdownLocalLinkPath } from '@/core/markdown/markdown-contract';

export function markdownLocalTargetName(target: string): string {
  const relative = markdownLocalLinkPath(target);
  if (relative !== null) return basename(relative);
  const physical = markdownLocalFileUrlPath(target, fileURLToPath, process.platform === 'win32');
  return physical ? basename(physical) : '';
}

export function isExplicitMarkdownLocalTarget(target: string): boolean {
  const relative = markdownLocalLinkPath(target);
  return relative !== null
    ? relative.includes('/') || (sep !== '/' && relative.includes(sep))
    : markdownLocalFileUrlPath(target, fileURLToPath, process.platform === 'win32') !== null;
}
