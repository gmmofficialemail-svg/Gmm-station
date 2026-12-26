#!/usr/bin/env python3
"""GMM AI BUILDER ENFORCEMENT CONTROLLER

Configured for the actual GMM station repository (v56). Source package:
"GMM AI Builder Enforcement Engine" supplied by the owner 2026-12-26.

Requires a configured builder adapter that accepts a task prompt on stdin
and returns a nonzero exit code when implementation fails
(policy: gmm-build-policy.json, builder_command).

Modes:
  (default)       builder loop: load instructions + architecture inventory,
                  invoke builder, run configured verification, bounded
                  repair attempts, refuse completion without changes.
  --verify-only   pipeline/build gate: validate instructions, inventory and
                  policy, then run configured verification commands.
                  No builder is invoked.
  --verify-only --pipeline
                  also run pipeline_verification_commands (CI).
  --check-config  validate instructions, inventory and policy only.

This controller does not deploy, publish, release, or move funds.
Deployment and Google Play publication remain separate, explicitly
owner-authorized actions. A passing gate is not proof of external banking
authorization, real-money settlement, or production health.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
POLICY_FILE = ROOT / "gmm-build-policy.json"
INSTRUCTIONS_FILE = ROOT / "GMM-INSTRUCTIONS.md"
ARCHITECTURES_FILE = ROOT / "gmm-architectures.json"
REPORT_FILE = ROOT / "gmm-enforcement-report.json"
MAX_ATTEMPTS_CAP = 5

# Commands that must never appear in builder or verification configuration:
# this gate builds and verifies only. Deploy/publish/push/money actions are
# separate owner-authorized steps and are blocked here, fail-closed.
FORBIDDEN_COMMAND_MARKERS = (
    "deploy", "publish", "google-play", "play.google", "git push",
    "render.com", "npm publish", "eas submit", "fastlane",
)

# The authoritative instructions must carry the owner's settled model.
# If any marker disappears, the gate blocks instead of building on a
# starter or substituted instruction set.
REQUIRED_INSTRUCTION_MARKERS = (
    "Welcome to Any and Everything Banking",
    "external bank",
    "Superwoman",
    "PIN, not sign-in",
    "31 architectures",
    "no silent",
    "owner approves",
    "sent-and-landed",
    "manual deploy",
)


def load_json(path):
    if not path.is_file():
        raise RuntimeError(f"Required file missing: {path.name}")
    return json.loads(path.read_text(encoding="utf-8"))


def load_instructions():
    if not INSTRUCTIONS_FILE.is_file():
        raise RuntimeError(f"Required file missing: {INSTRUCTIONS_FILE.name}")
    text = INSTRUCTIONS_FILE.read_text(encoding="utf-8")
    if len(text.strip()) < 1000:
        raise RuntimeError(
            "GMM-INSTRUCTIONS.md is a stub; the full approved instruction "
            "set is required before building.")
    lowered = text.lower()
    missing = [m for m in REQUIRED_INSTRUCTION_MARKERS
               if m.lower() not in lowered]
    if missing:
        raise RuntimeError(
            "GMM-INSTRUCTIONS.md is missing settled-model markers: "
            + ", ".join(missing))
    return text


def validate_inventory(inventory):
    if not isinstance(inventory, dict):
        raise RuntimeError("Architecture inventory must be a JSON object.")
    rules = inventory.get("rules") or {}
    for rule in ("preserve_existing_architectures", "reuse_before_creating",
                 "no_unauthorized_third_parties", "no_duplicate_capabilities",
                 "verify_before_completion",
                 "deployment_requires_explicit_approval"):
        if rules.get(rule) is not True:
            raise RuntimeError(f"Inventory rule must be true: {rule}")
    architectures = inventory.get("architectures")
    if not isinstance(architectures, list):
        raise RuntimeError("Inventory architectures must be a list.")
    ids = [str(a.get("id", "")) for a in architectures
           if isinstance(a, dict)]
    expected = [f"{n:02d}" for n in range(1, 32)]
    if sorted(ids) != expected:
        raise RuntimeError(
            "Architecture inventory must carry exactly the counted 31 "
            f"architectures 01-31; got {sorted(ids)}")
    for entry in architectures:
        if not entry.get("name") or not entry.get("purpose"):
            raise RuntimeError(
                f"Architecture {entry.get('id')} needs name and purpose.")
    return inventory


def validate_command(command, label):
    if (not isinstance(command, list) or not command
            or any(not isinstance(part, str) or not part for part in command)):
        raise RuntimeError(f"{label} must be a non-empty argument list.")
    joined = " ".join(command)
    if "REPLACE_WITH" in joined:
        raise RuntimeError(f"{label} still contains a starter placeholder.")
    lowered = joined.lower()
    for marker in FORBIDDEN_COMMAND_MARKERS:
        if marker in lowered:
            raise RuntimeError(
                f"{label} contains a forbidden deploy/publish action "
                f"({marker}); this gate never deploys or publishes.")
    return command


def validate_policy(policy):
    if not isinstance(policy, dict):
        raise RuntimeError("Build policy must be a JSON object.")
    validate_command(policy.get("builder_command"), "builder_command")
    checks = policy.get("verification_commands")
    if not isinstance(checks, list) or not checks:
        raise RuntimeError(
            "No verification_commands configured; refusing to pass.")
    for check in checks:
        validate_command(check, "verification_commands entry")
    pipeline = policy.get("pipeline_verification_commands", [])
    if not isinstance(pipeline, list):
        raise RuntimeError("pipeline_verification_commands must be a list.")
    for check in pipeline:
        validate_command(check, "pipeline_verification_commands entry")
    attempts = policy.get("max_attempts", MAX_ATTEMPTS_CAP)
    if not isinstance(attempts, int) or not 1 <= attempts <= MAX_ATTEMPTS_CAP:
        raise RuntimeError(
            f"max_attempts must be between 1 and {MAX_ATTEMPTS_CAP}.")
    return policy


def builder_environment(policy):
    """Least-privilege environment for the builder process.

    Only allowlisted names are inherited; banking secrets, tokens and
    production credentials never enter the builder prompt or process.
    """
    allowlist = policy.get("builder_env_allowlist") or [
        "PATH", "HOME", "USER", "LANG", "TERM"]
    env = {name: os.environ[name] for name in allowlist
           if name in os.environ}
    env.setdefault("PATH", os.defpath)
    return env


def run(command, input_text=None, env=None, timeout=None):
    print("\n>>>", " ".join(command), flush=True)
    try:
        return subprocess.run(
            command, cwd=ROOT, input=input_text, text=True,
            capture_output=True, check=False, env=env, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        class TimedOut:
            returncode = 124
            stdout = exc.stdout.decode() if isinstance(exc.stdout, bytes) \
                else (exc.stdout or "")
            stderr = f"Command timed out after {timeout}s."
        return TimedOut()


def git_state():
    result = run(["git", "status", "--porcelain"])
    if result.returncode:
        raise RuntimeError("Cannot inspect Git working tree.")
    return result.stdout


def tree_snapshot():
    """Hash of working-tree state, so edits to already-dirty files count."""
    digest = hashlib.sha256()
    status = git_state()
    digest.update(status.encode("utf-8"))
    diff = run(["git", "diff", "HEAD"])
    if diff.returncode == 0:
        digest.update(diff.stdout.encode("utf-8"))
    for line in status.splitlines():
        path = line[3:].strip().strip('"')
        candidate = ROOT / path
        if candidate.is_file() and candidate.stat().st_size <= 2_000_000:
            digest.update(path.encode("utf-8"))
            digest.update(candidate.read_bytes())
    return digest.hexdigest()


def changed_files():
    return [line[3:].strip() for line in git_state().splitlines() if line]


def make_prompt(task, instructions, inventory, failures):
    return f"""You are the implementation worker for Growth Mastery Minds (GMM).
