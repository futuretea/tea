import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { resolveTeaHome, syncGlobalPiSettings } from "../core/config-layers.js";
import { createIfMissingAtomicWx } from "../core/fs-atomic.js";

const STARTER_TEA_CONFIG = {
  piSettings: {
    quietStartup: "header",
  },
  mounts: {
    rules: [],
    skills: [],
    skillTiers: [],
  },
  guardrails: {
    readonly: false,
    gitWriteAuth: true,
    secretDrop: true,
  },
};

function copyAuthAtomic0600(srcPath: string, destPath: string): void {
  const content = readFileSync(srcPath);
  const tmpPath = `${destPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, content, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, destPath);
    chmodSync(destPath, 0o600);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

async function promptYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

const INIT_USAGE =
  "Usage: tea init [--import-pi-auth]\n\n" +
  "Initialize an isolated Tea profile (~/.tea by default) without silently reading ~/.pi/agent.\n\n" +
  "Options:\n" +
  "  --import-pi-auth   Copy ~/.pi/agent/auth.json into <TEA_HOME>/auth.json (mode 0600)\n" +
  "  -h, --help         Show this help message\n";

export function hasConfiguredAuthFile(authPath: string): boolean {
  if (!existsSync(authPath)) return false;
  try {
    const raw = readFileSync(authPath, "utf8").trim();
    if (!raw) return false;
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return Object.keys(parsed as Record<string, unknown>).length > 0;
    }
    return false;
  } catch {
    // Non-empty unparseable auth file: treat conservatively as present so init never clobbers it.
    return true;
  }
}

function parseInitArgs(args: readonly string[]): { help: boolean; importPiAuth: boolean; unknown?: string } {
  let importPiAuth = false;
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") return { help: true, importPiAuth: false };
    if (arg === "--import-pi-auth") {
      importPiAuth = true;
      continue;
    }
    return { help: false, importPiAuth: false, unknown: arg };
  }
  return { help: false, importPiAuth };
}

export async function runInitCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const parsed = parseInitArgs(args);
  if (parsed.help) {
    process.stdout.write(INIT_USAGE);
    return 0;
  }
  if (parsed.unknown) {
    process.stderr.write(`[tea init] Unknown option: ${parsed.unknown}\n${INIT_USAGE}`);
    return 1;
  }

  const importPiAuthFlag = parsed.importPiAuth;
  const teaHome = resolveTeaHome(env);
  mkdirSync(teaHome, { recursive: true });

  const configPath = join(teaHome, "tea.config.json");
  createIfMissingAtomicWx(configPath, `${JSON.stringify(STARTER_TEA_CONFIG, null, 2)}\n`);
  await syncGlobalPiSettings(teaHome, env);

  const teaAuthPath = join(teaHome, "auth.json");
  const userHome = env.HOME?.trim() || homedir();
  const legacyPiAuthPath = join(userHome, ".pi", "agent", "auth.json");

  process.stdout.write(`[tea init] Profile ready at ${teaHome}\n`);
  process.stdout.write(`[tea init] Config file: ${configPath}\n`);

  if (hasConfiguredAuthFile(teaAuthPath)) {
    process.stdout.write(`[tea init] Credentials already configured at ${teaAuthPath}\n`);
    return 0;
  }

  if (existsSync(legacyPiAuthPath)) {
    let shouldImport = importPiAuthFlag;
    if (!shouldImport && process.stdin.isTTY && process.stdout.isTTY) {
      shouldImport = await promptYesNo(
        `Detected existing Pi auth at ${legacyPiAuthPath}. Copy it to ${teaAuthPath} (mode 0600)? [y/N] `,
      );
    }

    if (shouldImport) {
      copyAuthAtomic0600(legacyPiAuthPath, teaAuthPath);
      process.stdout.write(`[tea init] Imported auth.json to ${teaAuthPath} (mode 0600).\n`);
    } else {
      process.stdout.write(
        `[tea init] Existing Pi auth at ${legacyPiAuthPath} was NOT imported (profile isolation).\n` +
          `[tea init] Run 'tea init --import-pi-auth' to explicitly copy it, or 'tea auth login <provider> [--api-key]' (or launch 'tea' and run '/login').\n`,
      );
    }
    return 0;
  }

  if (importPiAuthFlag) {
    process.stderr.write(`[tea init] Cannot import Pi auth: file not found at ${legacyPiAuthPath}.\n`);
    return 1;
  }

  process.stdout.write(
    `[tea init] No credentials configured yet. Run 'tea auth login <provider> [--api-key]' (or launch 'tea' and run '/login').\n`,
  );
  return 0;
}
