# Coding-Agent Stop Hooks & Pre-Commit Hook Recipes

Use these local hook recipes to run `tea-guard` automatically at the end of a coding-agent turn or before every commit. All hooks stay 100% offline (they never download binaries or auto-trust external plugins).

## 1. Pre-Commit Git Hook (`--staged`)

Always prefer `--staged` in pre-commit hooks so unstaged working-tree edits never cause false failures or mask staged violations. `tea-guard check --staged` reads Git index blobs in memory and aborts cleanly if `tea-guard.yaml` itself has unstaged edits.

```bash
#!/usr/bin/env bash
set -euo pipefail
tea-guard check --staged --format agent
```

## 2. Claude Code `Stop` Hook

Add the hook entry to `.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node .claude/hooks/tea-guard.mjs"
          }
        ]
      }
    ]
  }
}
```

Create `.claude/hooks/tea-guard.mjs` (guards against infinite loops via `stop_hook_active` and never runs `tea-guard trust` or `--trust-plugins`):

```js
#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const raw = fs.readFileSync(0, "utf8").trim();
const input = raw ? JSON.parse(raw) : {};
if (input.stop_hook_active) {
  process.exit(0);
}

const localBin = path.resolve("node_modules/.bin/tea-guard");
const bin = fs.existsSync(localBin) ? localBin : "tea-guard";
const res = spawnSync(bin, ["check", "--format", "agent"], {
  encoding: "utf8",
  timeout: 60_000,
});

if (res.error) {
  // Binary not installed locally; do not download or block.
  process.exit(0);
}
if (res.status === 0) {
  process.exit(0);
}

const output = `${res.stdout || ""}${res.stderr || ""}`.trim();
process.stdout.write(
  JSON.stringify({
    decision: "block",
    reason: `tea-guard check failed (exit ${res.status}):\n\n${output}`,
  }) + "\n"
);
```

## 3. Cursor `stop` Hook

Add the hook entry to `.cursor/hooks.json`:

```json
{
  "version": 1,
  "hooks": {
    "stop": [
      {
        "command": "node .cursor/hooks/tea-guard.mjs",
        "timeout": 60
      }
    ]
  }
}
```

Create `.cursor/hooks/tea-guard.mjs` (guards `status === "completed"` and `loop_count < 1`):

```js
#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const raw = fs.readFileSync(0, "utf8").trim();
const input = raw ? JSON.parse(raw) : {};
if (input.status !== "completed" || Number(input.loop_count ?? 0) >= 1) {
  process.exit(0);
}

const localBin = path.resolve("node_modules/.bin/tea-guard");
const bin = fs.existsSync(localBin) ? localBin : "tea-guard";
const res = spawnSync(bin, ["check", "--format", "agent"], {
  encoding: "utf8",
  timeout: 60_000,
});

if (res.error || res.status === 0) {
  process.exit(0);
}

const output = `${res.stdout || ""}${res.stderr || ""}`.trim();
process.stdout.write(
  JSON.stringify({
    followup_message: `tea-guard check failed (exit ${res.status}). Fix the root causes below without adding broad ignores or relaxing thresholds:\n\n${output}`,
  }) + "\n"
);
```
