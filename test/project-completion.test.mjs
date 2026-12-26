import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { auditManifest, scopeDigest } from '../tools/project-completion.mjs';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'completion-gate-'));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'feature.js'), 'export const ready = true;\n');
  fs.writeFileSync(path.join(root, 'evidence.txt'), 'verified by test\n');
  const evidenceHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, 'evidence.txt'))).digest('hex');
  const requirements = [{
    id: '1', description: 'Implement feature one', status: 'VERIFIED',
    implementation: 'src/feature.js', verificationCommand: [process.execPath, '--version'],
    evidence: [{ path: 'evidence.txt', sha256: evidenceHash }], children: []
  }];
  const manifest = {
    project: 'Test project', approvedScope: true, scopeSha256: '', requirements,
    testCommands: [[process.execPath, '--version']],
    builder: { command: ['approved-builder'], envAllowlist: [] }
  };
  manifest.scopeSha256 = scopeDigest(manifest);
  return { root, manifest };
}

test('accepts a sealed, complete manifest with evidence and verification argv', () => {
  const { root, manifest } = fixture();
  const result = auditManifest(manifest, root);
  assert.deepEqual(result.errors, []);
  assert.equal(result.tasks.length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('rejects unfinished nested requirements', () => {
  const { root, manifest } = fixture();
  manifest.requirements[0].children = [{
    id: '1A', description: 'Nested task', status: 'IN_PROGRESS',
    implementation: 'src/feature.js', verificationCommand: [process.execPath, '--version'],
    evidence: [{ path: 'evidence.txt', sha256: crypto.createHash('sha256').update('verified by test\n').digest('hex') }],
    children: []
  }];
  manifest.scopeSha256 = scopeDigest(manifest);
  assert.ok(auditManifest(manifest, root).errors.some(error => error.includes('1A: unfinished')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('rejects silent scope edits', () => {
  const { root, manifest } = fixture();
  manifest.requirements[0].description = 'Altered scope';
  assert.ok(auditManifest(manifest, root).errors.some(error => error.includes('fingerprint')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('rejects changed test commands', () => {
  const { root, manifest } = fixture();
  manifest.testCommands = [[process.execPath, '-e', 'process.exit(0)']];
  assert.ok(auditManifest(manifest, root).errors.some(error => error.includes('fingerprint')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('rejects missing or tampered evidence', () => {
  const { root, manifest } = fixture();
  manifest.requirements[0].evidence[0].sha256 = '0'.repeat(64);
  assert.ok(auditManifest(manifest, root).errors.some(error => error.includes('digest mismatch')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('rejects shell command strings', () => {
  const { root, manifest } = fixture();
  manifest.testCommands = ['npm test'];
  assert.ok(auditManifest(manifest, root).errors.some(error => error.includes('argv array')));
  fs.rmSync(root, { recursive: true, force: true });
});

test('rejects changes to the configured builder executable', () => {
  const { root, manifest } = fixture();
  manifest.builder.command = ['different-builder'];
  assert.ok(auditManifest(manifest, root).errors.some(error => error.includes('fingerprint')));
  fs.rmSync(root, { recursive: true, force: true });
});
