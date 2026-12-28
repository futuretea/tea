import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sanitizeTerminalInlineText } from "../../core/guard/terminal-sanitize.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../../core/config/paths/tea-paths.js";
import { resolveEffectiveConfigCached } from "../../core/config/config-cache.js";
import {
  PROMPT_SUGGESTION_ENV_VAR,
  persistPromptSuggestionConfig,
  resolveEffectivePromptSuggestionMode,
} from "../../core/config/prompt-suggestion-config.js";
import type { PromptSuggestionConfig, PromptSuggestionSwitchMode } from "../../core/config-schema.js";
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

const SUGGESTIONS_USAGE = "Usage: /suggestions [on | manual | off | status | model <provider/model | reset>]";
const TURN_HEADER_TYPE = "tea-turn-header";
const GATE_BLOCKED_TYPE = "tea-gate-blocked";
const SAFE_SUGGESTION_COMMANDS = new Set(["plan", "readonly", "gate", "rewind", "agents", "wf", "tasks"]);
const MODEL_RESET_KEYWORDS = new Set(["reset", "default", "clear"]);
const SWITCH_MODE_ACTIONS = new Set<PromptSuggestionSwitchMode>(["on", "manual", "off"]);

export interface SuggestionsCommandControllerLike {
  getLastModelError(): string | undefined;
  clearLastModelError(): void;
  cancelAndClear(): void;
  resetDismissBackoff?(): void;
  isAutoSnoozed?(): boolean;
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

function formatModeLabel(mode: PromptSuggestionSwitchMode): string {
  if (mode === "on") return "on";
  if (mode === "manual") return "manual (Tab×2 only)";
  return "off";
}

function formatSuggestionStatus(
  cfg: PromptSuggestionConfig,
  env: NodeJS.ProcessEnv,
  ctx: ExtensionContext,
  controller: Pick<SuggestionsCommandControllerLike, "getLastModelError" | "isAutoSnoozed">,
): { message: string; level: "info" | "warning" } {
  const effective = resolveEffectivePromptSuggestionMode(cfg, env);
  const envNote =
    effective.source === "env" && effective.envRaw
      ? ` (overridden by ${PROMPT_SUGGESTION_ENV_VAR}=${sanitizeTerminalInlineText(effective.envRaw)})`
      : "";
  const snoozed = effective.mode === "on" && Boolean(controller.isAutoSnoozed?.());
  const modelLabel = cfg.model
    ? cfg.model
    : ctx.model
      ? `current session model (${ctx.model.provider}/${ctx.model.id})`
      : "current session model";
  const baseMode = snoozed ? "on (paused for this session after repeated Esc)" : formatModeLabel(effective.mode);
  const modeLabel = `${baseMode}${envNote}`;
  const lastModelError = controller.getLastModelError();
  if (lastModelError) {
    const safeError = sanitizeTerminalInlineText(redactHighConfidenceSecrets(lastModelError).text);
    return {
      level: "warning",
      message: `Next-message suggestions: ${modeLabel} · model: ${modelLabel} · skipped: ${safeError}`,
    };
  }
  const usageHint =
    snoozed
      ? "Tab×2 or /suggestions on resumes auto · /suggestions manual or /suggestions off to save"
      : effective.mode === "on"
        ? "Tab/→ accepts · Tab×2 triggers manually · /suggestions manual or /suggestions off"
        : effective.mode === "manual"
          ? "double-Tab on empty input triggers on demand · /suggestions on or /suggestions off"
          : "completely disabled (auto, Tab×2, and /btw) · /suggestions on or /suggestions manual";
  return {
    level: "info",
    message: `Next-message suggestions: ${modeLabel} · model: ${modelLabel} · ${usageHint}`,
  };
}

async function handleSuggestionsModelCommand(
  rest: string,
  localPath: string,
  cfg: PromptSuggestionConfig,
  env: NodeJS.ProcessEnv,
  ctx: ExtensionContext,
  controller: SuggestionsCommandControllerLike,
): Promise<void> {
  if (!rest) {
    const status = formatSuggestionStatus(cfg, env, ctx, controller);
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

function formatModeSavedMessage(
  mode: PromptSuggestionSwitchMode,
  fileName: string,
  envOverride: { readonly source: "env" | "config"; readonly envRaw?: string },
): string {
  const envSuffix =
    envOverride.source === "env" && envOverride.envRaw
      ? ` (note: ${PROMPT_SUGGESTION_ENV_VAR}=${sanitizeTerminalInlineText(envOverride.envRaw)} currently overrides this in this shell)`
      : "";
  if (mode === "on") {
    return `Next-message suggestions set to on (auto + Tab×2 manual; saved to ${fileName})${envSuffix}.`;
  }
  if (mode === "manual") {
    return `Next-message suggestions set to manual (auto off; double-Tab on empty input triggers on demand; saved to ${fileName})${envSuffix}.`;
  }
  return `Next-message suggestions turned off (auto, double-Tab, and /btw disabled; saved to ${fileName})${envSuffix}.`;
}

export function registerSuggestionsCommand(
  pi: ExtensionAPI,
  controller: SuggestionsCommandControllerLike,
  env: NodeJS.ProcessEnv,
): void {
  pi.registerCommand("suggestions", {
    description: "Toggle, set mode, configure model, or inspect next-message suggestions (/suggestions [on|manual|off|status|model])",
    getArgumentCompletions(prefix: string) {
      const normalized = prefix.trimStart().toLowerCase();
      if (normalized.startsWith("model ")) {
        const sub = normalized.slice("model ".length).trim();
        const opts = [{ value: "model reset", label: "model reset", description: "Use current session model" }];
        const filtered = opts.filter((item) => item.value.startsWith(`model ${sub}`));
        return filtered.length > 0 ? filtered : null;
      }
      const matches = [
        { value: "on", label: "on", description: "Enable auto + Tab×2 next-message suggestions (saved to tea.local.json)" },
        { value: "manual", label: "manual", description: "Disable auto; trigger on demand via empty-editor double-Tab (saved to tea.local.json)" },
        { value: "off", label: "off", description: "Completely disable auto, double-Tab, and /btw suggestions (saved to tea.local.json)" },
        { value: "status", label: "status", description: "Show current input suggestion mode and model" },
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
        const status = formatSuggestionStatus(cfg, env, ctx, controller);
        ctx.ui.notify(status.message, status.level);
        return;
      }
      const localPath = resolveLocalConfigPath(teaHome);
      if (action === "model") {
        await handleSuggestionsModelCommand(rest, localPath, cfg, env, ctx, controller);
        return;
      }
      if (!SWITCH_MODE_ACTIONS.has(action as PromptSuggestionSwitchMode) || rest.length > 0) {
        ctx.ui.notify(SUGGESTIONS_USAGE, "warning");
        return;
      }
      const mode = action as PromptSuggestionSwitchMode;
      const saved = await persistPromptSuggestionConfig(localPath, "local", { mode });
      if (!saved.ok) {
        ctx.ui.notify(`Failed to save suggestion setting: ${sanitizeTerminalInlineText(saved.error)}`, "error");
        return;
      }
      if (mode !== "on") controller.cancelAndClear();
      if (mode !== "off") controller.resetDismissBackoff?.();
      const effectiveAfter = resolveEffectivePromptSuggestionMode({ enabled: mode === "on", ...(mode === "manual" ? { mode } : {}) }, env);
      ctx.ui.notify(formatModeSavedMessage(mode, basename(saved.configPath), effectiveAfter), "info");
    },
  });
}
