import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadNativeMcpConfig } from "../core/config/mcp/config.js";
import { verifyProjectTrust } from "../core/trust-ledger.js";

export interface DoctorMcpReport {
  readonly sources: string[];
  readonly enabledCount: number;
  readonly disabledCount: number;
  readonly exposures: {
    readonly codemode: number;
    readonly deferred: number;
    readonly direct: number;
    readonly hidden: number;
  };
  readonly legacyPlaintextAuthExists: boolean;
  readonly warnings: string[];
  readonly errors: string[];
}

export function inspectDoctorMcp(teaHome: string, cwd: string): DoctorMcpReport {
  const projectTrusted = verifyProjectTrust(teaHome, cwd).status === "trusted";
  const loaded = loadNativeMcpConfig({ teaHome, cwd, projectTrusted });
  let enabledCount = 0;
  let disabledCount = 0;
  const exposures = { codemode: 0, deferred: 0, direct: 0, hidden: 0 };

  for (const entry of loaded.servers) {
    if (entry.config.enabled === false) {
      disabledCount += 1;
      continue;
    }
    enabledCount += 1;
    const exp = entry.config.exposure ?? "codemode";
    exposures[exp] += 1;
  }

  const legacyPlaintextAuthExists = existsSync(join(teaHome, "mcp-auth.json"));
  const warnings = [...loaded.warnings];
  if (legacyPlaintextAuthExists && enabledCount > 0) {
    warnings.push(
      `Legacy plaintext ${join(teaHome, "mcp-auth.json")} detected; Tea now stores MCP OAuth tokens in OS Keychain via tea-mcp (run 'tea mcp login <server>' or '/mcp' once to sign in).`,
    );
  }

  return {
    sources: loaded.sources,
    enabledCount,
    disabledCount,
    exposures,
    legacyPlaintextAuthExists,
    warnings,
    errors: loaded.errors,
  };
}
