---
name: tea-config
description: Inspect, diagnose, and safely modify @futuretea/tea configuration across its 4 layers (tea.config.json, tea.local.json, .tea/config.json, settings.json), mounts, guardrails, gates, subagents, bundled packs, prompt suggestions, and project trust. Use when the user asks to configure, toggle, tune, or troubleshoot Tea settings.
---

# Tea Configuration Assistant

Guide users to inspect, diagnose, and safely update `@futuretea/tea` configuration without breaking isolation boundaries, overwriting unrelated settings, or introducing Layer 4 security-strip warnings.

For exact key names, valid enums, `piSettings` allowlist, and copy-paste JSON snippets, read [references/config-reference.md](references/config-reference.md).

## Core Rules

1. **Prefer built-in commands before hand-editing JSON**: If a dedicated Tea command exists (`/model` / `Ctrl+L`, `/effort`, `/agents`, `/agents model --save`, `/agents effort --save`, `/autoupdate on|off`, `/suggestions on|off`, `/readonly`, `/footer`, `/tools`, `tea trust approve|revoke`, `tea init`), use or recommend it first—those paths validate inputs and write atomically with file locks.
2. **Edit the right layer**:
   - **Layer 2 (`<TEA_HOME>/tea.config.json` or `$TEA_CONFIG`)**: shared/team baseline (`mounts`, `bundledExtensions`, `promptSuggestion`, `autoUpdate`, `models`, `guardrails`, `subagents`, `gates`, `piSettings`).
   - **Layer 3 (`<TEA_HOME>/tea.local.json`)**: personal/machine-local overrides; prefer `mountsAppend` here so local additions do not wipe Layer 2 `mounts`.
   - **Layer 4 (`<repo>/.tea/config.json`)**: repository-scoped `gates` and `protectedPaths` ONLY. All other top-level keys are stripped with a warning, and Layer 4 can never weaken higher-trust rules.
3. **Do not hand-edit Tea-managed keys in `<TEA_HOME>/settings.json`**: Put non-executable Pi settings (`theme`, `hideThinkingBlock`, `cacheWarming`, etc.) under `piSettings` in Layer 2 or 3, and control `~/.agents/skills/*` exclusion via `mounts.ignoreUserAgentsSkills`, so Tea's startup sync remains the single source of truth. For main-session default model and effort, prefer `/model` (`Ctrl+L`) and `/effort` (which persist to `<TEA_HOME>/settings.json` atomically); only set `piSettings.defaultThinkingLevel` in Layer 2/3 when you intentionally want startup sync to enforce a fixed default on every launch (which overwrites `/effort` saves).
4. **Never write secrets into config files**: Keep provider keys and tokens in `<TEA_HOME>/auth.json` (`0600`) via `tea auth` / `tea init --import-pi-auth` or environment variables—never in `tea.config.json`, `tea.local.json`, or `.tea/config.json`.
5. **Confirm high-impact or shared edits first**: Ask for explicit confirmation before weakening guardrails (`readonly`, `gitWriteAuth`, `secretDrop`, `protectWorkflowState`, `protectedPaths`), disabling gates, approving `tea trust`, or modifying a shared Layer 2 `TEA_CONFIG`.
6. **Always verify with `tea doctor`**: After any config edit, run `tea doctor` (or `tea doctor --json`) to confirm zero parse errors and zero unintended security-strip warnings, and tell the user whether `/reload` or restarting `tea` is required.

## Quick Routing

