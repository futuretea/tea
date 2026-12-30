# Entropy Audit & Leverage-Ranked Remediation Workflow

Use this read-only audit-then-plan workflow when converting `tea-guard report` entropy signals into focused cleanup tasks. Separate structural cleanup from feature edits.

## Phase 1: Capture Deterministic Evidence (Read-Only)

Run the offline entropy radar and active rule inventory without executing external plugins:

```bash
tea-guard report --format json --exclude-tests -o /tmp/tea-guard-report.json
tea-guard rules --format agent
```

Inspect all signal categories in the JSON output:
- **Churn & instability**: `fix_streak_alerts`, `revert_hotspots`, `hotspots` (`touches * loc`), `large_file_growth`.
- **Structural decay**: `clones` (AST structural duplicates across files/functions), `dependency_summary.dir_cycles`, `orphan_files`, `structure_summary.suspect_bucket_dirs`.
- **Boundary & sync drift**: `primitive_bypasses`, `cross_domain_fixes`, `hidden_co_changes`.
- **Gate & debt hygiene**: `zombie_rules`, `stale_ignores`, `stale_overrides`, `baseline_summary`, `todo_summary`.

## Phase 2: Rank by Leverage (`Impact ÷ Effort`)

Do **not** work top-to-bottom by raw counts. Group related signals into self-contained cleanup items and rank them by leverage:

| Priority Tier | High-Leverage Pattern | Typical Action |
|---|---|---|
| **P0 · Structural Multiplier** | `fix_streak_alerts` + `hotspots` + `dir_cycles`, or `clones` inside hot files | Break the cycle or extract one shared helper/primitive; eliminates repeated bug fixes across multiple files. |
| **P1 · Missing Contract** | `primitive_bypasses` (existing wrapper bypassed by 1-2 files), `hidden_co_changes` (>= 70% confidence) | Route callers through the wrapper and lock with `primitives` or `co_change` + `tea-guard test` fixtures. |
| **P2 · Dead Weight & Stale Gates** | `orphan_files`, `zombie_rules`, `stale_ignores`, `stale_overrides`, resolved baseline entries | Delete unreachable code, remove obsolete ignores/overrides, run `tea-guard check --prune-baseline`. |
| **P3 · Cosmetic / Low Churn** | Stable large legacy files with 0 recent touches and 0 defects | Defer; let `--diff` growth ratchets cap future sprawl instead of churning working code. |

## Phase 3: Write Scoped, Mechanically Verifiable Plans

For each selected cleanup item, record:
1. **Evidence**: exact `file:line`, clone hash, or commit streak from `tea-guard report`.
2. **Scope boundary**: exact files allowed to change (no drive-by refactors).
3. **Target invariant**: whether a new rule (`primitives`, `co_change`, `clones`, `graph`) should lock the fix permanently.
4. **Verification commands**:
   - `tea-guard check --all --format agent` (and `--no-inline-ignores` when auditing suppression debt)
   - `tea-guard test --format agent` (when adding/tightening rules)
   - Native language test/typecheck suite (`cargo test`, `tsc`, `go test`, `pytest`, etc.)
