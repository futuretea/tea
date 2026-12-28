---
name: debug
description: "Use when diagnosing bugs, flaky behavior, or failing tests. Runs a scientific loop: reproduce, hypothesize, isolate, and apply a minimal root-cause fix."
---

# Debug

Diagnose bugs, unexpected behavior, and failing tests systematically. **Never guess-and-patch blindly.**

## Workflow

### 1. Lock Down Symptoms and Minimal Reproduction
- Record the exact input/steps, expected behavior, and actual behavior (including full error messages or stack traces).
- Check the full affected scope—not just the first failing instance—so you can tell a single-object anomaly from a shared/global state bug.
- Build a minimal command or test reproducing the failure on unmodified code and confirming expected behavior independently (a slower integration repro still counts if it reliably separates causes).
- **Bind confidence to evidence**: When local fast repro is unavailable, form low/medium-confidence falsifiable hypotheses from read-only logs, code, and metrics to pick the sharpest experiment—but never claim a confirmed root cause or edit production code for a speculative fix before reproducing the failure or confirming the cause with a controlled experiment; if still blocked, report the missing trigger/environment and current hypotheses with confidence levels instead. Never run destructive experiments against production, live data, or external services.

### 2. Form Falsifiable Hypotheses
- Based on observations and code reading, list **2–3 plausible root causes** covering competing branches.
- Treat any user- or log-suggested root cause or preset fix as one candidate hypothesis to test—never as an assumed premise that skips rival branches.
- For each hypothesis, define the distinguishing test: what should we observe if it is true, and what evidence rules it out?

### 3. Isolate Variables and Gather Evidence
- Test one hypothesis at a time (inspect call chains, check actual runtime state, run targeted tests, or add temporary minimal probes).
- Keep track of ruled-out hypotheses and revert any probe or speculative edit from a disproved hypothesis—never leave "might help" leftovers in the diff.
- If two consecutive experiments contradict your mental model, pause and challenge base assumptions (wrong branch, stale build/cache, ignored config, wrong process).

### 4. Apply the Minimal Root-Cause Fix
- Fix the underlying cause rather than papering over the symptom with defensive checks.
- Check whether the same module contains sibling instances violating the same invariant; fix proven sibling defects in the same module without expanding into unrelated areas.
- Remove all temporary debug logs or probes.

### 5. Verify and Prevent Regressions
- Re-run the minimal reproduction from Step 1 to confirm the failure is gone.
- Add or update an automated test at the real caller boundary (not mocking internal collaborators or reaching into private steps) that fails before the fix and passes after.
- Run the relevant test suite and build/lint checks to verify no regressions.

## Handoff Format

```markdown
- **Symptom & Repro**: Exact reproduction command or trigger.
- **Root Cause**: Verified explanation (`path:line`) plus key ruled-out hypotheses.
- **Fix**: Concise summary of the minimal change.
- **Verification**: Reproduction result + automated test/build output summary.
```
