import { collectTraversal } from '../../helpers/product-source-acquisition';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { reconcileExternalSourceRoot, readExternalFileBirthtime } from '@/sources/local';

const cleanup: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), '1ku-d01-reconcile-'));
  cleanup.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('D01 external source traversal', () => {
  it('yields bounded pages and closes traversal when cancelled between pages', async () => {
    const root = await makeRoot();
    for (let index = 0; index < 129; index++) await writeFile(join(root, `${index}.txt`), '');
    const signal = new AbortController();
    const pages = reconcileExternalSourceRoot(root, signal.signal);
    const first = await pages.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ status: 'partial' });
    if (!first.value || first.value.status === 'incomplete') throw new Error('expected page');
    expect(first.value.entries).toHaveLength(128);
    signal.abort();
    await expect(pages.next()).rejects.toThrow();
    await rm(root, { recursive: true, force: true });
  });
  it('uses a caller-supplied traversal page size', async () => {
    const root = await makeRoot();
    for (const name of ['a.txt', 'b.txt', 'c.txt']) await writeFile(join(root, name), '');

    const sizes: number[] = [];
    for await (const page of reconcileExternalSourceRoot(root, undefined, 2)) {
      if (page.status === 'incomplete') throw new Error(page.failure);
      sizes.push(page.entries.length);
    }
    expect(sizes).toEqual([2, 1]);
  });
  it('keeps unsupported or ambiguous native creation times unknown without a ctime fallback', () => {
    expect(readExternalFileBirthtime({ birthtimeMs: 12, ctimeMs: 34 })).toBe(12);
    expect(readExternalFileBirthtime({ birthtimeMs: 34, ctimeMs: 34 })).toBeNull();
    expect(readExternalFileBirthtime({ birthtimeMs: 0, ctimeMs: 34 })).toBeNull();
    expect(readExternalFileBirthtime({ birthtimeMs: Number.NaN, ctimeMs: 34 })).toBeNull();
  });
  it('returns complete nested filesystem locators without product delete semantics', async () => {
    const root = await makeRoot();
    await mkdir(join(root, 'nested'));
    await writeFile(join(root, 'nested', 'file.txt'), 'hello');
    await mkdir(join(root, 'nested', '.git'));
    await writeFile(join(root, 'nested', '.git', 'config'), 'private');
    await mkdir(join(root, 'Case_知识%'));
    await writeFile(join(root, 'Case_知识%', 'A_B.txt'), 'x');

    const result = await collectTraversal(reconcileExternalSourceRoot(root));
    expect(result.status).toBe('complete');
    if (result.status !== 'complete') throw new Error(result.failure);
    expect(result.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relativePath: 'nested',
          relativeLocatorKey: 'nested',
          kind: 'directory',
        }),
        expect.objectContaining({
          relativePath: join('nested', 'file.txt'),
          relativeLocatorKey: 'nested/file.txt',
          kind: 'file',
        }),
        expect.objectContaining({
          relativePath: join('Case_知识%', 'A_B.txt'),
          relativeLocatorKey: 'Case_知识%/A_B.txt',
          kind: 'file',
        }),
      ]),
    );
    expect(result.entries.some((entry) => entry.relativeLocatorKey.includes('.git'))).toBe(false);
    expect(result).not.toHaveProperty('delete');
    expect(result).not.toHaveProperty('missing');
  });

  it('records a symlink without recursively traversing its target', async () => {
    const root = await makeRoot();
    const target = await makeRoot();
    await writeFile(join(target, 'outside.txt'), 'outside');
    await symlink(target, join(root, 'linked'));

    const result = await collectTraversal(reconcileExternalSourceRoot(root));
    expect(result.status).toBe('complete');
    if (result.status !== 'complete') throw new Error(result.failure);
    expect(result.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          relativePath: 'linked',
          relativeLocatorKey: 'linked',
          kind: 'symlink',
        }),
      ]),
    );
    expect(result.entries.some((entry) => entry.relativePath.includes('outside.txt'))).toBe(false);
  });

  it('returns incomplete without partial trusted entries when the root is unavailable', async () => {
    const root = join(tmpdir(), `1ku-d01-missing-${Date.now()}`);
    const result = await collectTraversal(reconcileExternalSourceRoot(root));
    expect(result.status).toBe('incomplete');
    if (result.status !== 'incomplete') throw new Error('expected incomplete');
    expect(result.failure.length).toBeGreaterThan(0);
    expect(result).not.toHaveProperty('entries');
  });
});
