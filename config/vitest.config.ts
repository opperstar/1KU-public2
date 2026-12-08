import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';
// @ts-expect-error The production Build producer is JavaScript, not a runtime API.
import { buildYjsArtifact } from './esbuild-yjs.mjs';

const yjsArtifact = await buildYjsArtifact();

export default defineConfig({
  cacheDir: fileURLToPath(new URL('../.build/vitest-cache', import.meta.url)),
  plugins: [
    {
      name: 'obsidian-host-api',
      resolveId(id) {
        // The SDK has types only; each Host test supplies its own vi.mock exports.
        if (id === 'obsidian') return id;
      },
    },
  ],
  define: {
    IKU_YJS_SOURCE: JSON.stringify(yjsArtifact.source),
    IKU_YJS_SOURCE_SHA256: JSON.stringify(yjsArtifact.sha256),
  },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('../src', import.meta.url)),
    },
  },
  test: {
    // Discover project tests only; archives and temporary workspaces are not test roots.
    include: ['tests/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    testTimeout: 15_000,
    fileParallelism: false,
    environment: 'node',
    setupFiles: [fileURLToPath(new URL('../tests/setup.ts', import.meta.url))],
    exclude: [
      '**/.aoci/**',
      '**/node_modules/**',
      '**/.pnpm-store/**',
      '**/dist/**',
      '**/.build/**',
      '**/temp/**',
      '**/backup/**',
      '**/.backup/**',
      '**/.codegraph/**',
      '**/.git/**',
      '**/docs/**',
      '**/template-library/**',
      '**/coverage/**',
    ],
  },
});
