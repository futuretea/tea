import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { resolveTeaHome, syncGlobalPiSettings } from "../core/config-layers.js";
import { createIfMissingAtomicWx } from "../core/fs-atomic.js";

const STARTER_TEA_CONFIG = {
  piSettings: {
    quietStartup: true,
  },
  mounts: {
    rules: [],
    skills: [],
    skillTiers: [],
  },
  guardrails: {
    planReadonly: false,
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

export async function runInitCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const importPiAuthFlag = args.includes("--import-pi-auth");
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

  if (existsSync(teaAuthPath)) {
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
          `[tea init] Run 'tea init --import-pi-auth' to explicitly copy it, or run 'tea auth login'.\n`,
      );
    }
    return 0;
  }

  process.stdout.write(`[tea init] No credentials configured yet. Run 'tea auth login' to authenticate.\n`);
  return 0;
}
