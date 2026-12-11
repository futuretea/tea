#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runDoctorCommand } from "./doctor.js";
import { runInitCommand } from "./init.js";
import { runPiPassthrough } from "./pi-runner.js";
import { runTrustCommand } from "./trust.js";

export async function runCli(
  argv: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const cmd = argv[0];

  if (cmd === "init") {
    return await runInitCommand(argv.slice(1), env);
  }
  if (cmd === "doctor") {
    return await runDoctorCommand(argv.slice(1), cwd, env);
  }
  if (cmd === "trust") {
    return await runTrustCommand(argv.slice(1), cwd, env);
  }
  return await runPiPassthrough(argv, { cwd, env });
}

function isDirectCliInvocation(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      process.stderr.write(`[tea] fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
