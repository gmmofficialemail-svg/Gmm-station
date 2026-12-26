import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = process.cwd();
const MANIFEST_PATH = path.join(ROOT, 'project-completion.json');
const REPORT_PATH = path.join(ROOT, 'project-completion-report.json');
const VALID = new Set(['NOT_STARTED', 'IN_PROGRESS', 'BLOCKED', 'IMPLEMENTED', 'VERIFIED']);
const DEFAULT_TIMEOUT = 600000;
const MAX_ROUNDS = 25;

function canonicalScope(manifest) {
  function normalize(items) {
    if (!Array.isArray(items)) return null;
    return items.map(item => ({
      id: item?.id ?? null,
      description: item?.description ?? null,
      verificationCommand: item?.verificationCommand ?? null,
      children: item?.children === undefined ? [] : normalize(item.children)
    }));
  }
  return JSON.stringify({
    project: manifest?.project ?? null,
    requirements: normalize(manifest?.requirements),
    testCommands: manifest?.testCommands ?? null,
    builderCommand: manifest?.builder?.command ?? null,
    builderEnvAllowlist: manifest?.builder?.envAllowlist ?? []
  });
}

export function scopeDigest(manifest) {
  return crypto.createHash('sha256').update(canonicalScope(manifest)).digest('hex');
}

function safePath(root, relative, label, mustBeFile = false) {
  if (typeof relative !== 'string' || !relative.trim() || path.isAbsolute(relative)) {
    throw new Error(label + ': use a relative path inside the repository');
  }
  const base = fs.realpathSync(root);
  const resolved = path.resolve(root, relative);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) throw new Error(label + ': path escapes the repository');
  if (!fs.existsSync(resolved)) throw new Error(label + ': path does not exist: ' + relative);
  const real = fs.realpathSync(resolved);
  if (real !== base && !real.startsWith(base + path.sep)) throw new Error(label + ': symlink resolves outside the repository');
  if (mustBeFile && !fs.statSync(real).isFile()) throw new Error(label + ': evidence must be a file');
  return real;
}

function validateArgv(argv, label) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some(value => typeof value !== 'string')) {
    throw new Error(label + ': command must be an argv array; shell command strings are forbidden');
  }
}

export function auditManifest(manifest, root = ROOT) {
  const errors = [];
  const tasks = [];
  const ids = new Set();

  function visit(items, parent) {
    if (!Array.isArray(items)) {
      errors.push(parent + ': children must be an array');
      return;
    }
    for (const task of items) {
      const id = task?.id;
      const label = parent + '/' + (id || 'UNNAMED');
      if (typeof id !== 'string' || !id.trim() || ids.has(id)) errors.push(label + ': missing or duplicate ID');
      else ids.add(id);
      if (typeof task?.description !== 'string' || !task.description.trim()) errors.push(label + ': missing exact requirement text');
      if (!VALID.has(task?.status)) errors.push(label + ': invalid or missing status');
      if (task?.status !== 'VERIFIED') errors.push(label + ': unfinished (' + (task?.status || 'MISSING') + ')');
      if (task?.status === 'BLOCKED' && (typeof task.blockedReason !== 'string' || !task.blockedReason.trim())) {
        errors.push(label + ': BLOCKED requires a precise blockedReason');
      }
      if (typeof task?.implementation !== 'string' || !task.implementation.trim()) {
        errors.push(label + ': missing implementation path');
      } else {
        try { safePath(root, task.implementation, label + ' implementation'); }
        catch (error) { errors.push(error.message); }
      }
      if (!Array.isArray(task?.evidence) || task.evidence.length === 0) {
        errors.push(label + ': missing evidence files');
      } else {
        for (const evidence of task.evidence) {
          if (!evidence || typeof evidence.path !== 'string' || !/^[a-f0-9]{64}$/i.test(evidence.sha256 || '')) {
            errors.push(label + ': evidence requires a relative path and SHA-256 digest');
            continue;
          }
          try {
            const file = safePath(root, evidence.path, label + ' evidence', true);
            const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
            if (actual !== evidence.sha256.toLowerCase()) errors.push(label + ': evidence digest mismatch: ' + evidence.path);
          } catch (error) { errors.push(error.message); }
        }
      }
      try { validateArgv(task?.verificationCommand, label + ' verificationCommand'); }
      catch (error) { errors.push(error.message); }
      if (!Array.isArray(task?.children)) errors.push(label + ': children must be present, use [] when none');
      tasks.push({ label, item: task });
      if (Array.isArray(task?.children)) visit(task.children, label);
    }
  }

  if (!manifest || typeof manifest !== 'object') errors.push('Manifest must be a JSON object');
  if (typeof manifest?.project !== 'string' || !manifest.project.trim()) errors.push('Missing project name');
  if (manifest?.approvedScope !== true) errors.push('Owner-approved scope must be true');
  if (!Array.isArray(manifest?.requirements) || manifest.requirements.length === 0) errors.push('No approved requirements');
  else visit(manifest.requirements, 'ROOT');

  const digest = Array.isArray(manifest?.requirements) ? scopeDigest(manifest) : null;
  if (!/^[a-f0-9]{64}$/i.test(manifest?.scopeSha256 || '') || manifest.scopeSha256.toLowerCase() !== digest) {
    errors.push('Scope fingerprint missing or changed; owner review and resealing required');
  }
  if (!Array.isArray(manifest?.testCommands) || manifest.testCommands.length === 0) {
    errors.push('At least one project test command is required');
  } else {
    manifest.testCommands.forEach((argv, index) => {
      try { validateArgv(argv, 'testCommands[' + index + ']'); }
      catch (error) { errors.push(error.message); }
    });
  }
  return { errors, tasks, scopeSha256: digest };
}

