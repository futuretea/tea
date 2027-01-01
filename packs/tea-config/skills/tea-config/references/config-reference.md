# Tea Configuration Schema & Reference

Complete reference for `@futuretea/tea` configuration layers, keys, defaults, and security rules.

## 1. Config Locations & Environment Variables

| Item | Default / Meaning |
|---|---|
| `TEA_HOME` | Profile directory (default `~/.tea`, injected as `PI_CODING_AGENT_DIR`) |
| `TEA_CONFIG` | Shared Layer 2 config path (default `<TEA_HOME>/tea.config.json`) |
| `TEA_TEAM` | Default pre-configured team profile ID for new sessions (overridden by `tea --team <id>` and branch-persisted `/team use`) |
| Layer 3 local config | `<TEA_HOME>/tea.local.json` |
| Layer 4 project config | `<repo>/.tea/config.json` (evaluated in-memory per `(teaHome, cwd)`) |
| Pi synced settings | `<TEA_HOME>/settings.json` (synced on `tea` launch from Layer 2–3 `piSettings`) |
| Custom models catalog | `<TEA_HOME>/models.json` (provider/model overrides; explicit `/v1/models` sync via `/model sync [provider]`) |
| Auth credentials | `<TEA_HOME>/auth.json` (`0600`; manage via `tea auth` or `tea init --import-pi-auth`) |
| MCP server config | `<TEA_HOME>/mcp.json` and trusted `<cwd>/.pi/mcp.json` (manage via `tea mcp add [--from-registry]\|remove\|list\|login [--grant bearer]\|logout\|registry` or `/mcp`; OAuth and same-origin Bearer credentials stored in OS Keychain) |
| Project trust ledger | `<TEA_HOME>/trust.json` (manage via `tea trust list\|approve\|revoke`) |
| Binary overrides | `TEA_PI_BIN`, `TEA_MCP_BIN`, `TEA_GUARD_BIN`, `TEA_MEMORY_BIN`, `TEA_WORKFLOW_BIN`, `TEA_LENS_BIN`, `TEA_HTML_BIN`, `HERDR_BIN_PATH` |
| MCP state directory | `TEA_MCP_HOME` (default `~/.tea` leaves unset to share standalone `tea-mcp` bridges & Keychain; custom `TEA_HOME` profiles scope to `<TEA_HOME>/mcp-state`) |
| Lens state directory | `TEA_LENS_HOME` (default `~/.tea` leaves unset to share warm `tea-lens` LSP daemon with standalone CLI; custom `TEA_HOME` profiles scope to `<TEA_HOME>/lens-state`) |
| Memory data directory | `TEA_MEMORY_HOME` (default `~/.tea-memory`, shared across agents) |
| Shell timeout overrides | `BASH_DEFAULT_TIMEOUT_MS` (default `120000` / 120s), `BASH_MAX_TIMEOUT_MS` (default `600000` / 600s) |
| Offline & registry overrides | `PI_OFFLINE` (skip `/model` catalog network refreshes), `npm_config_registry` (HTTPS registry override for `tea update` / `/autoupdate`) |
| Disable update checks | `TEA_NO_AUTO_UPDATE` (set to `1`/`true`/`yes` to disable startup update check notifications; also skipped under `CI` and `VITEST`) |
| Prompt suggestion override | `TEA_PROMPT_SUGGESTIONS` (override next-message ghost-text suggestion mode: `on`, `manual`, or `off`) |

## 2. Layer Merge & Layer 4 Security Rules

Merge priority (lowest → highest):
1. Built-in defaults
2. Layer 2: `<TEA_HOME>/tea.config.json` (or `$TEA_CONFIG`)
3. Layer 3: `<TEA_HOME>/tea.local.json`
4. Layer 4: `<repo>/.tea/config.json`

Layer 4 (`.tea/config.json`) security sanitization:
- **Allowed top-level keys**: `gates`, `protectedPaths` ONLY.
- **Stripped with warning**: `piSettings`, `mounts`, `mountsAppend`, `bundledExtensions`, `display`, `promptSuggestion`, `autoUpdate`, `compactionCache`, `models`, `team`, `routing`, `advisor`, `web`, `voice`, `guardrails`, `subagents`, `trust`, `teaHome`, and any unknown key.
- **Strictly monotonic**: Layer 4 cannot disable or weaken gates or `protectedPaths` defined in Layers 1–3.
- **Trust gate**: Any new, command-modified, or auto-trigger-widened (`before_settle` / `pre_commit`) gate in Layer 4 is marked `requiresTrust: true` and blocked until the repo path is approved in `<TEA_HOME>/trust.json` via `tea trust approve [path]`.

## 3. Top-Level Sections (Layers 2–3)

### `mounts` and `mountsAppend`

`mounts` replaces the corresponding array/fields from lower layers; `mountsAppend` (typically in Layer 3 `tea.local.json`) deduplicates and appends onto Layer 2 arrays (`rules`, `skills`, `agents`, `packs`, `skillTiers`).

```json
{
  "mounts": {
    "packs": ["~/team-pack"],
    "rules": ["~/team-rules/standards.md"],
    "skills": ["~/team-skills"],
    "agents": ["~/team-agents"],
    "useUserAgents": true,
    "skillTiers": [
      { "match": { "nameListFile": "~/profiles/core-skills.txt" }, "tier": "always" },
      { "match": { "nameGlob": "experimental-*" }, "tier": "disabled" },
      { "match": { "pathGlob": "**/optional/**" }, "tier": "manual" },
      { "match": { "frontmatter": { "mode": "ondemand" } }, "tier": "manual" }
    ],
    "skillBudget": { "maxAlwaysCount": 30, "maxAlwaysChars": 16000 }
  }
}
```

- `mounts.packs`: directories with conventional root `AGENTS.md`, `rules/*.md`, `skills/`, `agents/`, `prompts/`, `themes/`, `workflows/*.twl` layout (read-only, non-invasive).
- `mounts.useUserAgents` (default `true`, Layer 2–3 only): single switch for shared `~/.agents`. By default (`true`), startup sync removes any `"!**/.agents/skills/**"` exclusion from `<TEA_HOME>/settings.json`: if `~/.agents` contains rules (`AGENTS.md` / `rules/*.md`) or agents (`agents/*.md`), Tea mounts `~/.agents` as a pack ahead of bundled packs and disables `tea-stack` (unless Layer 2–3 explicitly set `bundledExtensions.teaStack`, keeping `plan`, `goal`, `teaConfig`, `teaMcp`, `teaGuard`, `teaMemory`, `teaWorkflow` enabled); if `~/.agents` only contains `skills/`, Tea keeps `tea-stack` active while auto-discovering `~/.agents/skills/*`; if `~/.agents` is absent, Tea falls back silently to `tea-stack`. Set `mounts.useUserAgents: false` to isolate `~/.agents/skills/*` via `"!**/.agents/skills/**"` in `<TEA_HOME>/settings.json` and stay on pure `tea-stack` (explicit `mounts.skills` still works).
- `skillTiers` tiers: `"always"` (default, in system prompt + `/skill:<name>`), `"manual"` (hidden from system prompt, invocable via `/skill:<name>`), `"disabled"` (excluded and blocked on `/skill:<name>`).
- `skillTiers[].match`: any combination of `pathGlob`, `nameGlob`, `nameListFile` (plain-text list supporting `#` comments and `@include <file>`), and `frontmatter`.

