---
name: tea-guard
description: Use tea-guard for static architecture, OpenAPI/SQL/JVM contracts and repository entropy checks (check, rules, report, init, test, trust). Review changed code for reinvented helpers against repo wrappers, stdlib, and declared dependencies, and review regression coverage of changed Go or TypeScript decisions with optional mutation testing.
---

# tea-guard Agent Skill

Guide AI coding agents to run, configure, and maintain `tea-guard` — a single-binary, zero-runtime, pure-static repository entropy and contract gate across TypeScript/JavaScript, Go, Python, Rust, Java, Kotlin, Scala, Swift, PHP, Ruby, C#, C/C++, and Lua.

## Review a change for regression coverage

Try a direct counterexample first. When a critical boundary or branch still lacks a convincing test, use the matching guide in this installed skill. These scripts run independently of the CLI. Skip CLI setup for this workflow.

- [Go module](references/go-mutation.md) uses Go tests for the sampled packages or the whole module.
- [TypeScript with Vitest](references/ts-mutation.md) uses the root Vitest suite.

Set `GUARD_SKILL` to the absolute directory containing **this** SKILL.md and `BASE` to the reviewed diff's ancestor. Read the guide before installing anything. Use only a trusted installation outside the target. Prepare dependencies on demand in an authorized, isolated job. Keep the checkout clean. For read-only work, reuse only verified evidence. If prerequisites are missing, report the limitation and continue with direct checks.

Start with four points. Check the actual sample and both controls. A survivor is a lead. Demonstrate the missing assertion with a concrete input, and reproduce any product defect on unmodified code. Static checks never run these scripts. An empty plugin warning list cannot establish a successful run.

## Review changed code for reinvented helpers

When reviewing a diff or preparing a change for delivery, inspect newly added or substantially expanded non-test helper/utility functions using the [Reuse review guide](references/reuse-review.md) (pure inspection, zero extra runtime dependencies; runs independently of the CLI, so skip CLI setup if reviewing without `tea-guard`).

Check candidates in strict order: repository internal wrappers / `primitives` (plus `tea-guard report` `BYPASS` signals when `tea-guard` is already available) -> language stdlib verified against the repo's configured version -> direct runtime dependencies declared in the target package manifest (excluding dev/test-only and indirect/transitive entries). Do not suggest adding a new dependency for simple, self-contained helpers; reserve uninstalled-library recommendations for high-risk domains (crypto/JWT, timezone/DST date math, complex parsers, sanitization) and wait for user approval. Verify every suggested API against repo version/manifests, and never execute target-code-running linters/compilers on untrusted checkouts, silently install packages, or run untrusted tools.

## Core Rules for the static CLI

1. **Prefer `--format agent` and default incremental diff mode**: Run `tea-guard check --format agent` during development (automatically checks changes against `HEAD` in Git repositories and emits compact `why`/`hint` guidance). Use `--staged` for pre-commit index checks, `--diff <base>...` (or `<base>...HEAD`) for branch/PR merge-base checks, `--scope <PATH|GLOB>` (repeatable) to filter diagnostics while keeping full-repository graph context, `--files <PATH>...` for fast file-local edit-loop checks (`size`, `pattern`, `docs`; JSON emits `complete: false` with `skipped_engines`; always run full `check` before finishing), `--all` for full-repository audits, `--no-inline-ignores` to audit inline-suppressed debt in memory without modifying files, `--fail-on error|warn|none` / `--warning-exit-code <3-255>` / `-o <path>` for CI gates, `tea-guard rules --format agent` (or `--explain <rule_id>`) to inspect effective and locked rules, and `--format github` or `--format sarif` for CI integration.
2. **Never trust external plugins without explicit user approval**: Never run `tea-guard trust` or pass `--trust-plugins` on your own. When `plugin/untrusted` fires, show the user each plugin's `id`, `argv`, `cwd`, and `protocol` from `tea-guard.yaml` and wait for approval. In CI, recommend pinned digests (`--trust-plugin <id>=<sha256>` or `TEA_GUARD_TRUSTED_PLUGINS`) instead of `--trust-plugins`.
3. **Never bypass gates to turn CI green**: Do not add `tea-guard:ignore`, add rules to `disable`, relax numeric thresholds, edit `locked` parent configs, or run `tea-guard check --write-baseline` to hide newly introduced violations. Fix the root cause using the diagnostic `hint` first; only add an inline ignore (`tea-guard:ignore <rule_id> -- <reason>`) or refresh an external baseline for genuine legacy debt after explaining the trade-off and getting user approval. When cleaning up fixed baseline entries, prefer `tea-guard check --prune-baseline` (strictly shrink-only, never adds new violations, preserves `reason`/`owner`). Security, governance, and strict-bytecode rules (`plugin/untrusted`, `meta/invalid-ignore`, `meta/locked-*`, `meta/baseline-duplicate`, `meta/baseline-metadata`, `error`-level `meta/baseline-stale`, `meta/empty-rule-match`, `meta/stale-ignore`, and `meta/stale-override`, and strict-bytecode `class/missing-bytecode`, `class/stale-bytecode`, `class/invalid-classfile`) can never be suppressed.
4. **Respect exit codes strictly**:
   - `0`: Check passed (or `--fail-on none` with no unsuppressible security/governance errors), or `rules` / `report` / `init` / `trust` / `test` succeeded.
   - `1`: Failing diagnostics per `--fail-on` (default `error`), any unsuppressible security/governance/strict-bytecode error (even under `--fail-on none`, e.g. `plugin/untrusted`, `meta/invalid-ignore`, `meta/locked-*`, `meta/baseline-*`), or failing `tea-guard test` fixtures. Fix the code, rule, or obtain plugin approval.
   - `2`: Configuration/baseline/inheritance error, violated `locked` policy, unstaged config drift in `--staged`, invalid glob/regex/query/`--diff` ref/`--warning-exit-code`, missing fixtures dir or unmatched `--rule`/`--explain`, existing `tea-guard.yaml` without `--force`, `--open` with non-HTML format, escaping `cwd`/path, plugin timeout, or broken plugin protocol (`--format json` emits a structured JSON error envelope). Fix configuration or environment first — never treat exit `2` as an ordinary lint failure.
   - `3–255`: Custom warning-only exit code when `--warning-exit-code <N>` is passed and no failing error occurred.
