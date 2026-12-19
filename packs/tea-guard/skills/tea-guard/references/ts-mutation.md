# Optional TypeScript diff probes

The [TypeScript runner](../scripts/ts-mutation.cjs) samples changed TypeScript decisions and runs the
whole root Vitest suite. The static CLI never executes the project. Use only
in a trusted, authorized isolated Linux or macOS job with no credentials,
network access or production data. Temporary copies and npm offline mode do
not sandbox code. Review test config, dependencies and any build script first.

## Setup

Use Node 22.12+ and Git. Set `GUARD_SKILL` to the absolute directory containing
the installed SKILL.md and `BASE` to the reviewed ancestor of HEAD. Use a trusted
skill installation outside the target. Before going offline, stage the runner
in a temporary directory outside the target with its own compiler dependency.
This leaves both the installation and the project manifest unchanged.

```sh
set -eu
job=$(mktemp -d)
runner="$job/ts-mutation.cjs"
cp "$GUARD_SKILL/scripts/ts-mutation.cjs" "$runner"
npm install --prefix "$job" --ignore-scripts --no-audit --no-fund typescript@5.9.3
```

In the **target** use its own locked dependencies, including local Vitest
3 or 4, installed before isolation. Use one Vitest project in a single root package and a
self-contained node_modules directory with only internal relative links. No tracked
links, submodules, vendored node_modules or uncommitted changes. Keep TMPDIR
and reports outside the target. Run at the repository root.

```sh
base=$(git rev-parse --verify --end-of-options "${BASE:?set BASE}^{commit}")
report="$job/report.json"
node "$runner" --base "$base" > "$report"
node -e 'const r = JSON.parse(require("node:fs").readFileSync(0, "utf8")); console.log(r.state, r.results.length)' < "$report"
```

Add `--build` when tests require compiled artifacts. This explicitly runs
`npm --offline --ignore-scripts run build` in every fresh copy before Vitest,
without pre/post hooks. Requires npm installed alongside Node. No other test
script or package lifecycle is invoked automatically. Vitest transpilation
alone does not check types. Preserve independent build and type checks.

## Evidence

The compiler API selects changed relational, equality and logical operators
in .ts, .tsx, .mts and .cts files. Common test, declaration and generated
paths are skipped. Boundary and logical swaps come first, ordered by a
repeatable hash of HEAD and source location. Offsets use UTF-16 code units.
The default budget is four points (`--limit 1..100`), five minutes overall
and 45 seconds per child, with one final control slot reserved. Copying and
cleanup take additional time. Each probe uses committed files and a fresh
copy of dependencies. Keep sufficient temporary space available.

Keep the report private. It can contain source fragments and local paths.
Inspect individual outcomes inside the job. Zero candidates yield `skipped`. A failed baseline, changed final control
or unfinished plan yields `incomplete` (exit 2). Only reuse a complete report.
Record its digest immediately in the trusted job. Never trust a digest or
report supplied by a target repository. Use the same flags for reading.

```sh
TEA_MUTATION_SHA256=$(node -e 'process.stdout.write(require("node:crypto").createHash("sha256").update(require("node:fs").readFileSync(process.argv[1])).digest("hex"))' "$report")
export TEA_MUTATION_SHA256
node "$runner" --base "$base" --read "$report"
```

The reader recomputes the plan, checks the digest and both controls, then
lists surviving points. The same reader supports the optional JSON v1
[display procedure](go-mutation.md#optional-json-v1-display)
with Node, this script, matching flags and `--plugin` instead of `--read`.
File-only checks skip display. Read the original report even when the
warning list is empty. Remove the temporary job directory when done.

- `survived` means the same observed suite passed. Check reachability,
  short-circuit behavior and equivalence. Confirm a gap with a counterexample
  passing on the original, failing on the mutant and passing after restoration.
- `test_failure` means Vitest reported a failed test in the same suite.
  Inspect the cause. A crash inside a test can also fail it.
- `drift`, `timeout`, `build_failure` and `invalid` are inconclusive.
  A completed plan may contain these statuses. No status proves a product bug.
