import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import { persistPromptSuggestionConfig } from "../../core/config/prompt-suggestion-config.js";
import { redactHighConfidenceSecrets } from "../../core/guard/secret-redact.js";
import { loadNameListFile } from "../../core/mounts.js";
import {
  type PromptSuggestionSessionState,
  type PromptSuggestionSkillInfo,
  resolvePromptSuggestionModel,
} from "../../core/suggestion/prompt-suggestion.js";
import { evaluateCandidateSkillFile } from "../mounts-ext.js";
import { isPlanExtensionEnabled, readSessionPlanState } from "../plan/plan-state.js";
import { readSessionReadonlyMode } from "../session/branch-state.js";
import { SKILL_INVOCATION_MESSAGE_TYPE } from "../session/skill-invocation.js";
import { readSessionWorkflowRunPath } from "../workflow/active-run-state.js";

const SUGGESTIONS_USAGE = "Usage: /suggestions [on | off | status | model <provider/model | reset>]";
const TURN_HEADER_TYPE = "tea-turn-header";
const GATE_BLOCKED_TYPE = "tea-gate-blocked";
const SAFE_SUGGESTION_COMMANDS = new Set(["plan", "readonly", "gate", "rewind", "agents", "wf", "tasks"]);
const MODEL_RESET_KEYWORDS = new Set(["reset", "default", "clear"]);

export interface SuggestionsCommandControllerLike {
  getLastModelError(): string | undefined;
  clearLastModelError(): void;
  cancelAndClear(): void;
}

interface RawSessionEntry {
  readonly type?: unknown;
  readonly customType?: unknown;
  readonly message?: { readonly role?: unknown };
  readonly data?: { readonly skillName?: unknown; readonly skillNames?: unknown };
  readonly details?: { readonly name?: unknown; readonly names?: unknown };
}

export function collectAvailableSkillsForSuggestion(
  pi: ExtensionAPI,
  cwd: string,
  env: NodeJS.ProcessEnv,
): PromptSuggestionSkillInfo[] {
  if (typeof pi.getCommands !== "function") return [];
  const skillCmds = pi.getCommands().filter((cmd) => cmd.source === "skill");
  if (skillCmds.length === 0) return [];

  const tierRules = resolveEffectiveConfigCached(resolveTeaHome(env), cwd, env).effective.mounts.skillTiers;
  const nameLists = new Map<string, Set<string>>();
  for (const rule of tierRules) {
    const fileRef = rule.match.nameListFile;
    if (fileRef && !nameLists.has(fileRef)) {
      nameLists.set(fileRef, loadNameListFile(fileRef, cwd));
    }
  }

  const out: PromptSuggestionSkillInfo[] = [];
  const seen = new Set<string>();
  for (const cmd of skillCmds) {
    const name = cmd.name.startsWith("skill:") ? cmd.name.slice("skill:".length) : cmd.name;
    if (!name || seen.has(name)) continue;
    const candidatePath = cmd.sourceInfo?.path || name;
    if (evaluateCandidateSkillFile(candidatePath, name, tierRules, nameLists).tier === "disabled") continue;
    seen.add(name);
    out.push({ name, description: cmd.description });
  }
  return out;
}

export function collectAllowedSuggestionCommands(pi: ExtensionAPI): Set<string> {
  const allowed = new Set<string>();
  if (typeof pi.getCommands !== "function") return allowed;
  for (const cmd of pi.getCommands()) {
    if (cmd.source === "skill") continue;
    const name = cmd.name.trim();
    if (SAFE_SUGGESTION_COMMANDS.has(name)) allowed.add(name);
  }
  return allowed;
}

function addSkillNames(raw: unknown, target: Set<string>): void {
  if (typeof raw === "string" && raw.trim()) {
    target.add(raw.trim());
    return;
  }
  if (!Array.isArray(raw)) return;
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) target.add(item.trim());
  }
}

function findLastUserIndex(entries: readonly unknown[]): number {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as RawSessionEntry | undefined;
    if (entry?.type === "message" && entry.message?.role === "user") return i;
  }
  return -1;
}