function runCommand(argv, timeoutMs = DEFAULT_TIMEOUT, envAllowlist = []) {
  validateArgv(argv, 'command');
  if (!Array.isArray(envAllowlist) || envAllowlist.some(name => typeof name !== 'string')) {
    throw new Error('Environment allowlist must be an array of variable names');
  }
  const allowed = new Set(['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'SystemRoot', ...envAllowlist]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key)));
  const result = spawnSync(argv[0], argv.slice(1), {
    cwd: ROOT, shell: false, stdio: 'inherit', windowsHide: true,
    timeout: Math.min(Math.max(timeoutMs || DEFAULT_TIMEOUT, 1000), 3600000), env
  });
  return { passed: result.status === 0, exitCode: result.status, signal: result.signal || null, error: result.error?.message || null };
}

function verify(manifest, audit) {
  const results = [];
  for (const { label, item } of audit.tasks) {
    if (item.status !== 'VERIFIED') continue;
    const result = runCommand(item.verificationCommand, item.timeoutMs, item.envAllowlist || []);
    results.push({ requirement: label, ...result });
    if (!result.passed) return { passed: false, results };
  }
  for (const [index, argv] of manifest.testCommands.entries()) {
    const result = runCommand(argv, manifest.testTimeoutMs, manifest.testEnvAllowlist || []);
    results.push({ test: index + 1, ...result });
    if (!result.passed) return { passed: false, results };
  }
  return { passed: true, results };
}

function writeReport(report) {
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
}

function loadManifest() {
  if (!fs.existsSync(MANIFEST_PATH)) throw new Error('project-completion.json missing. Copy the example, enter the entire approved scope, then seal it.');
  return JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
}

function workPrompt(manifest, audit, round) {
  const unfinished = audit.tasks.filter(({ item }) => item.status !== 'VERIFIED').map(({ label, item }) => ({
    label, description: item.description, status: item.status, blockedReason: item.blockedReason || null
  }));
  return [
    'MANDATORY PROJECT EXECUTION CONTRACT',
    'Project: ' + manifest.project,
    'Execution round: ' + round,
    'Inspect the repository before editing. Preserve existing working code and the complete owner-approved scope.',
    'Implement every unfinished requirement and every nested subtask. Do not skip hard work, substitute placeholders, or claim success from mocks or labels.',
    'Do not add providers, vendors, services, or integrations unless the approved scope explicitly authorizes them.',
    'Do not deploy, publish, spend money, delete resources, or modify production infrastructure.',
    'Do not change project name, task IDs, descriptions, hierarchy, verificationCommand values, project testCommands, builder command, environment allowlist, approvedScope, or scopeSha256.',
    'For each completed task, provide a real implementation path and evidence file with its SHA-256 digest. Use the owner-approved verificationCommand unchanged. Mark VERIFIED only after actual verification.',
    'If an external dependency is genuinely unavailable, mark that task BLOCKED and provide blockedReason; continue all independent work.',
    'Unfinished tasks:', JSON.stringify(unfinished, null, 2),
    'Full frozen scope:', JSON.stringify(manifest.requirements, null, 2),
    'Run relevant tests and update project-completion.json implementation, evidence and status fields only.'
  ].join('\n\n');
}

function runBuilder(builder, prompt) {
  validateArgv(builder.command, 'builder.command');
  if (!Array.isArray(builder.envAllowlist || []) || (builder.envAllowlist || []).some(name => typeof name !== 'string')) {
    throw new Error('builder.envAllowlist must be an array of variable names');
  }
  const allowed = new Set(['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TEMP', 'SystemRoot', ...(builder.envAllowlist || [])]);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.has(key)));
  const timeout = Math.min(Math.max(builder.timeoutMs || DEFAULT_TIMEOUT, 1000), 3600000);
  return new Promise((resolve, reject) => {
    const child = spawn(builder.command[0], builder.command.slice(1), {
      cwd: ROOT, shell: false, windowsHide: true, stdio: ['pipe', 'inherit', 'inherit'], env
    });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error('Builder exited with code ' + code));
    });
    child.stdin.end(prompt);
  });
}

