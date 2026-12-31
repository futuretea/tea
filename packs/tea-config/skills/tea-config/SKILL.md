---
name: tea-config
description: Inspect, diagnose, and safely modify @futuretea/tea configuration across its 4 layers (tea.config.json, tea.local.json, .tea/config.json, settings.json), mounts, display, guardrails, gates, team, subagents, routing, advisor, web, voice, compactionCache, bundled packs, prompt suggestions, and project trust. Use when the user asks to configure, toggle, tune, or troubleshoot Tea settings.
---

# Tea Configuration Assistant

Guide users to inspect, diagnose, and safely update `@futuretea/tea` configuration without breaking isolation boundaries, overwriting unrelated settings, or introducing Layer 4 security-strip warnings.

For exact key names, valid enums, `piSettings` allowlist, and copy-paste JSON snippets, read [references/config-reference.md](references/config-reference.md).

## Core Rules

1. **Prefer built-in commands before hand-editing JSON**: If a dedicated Tea command exists (`/team`, `/model` / `Ctrl+L`, `/effort`, `/route`, `/advisor`, `/web`, `/agents`, `/agents model --save`, `/agents effort --save`, `/autoupdate on|off`, `/suggestions on|manual|off|model`, `/readonly`, `/footer`, `/tools default <compact|expanded>`, `/tools default thinking <collapsed|expanded>`, `/tools default narration <auto|openai|off>`, `/effects on|off|subtle|power|status`, `tea trust approve|revoke`, `tea init`), use or recommend it first—those paths validate inputs and (when persisting) write atomically with file locks.
2. **Edit the right layer**:
   - **Layer 2 (`<TEA_HOME>/tea.config.json` or `$TEA_CONFIG`)**: shared/team baseline (`mounts`, `display`, `bundledExtensions`, `promptSuggestion`, `autoUpdate`, `compactionCache`, `models`, `team`, `routing`, `advisor`, `web`, `voice`, `guardrails`, `subagents`, `gates`, `piSettings`).
   - **Layer 3 (`<TEA_HOME>/tea.local.json`)**: personal/machine-local overrides; prefer `mountsAppend` here so local additions do not wipe Layer 2 `mounts`.
   - **Layer 4 (`<repo>/.tea/config.json`)**: repository-scoped `gates` and `protectedPaths` ONLY. All other top-level keys are stripped with a warning, and Layer 4 can never weaken higher-trust rules.
3. **Do not hand-edit Tea-managed keys in `<TEA_HOME>/settings.json`**: Put non-executable Pi settings (`theme`, `hideThinkingBlock`, `cacheWarming`, etc.) under `piSettings` in Layer 2 or 3, and control shared `~/.agents` mounting/isolation via `mounts.useUserAgents`, so Tea's startup sync remains the single source of truth. For main-session default model and effort, prefer `/model` (`Ctrl+L`) and `/effort` (which persist to `<TEA_HOME>/settings.json` atomically); only set `piSettings.defaultThinkingLevel` in Layer 2/3 when you intentionally want startup sync to enforce a fixed default on every launch (which overwrites `/effort` saves).
4. **Never write secrets into config files**: Keep provider keys and tokens in `<TEA_HOME>/auth.json` (`0600`) via `tea auth` / `tea init --import-pi-auth` or environment variables—never in `tea.config.json`, `tea.local.json`, or `.tea/config.json`.
5. **Confirm high-impact or shared edits first**: Ask for explicit confirmation before weakening guardrails (`readonly`, `gitWriteAuth`, `secretDrop`, `protectWorkflowState`, `protectedPaths`, `prefixRules`), disabling gates, approving `tea trust`, or modifying a shared Layer 2 `TEA_CONFIG`.
6. **Always verify with `tea doctor`**: After any config edit, run `tea doctor` (or `tea doctor --json`) to confirm zero parse errors and zero unintended security-strip warnings, and tell the user whether `/reload` or restarting `tea` is required.

## Quick Routing

