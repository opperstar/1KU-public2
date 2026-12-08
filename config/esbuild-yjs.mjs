/**
 * OWNER CONTRACT — existing Build owns this fixed complete trusted Yjs artifact.
 * @hard-rule Only official Yjs/lib0 enter this producer; no App/UI/Worker or user code.
 * The sole Portable Provider owns demand execution and same-realm version/identity reuse.
 * Consumers must extend that Provider, never create another dependency loader or sync engine.
 */
import { createHash } from 'node:crypto';
import { builtinModules, createRequire } from 'node:module';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
export async function buildYjsArtifact() {
  const result = await build({
    entryPoints: [require.resolve('yjs')],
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
  if (!output) throw new Error('YJS_BUILD_OUTPUT_MISSING');
  const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
  for (const record of Object.values(result.metafile.outputs))
    for (const edge of record.imports)
      if (!edge.external || !builtins.has(edge.path))
        throw new Error(`YJS_NON_BUILTIN_IMPORT:${edge.path}`);
  for (const input of Object.keys(result.metafile.inputs))
    if (!/node_modules\/(?:yjs|lib0)\//u.test(input.replaceAll('\\', '/')))
      throw new Error(`YJS_DEPENDENCY_SCOPE_INVALID:${input}`);
  const source = output.text;
  const sha256 = createHash('sha256').update(output.contents).digest('hex');
  const banner =
    `/*IKU_YJS_ARTIFACT_START*/const IKU_YJS_SOURCE=${JSON.stringify(source)};` +
    `const IKU_YJS_SOURCE_SHA256=${JSON.stringify(sha256)};/*IKU_YJS_ARTIFACT_END*/`;
  return { source, sha256, banner, metafile: result.metafile };
}