### `display`

Controls default collapse/expand behavior for tool calls and thinking blocks (Layers 2–3 only; defaults keep both collapsed):

```json
{
  "display": {
    "tools": "compact",
    "thinking": "collapsed",
    "narration": "auto",
    "footer": "compact",
    "maxToolLines": 8,
    "effects": "power",
    "effectsPreset": "jade"
  }
}
```

- `tools`: `"compact"` (default grouped single-line bullet timeline; `Ctrl+O` previews compact 8-line tech-blog code-block cards) or `"expanded"` (alias `"verbose"`: render code-block cards by default with a `maxToolLines`-visual-line preview, expanding up to `Math.max(40, maxToolLines * 5)` visual lines (`40` by default) on `Ctrl+O`/click; `[copy]` and `/tools copy` always copy 100% untruncated content).
- `thinking`: `"collapsed"` (default; synced to `<TEA_HOME>/settings.json` `hideThinkingBlock: true`) or `"expanded"` (synced to `hideThinkingBlock: false`; expanded thinking renders as a continuous Markdown callout). Even while `"collapsed"`, Tea's working-status bar surfaces live reasoning summary headings as the model thinks.
- `narration`: `"auto"` (default: injects concise pre-tool progress narration instructions via `sections.tea_narration`—using OpenAI `commentary`/`final` channel guidance for OpenAI Responses/Codex models and all-OpenAI virtual routes, and brief grouped preamble guidance for other models), `"openai"` (injects commentary narration only for OpenAI Responses/Codex models), or `"off"` (disables built-in narration instructions).
- `footer` (optional `"compact" | "detailed"`, default `"compact"`): default Tea TUI footer & per-turn telemetry layout (`"compact"` renders a single-line status bar with clickable context gauge and cache/token pill; `"detailed"` renders two-line session totals, cache hit rate, cost, TTFT, and full context bar).
- `maxToolLines` (optional integer clamped to `3..200`, default `8`): visual-line preview cap per tool card output.
- `effects` (optional `boolean | "off" | "subtle" | "power"`, default `"power"`): `"power"` (or `true`) enables in-composer Power Mode (1-row inner particle sky automatically hidden on short panes `< 18` rows, combo decay meter, OKLCH ink glow, synced top/bottom hairline ripples, and todo completion fireworks); `"subtle"` keeps a compact 3-row composer with subtle hairline pulse & todo completion highlights; `"off"` (or `false`) disables micro-effects. Automatically muted in non-interactive mode, when `NO_COLOR` is non-empty, or when `TERM=dumb`.
- `effectsPreset` (optional `"jade" | "fireworks" | "flames" | "magic"`, default `"jade"`): color palette preset for Power Mode particles, ink glow, and combo meter.
- Persist interactively from any session via `/tools default <compact|expanded>`, `/tools default thinking <collapsed|expanded>`, `/tools default narration <auto|openai|off>`, `/footer <compact|detailed>`, or `/effects [on|off|subtle|power [jade|fireworks|flames|magic]|status]`.

### `bundledExtensions`

All keys default to `true`. Set any key to `false` in Layer 2 or 3 to opt out cleanly:

```json
{
  "bundledExtensions": {
    "plan": true,
    "goal": true,
    "teaConfig": true,
    "teaStack": true,
    "teaMcp": true,
    "teaGuard": true,
    "teaMemory": true,
    "teaWorkflow": true,
    "teaLens": true
  }
}
```

