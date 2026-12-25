# `@futuretea/tea` Repository Contract

Normative architecture boundaries, single-entry primitives, and invariants for `@futuretea/tea`. Keep this document and affected sub-package `CONTRACT.md` files in sync with code in the same change whenever boundaries or primitives change.

## Module Boundaries & Dependency Graph

Enforced by [tea-guard.yaml](tea-guard.yaml) (`tea-layers`, file-level `no_cycles`, targeted `forbid_imports`, and directory hygiene under `src/**`):

```mermaid
flowchart TD
    INDEX["src/index.ts (public package exports)"]
    CLI["src/cli/** (CLI entry, init, doctor, trust, Pi launcher)"]
    EXT["src/extensions/** (Pi ExtensionAPI hooks & commands)"]
    CORE["src/core/** (config, mounts, guardrails, gates, trust, subagents, fs-atomic)"]
    PI["@earendil-works/pi-coding-agent (upstream runtime, unpatched)"]

    INDEX --> CLI
    INDEX --> EXT
    INDEX --> CORE
    CLI --> CORE
    EXT --> CORE
    CLI -. "passthrough spawn" .-> PI
    CORE -. "SDK / types" .-> PI
```

- `src/core/**` MUST NOT import from `src/cli/**` or `src/extensions/**`.
- `src/cli/**` and `src/extensions/**` MAY import from `src/core/**` and same-layer modules, and MUST NOT import from each other.
- Zero file-level import cycles across `src/**` (`tea-guard` `no_cycles: file`).
- `src/core/config/routing/**` MUST NOT import `src/core/config-layers.ts` or `src/core/agent-cards.ts` (`tea-guard` `routing-no-core-hub-imports`).
- `src/core/guard/terminal-sanitize.ts` MUST stay a zero-internal-import leaf (`tea-guard` `terminal-sanitize-leaf-only`).
- `src/core/tui/**` MUST NOT import back from `src/core/ask-user/**` or `src/core/subagent/**` (`tea-guard` `tui-no-domain-back-imports`).
- Non-subagent modules under `src/**` (outside `src/index.ts`, `src/core/agent-cards.ts`, `src/core/subagent-*.ts`, `src/core/subagent/**`, and `src/extensions/subagent/**`) MUST NOT import `src/core/subagent-render.ts`, `src/core/subagent-activity.ts`, or subagent rendering/activity internals (`tea-guard` `non-subagent-no-subagent-render-or-activity`); shared line components (`makeLinesComponent`, `makeCachedLinesComponent`), row layout (`alignRowWithDroppableHint`), and redacted preview helpers (`clipRedactedPreview`) live in `src/core/tui/action-hint.ts`, `src/core/tui/row-layout.ts`, and `src/core/guard/redacted-preview.ts`.
- `src/core/subagent/**` MUST NOT import back from the root compatibility facades `src/core/subagent-activity.ts` or `src/core/subagent-render.ts` (`tea-guard` `subagent-core-no-root-facade-back-imports`).
- Forbidden utility dump directories under `src/**`: `utils`, `common`, `misc`, `helpers`, `shared`.
- Upstream `@earendil-works/pi-coding-agent` is NEVER forked or patched; all behavior layers via CLI passthrough, `ExtensionAPI`, and Pi SDK.

## Existing Primitives & Single Gates

