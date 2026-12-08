/**
 * OWNER CONTRACT — Build produces the complete trusted D01 dependency artifact.
 * @hard-rule Only Watchpack and its complete dependencies enter this artifact; no App/UI/Worker
 * code or consumer source. D01 owns demand execution and instance disposal, not this writer.
 * Extend the existing Build/D01 boundary; consumers must not produce a second dependency loader.
 */
import { createHash } from 'node:crypto';
import { builtinModules, createRequire } from 'node:module';
import { build } from 'esbuild';
const require = createRequire(import.meta.url);
export async function buildWatchpackArtifact() {
  const result = await build({
    entryPoints: [require.resolve('watchpack')],
    bundle: true,
    write: false,
    minify: true,
    format: 'cjs',
    platform: 'node',
    target: 'es2025',
    metafile: true,
    logLevel: 'silent',
  });
  const output = result.outputFiles?.[0];
  if (!output) throw new Error('D01_WATCHPACK_BUILD_OUTPUT_MISSING');
  const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
  for (const record of Object.values(result.metafile.outputs))
    for (const edge of record.imports)
      if (!edge.external || !builtins.has(edge.path))
        throw new Error(`D01_WATCHPACK_NON_BUILTIN_IMPORT:${edge.path}`);
  const source = output.text,
    sha256 = createHash('sha256').update(output.contents).digest('hex');
  const banner =
    `/*IKU_WATCHPACK_ARTIFACT_START*/const IKU_WATCHPACK_SOURCE=${JSON.stringify(source)};` +
    `const IKU_WATCHPACK_SOURCE_SHA256=${JSON.stringify(sha256)};/*IKU_WATCHPACK_ARTIFACT_END*/`;
  return { source, sha256, banner, metafile: result.metafile };
}
