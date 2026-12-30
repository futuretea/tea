import { existsSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { TEA_RESUME_HINT_FILE_ENV, type TeaResumeHintPayload } from "../../config-schema.js";
import { atomicWriteTextFile } from "../../fs-atomic.js";

export interface ResumeHintSessionManagerLike {
  getSessionFile?: () => string | undefined;
  getSessionId?: () => string;
  getSessionDir?: () => string;
  getCustomSessionDir?: () => string | undefined;
}

export function writeSessionResumeHint(
  sessionManager: ResumeHintSessionManagerLike | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  const hintPath = env[TEA_RESUME_HINT_FILE_ENV]?.trim();
  if (!hintPath || !sessionManager) return false;
  try {
    const sessionFile = typeof sessionManager.getSessionFile === "function" ? sessionManager.getSessionFile() : undefined;
    if (!sessionFile || !existsSync(sessionFile)) {
      rmSync(hintPath, { force: true });
      return false;
    }
    const sessionDir = typeof sessionManager.getSessionDir === "function" ? sessionManager.getSessionDir() : undefined;
    const sessionId = typeof sessionManager.getSessionId === "function" ? sessionManager.getSessionId() : undefined;
    const inSessionDir = Boolean(sessionDir && sessionId && resolve(dirname(sessionFile)) === resolve(sessionDir));
    const customSessionDir =
      typeof sessionManager.getCustomSessionDir === "function" ? sessionManager.getCustomSessionDir() : undefined;
    const payload: TeaResumeHintPayload = {
      sessionTarget: inSessionDir && sessionId ? sessionId : sessionFile,
      ...(customSessionDir ? { customSessionDir } : {}),
    };
    atomicWriteTextFile(hintPath, JSON.stringify(payload), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}
