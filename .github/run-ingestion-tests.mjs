import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const config = JSON.parse(readFileSync('ci-inputs.json', 'utf8'));
for (const [path, expected] of Object.entries(config.checksums)) {
  const actual = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (actual !== expected) throw new Error(`Input checksum mismatch: ${path}`);
}
console.log(`Verified ${Object.keys(config.checksums).length} exact source and dependency inputs`);
const result = spawnSync(process.execPath, [
  'node_modules/vitest/vitest.mjs', 'run', '--config', 'config/vitest.config.ts',
  ...config.tests, '--testNamePattern', config.pattern,
], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