- `plan`: Tea built-in `/plan` extension (`plan_submit`, managed artifacts under `<TEA_HOME>/plans/`, strict `write`/`edit` blocking + cooperative `bash` read-only seatbelt & inline review panel).
- `goal`: bundled `@narumitw/pi-goal` (`/goal`, config at `<TEA_HOME>/pi-goal.json`).
- `teaConfig`: bundled `tea-config` and `html-view` skills (lowest mount priority; shadowed by user skills of the same name).
- `teaStack`: vendored `tea-stack` rules/skills + `code-reviewer` agent (defaults to `readonly-shell`).
- `teaMcp`: unified `tea-mcp` integration—backs Tea's `/mcp` Pi extension (replacing Pi's built-in `mcp` extension while preserving `codemode` and `tool_search`, with OAuth / masked Bearer login and lazy MCP Registry `v0.1` Catalog browsing), unified `tea mcp` CLI (`add [--from-registry]`/`remove`/`list`/`login [--grant bearer]`/`logout`/`registry` + `tea-mcp` passthrough) sharing `<TEA_HOME>/mcp.json`, OS Keychain credentials, and persistent detached bridges, plus the bundled `tea-mcp` CLI skill (defaulted to `manual` tier so it loads on `/skill:tea-mcp`, overridable via `mounts.skillTiers`). Set `teaMcp: false` to disable the unified bridge extension and fall back to Pi's built-in MCP client.
- `teaGuard`: bundled `tea-guard` CLI + `tea-guard` skill + default `tea-guard` gate.
- `teaMemory`: bundled `tea-memory` CLI + `tea-memory` skill + `/memory` extension (stays silently in standby until initialized via `tea memory init` or `/memory add <fact>`).
- `teaWorkflow`: bundled `tea-workflow` CLI + `tea-workflow` skill + `/wf` observer & `run.json`/`.run.lock` guard.
- `teaLens`: bundled `tea-lens` CLI + `tea-lens` skill (`manual` tier by default, overridable via `mounts.skillTiers`) + native `lens` tool (statically activated at `session_start` only in Go/TS/JS/Rust/Python/Java/Kotlin/Scala/Swift/PHP/Ruby/C#/C/C++/Lua workspaces when binary is available), silent post-`edit`/`write` delta diagnostics, and `/lens` slash command.

### `promptSuggestion`

```json
{
  "promptSuggestion": {
    "enabled": true,
    "mode": "on",
    "inline": "auto",
    "model": "provider/optional-fast-model"
  }
}
```

- `enabled` (default `true`) / `mode` (`"on" | "manual" | "off"`, overridable via `TEA_PROMPT_SUGGESTIONS=on|manual|off` and surfaced in `tea doctor`): three-state switch for empty-editor ghost-text suggestions (`Tab` or `→` accepts, repeated `Tab` cycles 1–3 high-leverage candidates, 2 consecutive `Esc` dismissals pause auto suggestions for the session):
  - `"on"` (default, `enabled: true`): auto post-turn suggestions, mid-typing inline completion (per `inline`), `/btw` suggestions, and empty-editor double-`Tab` on-demand triggers.
  - `"manual"` (`enabled: false, mode: "manual"`): disables auto post-turn, Tier 2 AI inline calls, and `/btw` suggestions while allowing empty-editor double-`Tab` on-demand triggers and 0ms local inline completion.
  - `"off"` (`enabled: false`): completely disables auto, `/reload` restore, double-`Tab` triggers, mid-typing inline completion, and `/btw` suggestions.
  Direct physical sessions at low/medium thinking reuse the warm session prefix; high-thinking reasoning sessions (`high`/`xhigh`/`max`), overrides, virtual routes, and standalone fallbacks use compact `reasoning: "minimal"` synthesis (omitted for non-reasoning models) with high-relevance Top-3 skill gating. Manage in-session with `/suggestions [on|manual|off|inline [auto|local|off]|status|model <provider/model|reset>]` (persists to Layer 3 `tea.local.json`).
- `inline` (`"auto" | "local" | "off"`, default `"auto"`, Layer 2–3 only, stripped in Layer 4): controls IDE-like mid-typing ghost suffix completion in `TeaPromptEditor` beneath Tier 0 post-turn prefix matching (`Tab`/`→` accepts, `Esc` dismisses without erasing typed text or tripping post-turn 2× `Esc` snooze):
  - `"auto"` (default): 0ms local completion (recent submitted prompt history prefix + session/workspace file paths & code identifiers) plus debounced (~600ms) AI suffix continuation when a fast/non-reasoning model is resolved (`promptSuggestion.model`, `team.fast`, unwrapped virtual route `economy`, non-reasoning direct model, or `thinkingLevel: "off"`). Heavy reasoning main models without `team.fast` automatically stay on 0ms local completion. Drafts containing high-confidence secrets never trigger AI calls.
  - `"local"`: 0ms local history + file path/symbol completion only (zero AI calls while typing).
  - `"off"`: disables mid-typing local & AI completion while keeping Tier 0 post-turn prefix matching intact.
- `model` (optional): `"<provider>/<modelId>"` or `"<modelId>"`. Fails closed if unresolved or unauthenticated (never silently falls back to the main model). Set `""` or `null` in Layer 3 to clear a Layer 2 override. When omitted (or cleared), inherits `team.fast` if configured, otherwise uses the active session model.

### `autoUpdate`

```json
{
  "autoUpdate": {
    "enabled": true
  }
}
```

- `enabled` (default `true`, Layer 2–3 only): performs a read-only npm check (`@futuretea/tea`) asynchronously on interactive TUI startup (throttled to 24h on success / 1h retry on error via `<TEA_HOME>/update-state.json`) and notifies you when a newer stable version is available (never overwrites running installations in the background).
- Upgrade explicitly with `tea update` (`--check` / `--force`), toggle in-session via `/autoupdate [on|off|status|check]` (persists to Layer 3 `tea.local.json`), or disable via `TEA_NO_AUTO_UPDATE=1` (also skipped under `CI` and `VITEST`).

### `compactionCache`

Controls compaction-boundary prompt-cache and anti-amnesia optimizations (Layers 2–3 only; all default `true`):

```json
{
  "compactionCache": {
    "toolOutputClearing": true,
    "antiThrash": true,
    "preserveActiveWork": true,
    "archiveTranscript": true,
    "autoShake": true
  }
}
```

- `toolOutputClearing` (default `true`): on `session_compact` boundaries only (never mid-window), persists a monotonic `tea-compaction-cache-watermark` entry that replaces older kept text-only `toolResult` blocks (`>= 600` chars) with deterministic one-line placeholders when doing so saves `>= 8,000` estimated tokens while keeping the newest 3 tool outputs and up to `min(40k, 25% * contextWindow)` tokens verbatim.
- `antiThrash` (default `true`): pauses repeated `threshold` auto-compactions when post-compaction usage fails to drop below trigger (`verify -> suspended`), re-arming after net growth (`min(50k, 10% * contextWindow)`, capped at 95% window), model tokenizer-family switch, or genuine convergence. Never blocks manual `/compact` or real `"overflow"` recovery.
- `preserveActiveWork` (default `true`): replaces cumulative compaction with a bounded rolling state-snapshot (reusing the warm KV-cache prefix on direct physical models when eligible) and zero extra LLM calls; appends a secret-redacted `<identifiers>` checklist (`<= 50` handles / `3,500` chars) to compaction focus instructions, prepends a bounded `## Active Work` anchor built from branch-local `/plan`, `/todo`, `/workflow`, a read-only `Workspace git` snapshot (`<= 20` dirty lines), the earliest user request (`<= 300` chars), standing `Constraints` (`<= 12` lines / `1,500` chars), and missing-handle `Hard facts (verbatim)` (`<= 12` lines / `1,500` chars), and attaches Head-Tail verbatim `<preserved_user_messages>` (up to `2,500` tokens).
- `archiveTranscript` (default `true`): after a compaction or `/shake` succeeds, writes a secret-redacted, greppable Markdown archive (`0600`, `256 MiB` bounded store with oldest-first pruning) under `<TEA_HOME>/compaction-archive/<sessionId>/` so exact error traces, commands, and shaken regions stay recoverable via `read`.
- `autoShake` (default `true`): enables cache-aware 3-tier automatic zero-LLM surgical context shaking alongside manual `/shake [preview|auto|dead|tools|thinking|images|undo|status|help]` and the interactive `/context shake` panel. Leaves warm prompt caches untouched on normal turns; automatically shakes on cold-prefix resumes (idle `>= 5m` TTL, model switch, or post-compaction when context is large and savings clear `>= 20%` and `>= 8k` tok) and ahead of automatic `threshold` compaction (skipping LLM compaction if mechanical shaking brings projected tokens safely under 90% of threshold; never blocks `/compact` or `overflow` recovery). All shakes are branch-scoped non-destructive deltas reversible via `/shake undo`.

### `models`

```json
{
  "models": {
    "groups": [
      { "name": "Favorites", "models": ["anthropic/claude-sonnet-4*", "openai/gpt-5"] },
      { "name": "Fast", "models": ["*haiku*", "*mini*"] }
    ]
  }
}
```

- `groups` (Layer 2–3 only): optional custom pinned model groups shown ahead of automatic Provider groups in `/model`, `Ctrl+L`, `/agents model`, `/agents` dashboard (`m`), and `/advisor`. Supports exact refs (`provider/id`), model IDs, and `*` glob patterns.

### `team`

Role-based model assignment with support for multiple pre-configured, self-contained team profiles (Layers 2–3 only; stripped in Layer 4 `.tea/config.json`). Every role accepts a string shorthand (`"<provider>/<modelId>"` or `"tea/<routeId>"`), an object `{ "model": "...", "effort"?: "..." }`, or `null` in Layer 3 (`tea.local.json`) to clear a Layer 2 override back to inheritance. Manage interactively via `/team` (4-tab panel: `Team` / `Profiles` / `Routes` / `Advanced`, live editing, inline `←`/`→` effort stepping, single-key `s` save-scope toggle between `tea.local.json` and `tea.config.json`, team switcher/creator, and visual Smart Route builder), launch with `tea --team <id>` or `TEA_TEAM=<id>`, or run `/team [use <id> | list | status | default <id|clear> | create <id> [--from <src>] [--name <label>] | delete <id> | reset | set <role> <provider/model|tea/route> [effort] [--team <id>] [--save=shared|local] | clear <role> [--team <id>] [--save=shared|local] | help]`.

```json
{
  "team": {
    "default": "claude",
    "profiles": {
      "claude": {
        "name": "Claude Full-Stack",
        "leader": { "model": "tea/leader-ha", "effort": "high" },
        "worker": { "model": "tea/worker-auto" },
        "advisor": { "model": "anthropic/claude-opus-4-6", "effort": "high" },
        "reviewer": { "model": "openai/gpt-5.4", "effort": "high" },
        "planReviewer": null,
        "securityReviewer": { "model": "anthropic/claude-opus-4-6", "effort": "high" },
        "fast": "anthropic/claude-haiku-4-5",
        "planHandoff": "compact"
      },
      "codex": {
        "name": "OpenAI / Codex",
        "leader": { "model": "openai/gpt-5.4", "effort": "high" },
        "worker": { "model": "openai/gpt-5.4-codex", "effort": "medium" },
        "advisor": { "model": "anthropic/claude-opus-4-6", "effort": "high" },
        "fast": "openai/gpt-5-mini"
      }
    }
  }
}
```

- **Multiple pre-configured teams (`team.default` & `team.profiles.<id>`)**:
  - Top-level `team.{leader, worker, ...}` remains 100% backward compatible as the implicit `"default"` base team when `team.default` is unset.
  - Each profile under `team.profiles.<id>` (safe ID `[a-z0-9][a-z0-9._-]*`) is **self-contained**: unset roles inherit strictly within that team's own role DAG and never leak from top-level `team.*` or other teams. Layer 3 merges profile-by-profile onto Layer 2 (`null` deletes a profile or clears a role).
  - `team.default` sets the default named profile for new sessions (validated offline by `tea doctor`; its `leader` syncs with `<TEA_HOME>/settings.json`).
  - **Session isolation & flexible switching**: Start sessions with `tea --team <id>` or `TEA_TEAM=<id>`, or switch mid-session via `/team use <id>` or `/team` → `Profiles`. Selection persists per branch (`tea-team-selection`, restored on `tea -r`/`tea -c`/`/tree`/`/fork`), switches only the active session's main model to the team's `leader` without modifying global `<TEA_HOME>/settings.json`, shows a `team: <id>` badge in the footer, and applies across subagents, `/plan`, `/advisor`, prompt suggestions, `/btw`, and `/polish`.
- **7 semantic roles & inheritance DAG (per team)**:
  - `leader`: Main session orchestrator & planner. The global default team's `leader` is bidirectionally synced with `<TEA_HOME>/settings.json` (`defaultProvider`/`defaultModel`/`defaultThinkingLevel`).
  - `worker` (inherits `leader`): Coding & fix execution for the built-in `@worker` subagent and `/plan approve` main-session handoff.
  - `advisor` (inherits `leader`): Tool-free second-opinion consultant used by the `advisor` tool and `/advisor ask`. Enforces `noEconomy: true` on `tea/<id>` routes. Auto-activates in the main session ONLY when the active execution `(model, effectiveEffort)` differs from Advisor's primary `(model, effectiveEffort)`.
  - `reviewer` (inherits `leader`): General work/code review for `@code-reviewer`, custom subagents declaring `role: "reviewer"`, and granted skills declaring `role: reviewer` in `SKILL.md` frontmatter. Enforces `noEconomy: true` on `tea/<id>` routes.
  - `planReviewer` (inherits `reviewer` → `leader`): Proposal/plan review for `@plan-reviewer`, `role: "planReviewer"` subagents, and granted skills declaring `role: plan-reviewer` in `SKILL.md` frontmatter. Enforces `noEconomy: true`.
  - `securityReviewer` (inherits `reviewer` → `leader`): Security audit for `@security-reviewer`, `role: "securityReviewer"` subagents, and granted skills declaring `role: security-reviewer` in `SKILL.md` frontmatter. Enforces `noEconomy: true`.
  - `fast` (independent, does **not** inherit `leader`): Utility fast model automatically inherited by `promptSuggestion.model`, `voice.polishModel`, and Advisor context summarization whenever their explicit overrides are omitted.
- `planHandoff` (optional `"compact" | "keep"`, default `"compact"`): controls `/plan approve` context handling when switching the main session to a distinct `team.worker` model. `"compact"` starts Worker with a clean post-approval context window (0 LLM calls, preserving full transcript in JSONL via a `tea-plan-handoff` marker) while `"keep"` carries the full planning transcript. Override per approval via `Y` in the review panel or `/plan approve --keep` / `--compact`. `/plan exit` or starting a new `/plan` restores `leader`.
- **Validation**: Every configured role target across top-level `team` and all `team.profiles.*` (plus `team.default`) must resolve to an authenticated physical model or a valid `tea/<routeId>` (validated offline by `tea doctor`).

### `routing`

Opt-in native smart model routing exposing named virtual models `tea/<id>` (Layers 2–3 only, merged by `route.id`; stripped in Layer 4 `.tea/config.json`; registers zero virtual models when unconfigured). Supports **two-tier cost/complexity routing** (`economy` + `primary`) and **pure HA failover** (`primary` + `fallback[]` with `economy` omitted), and can be assigned independently per `team` role (`team.leader`, `team.worker`, `team.advisor`, `team.reviewer`, etc.):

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
  }
}
```

- `routes[].id` (required): lowercase route identifier matching `/^[a-z0-9][a-z0-9._-]*$/` and must not contain `..`; registered as virtual model `tea/<id>`.
- `routes[].name` (optional): display label shown in `/model`, `/team`, and `/route status`.
- `routes[].primary` (required) and `routes[].economy` (optional): `{ model: "<provider>/<modelId>" | "<modelId>", effort?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" }`. Omitting `economy` creates a pure HA failover route that always routes to `primary` and escalates through `fallback[]` on retry. Same-model dual-effort routes are also supported.
- `routes[].fallback` (optional): ordered list of physical fallback models escalated monotonically on retry (`economy -> primary -> fallback[]`, or `primary -> fallback[]` when `economy` is omitted).
- `routes[].stickyPrimaryTokens` (optional integer, default `20000`, `0` disables): on two-tier routes, once estimated warm session context exceeds this threshold (or while a `/workflow` run is active), the route stays sticky on `primary` to preserve KV prompt-cache hits instead of thrashing back to `economy`.
- `routes[].classifier` (optional): `{ model, timeoutMs? }` (`timeoutMs` defaults to `3000`, clamped to `500..15000` with a warning). Receives only secret-redacted text from the last 2 turns and falls back to local quality-conservative heuristics on timeout/error.
- `routes[].primarySkills` / `routes[].primaryPatterns` (optional): skill names or case-insensitive literal substring hints that force routing to `primary`.
- Fail-closed validation, role `noEconomy`, & subagent execution: every `primary`, optional `economy`, `fallback[]`, and `classifier` target must resolve to an authenticated non-virtual physical model (validated offline by `tea doctor`). Review roles (`reviewer`, `planReviewer`, `securityReviewer`) and `advisor` enforce `noEconomy: true` (always routing `primary -> fallback[]`). Explicit `tea/<id>` targets assigned to subagents execute natively inside child sessions (preserving failover and stickiness); inherited main-session virtual routes still unwrap deterministically (`economy ?? primary` for read-only subagents, `/btw ask`, and suggestions; `primary` for `shell`/`write` subagents and contextual/tangent `/btw`).
- Manage in-session via `/team` (`Routes` tab visual builder) or `/route [status | pin <primary|economy|auto> | explain | help]` (or select `tea/<id>` in `/model` / `--model tea/<id>`).

### `advisor`

Native Model Advisor runtime knobs (Layers 2–3 only; stripped in Layer 4 `.tea/config.json`) allowing the executing model—or the user via `/advisor ask <question>`—to consult `team.advisor` in a single tool-free turn with budgeted context packing and hybrid summarization:

```json
{
  "advisor": {
    "enabled": true,
    "maxContextChars": 48000,
    "maxCallsPerTurn": 2
  }
}
```

- **Model & summary configuration moved to `team` (0.x breaking change)**: configure the Advisor model/effort via `team.advisor` (supports physical `"<provider>/<modelId>"` or `"tea/<routeId>"` with `noEconomy: true`) and the optional summary model via `team.fast`. Legacy keys `advisor.model`, `advisor.effort`, and `advisor.summaryModel` are rejected with blocking `config.errors` and fail `tea doctor`.
- `enabled` (default `true`): enables autonomous `advisor` tool consultations with an automatic self-consult gate—the `advisor` tool activates in the main session **only** when the active execution `(model, effectiveEffort)` differs from `team.advisor`'s primary `(model, effectiveEffort)` (entering standby automatically when Leader == Advisor, and auto-activating when switching to Worker or another model). Also double-checks at runtime to skip self-consultation on fallback collisions, and stays statically excluded from subagents and `/btw`. Set `advisor.enabled: false` to disable autonomous calls while keeping `/advisor ask <question>` available.
- `maxContextChars` (default `48000`, clamped `4000..200000`): outbound context budget (further clamped to the advisor model's context window). High-confidence secrets are redacted before any truncation.
- `maxCallsPerTurn` (default `2`, clamped `1..5`): maximum autonomous `advisor` tool calls per user turn.
- Manage in-session via `/team` or `/advisor [on | off | status | reset | ask <question> | cancel | help | <provider/model|tea/route> [effort]]`.

### `web`

Controls native `web_search` and `web_fetch` tools backed by standalone REST APIs (DeepSeek, Kimi/Moonshot Open Platform, GLM/BigModel/Z.AI; Layers 2–3 only):

```json
{
  "web": {
    "enabled": "auto",
    "provider": "deepseek",
    "baseUrl": "https://api.deepseek.com",
    "apiKeyEnv": "DEEPSEEK_API_KEY",
    "timeoutMs": 20000,
    "kimi": { "mode": "basic" },
    "glm": { "searchEngine": "search_std" }
  }
}
```

- `enabled` (default `"auto"`): `"auto"` enables `web_search` and `web_fetch` only when supported credentials exist (zero tool footprint when unconfigured); `true` requires credentials and fails loud at startup and in `tea doctor`; `false` disables both tools. Toggle interactively via `/web [status|on|off|auto|provider <auto|deepseek|kimi|glm>]` (persists to Layer 3 `tea.local.json`).
- `provider` (optional): `"deepseek" | "kimi" | "glm"`. When omitted in `"auto"` mode, Tea prefers the active session model's provider/region, then falls back in fixed order `deepseek -> kimi -> glm` (explicitly excluding subscription `kimi-coding`).
- `baseUrl` / `apiKeyEnv` (optional, both require an explicit `provider`): custom HTTP(S) base URL (no embedded credentials) and environment variable name (never a literal API key).
- `timeoutMs` (default `20000`, clamped `2000..60000`): per-request HTTP timeout.
- `kimi.mode` (default `"basic"`): `"basic"` (`/v1/tools/search`) or `"pro"` (`/v1/tools/search_pro`).
- `glm.searchEngine` (optional): defaults to `"search-prime"` on `api.z.ai` and `"search_std"` on `open.bigmodel.cn`.

### `voice`

Controls context-aware semantic draft polishing (`/polish`) and terminal voice dictation (`/voice`; Layers 2–3 only, stripped in Layer 4 `.tea/config.json`):

```json
{
  "voice": {
    "enabled": true,
    "polishModel": "openai/gpt-4o-mini",
    "polishStyle": "light",
    "autoPolish": true,
    "holdToTalk": true,
    "maxRecordSeconds": 120,
    "pauseFmOnRecord": true,
    "dictionary": ["tea-guard", "oxlint", "TeaPromptEditor"],
    "shortcuts": {
      "record": ["ctrl+;", "f4", "alt+m"],
      "polish": ["ctrl+.", "f3", "alt+l"],
      "toggleRaw": ["ctrl+,", "f2", "alt+r"]
    },
    "stt": {
      "preset": "deepseek",
      "baseUrl": "https://api.deepseek.com",
      "apiKeyEnv": "DEEPSEEK_API_KEY",
      "model": "deepseek-asr",
      "language": "zh",
      "timeoutMs": 30000
    }
  }
}
```

- `enabled` (default `true`): enables `/polish`, `/voice`, `/voice setup`, Hold-Space Push-to-Talk, and default voice shortcuts.
- `polishModel` (optional): explicit physical `<provider/model>` used for semantic draft polishing (fails closed if invalid or unauthenticated; pick interactively via `/polish model` or `/voice setup`). When omitted, inherits `team.fast` if configured, otherwise uses the active session model (unwrapping Tea virtual routes to `economy ?? primary`).
- `polishStyle` (default `"light"`): `"light"` (fidelity cleanup: remove fillers, resolve self-corrections, fix technical homophones using recent files, `/skill:` names, and `dictionary`) or `"struct"` (concise structured bullets for long requirements; also auto-selected for long drafts during `/plan`).
- `autoPolish` (default `true`): automatically runs semantic polish after voice transcription (raw transcript fills the editor first, then upgrades smoothly unless you start editing or press `s` to skip polish).
- `holdToTalk` (default `true`): enables universal Hold-Space Push-to-Talk across terminals (press and hold Space to dictate, release to transcribe; toggle via `/voice hold on|off` or `/voice setup`).
- `maxRecordSeconds` (default `120`, clamped `5..300`): maximum in-memory recording duration (16kHz mono PCM, never written to disk; automatically capped at `120`s when using DeepSeek ASR).
- `pauseFmOnRecord` (default `true`): automatically pauses active `/fm` radio during recording and resumes afterward.
- `dictionary` (default `[]`, up to 100 sanitized terms): custom technical terms fed to OpenAI-compatible STT hotword biasing (`prompt`) and semantic polish grounding.
- `shortcuts` (optional): customize or disable (`[]`) load-time shortcuts for `record`, `polish`, and `toggleRaw` (changes take effect after `/reload` or restart).
- `stt`: Speech-to-text settings supporting **DeepSeek ASR** (`POST /v1/tools/asr`) and **OpenAI-compatible** (`/audio/transcriptions`):
  - `preset` (optional): `"deepseek"` (`POST /v1/tools/asr`, 20+ languages auto-detected, 120s / 8 MiB max, reuses `DEEPSEEK_API_KEY` or `/login deepseek`), `"groq"` (`whisper-large-v3-turbo`), `"openai"` (`gpt-4o-mini-transcribe`), `"siliconflow"` (`FunAudioLLM/SenseVoiceSmall`), or `"local"` (`http://127.0.0.1:8080/v1`). When omitted, prefers active session model provider affinity, then auto-detects `deepseek` -> `groq` -> `openai` -> `siliconflow`.
  - `baseUrl` (optional): custom endpoint URL (non-loopback hosts must use `https://`, no embedded credentials).
  - `apiKeyEnv` (optional): environment variable name holding the Bearer token (never a literal API key).
  - `model` / `language` (optional): override STT model ID or ISO language hint (`"auto"` clears; DeepSeek ASR always auto-detects language and manages its model automatically).
  - `timeoutMs` (default `30000`, clamped `3000..60000`): per-request STT HTTP timeout.

### `translate`

Controls the built-in zero-prompt-footprint translation extension (`/tr`, `/translate`, draft translation shortcuts, and `[tr]` assistant reply action-bar chip; Layers 2–3 only, stripped in Layer 4 `.tea/config.json`):

```json
{
  "translate": {
    "enabled": true,
    "model": "anthropic/claude-haiku-4-5",
    "primaryLang": "zh",
    "secondaryLang": "en",
    "style": "technical",
    "glossary": ["Tea", "guardrail => 护栏"],
    "shortcuts": {
      "translate": ["ctrl+'", "f6", "alt+t"],
      "toggleRaw": ["f7", "alt+shift+t"]
    }
  }
}
```

- `enabled` (default `true`): enables `/tr`, `/translate`, draft translation shortcuts, and the `[tr]` chip on assistant replies.
- `model` (optional): explicit physical `<provider/model>` used for translation (fails closed if invalid or unauthenticated, validated offline by `tea doctor`; pick interactively via `/tr model`). When omitted, inherits the active session model (unwrapping Tea virtual routes to their `economy` tier).
- `primaryLang` / `secondaryLang` (default `"zh"` / `"en"`): default bidirectional language pair for automatic detection (strips fenced/inline code blocks, URLs, and paths before script detection; configure via `/tr lang <primary> [secondary]`).
- `style` (default `"technical"`): `"technical"` (idiomatic engineering prose preserving code, flags, and identifiers), `"natural"` (fluent prose), or `"literal"` (close sentence structure).
- `glossary` (default `[]`, up to 100 sanitized entries): custom terms kept verbatim (`"Term"`) or mapped (`"Source => Target"`), managed via `/tr glossary`.
- `shortcuts` (optional): customize or disable (`[]`) load-time shortcuts for `translate` and `toggleRaw` (changes take effect after `/reload` or restart).

### `guardrails`

```json
{
  "guardrails": {
    "readonly": false,
    "gitWriteAuth": false,
    "secretDrop": true,
    "protectWorkflowState": true,
    "streamLoopGuard": true,
    "announcedNextStepNudge": true,
    "toolCallRepair": true,
    "deferredToolAutoActivate": true,
    "toolOutputCapBytes": 0,
    "streamInactivityWatchdog": true,
    "cacheControlFallback": true,
    "rtkBridge": false,
    "redactToolOutput": false,
    "staleWriteCheck": "off",
    "runawayGuard": { "enabled": false, "threshold": 3 },
    "protectedPaths": [
      { "glob": "**/.state/v1/**/state.json", "reason": "Use controller CLI instead." }
    ],
    "prefixRules": [
      {
        "id": "no-force-push",
        "pattern": ["git", "push", ["--force", "-f"]],
        "decision": "deny",
        "justification": "Never force-push; use --force-with-lease after explicit user approval.",
        "match": ["git push --force origin main", "git -C repo push -f"],
        "notMatch": ["git push origin main", "git status"]
      },
      {
        "id": "confirm-docker-push",
        "pattern": ["docker", "push"],
        "decision": "prompt",
        "justification": "Publishing container images affects shared registries."
      }
    ]
  }
}
```

- `readonly` (default `false`): read-only guardrail — strictly blocks `write`/`edit` and non-read-only tools, and applies a cooperative seatbelt on `bash`/`powershell` (blocking explicit writers and non-`/tmp` redirections while allowing interpreters and literal `/tmp/...` redirections; also toggleable per-session via `/readonly on|off`; real adversarial isolation requires disabling `bash` or an external OS sandbox). Allowed `bash`/`powershell` calls also receive default `120s` / max `600s` timeouts configurable via `BASH_DEFAULT_TIMEOUT_MS` and `BASH_MAX_TIMEOUT_MS`.
- `gitWriteAuth` (default `false`): opt-in guardrail that blocks Git write commands unless authorized once via `/git-allow` (subagents, `/btw`, and `background_task` unconditionally block `git commit` regardless of this setting).
- `secretDrop` (default `true`): blocks writing high-confidence secrets in `write`/`edit` and mutating shell commands.
- `protectWorkflowState` (defaults to `bundledExtensions.teaWorkflow`): blocks direct writes to `twl.run.v1` `run.json`/`.run.lock` while allowing `tea-workflow` CLI updates.
- `streamLoopGuard` (default `true`, main session & subagents): aborts degenerate streaming loops (`thinking_delta` verbatim repetition `>= 4,000` chars / `>= 4` copies, `toolcall_delta` argument repetition across `16 KiB`) and stops `20` consecutive identical top-level tool calls (fingerprinting output with `*Ms`/`*At` timing keys stripped so legitimate polling is unaffected).
- `announcedNextStepNudge` (default `true`, main session): automatically nudges up to `2` times per run when a turn ends with `stopReason: "stop"` and zero tool calls right after announcing a next action (excluding questions, conditional offers, sign-offs, code blocks, `/plan` review, and near-duplicate restated replies).
- `toolCallRepair` (default `true`, Layer 2–3): deterministically heals recoverable assistant tool-call mismatches in `message_end` strictly within active tools (namespace stripping, aliased names/keys, optional `null`s, stringified scalars/JSON, enum casing, and `bash` `timeout_ms` conversion; skips truncated `stopReason: "length"` messages).
- `deferredToolAutoActivate` (default `true`, Layer 2–3): when a model directly invokes a registered-but-inactive `deferred` or `codemode` tool (`"Tool <name> not found"`), activates it for subsequent turns and prompts an immediate retry (never activates `hidden` or `direct` `defaultActive: false` tools).
- `toolOutputCapBytes` (default `0` / disabled, Layer 2–3; valid non-zero range `4096..2097152`): optional safety-net byte ceiling with head+tail spill archiving and completeness-flag flipping for uncapped custom/`codemode` tool outputs.
- `streamInactivityWatchdog` (default `true`, Layer 2–3): `boolean | { enabled: boolean, idleMs?: number, reasoningIdleMs?: number, keepaliveDeadMs?: number }` — aborts stalled streams with two-tier timeouts (`120s` normal / `480s` reasoning / `60s` post-keepalive dead-socket), pausing during tool execution and blocking UI prompts and re-arming up to `3` times on local event-loop stalls/sleep.
- `cacheControlFallback` (default `true`, Layer 2–3): remembers `(provider, baseUrl, model)` endpoints that explicitly reject `cache_control` and strips `cache_control` from subsequent outbound payloads.
- `rtkBridge` (default `false`, opt-in Layer 2–3): transparently rewrites eligible `bash` commands via user-installed `rtk` strictly after all guardrails validate the original command.
- `redactToolOutput` (default `false`, main session): redacts high-confidence secrets from both `tool_result` text blocks and `structuredContent`.
- `staleWriteCheck` (default `"off"`, main session): `"off" | "warn" | "block"` — checks file was read and unchanged before `write`/`edit`.
- `runawayGuard` (default disabled, main session): `boolean | { enabled: boolean, threshold?: number }` — injects a `<tea-runaway-hint>` on repeated identical calls or consecutive failures (`threshold` defaults to `3`, valid range `2`–`10`; values `< 2` are ignored and values `> 10` are clamped to `10`).
- `protectedPaths`: array of `{ glob: string, reason?: string }` or shorthand glob strings (also allowed in Layer 4 `.tea/config.json`).
- `prefixRules` (Layer 2–3 only; stripped in Layer 4 `.tea/config.json`): array of declarative shell command prefix rules `{ id?, pattern, decision: "prompt" | "deny", justification?, match?, notMatch? }`.
  - `pattern`: non-empty positional token list where each slot is a string or string array of alternatives (e.g. `["git", ["push", "tag"]]`). First token matches basename case-insensitively (or exact normalized path if it contains `/`); matches across shell segments, wrappers (`sudo`, `env`, `timeout`), canonical `git` global flags (`git -C ...`), nested shells (`bash -c`, `eval`), and `find -exec` (fail-closed at nesting depth `> 3` or unsafe control chars).
  - `decision`: `"deny"` (hard block with `terminate: true`, evaluated ahead of `gitWriteAuth` so `/git-allow` cannot bypass explicit denials) or `"prompt"` (requires interactive TUI or external bridge confirmation in main session; fails closed in subagents, `/btw`, `background_task`, and unclaimed non-TUI sessions). Strictest decision wins (`deny > prompt`); never weakens built-in hard guardrails.
  - `justification`: optional rationale/alternative shown in confirmation prompts and block messages.
  - `match` / `notMatch`: optional example strings or token arrays validated at config load time and reported as blocking errors by `tea doctor` if any example fails.

### `subagents`

```json
{
  "subagents": {
    "defaultCapability": "readonly",
    "profiles": {
      "code-reviewer": {
        "capability": "readonly-shell",
        "role": "reviewer",
        "maxTurns": 8,
        "timeoutMs": 120000,
        "skills": ["review-code"]
      },
      "custom-auditor": {
        "capability": "readonly-shell",
        "role": "securityReviewer",
        "model": "provider/model-id",
        "effort": "high"
      }
    }
  }
}
```

- **Default model/effort moved to `team` (0.x breaking change)**: legacy keys `subagents.defaultModel`, `subagents.defaultEffort`, and `subagents.defaultThinkingLevel` are removed and produce blocking `config.errors` (and fail `tea doctor`). Configure shared role defaults via `team.worker`, `team.reviewer`, `team.planReviewer`, `team.securityReviewer`, or `team.fast` (using `/team`).
- **Built-in team subagents**: Tea provides four built-in team agent roles out of the box (lowest priority; shadowed by any user-mounted card of the same name): `worker` (`write`, role `worker`), `code-reviewer` (`readonly-shell`, role `reviewer`), `plan-reviewer` (`readonly`, role `planReviewer`), and `security-reviewer` (`readonly-shell`, role `securityReviewer`).
- `profiles.<name>.role` (optional): bind any custom subagent profile to a `team` role (`"worker" | "reviewer" | "planReviewer" | "securityReviewer"`). Agent cards may also declare `role:` in YAML frontmatter (overridden by explicit `profiles.<name>.role`).
- `capability` values: `"readonly"`, `"readonly-shell"`, `"shell"`, `"write"`.
- Unified capability precedence across all mounted named agent cards (`tea-stack`, `mounts.agents`, `mounts.packs`, and `~/.agents/agents`): explicit `subagents.profiles.<name>.capability` > card frontmatter `capability` (`tools:` is ignored) > source default (`"write"` for Layer 2–3 user-mounted named cards and built-in `worker`, `"readonly-shell"` for built-in reviewers / `tea-stack` `code-reviewer`, and `subagents.defaultCapability` defaulting to `"readonly"` for anonymous `subagent` calls without an agent card). Profile entries that only override `model`/`effort`/`role`/`skills` preserve lower-priority capability defaults. `background: true` continues to require `"readonly"` or `"readonly-shell"`.
- `parallel_readonly_subagents` and delegated workflow nodes with `readonly = true` cap `"shell"`/`"write"` at `"readonly-shell"` (guarded Bash, no `edit` or `write`). Use `"readonly"` to disable Bash.
- Subagent skill visibility: every subagent inherits the session's `always`-tier `<available_skills>` index (covering mounted/bundled packs, `<TEA_HOME>/skills`, trusted `<cwd>/.pi/skills` & `.agents/skills`, and `~/.agents/skills` unless `mounts.useUserAgents` is `false`, respecting `skillTiers` and project trust) and reads `SKILL.md` on demand; explicit `skills: [...]` / `profiles.*.skills` continue to preload full skill bodies (up to 5 skills / 64 KB) from the same unified sources.
- `effort` values: `"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`.
- Profile names: keys under `subagents.profiles` must match `/^[A-Za-z0-9][A-Za-z0-9._-]*$/` and must not contain `..`.
- Model & effort precedence: session `@<role>` override (`/agents model`, `/agents effort`) > `subagents.profiles.<name>.{model,effort}` > bound `team.<role>` slot (inheriting up the `team` DAG) > session default override (`/agents model <model>`) > parent session. Explicit `tea/<id>` targets execute natively inside the child session (with `noEconomy: true` for review roles).
- Clearing Layer 2 profile values: passing `""` in Layer 3 does **not** clear a Layer 2 profile `model` or `effort` (empty strings are ignored). Edit Layer 2 directly or run `/agents model @<role> clear --save` or `/agents model clear --all --save` (and `/team clear <role>` for `team.*` roles).
- Budgets: unlimited turns by default (optional positive integer `maxTurns` per profile or call; profile ceilings are non-bypassable); default `timeoutMs` is `86400000` (24h, minimum `50`, hard cap `604800000` / 7d).

### `gates`

Allowed in Layers 2–4 (Layer 4 entries are monotonic and require `tea trust approve` when new, command-modified, or auto-trigger-widened with `before_settle`/`pre_commit`):

```json
{
  "gates": [
    {
      "id": "unit-tests",
      "command": ["pnpm", "test"],
      "triggers": ["before_settle", "pre_commit", "manual"],
      "timeoutMs": 120000,
      "enabled": true,
      "onMissing": "block"
    }
  ]
}
```

- `triggers`: subset of `["before_settle", "pre_commit", "manual"]` (omitted default: `["before_settle", "manual"]`).
- Omitted field defaults for new gates: `timeoutMs: 60000`, `enabled: true`, `onMissing: "block"`.
- Built-in default gate: `id: "tea-guard"`, `command: ["tea-guard", "check", "--format", "agent"]`, `triggers: ["pre_commit", "manual"]`, `timeoutMs: 60000`, `enabled: true`, `onMissing: "warn"` (disabled when `bundledExtensions.teaGuard` is `false` unless overridden in Layers 2–3; to opt into `"before_settle"` while keeping defaults, Layer 2–3 overrides replace `triggers` so specify `["before_settle", "pre_commit", "manual"]`, whereas Layer 4 unions `["before_settle"]` and marks `requiresTrust: true`).
- `onMissing`: `"warn" | "block"`.
- Layer 4 monotonic merge on existing gates: cannot disable (`enabled: false`) or re-enable (`enabled: true` when disabled) a higher-trust gate (stripped with warning); cannot downgrade `onMissing` from `"block"` to `"warn"`; cannot override `timeoutMs` on a higher-trust gate (stripped with warning; `Math.min` tightening applies only when merging onto an existing `project`-layer gate); `triggers` merges as a union (additive only), and adding any new non-`manual` trigger (`before_settle` or `pre_commit`) or changing `command` marks `requiresTrust: true`.
- Exit-code contract: `0` pass, `1` violation (blocks + bounded auto-remediation), `2`/other/timeout fail-closed.

### `piSettings` (Synced to `<TEA_HOME>/settings.json` on `tea` launch)

Only non-executable keys from `NON_EXECUTABLE_PI_KEYS` are synced (plain-object values shallow-merge via `{ ...existing, ...incoming }`; primitives/arrays replace):
- `theme` (defaults to `"tea-light/tea-dark"` when unset in both `settings.json` and `piSettings.theme`)
- `quietStartup` (`tea init` writes starter `"header"`), `tuiMode`, `defaultThinkingLevel`, `hideThinkingBlock`
- `compaction`, `terminal`, `markdown`, `images`, `retry`, `cacheWarming`, `branchSummary`, `editorPaddingX`, `defaultTools`, `codemode`, `notices`

Startup sync notes:
- `syncGlobalPiSettings` seeds `hideThinkingBlock: true` and `defaultTools: ["+codemode"]` in `<TEA_HOME>/settings.json` **only when unset (`undefined`)**—explicit user values in `settings.json` or Layer 2/3 `piSettings` (e.g. `defaultTools: ["-codemode"]` or `hideThinkingBlock: false`) are preserved.
- Any key explicitly set in Layer 2/3 `piSettings` (including `defaultThinkingLevel`) overwrites `<TEA_HOME>/settings.json` on every `tea` launch. Leave `piSettings.defaultThinkingLevel` unset if you want `/effort` saves to stick across restarts.
- Executable keys (`extensions`, `packages`, `skills`, `prompts`, `themes`, `shellPath`, `defaultProjectTrust`) are intentionally ignored by `piSettings` sync.