| User Goal | Preferred Path / Target | Takes Effect |
|---|---|---|
| Configure or switch pre-configured team profiles (`team.default` + `team.profiles`), role models (`leader`, `worker`, `advisor`, `reviewer`, `planReviewer`, `securityReviewer`, `fast`), or `/plan` handoff | `/team` (4-tab panel: `Team` / `Profiles` / `Routes` / `Advanced`), `/team use <id>`, `tea --team <id>`, `TEA_TEAM=<id>`, or `team` in Layer 2/3 | Immediate (`/team` / `/team use` / `/team set`) |
| Switch main-session default model or effort | `/model` (`Ctrl+L`), `/team` (`Leader`), or `/effort` (syncs `<TEA_HOME>/settings.json` & `team.leader`) | Immediate (and future sessions) |
| Refresh remote catalogs or sync new provider `/v1/models` | `Ctrl+R` in `/model`, `/model refresh`, or `/model sync [provider]` (writes `<TEA_HOME>/models.json`) | Immediate |
| Change per-agent subagent model or effort (and save) | `/team` (for role defaults) or `/agents` dashboard (`m`/`e`) / `/agents model @<role>` / `/agents effort @<role>` | Next subagent call |
| Configure smart model routing (`tea/<id>`, 2-tier or pure HA) | `/team` (`Routes` tab visual builder) or `routing.routes` in Layer 2/3, then `/model` / `/team` (`tea/<id>`) and `/route [status\|pin\|explain]` | Immediate (`/team` Routes tab, `/route pin`) / `/reload` (manual JSON edit) |
| Configure or toggle single-shot Model Advisor | `/team` (`Advisor`), `/advisor [on\|off\|status\|reset\|ask\|cancel\|<model\|tea/route> [effort]]`, or `team.advisor` + `advisor` in Layer 2/3 | Immediate |
| Configure or toggle native `web_search` / `web_fetch` | `/web [status\|on\|off\|auto\|provider <auto\|deepseek\|kimi\|glm>]` or `web` in Layer 2/3 | Immediate (`/web`) / `/reload` (JSON edit) |
| Change default tool card, thinking, narration, or micro-effects display mode | `/tools default <compact\|expanded>`, `/tools default thinking <collapsed\|expanded>`, `/tools default narration <auto\|openai\|off>`, `/effects [on\|off\|subtle\|power [jade\|fireworks\|flames\|magic]\|status]`, or `display` (`tools`, `thinking`, `narration`, `maxToolLines`, `effects`, `effectsPreset`) in Layer 2/3 | Immediate (`/tools default <compact\|expanded>`, `/effects`) / next turn (`/tools default narration`) / `/reload` or next session (`/tools default thinking`, `display.tools`/`maxToolLines`/`effects`/`effectsPreset` JSON; `Ctrl+T` toggles thinking now) / Restart `tea` (`display.thinking` JSON) |
| Toggle ghost-text input suggestions (`on`/`manual`/`off`) or set fast model | `/suggestions [on\|manual\|off\|status\|model <provider/model\|reset>]`, `promptSuggestion` in Layer 2/3, or `TEA_PROMPT_SUGGESTIONS` | Immediate / next turn |
| Tune compaction cache, anti-thrash, active-work preservation, or transcript archiving | `compactionCache` in Layer 2/3 | Next compaction boundary |
| Toggle update notifications or check for updates | `/autoupdate on\|off\|status\|check`, `autoUpdate.enabled` in Layer 2/3, `TEA_NO_AUTO_UPDATE=1`, or `tea update` in terminal | Immediate / next launch |
| Pin custom model groups in `/model`, `/agents` & `/advisor` | `models.groups` in Layer 2/3 | Immediate |
| Add local skills, rules, agents, or packs without replacing team mounts | `mountsAppend` in `<TEA_HOME>/tea.local.json` | `/reload` (rules/skills/themes/prompts) or next turn (agents/workflows) |
| Hide or block specific skills (`always` / `manual` / `disabled`) | `mounts.skillTiers` (or `mountsAppend.skillTiers`) in Layer 2/3 | `/reload` |
| Force pure `tea-stack` and exclude shared `~/.agents` | `mounts.useUserAgents: false` in Layer 2/3 | Restart `tea` |
| Toggle bundled packs/extensions (`plan`, `goal`, `teaConfig`, `teaStack`, `teaMcp`, `teaGuard`, `teaMemory`, `teaWorkflow`) | `bundledExtensions` in Layer 2/3 | Restart `tea` (`plan`/`goal`/`teaMcp` & bundled CLI `PATH`) or `/reload` (pack skills/rules/agents & `/memory`) |
| Configure MCP servers, MCP Registry discovery, OAuth / Bearer login, or tool exposure (`codemode`/`deferred`/`direct`/`hidden`) | `tea mcp add [--from-registry]\|remove\|list\|login [--grant bearer]\|logout\|registry`, `/mcp` panel (including Registry Catalog), or `<TEA_HOME>/mcp.json` (plus trusted `<cwd>/.pi/mcp.json`) | Immediate (`/mcp` reconnects shared `tea-mcp` bridge) |
| Toggle guardrails (`readonly`, `gitWriteAuth`, `secretDrop`, `protectWorkflowState`, `streamLoopGuard`, `streamInactivityWatchdog`, `toolCallRepair`, `deferredToolAutoActivate`, `cacheControlFallback`, `announcedNextStepNudge`, `redactToolOutput`, `staleWriteCheck`, `runawayGuard`, `toolOutputCapBytes`, `rtkBridge`, `protectedPaths`, `prefixRules`) | `guardrails` in Layer 2/3 (or `protectedPaths` in Layer 4) | Next turn / immediate |
| Add a repository quality gate | `gates` in `<repo>/.tea/config.json`, then `tea trust approve <repo>` | Next `before_settle` / `pre_commit` / `/gate` |
| Configure Pi UI/runtime settings (`theme`, `hideThinkingBlock`, `cacheWarming`, `compaction`, etc.) | `piSettings` in Layer 2/3 | Restart `tea` |
| Override binaries, timeouts, profile directory, default team, suggestions, or update checks via env | Env vars (`TEA_HOME`, `TEA_CONFIG`, `TEA_TEAM`, `TEA_PI_BIN`, `TEA_MCP_BIN`, `TEA_MCP_HOME`, `TEA_GUARD_BIN`, `TEA_MEMORY_BIN`, `TEA_MEMORY_HOME`, `TEA_WORKFLOW_BIN`, `TEA_LENS_BIN`, `TEA_LENS_HOME`, `TEA_HTML_BIN`, `HERDR_BIN_PATH`, `BASH_DEFAULT_TIMEOUT_MS`, `BASH_MAX_TIMEOUT_MS`, `PI_OFFLINE`, `npm_config_registry`, `TEA_NO_AUTO_UPDATE`, `TEA_PROMPT_SUGGESTIONS`) | New shell / restart `tea` |

