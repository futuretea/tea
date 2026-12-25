# `@futuretea/tea`

Open-source CLI wrapper and extension kit built on top of [`@earendil-works/pi-coding-agent`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) (`1.9.1`, never patched or forked).

`tea` gives teams an isolated Pi profile (`~/.tea` by default), non-invasive external rules/skills/agents & pack mounting, synchronous runtime guardrails (read-only mode, Git write auth, secret drop, protected paths), and a generic external Gate CLI engine backed by Pi's project-path trust store. It also ships role-capable isolated subagents (single and parallel read-only), a guarded `/btw` docked console, `/rewind` checkpoints, `/tasks` background processes, grouped `/model` selection, plus bundled `/plan` and `/goal` workflows.

## Requirements

- Node.js `>= 22.19.0`
- pnpm `>= 10` (for local development)

## Installation

### Global install (npm)

```bash
npm install -g @futuretea/tea
# or
pnpm add -g @futuretea/tea
```

### Local source install (for development)

```bash
pnpm install
pnpm build

# Option A: link globally via pnpm
pnpm link --global

# Option B: symlink directly into a directory already on your PATH
ln -sf "$(pwd)/dist/cli/main.js" ~/.local/bin/tea
```

## Quick Start

```bash
# Initialize isolated ~/.tea profile (does NOT silently read ~/.pi/agent)
tea init

# Optional: explicitly copy existing Pi auth.json with 0600 permissions
tea init --import-pi-auth

# Authenticate a provider (or launch `tea` and run `/login` interactively)
tea auth login <provider> [--api-key]

# Verify environment, Pi runtime, profile, gates, mounts, and project trust
tea doctor

# View Tea CLI commands, env vars, and slash commands (zero side effects)
tea --help

# Show Tea and bundled Pi runtime versions (zero side effects)
tea --version

# Pass through directly to Pi (100% compatible with Pi flags & subcommands)
tea
```

## Command Reference

### CLI Commands

