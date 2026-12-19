# Optional Go diff probes

Use the [Go runner](../scripts/go-mutation.py) to check whether tests notice a
changed decision. It ships with the skill and runs separately from the static CLI.

## Run from a trusted job

Use Linux or macOS with Python 3.11+, Git and Go 1.24+ on PATH.
Use a reviewed skill installation outside the project. Pin and verify
the interpreter, dependencies and script in the job. Use an isolated environment
without credentials or production access. Running tests executes project code.
Temporary copies and an offline Go proxy do not sandbox it.

Use a clean repository root with a single self-contained Go module, no submodules
or dependencies outside the snapshot. Only direct relative symlinks to tracked
regular files without parent traversal are supported. Link entries are never
mutation targets. The root go.mod must be a regular file. Warm the Go module and build
caches first. Run from a clean checkout of the existing HEAD commit.
Set `GUARD_SKILL` to the absolute directory containing the installed SKILL.md
and `BASE` to an ancestor of HEAD (for example the merge base). Keep the job
directory outside the project. Prepare dependencies before running offline.
Run from the Go project root.

```sh
set -eu
job=$(mktemp -d)
runner="$GUARD_SKILL/scripts/go-mutation.py"
test -f "$runner"
python3 -m venv "$job/env"
py="$job/env/bin/python"
"$py" -m pip install tree-sitter==0.27.0 tree-sitter-go==0.25.0
base=$(git rev-parse --verify --end-of-options "${BASE:?set BASE}^{commit}")
report="$job/report.json"
"$py" -I "$runner" --base "$base" > "$report"
"$py" -I -c 'import json,sys; r=json.load(sys.stdin); print(r["state"], len(r["results"]))' < "$report"
```

A zero-candidate run prints `skipped 0`. Stop there. Otherwise expect
`complete` and inspect each result privately. Exit 2 means unavailable or incomplete.
Only for a complete run, retain the digest immediately in the trusted job.
Never reconstruct trust by hashing a report supplied by the target checkout.

```sh
TEA_MUTATION_SHA256=$("$py" -I -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$report")
export TEA_MUTATION_SHA256
"$py" -I "$runner" --base "$base" --read "$report"
```

The reader checks the digest, recomputes the plan and checks both controls.
Keep the report private. It contains source fragments. Remove the temporary
job directory after use.

## Interpretation

Only the new side of zero-context Git hunks is sampled. A repeatable shuffle
seeded by HEAD puts comparison boundaries and Boolean operands first. Equality
flips and omitted writes fill remaining slots. Use the same `--limit N` on
both commands to override the four-point default. No retries or backfilling.
Test files, generated files with the standard marker, examples, testdata and
vendor directories are excluded. Static candidates may be inactive on this OS.

By default, all points and controls run the same union of packages containing
sampled files. Downstream packages run only if also sampled. For cross-package
assertions use `--scope module` (full module) on the run, reader and plugin.
The version 2 plan records scope and command. A package probe cannot replace
a full test run.

Each point runs in a fresh copy of committed files, with
clean runs before and after. The five-minute budget reserves 45 seconds for
the final control. Each Go test process gets up to 45 seconds, with 20 seconds
per package. A cold build may need warming. The report records elapsed times
and hashes of the passed and skipped test names by package.

- `survived` means the same suite passed. Check reachability and equivalence.
  Inspect `passed_by_package` for packages with no direct passing tests. A suite
  can pass without exercising the sampled package.
  A missing assertion is credible when a new test passes on the original,
  fails for the intended reason on the mutation and passes again after restoration.
- `test_failure` indicates a failed test. Inspect the cause before relying on it.
- `compile`, `timeout`, `invalid` and `drift` are inconclusive even for a
  complete run. No result establishes production correctness or a defect.

## Optional JSON v1 display

Use a temporary config outside the checkout. Substitute absolute trusted paths
and the same base SHA. Keep the digest in the job environment. Use the normal
[plugin trust procedure](https://github.com/futuretea/tea-guard#external-plugin-protocol-v1) with a
reviewed fingerprint. The fingerprint pins arguments, not file contents.

```yaml
version: 1
plugins:
  - id: go-probe
    protocol: json
    argv: ["/opt/probes/env/bin/python", "-I", "/opt/probes/go-mutation.py", "--base", "BASE_SHA", "--plugin", "/opt/probes/job/report.json"]
    timeout_ms: 10000
```

Use `tea-guard --config "$config" check --all --trust-plugin "go-probe=$pin"`.
This display only emits warnings for survivors. Missing or rejected evidence
produces an empty array and a stderr note. Check `--read` separately to detect
unavailable evidence. A quiet check proves nothing about execution. File-only
checks skip plugins. Neither reader runs project tests.
