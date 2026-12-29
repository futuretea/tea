import { statSync } from "node:fs";
import { join } from "node:path";
import { ModelRuntime, type UsageRecord } from "@earendil-works/pi-coding-agent";

export interface SessionUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface UsageRecordInput {
  kind: string;
  provider?: string;
  model?: string;
  modelRef?: string;
  usage?: Omit<Partial<SessionUsageTotals>, "cost"> & {
    totalTokens?: number;
    cost?: number | { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
  };
  note?: string;
}

function splitModelRef(modelRef: string | undefined): { provider: string; model: string } {
  const trimmed = modelRef?.trim() ?? "";
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
  }
  return { provider: "unknown", model: trimmed || "unknown" };
}

function readFiniteNum(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readCostParts(
  cost: UsageRecordInput["usage"] extends { cost?: infer C } ? C : unknown,
): { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } {
  if (typeof cost === "number" && Number.isFinite(cost)) {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost };
  }
  if (cost && typeof cost === "object") {
    const obj = cost as Record<string, unknown>;
    const input = readFiniteNum(obj.input);
    const output = readFiniteNum(obj.output);
    const cacheRead = readFiniteNum(obj.cacheRead);
    const cacheWrite = readFiniteNum(obj.cacheWrite);
    const explicitTotal = typeof obj.total === "number" && Number.isFinite(obj.total) ? obj.total : undefined;
    return { input, output, cacheRead, cacheWrite, total: explicitTotal ?? input + output + cacheRead + cacheWrite };
  }
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

export function toPiUsageRecord(input: UsageRecordInput): UsageRecord | null {
  if (!input.usage) return null;
  const inTok = readFiniteNum(input.usage.input);
  const outTok = readFiniteNum(input.usage.output);
  const cacheRead = readFiniteNum(input.usage.cacheRead);
  const cacheWrite = readFiniteNum(input.usage.cacheWrite);
  const explicitTotal = readFiniteNum(input.usage.totalTokens);
  const totalTokens = explicitTotal > 0 ? explicitTotal : inTok + outTok + cacheRead + cacheWrite;
  const cost = readCostParts(input.usage.cost);
  if (totalTokens <= 0 && cost.total <= 0) return null;

  const parsed = splitModelRef(input.modelRef);
  return {
    kind: input.kind,
    provider: input.provider?.trim() || parsed.provider,
    model: input.model?.trim() || parsed.model,
    usage: {
      input: inTok,
      output: outTok,
      cacheRead,
      cacheWrite,
      totalTokens,
      cost,
    },
    ...(input.note ? { note: input.note } : {}),
  };
}

export function recordSubagentUsage(
  sink: { appendUsage?: (record: UsageRecord) => void } | undefined,
  result: { agent?: string; model?: string; runId?: string; usage?: UsageRecordInput["usage"] },
  kind = "subagent",
): void {
  if (typeof sink?.appendUsage !== "function") return;
  const noteParts = [result.agent ? `@${result.agent}` : undefined, result.runId].filter(Boolean);
  const record = toPiUsageRecord({
    kind,
    modelRef: result.model,
    usage: result.usage,
    note: noteParts.length > 0 ? noteParts.join(" ") : undefined,
  });
  if (!record) return;
  try {
    sink.appendUsage(record);
  } catch (err) {
    void err;
  }
}

function statFileFingerprint(filePath: string): string {
  try {
    const st = statSync(filePath);
    return `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

function computeRuntimeFingerprint(agentDir: string): string {
  return `${statFileFingerprint(join(agentDir, "models.json"))}|${statFileFingerprint(join(agentDir, "auth.json"))}`;
}

export class SessionModelRuntimeCache {
  private readonly pending = new Map<string, { promise: Promise<ModelRuntime>; fingerprint: string }>();
  private readonly resolved = new Map<string, { runtime: ModelRuntime; fingerprint: string }>();
  private readonly retired = new Set<ModelRuntime>();
  private generation = 0;

  constructor(private readonly createRuntime?: (agentDir: string) => Promise<ModelRuntime>) {}

  private disposeRuntime(runtime: ModelRuntime): void {
    if (typeof runtime.dispose === "function") {
      void runtime.dispose().catch(() => undefined);
    }
  }

  peek(agentDir: string): ModelRuntime | undefined {
    const entry = this.resolved.get(agentDir);
    if (!entry) return undefined;
    if (entry.fingerprint !== computeRuntimeFingerprint(agentDir)) {
      this.resolved.delete(agentDir);
      this.retired.add(entry.runtime);
      return undefined;
    }
    return entry.runtime;
  }

  warm(agentDir: string): void {
    void this.get(agentDir).catch(() => undefined);
  }

  get(agentDir: string): Promise<ModelRuntime> {
    const fp = computeRuntimeFingerprint(agentDir);
    const cached = this.resolved.get(agentDir);
    if (cached) {
      if (cached.fingerprint === fp) return Promise.resolve(cached.runtime);
      this.resolved.delete(agentDir);
      this.retired.add(cached.runtime);
    }
    const existing = this.pending.get(agentDir);
    if (existing && existing.fingerprint === fp) return existing.promise;
    const gen = this.generation;
    const created = (
      this.createRuntime
        ? this.createRuntime(agentDir)
        : ModelRuntime.create({
            authPath: join(agentDir, "auth.json"),
            modelsPath: join(agentDir, "models.json"),
            allowModelNetwork: false,
            signal: AbortSignal.timeout(5_000),
          })
    )
      .then((runtime) => {
        const isLatestPending = this.pending.get(agentDir)?.promise === created;
        if (isLatestPending) this.pending.delete(agentDir);
        if (isLatestPending && this.generation === gen && computeRuntimeFingerprint(agentDir) === fp) {
          const prev = this.resolved.get(agentDir);
          if (prev && prev.runtime !== runtime) this.retired.add(prev.runtime);
          this.resolved.set(agentDir, { runtime, fingerprint: fp });
        } else if (this.generation !== gen) {
          this.disposeRuntime(runtime);
        } else {
          // Fingerprint changed or request superseded in the same generation; defer disposal to
          // clear() so concurrent in-flight consumers keep working safely.
          this.retired.add(runtime);
        }
        return runtime;
      })
      .catch((err) => {
        if (this.pending.get(agentDir)?.promise === created) this.pending.delete(agentDir);
        throw err;
      });
    this.pending.set(agentDir, { promise: created, fingerprint: fp });
    return created;
  }

  clear(): void {
    this.generation += 1;
    this.pending.clear();
    const toDispose = new Set<ModelRuntime>(this.retired);
    this.retired.clear();
    for (const entry of this.resolved.values()) toDispose.add(entry.runtime);
    this.resolved.clear();
    for (const runtime of toDispose) this.disposeRuntime(runtime);
  }
}
