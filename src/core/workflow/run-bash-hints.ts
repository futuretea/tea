import { basename, isAbsolute, resolve } from "node:path";
import {
  extractNestedShellCommand,
  parseCommandHead,
  splitShellSegments,
} from "../protected-paths.js";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function extractWorkflowInvocationArgs(
  head: { bin: string; args: string[] },
  customBinName?: string,
): string[] | null {
  if (head.bin === "tea-workflow" || head.bin === "tea-workflow.exe") return head.args;
  if (customBinName && head.bin === customBinName) return head.args;
  if ((head.bin === "tea" || head.bin === "tea.exe") && head.args[0] === "workflow") {
    return head.args.slice(1);
  }
  return null;
}

function parseRunAndRootFlags(args: readonly string[]): { runArgs: string[]; repoRoot?: string } {
  const runArgs: string[] = [];
  let repoRoot: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--run" && args[i + 1]) {
      runArgs.push(args[++i] ?? "");
    } else if (arg.startsWith("--run=") && arg.length > 6) {
      runArgs.push(arg.slice(6));
    } else if (arg === "--repo-root" && args[i + 1]) {
      repoRoot = args[++i];
    } else if (arg.startsWith("--repo-root=") && arg.length > 12) {
      repoRoot = arg.slice(12);
    }
  }
  return { runArgs, repoRoot };
}

function tryExtractRunRefFromJson(raw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed.run_ref === "string" && parsed.run_ref.trim()) {
      return parsed.run_ref.trim();
    }
  } catch (err) {
    void err;
  }
  return null;
}

function extractRunRefsFromOutput(outputText: string): string[] {
  const refs: string[] = [];
  const trimmed = outputText.trim();
  if (!trimmed) return refs;

  const direct = tryExtractRunRefFromJson(trimmed);
  if (direct) {
    refs.push(direct);
  } else {
    for (let idx = trimmed.indexOf("{"); idx >= 0; idx = trimmed.indexOf("{", idx + 1)) {
      if (idx > 0 && trimmed[idx - 1] !== "\n" && trimmed[idx - 1] !== "\r") continue;
      const found = tryExtractRunRefFromJson(trimmed.slice(idx));
      if (found) {
        refs.push(found);
        break;
      }
    }
  }

  const plainMatch = /^run_ref:\s*(.+)$/m.exec(trimmed);
  if (plainMatch?.[1]?.trim()) refs.push(plainMatch[1].trim());
  return refs;
}

interface ScannedCommandHints {
  matched: boolean;
  candidates: Array<{ raw: string; baseDir: string }>;
  lastBaseDir: string;
}

function scanCommandForWorkflowHints(
  command: string,
  initialCwd: string,
  customBinName: string | undefined,
  depth = 0,
): ScannedCommandHints {
  const result: ScannedCommandHints = { matched: false, candidates: [], lastBaseDir: initialCwd };
  if (depth > 3) return result;
  let currentCwd = initialCwd;

  for (const segment of splitShellSegments(command)) {
    const head = parseCommandHead(segment);
    if (!head) continue;
    if (head.bin === "cd" && head.args[0] && !head.args[0].startsWith("-")) {
      currentCwd = isAbsolute(head.args[0]) ? resolve(head.args[0]) : resolve(currentCwd, head.args[0]);
      continue;
    }
    const nested = extractNestedShellCommand(head.bin, head.args);
    if (nested) {
      const sub = scanCommandForWorkflowHints(nested, currentCwd, customBinName, depth + 1);
      if (sub.matched) {
        result.matched = true;
        result.candidates.push(...sub.candidates);
        result.lastBaseDir = sub.lastBaseDir;
      }
      continue;
    }
    const wfArgs = extractWorkflowInvocationArgs(head, customBinName);
    if (!wfArgs) continue;
    result.matched = true;
    const parsed = parseRunAndRootFlags(wfArgs);
    const segBase = parsed.repoRoot ? resolve(currentCwd, parsed.repoRoot) : currentCwd;
    result.lastBaseDir = segBase;
    for (const runArg of parsed.runArgs) {
      result.candidates.push({ raw: runArg, baseDir: segBase });
    }
  }
  return result;
}

export function extractWorkflowRunHintsWithResolver(
  command: string,
  outputText: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  resolveSnapshotPath: (resolvedPath: string) => string | null,
): string[] {
  const customOverride = env.TEA_WORKFLOW_BIN?.trim();
  const customBinName = customOverride ? basename(customOverride).toLowerCase() : undefined;
  const scanned = scanCommandForWorkflowHints(command, resolve(cwd), customBinName);
  if (!scanned.matched) return [];

  for (const ref of extractRunRefsFromOutput(outputText)) {
    scanned.candidates.push({ raw: ref, baseDir: scanned.lastBaseDir });
  }

  const seen = new Set<string>();
  const verified: string[] = [];
  for (const { raw, baseDir } of scanned.candidates) {
    const resolved = isAbsolute(raw) ? resolve(raw) : resolve(baseDir, raw);
    const runPath = resolveSnapshotPath(resolved);
    if (runPath && !seen.has(runPath)) {
      seen.add(runPath);
      verified.push(runPath);
    }
  }
  return verified;
}
