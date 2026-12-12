# `@futuretea/tea` Repository Contract

Normative architecture boundaries, single-entry primitives, and invariants for `@futuretea/tea`. Keep this document in sync with code in the same change whenever boundaries or primitives change.

## Module Boundaries & Dependency Graph

Enforced by `tea-guard.yaml` (`tea-layers`, file-level `no_cycles`, directory hygiene under `src/**`):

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
- Forbidden utility dump directories under `src/**`: `utils`, `common`, `misc`, `helpers`, `shared`.
- Upstream `@earendil-works/pi-coding-agent` is NEVER forked or patched; all behavior layers via CLI passthrough, `ExtensionAPI`, and Pi SDK.

## Existing Primitives & Single Gates

| Primitive | Single Entry Path | Invariant Enforced | Forbidden Bypass | Enforcement |
| --- | --- | --- | --- | --- |
| Atomic FS & Lock | `src/core/fs-atomic.ts` (`createIfMissingAtomicWx`, `atomicWriteJsonFile`, `acquireFileLockWithBackoff`) | Exclusive create (`wx`), temp+rename atomic JSON writes, backoff-retried file locks for shared state (`settings.json`). | Direct `proper-lockfile` imports or non-atomic `writeFileSync` on shared state. | Static gate (`tea-guard.yaml` primitive `fs-atomic-lock`) + tests |
| 4-Layer Config & Sanitization | `src/core/config-layers.ts` (`resolveTeaHome`, `resolveEffectiveConfig`, `syncGlobalPiSettings`) | `TEA_HOME` (`~/.tea`) never silently reads `~/.pi/agent`; Layer 4 (`.tea/config.json`) cannot mount rules/skills/agents/packs, cannot weaken higher-trust guardrails/protectedPaths/gates, and marks new/command-modified repo gates `requiresTrust: true`. | Reading `.tea/config.json`, `tea.config.json`, or `~/.pi/agent/*` directly from CLI/extensions instead of `resolveEffectiveConfig` / `resolveTeaHome`. | Unit tests (`tests/core/config-layers.test.ts`) + review |
| Project Trust Store | `src/core/trust-ledger.ts` (`verifyProjectTrust`, `approveProjectTrust`, `revokeProjectTrust`, `listTrustedProjects`) | Fail-closed project-path trust verification backed by Pi's native `ProjectTrustStore` (`<TEA_HOME>/trust.json`) before spawning any trust-requiring repo gate; missing/untrusted entries and corrupt `trust.json` deny execution. | Spawning any trust-requiring repo gate child process without passing `verifyProjectTrust(...)`, or trusting via `ctx.isProjectTrusted()` when Pi skips prompting on `.tea`-only repos. | Unit & integration tests (`tests/core/gate-engine.test.ts`, `tests/integration/cli-isolation.test.ts`) + review |
| Runtime Guardrails & Shell Parser | `src/core/guardrails.ts` + `src/core/protected-paths.ts` (`evaluateToolCallGuardrail`, `isShellMutatingCommand`, `detectGitWriteSubcommand`, `findProtectedPathHitForFile`, `findProtectedPathHitInCommand`) | Synchronous `tool_call` enforcement for session/config read-only guardrail (`/readonly`), Git write auth, high-confidence secret drop, and `protectedPaths`; quote-aware redirection + command-position parsing, with fail-closed nesting depth in `isShellMutatingCommand` (`src/core/guardrails.ts`). | Ad-hoc regexes on raw bash strings or bypassing `evaluateToolCallGuardrail` in extensions or subagents. | Unit/self-check tests (`tests/core/guardrails.test.ts`, `tests/self-check/extensions-self-check.test.ts`) + review |
| External Gate Engine & Bypass Audit | `src/core/gate-engine.ts` (`runGatesForTrigger`, `GateBypassManager`) | Generic `0/1/2` CLI contract (`before_settle`, `pre_commit`, `manual`); `git commit` enforces strict order `auth verified -> pre_commit gate -> consume once-token`; single-use bypass requires non-empty reason and writes audit record. | Consuming git-auth or bypass tokens before `pre_commit` gates succeed, or executing untrusted repo gates. | Unit/self-check tests (`tests/core/gate-engine.test.ts`, `tests/self-check/extensions-self-check.test.ts`) + review |
| Read-Only Mounts & Skill Tiers | `src/core/mounts.ts` (`expandMountPacks`, `resolveExternalMounts`, `loadNameListFile`, `evaluateSkillTier`) | Non-invasive read-only mounting of `rules`, `skills`, `agents`, and `packs`; deterministic `always`/`manual`/`disabled` tiering with realpath + canonical frontmatter name checks and Turn-1 disabled-skill blocking. | Copying/mutating external mount files into `TEA_HOME`, or overriding Pi's prompt via `before_agent_start` `return { systemPrompt }` / `event.systemPromptOptions.forceSystemPrompt` instead of structured `systemPromptOptions` fields (`contextFiles`, `skills`, `sections.*`). | Unit/self-check tests (`tests/core/mounts.test.ts`, `tests/self-check/extensions-self-check.test.ts`) + review |
| Isolated Role-Capable Subagents | `src/core/agent-cards.ts` + `src/core/subagent-policy.ts` + `src/core/subagent-parallel.ts` (`resolveMountedAgents`, `resolveGrantedSkills`, `resolveSubagentModel`, `runSubagent`, `runParallelReadonlySubagents`, `clampParallelReadonlyCapability`) | In-memory isolated Pi SDK session (`createSubagentIsolationSettings`), strict capability ceilings (`readonly`, `readonly-shell`, `shell`, `write`), fail-closed `model` & auth resolution (never silently downgrades configured model), bounded granted skills (cannot bypass `disabled`), enforced `gitWriteAuth` & `protectedPaths`, mutation propagation to parent settle gates (even on tool errors), `subagent` marked `executionMode: "sequential"` while `parallel_readonly_subagents` is `executionMode: "parallel"`, and bounded parallel read-only fan-out (max 6 tasks, concurrency cap 4, `readonly`/`readonly-shell` only under `readonlyModeEnabled: true`, strictly non-nested). | Calling `createAgentSession` directly outside `runSubagent`, silently falling back to parent model on configured-model failure, bypassing `resolveGrantedSkills`, running `subagent` in parallel execution mode, or allowing `shell`/`write`/nested subagent tools inside `parallel_readonly_subagents`. | Unit & self-check tests (`tests/core/subagent-policy.test.ts`, `tests/core/subagent-parallel.test.ts`, `tests/self-check/extensions-self-check.test.ts`) + review |
| Pi Launcher & Env Isolation | `src/cli/pi-runner.ts` (`resolvePiExecutable`, `shouldInjectBuiltinExtension`, `resolveBuiltinExtensionEntries`, `buildPiChildEnv`, `runPiPassthrough`) | Isolates `PI_CODING_AGENT_DIR=TEA_HOME`; injects built-in Tea extension plus bundled `pi-btw` (`extensions/btw.ts`) and `@narumitw/pi-plan-mode` (`dist/index.ts`) via Pi `-e` flags without forking/patching Pi; passes Pi built-in management subcommands (`auth`, `config`, `mcp`, `install`, `remove`, `uninstall`, `update`, `list`) without `-e`; defaults `PI_SKIP_VERSION_CHECK=1` only for `bundled` Pi unless explicitly overridden. Security boundaries: (1) bundled `pi-btw` spawns its own in-memory child sessions outside `runSubagent` and `guard-gate-ext` (`/btw`/`/side`/`/btw:new`/`/btw:tangent` expose `read`/`bash`/`edit`/`write`; `/btw:ask` restricts to `read`/`grep`/`find`/`ls`; `btw.json` reads `<TEA_HOME>/btw.json` and Pi-trusted `<repo>/.pi/btw.json`); (2) bundled `@narumitw/pi-plan-mode` provides `/plan` (reading `<TEA_HOME>/pi-plan-mode.json`) and manages its own private Markdown draft under `<TEA_HOME>/pi-plan-mode/drafts/` (excluded from `before_settle` workspace mutation tracking in `guard-gate-ext`) while keeping project files read-only until explicit user approval, distinct from Tea's hard `/readonly` guardrail (`guard-gate-ext`). | Injecting `-e` on Pi built-in management subcommands, leaking `~/.pi/agent`, overriding `PI_SKIP_VERSION_CHECK` for `TEA_PI_BIN`, or documenting `/btw` as governed by Tea's `guard-gate-ext`. | Integration tests (`tests/integration/cli-isolation.test.ts`) + review |

## Extension & Global Invariants

- **Progressive customization & context hygiene**: Prefer configuration or read-only external `mounts` (`rules`, `skills`, `agents`, `packs`) over adding built-in extensions or tools. Register a custom tool in `src/extensions/**` only when deterministic runtime behavior is required; declare all tool parameter schemas with `typebox` (never untyped objects) and keep default prompt/tool footprint minimal.
- **`/reload` idempotency**: Every extension registered under `src/extensions/**` MUST be idempotent across `/reload`—no duplicate rules/skills/sections injection, no leaked process-global listeners or state, and no prompt clobbering via `return { systemPrompt }` or `event.systemPromptOptions.forceSystemPrompt`.
- **Open-source hygiene**: Zero references to private repositories, private model providers, personal paths (`/Users/...`), or private workflow scripts anywhere in tracked files or published tarballs.
- **Tarball boundary**: `package.json` `files` ships only `dist` (excluding `dist/**/*.map`), `README.md`, and `LICENSE`; repository contracts (`CONTRACT.md`, `REVIEW.md`, `AGENTS.md`), tests, scripts, and `.github/` stay out of npm tarballs.