| Command | Purpose |
|---|---|
| `tea init [--import-pi-auth]` | Initialize isolated `<TEA_HOME>` (`~/.tea`) without silently reading `~/.pi/agent` |
| `tea doctor [--json] [--install-herdr]` | Inspect Node, Pi runtime, profile, config sources, mounts, guardrails, gates, trust, web search backend, and configured subagent/routing/advisor models (exits `1` on blocking errors such as corrupt config/trust JSON, missing `onMissing: "block"` gate binaries, misconfigured explicit `web` settings, or unresolved/unauthenticated subagent, routing, or advisor models). With `--install-herdr` (incompatible with `--json`), explicitly installs Herdr's official Pi status integration into `<TEA_HOME>/extensions` by running Herdr's own `herdr integration install pi` (prefers `HERDR_BIN_PATH`, falls back to `herdr` on `PATH`), refusing symlinked targets and verifying the managed file exists afterward; session startup never writes extensions automatically |
| `tea trust <list\|approve [path]\|revoke [path]>` | Manage `<TEA_HOME>/trust.json` project approvals for repo gates (`approve` previews repo gate commands) |
| `tea update [--check] [--force]` | Check npm for a newer stable `@futuretea/tea` release and upgrade via the matching global package manager (`npm` or `pnpm`) |
| `tea mcp [args...]` | Run bundled [`@futuretea/tea-mcp`](https://github.com/futuretea/tea-mcp) MCP CLI client (`tea-mcp` is also on `PATH` inside sessions) |
| `tea guard [args...]` | Run bundled [`@futuretea/tea-guard`](https://github.com/futuretea/tea-guard) architecture & entropy gate CLI (`tea-guard` is also on `PATH` inside sessions) |
| `tea workflow [args...]` | Run bundled [`@futuretea/tea-workflow`](https://github.com/futuretea/tea-workflow) declarative passive workflow control-plane CLI (`tea-workflow` is also on `PATH` inside sessions) |
| `tea --help` / `tea <cmd> --help` | Print zero-side-effect help for Tea CLI or owned subcommands |
| `tea --version` / `tea -v` | Print zero-side-effect Tea and Pi runtime versions (e.g. `tea 0.13.0 (pi 1.9.1)`) |
| `tea [pi-args...]` | Pass through directly to bundled Pi (e.g. `tea auth login <provider>`, `tea -p "..."`) |

### In-Session Slash Commands

| Command | Purpose |
|---|---|
| `/readonly [on\|off\|status]` | Toggle session read-only guardrail (strict on `write`/`edit`, cooperative seatbelt on `bash` allowing interpreters & literal `/tmp/...` redirections; shows `[READONLY]` in footer, persisted across `/reload`) |
| `/git-allow [--once\|status\|clear]` | Authorize or clear one Git write command in the current session |
| `/gate [run\|status\|bypass --once "<reason>" [--trigger pre_commit\|before_settle]\|bypass clear]` | Run external gates or issue/clear a single-use audited bypass |
| `/footer [compact\|detailed\|on\|off\|status]` | Switch compact vs detailed TUI footer & per-turn telemetry (default: `compact`) |
| `/tools [compact\|expanded\|default <compact\|expanded>\|default thinking <collapsed\|expanded>\|copy [cmd\|output\|both]\|status]` | Toggle compact bullet tool timeline vs tech-blog code-block cards (visually separated command/output sections, strict visual-line 2-level preview `8 -> 40` lines configurable via `display.maxToolLines`, clickable `[copy]` badges & `/tools copy` for 100% full text), or persist default `display.tools` / `display.thinking` to `tea.local.json` (`verbose` works as an alias for `expanded`) |
| `/suggestions [on\|off\|status]` | Toggle or inspect next-message ghost-text input suggestions (`Tab` accepts, `Esc` dismisses on empty prompt; saved to `tea.local.json`) |
| `/clear` | Start a new session (alias for Pi `/new`) |
| `/rewind` (or double-`Esc` when empty) | Rewind conversation and/or workspace files via an isolated shadow Git checkpoint store (`<TEA_HOME>/rewind/`) |
| `/tasks` (alias `/bg`) `[run <cmd>\|list\|logs <id>\|stop <id\|all>\|clear]` | Inspect live logs and manage detached background shell processes (`sh-N`) |
| `/model [query \| refresh \| sync [provider]]` (or `Ctrl+L`) | Open grouped model picker (`Ctrl+R` force-refreshes catalogs), cascade effort selection, force-refresh `pi.dev` catalogs (`/model refresh`), or sync new models from a provider's `/v1/models` into `<TEA_HOME>/models.json` (`/model sync [provider]`) |
| `/effort [<level> \| status]` | Switch main-session reasoning effort (interactive picker or direct level; alias for Pi `/thinking`; on virtual routes prints a `/route pin` hint) |
| `/route [status \| pin <primary\|economy\|auto> \| explain \| help]` | Inspect active two-tier virtual route session cost/turns, pin the current branch to `primary`/`economy`/`auto`, or explain recent routing decisions |
| `/agents [dashboard \| [@<agent>] <prompt> \| bg [@<agent>] <prompt> \| model ... \| effort ... \| resume <id> <prompt> \| steer <id> <msg> \| stop <sa-id> \| history [id] \| list \| help]` | Open inline agents dashboard (live in-place `m`/`e`/`s`/`x`/`c`), configure grouped model/effort overrides, or run/resume/steer/stop isolated subagents |
| `/autoupdate [on \| off \| status \| check]` | Toggle or run read-only `@futuretea/tea` update check notifications (default: on, 24h throttle; run `tea update` to upgrade) |
| `/plan [<prompt> \| show \| approve \| revise [feedback] \| export [path] \| status \| exit]` | Built-in AGY-style read-only Plan Mode with managed `<TEA_HOME>/plans/` artifact, inline review panel, and explicit approval handoff |
| `/goal [<objective> \| status \| pause \| resume \| clear]` | Bundled autonomous single-objective goal loop (`@narumitw/pi-goal`, explicit `goal_complete`/`goal_blocked`/`goal_wait` tools) |
| `/btw [question \| ask \| new \| tangent \| inject \| summarize \| clear]` | Built-in guarded side conversation in an inline docked bottom console (``Ctrl+` `` or `Alt+/` toggles console, `Shift+Tab` toggles height; `/btw ask` is read-only; `/inject`/`/summarize`/`/clear` also work inside the drawer) |
| `/workflow` (alias `/wf`) `[list\|show\|new\|save\|run\|status\|answer\|amend\|stop\|resume\|attach\|detach]` | Inline TWL workflow dashboard & CLI orchestration (`[project]` > `[user]` > `[pack]` > `[builtin]`, free-text `/wf run <name> <goal>`, `<param>=` Tab completion, lightweight Launch Sheet, controlled agent start via `workflow_step(action="start")`, live footer badge, above-editor progress widget, and `run.json`/`.run.lock` write protection) |
| `/web [status \| on \| off \| auto \| provider <auto\|deepseek\|kimi\|glm>]` | Inspect or toggle native `web_search` / `web_fetch` provider settings (persists to Layer 3 `tea.local.json`) |
| `/advisor [on \| off \| status \| reset \| ask <question> \| <provider/model> [effort]]` | Configure, toggle, or manually consult the native single-shot Model Advisor |
| `/todo [show \| clear \| export [name] [--scope project\|user] [--overwrite]]` | Inspect, clear, or export the branch-local session todo task graph to a validated `.twl` workflow |
| `/context` | Open a read-only inline breakdown of active context tokens (system prompt, instruction files, skills, tools, messages, thinking, tool I/O, and summaries) with drill-down inspection |
| `/ref [query \| <id> [prompt] \| list \| remove <id> \| clear \| help]` (or type `#` in prompt) | Pick & insert inline `#ref:...` historical session references directly while typing (`#`), or manage attached sessions (`Current` / `All Projects` / `Attached` tabs, pinned attached items, live toggle, `Ctrl+P` preview, `Ctrl+X` clear) inspected on demand via `read_referenced_session` |
| `/snake` | Play Snake inside an inline TUI panel (`↑↓←→`/`WASD`/`hjkl` move, `Space` pause, `r` restart, saves best score to `<TEA_HOME>/snake-state.json`) |
| `/novel [<path> \| list]` | Read local `.txt` novels inside an inline TUI panel with UTF-8/GB18030 decoding, searchable chapter TOC (`t`/`Tab`, `/`), CJK wrapping, and saved bookshelf progress (`<TEA_HOME>/novel-state.json`) |
| `/html <file>` | Open and interact with a workspace HTML file inline inside the terminal via headless Chromium + Kitty/iTerm2 graphics (`html_view` tool also supports agent-rendered interactive HTML UIs with `window.tea.submit()`/`cancel()`) |

### Environment Variables

| Variable | Purpose |
|---|---|
| `TEA_HOME` | Override isolated profile directory (default `~/.tea`, injected as `PI_CODING_AGENT_DIR`) |
| `TEA_CONFIG` | Override shared config path (default `<TEA_HOME>/tea.config.json`) |
| `TEA_PI_BIN` | Override bundled Pi binary with a custom local executable path |
| `TEA_MCP_BIN` | Override bundled `tea-mcp` binary with a custom local executable path |
| `TEA_GUARD_BIN` | Override bundled `tea-guard` binary with a custom local executable path |
| `TEA_WORKFLOW_BIN` | Override bundled `tea-workflow` binary with a custom local executable path |
| `TEA_HTML_VIEW_CHROME_BIN` | Override system Chromium/Chrome executable path used by `/html` and `html_view` |
| `TEA_NO_AUTO_UPDATE` | Set to `1` (`true`/`yes`) to disable startup update check notifications (also skipped under `CI` and `VITEST`) |
| `BASH_DEFAULT_TIMEOUT_MS` | Default `bash`/`powershell` tool timeout in milliseconds when omitted (default `120000` / 120s) |
| `BASH_MAX_TIMEOUT_MS` | Maximum `bash`/`powershell` tool timeout cap in milliseconds (default `600000` / 600s, clamped to Pi SDK's 32-bit timer limit) |

## Layered Configuration

Configuration layers merge in ascending priority:

1. **Built-in defaults** (includes default `tea-guard` gate preset with `onMissing: "warn"`, automatically skipped when the repository has no `tea-guard.yaml` or `.tea-guard.yaml`).
2. **Shared/team layer**: `<TEA_HOME>/tea.config.json` (or `TEA_CONFIG`).
3. **User local layer**: `<TEA_HOME>/tea.local.json`.
4. **Repository layer**: `<repo>/.tea/config.json` (evaluated strictly in-memory per `(teaHome, cwd)` and never synced into `<TEA_HOME>/settings.json`).

Security sanitization on Layer 4 (`<repo>/.tea/config.json`):
- Only top-level `gates` and `protectedPaths` keys are accepted; `piSettings`, `mounts`, `mountsAppend`, `bundledExtensions`, `display`, `promptSuggestion`, `autoUpdate`, `models`, `routing`, `advisor`, `web`, `guardrails`, `subagents`, `trust`, `teaHome`, and unknown keys are stripped with a warning.
- Repository `gates[]` and `protectedPaths[]` are strictly monotonic: they cannot disable or weaken higher-trust rules declared in Layers 1–3. Any new or command-modified repository gate is flagged `requiresTrust: true` and blocked until the project path is trusted via `tea trust approve` (or Pi's project trust prompt).

## Public Extension Contracts

### 1. External Rules, Skills & Pack Mounting (Read-Only, Non-Invasive)

Configure external Markdown rules, skill directories, agent cards, and starter packs in `tea.config.json` or `tea.local.json` without copying or mutating source files:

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

- `mounts.packs`: mount any directory following the conventional root `AGENTS.md`, `rules/*.md`, `skills/`, `agents/`, `prompts/`, `themes/`, and `workflows/*.twl` layout in one line (read-only, non-invasive; Layer 2–3 only).
- `mounts.useUserAgents` (Layer 2–3, default `true`): single switch for shared `~/.agents`. By default (`true`), Tea automatically prefers your `~/.agents` assets: when `~/.agents` has rules (`AGENTS.md` / `rules/*.md`) or agent cards (`agents/*.md`), Tea mounts `~/.agents` in full and disables bundled `tea-stack` (keeping `plan`, `goal`, `teaConfig`, `teaMcp`, `teaGuard`, `teaWorkflow` enabled); when `~/.agents` only has `skills/`, Tea loads `~/.agents/skills/*` (shadowing colliding bundled skills cleanly) while keeping `tea-stack` active; when `~/.agents` does not exist, Tea falls back silently to `tea-stack`. Set `mounts.useUserAgents: false` to stay on pure `tea-stack` and exclude Pi's automatic `~/.agents/skills/*` discovery via `"!**/.agents/skills/**"` in `<TEA_HOME>/settings.json` (explicit `mounts.skills`, `<TEA_HOME>/skills/*`, and trusted project `.agents/skills/*` remain active).
- `mountsAppend` (Layer 3 `tea.local.json`): deduplicated append onto Layer 2 `mounts` arrays (`rules`, `skills`, `agents`, `packs`, `skillTiers`) without replacing them.
- `skillTiers`: `always` (default, injected into system prompt and invocable via `/skill:<name>`), `manual` (hidden from `<available_skills>` while keeping `/skill:<name>` available), and `disabled` (excluded from discovery/prompt and blocked on `/skill:<name>` anywhere in a message). One message may reference multiple `/skill:<name>` tokens at any position (with mid-message `/skill:` TUI autocomplete; fenced/inline code spans and URLs are ignored).
- `nameListFile`: plain-text manifest (supports `#` comments and `@include <name>` relative to the file's directory).
- `skillBudget`: non-blocking advisory warning in `tea doctor` (with CJK-aware token estimate) and on session start when `always` skills exceed thresholds.

### 2. Runtime Guardrails

Configure synchronous tool-call guardrails in Layer 2–3 (`protectedPaths` is also accepted monotonically in Layer 4 `.tea/config.json`):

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
      { "glob": "**/.state/v1/**/state.json", "reason": "Use the controller CLI to update managed state." }
    ]
  }
}
```

- `guardrails.gitWriteAuth` (Layer 2–3, default `false`): opt-in guardrail that requires one-time confirmation (`/git-allow` or TUI confirm) before main-session Git write commands (`git commit`, `git push`, `git reset --hard`, `git tag`, etc.); subagents, `/btw`, and `background_task` unconditionally block `git commit` regardless of this setting, and configured `pre_commit` gates still run on `git commit`.
- `guardrails.protectedPaths`: synchronously blocks `write`/`edit` and shell-level write/delete commands targeting matching paths while allowing reads and controller CLI invocations.
- `guardrails.protectWorkflowState` (Layer 2–3, defaults to `bundledExtensions.teaWorkflow`): protects `twl.run.v1` `run.json` and `.run.lock` state files (including tracked custom `runs_dir` runs and symlink aliases) from direct `write`/`edit` or mutating shell commands across main sessions, subagents, and `/btw`, while allowing `tea-workflow` CLI updates and read-only inspection.
- Optional Layer 2–3 main-session guardrails (all **off** by default; apply to main-session tool execution, not subagent or `/btw` child sessions):
  - `guardrails.redactToolOutput`: redacts high-confidence secrets (including full/truncated PEM private key blocks) in `tool_result` text blocks before they enter model context.
  - `guardrails.staleWriteCheck`: `"off" | "warn" | "block"` — checks whether an existing file was read in the current session and unchanged on disk before `write`/`edit`.
  - `guardrails.runawayGuard`: `boolean | { enabled: boolean; threshold?: number }` — appends a gentle `<tea-runaway-hint>` when the same tool call repeats or fails consecutively within a turn (merges across Layer 2 and Layer 3; `threshold` defaults to `3`, valid range `2`–`10`, with `< 2` ignored and `> 10` clamped to `10`).

### 3. Model Picker, Prompt Suggestions & Auto-Update

Configure custom model groups, ghost-text input suggestions, and startup npm update check notifications in Layer 2–3 (`tea.config.json` / `tea.local.json`; stripped from Layer 4):

```json
{
  "models": {
    "groups": [
      { "name": "Favorites", "models": ["anthropic/claude-sonnet-4*", "openai/gpt-5"] },
      { "name": "Fast", "models": ["*haiku*", "*mini*"] }
    ]
  },
  "promptSuggestion": {
    "enabled": true,
    "model": "provider/optional-fast-model"
  },
  "autoUpdate": {
    "enabled": true
  }
}
```

- `models.groups`: optional custom pinned groups shown ahead of automatic Provider groups in `/model` (`Ctrl+L`), `/agents model`, and the `/agents` dashboard (`m`), supporting exact `provider/modelId`, bare `modelId`, and `*` glob patterns. Opening the picker refreshes remote catalogs in the background (`Ctrl+R` or `/model refresh` force-refreshes past the 4h cache); `/model sync [provider]` queries an authenticated provider's `/v1/models` endpoint, previews newly discovered models with inherited `compat`/`thinkingLevelMap`, and atomically merges confirmed entries into `<TEA_HOME>/models.json`. Selecting a reasoning model cascades into effort selection and prompts once to keep changes session-only or persist defaults to `<TEA_HOME>/settings.json`.
- `promptSuggestion`: next-message ghost-text input suggestions shown in the empty TUI composer (and `/btw` console) after settled turns (`enabled` defaults to `true`; `Tab` fills the editor without sending; `/suggestions [on|off|status]` persists toggles to `tea.local.json`). Main-session suggestions can also recommend enabled `/skill:<name>` commands (filtered against `disabled` rules and whitelist-validated). Uses the active session model at its lowest thinking tier (`reasoning: "minimal"`, omitted for non-reasoning models), or an optional `promptSuggestion.model` override (fail-closed if unresolved/unauthenticated, never silently falling back to the main model).
- `autoUpdate`: enabled by default (`true`); checks npm asynchronously (read-only) on interactive TUI startup (throttled to 24h on success / 1h on error via `<TEA_HOME>/update-state.json`, skipped under `CI`, `VITEST`, or `TEA_NO_AUTO_UPDATE=1`) and notifies you when a newer stable `@futuretea/tea` release is available. Run `tea update` in your terminal to upgrade using the matching global `npm` or `pnpm` installation (or toggle/check in-session via `/autoupdate [on|off|status|check]`).
- `web`: native `web_search` and `web_fetch` read-only tools backed by standalone REST APIs from DeepSeek (`/v1/tools/search`, `/v1/tools/fetch`), Kimi/Moonshot Open Platform (`/v1/tools/search`, `/v1/tools/search_pro`, `/v1/tools/fetch`; excludes `kimi-coding`), and GLM/BigModel/Z.AI (`/api/paas/v4/web_search`, `/api/paas/v4/reader`). Defaults to `enabled: "auto"`—automatically reusing existing Pi auth or env keys (`DEEPSEEK_API_KEY`, `MOONSHOT_API_KEY`, `ZHIPU_API_KEY`, `ZAI_CODING_CN_API_KEY`, `ZAI_API_KEY`) with zero tool footprint when unconfigured, propagating cleanly into `/readonly`, `/plan`, subagents, and `/btw`, and failing loud on misconfiguration (startup notice + `tea doctor`) or runtime errors without silent fallback. Manage in-session via `/web [status|on|off|auto|provider <auto|deepseek|kimi|glm>]`.

### 4. External Gate CLI Contract (`0` / `1` / `2`)

Any CLI tool following the standard exit-code contract can be wired into `before_settle`, `pre_commit`, or `/gate`:
- Exit `0`: passed
- Exit `1`: policy/code violation (blocks; triggers bounded auto-remediation before settle)
- Exit `2` / other non-zero / timeout: environment or config error (fail-closed)
- `ENOENT`: warns non-blockingly only when `onMissing: "warn"` (such as the default `tea-guard` preset); otherwise blocks

In-session gate commands: `/gate [run|status|bypass --once "<reason>" [--trigger pre_commit|before_settle]|bypass clear]` (see [Command Reference](#command-reference) for all CLI and slash commands).

### 5. Project Trust (`<TEA_HOME>/trust.json`)

Before any repository-declared custom gate executes, `tea` verifies that the repository path (or a trusted ancestor folder) is explicitly approved in Pi's native `ProjectTrustStore` (`<TEA_HOME>/trust.json`, fail-closed on missing/untrusted entries or corrupt store). Projects already trusted in Pi's TUI are honored automatically; editing gate scripts inside a trusted repo does not require re-approval:

```bash
tea trust list
tea trust approve [path]
tea trust revoke [path]
```

### 6. Isolated Role-Capable Subagents

Mount portable Markdown agent cards (`*.md` with frontmatter `name`/`description` + role body) via `mounts.agents` and assign per-role capability policies via `subagents.profiles` (Layers 2–3 only; Layer 4 project configs cannot mount agents or escalate capabilities):

```json
{
  "subagents": {
    "defaultCapability": "readonly",
    "defaultModel": "provider/default-subagent-model",
    "defaultEffort": "medium",
    "profiles": {
      "review": { "capability": "readonly-shell", "model": "provider/model-id", "effort": "high", "skills": ["review-checklist"] },
      "verify": { "capability": "shell" },
      "coding": { "capability": "write" }
    }
  }
}
```

- **Capability defaults**: anonymous calls default to `readonly`. User-mounted agent cards default to `write`; the bundled `code-reviewer` defaults to `readonly-shell`. An explicit profile `capability` overrides card frontmatter, which overrides the default.
- **Configured capability tiers**:
  - `readonly`: `read`/`grep`/`find`/`ls`
  - `readonly-shell`: `read`/`grep`/`find`/`ls`/`bash` with read-only command guards forced on (allows `git diff`/`git log`/`pnpm test` while blocking mutating shell commands, `edit`/`write`, and `git commit`)
  - `shell`: `read`/`grep`/`find`/`ls`/`bash` (no `edit`/`write`; inherits `protectedPaths`, `gitWriteAuth`, `readonly`)
  - `write`: `read`/`grep`/`find`/`ls`/`edit`/`write`/`bash` (inherits `protectedPaths`, `secretDrop`, `gitWriteAuth`, `readonly`, and propagates mutations to parent `before_settle` gates)
- **Per-role & session model/effort overrides**: configure optional `subagents.defaultModel` / `subagents.defaultEffort` and per-role `model` (`"<provider>/<modelId>"` or bare `"<modelId>"`) / `effort` (`off` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`), or switch them live in-session via `/agents model` and `/agents effort` (or live in-place `m`/`e` inside `/agents`, with grouped model picker, cascading effort selection, and optional save to `tea.config.json` or `tea.local.json`). Resolution order is `session @<role> override > profile config > session default > config default > parent session`. Missing or unauthenticated configured/overridden models fail closed instead of silently falling back to the parent model.
- **Strict isolation**: every subagent runs in an in-memory isolated session with project trust disabled, non-nested execution, zero ambient skills/extensions/context files, no default turn cap (configurable optional `maxTurns`), and default timeout `24h`.
- **On-demand & profile skill grants**: configure default role skills via `subagents.profiles.<role>.skills` or pass `skills: ["<skill-name>"]` to `subagent` to inject only the requested allowed skills (respects `skillTiers`; `disabled` skills are rejected).
- **Parallel read-only fan-out**: call `parallel_readonly_subagents` with `tasks: [...]` (default concurrency `6`, no artificial hard task/concurrency cap) for concurrent code/security/structure reviews with grouped tree progress cards and deterministic ordered summaries.
- **Read-only capability ceiling**: in parallel tasks and delegated workflow nodes with `readonly = true`, `shell` and `write` run as `readonly-shell`, retaining guarded Bash without `edit` or `write`. `readonly` and `readonly-shell` are unchanged. The Bash guard is not an OS sandbox; use `readonly` to disable Bash. `background: true` still rejects `shell` and `write`.
- **Collapsible TUI cards & live telemetry**: `subagent`, `parallel_readonly_subagents`, and manual `/agents` / `/agents bg` runs render collapsible tree cards (`⎿` / `├─` / `└─`) with live redacted tool steps, token counts, duration, a live below-editor active-subagents strip that clears on completion, live steps/tokens/preview inside `/agents`, and `Ctrl+O` expansion for full traces.
- **Same-session `resume` & history inspector**: every completed or mid-run-errored/aborted run (including children of `parallel_readonly_subagents` with completed tool turns) receives a session-scoped run ID (e.g. `code-review-1`). Pass `resume: "code-review-1"` to `subagent` (or run `/agents resume code-review-1 <prompt>`) to continue the same conversation preserving prior completed tool progress while enforcing current guardrails and role ceilings; run `/agents` or `/agents history [id]` to inspect recent session runs.
- Tools & commands: `subagent` (`executionMode: "sequential"`, supports `agent`, `prompt`, `resume`, `skills`, `background`), `parallel_readonly_subagents` (`executionMode: "parallel"`, read-only batch), and `/agents` (see [Command Reference](#command-reference)).

### 7. Interactive TUI Workflows (`/btw`, `/rewind`, `/tasks`, `ask_user`, `/plan`, `/goal`)

- **Multi-Turn Side Conversations (`/btw`)** — built-in Tea-native docked bottom console (pushes the main transcript upward instead of covering the latest output, sharing the main session's colored `>` prompt, single-line thinking, 4-state grouped bullet tool timeline, turn duration summaries, and `Tab`-accepted next-message ghost suggestions; ``Ctrl+` `` or `Alt+/` toggles console, `Shift+Tab` toggles height):
  - `/btw ask [question]`: **recommended default** — inherits main-session context and restricts tools strictly to read-only (`read`/`grep`/`find`/`ls`).
  - `/btw [question]`, `/btw new [question]`, `/btw tangent [question]` (contextless): contextual or fresh side session governed by Tea's guardrails (`/readonly`, `protectedPaths`, `secretDrop`, `git commit` block).
  - `/btw inject` / `/btw summarize` / `/btw clear` (or `/inject`, `/summarize`, `/clear` inside the drawer): hand off the side thread or its summary back to the main agent, or clear the thread.
- **Workspace & Conversation Rewind (`/rewind` or double-`Esc` when empty)** — captures pre-turn file snapshots in an isolated bare shadow Git repository under `<TEA_HOME>/rewind/` without modifying the repository's `.git/index`, `HEAD`, branches, or stash. Offers restoring code+conversation, conversation only, code only, or summarizing from a checkpoint; excludes `.gitignore`d files, `protectedPaths`, submodules, and `.tea-workflow/runs/**`; degrades to conversation-only outside Git repositories; and blocks file restoration while `/readonly` or `/plan` (`planning`/`reviewing`) is active.
- **Managed Background Processes (`/tasks`, `/bg`, and `background_task` tool)** — starts and tracks detached shell process groups (`sh-N`) with live auto-tailing logs, secret redaction, guardrail and `protectedPaths` enforcement, unconditional `git commit` blocking, and automatic process-group cleanup when `tea` exits. `background_task` `start` also accepts optional `wakeOnExit: true` (default `false`) to trigger a single `followUp` model turn with the task summary and redacted tail logs when a process exits naturally (non-zero exits included); manual `stop` and session switch/shutdown never trigger a wake turn.
- **Structured Clarifying Questions (`ask_user` tool)** — lets the agent ask 1–4 single- or multi-choice questions (with optional `recommended` badges and inline `Other…` input) inside an inline TUI panel; fails closed outside interactive TUI mode and is also used for clarifying tradeoffs during `/plan`.
- **Built-In Plan Mode (`/plan`)** — Tea-native collaborative planning workflow: run `/plan <prompt>` (or `/plan`) to research the repository read-only while authoring a private Markdown plan under `<TEA_HOME>/plans/<planId>/plan.md`. Project `write`/`edit` calls, write-capable subagents, background mutations, workflow writes, `/btw` writes, and `/rewind` file restores are strictly blocked until approval, while `bash` uses a cooperative seatbelt blocking explicit file-writing commands and non-`/tmp` redirections (allowing read-only commands, scripting interpreters, `<TEA_HOME>/plans/<planId>/...` redirections during planning, and absolute literal `/tmp/...` redirections). When the agent calls `plan_submit`, an inline bottom review panel opens (`y`/`Enter` approve & execute, `r` request revisions, `e` export to a project path, `Esc` dismiss); `/plan show|approve|revise|export|status|exit` work in both TUI and headless sessions.

`tea` also bundles one MIT-licensed Pi 1.x extension via Pi's native `-e` mechanism (isolated to `<TEA_HOME>` via Pi's `getAgentDir()`):

- **Autonomous Goal Loop (`/goal`)** — bundled [`@narumitw/pi-goal`](https://github.com/narumiruna/pi-extensions) (MIT): run `/goal <objective>` to keep Pi advancing a single session-scoped objective across settled idle boundaries until it explicitly calls `goal_complete`, `goal_blocked`, or `goal_wait`, or hits configurable safety/token limits (run `/goal` for interactive manager & settings at `<TEA_HOME>/pi-goal.json`). All tool calls run in the main session and remain governed by Tea's guardrails and gates.

### 8. Built-In Default Stack (`tea-config`, `tea-stack`, `tea-mcp`, `tea-guard`, `tea-workflow`)

Out of the box, `tea` bundles and enables:
- **`tea-config`** (built-in, Apache-2.0): bundled `tea-config` skill + schema reference to guide users through inspecting, diagnosing (`tea doctor`), and safely editing Tea's 4-layer config (`tea.config.json`, `tea.local.json`, `.tea/config.json`, `piSettings`), mounts, guardrails, subagents, gates, and project trust.
- **`tea-stack`** ([`futuretea/tea-stack`](https://github.com/futuretea/tea-stack), MIT): ~5 KB baseline rules, 5 workflow skills (`using-tea-stack`, `write-plan`, `debug`, `review-code`, `feature-ready`), and the `code-reviewer` subagent defaulting to `readonly-shell`.
- **`tea-mcp`** ([`@futuretea/tea-mcp`](https://github.com/futuretea/tea-mcp), Apache-2.0): prebuilt cross-platform MCP CLI client exposed via `tea mcp [...]`, automatically available on `PATH` inside `tea` sessions and paired with the bundled `tea-mcp` skill for low-token progressive MCP discovery.
- **`tea-guard`** ([`@futuretea/tea-guard`](https://github.com/futuretea/tea-guard), Apache-2.0): prebuilt cross-platform architecture & entropy gate CLI exposed via `tea guard [...]`, wired as the default `before_settle`/`pre_commit`/`manual` gate (auto-skipped in repositories without `tea-guard.yaml` or `.tea-guard.yaml`), automatically available on `PATH` inside `tea` sessions, and paired with the bundled `tea-guard` skill.
- **`tea-workflow`** ([`@futuretea/tea-workflow`](https://github.com/futuretea/tea-workflow), Apache-2.0): prebuilt cross-platform passive TWL workflow control-plane CLI exposed via `tea workflow [...]`, automatically available on `PATH` inside `tea` sessions, paired with the bundled `tea-workflow` skill, multi-tier workflow discovery/authoring/execution (`/workflow` / `/wf` with free-text `/wf run <name> <goal>`, `<param>=` Tab completion, lightweight Launch Sheet, `workflow_draft`, `workflow_step` with user-confirmed `action="start"` and unforgeable pre-execution subagent identity binding), passive `twl.run.v1` TUI progress observation, and automatic `run.json`/`.run.lock` write protection.

For `/skill:tea-guard` workflows, the bundled skill also ships an offline [configuration reference](packs/tea-guard/skills/tea-guard/references/configuration.md), a pure-inspection [reuse review guide](packs/tea-guard/skills/tea-guard/references/reuse-review.md), and optional mutation-testing guides for [Go](packs/tea-guard/skills/tea-guard/references/go-mutation.md) and [TypeScript with Vitest](packs/tea-guard/skills/tea-guard/references/ts-mutation.md). Both mutation runners execute project code. Use a trusted installation outside the target and an authorized isolated job. Installing Tea, mounting the skill and running the default static gates never start these runners or download their dependencies.

All five bundled packs sit at **lowest mount priority** (any user-mounted skills or agent cards with the same name take precedence), and any bundled extension or pack (`plan`, `goal`, `teaConfig`, `teaStack`, `teaMcp`, `teaGuard`, `teaWorkflow`, all default `true`) can be disabled independently in `~/.tea/tea.config.json` or `~/.tea/tea.local.json`:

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
    "teaWorkflow": true
  },
  "subagents": {
    "profiles": {
      "code-reviewer": {
        "model": "provider/model-id",
        "effort": "high"
      }
    }
  }
}
```

- You can still mount an external checkout or custom fork directly via `mounts.packs: ["~/tea-stack"]`.

### 9. Opt-In Smart Model Routing (`routing.routes`)

Configure native two-tier virtual models (`tea/<id>`) in Layer 2 (`<TEA_HOME>/tea.config.json`) or Layer 3 (`<TEA_HOME>/tea.local.json`) only. Layer 4 (`.tea/config.json`) strips `routing` with a security warning, and zero virtual models are registered when `routing.routes` is unconfigured. Both cross-model routing (`economy` / `primary` / `fallback` / optional `classifier`) and same-model dual-effort routing (`low` vs `high`) are supported:

```json
{
  "routing": {
    "routes": [
      {
        "id": "auto",
        "name": "Auto (Haiku / Sonnet)",
        "economy": { "model": "anthropic/claude-haiku-4-5", "effort": "off" },
        "primary": { "model": "anthropic/claude-sonnet-4-6", "effort": "high" },
        "fallback": ["openai/gpt-5"],
        "classifier": { "model": "anthropic/claude-haiku-4-5", "timeoutMs": 3000 },
        "primarySkills": ["review-code"],
        "primaryPatterns": ["migration", "security"]
      },
      {
        "id": "auto-effort",
        "name": "Sonnet Dual Effort",
        "economy": { "model": "anthropic/claude-sonnet-4-6", "effort": "low" },
        "primary": { "model": "anthropic/claude-sonnet-4-6", "effort": "high" }
      }
    ]
  }
}
```

- **Selection & lifecycle**: Pick `tea/<id>` in `/model` (effort is managed per route tier, so `/model` skips cascading effort selection and `/effort` points to `/route pin`), pass `--model tea/<id>`, or save it as default in `<TEA_HOME>/settings.json` (supported across `tea -r` / `tea -c` resume and `/reload`).
- **Four-reason routing & quality-conservative heuristics**: Same-turn tool continuations lock `(model, thinkingLevel)` for prompt-cache stability; `direct` requests route statelessly to `economy`; retries escalate monotonically along `economy -> primary -> fallback[]` without ever downgrading back to `economy`; new user prompts route conservatively to `primary` for `/plan` (`planning`/`reviewing`), `primarySkills`, `primaryPatterns`, code edits, errors/corrections, multimodal inputs, and ambiguous prompts while sending explicit simple read-only lookups to `economy` (with optional timeout-bounded, secret-redacted `classifier` fallback).
- **In-session control & Footer**: Run `/route status` (session turns, cost, and estimated primary-only savings), `/route pin <primary|economy|auto>` (persisted on the active branch), `/route explain` (recent decisions), or `/route help`. The TUI Footer displays the active physical target and pin state (e.g. `auto → claude-sonnet-4-6 · high [pin:pri]`).
- **Isolated consumer unwrapping**: When the main session runs on a virtual route and no explicit override is configured, `readonly` / `readonly-shell` subagents, `/btw ask`, and main/`/btw` prompt suggestions deterministically unwrap to `economy`, while `shell` / `write` subagents and contextual/tangent `/btw` unwrap to `primary` (forwarding tier effort). Explicit virtual-model assignments in `subagents` or `promptSuggestion.model` are rejected fail-closed, and `/agents` model pickers exclude virtual models.
- **Offline `tea doctor` validation**: `tea doctor` validates every configured `economy`, `primary`, `fallback[]`, and `classifier` target offline fail-closed and exits `1` if any target is missing, virtual, or unauthenticated.

## Security Boundaries & Known Limitations

- **Upstream Pi Integrity**: `@futuretea/tea` is an independent open-source launcher and extension kit that invokes the unmodified upstream `@earendil-works/pi-coding-agent` runtime without forking or patching Pi core. Provider authentication and subscription usage remain governed by upstream Pi and each model provider's terms of service.
- **Profile Isolation**: `tea` never silently reads or mutates `~/.pi/agent`.
- **Secret Redaction**: High-confidence secrets (PEM private keys, AWS/GitHub/API/Slack tokens) are blocked before file writes without echoing plaintext.
- **Side-Session & Bundled Workflow Boundaries**:
  - **Built-in `/btw`**: enforces live runtime guardrails (`/readonly`, `protectedPaths`, `secretDrop`, `gitWriteAuth`) and unconditionally blocks `git commit`, while `/btw ask` restricts tools strictly to read-only (`read`/`grep`/`find`/`ls`). `before_settle` gate mutation propagation applies to main-session turns and subagents rather than interactive `/btw` side chats.
  - **Bundled `/plan`**: manages its own private draft while keeping project files read-only; if Tea's `/readonly on` is also enabled, writes remain blocked globally until `/readonly off`.
  - **Bundled `/goal`**: runs inside the main Pi session so Tea's guardrails and gates remain enforced; automatic continuations can trigger repeated paid model turns up to configured safety/budget limits.
- **Known Limitation (Command Pattern Guardrails)**: Read-only mode and Git write interception inspect tool names and shell command text without building a full OS sandbox or POSIX shell AST interpreter. Indirect mutations hidden inside opaque helper scripts rely on repository permissions and external pre-commit/before-settle gates.

## Development & Offline Verification

```bash
pnpm run verify:release
```

`verify:release` runs `pnpm build`, `pnpm run typecheck`, `pnpm test` (with outbound network access denied by default and real VT100 `@xterm/headless` TUI assertions), `pnpm run self-check`, `tea-guard` (when installed), `scripts/pre-commit-leak-guard.mjs`, and a strict `npm pack --dry-run` tarball whitelist check.

Optional local anti-leak guard: create a gitignored `.tea-local-denylist` (one pattern per line) and run `node scripts/pre-commit-leak-guard.mjs` before committing.

## License

[Apache-2.0](./LICENSE)
