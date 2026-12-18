---
name: feature-ready
description: Use when preparing a branch for PR, QA, or release. Runs a mandatory independent readiness check covering diff hygiene, gates, risk surfaces, and a PR summary.
---

# Feature Ready

Perform an independent, honest readiness check before opening a PR, handing off to QA, or merging.

## Independence Rule (Mandatory)

- **Producer != Reviewer**: Run `feature-ready` in a **fresh session or independent read-only sub-agent (`code-reviewer`)**, never the authoring context. If already that reviewer, finish directly (no nested reviewer).
- **Fail closed on missing coverage**: If independent execution is unavailable, or runtime/model policy refuses/skips vulnerability judgment on security-touching code, set the verdict to `Not Ready` (never `Ready` or `Ready with Caveats`) and list the gap under Blockers.

## Checklist

### 1. Diff Hygiene and Scope
- Run `git status` and `git diff --stat` (or `git diff <base>...HEAD` when comparing against a base branch).
- Confirm there are no:
  - Unrelated formatting diffs or drive-by refactors
  - Leftover debug logs, commented-out dead code, or untracked scratch files
  - Secrets, tokens, machine-specific absolute paths, or sensitive fixture data

### 2. Deterministic Gates and Runtime Check
- Run the repository's build, test, and lint commands directly—do not report "should pass" from memory.
- Record each command and its actual result. If a gate cannot run locally due to environment limits, mark it `Not Run` with the exact reason.
- If a repo-wide gate fails due to unrelated pre-existing debt, separate current-branch regressions from baseline failures—do not silently expand scope or skip the check.
- For changes with a runtime surface, verify observable behavior directly; for docs-, types-, or tests-only changes, mark runtime check `N/A` with a one-line reason.

### 3. Risk Surface Check
Verify whether the change touches any of the following, and note the safeguard if so:
- Public APIs, exported types, serialized formats, config keys, or documented repo commands/paths in `AGENTS.md` (compatibility & doc sync)
- Persistent storage / schema migrations (migration & executable rollback path)
- Authentication, authorization, or sensitive data handling
- Shared utilities or cross-module primitives (call-site audit)

### 4. Independent Review Status
- Confirm this `feature-ready` check ran independently; for medium/high-risk or multi-file changes, also verify the caller-supplied independent `review-code` verdict and findings:
  - All `P0` blockers resolved
  - Any deferred `P1` items explicitly documented with rationale
  - Missing independent execution, required review evidence, policy-skipped security judgment, or a `Blocked (...)` `review-code` verdict requires `Not Ready` (never `Ready` or `Ready with Caveats`)

### 5. Verdict and PR Summary Draft

```markdown
## Readiness Verdict: <Ready | Ready with Caveats | Not Ready>

### 1. Verification Gates
- Build: <Pass / Fail / Not Run> (`<command>`)
- Test: <Pass / Fail / Not Run> (`<command>` — summary)
- Lint: <Pass / Fail / Not Run> (`<command>`)
- Runtime: <Pass / Fail / Not Run / N/A> (`<observation or skip reason>`)

### 2. Blockers and Caveats
- Blockers (required if Not Ready): ...
- Known limitations / unverified scope: ...

### 3. PR Summary Draft
**Why**: One sentence on the problem or goal.
**What changed**:
- ...
**How it was verified**:
- ...
**Compatibility / Rollback**: ...
```