Perform the work in the repository. Do not merely describe a plan.

AUTHORITATIVE INSTRUCTIONS:
{instructions}

REGISTERED ARCHITECTURE INVENTORY:
{json.dumps(inventory, indent=2)}

ASSIGNED TASK:
{task}

MANDATORY RULES:
1. Inspect the actual repository before editing.
2. Identify implemented, partially implemented, and missing capabilities.
3. Match every missing capability to the appropriate existing architecture.
4. Reuse or extend that architecture before proposing anything new.
5. Do not invent a replacement when an existing architecture fits.
6. Do not add third-party providers, vendors, or services without explicit
   authorization for that specific addition.
7. Do not delete, replace, or duplicate working components.
8. Do not weaken tests, remove checks, fabricate logs, or fake success.
9. Do not invent credentials, sponsor-bank authorization, account access,
   external connectivity, balances, transfers, or settlement confirmations.
10. If access or authorization is unavailable, report BLOCKED; do not simulate.
11. Make the actual source-code changes needed for the task.
12. Run the configured verification commands and repair failures.
13. Do not deploy, publish, release, or initiate financial transactions.
14. Report exact files changed, tests run, failures, and external blockers.

PREVIOUS VERIFICATION FAILURES:
{failures or "None"}

Implement the task now and return a concise evidence report.
"""


def run_checks(checks, timeout, report):
    all_passed = True
    for check in checks:
        started = time.time()
        result = run(check, timeout=timeout)
        print(result.stdout)
        if result.stderr:
            print(result.stderr, file=sys.stderr)
        report["verification"].append({
            "command": check,
            "exit_code": result.returncode,
            "seconds": round(time.time() - started, 2),
        })
        if result.returncode:
            all_passed = False
    return all_passed


def write_report(report):
    try:
        REPORT_FILE.write_text(
            json.dumps(report, indent=2) + "\n", encoding="utf-8")
    except OSError:
        pass  # evidence file is best-effort; the exit code is the gate


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify-only", action="store_true",
                        help="validate + run verification, no builder")
    parser.add_argument("--pipeline", action="store_true",
                        help="also run pipeline_verification_commands")
    parser.add_argument("--check-config", action="store_true",
                        help="validate instructions/inventory/policy only")
    args = parser.parse_args(argv)

    policy = validate_policy(load_json(POLICY_FILE))
    inventory = validate_inventory(load_json(ARCHITECTURES_FILE))
    instructions = load_instructions()
    report = {
        "gate": "gmm-builder-enforcement",
        "mode": ("check-config" if args.check_config else
                 "verify-only" if args.verify_only else "builder-loop"),
        "architectures_registered": len(inventory["architectures"]),
        "verification": [],
        "attempts": [],
        "result": "NOT_VERIFIED",
        "note": ("Passing this gate is not proof of external banking "
                 "authorization, real-money settlement, production "
                 "health, or deployment."),
    }

    if args.check_config:
        print("GMM ENFORCEMENT CONFIG: OK "
              f"({len(inventory['architectures'])} architectures, "
              f"{len(policy['verification_commands'])} verification "
              "commands, builder configured, no deploy/publish action)")
        report["result"] = "CONFIG_OK"
        write_report(report)
        return 0

    timeout = policy.get("command_timeout_seconds", 900)

    if args.verify_only:
        checks = list(policy["verification_commands"])
        if args.pipeline:
            checks += list(policy.get("pipeline_verification_commands", []))
        if run_checks(checks, timeout, report):
            print("\nGMM RESULT: CONFIGURED CHECKS PASSED")
            print(report["note"])
            report["result"] = "CHECKS_PASSED"
            write_report(report)
            return 0
        print("\nGMM RESULT: NOT VERIFIED — DO NOT MARK COMPLETE")
        write_report(report)
        return 1

    task = os.environ.get("GMM_TASK", "").strip()
    if not task:
        raise RuntimeError("Set GMM_TASK to the assigned implementation task.")
    builder = policy["builder_command"]
    override = os.environ.get("GMM_BUILDER_COMMAND_JSON", "").strip()
    if override:
        builder = validate_command(json.loads(override),
                                   "GMM_BUILDER_COMMAND_JSON")
    if not (shutil.which(builder[0]) or Path(builder[0]).is_file()
            or (ROOT / builder[0]).is_file()):
        raise RuntimeError(f"Builder executable not found: {builder[0]}")

    max_attempts = policy.get("max_attempts", MAX_ATTEMPTS_CAP)
    baseline = tree_snapshot()
    failures = []
    for attempt in range(1, max_attempts + 1):
        print(f"\n===== GMM ATTEMPT {attempt}/{max_attempts} =====")
        prompt = make_prompt(task, instructions, inventory,
                             "\n".join(failures))
        build = run(builder, input_text=prompt,
                    env=builder_environment(policy), timeout=timeout)
        print(build.stdout)
        if build.stderr:
            print(build.stderr, file=sys.stderr)
        report["attempts"].append({
            "attempt": attempt, "builder_exit_code": build.returncode})
        if build.returncode:
            failures.append(f"Builder exited with code {build.returncode}.")
            continue
        if not run_checks(policy["verification_commands"], timeout, report):
            failures.append("Configured verification failed; see commands "
                            "with nonzero exit codes above.")
            continue
        if (tree_snapshot() == baseline
                and not policy.get("allow_no_changes", False)):
            failures.append(
                "No working-tree changes detected; refusing completion.")
            continue
        report["changed_files"] = changed_files()
        report["result"] = "CHECKS_PASSED"
        write_report(report)
        print("\nGMM RESULT: CONFIGURED CHECKS PASSED")
        print(report["note"])
        print("Changed files:")
        for name in report["changed_files"]:
            print("-", name)
        return 0

    print("\nGMM RESULT: NOT VERIFIED — DO NOT MARK COMPLETE")
    for item in failures:
        print("-", item)
    report["failures"] = failures
    write_report(report)
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # fail closed, never pass on error
        print(f"GMM ENFORCEMENT BLOCKED: {exc}", file=sys.stderr)
        sys.exit(1)
