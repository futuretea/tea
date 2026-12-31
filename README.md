# `@futuretea/tea`

English | [简体中文](./docs/README.zh-CN.md)

Open-source CLI launcher and extension kit built on top of [`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) (`1.12.0`, never patched or forked).

`tea` wraps Pi with an isolated `~/.tea` profile, read-only rules/skills/agents mounting, synchronous safety guardrails, project-trusted quality gates, smart model routing, isolated subagents, and interactive terminal workflows—while staying 100% compatible with Pi flags and subcommands.

## Why Tea?

- **Isolated by default**: Uses `~/.tea` without reading or mutating `~/.pi/agent`, with 4-layer config merging and strict repo-layer sanitization.
- **Zero-copy customization**: Mount external rules, skills, agent cards, and packs read-only—or automatically reuse your existing `~/.agents`.
- **Safety guardrails & repo gates**: Built-in `/readonly`, opt-in `/git-allow`, secret blocking, protected paths, and external CLI gates (`0`/`1`/`2`) backed by project trust.
- **Team roles, smart routes, advisor & web**: Role-based `/team` control panel (`Leader`, `Worker`, `Advisor`, `Work Review`, `Plan Review`, `Security Review`, `Fast`), multi-strategy smart routing (`tea/<id>` supporting both 2-tier auto routing and pure HA failover), auto-gated `/advisor`, grouped `/model` picker with `/v1/models` sync, and native `web_search`/`web_fetch`.
- **Subagents & structured workflows**: Role-capable isolated subagents with live `/agents` control, parallel read-only fan-out, `/plan`, `/wf` (TWL), and `/goal`.
- **Rich terminal workflows**: Docked `/btw` side chat (`Ctrl+\`), shadow-Git `/rewind`, background `/tasks`, `/todo`, `/context`, `#` cross-session `/ref`, `/code`, and inline `/html`.

## Quick Start

### Requirements

- Node.js `>= 22.19.0`
- pnpm `>= 10` (for local development only)

### Install

```bash
npm install -g @futuretea/tea
# or
pnpm add -g @futuretea/tea
```

### First Run

```bash
# 1. Initialize an isolated ~/.tea profile (does NOT silently read ~/.pi/agent)
tea init

# Optional: explicitly copy an existing Pi auth.json with 0600 permissions
tea init --import-pi-auth

# 2. Authenticate a provider (or launch `tea` and run `/login` interactively)
tea auth login <provider> [--api-key]

# 3. Verify Node, Pi runtime, profile, models, web search, mounts, gates, and trust
tea doctor

# 4. Launch Tea (100% compatible with Pi flags and subcommands, e.g. `tea -p "..."`)
tea
```

> **Already use `~/.agents`?** By default (`mounts.useUserAgents: true`), Tea automatically uses your `~/.agents` assets without copying files: if `~/.agents` contains rules or agent cards, Tea mounts it in full and steps bundled `tea-stack` aside; if it contains only `skills/`, Tea loads those skills alongside `tea-stack`. Set `"mounts": { "useUserAgents": false }` in `~/.tea/tea.config.json` to stay on pure `tea-stack`.

## Core Capabilities

For the complete key-by-key schema, defaults, clamping ranges, and `piSettings` allowlist, see the [Configuration Reference](packs/tea-config/skills/tea-config/references/config-reference.md)—or ask `/skill:tea-config` inside any Tea session to inspect and safely edit your config.

### 1. Layered Configuration & Safe Repo Overrides

Tea merges configuration in ascending priority:

1. **Built-in defaults** (includes the default `tea-guard` gate on `pre_commit` and `/gate` with `onMissing: "warn"`, skipped automatically in repos without `tea-guard.yaml` or `.tea-guard.yaml`).
2. **Shared/team layer**: `<TEA_HOME>/tea.config.json` (or `TEA_CONFIG`).
3. **User local layer**: `<TEA_HOME>/tea.local.json`.
4. **Repository layer**: `<repo>/.tea/config.json` (evaluated strictly in-memory per `(teaHome, cwd)` and never synced into `<TEA_HOME>/settings.json`).

**Repository-layer safety (Layer 4):**
- Accepts **only** top-level `gates` and `protectedPaths`. All other keys (`mounts`, `mountsAppend`, `bundledExtensions`, `display`, `promptSuggestion`, `autoUpdate`, `compactionCache`, `models`, `team`, `routing`, `advisor`, `web`, `voice`, `guardrails`, `subagents`, `piSettings`, `trust`, `teaHome`, and unknown keys) are stripped with a warning.
- Strictly monotonic: `.tea/config.json` cannot disable or weaken higher-trust rules, cannot re-enable a disabled higher-trust gate, and cannot override `timeoutMs` on a higher-trust gate (stripped with a warning).
- Any new repo gate, command change, or newly added automatic trigger (`before_settle` or `pre_commit`) requires explicit project trust (`tea trust approve`) before execution.

### 2. Rules, Skills, Agents & Pack Mounting

Mount external Markdown rules, skill directories, agent cards, and packs read-only in Layer 2 or Layer 3 without copying or mutating source files:

```json
{
  "mounts": {
    "packs": ["~/team-workflow-pack"],
    "rules": ["~/team-rules/coding-standards.md"],
    "skills": ["~/team-skills"],
    "agents": ["~/team-agents"],
    "useUserAgents": true,
    "skillTiers": [
      { "match": { "nameListFile": "~/team-profiles/core.txt" }, "tier": "always" },
      { "match": { "nameGlob": "experimental-*" }, "tier": "disabled" },
      { "match": { "nameGlob": "*" }, "tier": "manual" }
    ],
    "skillBudget": { "maxAlwaysCount": 30, "maxAlwaysChars": 16000 }
  }
}
```

- **`mounts.packs`**: Mount any directory using the standard `AGENTS.md`, `rules/*.md`, `skills/`, `agents/`, `prompts/`, `themes/`, and `workflows/*.twl` layout in one line.
- **`mountsAppend`** (Layer 3 `tea.local.json`): Append local rules, skills, agents, packs, or `skillTiers` onto Layer 2 without replacing team mounts.
- **`skillTiers`**: Classify skills as `always` (default: listed in `<available_skills>` and invocable via `/skill:<name>`), `manual` (hidden from prompt index, invocable via `/skill:<name>`), or `disabled` (excluded and blocked everywhere). You can reference multiple `/skill:<name>` tokens anywhere in a prompt, with mid-message autocomplete.
- **`skillBudget`**: Non-blocking advisory warning in `tea doctor` and at session start when `always` skills exceed your count or character budget.

### 3. Guardrails, External Gates & Project Trust

Configure synchronous runtime guardrails in Layer 2–3 (`protectedPaths` is also accepted monotonically in Layer 4):

```json
{
  "guardrails": {
    "readonly": false,
    "gitWriteAuth": false,
    "secretDrop": true,
    "protectWorkflowState": true,
    "redactToolOutput": false,
    "staleWriteCheck": "off",
    "runawayGuard": { "enabled": false, "threshold": 3 },
    "protectedPaths": [
      { "glob": "**/.state/v1/**/state.json", "reason": "Use the controller CLI instead." }
    ]
  }
}
```

- **Write & secret guardrails**: `/readonly` strictly blocks `write`/`edit` and applies a cooperative seatbelt on shell writes; under `/readonly`, `/plan`, `/btw-readonly`, and `readonly-shell` subagents, MCP guardrails hard-block `readOnlyHint: false` tools, prompt once (interactive main session, fail-closed elsewhere) for unannotated or `destructiveHint: true` `mcp__*` calls, and apply a fail-closed read-only allowlist to `tea-mcp` / `tea mcp` shell invocations. `gitWriteAuth` (opt-in, default `false`) requires one-time approval (`/git-allow` or confirmation prompt) before main-session Git writes (subagents, `/btw`, and background tasks unconditionally block `git commit`); `secretDrop` blocks writing high-confidence secrets; `protectedPaths` and `protectWorkflowState` block direct edits to guarded files and TWL workflow run state.
- **Runtime resilience & compaction**: Default-on safeguards protect against degenerate streaming loops (`streamLoopGuard`), stalled streams (`streamInactivityWatchdog`), recoverable tool-call argument mismatches (`toolCallRepair`), inactive deferred tool calls (`deferredToolAutoActivate`), `cache_control` gateway rejections (`cacheControlFallback`), and premature "next step" stops (`announcedNextStepNudge`), alongside `compactionCache` (prompt-cache-friendly compaction, anti-thrash protection, active-work preservation, and redacted transcript archiving). Optional main-session guards (`redactToolOutput` across both `tool_result` text blocks and `structuredContent`, `staleWriteCheck`, `runawayGuard`, `toolOutputCapBytes`, `rtkBridge`) stay off until enabled. See [Configuration Reference](packs/tea-config/skills/tea-config/references/config-reference.md#guardrails) for every key.
- **External Gate CLI contract (`0` / `1` / `2`)**: Wire any CLI check into `before_settle`, `pre_commit`, or `/gate`:
  - Exit `0`: passed
  - Exit `1`: policy/code violation (blocks; triggers bounded auto-remediation before settle)
  - Exit `2`, other non-zero, or timeout: environment/config error (fail-closed)
  - Missing binary (`ENOENT`): warns only when `onMissing: "warn"`, otherwise blocks
- **Project Trust (`<TEA_HOME>/trust.json`)**: Repository-declared custom gates and project-local `<cwd>/.pi/mcp.json` servers require explicit approval via Pi's native `ProjectTrustStore` (honoring projects already trusted in Pi's TUI):

```bash
tea trust list
tea trust approve [path]
tea trust revoke [path]
```

### 4. Team Roles, Smart Routing, Advisor & Web Tools

- **Role-Based Multi-Team Models (`/team`)**: Pre-configure multiple self-contained team profiles under `team.profiles` (with optional `team.default`, backward compatible with flat `team.*`) and switch per session via `tea --team <id>`, `TEA_TEAM=<id>`, `/team use <id>`, or the 4-tab `/team` panel (`Team`, `Profiles`, `Routes`, `Advanced`)—persisted per session branch across `tea -r`/`tea -c` without mutating global `settings.json`. Assign either a physical model (`provider/model` + effort) or a named Smart Route (`tea/<id>`) to each of 7 roles with automatic internal inheritance:
  - **`leader`** (main session orchestrator & planner, synced with `<TEA_HOME>/settings.json`)
  - **`worker`** (inherits `leader`; powers `@worker` subagents and `/plan approve` execution handoff)
  - **`advisor`** (inherits `leader`; tool-free consultant with `noEconomy: true`)
  - **`reviewer`** (inherits `leader`; powers `@code-reviewer` with `noEconomy: true`)
  - **`planReviewer`** / **`securityReviewer`** (inherit `reviewer` → `leader`; power `@plan-reviewer` / `@security-reviewer` with `noEconomy: true`)
  - **`fast`** (independent utility model inherited by `promptSuggestion.model`, `voice.polishModel`, and Advisor context summarization unless explicitly overridden)
- **Grouped Model Picker & Provider Sync**: Pin custom `models.groups` ahead of Provider groups in `/model` (`Ctrl+L`), `/team`, `/agents`, and `/advisor`. Opening `/model` refreshes remote catalogs in the background (`Ctrl+R` or `/model refresh` force-refreshes); `/model sync [provider]` discovers new models from an authenticated provider's `/v1/models` endpoint and atomically merges confirmed additions into `<TEA_HOME>/models.json`.
- **Multi-Strategy Smart Routing (`routing.routes`)**: Define any number of named virtual models (`tea/<id>`) in Layer 2–3 (or visually in `/team` → `Routes` tab), supporting both **pure HA failover** (`primary` + `fallback[]` with `economy` omitted) and **two-tier cost/complexity routing** (`economy` + `primary` + `fallback[]` + warm-context `stickyPrimaryTokens` & workflow stickiness):

```json
{
  "routing": {
    "routes": [
      {
        "id": "leader-ha",
        "name": "Leader HA (Opus -> GPT-5.4)",
        "primary": { "model": "anthropic/claude-opus-4-6", "effort": "high" },
        "fallback": ["openai/gpt-5.4"]
      },
      {
        "id": "worker-auto",
        "name": "Worker (Haiku / Sonnet)",
        "economy": { "model": "anthropic/claude-haiku-4-5", "effort": "off" },
        "primary": { "model": "anthropic/claude-sonnet-4-6", "effort": "high" },
        "fallback": ["openai/gpt-5"],
        "stickyPrimaryTokens": 20000,
        "classifier": { "model": "anthropic/claude-haiku-4-5", "timeoutMs": 3000 },
        "primarySkills": ["review-code"],
        "primaryPatterns": ["migration", "security"]
      }
    ]
  },
  "team": {
    "leader": "tea/leader-ha",
    "worker": "tea/worker-auto",
    "advisor": "anthropic/claude-opus-4-6",
    "reviewer": { "model": "openai/gpt-5.4", "effort": "high" },
    "fast": "anthropic/claude-haiku-4-5"
  }
}
```

  Pick `tea/<id>` in `/model`, `/team`, or `--model tea/<id>`, inspect or override per branch with `/route [status|pin <primary|economy|auto>|explain]`, and validate all route and team targets offline via `tea doctor`. Same-turn continuations lock `(model, effort)` and warm contexts stay sticky on `primary` for prompt-cache stability; retries escalate monotonically (`economy -> primary -> fallback[]`); review roles and Advisor enforce `noEconomy: true`; explicit `tea/<id>` targets run natively inside subagents while inherited virtual routes unwrap deterministically (`economy ?? primary` for read-only subagents, `/btw ask`, and suggestions; `primary` for write/shell subagents and contextual/tangent `/btw`).
- **Auto-Gated Model Advisor (`/advisor`)**: Single-shot, tool-free consultation with `team.advisor` (physical model or `tea/<id>` route with `noEconomy: true`). Defaults to `advisor.enabled: true` and auto-activates in the main session **only** when the active execution model/effort differs from `team.advisor` (standing by automatically when Leader == Advisor, and waking up automatically on Worker or another model); ask manually anytime via `/advisor ask <question>` (cancel with `/advisor cancel`). Validated offline by `tea doctor`.
- **Native Web Search & Fetch (`/web`)**: Provider-neutral read-only `web_search` and `web_fetch` tools backed by standalone REST APIs from DeepSeek, Kimi/Moonshot Open Platform (excluding `kimi-coding`), and GLM/BigModel/Z.AI. Defaults to `enabled: "auto"`—reusing existing Pi auth or env keys with zero tool footprint when unconfigured, propagating cleanly into `/readonly`, `/plan`, subagents, and `/btw`, and failing loud on misconfiguration or runtime errors.
- **Prompt Suggestions & Update Checks**: Empty-editor ghost-text suggestions offering 1–3 high-leverage next prompt strategies grounded in the current turn (`Tab` or `→` accepts, repeated `Tab` cycles candidates, double-`Tab` on an empty prompt triggers on demand in `on`/`manual` modes, and 2 consecutive `Esc` dismissals pause auto suggestions for the session). Inherits `team.fast` automatically when `promptSuggestion.model` is omitted (explicit overrides preserved); direct physical sessions at low/medium thinking reuse the warm prompt prefix, while high-thinking reasoning sessions, custom overrides, virtual routes, and standalone fallbacks use compact `reasoning: "minimal"` synthesis (omitted for non-reasoning models) with high-relevance Top-3 skill gating; configure three-state `on | manual | off` via `/suggestions [on|manual|off|status|model <provider/model|reset>]` or `TEA_PROMPT_SUGGESTIONS`. Read-only startup update checks (`autoUpdate.enabled`, default `true`, 24h throttle) notify you when a newer release is available; run `tea update` to upgrade.

### 5. Isolated Role-Capable Subagents

Use Tea's built-in team subagents (`@worker`, `@code-reviewer`, `@plan-reviewer`, `@security-reviewer`) out of the box—or mount custom Markdown agent cards (`*.md` with frontmatter `name`, `description`, optional `capability`, and optional `role`) via `mounts.agents` and assign per-role policies in Layer 2–3:

```json
{
  "subagents": {
    "defaultCapability": "readonly",
    "profiles": {
      "review": { "capability": "readonly-shell", "role": "reviewer", "skills": ["review-checklist"] },
      "verify": { "capability": "shell", "role": "worker" },
      "coding": { "capability": "write", "model": "provider/model-id", "effort": "high" }
    }
  }
}
```

- **Capability tiers**: `readonly` (`read`/`grep`/`find`/`ls`), `readonly-shell` (adds guarded read-only `bash`), `shell` (adds `bash` without `edit`/`write`), and `write` (full file + `bash` tools, propagating workspace mutations to parent `before_settle` gates). Anonymous calls default to `readonly`, user-mounted cards default to `write`, and bundled `code-reviewer` defaults to `readonly-shell`. Explicit `profiles.<role>.capability` overrides card frontmatter, which overrides defaults.
- **Isolation & skill visibility**: Every subagent runs in an in-memory isolated session with project trust disabled, non-nested execution, and zero ambient extensions, context files, prompt templates, or themes. Subagents inherit the session's `always`-tier `<available_skills>` index (respecting `skillTiers` and project trust) to read `SKILL.md` on demand, while explicit `skills: [...]` or `profiles.<role>.skills` preload full skill bodies (up to 5 skills / 64 KB; `disabled` skills are rejected).
- **Parallel read-only ceiling**: `parallel_readonly_subagents` (default concurrency `6`) and delegated workflow nodes with `readonly = true` cap `shell`/`write` at `readonly-shell` (retaining guarded Bash without `edit`/`write`; use `readonly` to disable Bash). `background: true` remains restricted to `readonly` and `readonly-shell`.
- **Live control & resume**: Open `/agents` for an inline dashboard with live steps, tokens, steering (`s`), model/effort switching (`m`/`e`), and run history; pass `resume: "<run-id>"` (or `/agents resume <id> <prompt>`) to continue a completed or interrupted run in the same session. Configured/overridden models always fail closed if unresolved or unauthenticated.

### 6. Interactive Terminal Workflows

- **Plan Mode (`/plan`)**: Research the repository read-only while authoring a private plan under `<TEA_HOME>/plans/`. Project edits, mutating subagents, background writes, `/btw` writes, and `/rewind` file restores stay blocked until approval; when ready, an inline review panel lets you approve (`y`/`Enter`, switching to `team.worker` with compact handoff by default—0 LLM calls, preserving full JSONL history—or press `Y` / pass `--keep` to retain the full planning transcript), request revisions (`r`), or export (`e`). `/plan exit` or starting a new `/plan` restores `team.leader`.
- **Guarded Side Conversations (`/btw`, toggle with `Ctrl+\`)**: Docked bottom split console pushing the main transcript upward. Use `/btw ask` (recommended default) for context-aware read-only questions, `/btw [question]` / `tangent` for full or contextless side threads under Tea's guardrails, `/clear` (`/new`) to start a fresh BTW session without leaving the drawer, `/exit` to close the session, and `/inject` or `/summarize` to hand conclusions back to the main session.
- **Workspace & Conversation Rewind (`/rewind` or double-`Esc` when empty)**: Captures pre-turn snapshots in an isolated bare shadow Git repo under `<TEA_HOME>/rewind/` without touching `.git/index`, `HEAD`, branches, or stash. Restore code+chat, chat only, code only, or summarize from any checkpoint (excludes `.gitignore`, `protectedPaths`, submodules, and `.tea-workflow/runs/**`; blocked during `/readonly` or active `/plan`).
- **Managed Background Processes (`/tasks` / `/bg` & `background_task`)**: Launch detached shell jobs (`sh-N`) with live auto-tailing redacted logs, optional `wakeOnExit: true` completion follow-ups, guardrail enforcement, unconditional `git commit` blocking, and automatic cleanup on exit.
- **Workflows, Task Graph & Context Tools**:
  - **`/workflow` (`/wf`)**: Discover, draft, launch, and monitor declarative TWL workflows (`[project]` > `[user]` > `[pack]` > `[builtin]`) with automatic `run.json`/`.run.lock` write protection.
  - **`/todo` (`todo_write`)**: Branch-local DAG task checklist that survives compaction and `/rewind`, with `/todo export` to generate a validated `.twl` workflow.
  - **`/context`**: Read-only token breakdown across system prompt, instruction files, skills, tools, messages, thinking, tool I/O, and summaries.
  - **`/ref` (or type `#` in prompt)**: Attach and inspect past sessions on demand via `read_referenced_session`.
  - **`ask_user`**: Inline single- or multi-choice clarifying questions (1–4 questions with `Other…` input).
  - **`/goal`**: Bundled [`@narumitw/pi-goal`](https://github.com/narumiruna/pi-extensions) (MIT) autonomous loop continuing a single objective until `goal_complete`, `goal_blocked`, `goal_wait`, or budget limits.
- **Unified MCP (`/mcp` & `tea mcp`)**: Backed by bundled [`@futuretea/tea-mcp`](https://github.com/futuretea/tea-mcp) (replacing Pi's built-in `mcp` extension while preserving `codemode` and `tool_search`). Shares `<TEA_HOME>/mcp.json` (plus trusted `<cwd>/.pi/mcp.json`), OS Keychain OAuth 2.1, same-origin Bearer API keys, and pluggable External Credential Providers (`tea-mcp.credential/v1`, e.g. Obot device-code login; zero plaintext `mcp-auth.json`), MCP Registry `v0.1` discovery (`tea mcp registry` / `tea mcp add --from-registry`) with strictly independent Registry vs vMCP authorization, and persistent detached bridges that survive `/reload` and stay shared across Tea sessions and standalone `tea mcp` / `tea-mcp` CLI calls. Open `/mcp` for an inline manager (External Provider device-code, OAuth, or masked Bearer sign-in, shared-origin-safe sign-out, lazy Registry Catalog browsing & install, reconnect, `codemode`/`deferred`/`direct`/`hidden` exposure cycling, enable/disable, project toggle, and live logs), or configure from the CLI via `tea mcp add|remove|list|login|logout|registry|auth provider`.
- **Code & Image Copy and Interactive HTML (`/code`, `/image`, `/html` & `html_view`)**: Copy fenced Markdown code blocks or images (from tool results, Markdown image refs, `data:image/...` URLs, or local paths) from assistant replies via clickable `[copy]` / `[copy img]` badges, `/code`, or `/image`; render interactive workspace or agent-generated HTML/CSS/JS UIs in a fast native OS WebView window powered by `tea-html` (`window.tea.submit()` / `cancel()`).

### 7. Built-In Starter Stack

Out of the box, `tea` bundles and enables seven packs at **lowest mount priority** (your own mounted skills or agent cards with the same name always take precedence):

- **`tea-config`** (built-in, Apache-2.0): Ships the `tea-config` configuration assistant skill (with full [Configuration Reference](packs/tea-config/skills/tea-config/references/config-reference.md)) and the `html-view` interactive terminal HTML skill.
- **`tea-stack`** ([`futuretea/tea-stack`](https://github.com/futuretea/tea-stack), MIT): Lightweight baseline rules, 5 workflow skills (`using-tea-stack`, `write-plan`, `debug`, `review-code`, `feature-ready`), and the `code-reviewer` subagent (`readonly-shell`).
- **`tea-mcp`** ([`@futuretea/tea-mcp`](https://github.com/futuretea/tea-mcp), Apache-2.0): Unified MCP backend powering Tea's `/mcp` extension (`codemode` / `tool_search` / `direct` tools, shared OS Keychain OAuth & same-origin Bearer auth, lazy MCP Registry `v0.1` Catalog, and persistent detached bridges), `tea mcp` CLI (`add`/`remove`/`list`/`login`/`logout`/`registry` + full `tea-mcp` CLI, also on `PATH`), and the on-demand `tea-mcp` skill (`/skill:tea-mcp`).
- **`tea-guard`** ([`@futuretea/tea-guard`](https://github.com/futuretea/tea-guard), Apache-2.0): Prebuilt architecture & entropy gate CLI (`tea guard`, also on `PATH` inside sessions) + default gate preset + `tea-guard` skill.
- **`tea-memory`** ([`@futuretea/tea-memory`](https://github.com/futuretea/tea-memory), MIT): Prebuilt zero-CGO local semantic memory CLI (`tea memory`, also on `PATH` inside sessions) + `/memory` extension (silent standby until initialized via `tea memory init` or `/memory add <fact>`, in-place per-turn prompt-cache recall pinning, `/memory pause|resume`) + `tea-memory` skill.
- **`tea-workflow`** ([`@futuretea/tea-workflow`](https://github.com/futuretea/tea-workflow), Apache-2.0): Prebuilt declarative TWL control-plane CLI (`tea workflow`, also on `PATH` inside sessions) + `/wf` dashboard + `tea-workflow` skill.
- **`tea-lens`** ([`@futuretea/tea-lens`](https://github.com/futuretea/tea-lens), Apache-2.0): Prebuilt symbol-first code intelligence CLI (`tea lens`, also on `PATH`) + built-in `lens` tool & `/lens` extension. Activates automatically only in Go / TypeScript / JavaScript / Rust / Python / Java / Kotlin / Scala / Swift / PHP / Ruby / C# / C / C++ / Lua workspaces (zero tool tokens in docs/ops repos), delivers zero-dependency tree-sitter `outline` out of the box, and upgrades to warm LSP-backed `inspect`, grouped `impact`, silent post-edit delta diagnostics (`check --delta`), and guarded atomic semantic `rename` whenever a language server is installed:

| Language | Auto-detected LSP (priority order) | Install command |
|---|---|---|
| **Go** | `gopls` | `go install golang.org/x/tools/gopls@latest` |
| **TypeScript / JS** | `tsgo --lsp` → `typescript-language-server --stdio` | `npm i -g @typescript/native-preview` or `npm i -g typescript-language-server typescript` |
| **Rust** | `rust-analyzer` | `rustup component add rust-analyzer` |
| **Python** | `basedpyright-langserver --stdio` → `pyright-langserver --stdio` | `uv tool install basedpyright` or `pipx install basedpyright` or `npm i -g pyright` |
| **Java** | `jdtls` | `brew install jdtls` (or install Eclipse jdtls on `PATH`) |
| **Kotlin** | `kotlin-lsp --stdio` → `kotlin-language-server` | Install JetBrains `kotlin-lsp` or `brew install kotlin-language-server` |
| **Scala** | `metals` | `cs install metals` or `brew install scalameta/metals/metals` |
| **Swift** | `sourcekit-lsp` | Install Xcode / Swift toolchain (`sourcekit-lsp` included) |
| **PHP** | `intelephense --stdio` → `phpactor language-server` | `npm i -g intelephense` or `composer global require phpactor/phpactor` |
| **Ruby** | `ruby-lsp` → `solargraph stdio` | `gem install ruby-lsp` or `gem install solargraph` |
| **C#** | `roslyn-language-server` → `csharp-ls` → `OmniSharp` | `dotnet tool install -g csharp-ls` (or install Roslyn LSP / OmniSharp) |
| **C / C++** | `clangd` | `brew install llvm` (macOS) or `apt install clangd` / `winget install LLVM.LLVM` |
| **Lua** | `lua-language-server` | `brew install lua-language-server` (or install LuaLS on `PATH`) |

  > Run `tea doctor` or `/lens doctor` to inspect detected language servers and copy install commands. When no LSP is installed, Tea stays quietly in L1 syntax mode (`lens: L1 (...)` in the footer). For TypeScript, Python, or PHP repos that keep LSP binaries inside project-local `node_modules/.bin`, `.venv/bin` (`venv/bin`), or `vendor/bin`, approving the repo with `tea trust approve` securely enables local workspace-bin lookup for that trusted repo only.

For `/skill:tea-guard` workflows, the bundled skill also ships an offline [configuration reference](packs/tea-guard/skills/tea-guard/references/configuration.md), a pure-inspection [reuse review guide](packs/tea-guard/skills/tea-guard/references/reuse-review.md), an [entropy remediation workflow](packs/tea-guard/skills/tea-guard/references/entropy-remediation.md), [agent & pre-commit hook recipes](packs/tea-guard/skills/tea-guard/references/agent-hooks.md), and optional mutation-testing guides for [Go](packs/tea-guard/skills/tea-guard/references/go-mutation.md) and [TypeScript with Vitest](packs/tea-guard/skills/tea-guard/references/ts-mutation.md). Both mutation runners execute project code; use a trusted installation outside the target and an authorized isolated job. Installing Tea, mounting the skill, and running the default static gates never start these runners or download their dependencies.

Disable any bundled extension or pack independently in `~/.tea/tea.config.json` or `~/.tea/tea.local.json`:

```json
{
  "display": {
    "tools": "compact",
    "thinking": "collapsed"
  },
  "bundledExtensions": {
    "plan": true,
    "goal": true,
    "teaConfig": true,
    "teaStack": false,
    "teaMcp": true,
    "teaGuard": true,
    "teaMemory": true,
    "teaWorkflow": true,
    "teaLens": true
  }
}
```

### 8. Optional Companion Extensions

Install optional third-party or ecosystem Pi extensions directly into `<TEA_HOME>` (`~/.tea`) via `tea install`:

- **`@futuretea/tea-magpie`** ([`futuretea/tea-magpie`](https://github.com/futuretea/tea-magpie), Apache-2.0): Standalone extension for local (`http://127.0.0.1:3425`) or remote (`/login magpie`) [`magpie`](https://github.com/yetone/magpie) gateways. Provides per-model native protocol routing (OpenAI Responses, Anthropic Messages, OpenAI Chat), adaptive thinking maps, exact USD/1M-token pricing from `/v1/models`, Tea virtual-route (`tea/<id>`) awareness, compact quota/balance & routing-group footer telemetry (`/magpie footer`), and explicit atomic `models.json` syncing (`/magpie sync`) compatible with `tea doctor`, `routing.routes`, `subagents`, and `advisor`:

  ```bash
  tea install npm:@futuretea/tea-magpie
  ```

## Command & Shortcut Reference

### CLI Commands

| Command | Purpose |
|---|---|
| `tea init [--import-pi-auth]` | Initialize isolated `<TEA_HOME>` (`~/.tea`) without silently reading `~/.pi/agent` |
| `tea doctor [--json] [--install-herdr]` | Verify Node, Pi runtime, profile, config sources, mounts, guardrails, gates, trust, web search, and configured team/routing/subagent/advisor models (exits `1` on blocking errors, including removed legacy keys). `--install-herdr` (incompatible with `--json`) installs Herdr's Pi status integration into `<TEA_HOME>/extensions` via `herdr integration install pi` |
| `tea trust <list\|approve [path]\|revoke [path]>` | Manage `<TEA_HOME>/trust.json` approvals for repo gates (`approve` records trust and prints authorized repo gate commands) |
| `tea update [--check] [--force]` | Check npm for a newer stable `@futuretea/tea` release and upgrade via the matching global `npm` or `pnpm` installation |
| `tea mcp [args...]` | Manage `<TEA_HOME>/mcp.json`, MCP Registry `v0.1` sources, External Credential Providers (`auth provider`), and OS Keychain OAuth / Bearer / Exec credentials (`add [--from-registry] [--provider <name>]`/`remove`/`list`/`login [--grant exec --provider <name>]`/`logout`/`registry`), or run bundled [`@futuretea/tea-mcp`](https://github.com/futuretea/tea-mcp) bridge/CLI commands |
| `tea guard [args...]` | Run bundled [`@futuretea/tea-guard`](https://github.com/futuretea/tea-guard) CLI (`tea-guard` is also on `PATH` inside sessions) |
| `tea memory [args...]` | Run bundled [`@futuretea/tea-memory`](https://github.com/futuretea/tea-memory) local semantic memory CLI (`tea-memory` is also on `PATH` inside sessions) |
| `tea workflow [args...]` | Run bundled [`@futuretea/tea-workflow`](https://github.com/futuretea/tea-workflow) CLI (`tea-workflow` is also on `PATH` inside sessions) |
| `tea lens [args...]` | Run bundled [`@futuretea/tea-lens`](https://github.com/futuretea/tea-lens) symbol-first code intelligence CLI (`tea-lens` is also on `PATH` inside sessions) |
| `tea --help` / `tea <cmd> --help` | Print zero-side-effect help for Tea CLI or owned subcommands |
| `tea --version` / `tea -v` | Print Tea and Pi runtime versions (e.g. `tea 0.21.0 (pi 1.12.0)`) |
| `tea [pi-args...]` | Pass through directly to bundled Pi (e.g. `tea auth login <provider>`, `tea -p "..."`) |

### In-Session Slash Commands

#### Models, Routing & Context

| Command | Purpose |
|---|---|
| `/team [use <id> \| list \| status \| default <id\|clear> \| create <id> \| delete <id> \| reset \| set <role> <model\|tea/route> [effort] [--team <id>] [--save=shared\|local] \| clear <role> \| help]` | Open the 4-tab `/team` control panel (`Team` / `Profiles` / `Routes` / `Advanced`), switch or manage pre-configured team profiles per session, or assign role models |
| `/model [query \| refresh \| sync [provider]]` | Open grouped model picker (`Ctrl+L`), refresh remote catalogs, or sync `/v1/models` into `<TEA_HOME>/models.json` |
| `/effort [<level> \| status]` | Switch main-session reasoning effort (on virtual routes prints a `/route pin` hint) |
| `/route [status \| pin <primary\|economy\|auto> \| explain \| help]` | Inspect route cost/turns, pin the branch tier, or explain recent routing decisions |
| `/advisor [on \| off \| status \| reset \| ask <question> \| cancel \| help \| <provider/model\|tea/route> [effort]]` | Toggle, inspect, manually consult, or configure `team.advisor` (auto-gated when active model matches Advisor) |
| `/web [status \| on \| off \| auto \| provider <auto\|deepseek\|kimi\|glm>]` | Inspect or toggle native `web_search` / `web_fetch` settings |
| `/mcp [status \| catalog [registry] \| reconnect [server] \| login <server> \| logout <server> \| logs <server>]` | Open the inline unified MCP manager (`tea-mcp` bridges, OAuth / masked Bearer auth, Registry Catalog install, exposure modes, logs) or run quick actions |
| `/context` | Open a read-only inline breakdown of active context tokens with drill-down inspection |
| `/refresh [status \| help]` | Lightweight reload of `AGENTS.md`/rules, nested `AGENTS.md`, skills, and agent cards without restarting extensions, background subagents, or `/btw` (new/removed skills still need `/reload` for `/skill:` autocomplete) |
| `/reload` | Full Pi reload of extensions, keybindings, settings, `AGENTS.md`/rules (including nested `AGENTS.md`), and skills (with `/skill:` autocomplete & change summary) |
| `/ref [query \| <id> [prompt] \| list \| remove <id> \| clear \| help]` | Attach/manage past sessions (or type `#` inline) for on-demand `read_referenced_session` inspection |
| `/memory [search <q> \| add <text> \| list \| last \| pause \| resume \| status \| sleep [status\|preview\|run] \| doctor]` | Manage local cross-session semantic memory via bundled `@futuretea/tea-memory` (silent standby until initialized) |
| `/lens [status \| warm \| reload \| doctor \| pause \| resume]` | Inspect or control bundled `@futuretea/tea-lens` LSP daemon, post-edit delta diagnostics, and missing-LSP install hints |
| `/clear` | Start a new session (alias for Pi `/new`) |

#### Planning, Agents & Workflows

| Command | Purpose |
|---|---|
| `/plan [start [<prompt>] \| <prompt> \| show \| approve [--compact\|--keep] [1..N] \| revise [feedback] \| export [path] \| status \| exit \| off \| help]` | Built-in read-only Plan Mode with `<TEA_HOME>/plans/` artifact, inline review panel, and automatic Leader ↔ Worker handoff |
| `/goal [[--tokens <budget>] <objective> \| edit [--tokens <budget>] <objective> \| status \| pause \| resume \| clear \| stop]` | Bundled autonomous single-objective goal loop (`@narumitw/pi-goal`) |
| `/agents [dashboard \| [@<agent>] <prompt> \| bg [@<agent>] <prompt> \| model ... \| effort ... \| resume <id> <prompt> \| steer <id> <msg> \| stop <id> \| history [id] \| list \| help]` | Open live subagent dashboard, configure overrides, or launch/resume/steer/stop subagents |
| `/workflow` (`/wf`) `[list\|show\|new\|save\|run\|status\|answer\|amend\|stop\|resume\|attach\|detach]` | Inline TWL workflow dashboard, authoring, and controlled execution |
| `/todo [show \| clear \| export [name] [--scope project\|user] [--overwrite]]` | Inspect, clear, or export the branch-local session todo DAG to a `.twl` workflow |
| `/tasks` (`/bg`) `[run <cmd>\|list\|logs <id>\|stop <id\|all>\|clear]` | Inspect live logs and manage detached background shell processes (`sh-N`) |
| `/btw [question \| ask \| clear \| new \| tangent \| inject \| summarize \| exit]` | Guarded side conversation in a docked bottom console (`Ctrl+\` toggles; `/clear`, `/new`, `/exit`, `/inject`, `/summarize` also work inside) |
| `/rewind` | Rewind conversation and/or workspace files via shadow Git checkpoints (also double-`Esc` when empty) |

#### Guardrails & Quality Gates

| Command | Purpose |
|---|---|
| `/readonly [on\|off\|status]` | Toggle session read-only guardrail (shows `[READONLY]` in footer, persisted across `/reload`) |
| `/git-allow [--once\|status\|clear]` | Authorize or clear one Git write command in the current session |
| `/gate [run\|status\|bypass --once "<reason>" [--trigger pre_commit\|before_settle]\|bypass clear]` | Run external gates or issue/clear a single-use audited bypass |

#### Display, Copy & Utilities

| Command | Purpose |
|---|---|
| `/tools [compact\|expanded\|default <compact\|expanded>\|default thinking <collapsed\|expanded>\|copy [cmd\|output\|both]\|status]` | Toggle compact bullet timeline vs code-block cards, copy full command/output, or persist defaults (`verbose` aliases `expanded`) |
| `/code [number \| all]` | Preview and copy Markdown fenced code blocks from assistant replies |
| `/image [number \| latest]` | Browse and copy images from assistant replies and tool results to the system clipboard |
| `/html <file>` | Open and interact with a workspace HTML file in a fast native OS WebView window via `tea-html` |
| `/footer [compact\|detailed\|on\|off\|status]` | Switch compact vs detailed TUI footer and per-turn telemetry (default: `compact`) |
| `/suggestions [on\|manual\|off\|status\|model <provider/model\|reset>]` | Switch next-message ghost-text suggestion mode (`on`/`manual`/`off`) or configure model |
| `/autoupdate [on\|off\|status\|check]` | Toggle or run read-only `@futuretea/tea` npm update check notifications |
| `/changelog [version]` | View `@futuretea/tea` release notes in a scrollable inline panel (upstream Pi startup changelogs are suppressed automatically) |
| `/ride [on\|off\|status]` | Toggle a temporary Ember palette (`tea-ember` for dark themes, `tea-ember-light` for light themes) and a seven-row motorcycle track (34×22 minimum). `/effects off` hides the track. Use `/ride on` to reapply Ember after a theme preview. Exit restores the previous palette without saving settings; a project override can mask a new Ember selection. Reselect automatic light/dark in `/settings` or restart to resume following the terminal. |
| `/dive [on\|off\|status]` | Show a seven-row dolphin scene (34×22 minimum) without switching themes. Wider panes show a sunrise in light themes (50+ columns) or a crescent moon in dark themes (40+ columns). `/ride` and `/dive` replace each other for this session. Both follow typing and recent model output speed, not completion percentage. `/effects off` hides either scene. |
| `/snake` | Play Snake inside an inline TUI panel (best score saved to `<TEA_HOME>/snake-state.json`) |
| `/novel [<path> \| list]` | Read local `.txt` novels inline (UTF-8/GB18030, chapter TOC, bookshelf in `<TEA_HOME>/novel-state.json`) |
| `/fm [play \| pause \| resume \| stop \| next \| prev \| vol <0-100> \| mute \| search <q> \| add <url> [name] \| fav \| list \| status]` | Listen to internet FM radio in the background with curated coding/focus presets, Radio Browser directory search, custom URLs, live ICY track titles, below-editor status strip, and state saved to `<TEA_HOME>/fm-state.json` (zero-dependency native audio on macOS/Windows; probes `mpv`/`ffplay`/`cvlc`/`gst-play-1.0`/`mpg123` on Linux) |
| `/pomo` (`/pomodoro`) `[start [min] [label] \| break [short\|long] [min] \| next \| pause \| resume \| skip \| reset \| stop \| label \| preset \| config \| bell \| stats \| status]` | Run a background Pomodoro timer with a live below-editor countdown strip, inline Timer/Presets/Stats panel, optional terminal bell & Power Mode focus fireworks, and atomic persistence in `<TEA_HOME>/pomo-state.json` |
| `/polish [light \| struct \| raw \| status \| model [provider/model \| reset]] [text]` | Semantically polish the current editor draft (or inline text) using workspace filenames, `/skill:` catalog, `/plan` phase, recent turn context, and custom dictionary; pick polish model interactively via `/polish model`, press `s` to skip in-flight polish, and toggle losslessly between polished and raw text without auto-sending |
| `/voice [setup \| start \| stop \| cancel \| status \| preset \| hold \| model \| url \| key-env \| lang \| style \| auto-polish \| dict]` | Hold-Space Push-to-Talk & tap-to-record in-memory voice dictation with 2-row OKLCH acoustic spectrum & shimmer effects, interactive `/voice setup` panel (provider badges, polish model picker, live mic/STT test), DeepSeek ASR (`/v1/tools/asr`) + OpenAI-compatible STT (`groq`/`openai`/`siliconflow`/`local`), 1-key `r` retry on STT failure, `/fm` auto-pause, and automatic semantic polish |
| `/tr` (`/translate`) `[<lang> <text> \| --to <lang> <text> \| draft \| raw \| reply [n] \| model \| lang \| style \| glossary \| history \| status]` | Built-in zero-prompt-footprint inline streaming translator: open a quick lookup panel (code-aware `zh ↔ en` auto-detection, themed Markdown, `v` comparison view, `y` copy, `i` insert, in-memory history), translate editor drafts in place without auto-sending (lossless `F7` / `/tr raw` toggle), or click `[tr]` under any assistant reply (or run `/tr reply`) while preserving code blocks |

### Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+L` | Open grouped `/model` picker (`Ctrl+R` inside picker force-refreshes catalogs) |
| `Ctrl+\` | Toggle docked `/btw` console (compatibility aliases: ``Ctrl+` ``, `Alt+/`) |
| `Shift+Tab` | Toggle compact/tall height inside `/btw` and `/plan` panels |
| `Ctrl+O` | Expand/collapse tool cards and collapsible notices |
| `Ctrl+T` | Expand/collapse thinking blocks globally |
| `Tab` / `→` | Accept ghost-text suggestion (`Tab` again cycles candidates; double-`Tab` on empty prompt requests suggestions on demand) |
| Double-`Esc` | Open `/rewind` when the prompt editor is empty (single `Esc` dismisses a visible ghost suggestion first) |
| `#` / `/skill:` | Inline autocomplete for past session references (`#ref:...`) and mounted skills |
| Hold `Space` / `Ctrl+;` (`F4` / `Alt+M`) | Hold `Space` for Push-to-Talk (release to transcribe; toggle via `/voice hold`), or tap `/voice` / `Ctrl+;` (`Enter`/`Space` stops & polishes, `r` keeps raw, `Esc` cancels; `s` skips in-flight polish, `r` retries failed STT) |
| `Ctrl+.` (`F3` / `Alt+L`) | Semantically polish the current editor draft (`/polish`) |
| `Ctrl+,` (`F2` / `Alt+R`) | Toggle between polished draft and raw transcript (`/polish raw`) |
| `Ctrl+'` (`F6` / `Alt+T`) | Translate the current editor draft in place (or open `/tr` panel when editor is empty) |
| `F7` (`Alt+Shift+T`) | Toggle losslessly between translated draft and original draft (`/tr raw`) |

### Environment Variables

| Variable | Purpose |
|---|---|
| `TEA_HOME` | Override isolated profile directory (default `~/.tea`, injected as `PI_CODING_AGENT_DIR`) |
| `TEA_CONFIG` | Override shared Layer 2 config path (default `<TEA_HOME>/tea.config.json`) |
| `TEA_PI_BIN` | Override bundled Pi binary with a custom local executable path |
| `TEA_MCP_BIN` | Override bundled `tea-mcp` binary path |
| `TEA_MCP_HOME` | Override `tea-mcp` bridge/state directory (default `~/.tea` leaves it unset to share standalone `tea-mcp` sessions & Keychain; custom `TEA_HOME` profiles scope it to `<TEA_HOME>/mcp-state`) |
| `TEA_GUARD_BIN` | Override bundled `tea-guard` binary path |
| `TEA_MEMORY_BIN` | Override bundled `tea-memory` binary path |
| `TEA_MEMORY_HOME` | Override `tea-memory` data directory (default `~/.tea-memory`) |
| `TEA_WORKFLOW_BIN` | Override bundled `tea-workflow` binary path |
| `TEA_LENS_BIN` | Override bundled `tea-lens` binary path |
| `TEA_LENS_HOME` | Override `tea-lens` daemon state directory (default `~/.tea` leaves it unset to share one warm daemon; custom `TEA_HOME` scopes it to `<TEA_HOME>/lens-state`) |
| `TEA_HTML_BIN` | Override `tea-html` native WebView executable path used by `/html` and `html_view` |
| `TEA_FM_PLAYER` | Override `/fm` audio backend (`avfoundation`, `powershell`, `mpv`, `ffplay`, `cvlc`, `gst-play`, `mpg123`; fails closed if unavailable) |
| `TEA_FM_PLAYER_BIN` | Override `/fm` audio player executable path |
| `TEA_VOICE_RECORDER` | Override `/voice` audio recorder backend (`sox`, `ffmpeg`, `pw-record`, `arecord`; fails closed if unavailable) |
| `TEA_VOICE_RECORDER_BIN` | Override `/voice` audio recorder executable path |
| `TEA_VOICE_INPUT_DEVICE` | Override `/voice` microphone input device name |
| `HERDR_BIN_PATH` | Override `herdr` executable path used by `tea doctor --install-herdr` |
| `TEA_NO_AUTO_UPDATE` | Set to `1` (`true`/`yes`) to disable startup update check notifications (also skipped under `CI` and `VITEST`) |
| `TEA_PROMPT_SUGGESTIONS` | Override next-message ghost-text suggestion mode (`on`, `manual`, or `off`) |
| `BASH_DEFAULT_TIMEOUT_MS` | Default `bash`/`powershell` tool timeout in milliseconds when omitted (default `120000` / 120s) |
| `BASH_MAX_TIMEOUT_MS` | Maximum `bash`/`powershell` tool timeout cap in milliseconds (default `600000` / 600s) |
| `PI_OFFLINE` | Skip network catalog refreshes in `/model` and `/model sync` |
| `npm_config_registry` | Override HTTPS npm registry URL used by `tea update` and `/autoupdate` |

## Security Boundaries & Known Limitations

- **Upstream Pi Integrity**: `@futuretea/tea` invokes the unmodified upstream `@earendil-works/pi-coding-agent` runtime without forking or patching Pi core. Provider authentication and usage remain governed by upstream Pi and each provider's terms of service.
- **Profile Isolation**: `tea` never silently reads or mutates `~/.pi/agent`.
- **Secret Redaction**: High-confidence secrets (PEM private keys, AWS/GitHub/API/Slack tokens) are blocked before file writes without echoing plaintext.
- **Side-Session & Workflow Boundaries**:
  - **Built-in `/btw`**: Enforces live runtime guardrails (`/readonly`, `protectedPaths`, `secretDrop`, `gitWriteAuth`) and unconditionally blocks `git commit`; `/btw ask` restricts tools strictly to read-only. `before_settle` gate mutation propagation applies to main-session turns and subagents rather than `/btw` side chats.
  - **Built-in `/plan`**: Manages its private draft while keeping project files read-only; if `/readonly on` is also enabled, writes remain blocked globally until `/readonly off`.
  - **Bundled `/goal`**: Runs inside the main session so Tea's guardrails and gates remain enforced; automatic continuations can trigger repeated paid turns up to configured safety/budget limits.
- **Known Limitation (Command Pattern Guardrails)**: Read-only mode and Git write interception act as a cooperative seatbelt inspecting tool names and shell command syntax rather than an OS sandbox. Indirect writes inside opaque helper scripts rely on OS permissions, disabling `bash` (`readonly` subagent capability / `/btw ask`), and external gates.

## Troubleshooting

- **Config, model, or web errors at startup**: Run `tea doctor` (or `tea doctor --json`). It exits `1` on corrupt JSON, missing `onMissing: "block"` gate binaries, misconfigured explicit `web` settings, or unresolved/unauthenticated subagent, routing, or advisor models.
- **Repository gate blocked as untrusted**: Run `tea trust approve` in the repository root and confirm with `tea trust list`.
- **`Security strip` warning from `.tea/config.json`**: Move non-gate settings (`mounts`, `subagents`, `team`, `routing`, `advisor`, `web`, `voice`, `guardrails`, `compactionCache`, `display`, `piSettings`) to `~/.tea/tea.config.json` or `~/.tea/tea.local.json`.
- **Prefer bundled `tea-stack` over `~/.agents`**: Set `"mounts": { "useUserAgents": false }` in `~/.tea/tea.config.json` and restart `tea`.

## Development & Verification

### Local Source Install

```bash
pnpm install
pnpm build

# Option A: link globally via pnpm
pnpm link --global

# Option B: symlink directly into a directory already on your PATH
ln -sf "$(pwd)/dist/cli/main.js" ~/.local/bin/tea
```

### Offline Verification

```bash
pnpm run verify:release
```

`verify:release` runs `pnpm build`, `pnpm run typecheck`, `pnpm run lint`, `pnpm test` (with outbound network access denied by default and real VT100 `@xterm/headless` TUI assertions), `pnpm run self-check`, `tea-guard` (when installed), `scripts/pre-commit-leak-guard.mjs`, and a strict `npm pack --dry-run` tarball whitelist check.

Optional local anti-leak guard: create a gitignored `.tea-local-denylist` (one pattern per line) and run `node scripts/pre-commit-leak-guard.mjs` before committing.

## License

[Apache-2.0](./LICENSE)
