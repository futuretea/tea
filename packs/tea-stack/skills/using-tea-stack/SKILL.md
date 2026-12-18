---
name: using-tea-stack
description: Use when starting a coding session or choosing a workflow step. Routes tasks to the minimal tea-stack skill proportional to risk and enforces the 5 core production guardrails.
---

# Using tea-stack

Keep workflow overhead proportional to risk: move fast on clear small edits, and apply structure only where mistakes are expensive.

## Skill Routing

| Situation | Use Skill |
|---|---|
| Multi-file edit (3+ files), public API/schema change, or ambiguous design | `write-plan` |
| Bug, flaky behavior, or failing test | `debug` |
| Reviewing a diff/PR or auditing changes (must run in a fresh session or `code-reviewer` sub-agent) | `review-code` |
| Final readiness check before PR/QA/merge (must run in a fresh session or `code-reviewer` sub-agent) | `feature-ready` |

Skip heavy ceremony for small, obvious, single-spot edits: read the code, make the minimal change, run relevant checks, and report concisely.

## Five Non-Negotiable Guardrails

1. **Minimal scope**: Fix only what the task requires. Report out-of-scope pre-existing issues instead of silently editing them.
2. **Real verification**: Run applicable build/test/lint commands. Never weaken assertions, skip tests, or swallow errors to make checks pass.
3. **Facts over guesses**: Cite `path:line` or command output for claims; label unverified points as assumptions.
4. **Mandatory independent review**: `review-code` and `feature-ready` must run in a fresh session or independent sub-agent; same-context self-review cannot issue `Pass` or `Ready`.
5. **Human owns irreversible & contract decisions**: Ask before irreversible operations, public API breaks, schema changes, or unauthorized `git commit`/`git push`.
