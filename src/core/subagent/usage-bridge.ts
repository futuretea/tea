import { join } from "node:path";
import { ModelRuntime, type UsageRecord } from "@earendil-works/pi-coding-agent";
import type { SubagentUsageTotals } from "../subagent-activity.js";

export interface UsageRecordInput {
  kind: string;
  provider?: string;
  model?: string;
  modelRef?: string;
  usage?: Omit<Partial<SubagentUsageTotals>, "cost"> & {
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

export class SessionModelRuntimeCache {
  private readonly pending = new Map<string, Promise<ModelRuntime>>();
  private readonly resolved = new Map<string, ModelRuntime>();
  private generation = 0;

  peek(agentDir: string): ModelRuntime | undefined {
    return this.resolved.get(agentDir);
  }

  warm(agentDir: string): void {
    void this.get(agentDir).catch(() => undefined);
  }

  get(agentDir: string): Promise<ModelRuntime> {
    const cached = this.resolved.get(agentDir);
    if (cached) return Promise.resolve(cached);
    const existing = this.pending.get(agentDir);
    if (existing) return existing;
    const gen = this.generation;
    const created = ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
      allowModelNetwork: false,
      signal: AbortSignal.timeout(5_000),
    })
      .then((runtime) => {
        if (this.pending.get(agentDir) === created) this.pending.delete(agentDir);
        if (this.generation === gen) this.resolved.set(agentDir, runtime);
        return runtime;
      })
      .catch((err) => {
        if (this.pending.get(agentDir) === created) this.pending.delete(agentDir);
        throw err;
      });
    this.pending.set(agentDir, created);
    return created;
  }

  clear(): void {
    this.generation += 1;
    this.pending.clear();
    this.resolved.clear();
  }
}