System-level primitives (#1, #6, #8) are specified directly below; domain-heavy primitives live in their owning sub-package `CONTRACT.md` (single source of truth—do not duplicate sub-package details here).

| Primitive | Primary Entry | Detailed Contract | Enforcement |
| --- | --- | --- | --- |
| 1. Atomic FS & Lock | `src/core/fs-atomic.ts` | [§1 below](#1-atomic-fs--lock) | `tea-guard` (`fs-atomic-lock`, `fs-atomic-write`) + tests |
| 2. 4-Layer Config & Sanitization | `src/core/config-layers.ts`, `src/core/config/**`, `src/core/subagent/config-store.ts` | [src/core/config/CONTRACT.md](src/core/config/CONTRACT.md#1-4-layer-config--sanitization) | `tea-guard` (`legacy-pi-dir-isolation`, `no-shell-true`, `fs-atomic-write`) + tests + review |
| 3. Project Trust Store | `src/core/trust-ledger.ts` | [src/core/guard/CONTRACT.md](src/core/guard/CONTRACT.md#1-project-trust-store) | Unit & integration tests + review |
| 4. Runtime Guardrails & Shell Parser | `src/core/guardrails.ts`, `src/core/protected-paths.ts`, `src/core/guard/**`, `src/core/workflow/run-guard.ts` | [src/core/guard/CONTRACT.md](src/core/guard/CONTRACT.md#2-runtime-guardrails-shell-seatbelt--terminal-sanitization) | `tea-guard` (`terminal-bidi-sanitize`, `terminal-sanitize-leaf-only`) + tests + review |
| 5. External Gate Engine & Bypass Audit | `src/core/gate-engine.ts`, `src/core/guard/{subprocess-env,output-truncation}.ts` | [src/core/guard/CONTRACT.md](src/core/guard/CONTRACT.md#3-external-gate-engine--bypass-audit) | `tea-guard` (`no-shell-true`) + tests + review |
| 6. Read-Only Mounts & Skill Tiers | `src/core/mounts.ts`, `src/core/native-skills.ts` | [§6 below](#6-read-only-mounts--skill-tiers) | Unit & self-check tests + review |
| 7. Isolated Role-Capable Subagents | `src/core/agent-cards.ts`, `src/core/subagent-*.ts`, `src/core/subagent/**`, `src/extensions/subagent/**` | [src/core/subagent/CONTRACT.md](src/core/subagent/CONTRACT.md#1-isolated-role-capable-subagents) | `tea-guard` (`isolated-agent-session`, `no-floating-overlay`, `non-subagent-no-subagent-render-or-activity`, `subagent-core-no-root-facade-back-imports`) + tests + review |
| 8. Pi Launcher & Env Isolation | `src/cli/pi-runner.ts`, `src/cli/bundled-tool.ts` | [§8 below](#8-pi-launcher--env-isolation) | `tea-guard` (`legacy-pi-dir-isolation`, `no-shell-true`) + tests + review |
| 9. Workflow Catalog, Authoring & Controlled Execution | `src/core/workflow/**`, `src/extensions/workflow/**` | [src/core/workflow/CONTRACT.md](src/core/workflow/CONTRACT.md) | `tea-guard` (`no-shell-true`, `no-floating-overlay`) + tests + review |
| 10. Unified TUI Timeline, `/skill:` & Footer Telemetry | `src/extensions/{compact-tools-ext,prompt-editor-ext,tui-footer-ext}.ts`, `src/extensions/tui/{model-picker-host,composer-hints}.ts` | [src/extensions/tui/CONTRACT.md](src/extensions/tui/CONTRACT.md#1-unified-tui-timeline-skill--footer-telemetry) | `tea-guard` (`markdown-transformer-slot`, `tool-renderer-slot`, `no-floating-overlay`) + tests + review |
| 11. Interactive TUI Panels (`ask_user`, `html_view`, `/tasks`, `/rewind`, `/todo`, `/snake`, `/novel`) | `src/extensions/tui/{ask-user-ext,bg-tasks-ext,rewind-ext}.ts`, `src/extensions/tui/{html-view,todo,snake,novel}/**`, `src/core/{ask-user,tui}/**` | [src/extensions/tui/CONTRACT.md](src/extensions/tui/CONTRACT.md#2-interactive-tui-panels-ask_user-html_view-tasks-rewind-todo-snake-novel) | `tea-guard` (`no-floating-overlay`, `fs-atomic-write`, `terminal-bidi-sanitize`) + tests + review |
| 12. Prompt Suggestions & Guarded `/btw` Console | `src/core/suggestion/{prompt-suggestion,suggestion-context}.ts`, `src/core/btw/{side-session,main-sync}.ts`, `src/extensions/btw/**` | [subagent/CONTRACT.md](src/core/subagent/CONTRACT.md#2-guarded-btw-side-session-isolation) & [tui/CONTRACT.md](src/extensions/tui/CONTRACT.md#3-prompt-suggestions--docked-btw-console) | `tea-guard` (`isolated-agent-session`, `no-floating-overlay`) + tests + review |
| 13. Native Two-Tier Smart Model Routing | `src/core/config/routing/{config,engine,stats}.ts`, `src/extensions/router/{index,commands}.ts` | [src/core/config/CONTRACT.md](src/core/config/CONTRACT.md#2-native-two-tier-smart-model-routing) | `tea-guard` (`virtual-model-registration`, `routing-no-core-hub-imports`) + tests + review |
| 14. Native Web Search & Fetch (`web_search`, `web_fetch`) | `src/core/config/web/{config,auth,providers,tools}.ts`, `src/extensions/web-tools-ext.ts` | [src/core/config/CONTRACT.md](src/core/config/CONTRACT.md#3-native-web-search--fetch) | `tea-guard` (`fs-atomic-write`, `terminal-bidi-sanitize`) + tests + review |
| 15. Native Model Advisor | `src/core/config/advisor/{config,context,engine,render}.ts`, `src/extensions/router/advisor/{index,commands,state}.ts` | [src/core/config/CONTRACT.md](src/core/config/CONTRACT.md#4-native-model-advisor) | `tea-guard` (`isolated-agent-session`, `no-before-agent-start-system-prompt`, `fs-atomic-write`) + tests + review |
| 16. Cross-Session Reference & Derived Index | `src/core/tui/session-ref/**`, `src/extensions/session/session-ref-*.ts` | [src/core/tui/session-ref/CONTRACT.md](src/core/tui/session-ref/CONTRACT.md#1-source-agnostic-session-references-derived-index--on-demand-inspection) | `tea-guard` (`fs-atomic-write`, `no-floating-overlay`, `no-force-system-prompt`, `no-before-agent-start-system-prompt`) + tests + review |

### 1. Atomic FS & Lock

- **Entry**: `src/core/fs-atomic.ts` (public root exports via `src/index.ts`: `createIfMissingAtomicWx`, `atomicWriteJsonFile`, `copyFileAtomicWithMode`, `acquireFileLockWithBackoff`; internal primitives: `validateRegularFileNoSymlink`, `atomicWriteTextFile`, `writeFileExclusive`, `updateJsonObjectFileLocked`).
- **Invariants**:
  - Exclusive create (`wx`), temp+`chmodSync`+rename atomic text/JSON writes, mode-enforced file copies (`0600`), backoff-retried file locks, symlink/TOCTOU refusal (`symlinkPolicy: "refuse"` default; `"pre-resolved"` for `subagent/config-store.ts` dotfiles symlinks), and corrupt/non-object JSON preservation for shared state (`settings.json`, `tea.local.json`, `tea.config.json`, `models.json`, `update-state.json`).
  - `src/index.ts` re-exports only the 4 original public functions explicitly so internal write helpers do not expand the external package API.
- **Forbidden Bypasses**: Direct `proper-lockfile` imports (`fs-atomic-lock`) or direct `writeFileSync` imports/calls anywhere under `src/**/*.ts` outside `src/core/fs-atomic.ts` (`fs-atomic-write`).
- **Enforcement**: Static gates (`tea-guard.yaml` `fs-atomic-lock`, `fs-atomic-write`) + unit tests (`tests/core/fs-atomic.test.ts`).

### 6. Read-Only Mounts & Skill Tiers

- **Entry**: `src/core/mounts.ts` (`expandMountPacks`, `resolveExternalMounts`, `loadNameListFile`, `evaluateSkillTier`, `estimateSkillPromptTokens`, `inferCanonicalSkillName`) + `src/core/native-skills.ts` (`resolveNativeAutoSkillRoots`, `collectNativeSkillFilesInDir`, `evaluateCandidateSkillFile`, `collectNativeAutoSkillNames`, `resolveNativeSkillTierOnDisk`, `discoverUnifiedSessionSkills`).
- **Invariants**:
  - Non-invasive read-only mounting of `rules`, `skills`, `agents`, and `packs` (recognizing root `<pack>/AGENTS.md` ahead of `<pack>/rules/*.md`, plus `skills/`, `agents/`, `prompts/`, `themes/`, and `workflows/` directories surfaced via `resources_discover` and workflow catalog discovery), deterministic sorted skill directory traversal, and first-wins skill name deduplication so user-mounted skills shadow lower-priority packs, plus automatic yielding of bundled pack skills in `resources_discover` and unified subagent skill discovery when Pi's native auto-discovered skill directories already contain the same skill name so zero collision warnings fire.
  - Shared single-source native + mounted skill discovery (`src/core/native-skills.ts`) consumed by both main-session `src/extensions/mounts-ext.ts` and isolated subagent resolution (`src/core/agent-cards.ts`), enforcing identical trust-scoped auto-discovery roots (`<TEA_HOME>/skills`, trusted `<cwd>/.pi/skills` & `.agents/skills`, and `~/.agents/skills` unless `mounts.useUserAgents` is `false`) and fail-closed `disabled` blocking across realpath, frontmatter name, and canonical path names.
  - Deterministic `always`/`manual`/`disabled` tiering with realpath, frontmatter name, and canonical path name checks (`inferCanonicalSkillName`), CJK-aware `budget.estimatedTokens`, Turn-1 disabled-skill blocking across every `/skill:<name>` mention anywhere in the message (outside fenced/inline code spans and URL/path segments, requiring `registerMountsExtension` to register before `registerCompactToolsExtension`/`registerTurnHeaders` in `src/extensions/index.ts` so disabled-skill checks always precede `/skill:` input rewriting), and session-frozen mount + native skill tier snapshots in `before_agent_start` (refreshed on `session_start`, `session_compact`, `resources_discover`, or `/reload`) for prompt-cache stability.
- **Forbidden Bypasses**: Copying/mutating external mount files into `TEA_HOME`, registering TUI `/skill:` input rewriters ahead of `registerMountsExtension`, or overriding Pi's prompt via `before_agent_start` `return { systemPrompt }` / `event.systemPromptOptions.forceSystemPrompt` (static gates: `tea-guard.yaml` `no-force-system-prompt`, `no-before-agent-start-system-prompt`).
- **Enforcement**: `tea-guard.yaml` (`no-force-system-prompt`, `no-before-agent-start-system-prompt`) + unit & self-check tests (`tests/core/mounts.test.ts`, `tests/core/workflow-catalog-and-cli.test.ts`, `tests/core/batch3-optional-guards-and-cache.test.ts`, `tests/core/prompt-cache-optimizations.test.ts`, `tests/self-check/extensions-self-check.test.ts`) + review.

### 8. Pi Launcher & Env Isolation

- **Entry**: `src/cli/pi-runner.ts` + `src/cli/bundled-tool.ts` + `src/cli/update.ts` (`resolvePiExecutable`, `shouldInjectBuiltinExtension`, `resolveBuiltinExtensionEntries`, `buildPiChildEnv`, `runPiPassthrough`, `runBundledToolCommand`, `runUpdateCommand`).
- **Invariants**:
  - Isolates `PI_CODING_AGENT_DIR=TEA_HOME`; appends bundled `@futuretea/tea-mcp`, `@futuretea/tea-guard`, and `@futuretea/tea-workflow` native binary directories to child `PATH` (as fallbacks behind user-installed binaries) so Pi sessions, subagents, gates, and `tea doctor` find them out of the box without global bin collisions; routes `tea update` to `runUpdateCommand` (explicit `@futuretea/tea` upgrade via matching global npm/pnpm) and `tea mcp` / `tea guard` / `tea workflow` CLI subcommands directly to bundled `tea-mcp` / `tea-guard` / `tea-workflow` (respecting `TEA_MCP_BIN` / `TEA_GUARD_BIN` / `TEA_WORKFLOW_BIN`).
  - Injects built-in Tea extension (including Tea-native `/plan` and guarded `/btw`) plus bundled `@narumitw/pi-goal` (`dist/index.ts`) via Pi `-e` flags and bundled `themes/` via `--theme` (unless `--no-themes` is passed) without forking/patching Pi; passes remaining Pi built-in management subcommands (`auth`, `config`, `install`, `remove`, `uninstall`, `update`, `list`) without `-e`; defaults `PI_SKIP_VERSION_CHECK=1` only for `bundled` Pi unless explicitly overridden.
  - **Built-in `/plan` & bundled `/goal` security boundaries**: (1) Tea's built-in `/plan` extension (`src/core/guard/plan-guard.ts`, `src/core/config/plan-store.ts`, `src/core/tui/plan-panel.ts`, `src/extensions/plan/{plan-state,plan-panel-host,index}.ts`, gated by `bundledExtensions.plan`) manages private Markdown plan artifacts under `<TEA_HOME>/plans/<planId>/plan.md` (with `<= 512 KiB` cap, symlink refusal, and `copyFileAtomicWithMode` atomic export via `/plan export [path]` enforcing `/readonly` and `protectedPaths`), persists branch-local state in custom entry `tea-plan-state` (`idle -> planning -> reviewing -> executing`), delivers phase transitions and approved plan snapshots via append-only `display: false` `tea-plan-notice` tail messages (never returning `{ systemPrompt }` from `before_agent_start`), enforces `guard-plan-readonly` (strict `write`/`edit` tool-layer blocking + cooperative `bash` seatbelt) across all write channels while exempting managed `<TEA_HOME>/plans/` writes and allowed `<TEA_HOME>/plans/<planId>/...` or `/tmp/...` shell redirections from `before_settle` workspace mutation tracking, and mounts an inline `ui.custom(...)` plan review panel (`capturesViewportInput = true`, non-overlay) on `agent_settled` after `plan_submit`; (2) `@narumitw/pi-goal` provides session-scoped `/goal` autonomous continuation via Pi's `agent_settled` boundary and explicit `goal_complete`/`goal_blocked`/`goal_wait` tools (reading/writing `<TEA_HOME>/pi-goal.json` and `<TEA_HOME>/pi-goal-state.json`, never returning `{ systemPrompt }` from `before_agent_start`); because goal turns run inside the main Pi session, all tool calls remain governed by Tea's `guard-gate-ext`, while automatic continuations can trigger repeated paid model turns up to configured safety/budget limits.
- **Forbidden Bypasses**: Injecting `-e` on Pi built-in management subcommands, leaking `~/.pi/agent` (static gate: `legacy-pi-dir-isolation`), spawning child tools with `shell: true` (static gate: `no-shell-true`), or overriding `PI_SKIP_VERSION_CHECK` for `TEA_PI_BIN`.
- **Enforcement**: `tea-guard.yaml` (`legacy-pi-dir-isolation`, `no-shell-true`) + integration & unit tests (`tests/integration/cli-isolation.test.ts`, `tests/core/batch3-optional-guards-and-cache.test.ts`) + review.

## Extension & Global Invariants

- **Progressive customization & context hygiene**: Prefer configuration or read-only external `mounts` (`rules`, `skills`, `agents`, `packs`) over adding built-in extensions or tools. Register a custom tool in `src/extensions/**` only when deterministic runtime behavior is required; declare all tool parameter schemas with `typebox` (never untyped objects) and keep default prompt/tool footprint minimal.
- **`/reload` idempotency & branch/mode scoping**: Every extension registered under `src/extensions/**` MUST be idempotent across `/reload`—no duplicate rules/skills/sections injection, no leaked process-global listeners or state, and no prompt clobbering via `return { systemPrompt }` or `event.systemPromptOptions.forceSystemPrompt` (static gates: `no-force-system-prompt`, `no-before-agent-start-system-prompt`). Session-persisted custom entry state MUST be read from the active branch (`sessionManager.getBranch()` via `src/extensions/session/branch-state.ts`) and resynced on `session_tree`; terminal-only TUI components MUST be guarded with `isInteractiveTuiMode(ctx)`; subagent and BTW runs report usage via `pi.appendUsage()` and bound summary payloads with head+tail truncation.
- **Open-source hygiene**: Zero references to private repositories, private model providers, personal paths (`/Users/...`), or private workflow scripts anywhere in tracked files or published tarballs.
- **Tarball boundary**: `package.json` `files` ships only `dist` (excluding `dist/**/*.map`), built-in `packs/tea-config`, vendored `packs/{tea-stack,tea-mcp,tea-workflow,tea-guard}` (Markdown assets, licenses, and the two runners below), bundled `themes/tea-{dark,light,terminal}.json`, `README.md`, and `LICENSE`. Repository contracts (`CONTRACT.md`, `REVIEW.md`, `AGENTS.md`, `src/**/CONTRACT.md`, `src/**/REVIEW.md`), `.tea-guard/`, tests, top-level `scripts/`, and `.github/` stay out of npm tarballs.
- **Bundled tea-guard skill**: `scripts/tea-guard-pack.mjs` lists the exact required files for pack sync and release checks. In addition to the license and `SKILL.md`, only `packs/tea-guard/skills/tea-guard/references/{configuration,go-mutation,reuse-review,ts-mutation}.md`, `packs/tea-guard/skills/tea-guard/scripts/go-mutation.py`, and `packs/tea-guard/skills/tea-guard/scripts/ts-mutation.cjs` may ship under `packs/tea-guard/skills/tea-guard/`. Reject missing or symlinked files and symlinked subdirectories. Resolve references relative to the mounted skill. Installation, discovery, and default gates never invoke these runners or fetch their dependencies. Running project tests requires a trusted target and explicit authorization in an isolated environment.