| User Goal | Preferred Path / Target | Takes Effect |
|---|---|---|
| Switch main-session default model or effort | `/model` (`Ctrl+L`) or `/effort` (choose save to `<TEA_HOME>/settings.json`) | Immediate (and future sessions) |
| Refresh remote catalogs or sync new provider `/v1/models` | `Ctrl+R` in `/model`, `/model refresh`, or `/model sync [provider]` (writes `<TEA_HOME>/models.json`) | Immediate |
| Change subagent model or effort (and save) | `/agents` dashboard (`m`/`e`) or `/agents model` / `/agents effort` (interactive picker, or `--save` Layer 2 / `--save=local` Layer 3) | Next subagent call |
| Toggle ghost-text input suggestions or set fast model | `/suggestions on\|off` or `promptSuggestion` in Layer 2/3 | Immediate / next turn |
| Toggle update notifications or check for updates | `/autoupdate on\|off\|status\|check`, `autoUpdate.enabled` in Layer 2/3, `TEA_NO_AUTO_UPDATE=1`, or `tea update` in terminal | Immediate / next launch |
| Pin custom model groups in `/model` & `/agents` | `models.groups` in Layer 2/3 | Immediate |
| Add local skills, rules, agents, or packs without replacing team mounts | `mountsAppend` in `<TEA_HOME>/tea.local.json` | `/reload` (rules/skills/themes/prompts) or next turn (agents/workflows) |
| Hide or block specific skills (`always` / `manual` / `disabled`) | `mounts.skillTiers` (or `mountsAppend.skillTiers`) in Layer 2/3 | `/reload` |
| Exclude shared `~/.agents/skills/*` | `mounts.ignoreUserAgentsSkills: true` in Layer 2/3 | Restart `tea` |
| Toggle bundled packs/extensions (`plan`, `goal`, `teaConfig`, `teaStack`, `teaMcp`, `teaGuard`, `teaWorkflow`) | `bundledExtensions` in Layer 2/3 | Restart `tea` (`plan`/`goal` & bundled CLI `PATH`) or `/reload` (pack skills/rules/agents) |
| Toggle guardrails (`readonly`, `redactToolOutput`, `staleWriteCheck`, `runawayGuard`, `protectWorkflowState`, `protectedPaths`) | `guardrails` in Layer 2/3 (or `protectedPaths` in Layer 4) | Next turn / immediate |
| Add a repository quality gate | `gates` in `<repo>/.tea/config.json`, then `tea trust approve <repo>` | Next `before_settle` / `pre_commit` / `/gate` |
| Configure Pi UI/runtime settings (`theme`, `hideThinkingBlock`, `cacheWarming`, `compaction`, etc.) | `piSettings` in Layer 2/3 | Restart `tea` |
| Override binaries, profile directory, or auto-update via env | Env vars (`TEA_HOME`, `TEA_CONFIG`, `TEA_PI_BIN`, `TEA_MCP_BIN`, `TEA_GUARD_BIN`, `TEA_WORKFLOW_BIN`, `TEA_NO_AUTO_UPDATE`) | New shell / restart `tea` |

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
| Putting `mounts`, `subagents`, `promptSuggestion`, `autoUpdate`, `models`, `bundledExtensions`, `guardrails`, or `piSettings` into `.tea/config.json` | Put them in Layer 2 (`tea.config.json`) or Layer 3 (`tea.local.json`); Layer 4 accepts only `gates` and `protectedPaths` |
| Setting `mounts.skills` in `tea.local.json` when intending to add onto Layer 2 mounts | Use `mountsAppend.skills` in `tea.local.json` so Layer 2 mounts are preserved |
| Putting `extensions`, `packages`, or `shellPath` inside `piSettings` | Only non-executable allowlisted keys in `NON_EXECUTABLE_PI_KEYS` are synced; executable Pi keys are intentionally ignored |
| Hand-editing `<TEA_HOME>/settings.json` for `theme` or `skills` isolation | Configure `piSettings.theme` or `mounts.ignoreUserAgentsSkills` in Layer 2/3 so startup sync does not diverge |
| Setting `piSettings.defaultThinkingLevel` in Layer 2/3 while expecting `/effort` saves to persist across restarts | Startup sync overwrites `settings.json` with `piSettings.defaultThinkingLevel`; leave it unset in `piSettings` and use `/effort` (or `/model`) unless enforcing a fixed team default |
| Adding a Layer 4 repo gate and forgetting project trust | Run `tea trust approve <repo>` (after user confirmation) and verify via `tea trust list` / `tea doctor` |
| Leaving invalid JSON or skipping post-edit verification | Always run `tea doctor` after editing and confirm `errors` is empty |
