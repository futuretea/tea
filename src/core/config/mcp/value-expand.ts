import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function expandHomeDir(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

export function tokenizeCommandArgs(cmdLine: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let inToken = false;
  for (let i = 0; i < cmdLine.length; i += 1) {
    const ch = cmdLine[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < cmdLine.length) { current += cmdLine[++i]!; continue; }
      if (ch === quote) { quote = null; continue; }
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; inToken = true; continue; }
    if (ch === "\\" && i + 1 < cmdLine.length) { current += cmdLine[++i]!; inToken = true; continue; }
    if (/\s/.test(ch)) {
      if (inToken) { tokens.push(current); current = ""; inToken = false; }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) tokens.push(current);
  return tokens;
}

export function resolveMcpConfigValue(
  raw: string,
  env: NodeJS.ProcessEnv,
  label: string,
): string {
  if (raw.startsWith("!")) {
    const cmdLine = raw.slice(1).trim();
    if (!cmdLine) throw new Error(`${label}: empty !command value.`);
    const parts = tokenizeCommandArgs(cmdLine);
    const bin = parts[0];
    if (!bin) throw new Error(`${label}: empty !command value.`);
    const out = execFileSync(bin, parts.slice(1), {
      encoding: "utf8",
      env,
      shell: false,
      timeout: 10_000,
    });
    return out.trimEnd();
  }
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, varName: string) => {
    const val = env[varName];
    if (val === undefined) {
      throw new Error(`${label}: environment variable "${varName}" is not set.`);
    }
    return val;
  });
}

export function resolveMcpHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  env: NodeJS.ProcessEnv,
  serverName: string,
): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = resolveMcpConfigValue(v, env, `MCP server "${serverName}" header "${k}"`);
  }
  return out;
}

export function resolveMcpStdioEnv(
  stdioEnv: Readonly<Record<string, string>> | undefined,
  env: NodeJS.ProcessEnv,
  serverName: string,
): Record<string, string> {
  if (!stdioEnv) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(stdioEnv)) {
    out[k] = resolveMcpConfigValue(v, env, `MCP server "${serverName}" env "${k}"`);
  }
  return out;
}

export function resolveEffectiveStdioCwd(config: { readonly cwd?: string }, cwd: string): string {
  return resolve(cwd, expandHomeDir(config.cwd ?? "."));
}
