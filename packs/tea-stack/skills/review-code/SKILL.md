---
name: review-code
description: Use when reviewing a diff, PR, or critical change. Performs a mandatory independent, evidence-based P0/P1/P2 code review.
---

# Review Code

Inspect changes independently to catch real defects without nitpicking.

## Independence Rule (Mandatory)

- **Producer != Reviewer**: Formal verdicts require a **fresh session or independent read-only sub-agent (`code-reviewer`)**, never the authoring context (in-context advice never counts as `Pass`). Already that reviewer? Finish directly.
- **Fail closed**: Never return `Pass` or `Pass with Notes` without independent review (`Blocked (No Independent Review)`) or when policy skips security judgment (`Blocked (Security Review Unavailable)`).
- Base findings on `git diff`, full affected files, callers, and test output—never author summaries.

## Review Dimensions (Priority Order)

1. **Correctness & Edge Cases**: Logic bugs, null/zero bounds, off-by-one, swallowed errors, inconsistent state.
2. **Contracts & Compatibility**: Broken callers, schema/serialization drift, error semantics, bypassed boundary primitives, stale `AGENTS.md`/`CLAUDE.md`.
3. **Security & Data Integrity**: Auth/permission gaps, injection, secret/PII leaks, races, partial writes.
4. **Scope & Restraint**: Unrelated edits, speculative abstractions, complexity shifted to callers/ops, or choices justified only by derived tests/comments (check skipping, deferring, or switching).
5. **Verification Quality**: Missing critical/edge tests or weakened assertions (dropping tests newly added solely for a cut self-selected choice is valid; existing tests stay protected).

## Severity Rubric

- **P0 (Blocker)**: Confirmed wrong behavior, data loss/corruption, security flaw, or broken public contract.
- **P1 (Significant)**: Likely edge-case failure, perf regression, missing critical tests, or severe maintainability hazard.
- **P2 (Optional)**: Clarity, minor cleanup, or doc/comment counterexamples outside the realistic threat model (excluding primitive bypasses or contract breaks).

## Evidence Discipline

- **No evidence, no severity**: Every `P0`/`P1` needs `path:line`, trigger path, impact, and an external/contractual or real-bug basis—never cite unconfirmed self-selected choices or derived tests to force mechanisms. For self-selected complexity debt, allow cutting commitments or switching approaches (total cost counted), not patch-only fixes.
- **Verify before dismissing**: Check callers first; never dismiss solely for matching comments, a plan, derived tests, or fail-closed defaults lacking recovery.
- **Horizontal before vertical**: Trace callers, tests, scripts, and configs first. Deep-dive deps or run one non-mutating repro (outside repo, cleaned up) only when a realistic path decides `P0`/`P1`; cap at 2 passes, list unproven risks under *Unverified Scope / Assumptions*, and never downgrade security gaps.
- **Respect scope**: Skip style nits on untouched code; label adjacent bugs *Out-of-scope pre-existing*.

## Output Format

```markdown
## Review Verdict: <Pass | Pass with Notes | Request Changes | Blocked (No Independent Review | Security Review Unavailable)>

Scope reviewed: <branch / commit range / files>

### P0 (Blockers)
- **[P0-1] <Title>** (`path:line`) — **Issue**: ... | **Impact**: ... | **Fix**: ...

### P1 (Should Address)
- ...

### P2 (Optional)
- ...

### Unverified Scope / Assumptions
- Unrun checks, skipped security surfaces, or hypotheses (or "None").
```

If there are no `P0`/`P1` findings, say so plainly—never invent issues.
