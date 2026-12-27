'use strict';
// v56 GMM AI Builder Enforcement Engine inside the pipeline build.
// Acceptance (owner package section 7): failing verification => nonzero,
// missing instruction/inventory => blocked, builder actually invoked and
// must produce inspectable changes, no deploy/publish command anywhere,
// inventory reviewed against the actual repository (exactly 31).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

function makeRepo({ policy, instructions, inventory }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmm-enforcer-'));
  fs.copyFileSync(path.join(root, 'gmm_enforcer.py'),
    path.join(dir, 'gmm_enforcer.py'));
  if (policy !== null) {
    fs.writeFileSync(path.join(dir, 'gmm-build-policy.json'),
      JSON.stringify(policy));
  }
  if (instructions !== null) {
    fs.writeFileSync(path.join(dir, 'GMM-INSTRUCTIONS.md'), instructions);
  }
  if (inventory !== null) {
    fs.writeFileSync(path.join(dir, 'gmm-architectures.json'),
      JSON.stringify(inventory));
  }
  spawnSync('git', ['init', '-q'], { cwd: dir });
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t',
    'commit', '-qm', 'init'], { cwd: dir });
  return dir;
}

function runEnforcer(dir, args = [], env = {}) {
  return spawnSync('python3', ['gmm_enforcer.py', ...args],
    { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
}

const realInstructions = () => read('GMM-INSTRUCTIONS.md');
const realInventory = () => JSON.parse(read('gmm-architectures.json'));
const basePolicy = (overrides = {}) => ({
  builder_command: ['python3', '-c',
    'import sys; sys.stdin.read(); open("built.txt","w").write("built")'],
  verification_commands: [['python3', '-c', 'raise SystemExit(0)']],
  allow_no_changes: false,
  max_attempts: 2,
  ...overrides,
});

test('v56 configured for this repository, no starter placeholders', () => {
  const policy = JSON.parse(read('gmm-build-policy.json'));
  assert.deepEqual(policy.builder_command,
    ['codex', 'exec', '--sandbox', 'workspace-write', '-']);
  const joined = JSON.stringify(policy);
  assert.ok(!joined.includes('REPLACE_WITH'));
  assert.ok(policy.verification_commands.some(
    (c) => c.join(' ') === 'npm test'));
  assert.ok(policy.pipeline_verification_commands.some(
    (c) => c.join(' ').includes('architecture')));
  for (const marker of ['deploy', 'publish', 'git push']) {
    assert.ok(!joined.toLowerCase().includes(marker), marker);
  }
  const inventory = realInventory();
  assert.equal(inventory.architectures.length, 31);
  assert.deepEqual(inventory.architectures.map((a) => a.id),
    Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, '0')));
  assert.equal(inventory.rules.deployment_requires_explicit_approval, true);
  assert.equal(inventory.rules.google_play_publication_forbidden, true);
  assert.ok(inventory.model.welcome.includes('external bank'));
  const instructions = realInstructions();
  for (const marker of ['Welcome to Any and Everything Banking',
      'PIN, not sign-in', '31 architectures', 'no silent',
      'owner approves', 'Sent-and-landed', 'manual deploy']) {
    assert.ok(instructions.includes(marker), marker);
  }
});

test('v56 pipeline build is gated by the enforcer', () => {
  // The GitHub App cannot push workflow files (403 workflow permission),
  // so this gate executes the enforcer directly in CI instead of only
  // asserting workflow text. --verify-only (not --pipeline) avoids the
  // pipeline command recursively running npm test.
  const gate = spawnSync('python3',
    ['gmm_enforcer.py', '--verify-only'],
    { cwd: root, encoding: 'utf8' });
  assert.equal(gate.status, 0, gate.stderr || gate.stdout);
  assert.ok(gate.stdout.includes('CONFIGURED CHECKS PASSED'));
  const renderYaml = read('render.yaml');
  assert.ok(renderYaml.includes(
    'buildCommand: "python3 gmm_enforcer.py --verify-only"'));
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts['enforce:verify'],
    'python3 gmm_enforcer.py --verify-only');
  assert.equal(pkg.scripts['enforce:pipeline'],
    'python3 gmm_enforcer.py --verify-only --pipeline');
  assert.ok(read('server.js').includes(
    "const BUILD = 'gmm-carrier-auto-establish-v63'"));
});

test('v56 check-config passes on the real configuration', () => {
  const result = spawnSync('python3',
    ['gmm_enforcer.py', '--check-config'],
    { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('31 architectures'));
});

test('v56 missing instructions or inventory blocks execution', () => {
  for (const missing of ['instructions', 'inventory']) {
    const dir = makeRepo({
      policy: basePolicy(),
      instructions: missing === 'instructions' ? null : realInstructions(),
      inventory: missing === 'inventory' ? null : realInventory(),
    });
    const result = runEnforcer(dir, ['--verify-only']);
    assert.notEqual(result.status, 0, missing);
    assert.ok(result.stderr.includes('ENFORCEMENT BLOCKED'), missing);
  }
});

test('v56 failing verification causes a nonzero final result', () => {
  const dir = makeRepo({
    policy: basePolicy({
      verification_commands: [['python3', '-c', 'raise SystemExit(3)']],
    }),
    instructions: realInstructions(),
    inventory: realInventory(),
  });
  const result = runEnforcer(dir, ['--verify-only']);
  assert.equal(result.status, 1);
  assert.ok(result.stdout.includes('NOT VERIFIED'));
});

test('v56 placeholder and deploy commands are refused', () => {
  for (const policy of [
    basePolicy({ builder_command: ['REPLACE_WITH_REAL_BUILDER_COMMAND'] }),
    basePolicy({ verification_commands: [['render', 'deploy']] }),
    basePolicy({ verification_commands: [['git', 'push']] }),
  ]) {
    const dir = makeRepo({
      policy, instructions: realInstructions(),
      inventory: realInventory(),
    });
    const result = runEnforcer(dir, ['--check-config']);
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes('ENFORCEMENT BLOCKED'));
  }
});

test('v56 builder is invoked, must change the tree, then checks pass', () => {
  const dir = makeRepo({
    policy: basePolicy(),
    instructions: realInstructions(),
    inventory: realInventory(),
  });
  const result = runEnforcer(dir, [], { GMM_TASK: 'build the thing' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.includes('CONFIGURED CHECKS PASSED'));
  assert.equal(fs.readFileSync(path.join(dir, 'built.txt'), 'utf8'), 'built');
  const report = JSON.parse(
    fs.readFileSync(path.join(dir, 'gmm-enforcement-report.json'), 'utf8'));
  assert.equal(report.result, 'CHECKS_PASSED');
  assert.ok(report.changed_files.some((f) => f.includes('built.txt')));
});

test('v56 builder that changes nothing is refused completion', () => {
  const dir = makeRepo({
    policy: basePolicy({
      builder_command: ['python3', '-c', 'import sys; sys.stdin.read()'],
    }),
    instructions: realInstructions(),
    inventory: realInventory(),
  });
  const result = runEnforcer(dir, [], { GMM_TASK: 'build the thing' });
  assert.equal(result.status, 1);
  assert.ok(result.stdout.includes('NOT VERIFIED'));
  assert.ok(result.stdout.includes('No working-tree changes'));
});
