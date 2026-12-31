---
name: tea-lens
description: Symbol-first code intelligence (outline, inspect, impact, delta diagnostics, safe semantic rename) via the `lens` tool or `tea-lens` CLI. Use when exploring unfamiliar Go/TS/JS/Rust/Python/Java/Kotlin/Scala/Swift/PHP/Ruby/C#/C/C++/Lua code, checking cross-file callers/implementations, verifying edits with incremental diagnostics, or performing cross-file symbol renames.
---

# tea-lens: Agent-Native Code Intelligence

Use the native `lens` tool (when active in Go/TypeScript/JavaScript/Rust/Python/Java/Kotlin/Scala/Swift/PHP/Ruby/C#/C/C++/Lua workspaces) or the `tea-lens` / `tea lens` CLI for symbol-level navigation, blast-radius analysis, incremental diagnostics, and atomic semantic renames.

## When to Prefer `lens` / `tea-lens` Over `read` / `grep`

- **Structural overview**: `outline` returns a fast offline tree-sitter AST map (zero LSP startup) instead of reading large files top-to-bottom.
- **Single-shot symbol deep dive**: `inspect` returns definition location, signature, docs, bounded source snippet, implementations, and reference count in one call.
- **Blast radius before editing**: `impact` groups all references into `implementations`, `callers`, `tests`, `imports`, and `references`, cross-checked against whole-word `.gitignore`-aware scans.
- **Post-edit verification**: `check --delta` reports newly `introduced` and `resolved` diagnostics using drift-resistant fingerprints (immune to line shifts above existing errors).
- **Cross-file symbol refactoring**: `rename` defaults to dry-run preview with a deterministic `plan_hash`, refuses protected paths (`--forbid-glob`), and writes atomically only with `apply: true` / `--apply`.

## Symbol Addressing (`target`)

Address symbols by name rather than guessing line/column coordinates:

- `path/to/file.ts::SymbolName` — top-level symbol in a file
- `path/to/file.ts::Container.method` — method or member inside a class/struct/impl
- `path/to/file.ts:42::SymbolName` — disambiguate by line hint
- `path/to/file.ts::SymbolName#2` — disambiguate by 1-based occurrence index
- `SymbolName` — bare symbol (resolves automatically if unique across the workspace; returns candidates if ambiguous)

## Interpreting `confidence`

Every response reports semantic completeness explicitly:

- `exact`: L3 LSP completed and matched completeness cross-checks (safe for `rename --apply`).
- `partial`: Completeness scan found uncovered occurrences, hit scan caps, or an L3 sub-query degraded. Inspect warnings/samples before refactoring.
- `warming`: Background LSP server is still indexing or diagnostic convergence exceeded `--wait-ms` (`deferred: true`). Re-run shortly.
- `textual`: Pure offline L1 tree-sitter fallback (no L3 LSP backend installed for that language).

## Safe Two-Step Rename Workflow

1. Run `rename` in dry-run mode (`apply: false`) to inspect affected files, `confidence`, `blocked_paths`, and `plan_hash`.
2. Re-run with `apply: true` and `expected_plan_hash: "<plan_hash>"` so any concurrent disk drift is rejected atomically.
3. If `confidence != "exact"`, inspect uncovered occurrences and ask for confirmation before passing `force: true` with `expected_plan_hash`. Protected paths (`blocked_paths`) are never overridable by `force`.

## Quick CLI Reference

```bash
tea-lens outline src/ --exported --format agent
tea-lens inspect "src/auth.ts::AuthService.verify" --format agent
tea-lens impact "src/auth.ts::AuthService.verify" --format agent
tea-lens check src/auth.ts --delta --format agent
tea-lens check --workspace --fail-on-error
tea-lens rename "src/auth.ts::verify" verifyToken
tea-lens rename "src/auth.ts::verify" verifyToken --apply --plan-hash <hash>
tea-lens doctor
tea-lens daemon warm --language <go|ts|rust|python|java|kotlin|scala|swift|php|ruby|csharp|c|cpp|lua>
tea-lens daemon status | warm | reload | stop | logs | endpoint
# Trusted repositories only: opt in to workspace-local LSP/compiler bins (node_modules/.bin, .venv/bin, vendor/bin)
tea-lens --allow-workspace-bins doctor
```
