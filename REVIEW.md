# `@futuretea/tea` Review Contract

> **Consumption protocol**: Before editing code, read `REVIEW.md` from repo root down to the target directory. Before design-sensitive changes or touching architectural/primitive boundaries, also read `CONTRACT.md`. During review, apply this file's passes and severity calibration as mandatory repository criteria.

## Typical Failure Mode

**Silent security or isolation downgrade**: a layer-4 project config weakens higher-trust guardrails, a subagent/skill bypasses capability or tier boundaries, a configured reviewer model silently falls back, or private data/unverified artifacts leak into public npm releases.

## Hard-Won Pitfalls

1. **Never return `{ systemPrompt }` from `before_agent_start` or assign `event.systemPromptOptions.forceSystemPrompt`** (`src/extensions/mounts-ext.ts`, `src/extensions/guard-gate-ext.ts`, `src/extensions/subagent-ext.ts`): Pi's runner assigns a returned `systemPrompt` to `forceSystemPrompt`, clobbering other extensions' prompt sections. Always update structured `event.systemPromptOptions` (`contextFiles`, `skills`, `sections.tea_readonly`, `sections.tea_agents`) idempotently across `/reload`.
2. **Preserve `git commit` order: `auth verified -> pre_commit gate -> consume once-token`** (`src/extensions/guard-gate-ext.ts`): consuming the one-shot Git auth token before `pre_commit` gates finish blocks retries on gate failure; also enforce `gitWriteAuth` inside `shell`/`write` subagents so subagents cannot bypass commit authorization.
3. **Propagate subagent workspace mutations even on non-zero bash exit** (`src/core/subagent-policy.ts`, `src/extensions/subagent-ext.ts`): a failing shell command can still leave modified files behind; dropping `mutated` on non-zero exit skips parent `before_settle` gates.
4. **Shell mutation, git-write, and redirection parsing must be quote-aware and command-position-aware, with fail-closed nesting depth (`depth > 3`) across `isShellMutatingCommand`, `detectGitWriteSubcommand`, and `findProtectedPathHitInCommand`** (`src/core/protected-paths.ts`, `src/core/guardrails.ts`): naive regexes caused both false positives (`git diff install.sh`, `grep "=>"`, `>> /dev/null`, `[[ a > b ]]`) and wrapper/nested-shell fail-open bypasses (`bash -c "git commit"`, `sudo git commit`, deep nested shells).
5. **Canonicalize realpaths and `frontmatter.name` when enforcing skill tiers and subagent grants** (`src/core/agent-cards.ts`, `src/core/mounts.ts`): symlinks or directory-vs-frontmatter name mismatches previously allowed bypassing `disabled` skills.
6. **Fail closed on configured subagent `model` / auth resolution** (`src/core/agent-cards.ts`, `src/extensions/subagent-ext.ts`): if a profile configures `model`, unresolved models or missing provider credentials MUST fail with an explicit error—never silently fall back to the parent session model.
7. **Do not rely on `gitleaks/gitleaks-action@v2` for tag-triggered publish workflows** (`.github/workflows/publish.yml`): GitHub sends `commits: []` on `push: tags`, making `gitleaks-action@v2` silently exit `0` without scanning. Publish workflows must invoke the SHA-256-verified `gitleaks` CLI directly on repo history AND the unpacked npm tarball, default `workflow_dispatch` to `dry_run: true`, restrict non-dry-run publishes to `refs/tags/v*`, and route prereleases (`-`) to `--tag next`.
8. **Suppress Pi's self-update banner only for `bundled` Pi** (`src/cli/pi-runner.ts`): bundled Pi must default `PI_SKIP_VERSION_CHECK=1` (since `pi update` cannot upgrade `tea`'s bundled dependency), while honoring explicit `PI_SKIP_VERSION_CHECK=""` and leaving `TEA_PI_BIN` untouched.
9. **Keep `registerMountsExtension` ahead of TUI `/skill:` input hooks and preserve `role: "user"` for idle `/skill:` turns** (`src/extensions/index.ts`, `src/extensions/mounts-ext.ts`, `src/extensions/prompt-editor-ext.ts`, `src/extensions/session/skill-invocation.ts`): registering `registerCompactToolsExtension`/`registerTurnHeaders` before `registerMountsExtension` lets TUI `/skill:` rewriting bypass Turn-1 `disabled` skill blocking. Idle `/skill:` invocations must stay `role: "user"` (`input` `transform` + hidden `before_agent_start` `tea-skill-invocation` custom message) rather than `sendMessage({ triggerTurn: true })`, because `pi-plan-mode` and `pi-goal` ignore `event.messageType === "custom"` and `sendCustomMessage` skips `_validateModelAndAuth()` and `_normalizePromptImages()`.
10. **Respect Pi's TUI rendering surface limits** (`src/extensions/compact-tools-ext.ts`, `src/extensions/prompt-editor-ext.ts`, `src/extensions/tool-timeline-group.ts`): Pi keeps a single `registerMarkdownTransformer` slot per extension (combining `"user"` and `"assistant-thinking"` in one registration), renders raw `<skill ...>` user messages with an unoverridable `customMessageBg` box, and wraps tools without `renderShell: "self"` in colored boxes. Route execution tools (`COMPACT_BUILTINS`, `mcp__*`, `codemode`, and tools without `renderResult`) through Tea's borderless bullet timeline, and keep interactive/rich-result tools (`subagent`, `parallel_readonly_subagents`, `plan_mode_*`, `goal_complete`, `goal_wait`, and other custom tools with `renderResult`) independent with an epoch bump so adjacent tool groups never reorder across them.

