import { execFile, spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname } from "node:path";
import { scrubSubprocessEnv } from "../../guard/subprocess-env.js";
import { isLensWorkspaceBinsTrusted, resolveTeaLensChildEnv, resolveTeaLensExecutable } from "./env.js";
import {
  type LensCheckData,
  type LensDaemonStatusData,
  type LensErrorBody,
  type LensRenameData,
  type LensResponseEnvelope,
  type LensWarmData,
  TeaLensError,
} from "./types.js";

export type {
  LensCheckData,
  LensConfidence,
  LensDaemonStatusData,
  LensDiagnosticItem,
  LensErrorBody,
  LensLanguage,
  LensRenameData,
  LensResponseEnvelope,
  LensWarmData,
  LensWorkerSummary,
} from "./types.js";
export { TeaLensError } from "./types.js";

const MAX_IPC_LINE_BYTES = 32 * 1024 * 1024;
const ENDPOINT_PROBE_TIMEOUT_MS = 3_000;
const AUTOSTART_MAX_WAIT_MS = 2_500;

interface DaemonWireResponse {
  readonly ok: boolean;
  readonly data?: unknown;
  readonly error?: LensErrorBody;
}

function tryParseJson(raw: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    void err;
    return { ok: false };
  }
}

function isConnectRefusedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "ENOENT" || code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EPIPE";
}

function execFileJson(
  bin: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(new TeaLensError({ category: "aborted", message: "Operation aborted." }));
      return;
    }
    execFile(
      bin,
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        timeout: options.timeoutMs,
        maxBuffer: 8 * 1024 * 1024,
        signal: options.signal,
      },
      (err, stdout, stderr) => {
        const rawOut = stdout.trim();
        const rawErr = stderr.trim();
        if (rawOut) {
          const parsedOut = tryParseJson(rawOut);
          if (parsedOut.ok) {
            resolvePromise(parsedOut.value);
            return;
          }
        }
        if (rawErr) {
          const parsedErr = tryParseJson(rawErr);
          const body = parsedErr.ok ? (parsedErr.value as { error?: LensErrorBody })?.error : undefined;
          if (body?.message) {
            rejectPromise(new TeaLensError(body));
            return;
          }
        }
        rejectPromise(
          new TeaLensError({
            category: err && (err as { name?: string }).name === "AbortError" ? "aborted" : "cli_error",
            message: rawErr || (err instanceof Error ? err.message : "tea-lens invocation failed."),
          }),
        );
      },
    );
  });
}

function verifyUnixNodeSecurity(
  targetPath: string,
  expectedKind: "directory" | "socket",
  euid: number | undefined,
): void {
  let st;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if ((err as { code?: unknown })?.code === "ENOENT") return;
    throw new TeaLensError({ category: "refused", message: `Cannot stat IPC ${expectedKind} "${targetPath}".` });
  }
  const kindOk = expectedKind === "directory" ? st.isDirectory() : st.isSocket();
  if (st.isSymbolicLink() || !kindOk) {
    throw new TeaLensError({
      category: "refused",
      message: expectedKind === "directory"
        ? `Refusing unsafe IPC parent directory "${targetPath}".`
        : `Refusing non-socket or symlinked IPC endpoint "${targetPath}".`,
    });
  }
  if (euid !== undefined && st.uid !== euid) {
    throw new TeaLensError({ category: "refused", message: `Refusing IPC ${expectedKind} owned by uid ${st.uid}.` });
  }
  if ((st.mode & 0o077) !== 0) {
    throw new TeaLensError({
      category: "refused",
      message: `Refusing permissive IPC ${expectedKind} "${targetPath}" (mode ${(st.mode & 0o777).toString(8)}).`,
    });
  }
}

function verifyUnixSocketEndpointSecurity(endpoint: string): void {
  if (process.platform === "win32") return;
  const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
  verifyUnixNodeSecurity(dirname(endpoint), "directory", euid);
  verifyUnixNodeSecurity(endpoint, "socket", euid);
}

