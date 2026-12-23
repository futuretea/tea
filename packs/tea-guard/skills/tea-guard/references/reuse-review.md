# Diff-Scoped Reuse & Reinvention Review

Pure-inspection guide for catching hand-rolled helpers in a reviewed diff when the repository, language standard library, or an already-declared dependency provides a simpler or safer equivalent. Zero extra runtime dependencies; never execute target code, auto-install packages, or trust external plugins during this review.

## Scope & Candidate Filter

Inspect only **newly added or substantially expanded non-test helper/utility functions** in the reviewed diff — especially parsing, validation, date/time arithmetic, collection/object transforms, retry/backoff/debounce, path/URL/encoding, and crypto/auth wrappers.

Skip:
- Thin domain-specific business logic or orchestration.
- Test helpers, fixtures, benchmarks, and generated files.
- Short, self-contained functions (roughly 10–15 lines or fewer) with no subtle edge cases where adding a wrapper or dependency would increase complexity.

## Four-Tier Lookup Order

Check candidates in strict priority order and stop at the first verified fit:

1. **Repository wrappers & primitives**:
   - Inspect `tea-guard.yaml` `primitives`, existing shared/infra modules, and (when `tea-guard` is already available) `tea-guard report` `BYPASS` entries.
   - Flag helpers that re-implement or bypass an established internal wrapper.

2. **Language standard library (version-verified)**:
   - Read the repository's configured language version first (`go.mod`, `Cargo.toml` `rust-version`, `pyproject.toml` `requires-python`, `package.json` `engines`, `tsconfig.json` `target`/`lib`, or toolchain files) before suggesting a stdlib API.
   - Leave narrow stdlib idioms (e.g., manual slice search, clamp, or file read loops) to the repository's existing trusted CI or authorized local linter/modernizer workflow (`gopls modernize` / `golangci-lint`, `clippy`, `ruff`, ESLint). Never execute linters or compilers that run target code (such as `cargo clippy` or `ESLint`), install tools, or run unapproved plugins during pure-inspection review of an untrusted checkout.

3. **Already-declared runtime dependencies**:
   - Read repository manifests directly in the target package scope (`package.json`, `go.mod`, `Cargo.toml`, `pyproject.toml` / `requirements*.txt`, `pom.xml` / `build.gradle*`, `Gemfile`, `composer.json`, `Package.swift`, `*.csproj`).
   - Restrict suggestions for non-test code to **direct runtime/production dependencies** declared for that package — exclude dev/test-only sections (`devDependencies`, `[dev-dependencies]`, test/dev extras, `<scope>test</scope>`, `testImplementation`) and indirect or transitive-only entries (`// indirect` in `go.mod`, hoisted packages).
   - Recommend a declared library only when the suggested API is verified against the declared version, local type/doc files, or existing repository usage. Never guess unverified library exports from memory.

4. **Uninstalled third-party libraries (strict restraint)**:
   - Default to **not** adding a new dependency for routine helpers; respect zero-dependency packages, single-binary CLIs, and restricted environments.
   - Suggest evaluating a mature external library **only** for edge-case-heavy, high-risk domains: cryptography/signing/JWT, timezone/calendar/DST arithmetic, non-trivial format parsers (HTML, SQL, URL, CSV, YAML, Cron, Semver), HTML/input sanitization, and distributed locking or rate-limiting.
   - Frame any new-dependency suggestion as a recommendation for user approval — never edit manifests or install packages silently.

## Evidence & Restraint Guardrails

Every finding must cite all three:
1. The exact diff location (`file:line`) and symbol name.
2. The verified replacement target (internal wrapper path, version-verified stdlib API, or direct runtime dependency declared in the package manifest).
3. Why the replacement is strictly simpler or avoids concrete edge-case bugs.

If no verified replacement exists, or the replacement is not materially simpler or safer, report nothing. A clean review is a valid outcome.

## Promoting Recurring Findings into `tea-guard.yaml`

Keep `tea-guard.yaml` lean and low-false-positive:

| Pattern Frequency & Shape | Action |
|---|---|
| One-off reinvented helper | Fix in code only; do not add a custom rule to `tea-guard.yaml`. |
| Recurring bypass of an internal wrapper or chosen library | Lock the single entry with `primitives` (or `graph.forbid_imports`). |
| Recurring high-fingerprint anti-pattern (e.g., raw `fetch`/crypto calls, magic-number date math) | Add a narrow `pattern` rule (`mask_comments_and_strings: true` or Tree-sitter `query` + `language`) with `pass/` + `fail/` fixtures verified by `tea-guard test --format agent`. |
| Open-ended semantic equivalence (e.g., arbitrary 30-line helper vs. utility library) | Keep in diff review; never write broad regexes that fire on ordinary business logic. |