## Repository-Specific Review Passes

- **Architecture & complexity gate**: `tea-guard check --format agent` exits `0` (layer isolation `cli/extensions -> core`, zero file cycles, `fs-atomic-lock` primitive compliance, file/function size & complexity limits).
- **Build, types, unit/integration & offline Pi self-check**: `pnpm build && pnpm run typecheck && pnpm test && pnpm run self-check` all pass.
- **Contract sync check**: Any change to module layers, config sanitization, project trust store, guardrails, subagent policy, Pi launcher boundaries, or TUI timeline/`/skill:` rendering primitives updates `CONTRACT.md` in the same change.
- **Release & open-source hygiene pass** (mandatory for `package.json`, `.github/workflows/**`, `README.md`, or publish changes):
  - Independent read-only review required before publishing.
  - `npm pack --dry-run` confirms no `.map`, `tests/`, top-level `scripts/`, `.github/`, contract files, or dotfiles enter the tarball. Check the two mutation guides and only `go-mutation.py` and `ts-mutation.cjs` under `packs/tea-guard/skills/tea-guard/scripts/` against `scripts/tea-guard-pack.mjs`. Confirm install, discovery, and default gates never run them or fetch their dependencies.
  - `git ls-files -z | xargs -0 node scripts/pre-commit-leak-guard.mjs --files` and `gitleaks` (repo history + unpacked tarball) report zero findings.

## Severity Calibration (Deltas vs Generic P0/P1/P2)

- **P0 (Blocker)**: Any Layer 4 privilege escalation or monotonic guardrail weakening; Project Trust bypass; subagent capability/model fail-open; prompt clobbering via `before_agent_start` `return { systemPrompt }` or `forceSystemPrompt`; secret, private path, or private repo reference leaking into tracked files or npm tarballs; publish workflow capable of pushing untagged branches or prereleases to npm `latest`.
- **P1 (Significant)**: Breaking idempotency across `/reload`; `git commit` auth/gate/token ordering regression; shell parser false positives on common read-only commands (`git diff`, `grep`, `>> /dev/null`); `tea-guard` boundary/complexity violation; `CONTRACT.md` drift after boundary/primitive edits.
- **P2 (Deferrable)**: Optional CI action SHA pinning; tarball size optimizations that do not affect correctness or leaks; non-normative doc wording.

## Skipped Paths

- `dist/**` (compiled output; review `src/**` and tarball manifest instead)
- `pnpm-lock.yaml` (generated lockfile; review `package.json` and `pnpm-workspace.yaml` instead)
