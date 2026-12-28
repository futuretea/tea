import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import {
  type BundledToolName,
  getBundledToolEnvVar,
  resolveBundledToolBinary,
} from "../core/config/bundled-tools.js";
import { resolveTeaLensExecutable } from "../core/config/lens/env.js";

export async function runBundledToolCommand(
  tool: BundledToolName,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const bundled = resolveBundledToolBinary(tool, env);
  const resolved =
    bundled ??
    (tool === "tea-lens"
      ? (() => {
          const found = resolveTeaLensExecutable(env);
          return found ? { command: found.command, prefixArgs: [] as string[] } : undefined;
        })()
      : undefined);
  if (!resolved) {
    process.stderr.write(`[tea] bundled '${tool}' binary is unavailable. Install '@futuretea/${tool}' or set ${getBundledToolEnvVar(tool)}.\n`);
    return 1;
  }

  return await new Promise<number>((resolveCode) => {
    const child = spawn(resolved.command, [...resolved.prefixArgs, ...args], {
      cwd,
      env,
      stdio: "inherit",
      shell: false,
    });

    const forwardSigInt = () => child.kill("SIGINT");
    const forwardSigTerm = () => child.kill("SIGTERM");
    process.on("SIGINT", forwardSigInt);
    process.on("SIGTERM", forwardSigTerm);

    const cleanup = () => {
      process.off("SIGINT", forwardSigInt);
      process.off("SIGTERM", forwardSigTerm);
    };

    child.on("error", (err) => {
      cleanup();
      process.stderr.write(`[tea] failed to launch '${tool}' (${resolved.command}): ${err.message}\n`);
      resolveCode(1);
    });

    child.on("close", (code, signal) => {
      cleanup();
      if (typeof code === "number") {
        resolveCode(code);
        return;
      }
      if (signal) {
        const sigNum = osConstants.signals[signal];
        resolveCode(typeof sigNum === "number" ? 128 + sigNum : 128);
        return;
      }
      resolveCode(1);
    });
  });
}
