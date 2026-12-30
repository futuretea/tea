# Offline Configuration Reference (`tea-guard.yaml`)

Complete offline schema reference for `tea-guard.yaml` (`version: 1`). Every section enforces `deny_unknown_fields`: unknown or misspelled keys fail immediately with exit code `2`.

## Discovery, Conventions & Top-Level Keys

- **Resolution order**: `--config <PATH>` > `tea-guard.yaml` > `.tea-guard.yaml` > built-in defaults (`extends_defaults: true`).
- **Globs**: Repository-relative POSIX paths; single `*` does **not** cross `/` (use `**` recursively).
- **Severity**: `error` (default) | `warn` | `info`.

| Key | Type | Default | Purpose |
|---|---|---|---|
| `version` | integer | **required** (`1`) | Must be `1`. |
| `extends` | list | `[]` | Repo-confined parent configs (`"path"` or `{ path, sha256 }`). |
| `extends_defaults` | bool | `true` | Inherit default `size` (`600/80/15/+30/+10`), diff `graph/no-cycles`, default `pattern.presets`. |
| `disable` | list[string] | `[]` | Exact rule IDs, preset names, `no-cycles`, or `size`. |
| `exclude` | list[glob] | `[]` | Global excludes (in addition to `.gitignore` and `.gitattributes` `linguist-generated`/`linguist-vendored`). |
| `locked` | object | `{}` | Monotonic tamper-resistant locks for inherited configs. |
| `baseline` | object | `{}` | External fingerprint-keyed YAML baseline for legacy debt. |
| `governance` | object | `{}` | Anti-fake-green gates (`on_empty_rule`, `on_stale_ignore`, `on_stale_override`, `fixtures_dir`). |
| `primitives` | list | `[]` | Single-entry safe primitive locks. |
| `graph` | object | `{}` | Cross-language static import graph rules. |
| `structure` | object | `{}` | Directory caps/tombstones, `frozen_paths`, monorepo `workspace_deps`, and offline `package_hardening`. |
| `docs` | object | `{}` | Broken path/link, local-path leak, CJK bold, and symbol `coverage` checks. |
| `co_change` | list | `[]` | Diff-mode cross-file synchronization contracts. |
| `sync` | object | `{}` | Deterministic content `mirrors` and structured `key_parity` gates. |
| `openapi` | object | `{}` | Pure-static OpenAPI 3.0/3.1 contract gate. |
| `sql` | object | `{}` | Pure-static SQL DDL & migration replay gate. |
| `class` | object | `{}` | Pure-Rust JVM `.class` bytecode architecture gate. |
| `size` | object | enabled (`600/80/15`) | Diff-aware file/function size, complexity, and asset byte ratchets. |
| `clones` | object | disabled (`enabled: false`) | Opt-in cross-language AST structural clone gate (`clones/duplicate-structure`). |
| `pattern` | object | default presets | Built-in presets and custom regex / Tree-sitter query rules. |
| `radar` | object | see [Radar](#radar) | Read-only `tea-guard report` tuning thresholds. |
| `languages` | object | auto-detected | Per-language import/module resolver overrides. |
| `plugins` | list | `[]` | Opt-in external command plugins (fail-closed trust). |

---

## Governance, Inheritance & Baseline

- **`extends`**: list of `"rel/path.yaml"` or `{ path, sha256 }` (64 hex chars, optional `sha256:` prefix; repo-confined, no `..` or escaping symlinks, max depth 8).
- **`locked`**: `{ rules: [], forbid_inline_ignore: false, forbid_baseline: false, forbid_global_exclude: false }`. `rules` matches exact IDs or `/`-bounded prefixes (`size`, `sql`, `graph/layer/<stack>`).
- **`baseline`**: `{ path, fail_on_stale: true, require_reason: false, require_owner: false }`.
  - Baseline file format: `version: 1` + `entries: [{ rule_id, file, fingerprint, message, reason, owner }]`.
- **`governance`**: `{ on_empty_rule: off|warn|error, on_stale_ignore: off|warn|error, on_stale_override: off|warn|error, fixtures_dir: ".tea-guard/tests" }`.
  - Fixture layout: `.tea-guard/tests/<rule_id>/{fail/, pass/, case.yaml}`.
  - Optional `case.yaml`: `{ rule, config, fail_expect: [{ rule_id, file, line, severity, message_contains, fingerprint }] }`.

---

## Architecture & Hygiene Engines

### `graph`

- `no_relative_parent[]`: `{ paths: ["**/*"], exclude, severity, why, hint }`
- `layer_stacks[]`: `{ name, scope: "<glob>", exclude, allow_same_layer: true, layers: [{ name, paths, can_import, allow_same_layer }] }` (`scope` is a single string; omitting `can_import` allows same or lower layers in list order)
- `isolate[]`: `{ name, pattern, exclude, allow_shared, why }` (use `src/features/*/**`, not `src/features/*`)
- `no_cycles[]`: `{ name: "no-cycles", paths: ["**/*"], exclude, granularity: file|dir, ignore_type_only: false }`
- `forbid_imports[]`: `{ name, from: ["**/*"], except_from, to, symbols, ignore_type_only: false, transitive: false, severity, why, hint }`
- `no_unreachable[]`: `{ name, scope: ["<glob>"], exclude, entrypoints, ignore_test_importers: true, severity, why, hint }` (`scope` is a required non-empty list)

```yaml
graph:
  layer_stacks:
    - name: app-layers
      scope: "src/**"
      layers:
        - { name: core, paths: ["src/core/**"], can_import: ["core"] }
        - { name: api, paths: ["src/api/**"] }
  isolate:
    - name: feature-isolation
      pattern: "src/features/*/**"
      allow_shared: ["src/features/_shared/**"]
  no_cycles:
    - { name: acyclic-dirs, paths: ["src/**"], granularity: dir }
```

### `primitives`

List of `{ name, entry, scope: ["**/*"], exclude, forbid_imports, symbols, ignore_type_only: false, transitive: false, forbid_pattern, forbid_query, language, severity, message, why, hint }`. Automatically excludes `entry` from checks and fails with `meta/missing-primitive-entry/<name>` if `entry` matches 0 files.
- **Cross-field constraints (exit `2` if violated)**: set at least one of `forbid_imports`, `forbid_pattern`, or `forbid_query`; `forbid_pattern` and `forbid_query` are mutually exclusive; `language` is required with `forbid_query` and rejected without it; `symbols`, `transitive`, and `ignore_type_only` require `forbid_imports`; `message` is only valid with `forbid_pattern` or `forbid_query` (rejected on `forbid_imports`-only primitives).

```yaml
primitives:
  - name: http-client
    entry: "src/infra/http.ts"
    scope: ["src/**"]
    forbid_imports: ["axios"]
    forbid_pattern: "\\bfetch\\("
```

### `structure`

Fields: `paths`, `exclude`, `forbid_dir_names`, `forbid_paths`, `frozen_paths: [{ name, paths, exclude, allow_delete: true, severity, why, hint }]` (diff-mode read-only freeze gate `structure/frozen-path/<name>`), `max_files_per_dir`, `max_subdirs_per_dir`, `max_depth`, `overrides: [{ path, max_files, max_subdirs }]`, `workspace_deps: { enabled: false, check_version_drift: true, require_catalog: true, exclude_workspaces, allowlist, severity }` (JS/TS pnpm/package.json workspaces and Cargo workspaces), and `package_hardening: { enabled: false, pnpm_min_release_age_minutes: 10080, require_pnpm_block_exotic_subdeps: true, require_pnpm_trust_policy: true, forbid_exotic_deps: true, allowlist, severity }` (offline pnpm hardening & unpinned/exotic JS/Cargo dep checks).

### `docs`

Fields: `paths`, `exclude`, `roots`, `ignore_patterns`, `check_unrendered_bold: false`, and `coverage[]`: `{ name, from, exclude, extract, extract_template, mask_comments: true, diff_new_only: false, forbid_dangling_targets: false, require_in: [{ paths, pattern, extract }], allowlist, severity, why, hint }`.
- `extract` is a regex with capture group(s); optional `extract_template` (e.g. `"{1:upper} {2}"`) composes multiple groups; `{symbol}` in `require_in[].pattern` matches the extracted symbol; `diff_new_only: true` checks only newly added symbols in `--diff` mode; `forbid_dangling_targets: true` uses `require_in[].extract` to flag target declarations absent from source (`docs/coverage-dangling/<name>`).

### `co_change`

List of `{ id, when, exclude, when_matching, require, require_all: false, severity, message, why, hint }` (`message` is required non-empty).
- Supports `{name}` (single segment) and `{**name}` (0+ directory segments) captures across `when` and `require` without breaking `{a,b}` glob alternations; every placeholder used in `require` must be captured by every `when` pattern.

### `sync`

- `mirrors[]`: `{ name, source, target, exclude, ignore_line_endings: true, severity, why, hint }` (`sync/mirror/<name>`; supports `{name}` / `{**name}` placeholders).
- `key_parity[]`: `{ name, base, targets, exclude, forbid_extra: true, forbid_empty: false, ignore_plural_suffixes, allowlist, severity, why, hint }` (`sync/key-parity/<name>` + `sync/key-parity-stale-allowlist/<name>` across `.json`, `.yaml`/`.yml`, `.toml`, `.strings`).

---

## Static Contract & Bytecode Engines

### `openapi`

- Top-level: `paths`, `exclude`, `groups`, `route_prefixes` (each entry must start with `/`), `require_operation_id: false`, `allowed_tags`, `require_security: false`, `forbid_route_overlap: true`, `require_explicit_response_fields: false`, `require_enum_parameters`, `require_response_envelope`, `forbid_remote_refs: true`, `severity`.
- `groups[]`: `{ name, paths, exclude, route_prefixes, require_security, require_response_envelope, allowed_tags }` (`"default"` is reserved when top-level `paths` is also set; `route_prefixes` entries must start with `/`).

### `sql`

- **Core**: `dialect: generic|postgresql|mysql|sqlite` (default `generic`), `preset: safe|recommended`, `paths`, `exclude`, `min_version`, `schema_snapshot`, `severity`.
- **Presets**:
  - `safe`: `check_foreign_key_integrity`, `check_transaction_safety`, `forbid_unqualified_dml`, `forbid_duplicate_migration_versions`.
  - `recommended`: `safe` + `forbid_destructive_ddl`, `forbid_modify_existing_migrations`, `require_primary_key`, `forbid_redundant_indexes`, `forbid_float_types`, plus dialect defaults (PG: `require_concurrent_index`, `require_lock_timeout`, `require_not_valid_constraints`, `forbid_table_rewrite_ddl`, `require_timestamptz`; MySQL: `require_utf8mb4`; SQLite: `require_strict_tables`). Any flag can override the preset.
- **Schema & relation guards**: `forbid_destructive_ddl`, `forbid_unqualified_dml`, `require_if_not_exists`, `require_primary_key`, `require_explicit_nullability`, `require_table_comment`, `require_column_comment`, `forbid_float_types`, `required_indexes: [{ table, columns, unique: false, leading_only: false, where_clause }]` (`unique` and `leading_only` are mutually exclusive), `check_foreign_key_integrity`, `require_foreign_key_index`, `forbid_cascade_delete`, `forbid_cascade_update`, `forbid_redundant_indexes`, `forbid_fk_cycles`, `forbid_check_constraints`, `forbid_composite_foreign_keys`, `forbid_foreign_keys_on` (table names or `"*"`), `multi_tenant: { column, exclude_tables, require_on_all_tables: false }`.
- **Migration discipline**: `forbid_modify_existing_migrations`, `forbid_duplicate_migration_versions`, `require_down_migration`, `max_altered_tables_per_migration` (`>= 1`), `check_transaction_safety`.
- **Dialect-specific flags** (mismatched `dialect` exits `2`):
  - `postgresql`: `implicit_transaction`, `require_concurrent_index`, `require_concurrent_drop_index`, `require_single_statement_concurrent_index`, `require_lock_timeout`, `require_statement_timeout`, `require_not_valid_constraints`, `forbid_table_rewrite_ddl`, `require_timestamptz`.
  - `mysql`: `require_utf8mb4`.
  - `sqlite`: `require_strict_tables`.

### `class`

- Top-level: `classes_dirs` (auto-discovers Maven/Gradle dirs when omitted), `require_bytecode: false`, `packages`, `exclude_packages`, `exclude_tests: true`, `severity`, `forbid_reflection: false`, `forbid_field_injection: false`, `forbid_package_cycles: false`, `rules[]`.
- `rules[]`: `{ id, description, select, must, forbid, severity, why, hint }` (requires non-empty `select` and at least one of `must` or `forbid`).
  - `select`: `{ reside_in, name_matching, annotated_with, extend, implement, modifiers }`
  - `must`: `{ reside_in, name_matching, annotated_with, not_annotated_with, extend, implement, modifiers, not_depend_on }`
  - `forbid`: `{ depend_on, depend_on_annotated, call_methods, annotated_with, extend, implement }` (`call_methods` format: `<fqn>.<method>`)
  - `modifiers`: `public` | `abstract` | `final` | `interface` | `enum` | `record` | `annotation`. Package patterns use `*` (one segment) and `**` (recursive).

---

## Size, Pattern, Radar, Languages & Plugins

### `size`

- Fields: `enabled: true`, `warn_file_lines`, `max_file_lines: 600`, `warn_func_lines`, `max_func_lines: 80`, `warn_cyclomatic`, `max_cyclomatic: 15`, `legacy_growth_limit: 30`, `legacy_func_growth_limit: 10`, `exclude_tests: false`, `exclude`. Dual thresholds require `0 < warn < max`.
- `overrides[]`: `{ paths, warn_file_lines, max_file_lines, warn_func_lines, max_func_lines, warn_cyclomatic, max_cyclomatic, legacy_growth_limit, legacy_func_growth_limit }`.
- `asset_budgets[]`: `{ name, paths, exclude, max_bytes, warn_bytes, severity, why, hint }`.

### `clones`

- Fields: `enabled: false`, `paths: ["**/*"]`, `exclude: []`, `exclude_tests: true`, `min_nodes: 30` (`>= 1`), `min_lines: 6` (`>= 1`), `min_occurrences: 2` (`>= 2`), `diff_new_only: true`, `severity: error`, `why`, `hint`. Emits `clones/duplicate-structure` (monotonically protected by `locked`); automatically skips static data tables, import blocks, and auto-generated codegen files (`*.pb.go`, `*_pb2.py`, `zz_generated.*`, standard generated preamble headers) and subsumes nested overlaps per site.

### `pattern`

- `presets`: default (`extends_defaults: true`): `no-bare-to-throw`, `no-empty-catch`, `no-only-tests`; opt-in: `no-bare-todo`.
- `rules[]`: `{ id, paths: ["**/*"], exclude, regex, all_of: [], unless_matching, within: file|function, mask_comments_and_strings: false, multiline: false, query, language, severity, message, why, hint }` (`message` is required non-empty). Set **either** regex matcher(s) (`regex` and/or `all_of`) **or** Tree-sitter `query` + `language`; `within: function`, `all_of`, `unless_matching`, `mask_comments_and_strings`, and `multiline` are rejected on `query` rules.
  - `within: function` evaluates `all_of` / `regex` and `unless_matching` inside each parsed Tree-sitter function body independently (masking out nested closures/functions; combinable with `mask_comments_and_strings: true`). Scoped rules always match multi-line slices with `(?m)` line anchors.
- Accepted `language` values (for `pattern.rules` and `primitives`): `typescript`, `tsx`, `javascript`, `jsx`, `go`, `python`, `rust`, `java`, `kotlin`, `scala`, `swift`, `php`, `ruby`, `csharp`/`c#`, `c`, `cpp`/`c++`, `lua`.

### `radar`

All fields optional (for read-only `tea-guard report`):
`window_days: 14`, `max_commits: 200`, `ignore_commit_patterns: []` (regexes filtering noisy subjects like release bumps before capping `max_commits`; scans up to `max(max_commits * 10, 2000)` commits within `window_days` and warns if capped), `dir_depth: 2`, `fix_streak_threshold: 3`, `top_hotspots: 10`, `orphan_exclude: []`, `top_orphans: 20`, `cross_domain_fix_threshold: 3` (`>= 2`), `top_cross_domain_fixes: 10`, `co_change_min_commits: 3` (`>= 2`), `co_change_min_confidence_pct: 70` (`1..=100`), `top_hidden_co_changes: 10` (surfaces unconfigured co-change pairs not covered by `co_change`, `sync.mirrors`, or `sync.key_parity`), `bypass_min_wrapper_callers: 3` (`>= 3`), `bypass_ignore: []`, `top_bypasses: 10`, `top_dirs: 10` (also caps `REVERT_HOTSPOT` entries), `top_todos: 10`, `top_clones: 10` (`0` disables clone extraction in `report`), `clone_min_nodes: 30`, `clone_min_lines: 6`.

### `languages`

Overrides when auto-detection is insufficient:

```yaml
languages:
  typescript: { tsconfig: "tsconfig.base.json" }
  go: { go_mod: "backend/go.mod" }
  python: { source_roots: ["src"] }
  java: { source_roots: ["service/src/main/java"] }
  kotlin: { source_roots: ["service/src/main/kotlin"] }
  scala: { source_roots: ["service/src/main/scala"] }
  swift: { module_roots: ["Packages/Core/Sources"] }
  php: { source_roots: ["app"] }
  ruby: { source_roots: ["lib"] }
  c: { include_dirs: ["include"] }
  cpp: { include_dirs: ["include"] }
  lua: { source_roots: ["lua"] }
```

### `plugins`

List of `{ id, argv: ["cmd", "arg"], cwd: ".", protocol: exit-code|json, timeout_ms: 30000 }` (`timeout_ms` in `1..=300000`; `cwd` must stay inside repo root).
- Fail-closed: never run `tea-guard trust` or `--trust-plugins` without explicit user approval.
- Env passed to plugins: `TEA_GUARD_REPO_ROOT`, `TEA_GUARD_MODE` (`diff`|`staged`|`all`), `TEA_GUARD_DIFF_BASE`, `TEA_GUARD_CHANGED_FILES_FILE`.
- `json` protocol expects exit `0`/`1` and stdout JSON array of `{ file, message, line?, severity?, rule_id?, why?, hint? }`.

---

## Inline Suppression (`tea-guard:ignore`)

```ts
// tea-guard:ignore size/file-lines -- generated client (header before first code line binds to file)
// tea-guard:ignore graph/layer/app-layers -- adapter bridge (standalone binds to next line)
expect(() => run()).toThrow(); // tea-guard:ignore pattern/no-bare-to-throw -- intentional (same line)
```

Missing `rule_id` or `-- <reason>` emits unsuppressible `meta/invalid-ignore`. Stacked standalone `tea-guard:ignore` comments directly above a code line all bind to that line, and near-miss ignores attach a hint (unless the rule is locked under `locked.forbid_inline_ignore`). Never suppress security, governance, or strict-bytecode integrity rules.
