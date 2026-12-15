import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const dir = dirname(fileURLToPath(import.meta.url));
const root = dirname(dir);
const tests = readdirSync(dir).filter(name => name.endsWith('.test.mjs')).sort();
if (!tests.length) throw new Error('No extension tests found');
let failures = 0;
for (const name of tests) {
  const result = spawnSync(process.execPath, [join(dir, name)], {
    cwd: root, stdio: 'inherit', timeout: 180000, shell: false
  });
  if (result.error || result.status !== 0) {
    failures++;
    console.error('FAILED:', name, result.error?.message || result.status);
  }
}
console.log(`Test files: ${tests.length}; failed: ${failures}`);
process.exitCode = failures ? 1 : 0;
