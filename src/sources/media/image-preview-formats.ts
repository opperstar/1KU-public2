/** D03's synchronous format qualification; no decode/metadata dependencies or initialization. */
import { extname } from 'node:path';

/** An extension is a candidate, never proof of valid bytes. */
export function imagePreviewMimeType(path: string): string | undefined {
  const formats: Readonly<Record<string, string>> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.jfif': 'image/jpeg',
    '.png': 'image/png',
    '.apng': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.bmp': 'image/bmp',
    '.svg': 'image/svg+xml',
  };
  return formats[extname(path).toLowerCase()];
}

/** Container eligibility only. ImageDecoder still confirms whether this file has multiple frames. */
export function imagePreviewAnimationMimeType(path: string): string | undefined {
  const mime = imagePreviewMimeType(path);
  return mime === 'image/gif' ||
    mime === 'image/png' ||
    mime === 'image/webp' ||
    mime === 'image/avif'
    ? mime
    : undefined;
}
