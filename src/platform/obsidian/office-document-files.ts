/** Shared local Office IO, extracted from the existing attachment file Owner; no queue or lifetime. */
import { readFile, stat, writeFile, rename, rm } from 'node:fs/promises';
import { extname } from 'node:path';
import type { TFile, App } from 'obsidian';
import {
  NativeOfficeFileSizeLimitError,
  vaultWriteBuffer,
} from '@/core/knowledge/native-file-open';

const LIMIT_MB: Readonly<Record<string, number>> = {
  '.docx': 100,
  '.xlsx': 25,
  '.ppt': 300,
  '.pptx': 300,
};
function requireSize(path: string, size: number) {
  const limit = LIMIT_MB[extname(path).toLowerCase()];
  if (limit === undefined) throw new Error('OFFICE_FORMAT_REQUIRED');
  if (size > limit * 1_000_000) throw new NativeOfficeFileSizeLimitError(limit);
}

export function createOfficeDocumentFiles<
  Identity extends { readonly contentSha256: string | null },
>(
  app: App,
  hashes: {
    file(path: string, signal?: AbortSignal): Promise<string>;
    bytes(value: Uint8Array): string;
  },
  fingerprint: (path: string) => Promise<Identity>,
) {
  return {
    async read(path: string, name: string, signal: AbortSignal) {
      signal.throwIfAborted();
      const before = await stat(path);
      requireSize(path, before.size);
      const bytes = await readFile(path, { signal });
      const after = await stat(path);
      if (
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        before.ino !== after.ino
      )
        throw new Error('SPREADSHEET_FILE_CHANGED');
      signal.throwIfAborted();
      return { name, bytes, revision: hashes.bytes(bytes) };
    },
    async save(
      { sourcePath: path, vaultFile }: { sourcePath: string; vaultFile?: TFile },
      bytes: Uint8Array,
      revision: string,
    ) {
      if (
        !(bytes instanceof Uint8Array) ||
        bytes[0] !== 0x50 ||
        bytes[1] !== 0x4b ||
        bytes[2] !== 3 ||
        bytes[3] !== 4
      )
        throw new Error('SPREADSHEET_BYTES_INVALID');
      if (!['.xlsx', '.docx'].includes(extname(path).toLowerCase()))
        throw new Error('OFFICE_FORMAT_REQUIRED');
      requireSize(path, bytes.length);
      const next = hashes.bytes(bytes);
      const current = await hashes.file(path);
      if (current !== next) {
        if (current !== revision) throw new Error('SPREADSHEET_FILE_CHANGED');
        if (vaultFile) await app.vault.modifyBinary(vaultFile, vaultWriteBuffer(bytes));
        else {
          const temporary = `${path}.${crypto.randomUUID()}.1ku-save`;
          try {
            const info = await stat(path);
            await writeFile(temporary, bytes, { flag: 'wx', mode: info.mode });
            if ((await hashes.file(path)) !== revision) throw new Error('SPREADSHEET_FILE_CHANGED');
            await rename(temporary, path);
          } finally {
            await rm(temporary, { force: true });
          }
        }
      }
      const identity = await fingerprint(path);
      if (identity.contentSha256 !== next) throw new Error('SPREADSHEET_FILE_CHANGED');
      return identity;
    },
  };
}
