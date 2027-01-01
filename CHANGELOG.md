# Changelog

All notable changes to `@futuretea/tea` are documented in this file.

## [0.30.4] - 2027-01-01

- Preserve consecutive spaces verbatim in live subagent `[spill]` artifact lines: pass `{ collapseWhitespace: false }` to `sanitizeTerminalInlineText` in `formatSubagentArtifactLine` so temporary paths containing consecutive spaces (e.g. `temp  files`) remain verbatim and copy-accessible across CLI and TUI while continuing to strip terminal escape sequences and unsafe control characters.
- Report complete multi-field diagnostics on incomplete team-switch rollbacks: remove the early return in `collectModelReadbackMismatches` so both `model` and `thinkingLevel` `expected`/`actual` mismatches are checked and reported independently when a double-fault rollback leaves both unrecovered.

## [0.30.3] - 2027-01-01

- Harden team-switch rollback against post-side-effect throws: remove post-return `modelMutated` / `committed` gates in `session-switch.ts` and `plan-handoff.ts`; on any failure in `setModel`, `setThinkingLevel`, `appendEntry` (including `entry_appended` subscriber throws after JSONL persistence), or UI sync, re-read actual session model, thinking level, team selection, plan state, and advisor override against the pre-switch snapshot, compensate every diverged field, calibrate UI badges, and verify post-rollback readback before reporting rollback success—explicitly reporting actual state and unrecovered items without emitting `tea:team-changed` when rollback is incomplete.
- Improve subagent spill-path matching and TUI detail cache freshness: prioritize matching known full `spill` artifact paths ahead of text scanning across history display, preview cropping, artifact extraction, and duplicate-dispatch notices; support consecutive spaces (e.g. `temp  files`) and balanced parentheses (e.g. `temp (copy)`) in temporary directory paths without misclassifying live files or swallowing prose/URLs; and invalidate `SubagentDashboardState` detail cache when leaving or re-entering detail view (`b`/`Esc`/`Enter`) so deleted `output.log` files update immediately across CLI, TUI, completions, and persisted reloads.

## [0.30.2] - 2027-01-01

- Harden parallel subagent 429 rate-limit cooldowns and queue wakeups: record quota-scoped 429 cooldowns unconditionally even when a task exhausts retries so subsequent same-scope tasks respect `Retry-After` without affecting independent providers, and share per-scan clock snapshots plus one-shot cooldown-expiry tracking between `ParallelTaskQueue.next` and `ParallelRateLimitController` to eliminate lost wakeups across cooldown boundaries while preventing busy-spinning.
- Complete team-switch exception compensation and `/plan` vanished-default handling: snapshot prior model, thinking level, team selection, plan state, and advisor override before switching so failures in `setThinkingLevel`, `appendEntry`, or UI sync roll back cleanly (or calibrate UI to actual state on incomplete rollback) without emitting false `tea:team-changed` events; sync `deferredLeaderSwitch` bidirectionally across multi-switches during `/plan` Worker execution and explicitly report restore failures on `/plan exit` when a deferred default/leader target disappears mid-flight while still exiting cleanly and preserving originally-targetless and non-switch restoration semantics.
- Expand expired temporary spill-path detection and unify pre-crop preview validation: replace the spill-path regex with a bounded linear-time scanner supporting adjacent CJK punctuation, trailing English periods, spaces in directory names, and CJK directory segments while skipping URLs and avoiding prose swallowing; apply unified expiry rewriting before redacting and clipping previews across `/agents history` CLI lists, slash completions, `/agents` TUI Runs/Detail views, and duplicate-dispatch messages.

## [0.30.1] - 2027-01-01