function sendSocketNdjson(
  endpoint: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<DaemonWireResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new TeaLensError({ category: "aborted", message: "IPC request aborted." }));
      return;
    }
    try {
      verifyUnixSocketEndpointSecurity(endpoint);
    } catch (err) {
      rejectPromise(err);
      return;
    }
    const socket = createConnection(endpoint);
    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];

    const finish = (err: unknown, resp?: DaemonWireResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      if (err) rejectPromise(err);
      else resolvePromise(resp!);
    };

    const onAbort = () => finish(new TeaLensError({ category: "aborted", message: "IPC request aborted." }));
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      finish(new TeaLensError({ category: "ipc_timeout", message: "Timed out waiting for tea-lens daemon.", retryable: true }));
    }, timeoutMs);
    timer.unref?.();

    socket.on("error", (err) => finish(err));
    socket.on("connect", () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_IPC_LINE_BYTES) {
        finish(new TeaLensError({ category: "ipc_too_large", message: "tea-lens daemon response exceeded 32 MiB cap." }));
        return;
      }
      chunks.push(chunk);
      const newlineIdx = chunk.indexOf(0x0a);
      if (newlineIdx === -1) return;
      const full = Buffer.concat(chunks).toString("utf8");
      const firstLine = full.slice(0, full.indexOf("\n")).trim();
      try {
        finish(null, JSON.parse(firstLine) as DaemonWireResponse);
      } catch (e) {
        finish(new TeaLensError({ category: "ipc_decode", message: `Malformed daemon JSON: ${String(e)}` }));
      }
    });
    socket.on("end", () => {
      if (settled) return;
      const full = Buffer.concat(chunks).toString("utf8").trim();
      if (!full) {
        finish(Object.assign(new Error("Daemon closed connection without responding"), { code: "ECONNRESET" }));
        return;
      }
      try {
        finish(null, JSON.parse(full) as DaemonWireResponse);
      } catch (e) {
        finish(new TeaLensError({ category: "ipc_decode", message: `Malformed daemon JSON: ${String(e)}` }));
      }
    });
  });
}

function delayMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new TeaLensError({ category: "aborted", message: "Operation aborted." }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      rejectPromise(new TeaLensError({ category: "aborted", message: "Operation aborted." }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class TeaLensClient {
  private readonly teaHome: string;
  private readonly env: NodeJS.ProcessEnv;
  private endpointCache: { readonly key: string; readonly endpoint: string; readonly stateDir: string } | null = null;

  constructor(teaHome: string, env: NodeJS.ProcessEnv = process.env) {
    this.teaHome = teaHome;
    this.env = env;
  }

  private getChildEnv(): NodeJS.ProcessEnv {
    return scrubSubprocessEnv(resolveTeaLensChildEnv(this.teaHome, this.env));
  }

  private requireBin(): { readonly command: string; readonly childEnv: NodeJS.ProcessEnv } {
    const childEnv = this.getChildEnv();
    const resolved = resolveTeaLensExecutable(childEnv);
    if (!resolved) {
      throw new TeaLensError({
        category: "missing_binary",
        message: "tea-lens binary is unavailable. Install '@futuretea/tea-lens' or set TEA_LENS_BIN.",
      });
    }
    return { command: resolved.command, childEnv };
  }

  async resolveEndpoint(cwd: string, signal?: AbortSignal): Promise<{ readonly endpoint: string; readonly stateDir: string }> {
    const { command, childEnv } = this.requireBin();
    const cacheKey = `${command}\0${childEnv.TEA_LENS_HOME ?? ""}`;
    if (this.endpointCache && this.endpointCache.key === cacheKey) {
      return { endpoint: this.endpointCache.endpoint, stateDir: this.endpointCache.stateDir };
    }
    const raw = (await execFileJson(command, ["daemon", "endpoint", "--json"], {
      cwd,
      env: childEnv,
      timeoutMs: ENDPOINT_PROBE_TIMEOUT_MS,
      signal,
    })) as LensResponseEnvelope<{ readonly endpoint: string; readonly state_dir: string }>;
    const endpoint = raw?.data?.endpoint;
    const stateDir = raw?.data?.state_dir;
    if (!endpoint) {
      throw new TeaLensError({ category: "ipc_error", message: "tea-lens daemon endpoint returned empty endpoint." });
    }
    this.endpointCache = { key: cacheKey, endpoint, stateDir: stateDir ?? "" };
    return { endpoint, stateDir: stateDir ?? "" };
  }

  private spawnDaemonDetached(command: string, childEnv: NodeJS.ProcessEnv, cwd: string): void {
    const daemonEnv: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(childEnv)) {
      if (k.toUpperCase() === "TEA_LENS_ALLOW_WORKSPACE_BINS") continue;
      daemonEnv[k] = v;
    }
    const child = spawn(command, ["daemon", "__serve"], {
      cwd,
      env: daemonEnv,
      shell: false,
      detached: true,
      stdio: "ignore",
    });
    child.on("error", (err) => {
      void err;
    });
    child.unref();
  }

  async request<T>(
    cwd: string,
    payload: Record<string, unknown>,
    options: { readonly autostart?: boolean; readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const { endpoint } = await this.resolveEndpoint(cwd, options.signal);
    const unwrap = (resp: DaemonWireResponse): T => {
      if (resp.ok) return resp.data as T;
      throw new TeaLensError(resp.error ?? { category: "ipc_error", message: "Unknown tea-lens daemon error." });
    };

    try {
      return unwrap(await sendSocketNdjson(endpoint, payload, timeoutMs, options.signal));
    } catch (err) {
      if (!options.autostart || !isConnectRefusedError(err)) {
        if (err instanceof TeaLensError) throw err;
        throw new TeaLensError({
          category: "ipc_connect",
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        });
      }
    }

    const { command, childEnv } = this.requireBin();
    this.spawnDaemonDetached(command, childEnv, cwd);
    const deadline = Date.now() + AUTOSTART_MAX_WAIT_MS;
    let wait = 30;
    while (Date.now() < deadline) {
      await delayMs(wait, options.signal);
      try {
        await sendSocketNdjson(endpoint, { method: "ping" }, 400, options.signal);
        break;
      } catch {
        wait = Math.min(wait * 2, 200);
      }
    }
    return unwrap(await sendSocketNdjson(endpoint, payload, timeoutMs, options.signal));
  }

  async status(cwd: string, signal?: AbortSignal): Promise<LensDaemonStatusData | null> {
    try {
      return await this.request<LensDaemonStatusData>(cwd, { method: "status" }, { autostart: false, timeoutMs: 1_500, signal });
    } catch {
      return null;
    }
  }

  private allowWorkspaceBins(cwd: string): boolean {
    return isLensWorkspaceBinsTrusted(this.teaHome, cwd);
  }

  async warm(cwd: string, signal?: AbortSignal): Promise<LensWarmData> {
    return await this.request<LensWarmData>(
      cwd,
      { method: "warm", workspace: cwd, language: null, allow_workspace_bins: this.allowWorkspaceBins(cwd) },
      { autostart: true, timeoutMs: 20_000, signal },
    );
  }

  async reload(cwd: string, signal?: AbortSignal): Promise<{ readonly reloaded_workers: number }> {
    try {
      return await this.request<{ readonly reloaded_workers: number }>(
        cwd,
        { method: "reload", workspace: cwd, language: null },
        { autostart: false, timeoutMs: 10_000, signal },
      );
    } catch (err) {
      if (err instanceof TeaLensError && err.category === "ipc_connect") {
        return { reloaded_workers: 0 };
      }
      throw err;
    }
  }

  async outline(
    cwd: string,
    params: { readonly path?: string; readonly exported?: boolean; readonly max_items?: number; readonly max_files?: number },
    signal?: AbortSignal,
  ): Promise<LensResponseEnvelope<Record<string, unknown>>> {
    const path = params.path?.trim() || ".";
    try {
      return await this.request<LensResponseEnvelope<Record<string, unknown>>>(
        cwd,
        {
          method: "outline",
          workspace: cwd,
          path,
          exported: Boolean(params.exported),
          max_items: params.max_items ?? 60,
          max_files: params.max_files ?? 40,
        },
        { autostart: false, timeoutMs: 5_000, signal },
      );
    } catch (err) {
      if (err instanceof TeaLensError && err.category !== "ipc_connect") throw err;
      const { command, childEnv } = this.requireBin();
      const args = ["outline", "--json"];
      if (params.exported) args.push("--exported");
      if (params.max_items) args.push("--max-items", String(params.max_items));
      if (params.max_files) args.push("--max-files", String(params.max_files));
      args.push("--", path);
      return (await execFileJson(command, args, { cwd, env: childEnv, timeoutMs: 10_000, signal })) as LensResponseEnvelope<
        Record<string, unknown>
      >;
    }
  }

  async inspect(
    cwd: string,
    params: { readonly target: string; readonly context_lines?: number; readonly timeout_ms?: number },
    signal?: AbortSignal,
  ): Promise<LensResponseEnvelope<Record<string, unknown>>> {
    const timeoutMs = params.timeout_ms ?? 15_000;
    return await this.request(
      cwd,
      {
        method: "inspect",
        workspace: cwd,
        target: params.target,
        context_lines: params.context_lines ?? 12,
        timeout_ms: timeoutMs,
        allow_workspace_bins: this.allowWorkspaceBins(cwd),
      },
      { autostart: true, timeoutMs: timeoutMs + 5_000, signal },
    );
  }

  async impact(
    cwd: string,
    params: { readonly target: string; readonly limit?: number; readonly timeout_ms?: number },
    signal?: AbortSignal,
  ): Promise<LensResponseEnvelope<Record<string, unknown>>> {
    const timeoutMs = params.timeout_ms ?? 15_000;
    return await this.request(
      cwd,
      {
        method: "impact",
        workspace: cwd,
        target: params.target,
        limit: params.limit ?? 30,
        timeout_ms: timeoutMs,
        allow_workspace_bins: this.allowWorkspaceBins(cwd),
      },
      { autostart: true, timeoutMs: timeoutMs + 5_000, signal },
    );
  }

  async check(
    cwd: string,
    params: {
      readonly files?: readonly string[];
      readonly delta?: boolean;
      readonly workspace_mode?: boolean;
      readonly dependents?: boolean;
      readonly wait_ms?: number;
      readonly max_items?: number;
      readonly session_id?: string;
      readonly quiet_when_clean?: boolean;
      readonly autostart?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<LensResponseEnvelope<LensCheckData>> {
    const allowWs = this.allowWorkspaceBins(cwd);
    if (params.workspace_mode) {
      const { command, childEnv } = this.requireBin();
      const waitMs = params.wait_ms ?? 60_000;
      const args = [...(allowWs ? ["--allow-workspace-bins"] : []), "check", "--workspace", "--wait-ms", String(waitMs), "--json"];
      return (await execFileJson(command, args, { cwd, env: childEnv, timeoutMs: waitMs + 10_000, signal })) as LensResponseEnvelope<LensCheckData>;
    }
    const waitMs = params.wait_ms ?? 1_200;
    return await this.request(
      cwd,
      {
        method: "check",
        workspace: cwd,
        files: [...(params.files ?? [])],
        delta: Boolean(params.delta),
        workspace_mode: false,
        dependents: Boolean(params.dependents),
        wait_ms: waitMs,
        max_items: params.max_items ?? 20,
        session_id: params.session_id ?? null,
        quiet_when_clean: Boolean(params.quiet_when_clean),
        allow_workspace_bins: allowWs,
      },
      { autostart: params.autostart ?? true, timeoutMs: waitMs + 5_000, signal },
    );
  }

  async rename(
    cwd: string,
    params: {
      readonly target: string;
      readonly new_name: string;
      readonly apply?: boolean;
      readonly force?: boolean;
      readonly forbid_globs?: readonly string[];
      readonly expected_plan_hash?: string;
      readonly timeout_ms?: number;
    },
    signal?: AbortSignal,
  ): Promise<LensResponseEnvelope<LensRenameData>> {
    const timeoutMs = params.timeout_ms ?? 15_000;
    return await this.request(
      cwd,
      {
        method: "rename",
        workspace: cwd,
        target: params.target,
        new_name: params.new_name,
        apply: Boolean(params.apply),
        force: Boolean(params.force),
        forbid_globs: [...(params.forbid_globs ?? [])],
        expected_plan_hash: params.expected_plan_hash ?? null,
        timeout_ms: timeoutMs,
        allow_workspace_bins: this.allowWorkspaceBins(cwd),
      },
      { autostart: true, timeoutMs: timeoutMs + 5_000, signal },
    );
  }

  async resetBaseline(cwd: string, sessionId: string, files: readonly string[] = [], signal?: AbortSignal): Promise<void> {
    try {
      await this.request(
        cwd,
        { method: "reset_baseline", session_id: sessionId, workspace: cwd, files: [...files] },
        { autostart: false, timeoutMs: 2_000, signal },
      );
    } catch (err) {
      // Best-effort when daemon is stopped or unreachable.
      void err;
    }
  }

  async doctor(cwd: string, signal?: AbortSignal): Promise<LensResponseEnvelope<Record<string, unknown>>> {
    const { command, childEnv } = this.requireBin();
    const args = [...(this.allowWorkspaceBins(cwd) ? ["--allow-workspace-bins"] : []), "doctor", "--json"];
    return (await execFileJson(command, args, { cwd, env: childEnv, timeoutMs: 8_000, signal })) as LensResponseEnvelope<Record<string, unknown>>;
  }
}
