---
name: tea-self-improve
description: Run bounded, isolated recursive self-improvement loops on the @futuretea/tea repository (host-driven or autonomous background mode) with mechanical anti-Goodhart gates, real PTY TUI evaluation, and independent read-only review.
---

# `@futuretea/tea` Recursive Self-Improvement Runbook

Use this skill to run safe, bounded recursive improvement batches on `@futuretea/tea` without polluting the main working tree or `main` branch. All mechanical guardrails live in `scripts/self-improve/cli.mjs`; do not bypass them.

## Hard Invariants

- Never edit the main repository checkout during an evolution run; all candidate edits happen ONLY inside the isolated `worktreeDir` returned by `prepare`.
- Never merge into `main`, run `git push`, create tags, or edit `.gitignore`, `scripts/**`, `.agents/**`, or loosen `tests/**` / `tea-guard.yaml`.
- Do not invent new slash commands, tools, CLI subcommands, or config options in autonomous rounds; log them via `cli.mjs proposal`.
- Never self-approve a round: every `promote` or `quarantine` settlement requires an independent read-only review JSON bound to the exact `diffHash` from `verify-round`.

## Mode 1: Host-Driven Loop (Default — uses current coding agent quota)

1. **Prepare isolated evolution baseline** (default runs full 6-scenario Tier-2; pass `--offline-eval` to run zero-credential offline `S-TUI-01` only):
   ```bash
   node scripts/self-improve/cli.mjs prepare --base-ref HEAD --json
   ```
   Capture `runId`, `worktreeDir`, `evolutionBranch`, `baselineFrames`, and `teaGuardWarns`.

2. **Repeat for up to `maxRounds` (default 6) or until `maxStall` (default 2) consecutive non-promoted rounds**:
   - **Discover (highest signal first)**:
     1. Failing baseline Tier-2 scenario (`eval:<scenarioId>`).
     2. Active `tea-guard` warning (`guard:<rule_id>:<file>`).
     3. Concrete visual/UX defect observed in `baselineFrames` (check `src/extensions/tui/REVIEW.md`) or verified bug in core modules.
     - Skip fingerprints that failed twice. If an idea adds a new user-facing feature/command/tool, record it instead of coding:
       ```bash
       node scripts/self-improve/cli.mjs proposal --fingerprint "<fp>" --title "<title>" --detail "<detail>" --json
       ```
   - **Implement inside `worktreeDir`**: fix the root cause cleanly (`<= 12` files, `<= 600` `src/**` churn lines) and add deterministic regression tests.
   - **Verify mechanically** (runs `diff-policy`, `CI=1 node scripts/verify-release.mjs`, and Tier-2 non-regression; writes `diffHash` receipt):
     ```bash
     node scripts/self-improve/cli.mjs verify-round --run <runId> --round <N> --fingerprint "<fp>" --json
     ```
     - If `stage === "tier1"`, allow at most 1 targeted fix attempt and re-run `verify-round`.
     - If still failing (or `hard_reject`), settle as rejected:
       ```bash
       node scripts/self-improve/cli.mjs settle-round --run <runId> --round <N> --outcome reject --fingerprint "<fp>" --summary "<reason>" --json
       ```
   - **Independent read-only review** (strictly `producer != reviewer`, findings-only):
     - Delegate a separate read-only reviewer agent using `REVIEW.md` (plus `src/extensions/tui/REVIEW.md` if TUI files changed) to emit JSON:
       `{"verdict":"pass"|"fail","diffHash":"<diffHash>","redlineDrift":false,"findings":[...]}`
       and save it to `.project/self-improve/runs/<runId>/reviews/r<N>.json`.
     - If your host lacks read-only subagent delegation, run the built-in isolated read-only reviewer:
       ```bash
       node scripts/self-improve/cli.mjs review-round --run <runId> --round <N> --json
       ```
     - If review fails with P0/P1, allow at most 1 fix cycle (`verify-round` + full re-review).
   - **Settle round** (fail-closed; `diff-policy` redlines or `redlineDrift: true` are automatically forced to a quarantine branch):
     ```bash
     node scripts/self-improve/cli.mjs settle-round --run <runId> --round <N> --outcome promote --fingerprint "<fp>" --review-json .project/self-improve/runs/<runId>/reviews/r<N>.json --summary "<concise summary>" --json
     ```

3. **Finish & hand off to human**:
   ```bash
   node scripts/self-improve/cli.mjs finish --run <runId> --reason completed --json
   ```

## Mode 2: Autonomous Background Mode (uses `~/.tea` model credentials)

```bash
node scripts/self-improve/cli.mjs run --max-rounds 6 --max-minutes 120 --max-stall 2 \
  [--model <provider/model>] [--eval-model <m>] [--worker-model <m>] [--reviewer-model <m>]
```

## Post-Run Human Review

Present the user with:
- `.project/self-improve/runs/<runId>/summary.md` (evolution branch log & diff commands)
- `.project/self-improve/pending-review.md` (quarantined redline branches ready to `git show` / `git cherry-pick`)
- `.project/self-improve/proposals.md` (parked feature ideas)
- Maintenance helpers: `node scripts/self-improve/cli.mjs status` and `node scripts/self-improve/cli.mjs clean`.