5. **Keep `tea-guard` in its lane**: `tea-guard` enforces pure-static repository boundaries, size ratchets, static OpenAPI/SQL/JVM `.class` bytecode contracts, and governance invariants. Keep native type checkers, compilers (including Maven/Gradle builds that produce `.class` outputs for the `class` engine), dependency-tree resolvers, and runtime tests (`tsc`, `golangci-lint`, `ruff`, `clippy`) running alongside it.

## Workflows

### 1. Detect Installation & Quick Run

1. Check for an existing binary locally without hitting the network: `command -v tea-guard` or `test -x node_modules/.bin/tea-guard` (invoke via `./node_modules/.bin/tea-guard` or the project's package manager such as `pnpm exec tea-guard` only after confirming it is installed).
2. If not installed, stop and offer official installation options instead of downloading unverified scripts:
   - npm / pnpm (prebuilt native binaries, zero `postinstall`): `npx @futuretea/tea-guard check --format agent` or `pnpm add -D @futuretea/tea-guard`
   - GitHub Releases (offline / non-Node environments): download the platform archive and verify `SHA256SUMS.txt` from `https://github.com/futuretea/tea-guard/releases`
   - Cargo: `cargo install --git https://github.com/futuretea/tea-guard`
3. Run zero-config checks immediately even without `tea-guard.yaml`:
   ```bash
   tea-guard check --format agent
   tea-guard report --format agent
   ```

### 2. Initialize & Configure `tea-guard.yaml`

1. Generate a starter config tailored to the repository (auto-detects languages, tests, docs, SQL migrations & dialect, and OpenAPI 3.x specs):
   ```bash
   tea-guard init
   ```
   Use `--minimal` for a minimal static template. Never pass `--force` to overwrite an existing `tea-guard.yaml` without user confirmation.
2. Add only deterministic, low-false-positive invariants (read the bundled offline [Configuration reference](references/configuration.md) or run `tea-guard --help` for exact `deny_unknown_fields` keys, defaults, and minimal YAML examples):
   - **Top-level defaults & scope**: `version: 1`, `extends_defaults`, `disable`, and global `exclude`.
   - **Architecture boundaries**: `graph` (`layer_stacks`, `isolate`, `no_cycles` with optional `ignore_type_only`, `forbid_imports`, `no_relative_parent`, `no_unreachable`) and single-entry `primitives`. Remember single `*` does not cross `/` (use `src/features/*/**` for sibling domain isolation).
   - **Structure, docs & sync**: `structure` (directory caps/depth/tombstones, `frozen_paths`, opt-in monorepo `workspace_deps`, and opt-in offline `package_hardening` for pnpm hardening & exotic JS/Cargo deps), `docs` (broken backticked repo paths, Markdown links/images + local-path leak checks, opt-in `check_unrendered_bold`, and cross-artifact `coverage` symbol contracts), `co_change`, and `sync` (`mirrors` & `key_parity`).
   - **Static contracts & JVM bytecode**: `openapi` (OpenAPI 3.0/3.1 JSON/YAML contracts), `sql` (start with `preset: safe` or dialect-aware `preset: recommended` and override individual flags as needed), and `class` (pure-Rust JVM `.class` bytecode rules over auto-discovered Maven/Gradle output dirs or explicit `classes_dirs`; warns/skips locally when `.class` files are missing or stale, escalates to unsuppressible `error` in CI, `require_bytecode: true`, or `governance.on_empty_rule: error`).
   - **Size, clones, patterns, radar, languages & plugins**: `size` (`exclude_tests`, optional `warn_*` dual thresholds, per-path `overrides`, and `asset_budgets`), opt-in `clones` (cross-language AST structural clone gate with `diff_new_only`), `pattern` (opt-in `presets: ["no-bare-todo"]`, plus `rules` using `regex`/`all_of`/`unless_matching`/`within: function` with `mask_comments_and_strings: true` and `multiline: true`, or Tree-sitter `query` + `language`), `radar` (tune `report` windows/thresholds including `top_clones`, `orphan_exclude`, `bypass_ignore`), `languages`, and opt-in `plugins` (never auto-trusted). Fix one-off reinvented helpers directly in code; promote only recurring wrapper bypasses or narrow, high-fingerprint anti-patterns into `primitives`, `clones`, or `pattern` rules backed by `tea-guard test`.
   - **Team governance**:
     - `baseline`: external YAML baseline for comment-less artifacts (JSON OpenAPI, immutable SQL migrations) with `fail_on_stale: true` and optional `require_reason`/`require_owner`; clean up resolved entries safely via `tea-guard check --prune-baseline`.
     - `governance.on_empty_rule` / `on_stale_ignore` / `on_stale_override` (`warn | error`): catch dead globs matching 0 repository files and unused inline ignores or relaxed overrides in `--all` checks.
     - `extends` + `locked`: repository-confined config inheritance (optional `sha256` pinning) and tamper-resistant locked rules (`forbid_inline_ignore`, `forbid_baseline`, `forbid_global_exclude`).
3. Verify new rules before finishing:
   - Run `tea-guard check --all --format agent` on a clean `HEAD` to verify 0 false positives.
   - Add `pass/` and `fail/` fixtures under `.tea-guard/tests/<rule_id>/` (or `governance.fixtures_dir`) and run `tea-guard test --format agent` (pure-static, never runs plugins; add `--rule <RULE_ID>` to focus on specific rules and `--scan-repo` / `--sample-limit <N>` to preview existing repository matches before enabling) to prove rules actually fire and stay quiet on clean code.

### 3. Daily Gate & Read-Only Entropy Report

1. During tight edit loops, you can run `tea-guard check --files <paths...> --format agent` for fast file-local checks (`size`, `pattern`, `docs`); before delivery, always run full `tea-guard check --format agent` (or `--diff <base>...` / `--scope <PATH|GLOB>` / `--config <PATH>` / `--root <subdir>` as needed) and fix reported root causes until exit code `0`. Then review newly added non-test helpers in the diff via [references/reuse-review.md](references/reuse-review.md), leaving narrow stdlib idioms to any authorized native linter/modernizer workflow already configured in the repo (such as `gopls modernize`, `golangci-lint`, `clippy`, or `ruff`).
2. Periodically run read-only `tea-guard report --format agent` (add `--exclude-tests` or `--scope <PATH|GLOB>` as needed; use `--format json` for full per-directory rankings, or `--format html [-o <path>] [--open]` for a self-contained offline thermal architecture dashboard — `--open` requires `--format html` and never executes repo plugins) to review `ALERT radar/fix-streak`, `HOTSPOT`, `REVERT_HOTSPOT`, `CLONE`, `HIDDEN_CO_CHANGE`, `CROSS_DOMAIN_FIX`, `BYPASS`, `STRUCT_SUMMARY`/`STRUCT_BUCKET`/`STRUCT_NAMING`, `DEP_SUMMARY`/`DEP_DIR`/`DEP_CYCLE`, `TODO_SUMMARY`/`TODO_DIR`, `BASELINE`, `ORPHAN`, `ZOMBIE`, `STALE_IGNORE`, and `STALE_OVERRIDE` signals. Use [references/entropy-remediation.md](references/entropy-remediation.md) to convert findings into leverage-ranked cleanup plans, and [references/agent-hooks.md](references/agent-hooks.md) when configuring Claude Code / Cursor Stop hooks or `--staged` pre-commit hooks.

## Anti-Patterns

| Anti-Pattern | What to Do Instead |
|---|---|
| Running `tea-guard trust` or `--trust-plugins` automatically after `plugin/untrusted` | Show the plugin `id`/`argv`/`cwd`/`protocol` to the user and wait for explicit approval |
| Running `--write-baseline` or adding `tea-guard:ignore` to silence new violations | Fix the root cause per diagnostic `hint`; only baseline/ignore legacy debt with user confirmation |
| Writing `isolate.pattern: "src/features/*"` (misses nested files) | Use `"src/features/*/**"` because `*` does not cross `/` |
| Treating exit code `2` (config/lock/baseline error) as an ignorable warning | Repair the invalid config/baseline or escalate to the user before continuing |
| Shipping custom rules without negative-proof verification | Add `pass/` + `fail/` fixtures and run `tea-guard test --format agent` |
| Writing broad regex rules to catch open-ended hand-rolled utilities | Keep semantic reuse checks in diff review (`references/reuse-review.md`); only encode narrow fingerprints or `primitives` in `tea-guard.yaml` |
| Suggesting unverified library APIs or adding new dependencies for trivial helpers | Verify repo language version and manifests first; prefer internal wrappers, stdlib, and direct runtime dependencies already declared in the manifest |
