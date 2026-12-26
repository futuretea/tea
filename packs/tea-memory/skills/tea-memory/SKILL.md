---
name: tea-memory
description: Use tea-memory for cross-agent local semantic memory recall, durable preference and decision storage, MCP setup, and diagnostics (init, doctor, retrieve, search, add, update, delete, rebuild, sleep, archive).
---

# tea-memory Agent Skill

Guide AI coding agents to set up, query, maintain, and troubleshoot `tea-memory` — a zero-CGO local semantic memory service (CLI, loopback HTTP daemon, MCP server, and `@futuretea/tea` extension) shared across coding agents.

## Core Rules

1. **Recall before guessing, without duplicating `@futuretea/tea` hooks**: Use MCP `memory_retrieve` or `tea-memory retrieve --project <repo> "<message>" --json` before answering tasks that depend on user preferences, past architectural decisions, or repository conventions. If the `@futuretea/tea` extension is already active in the current session, per-turn recall and extraction already run automatically—inspect previous recalls with `/memory last` instead of manually re-running `retrieve`/`extract` every turn.
2. **Store only durable, project-scoped, secret-free facts**: Save lasting preferences, architecture decisions, and recurring pitfalls—never raw source files, one-off debugging logs, or credentials/tokens (do not rely on `redact.Text` as permission to submit secrets). Always pass a consistent `--project` / `projectId`: prefer the credential-free normalized Git `origin` remote in lowercase `host/owner/repo` form (for example `github.com/org/repo`, stripping userinfo, `.git`, and default ports), falling back to the main repository name when no non-local `origin` remote exists (for linked git worktrees, resolve to the main repository while keeping submodules isolated). Use `update` or `delete` when an older fact is superseded.
3. **Require explicit user approval for downloads, credential reuse, and destructive clears**: Never run `tea-memory clear --yes`, enable `--reuse-tea-auth` (`~/.tea/auth.json`), or trigger local model downloads (`models download`, `init --yes`, or `init --model <local-id>` without `--skip-download`) without asking the user first. In non-TTY agent shells, bare `tea-memory init` and `tea-memory init --skip-download` fail—pass explicit flags matching the user's confirmed choices (or `tea-memory init --yes --skip-download` / `tea-memory init --model <id> --skip-download` to save config before downloading).
4. **Diagnose read-only first and respect graceful degradation**: Missing models, unconfigured LLMs, or dimension mismatches never lose memory text (`tea-memory` falls back to CJK/code-aware lexical ranking). Always inspect strictly read-only `tea-memory doctor --json` and `tea-memory daemon status --json` (which never spawn a daemon or create an empty DB) before editing `config.json`, running `rebuild`, or restarting the daemon.
5. **Preview before sleep consolidation and use archive restore for recovery**: Prefer `tea-memory sleep preview --json` to inspect proposed archives/syntheses before running `tea-memory sleep run --json`. Recover archived memories via `tea-memory archive list --json` and `tea-memory archive restore <archive-id> --json`.

## Workflows

### 1. Detect Installation & First-Time Setup

1. Check locally without hitting the network: `command -v tea-memory`.
2. If not installed, stop and present official installation options:
   - npm (macOS `arm64`/`x64`, Linux `x64`/`arm64` prebuilt zero-CGO binaries + `@futuretea/tea` extension): `npm install -g @futuretea/tea-memory`
   - GitHub Releases (verify `SHA256SUMS.txt`): `https://github.com/futuretea/tea-memory/releases`
   - Go source (`Go 1.26+`, zero CGO): `go install github.com/futuretea/tea-memory/cmd/tea-memory@latest`
3. Ask the user which local model (`multilingual-e5-small` for CJK/multilingual, `all-MiniLM-L6-v2` for lightweight English, or `disabled`) and optional LLM they want, then run non-interactive setup with explicit flags (bare `tea-memory init` requires an interactive TTY) and verify read-only:
   ```bash
   tea-memory init --model multilingual-e5-small --skip-download --json
   # Or, once the user approves downloading the local model:
   tea-memory init --model multilingual-e5-small --llm openai:gpt-4o-mini --json
   tea-memory doctor --json
   ```

### 2. Daily Recall & Memory Management

