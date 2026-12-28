---
name: write-plan
description: Use when editing 3+ files, changing contracts, or facing ambiguous scope. Drafts a concise one-page implementation plan before coding.
---

# Write Plan

Align on scope, trade-offs, and verification **before** editing code so implementation stays minimal and predictable.

## When to Use

- Changes touching 3+ files or crossing module boundaries
- Changes to public APIs, schemas, configs, auth, or state transitions
- Multiple viable designs or unclear acceptance criteria

Skip for small, obvious, single-spot edits.

## Workflow

1. **Read before designing**
   - Inspect relevant files, types, call sites, and tests; test assumptions that would invalidate the plan before expanding detail. Never invent paths, symbols, or behavior.
2. **Define scope, boundaries, and open decisions**
   - State **Goals** and **Non-Goals**, separating external boundaries (goals, contracts, safety baselines) from revisable self-selected choices. Keep scope anchored to the confirmed goal (do not turn localized evidence into broad governance), and ask whether skipping, doing less, deferring, or switching beats building—counting cost shifted to callers or ops.
   - Replace internal-only code directly; ask before changing public APIs, user entrypoints, or persistent fields without a documented compatibility policy.
   - Surface value trade-offs with concrete options and a minimal, reversible default; stop probing once the decision is clear.
3. **Slice into verifiable steps**
   - For nontrivial state machines, cross-entity invariants, or concurrent writes, challenge whether the model can be simplified first before adding locks, retries, or compensation state.
   - Prefer boundary parsing, narrow types, or one safe entrypoint over scattered inner checks. If plan rework piles up patches, backtrack—cut self-selected commitments, switch approaches, or trace complexity to requirements and propose low-cost scope cuts.
   - Order slices to build/test incrementally; prefer minimal edits and existing abstractions over speculative refactors.
4. **Specify deterministic verification**
   - List exact build/lint/test commands and required runtime checks. Test properties at boundaries, cover allowed and rejected state transitions, and isolate competing conditions.

## Output Template

```markdown
# Plan: <short title>

## 1. Goal and Non-Goals
- **Goal**: Problem solved and acceptance criteria.
- **Non-Goals**: Related items left untouched.

## 2. Current State and Affected Scope
- Verified behavior (`path:line` evidence)
- Files to change/add and responsibility

## 3. Design and Trade-offs
- Chosen approach (data/control flow)
- Key trade-off: why A over B (omit if obvious)
- Decisions needed from human (if any)

## 4. Implementation Steps
1. [Step 1] Edit summary -> verification check
2. [Step 2] Edit summary -> verification check

## 5. Verification Plan
- Automated gates: `<build / lint / test commands>`
- Tests: key scenarios and edge cases
- Manual / runtime check (if applicable)

## 6. Risks and Rollback
- Main risks and mitigation (or "Low risk; revert commit")
```

## Quality Bar

- **Grounded in code**: Cite `path:line` for existing behavior.
- **One page max**: Dense and actionable; no filler.
- **Pause on open decisions**: Stop for human sign-off on scope or external contracts before coding.
