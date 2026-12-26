import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

const root = new URL('../', import.meta.url).pathname;
const forbiddenNames = /(^|\/)(\.env(\..*)?|.*\.(pem|p12|pfx|jks|keystore)|.*(credential|secret|private[-_]?key).*)$/i;
const suspiciousValues = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  /\bsk_live_[A-Za-z0-9]{12,}\b/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~-]{24,}/i
];
const findings = [];
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (['node_modules', '.git'].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    const rel = relative(root, path).replaceAll('\\', '/');
    if (entry.isDirectory()) { await walk(path); continue; }
    // Test files about secret handling (e.g. internal-secret-retrieval)
    // are code, not credential files; they stay value-scanned below.
    const isTestCode = /(^|\/)tests?\/[^/]+\.test\.(js|mjs)$/.test(rel);
    if (!isTestCode && forbiddenNames.test(rel)) findings.push(`FORBIDDEN_SECRET_FILE:${rel}`);
    if (!/\.(mjs|js|json|md|sql|yml|yaml|toml|txt)$/.test(entry.name)) continue;
    const content = await readFile(path, 'utf8');
    if (suspiciousValues.some(pattern => pattern.test(content))) findings.push(`POSSIBLE_SECRET_VALUE:${rel}`);
  }
}
await walk(root);
if (findings.length) {
  for (const finding of findings) process.stderr.write(`${finding}\n`);
  process.stderr.write('SECURITY_PREFLIGHT_FAILED\n');
  process.exitCode = 1;
} else {
  process.stdout.write('SECURITY_PREFLIGHT_PASSED: no obvious credential files or high-confidence secret patterns found.\n');
  process.stdout.write('This static scan is not a substitute for secret scanning, dependency review, or provider approval.\n');
}