## Safe Edit Workflow

1. **Inspect current state**: Run `tea doctor --json` (or `tea doctor`) to discover the active `teaHome`, resolved config `sources`, existing `warnings`/`errors`, mount budget, gates, and trust state.
2. **Check schema & pick layer**: Consult [references/config-reference.md](references/config-reference.md) to confirm exact field names, allowed values, and whether the change belongs in Layer 2, Layer 3, Layer 4, or a slash/CLI command.
3. **Read target file before editing**: Read the existing JSON file completely so unrelated keys are preserved. If the file does not exist yet, initialize a minimal `{}` object (only create `<TEA_HOME>` files inside the resolved `teaHome`).
4. **Confirm if risky & apply minimal JSON edit**:
   - Confirm first if weakening guardrails/gates, approving trust, or editing shared team config.
   - Write valid, formatted JSON with only the requested keys changed. Never overwrite unreadable/corrupt JSON without showing the parse error to the user first.
5. **Verify & advise reload/restart**:
   - Run `tea doctor` to verify zero errors and confirm the effective value took hold.
   - If a new or modified Layer 4 gate was added, remind the user (or run with confirmation) `tea trust approve <repo>` so the gate is not blocked as untrusted.
   - Clearly state whether the change applies immediately, after `/reload`, or after restarting `tea`.

## Anti-Patterns

| Anti-Pattern | What to Do Instead |
|---|---|
| Putting `mounts`, `mountsAppend`, `display`, `team`, `subagents`, `promptSuggestion`, `autoUpdate`, `compactionCache`, `models`, `routing`, `advisor`, `web`, `voice`, `bundledExtensions`, `guardrails`, or `piSettings` into `.tea/config.json` | Put them in Layer 2 (`tea.config.json`) or Layer 3 (`tea.local.json`); Layer 4 accepts only `gates` and `protectedPaths` |
| Setting `mounts.skills` in `tea.local.json` when intending to add onto Layer 2 mounts | Use `mountsAppend.skills` in `tea.local.json` so Layer 2 mounts are preserved |
| Putting `extensions`, `packages`, or `shellPath` inside `piSettings` | Only non-executable allowlisted keys in `NON_EXECUTABLE_PI_KEYS` are synced; executable Pi keys are intentionally ignored |
| Hand-editing `<TEA_HOME>/settings.json` for `theme` or `skills` isolation | Configure `piSettings.theme` or `mounts.useUserAgents` in Layer 2/3 so startup sync does not diverge |
| Setting `piSettings.defaultThinkingLevel` in Layer 2/3 while expecting `/effort` saves to persist across restarts | Startup sync overwrites `settings.json` with `piSettings.defaultThinkingLevel`; leave it unset in `piSettings` and use `/effort` (or `/model`) unless enforcing a fixed team default |
| Adding a Layer 4 repo gate and forgetting project trust | Run `tea trust approve <repo>` (after user confirmation) and verify via `tea trust list` / `tea doctor` |
| Leaving invalid JSON or skipping post-edit verification | Always run `tea doctor` after editing and confirm `errors` is empty |