function collectTurnHeaderSkillsBefore(entries: readonly unknown[], lastUserIdx: number, skills: Set<string>): void {
  for (let i = lastUserIdx - 1; i >= 0; i -= 1) {
    const entry = entries[i] as RawSessionEntry | undefined;
    if (entry?.type === "branch_summary" || entry?.type === "compaction") break;
    const role = entry?.type === "message" ? entry.message?.role : undefined;
    if (role === "user" || role === "assistant") break;
    if (entry?.type === "custom" && entry.customType === TURN_HEADER_TYPE) {
      addSkillNames(entry.data?.skillNames, skills);
      addSkillNames(entry.data?.skillName, skills);
      break;
    }
  }
}

function collectRecentTurnSignals(entries: readonly unknown[]): {
  lastGateBlocked: boolean;
  lastInvokedSkills: string[];
} {
  const lastUserIdx = findLastUserIndex(entries);
  const skills = new Set<string>();
  if (lastUserIdx >= 0) collectTurnHeaderSkillsBefore(entries, lastUserIdx, skills);

  let lastGateBlocked = false;
  for (let i = Math.max(0, lastUserIdx); i < entries.length; i += 1) {
    const entry = entries[i] as RawSessionEntry | undefined;
    if (entry?.type !== "custom_message") continue;
    if (entry.customType === SKILL_INVOCATION_MESSAGE_TYPE) {
      addSkillNames(entry.details?.names, skills);
      addSkillNames(entry.details?.name, skills);
    } else if (entry.customType === GATE_BLOCKED_TYPE) {
      lastGateBlocked = true;
    }
  }
  return { lastGateBlocked, lastInvokedSkills: [...skills] };
}

export function collectSessionStateForSuggestion(
  ctx: ExtensionContext,
  entries: readonly unknown[],
  env: NodeJS.ProcessEnv,
): PromptSuggestionSessionState {
  const planPhase = isPlanExtensionEnabled(ctx.cwd, env) ? readSessionPlanState(ctx).phase : "idle";
  const readonlyMode = readSessionReadonlyMode(ctx);
  const activeWorkflowRun = Boolean(readSessionWorkflowRunPath(ctx).runPath);
  const { lastGateBlocked, lastInvokedSkills } = collectRecentTurnSignals(entries);
  return {
    ...(planPhase !== "idle" ? { planPhase } : {}),
    ...(readonlyMode ? { readonlyMode: true } : {}),
    ...(lastGateBlocked ? { lastGateBlocked: true } : {}),
    ...(activeWorkflowRun ? { activeWorkflowRun: true } : {}),
    ...(lastInvokedSkills.length > 0 ? { lastInvokedSkills } : {}),
  };
}

function formatSuggestionStatus(
  cfg: { enabled: boolean; model?: string },
  ctx: ExtensionContext,
  lastModelError: string | undefined,
): { message: string; level: "info" | "warning" } {
  const modelLabel = cfg.model
    ? cfg.model
    : ctx.model
      ? `current session model (${ctx.model.provider}/${ctx.model.id})`
      : "current session model";
  if (lastModelError) {
    const safeError = sanitizeTerminalInlineText(redactHighConfidenceSecrets(lastModelError).text);
    const modeLabel = cfg.enabled ? "on" : "auto off (Tab×2 manual)";
    return {
      level: "warning",
      message: `Next-message suggestions: ${modeLabel} · model: ${modelLabel} · skipped: ${safeError}`,
    };
  }
  return {
    level: "info",
    message: cfg.enabled
      ? `Next-message suggestions: on · model: ${modelLabel} · Tab/→ accepts · Tab×2 triggers manually · /suggestions off to disable auto`
      : `Next-message suggestions: auto off (Tab×2 still triggers manually) · model: ${modelLabel} · /suggestions on to enable auto`,
  };
}