function sealScope() {
  const manifest = loadManifest();
  if (!Array.isArray(manifest.requirements) || manifest.requirements.length === 0) throw new Error('Cannot seal an empty scope');
  console.log(scopeDigest(manifest));
  console.log('Review the full scope, copy this digest to scopeSha256, and set approvedScope to true.');
}

function check() {
  const manifest = loadManifest();
  const audit = auditManifest(manifest);
  const tests = verify(manifest, audit);
  const passed = audit.errors.length === 0 && tests.passed;
  const report = {
    project: manifest.project, status: passed ? '100_PERCENT_VERIFIED' : 'INCOMPLETE',
    taskCount: audit.tasks.length, scopeSha256: audit.scopeSha256,
    auditErrors: audit.errors, tests, auditedAt: new Date().toISOString()
  };
  writeReport(report);
  console.log(JSON.stringify(report, null, 2));
  if (!passed) process.exitCode = 1;
}

async function work() {
  let manifest = loadManifest();
  if (!manifest.builder || !Array.isArray(manifest.builder.command)) throw new Error('Work mode requires builder.command argv in project-completion.json');
  const rounds = Math.min(Math.max(Number(manifest.builder.maxRounds || 10), 1), MAX_ROUNDS);
  for (let round = 1; round <= rounds; round++) {
    const audit = auditManifest(manifest);
    const tests = verify(manifest, audit);
    if (audit.errors.length === 0 && tests.passed) {
      writeReport({ project: manifest.project, status: '100_PERCENT_VERIFIED', rounds: round - 1, taskCount: audit.tasks.length, scopeSha256: audit.scopeSha256, tests, completedAt: new Date().toISOString() });
      console.log('100_PERCENT_VERIFIED');
      return;
    }
    await runBuilder(manifest.builder, workPrompt(manifest, audit, round));
    manifest = loadManifest();
    const after = auditManifest(manifest);
    const afterTests = verify(manifest, after);
    const passed = after.errors.length === 0 && afterTests.passed;
    writeReport({
      project: manifest.project, status: passed ? '100_PERCENT_VERIFIED' : 'INCOMPLETE',
      round, taskCount: after.tasks.length, scopeSha256: after.scopeSha256,
      auditErrors: after.errors, tests: afterTests, updatedAt: new Date().toISOString()
    });
    if (passed) {
      console.log('100_PERCENT_VERIFIED');
      return;
    }
  }
  throw new Error('Completion denied: maximum rounds reached. Review project-completion-report.json.');
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invoked === path.resolve(fileURLToPath(import.meta.url))) {
  const args = new Set(process.argv.slice(2));
  try {
    if (args.has('--seal-scope')) sealScope();
    else if (args.has('--work')) await work();
    else if (args.has('--check') || args.size === 0) check();
    else throw new Error('Usage: node tools/project-completion.mjs [--check|--work|--seal-scope]');
  } catch (error) {
    console.error('COMPLETION DENIED: ' + error.message);
    process.exitCode = 1;
  }
}
