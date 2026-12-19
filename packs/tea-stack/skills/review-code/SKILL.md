---
name: review-code
description: Use when reviewing a diff, PR, or critical change. Independent P0/P1/P2 review.
---

# Review Code

## Independence Rule (Mandatory)

- **Independence**: Only a fresh session or independent read-only `code-reviewer` may issue a verdict. Authors cannot pass themselves. No nested reviews.
- **Fail closed**: Never return `Pass` or `Pass with Notes` without independent review (`Blocked (No Independent Review)`) or when policy skips security judgment (`Blocked (Security Review Unavailable)`).
- Use the diff, full files, callers and test output, never author summaries.

## Review Priorities

1. **Correctness & Edge Cases**: Logic bugs, null/zero bounds, off-by-one, swallowed errors, inconsistent state.
2. **Contracts & Compatibility**: Broken callers, schema/serialization drift, error semantics, bypassed boundary primitives, stale `AGENTS.md`/`CLAUDE.md`.
3. **Security & Data Integrity**: Auth/permission gaps, injection, secret/PII leaks, races, partial writes.
4. **Scope & Restraint**: Unrelated edits, speculative abstractions, complexity shifted to callers/ops, or choices justified only by derived tests/comments (check skipping, deferring, or switching).
5. **Verification Quality**: Check missing cases, weakened assertions, causes and side effects. Would a missing guard or false rejection pass? Keep existing tests. Drop new tests only for discarded choices.

Try the smallest counterexample first. Only if a critical assertion remains in doubt, consider targeted mutation testing in a trusted, authorized, isolated job. Look for a matching mutation guide in installed skills or use project tools. In read-only mode, reuse only verified results for the same revision and scope, or note the gap under *Unverified Scope / Assumptions*. Check survivors against the contract.

## Severity Rubric

- **P0 (Blocker)**: Confirmed wrong behavior, data loss/corruption, security flaw, or broken public contract.
- **P1 (Significant)**: Likely edge-case failure, perf regression, missing critical tests, or severe maintainability hazard.
- **P2 (Optional)**: Clarity, minor cleanup, or doc/comment counterexamples outside the realistic threat model (excluding primitive bypasses or contract breaks).

## Evidence Discipline

- **No evidence, no severity**: Require `path:line`, trigger, impact and a requirement, contract or real bug for P0/P1. Self-selected designs and derived tests cannot justify themselves. Compare total costs of removal or switching.
- **Before dismissing**: Check callers. Comments, plans, derived tests or fail-closed defaults without recovery cannot justify dismissal alone.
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

State if no P0/P1 findings.