async function handleSuggestionsModelCommand(
  rest: string,
  localPath: string,
  cfg: { enabled: boolean; model?: string },
  ctx: ExtensionContext,
  controller: SuggestionsCommandControllerLike,
): Promise<void> {
  if (!rest) {
    const status = formatSuggestionStatus(cfg, ctx, controller.getLastModelError());
    ctx.ui.notify(`${status.message} · ${SUGGESTIONS_USAGE}`, status.level);
    return;
  }
  if (MODEL_RESET_KEYWORDS.has(rest.toLowerCase())) {
    const saved = await persistPromptSuggestionConfig(localPath, "local", { model: null });
    if (!saved.ok) {
      ctx.ui.notify(`Failed to reset suggestion model: ${sanitizeTerminalInlineText(saved.error)}`, "error");
      return;
    }
    controller.clearLastModelError();
    ctx.ui.notify(`Next-message suggestion model reset to current session model (saved to ${basename(saved.configPath)}).`, "info");
    return;
  }
  const resolved = resolvePromptSuggestionModel({
    configuredModelRef: rest,
    sessionModel: undefined,
    registry: ctx.modelRegistry,
  });
  if (!resolved.ok) {
    const safeErr = sanitizeTerminalInlineText(redactHighConfidenceSecrets(resolved.error).text);
    ctx.ui.notify(`Cannot set suggestion model: ${safeErr}`, "error");
    return;
  }
  const canonicalRef = `${resolved.model.provider}/${resolved.model.id}`;
  const saved = await persistPromptSuggestionConfig(localPath, "local", { model: canonicalRef });
  if (!saved.ok) {
    ctx.ui.notify(`Failed to save suggestion model: ${sanitizeTerminalInlineText(saved.error)}`, "error");
    return;
  }
  controller.clearLastModelError();
  ctx.ui.notify(`Next-message suggestion model set to ${canonicalRef} (saved to ${basename(saved.configPath)}).`, "info");
}

export function registerSuggestionsCommand(
  pi: ExtensionAPI,
  controller: SuggestionsCommandControllerLike,
  env: NodeJS.ProcessEnv,
): void {
  pi.registerCommand("suggestions", {
    description: "Toggle, configure model, or inspect next-message input suggestions (/suggestions [on|off|status|model])",
    getArgumentCompletions(prefix: string) {
      const normalized = prefix.trimStart().toLowerCase();
      if (normalized.startsWith("model ")) {
        const sub = normalized.slice("model ".length).trim();
        const opts = [{ value: "model reset", label: "model reset", description: "Use current session model" }];
        const filtered = opts.filter((item) => item.value.startsWith(`model ${sub}`));
        return filtered.length > 0 ? filtered : null;
      }
      const matches = [
        { value: "on", label: "on", description: "Enable next-message suggestions (saved to tea.local.json)" },
        { value: "off", label: "off", description: "Disable next-message suggestions (saved to tea.local.json)" },
        { value: "status", label: "status", description: "Show current input suggestion status and model" },
        { value: "model ", label: "model <provider/model|reset>", description: "Set or reset suggestion model (saved to tea.local.json)" },
      ].filter((item) => item.value.startsWith(normalized));
      return matches.length > 0 ? matches : null;
    },
    async handler(args, ctx) {
      const trimmed = args.trim();
      const firstSpace = trimmed.search(/\s/u);
      const action = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
      const rest = firstSpace === -1 ? "" : trimmed.slice(firstSpace + 1).trim();
      const teaHome = resolveTeaHome(env);
      const cfg = resolveEffectiveConfigCached(teaHome, ctx.cwd, env).effective.promptSuggestion;
      if (!action || action === "status") {
        const status = formatSuggestionStatus(cfg, ctx, controller.getLastModelError());
        ctx.ui.notify(status.message, status.level);
        return;
      }
      const localPath = resolveLocalConfigPath(teaHome);
      if (action === "model") {
        await handleSuggestionsModelCommand(rest, localPath, cfg, ctx, controller);
        return;
      }
      if ((action !== "on" && action !== "off") || rest.length > 0) {
        ctx.ui.notify(SUGGESTIONS_USAGE, "warning");
        return;
      }
      const enabled = action === "on";
      const saved = await persistPromptSuggestionConfig(localPath, "local", { enabled });
      if (!saved.ok) {
        ctx.ui.notify(`Failed to save suggestion setting: ${sanitizeTerminalInlineText(saved.error)}`, "error");
        return;
      }
      if (!enabled) controller.cancelAndClear();
      ctx.ui.notify(
        enabled
          ? `Next-message suggestions enabled (saved to ${basename(saved.configPath)}).`
          : `Auto next-message suggestions disabled (double-Tab on empty input still triggers manually; saved to ${basename(saved.configPath)}).`,
        "info",
      );
    },
  });
}
