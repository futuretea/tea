import { resolveEffectiveConfig, resolveTeaHome } from "../core/config-layers.js";
import {
  approveTrust,
  computeAdapterTrustTarget,
  computeGateTrustTarget,
  formatTrustSummary,
  listTrustedEntries,
  revokeTrust,
  verifyTrust,
} from "../core/trust-ledger.js";

export async function runTrustCommand(
  args: readonly string[],
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const teaHome = resolveTeaHome(env);
  const sub = args[0] ?? "list";

  if (sub === "list") {
    const { entries, corrupt } = listTrustedEntries(teaHome);
    if (corrupt) {
      process.stderr.write(`[tea trust] Trust ledger at ${teaHome}/trust-ledger.json is corrupted.\n`);
      return 1;
    }
    if (entries.length === 0) {
      process.stdout.write(`[tea trust] No approved trust entries.\n`);
    } else {
      for (const entry of entries) {
        process.stdout.write(`- ${entry.key}\n  ${formatTrustSummary(entry.target)} (approved ${entry.approvedAt})\n`);
      }
    }

    const { effective } = resolveEffectiveConfig(teaHome, cwd, env);
    for (const adapter of effective.adapters) {
      const target = computeAdapterTrustTarget(adapter, cwd);
      if (!("error" in target)) {
        const check = verifyTrust(teaHome, target);
        if (check.status !== "trusted") {
          process.stdout.write(`[pending] ${check.status}: ${check.displaySummary}\n`);
        }
      }
    }
    for (const gate of effective.gates) {
      if (!gate.requiresTrust) continue;
      const target = computeGateTrustTarget(gate, cwd);
      if (!("error" in target)) {
        const check = verifyTrust(teaHome, target);
        if (check.status !== "trusted") {
          process.stdout.write(`[pending] ${check.status}: ${check.displaySummary}\n`);
        }
      }
    }
    return 0;
  }

  if (sub === "approve") {
    const id = args[1]?.trim();
    if (!id) {
      process.stderr.write("Usage: tea trust approve <adapter-or-gate-id>\n");
      return 1;
    }
    const { effective } = resolveEffectiveConfig(teaHome, cwd, env);
    const adapter = effective.adapters.find((a) => a.id === id);
    if (adapter) {
      const target = computeAdapterTrustTarget(adapter, cwd);
      if ("error" in target) {
        process.stderr.write(`[tea trust] ${target.error}\n`);
        return 1;
      }
      await approveTrust(teaHome, target);
      process.stdout.write(`[tea trust] Approved: ${formatTrustSummary(target)}\n`);
      return 0;
    }
    const gate = effective.gates.find((g) => g.id === id && g.requiresTrust);
    if (gate) {
      const target = computeGateTrustTarget(gate, cwd);
      if ("error" in target) {
        process.stderr.write(`[tea trust] ${target.error}\n`);
        return 1;
      }
      await approveTrust(teaHome, target);
      process.stdout.write(`[tea trust] Approved: ${formatTrustSummary(target)}\n`);
      return 0;
    }
    process.stderr.write(`[tea trust] No adapter or trust-requiring project gate found with id '${id}' in ${cwd}.\n`);
    return 1;
  }

  if (sub === "revoke") {
    const target = args[1]?.trim();
    if (!target) {
      process.stderr.write("Usage: tea trust revoke <key|id|script-path>\n");
      return 1;
    }
    const removed = await revokeTrust(teaHome, target);
    if (removed) {
      process.stdout.write(`[tea trust] Revoked trust for '${target}'.\n`);
      return 0;
    }
    process.stderr.write(`[tea trust] No matching trust entry found for '${target}'.\n`);
    return 1;
  }

  process.stderr.write("Usage: tea trust <list|approve <id>|revoke <key|id|path>>\n");
  return 1;
}
