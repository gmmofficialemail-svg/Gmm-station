# Project Completion Enforcement

This repository includes a fail-closed completion gate and a bounded AI-builder execution loop. It is developer/CI tooling, not a public HTTP endpoint: work mode launches a configured local builder process that can edit the working tree.

## Files
- `tools/project-completion.mjs`: scope lock, recursive audit, evidence hash verification, per-task verification commands, project tests, and bounded builder loop.
- `project-completion.example.json`: copy to `project-completion.json` and replace every example with the complete owner-approved scope.
- `test/project-completion.test.mjs`: regression tests.

## Configure

The example manifest is intentionally not an approved GMM scope. The owner-specific `project-completion.json` and generated report are gitignored by default so private project instructions are not accidentally published. To enforce a manifest in GitHub Actions, first ensure the repository is private or the manifest contains no confidential material, then remove its ignore entry and commit the owner-reviewed manifest.
1. Copy the example manifest to `project-completion.json`.
2. Enter every original numbered requirement and nested bullet. Do not abbreviate or omit scope.
3. Keep `children` arrays on every task, including `[]` for leaves.
4. Configure all verification and project test commands as argv arrays, never shell strings.
5. Set `builder.command` to an installed, owner-approved CLI that accepts the prompt on standard input. No AI vendor or provider is bundled or added.
6. Add only necessary environment variable names to `builder.envAllowlist`. Secrets are not inherited unless explicitly allowlisted.
7. Run `npm run completion:seal`. Review the entire hierarchy, copy the digest to `scopeSha256`, and set `approvedScope` to `true`. The fingerprint binds the project name, complete task hierarchy, task verification commands, project test commands, builder executable and builder environment allowlist. Changing any of those requires owner review and resealing.

## Commands
- `npm run completion:check`: validate scope, implementation paths, evidence files and SHA-256 hashes, task verification commands, and project tests.
- `npm run completion:work`: run the configured builder in bounded rounds (maximum 25), reloading the manifest and rechecking after each round.
- `npm run completion:seal`: print the approved-scope fingerprint.
- `npm run completion:self-test`: run the gate's regression tests.

The gate writes `project-completion-report.json` and exits non-zero unless every task and nested task is VERIFIED, the owner-approved scope fingerprint matches, implementation/evidence files exist inside the repository, evidence hashes match, and every configured verification and test command passes.

## Safety and limitations
- Commands use argv arrays with `shell: false`; shell command strings are rejected.
- Paths must remain inside the repository; symlink escapes are rejected.
- Builder execution has timeouts and a maximum round count. No script can force an unavailable AI process to continue indefinitely.
- The configured builder executable is trusted code. Run it in an isolated development workspace with least privilege; do not allowlist production secrets.
- A passing gate verifies declared files and commands; independent review must still confirm the original scope is complete and evidence actually proves the requirements.
- The tool itself does not deploy. Deployment is a separate owner-authorized action.
- No builder/provider/vendor is bundled or added by this implementation.