Prefer MCP tools (`memory_retrieve`, `memory_search`, `memory_add`, `memory_list`, `memory_update`, `memory_delete`, `memory_status`) when mounted; otherwise use CLI with `--json` for structured output (pass `--direct` only when explicitly bypassing the background daemon):

```bash
tea-memory retrieve --project <repo> "<current question>" --json
tea-memory search --project <repo> "<keywords or concept>" --json
tea-memory add --project <repo> --durability permanent "<concise reusable fact>" --json
tea-memory list --project <repo> --limit 20 --json
tea-memory update <id> "<updated fact>" --json
tea-memory delete <id> --json
```

### 3. Diagnostics, Rebuilds & Sleep Consolidation

Run read-only `tea-memory doctor --json` (and inspect `search`/`retrieve` warnings) to map symptoms to targeted fixes:

- **Undownloaded local model** (`doctor`: `embeddingReady: false`; `search`/`retrieve`: `byWords: true`, `noEmbeddingModel: true`): after user approval, run `tea-memory models download multilingual-e5-small` and set `tea-memory config set memory.embeddingModel local:multilingual-e5-small` (or download `all-MiniLM-L6-v2` to match the default).
- **Model or vector dimension mismatch** (`doctor`: `needsRebuild: true` or `withoutVectors > 0`; `search`/`retrieve`: `"vector dimension mismatch"`): run `tea-memory rebuild --json` (atomic swap; aborts without wiping existing vectors on failure).
- **Extraction failures** (`doctor`: `extractHealth.consecutiveErrors > 0`): verify `memory.llmModel` (`tea-memory config show --json`), API key env var or provider config, and network reachability.
- **Stale daemon metadata or version drift** (`doctor`: `staleDaemonMeta: true`): run `tea-memory daemon restart --json` (never delete `daemon.lock` manually).
- **Recall noise, latency, or rewrite tuning**: adjust `memory.similarityThreshold` (`0..1`), `memory.maxRetrievedMemories` (`1..20`), `memory.autoRetrieve`, `memory.autoSummarize`, `memory.queryRewriting` (defaults to `false` for fast local vector recall), `memory.rewriteModel` (optional fast model separate from `memory.llmModel`), or `memory.rewriteTimeoutMs` (`100..30000`, default `3000`) via `tea-memory config set <key> <value>` (or pause one `@futuretea/tea` session via `/memory pause` / `/memory resume`).
- **Consolidation & recovery**:
  ```bash
  tea-memory sleep preview --json
  tea-memory sleep run --json
  tea-memory archive list --json
  tea-memory archive restore <archive-id> --json
  ```

### 4. Cross-Agent MCP Setup

Recommend stdio MCP so Claude Code, Codex, AGY, and Cursor share one warm local daemon and daily sleep scheduler:

```json
{
  "mcpServers": {
    "tea-memory": {
      "command": "tea-memory",
      "args": ["mcp"]
    }
  }
}
```

For loopback Streamable HTTP MCP, run `tea-memory mcp --transport http --listen 127.0.0.1:23102` (stores generated bearer token in `0600` `<dataDir>/mcp.json`; never expose non-loopback interfaces or print tokens in logs).

## Anti-Patterns

| Anti-Pattern | What to Do Instead |
|---|---|
| Running `tea-memory clear --yes` without explicit confirmation | List target scope first (`tea-memory list --project <repo> --json`) and wait for user approval |
| Running bare `tea-memory init` or `init --skip-download` in a non-TTY agent shell | Pass explicit flags (`--model ... --skip-download` or `--yes --skip-download`) after confirming user preferences |
| Enabling `--reuse-tea-auth` silently during setup | Keep `reuseTeaAuth: false` by default; ask the user before opting in to read-only `~/.tea/auth.json` |
| Dumping full files, stack traces, or secrets into `memory_add` / `add` | Distill into 1–2 concise sentences covering only durable decisions, preferences, or root-cause pitfalls |
| Binding daemon or HTTP MCP to `0.0.0.0` or printing bearer tokens | Keep loopback-only addresses (`127.0.0.1` / `::1`) and read tokens only from `0600` `daemon.json`/`mcp.json` |
| Using inconsistent `projectId` strings across clones or linked git worktrees | Normalize non-local `origin` remotes to lowercase `host/owner/repo` (or resolve linked worktrees to the main repo name when no remote exists) so parallel clones/worktrees share project memories |