- Fix atomic session team switching and `/plan` exit model restoration: validate target team leader models and complete main-session model switches before committing `tea-team-selection`, badges, advisor overrides, or `tea:team-changed` events so unauthenticated or failing switches leave prior state untouched and report explicit errors (including pinning failed `TEA_TEAM` startups cleanly); unify normal and deferred team leader target resolution, track `deferredLeaderSwitch` on `PlanBranchState`, restore the active team's leader or `settings.json` default model when teams changed during `/plan` Worker execution while preserving prior-model restoration when unchanged, and surface restoration auth/switch errors without trapping `/plan exit`.
- Isolate multi-provider parallel rate limiting and share parent-child route model health: split parallel subagent 429 cooldowns and AIMD concurrency throttling by quota scope (`provider + baseUrl` / route key) while enforcing the global `maxConcurrency` ceiling and preventing head-of-line blocking or waiter deadlocks; share the parent session's `RouteModelHealthTracker` with explicit virtual-route and unwrapped inherited-route subagents so already-cooled models are avoided without cross-parent leakage.
- Unify in-memory and persisted subagent history display with live spill-artifact validation and bounded storage: validate `output.log` artifacts via `lstatSync` (rejecting deleted files and symlinks), replace cleaned-up or evicted spill paths in both artifact lists and inline summaries with explicit expiry notices while keeping bounded summaries across `/agents history` and the `/agents` TUI dashboard, and enforce secret-redacted-first size bounds on stored prompts, summaries, and artifact lists.

## [0.30.0] - 2027-01-01

- Harden routing and team profile scheduling: canonicalize bare and mixed-case provider/model references across route validation, health cooldowns, retry escalation, `/route status`, and cost stats; guard dynamic team role alias lookups with `Object.hasOwn`; fall back cleanly to `settings.json` default models when switching to default or leaderless team profiles without mutating global settings; and skip global `team.leader` back-sync when cleared via a local tombstone.
- Harden subagent persistence, spill handling, and stream guardrails: preserve single spill output paths across foreground, parallel, and background subagents without double-spilling; reject prototype keys (`__proto__`, `constructor`, `prototype`) in persisted subagent run lookups; exclude one-shot OpenAI Responses `response.in_progress` and `response.queued` events from keepalive dead-socket detection so long reasoning streams retain their full idle budget; and use own-property / null-prototype lookups in tool-call argument repair.
- Fix Mode A prompt-cache alignment and surgical `/shake` projection: convert captured `AgentMessage[]` wire snapshots via Pi's `convertToLlm` before `streamSimple` in `PromptSuggestionController` so `custom` reminders (including Turn-1 `tea-date-notice`), `compactionSummary`, `branchSummary`, and included `bashExecution` entries stay KV-cache aligned with the main session; defer thinking/pairing stripping to the end of `/shake` message projection so same-delta `toolExchange` + `block`/`prose` splices address unshifted block indices while preserving inline `toolResult` images unless explicitly shaken.
- Strengthen secret hygiene and footer telemetry parity: redact multi-line high-confidence secrets before newline flattening and truncation in model-catalog sync errors and prompt-suggestion footprints/shell calls so truncated PEM private keys never leak body lines, and align incremental TUI footer `latestPrefixDrift` filtering with full-scan session usage analytics.

## [0.29.0] - 2026-12-31

- Add tiered mid-typing inline completion in `TeaPromptEditor` (`promptSuggestion.inline`: `auto` | `local` | `off`, default `auto`, controlled via `/suggestions inline`), combining 0ms local history/path/identifier completion with debounced fast-model AI suffix continuation beneath post-turn suggestions (`Tab`/`Right` to accept, `Esc` to dismiss), and preserve prompt suggestion context across compaction and compacted-session resume.
- Add `batch_edit` with in-memory multi-file match preflight and pre-write canonical path and content-hash re-verification while preserving guardrails, stale-write checks, `/rewind`, accessed-paths disclosure, and `tea-lens` diagnostics.
- Harden subagent lifecycle and parallel execution with atomic persisted run recovery under `<TEA_HOME>/subagent-runs/` (read-only cross-process recovery by default, explicit opt-in for mutating recovery), a 128-entry / 2h TTL resumable run store separated from capped UI recents, and grouped parallel prompt-cache warmup with leader failover and 429 AIMD recovery.
- Improve routing resilience, `tea-lens` diagnostics, cost accounting, and `/shake`: add failure classification and bounded `Retry-After` model cooldowns surfaced in `/route status`, asynchronous delayed `tea-lens` post-edit diagnostic follow-ups with deduplication and stale-result discard, unified main/subagent/auxiliary cost splits across `/route status`, `/context`, and the TUI footer, and single-scan `/shake` execution with pre-write budget verification.

