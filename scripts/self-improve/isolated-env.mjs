/**
 * Isolated TEA_HOME / env scrubbing / role-model validation / managed subprocess runner
 * shared by sandbox-eval.mjs and run-steps.mjs.
 */

import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const SCRUBBED_EXACT_ENV_KEYS = new Set([
  "SSH_AUTH_SOCK",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_ASKPASS",
]);

const SCRUBBED_PREFIX_RE = /^(?:TEA_|PI_|GIT_CONFIG|GIT_SSH|GIT_CREDENTIAL)/;

const PROVIDER_API_KEY_ENV_HINTS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "DEEPSEEK_API_KEY",
  "MOONSHOT_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "MINIMAX_API_KEY",
  "ZHIPU_API_KEY",
];

const GIT_PUSH_BLOCK_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_ASKPASS: "true",
  GIT_SSH_COMMAND: "false",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_COUNT: "6",
  GIT_CONFIG_KEY_0: "credential.helper",
  GIT_CONFIG_VALUE_0: "",
  GIT_CONFIG_KEY_1: "url.invalid://blocked-push/.pushInsteadOf",
  GIT_CONFIG_VALUE_1: "https://",
  GIT_CONFIG_KEY_2: "url.invalid://blocked-push/.pushInsteadOf",
  GIT_CONFIG_VALUE_2: "http://",
  GIT_CONFIG_KEY_3: "url.invalid://blocked-push/.pushInsteadOf",
  GIT_CONFIG_VALUE_3: "ssh://",
  GIT_CONFIG_KEY_4: "url.invalid://blocked-push/.pushInsteadOf",
  GIT_CONFIG_VALUE_4: "git@",
  GIT_CONFIG_KEY_5: "url.invalid://blocked-push/.pushInsteadOf",
  GIT_CONFIG_VALUE_5: "git://",
};

