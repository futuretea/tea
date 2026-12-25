import { resolve } from "node:path";
import { resolveEffectiveConfig } from "../core/config-layers.js";
import { resolveTeaHome } from "../core/config/paths/tea-paths.js";
import { sanitizeTerminalInlineText } from "../core/guard/terminal-sanitize.js";
import {
  approveProjectTrust,
  getTrustStorePath,
  listTrustedProjects,
  revokeProjectTrust,
  verifyProjectTrust,
} from "../core/trust-ledger.js";

function handleTrustList(teaHome: string, cwd: string, env: NodeJS.ProcessEnv): number {
  const { entries, corrupt } = listTrustedProjects(teaHome);
  if (corrupt) {
    process.stderr.write(`[tea trust] Trust store at ${sanitizeTerminalInlineText(getTrustStorePath(teaHome))} is corrupted.\n`);
    return 1;
  }
  if (entries.length === 0) {
    process.stdout.write(`[tea trust] No project trust entries in ${sanitizeTerminalInlineText(getTrustStorePath(teaHome))}.\n`);
  } else {
    for (const entry of entries) {
      process.stdout.write(`- [${entry.decision ? "trusted" : "untrusted"}] ${sanitizeTerminalInlineText(entry.path)}\n`);
    }
  }

  const { effective } = resolveEffectiveConfig(teaHome, cwd, env);
  const repoGates = effective.gates.filter((g) => g.requiresTrust);
  if (repoGates.length > 0) {
    const check = verifyProjectTrust(teaHome, cwd);
    if (check.status !== "trusted") {
      const ids = repoGates.map((g) => sanitizeTerminalInlineText(g.id)).join(", ");
      process.stdout.write(`[pending] ${check.status}: ${sanitizeTerminalInlineText(check.displaySummary)} (repo gates: ${ids}) | run: tea trust approve\n`);
    }
  }
  return 0;
}

function handleTrustApprove(teaHome: string, rawPath: string | undefined, cwd: string, env: NodeJS.ProcessEnv): number {
  const targetDir = rawPath ? resolve(cwd, rawPath) : cwd;
  try {
    const { repoRealPath } = approveProjectTrust(teaHome, targetDir);
    process.stdout.write(`[tea trust] Approved project: ${sanitizeTerminalInlineText(repoRealPath)}\n`);
    const { effective } = resolveEffectiveConfig(teaHome, repoRealPath, env);
    const repoGates = effective.gates.filter((g) => g.requiresTrust);
    if (repoGates.length > 0) {
      process.stdout.write(`[tea trust] Authorized repository gate command(s):\n`);
      for (const gate of repoGates) {
        process.stdout.write(`  - ${sanitizeTerminalInlineText(gate.id)} [${gate.triggers.join(",")}]: ${sanitizeTerminalInlineText(gate.command.join(" "))}\n`);
      }
    }
    return 0;
  } catch (err) {
    process.stderr.write(`[tea trust] ${sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err))}\n`);
    return 1;
  }
}

function handleTrustRevoke(teaHome: string, rawPath: string | undefined, cwd: string): number {
  const targetDir = rawPath ? resolve(cwd, rawPath) : cwd;
  try {
    const result = revokeProjectTrust(teaHome, targetDir);
    if (result.revoked) {
      const detail =
        result.mode === "overridden_untrusted"
          ? "marked untrusted (overrides trusted ancestor)"
          : "removed from trust store";
      process.stdout.write(`[tea trust] Revoked project trust for '${sanitizeTerminalInlineText(result.repoRealPath)}' (${detail}).\n`);
      return 0;
    }
    process.stderr.write(`[tea trust] No active trust entry found for '${sanitizeTerminalInlineText(result.repoRealPath)}'.\n`);
    return 1;
  } catch (err) {
    process.stderr.write(`[tea trust] ${sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err))}\n`);
    return 1;
  }
}

const TRUST_USAGE =
  "Usage: tea trust <list|approve [path]|revoke [path]>\n\n" +
  "Manage project-path trust entries in <TEA_HOME>/trust.json for repository-declared gates.\n\n" +
  "Commands:\n" +
  "  list              List trusted/untrusted project entries and pending repo gates (default)\n" +
  "  approve [path]    Approve project directory (defaults to current working directory)\n" +
  "  revoke [path]     Revoke trust for project directory (defaults to current working directory)\n";

export async function runTrustCommand(
  args: readonly string[],
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(TRUST_USAGE);
    return 0;
  }

  const teaHome = resolveTeaHome(env);
  const sub = args[0] ?? "list";
  const rawPath = args[1]?.trim();

  if (sub === "list" && args.length <= 1) return handleTrustList(teaHome, cwd, env);
  if (sub === "approve" && args.length <= 2 && !rawPath?.startsWith("-")) return handleTrustApprove(teaHome, rawPath, cwd, env);
  if (sub === "revoke" && args.length <= 2 && !rawPath?.startsWith("-")) return handleTrustRevoke(teaHome, rawPath, cwd);

  process.stderr.write(TRUST_USAGE);
  return 1;
}
