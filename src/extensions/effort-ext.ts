import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveTeaHome } from "../core/config-layers.js";
import { persistDefaultPiModel } from "../core/config/default-model-store.js";
import { type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../core/config-schema.js";
import { isInteractiveTuiMode } from "./session/branch-state.js";

const EFFORT_USAGE = "Usage: /effort [<level> | status | help]";

interface EffortAwareModel {
  readonly reasoning?: boolean;
  readonly thinkingLevelMap?: Partial<Record<SubagentEffort, string | null>>;
}

export function resolveAvailableMainEfforts(model: EffortAwareModel | undefined): SubagentEffort[] {
  if (!model) return [...VALID_SUBAGENT_EFFORTS];
  if (!model.reasoning) return ["off"];
  return VALID_SUBAGENT_EFFORTS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

function isKnownEffort(value: string): value is SubagentEffort {
  return (VALID_SUBAGENT_EFFORTS as readonly string[]).includes(value);
}

function applyMainEffort(pi: ExtensionAPI, ctx: ExtensionContext, level: SubagentEffort): void {
  pi.setThinkingLevel(level);
  const applied = pi.getThinkingLevel();
  const detail = applied === level ? applied : `${applied} (clamped from ${level})`;
  ctx.ui.notify(`Main session effort: ${detail}`, "info");
}

async function pickMainEffortInteractively(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  current: string,
  available: readonly SubagentEffort[],
): Promise<void> {
  if (!ctx.hasUI || typeof ctx.ui.select !== "function") {
    ctx.ui.notify(`Main session effort: ${current} (available: ${available.join(", ")})`, "info");
    return;
  }
  const options = available.map((level) => (level === current ? `${level} (current)` : level));
  const picked = await ctx.ui.select(`Main session effort (current: ${current})`, options);
  if (!picked) return;
  const chosen = picked.split(" ")[0] ?? "";
  if (isKnownEffort(chosen)) {
    applyMainEffort(pi, ctx, chosen);
  }
}

async function handleEffortCommand(pi: ExtensionAPI, args: string, ctx: ExtensionContext): Promise<void> {
  const available = resolveAvailableMainEfforts(ctx.model as EffortAwareModel | undefined);
  const current = pi.getThinkingLevel();
  const tokens = args.trim().split(/\s+/).filter(Boolean);

  if (tokens.length === 0) {
    await pickMainEffortInteractively(pi, ctx, current, available);
    return;
  }
  if (tokens.length > 1) {
    ctx.ui.notify(`${EFFORT_USAGE} (available: ${available.join(", ")})`, "warning");
    return;
  }

  const raw = tokens[0] ?? "";
  const normalized = raw.toLowerCase();
  if (normalized === "help" || normalized === "-h" || normalized === "--help") {
    ctx.ui.notify(`${EFFORT_USAGE} (available: ${available.join(", ")})`, "info");
    return;
  }
  if (normalized === "status") {
    ctx.ui.notify(`Main session effort: ${current} (available: ${available.join(", ")})`, "info");
    return;
  }

  const matched = available.find((level) => level === normalized);
  if (!matched) {
    const reason = isKnownEffort(normalized)
      ? `Effort "${normalized}" is not supported by the current model.`
      : `Unknown effort level "${raw}".`;
    ctx.ui.notify(`${reason} Available: ${available.join(", ")}.`, "warning");
    return;
  }

  applyMainEffort(pi, ctx, matched);
}

export function registerEffortExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  let completionEfforts: SubagentEffort[] = [...VALID_SUBAGENT_EFFORTS];
  let persistChain: Promise<void> = Promise.resolve();
  let latestPendingDefault: { provider: string; id: string; ctx: ExtensionContext } | null = null;

  const scheduleDefaultModelPersist = (provider: string, id: string, ctx: ExtensionContext): Promise<void> => {
    latestPendingDefault = { provider, id, ctx };
    const run = async (): Promise<void> => {
      const target = latestPendingDefault;
      if (!target) return;
      latestPendingDefault = null;
      const result = await persistDefaultPiModel(resolveTeaHome(env), target.provider, target.id);
      if (!result.ok) {
        target.ctx.ui?.notify?.(`Failed to save default model: ${result.error}`, "warning");
        return;
      }
      if (result.changed && !latestPendingDefault) {
        target.ctx.ui?.notify?.(`Saved default model: ${result.provider}/${result.modelId}`, "info");
      }
    };
    persistChain = persistChain.then(run, run);
    return persistChain;
  };

  pi.on("session_start", (_event, ctx) => {
    completionEfforts = resolveAvailableMainEfforts(ctx.model as EffortAwareModel | undefined);
  });

  pi.on("model_select", async (event, ctx) => {
    completionEfforts = resolveAvailableMainEfforts(event.model as EffortAwareModel | undefined);
    if (event.source !== "set" && event.source !== "cycle") return;
    if (!isInteractiveTuiMode(ctx)) return;
    const provider = typeof event.model?.provider === "string" ? event.model.provider.trim() : "";
    const id = typeof event.model?.id === "string" ? event.model.id.trim() : "";
    if (!provider || !id) return;
    await scheduleDefaultModelPersist(provider, id, ctx);
  });

  pi.registerCommand("effort", {
    description: "Set main session reasoning effort (alias for /thinking): /effort [<level> | status]",
    getArgumentCompletions(prefix) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const candidates: Array<{ value: string; label: string; description: string }> = [
        ...completionEfforts.map((level) => ({
          value: level,
          label: level,
          description: "Set main session effort",
        })),
        { value: "status", label: "status", description: "Show current main session effort" },
        { value: "help", label: "help", description: "Show /effort usage" },
      ];
      const filtered = candidates.filter((item) => item.value.startsWith(needle));
      return filtered.length > 0 ? filtered : null;
    },
    async handler(args, ctx) {
      await handleEffortCommand(pi, args, ctx);
    },
  });
}