export function assertRegularFileNoSymlink(filePath) {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing non-regular or symlink file: ${filePath}`);
  }
}

function readHostDefaultModel(authSourceHome) {
  const settingsPath = join(authSourceHome, "settings.json");
  if (!existsSync(settingsPath)) return { defaultProvider: undefined, defaultModel: undefined };
  assertRegularFileNoSymlink(settingsPath);
  const parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  return {
    defaultProvider: typeof parsed?.defaultProvider === "string" ? parsed.defaultProvider.trim() : undefined,
    defaultModel: typeof parsed?.defaultModel === "string" ? parsed.defaultModel.trim() : undefined,
  };
}

function hasValidAuthSource(authSourceHome, env) {
  const authPath = join(authSourceHome, "auth.json");
  let hasAuthFile = false;
  if (existsSync(authPath)) {
    assertRegularFileNoSymlink(authPath);
    hasAuthFile = true;
  }
  const hasEnvApiKey = PROVIDER_API_KEY_ENV_HINTS.some((k) => Boolean(env[k]?.trim()));
  return { authPath, hasAuth: hasAuthFile || hasEnvApiKey };
}

export function resolveAndValidateRoleModel(options) {
  const {
    role = "eval",
    roleModel,
    defaultModel,
    authSourceHome = join(homedir(), ".tea"),
    env = process.env,
    requiresModel = true,
  } = options;
  if (!requiresModel) return { skipped: true, model: undefined };

  const explicit = (roleModel || defaultModel || env.TEA_EVAL_MODEL || "").trim();
  const hostDefaults = existsSync(authSourceHome) ? readHostDefaultModel(authSourceHome) : {};
  const { authPath, hasAuth } = hasValidAuthSource(authSourceHome, env);
  if (!hasAuth) {
    throw new Error(`Role "${role}" missing authentication (${authPath} not found and no provider API key env var)`);
  }
  if (explicit) {
    if (explicit.startsWith("tea/")) {
      throw new Error(
        `Role "${role}" resolved to virtual route "${explicit}"; specify a physical model via --${role}-model or --model`,
      );
    }
    return { skipped: false, model: explicit };
  }
  if (hostDefaults.defaultProvider === "tea") {
    throw new Error(
      `Role "${role}" inherited virtual defaultProvider "tea" from ${authSourceHome}/settings.json; specify a physical model via --${role}-model or --model`,
    );
  }
  const combined =
    hostDefaults.defaultProvider && hostDefaults.defaultModel
      ? `${hostDefaults.defaultProvider}/${hostDefaults.defaultModel}`
      : hostDefaults.defaultModel;
  return { skipped: false, model: combined };
}

function populateIsolatedTeaHome(teaHome, { requiresModel, authSourceHome, model, baseEnv, teaConfigPatch }) {
  let resolvedModel = model;
  const minimalSettings = { quietStartup: true };
  if (requiresModel) {
    resolvedModel = resolveAndValidateRoleModel({
      role: "eval",
      roleModel: model,
      authSourceHome,
      env: baseEnv,
      requiresModel: true,
    }).model;
    for (const fname of ["auth.json", "models.json"]) {
      const src = join(authSourceHome, fname);
      if (!existsSync(src)) continue;
      assertRegularFileNoSymlink(src);
      const dest = join(teaHome, fname);
      copyFileSync(src, dest);
      chmodSync(dest, 0o600);
    }
    const hostDefaults = existsSync(authSourceHome) ? readHostDefaultModel(authSourceHome) : {};
    if (!model && hostDefaults.defaultProvider && hostDefaults.defaultProvider !== "tea") {
      minimalSettings.defaultProvider = hostDefaults.defaultProvider;
      if (hostDefaults.defaultModel) minimalSettings.defaultModel = hostDefaults.defaultModel;
    }
  }
  writeFileSync(join(teaHome, "settings.json"), `${JSON.stringify(minimalSettings, null, 2)}\n`, { mode: 0o600 });
  const baseTeaConfig = {
    autoUpdate: { enabled: false },
    mounts: { rules: [], skills: [], agents: [], packs: [], skillTiers: [], useUserAgents: false },
    web: { enabled: false },
    bundledExtensions: { goal: false },
    promptSuggestion: { enabled: false },
    piSettings: { cacheWarming: "off" },
    ...(teaConfigPatch ?? {}),
  };
  writeFileSync(join(teaHome, "tea.config.json"), `${JSON.stringify(baseTeaConfig, null, 2)}\n`, { mode: 0o600 });
  return resolvedModel;
}

function buildScrubbedChildEnv(baseEnv, teaHome, sandboxHome, isolateHome) {
  const childEnv = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (val === undefined) continue;
    if (SCRUBBED_EXACT_ENV_KEYS.has(key) || SCRUBBED_PREFIX_RE.test(key)) continue;
    childEnv[key] = val;
  }
  Object.assign(childEnv, GIT_PUSH_BLOCK_ENV, {
    TEA_HOME: teaHome,
    PI_CODING_AGENT_DIR: teaHome,
    TEA_NO_AUTO_UPDATE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    TERM: childEnv.TERM || "xterm-256color",
  });
  if (isolateHome) {
    childEnv.HOME = sandboxHome;
    childEnv.USERPROFILE = sandboxHome;
  }
  return childEnv;
}

export function createIsolatedTeaSessionEnv(options) {
  const {
    requiresModel = true,
    authSourceHome = join(homedir(), ".tea"),
    model,
    baseEnv = process.env,
    teaConfigPatch = {},
    sandboxRoot: providedRoot,
    isolateHome = true,
  } = options;

  const sandboxRoot = providedRoot ?? mkdtempSync(join(tmpdir(), "tea-eval-"));
  const cleanup = () => {
    try {
      rmSync(sandboxRoot, { recursive: true, force: true });
    } catch (err) {
      void err;
    }
  };
  try {
    const teaHome = join(sandboxRoot, "tea-home");
    const sandboxHome = join(sandboxRoot, "home");
    mkdirSync(teaHome, { recursive: true, mode: 0o700 });
    mkdirSync(sandboxHome, { recursive: true, mode: 0o700 });
    const resolvedModel = populateIsolatedTeaHome(teaHome, {
      requiresModel,
      authSourceHome,
      model,
      baseEnv,
      teaConfigPatch,
    });
    const env = buildScrubbedChildEnv(baseEnv, teaHome, sandboxHome, isolateHome);
    return { sandboxRoot, teaHome, env, resolvedModel, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function terminateChildWithEscalation(child, killTimerRef) {
  try {
    child.kill("SIGTERM");
  } catch (err) {
    void err;
  }
  if (killTimerRef.current) clearTimeout(killTimerRef.current);
  killTimerRef.current = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch (err) {
      void err;
    }
  }, 1500);
  killTimerRef.current.unref?.();
}

const activeTeardowns = new Set();
let signalHandlersInstalled = false;
let abortedSignal = null;

function handleProcessSignal(sig) {
  runAllActiveTeardowns(sig);
  process.exit(sig === "SIGINT" ? 130 : 143);
}

function syncSignalHandlers() {
  if (activeTeardowns.size > 0 && !signalHandlersInstalled) {
    signalHandlersInstalled = true;
    process.once("SIGINT", handleProcessSignal);
    process.once("SIGTERM", handleProcessSignal);
  } else if (activeTeardowns.size === 0 && signalHandlersInstalled) {
    signalHandlersInstalled = false;
    process.off("SIGINT", handleProcessSignal);
    process.off("SIGTERM", handleProcessSignal);
  }
}

export function registerActiveTeardown(fn) {
  activeTeardowns.add(fn);
  syncSignalHandlers();
  return () => {
    activeTeardowns.delete(fn);
    syncSignalHandlers();
  };
}

export function isSignalAborted() {
  return abortedSignal !== null;
}

export function runAllActiveTeardowns(sig = null) {
  if (sig) abortedSignal = sig;
  const fns = [...activeTeardowns].reverse();
  activeTeardowns.clear();
  syncSignalHandlers();
  for (const fn of fns) {
    try {
      fn(sig);
    } catch (err) {
      void err;
    }
  }
}

export function spawnManagedNodeProcess({ scriptPath, args, cwd, env, timeoutMs = 120_000, onCleanup }) {
  return new Promise((resolveRun) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const killTimerRef = { current: null };
    let timeoutTimer = null;
    let child;

    const unregisterTeardown = registerActiveTeardown(() => {
      if (child) {
        try { child.kill("SIGTERM"); } catch (err) { void err; }
        try { child.kill("SIGKILL"); } catch (err) { void err; }
      }
      onCleanup?.();
    });

    const finish = (exitCode, spawnError) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimerRef.current) clearTimeout(killTimerRef.current);
      unregisterTeardown();
      onCleanup?.();
      resolveRun({
        exitCode: timedOut ? 124 : (exitCode ?? 1),
        timedOut,
        stdout,
        stderr: spawnError ? `${stderr}\n${spawnError}` : stderr,
      });
    };

    try {
      child = spawn(process.execPath, [scriptPath, ...args], {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
    } catch (err) {
      finish(1, err instanceof Error ? err.message : String(err));
      return;
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChildWithEscalation(child, killTimerRef);
    }, timeoutMs);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", (err) => finish(1, err instanceof Error ? err.message : String(err)));
    child.on("close", (code) => finish(code, null));
  });
}