## [0.28.0] - 2026-12-31

- Support pre-configured multi-team profiles (`team.profiles` and `team.default`, backward compatible with flat `team.*`) with per-session switching via `tea --team <id>`, `TEA_TEAM=<id>`, `/team use <id>`, and the 4-tab `/team` panel (`Team`, `Profiles`, `Routes`, `Advanced`), persisted per session branch across `tea -r`/`tea -c` without mutating global `settings.json`, with a footer `tea-team` badge and full integration across `/plan` handoff/restore, subagents, advisor, prompt/`/btw` suggestions, `/voice` polish, and `tea doctor`.
- Animate the startup Tea wordmark once on fresh fullscreen TUI sessions using the active effects preset without shifting workspace details or release notes, keeping regular mode static to preserve terminal scrollback.

## [0.27.0] - 2026-12-30

- Migrate `html_view` and `/html` from headless Chromium CDP + Kitty/iTerm2 frame streaming to a native OS WebView window backed by bundled `@futuretea/tea-html@0.1.0`, preserving confined loopback asset serving, fail-closed `TEA_HTML_BIN` resolution, `tea doctor` checks, and a compact waiting panel; refine `html_view` selection guidance so proactive popups are reserved for interactive user decisions while advice and explanations stay in the terminal.
- Upgrade bundled `@futuretea/tea-lens` to `0.3.0` with 15-language code intelligence support (adding Kotlin, Scala, Swift, PHP, Ruby, C#, and Lua), expanded workspace markers and trust hints, and read-only guard recognition for `--allow-workspace-bins`.
- Remove `before_settle` from the built-in default `tea-guard` gate triggers (now `pre_commit` and `manual` by default; Layer 2–3 configs can opt back into `before_settle` directly and Layer 4 configs via project trust).
- Refresh TUI footer and context-window usage immediately after `/shake`.

## [0.26.1] - 2026-12-30

- Infer `teamRole` during agent card discovery (`subagents.profiles.<name>.role` > card `role:` frontmatter > canonical card name via `inferTeamSubagentRole`) so canonical mounted cards such as `coding` and `code-review` automatically shadow built-in `worker` / `code-reviewer` cards and display `role=...` badges without duplicating catalog entries or requiring explicit `role:` frontmatter.

## [0.26.0] - 2026-12-30

- Add zero-LLM surgical context reduction via `/shake [preview|auto|dead|tools|thinking|images|undo|status|help]`, featuring dead-weight detection (`superseded-read`, `resolved-error`, `redundant-listing`), tool-semantic structural compaction (`read`/`lens`, `bash`, `grep`/`find`/`ls`), working-set and active-turn protections, warm/cold Prompt Cache break-even analysis, redacted `0600` recovery archives under `<TEA_HOME>/compaction-archive/`, branch-scoped lossless `/shake undo`, and `/btw` prefix alignment.
- Add cache-aware 3-tier automatic reduction (`compactionCache.autoShake`, default `true`): keeps warm prompt caches untouched on normal turns, auto-shakes large cold-prefix resumes (idle ≥ 5m, model switch, or post-compaction), and intercepts automatic `threshold` compactions when mechanical shaking clears headroom (never blocking `/compact` or `overflow` recovery).
- Upgrade `/context` to a 3-tab inline panel (`Context Breakdown · Shake · Usage & Cache`, `/context shake`) with interactive region selection (`Space`/click, `d` dead-only, `a` auto), live in-place apply (`Enter`) and undo (`u`), and immediate post-shake token refresh.
- Replace hardcoded external skill lists in `/team` subagent role inference with data-driven `SKILL.md` frontmatter `role:` metadata (`worker`, `reviewer`, `plan-reviewer`, `security-reviewer`).

## [0.25.0] - 2026-12-30

- Add unified `team` role models (`leader`, `worker`, `advisor`, `reviewer`, `planReviewer`, `securityReviewer`, `fast`, `planHandoff`), built-in team subagents, `team.fast` inheritance (`promptSuggestion`/`voice`/advisor summary), and a 3-tab `/team` panel (`Team`/`Routes`/`Advanced`) with a visual Smart Route builder.
- Upgrade `routing.routes` to support pure HA failover (optional `economy`), warm-context/workflow `primary` stickiness, review/advisor `noEconomy`, and native subagent `tea/<id>` execution; enable auto-gated `advisor.enabled: true` and `/plan approve` Leader↔Worker compact handoff (`--compact`/`--keep`).
- **Breaking (0.x)**: Removed `advisor.{model,effort,summaryModel}` and `subagents.{defaultModel,defaultEffort,defaultThinkingLevel}` (now blocking `tea doctor` errors) — migrate to `team.advisor`, `team.fast`, and `team.worker`/`team.reviewer`.
- Add built-in `/tr` inline streaming translation extension with configurable language pair, style, glossary, and shortcuts.
- Unify MCP lifecycle management (`enable`/`disable`/`reconnect`/`uninstall`), guided `/mcp` Catalog sign-in, explicit bridge/auth error reporting, and event-driven external state reconciliation without restart or `/reload`.
- Redesign the TUI footer and observability suite with a clickable usage/cache footer, dual-tab `/context` panel (Context Breakdown + Usage & Cache), 3-row `/footer detailed` Telemetry Deck with preset OKLCH effects, racing redline `/effort` kinetics, `/pulse` ECG activity scene, and `/agents` light-flow rail.
- Upgrade bundled `@futuretea/tea-mcp` to `0.6.2` and `@futuretea/tea-guard` (with synced `agent-hooks.md` and `entropy-remediation.md` skill references) to `0.13.0`.

## [0.24.0] - 2026-12-29

- Add KV-cache-safe lazy hierarchical disclosure for workspace `REVIEW.md` (inline) and `CONTRACT.md` (compact outline pointers), and inject user global rules plus deduplicated lazy workspace context into isolated subagents across same-session `resume`.
- Add background `/pomo` (`/pomodoro`) Pomodoro timer with an inline Timer/Presets/Stats panel, below-editor countdown dock, completion alerts/Power Mode bursts, and atomic `<TEA_HOME>/pomo-state.json` persistence.
- Support copying raster images from assistant replies and tool results to the OS clipboard via reply action bar `[copy img]` chips and the `/image` command and inline picker panel.
- Upgrade `/voice` dictation and `/polish` with a DeepSeek ASR preset, Hold-Space push-to-talk with retryable audio stash and skip-polish controls, an interactive 3-tab `/voice` setup panel, a grouped `/polish model` picker, and a 2-row OKLCH acoustic spectrum bar.

## [0.23.0] - 2026-12-29

- Add context-aware `/polish` prompt polishing and native terminal `/voice` dictation with in-memory WAV recording, live waveform bar, `/fm` auto-pause/resume, OpenAI-compatible STT presets, and `tea doctor` checks.
- Add an inline effort slider with shimmer effects to the `/model` picker and effort selector.
- Render themed Markdown (syntax-highlighted code blocks, tables, and clickable `file://` links) in `/plan` review and view panels.
- Support `/clear` and `/new` to start a fresh `/btw` session and `/exit` to close the drawer.
- Add a dormant-by-default `hc-bridge` local Unix socket extension with optional `plan_review` approach options, hardened reconnect backoff, and secret redaction.

## [0.22.1] - 2026-12-29

- Expose capability-scoped `tea-lens` code intelligence across subagent entrypoints (`subagent`, `parallel_readonly_subagents`, `resume`, `/agents`, and delegated `workflow_step`), with silent post-edit/write delta diagnostics for `write` subagents, mutation-blocked read-only access for non-write subagents, zero overhead in non-code workspaces, and `/btw` excluded.

## [0.22.0] - 2026-12-29

- Add cross-platform `/fm` background internet radio with curated coding/focus presets, Radio Browser directory search, custom URLs, live ICY track titles, and a below-editor status strip.
- Add `/dive` with light and dark dolphin scenes. Both `/ride` and `/dive` respond to typing and model output speed.
- Refine prompt suggestion strategy around goal-focused replies, relax bans on meaningful short confirmations, and skip redundant retries after explicit abstentions or safety-filtered responses.
- Align `tea-light` Markdown coloring and border contrast with `tea-dark`, and add `tea-ember-light` so `/ride` matches light terminals automatically.
- Upgrade bundled Pi runtime to `1.12.0`, preserving clickable `file://` links, live `markdown.showLinkUrls`, MCP codemode pending namespaces, and clean `ModelRuntime` disposal.
- Suppress upstream Pi startup changelogs and display Tea's own upgrade notes and `/changelog` viewer instead.

## [0.21.1] - 2026-12-29

- Add session-only `/ride` mode with a seven-row live activity track and Ember palette.
- Add one-click full-reply copy button to the assistant reply action bar.
- Show the `[↑ Top]` jump-to-top chip only when a reply exceeds viewport height.

## [0.21.0] - 2026-12-28

- Add long-reply jump-to-top chip, OSC 133 turn anchors, and fullscreen viewport scroll shortcuts (`Shift+Up`/`Shift+Down`/`Shift+Home`/`Shift+End`).
- Auto-background earlier same-turn read-only subagent calls.
- Keep `html_view` interactive frames responsive during scrolling and terminal resize.

## [0.20.0] - 2026-12-28

- Color settled assistant Markdown headings, emphasis, code, quotes, bullets, and tables while keeping streaming native.
- Integrate external MCP credential provider plugins, device-code TUI auth flow, and `tea-mcp@0.6.1`.
- Upgrade bundled `@futuretea/tea-memory` to `0.2.4`.

## [0.19.0] - 2026-12-28

- Integrate MCP Registry v0.1 discovery (`--from-registry`), same-origin Bearer auth, and `tea-mcp@0.5.0`.

## [0.18.0] - 2026-12-28

- Integrate bundled `@futuretea/tea-lens` code intelligence (8 languages: Go, TypeScript, JavaScript, Rust, Python, Java, C, C++) with zero-spawn Unix socket IPC, LSP discoverability hints, and impact analysis.
- Add three-state prompt suggestion switch (`on`/`manual`/`off`) and first-principles prompt strategy.
- Align workflow status spacing and add completion micro-effects.

## [0.17.1] - 2026-12-27

- Add `/refresh` command and enhanced `/reload` for live `AGENTS.md` and skills refresh.
- Enable Power Mode and subtle composer effects inside the `/btw` drawer.
- Prevent duplicate `/mcp` registration when launching bundled Pi.

## [0.17.0] - 2026-12-27

- Unify MCP configuration (`mcp.json`), `tea mcp` CLI, Pi `/mcp` panel, and read-only guardrails over `tea-mcp@0.4.1`.

## [0.16.1] - 2026-12-26

- Enable in-composer Power Mode effects by default with a 3-row fallback on short terminals and aligned mouse hit-testing.

## [0.16.0] - 2026-12-26

- Add in-composer Power Mode effects (particle sky, OKLCH ink glow, presets) and subtle typing/todo completion micro-effects.
- Improve theme contrast with jade accents and keep key details visible across narrow panes.
