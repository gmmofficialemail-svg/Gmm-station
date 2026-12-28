import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

// CI diagnostic wrapper: run a step, stream its output, and on failure emit a
// GitHub Actions ::error:: annotation with the failure tail so the cause is
// visible in run annotations even without log access. Exit code is preserved.
const args = process.argv.slice(2);
let label = 'architecture step';
let command;
if (args[0] === '--check') {
  label = 'architecture syntax checks';
  const files = [
    ...readdirSync(new URL('../src/', import.meta.url)).filter(f => f.endsWith('.js')).sort().map(f => `src/${f}`),
    ...readdirSync(new URL('./', import.meta.url)).filter(f => f.endsWith('.mjs')).sort().map(f => `scripts/${f}`),
  ];
  command = ['sh', ['-c', files.map(f => `node --check ${f}`).join(' && ')]];
} else if (args[0] === '--preflight') {
  label = 'architecture security preflight';
  command = [process.execPath, ['scripts/security-preflight.mjs']];
} else {
  label = 'architecture tests';
  command = [process.execPath, ['--test', ...args]];
}
const result = spawnSync(command[0], command[1], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
process.stdout.write(result.stdout ?? '');
process.stderr.write(result.stderr ?? '');
const status = result.status ?? 1;
if (status !== 0) {
  const lines = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim().split('\n');
  const hits = lines.filter(l => /not ok|cancelled|failureType|error:|Error/.test(l));
  const tail = [...hits.slice(0, 30), '---tail---', ...lines.slice(-25)].join('\n');
  const escaped = tail.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  process.stdout.write(`::error title=${label} failed::${escaped}\n`);
}
process.exit(status);
