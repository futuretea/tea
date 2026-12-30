import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type TranslateConfigPatch,
  isValidTranslateStyle,
  normalizeTranslateGlossary,
  persistTranslateConfig,
  resolveEffectiveTranslateShortcuts,
} from "../../../core/tui/translate/config.js";
import {
  normalizeLangCode,
  parseTranslateSlashTarget,
} from "../../../core/tui/translate/lang.js";
import { resolveTranslateModel } from "../../../core/tui/translate/model.js";
import { isInteractiveTuiMode, readSelectedModel } from "../../session/branch-state.js";
import type { TranslateController } from "./controller.js";
import { pickTranslateModelInteractively } from "./panel-host.js";

const TR_USAGE =
  "Usage: /tr [<lang> <text> | --to <lang> <text> | draft [<lang>] [text] | raw | reply [n] [<lang>] | model [provider/model|reset] | lang <primary> [secondary] | style <technical|natural|literal> | glossary [add|rm|list|clear] | history [clear] | status]";

const RESET_WORDS = new Set(["reset", "default", "clear"]);

const TR_COMPLETIONS = [
  { value: "draft", label: "draft", description: "Translate current editor draft in place" },
  { value: "raw", label: "raw", description: "Toggle between translated and original draft" },
  { value: "reply", label: "reply", description: "Translate latest or N-th assistant reply" },
  { value: "model", label: "model", description: "Pick or set translation model" },
  { value: "lang", label: "lang", description: "Set default language pair (e.g. zh en)" },
  { value: "style", label: "style", description: "Set style (technical | natural | literal)" },
  { value: "glossary", label: "glossary", description: "Manage translation glossary terms" },
  { value: "history", label: "history", description: "Browse or clear in-memory translation history" },
  { value: "status", label: "status", description: "Show translation config and shortcuts" },
  { value: "help", label: "help", description: "Show /tr usage" },
] as const;

function splitHeadRest(raw: string): { readonly head: string; readonly rest: string } {
  const trimmed = raw.trim();
  const idx = trimmed.search(/\s/u);
  if (idx === -1) return { head: trimmed.toLowerCase(), rest: "" };
  return { head: trimmed.slice(0, idx).toLowerCase(), rest: trimmed.slice(idx + 1).trim() };
}

async function saveAndNotify(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  patch: TranslateConfigPatch,
  successText: (fileName: string) => string,
): Promise<void> {
  const saved = await persistTranslateConfig(resolveLocalConfigPath(resolveTeaHome(env)), patch);
  if (!saved.ok) {
    ctx.ui.notify(`Failed to save translate config: ${sanitizeTerminalInlineText(saved.error)}`, "error");
    return;
  }
  ctx.ui.notify(successText(basename(saved.configPath)), "info");
}

function formatTranslateStatus(ctx: ExtensionContext, env: NodeJS.ProcessEnv): string {
  const resolved = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env);
  const cfg = resolved.effective.translate;
  const active = readSelectedModel(ctx);
  const modelLabel = cfg.model
    ? cfg.model
    : active
      ? `session (${active.provider}/${active.id})`
      : "session model";
  const sc = resolveEffectiveTranslateShortcuts(cfg);
  const keys = `translate=${sc.translate[0] ?? "off"} raw=${sc.toggleRaw[0] ?? "off"}`;
  return `Translate: ${cfg.enabled ? "on" : "off"} · pair=${cfg.primaryLang}↔${cfg.secondaryLang} · style=${cfg.style} · model=${sanitizeTerminalInlineText(modelLabel)} · glossary=${cfg.glossary.length} · ${keys}`;
}

async function handleModelSubcommand(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  if (!rest) {
    if (isInteractiveTuiMode(ctx)) {
      const res = await pickTranslateModelInteractively(ctx, env);
      if (res.message) ctx.ui.notify(sanitizeTerminalInlineText(res.message), res.changed ? "info" : "warning");
      return;
    }
    ctx.ui.notify("Usage: /tr model <provider/model | reset>", "info");
    return;
  }
  if (RESET_WORDS.has(rest.toLowerCase())) {
    await saveAndNotify(ctx, env, { model: null }, (f) => `Translation model reset to session model (saved to ${f}).`);
    return;
  }
  const resolved = resolveTranslateModel({ configuredModelRef: rest, sessionModel: undefined, registry: ctx.modelRegistry });
  if (!resolved.ok) {
    ctx.ui.notify(`Cannot set translation model: ${sanitizeTerminalInlineText(redactHighConfidenceSecrets(resolved.error).text)}`, "error");
    return;
  }
  const canonical = `${resolved.model.provider}/${resolved.model.id}`;
  await saveAndNotify(ctx, env, { model: canonical }, (f) => `Translation model set to ${sanitizeTerminalInlineText(canonical)} (saved to ${f}).`);
}

async function handleLangSubcommand(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const parts = rest.split(/\s+/u).filter(Boolean);
  if (parts.length === 0) {
    const cfg = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env).effective.translate;
    ctx.ui.notify(`Default language pair: ${cfg.primaryLang} ↔ ${cfg.secondaryLang}. Usage: /tr lang <primary> [secondary]`, "info");
    return;
  }
  const primary = normalizeLangCode(parts[0]!);
  if (!primary) {
    ctx.ui.notify(`Invalid primary language code "${sanitizeTerminalInlineText(parts[0]!)}".`, "warning");
    return;
  }
  const patch: TranslateConfigPatch = { primaryLang: primary };
  let secondary: string | undefined;
  if (parts[1]) {
    secondary = normalizeLangCode(parts[1]);
    if (!secondary) {
      ctx.ui.notify(`Invalid secondary language code "${sanitizeTerminalInlineText(parts[1])}".`, "warning");
      return;
    }
  }
  await saveAndNotify(
    ctx,
    env,
    secondary ? { ...patch, secondaryLang: secondary } : patch,
    (f) =>
      secondary
        ? `Translation language pair set to ${primary} ↔ ${secondary} (saved to ${f}).`
        : `Primary translation language set to ${primary} (saved to ${f}).`,
  );
}

async function handleStyleSubcommand(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const low = rest.trim().toLowerCase();
  if (!isValidTranslateStyle(low)) {
    ctx.ui.notify("Usage: /tr style <technical | natural | literal>", "warning");
    return;
  }
  await saveAndNotify(ctx, env, { style: low }, (f) => `Translation style set to ${low} (saved to ${f}).`);
}

async function handleGlossarySubcommand(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const current = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd || process.cwd(), env).effective.translate.glossary;
  const { head: sub, rest: arg } = splitHeadRest(rest);
  if (!sub || sub === "list") {
    ctx.ui.notify(
      current.length > 0
        ? `Translation glossary (${current.length}): ${sanitizeTerminalInlineText(current.join(", "))}`
        : "Translation glossary is empty. Add terms with /tr glossary add <term> or <src => dst>.",
      "info",
    );
    return;
  }
  if (sub === "clear") {
    await saveAndNotify(ctx, env, { glossary: [] }, (f) => `Cleared translation glossary (saved to ${f}).`);
    return;
  }
  if (sub === "add") {
    const items = arg.split(/[,\n]+/u).map((t) => t.trim()).filter(Boolean);
    if (items.length === 0) { ctx.ui.notify("Usage: /tr glossary add <term | src => dst>", "warning"); return; }
    const next = normalizeTranslateGlossary([...current, ...items]);
    await saveAndNotify(ctx, env, { glossary: next }, (f) => `Translation glossary updated (${next.length} entries, saved to ${f}).`);
    return;
  }
  if (sub === "rm" || sub === "remove") {
    const target = arg.trim().toLowerCase();
    if (!target) { ctx.ui.notify("Usage: /tr glossary rm <entry>", "warning"); return; }
    const next = current.filter((item) => item.toLowerCase() !== target);
    if (next.length === current.length) {
      ctx.ui.notify(`Entry "${sanitizeTerminalInlineText(arg)}" not found in translation glossary.`, "warning");
      return;
    }
    await saveAndNotify(ctx, env, { glossary: next }, (f) => `Removed entry from translation glossary (${next.length} remaining, saved to ${f}).`);
    return;
  }
  ctx.ui.notify("Usage: /tr glossary [add <term> | rm <term> | list | clear]", "warning");
}

function parseReplySubcommandArgs(rest: string): { readonly index: number; readonly targetLang?: string } | null {
  let index = 1;
  let targetLang: string | undefined;
  let hasIndex = false;
  for (const token of rest.split(/\s+/u).filter(Boolean)) {
    if (/^\d+$/.test(token) && !hasIndex) {
      index = Math.max(1, Number(token));
      hasIndex = true;
      continue;
    }
    const cleanToken = token.replace(/^to:/i, "");
    const lang = normalizeLangCode(cleanToken);
    if (lang && !targetLang) {
      targetLang = lang;
      continue;
    }
    return null;
  }
  return { index, ...(targetLang ? { targetLang } : {}) };
}

function isValidLangSubcommandArgs(rest: string): boolean {
  if (!rest) return true;
  const parts = rest.split(/\s+/u).filter(Boolean);
  return parts.length <= 2 && parts.every((p) => Boolean(normalizeLangCode(p)));
}

function isValidGlossarySubcommandArgs(rest: string): boolean {
  if (!rest) return true;
  const { head } = splitHeadRest(rest);
  return head === "add" || head === "rm" || head === "remove" || head === "list" || head === "clear";
}

async function handleDraftSubcommand(
  rest: string,
  ctx: ExtensionContext,
  controller: TranslateController,
): Promise<void> {
  if (!rest) {
    await controller.translateDraft(ctx, { targetMode: "auto", fromCommand: true });
    return;
  }
  const singleLang = !/\s/u.test(rest) ? normalizeLangCode(rest.replace(/^to:/i, "")) : undefined;
  if (singleLang) {
    await controller.translateDraft(ctx, { targetMode: singleLang, fromCommand: true });
    return;
  }
  const parsed = parseTranslateSlashTarget(rest);
  await controller.translateDraft(ctx, {
    targetMode: parsed.targetLang ?? "auto",
    ...(parsed.text ? { explicitText: parsed.text } : {}),
    fromCommand: true,
  });
}

type SubcommandSpec = {
  readonly matches: (rest: string) => boolean;
  readonly run: (rest: string, ctx: ExtensionContext, controller: TranslateController, env: NodeJS.ProcessEnv) => Promise<void> | void;
};

async function handleHistorySubcommand(
  rest: string,
  ctx: ExtensionContext,
  controller: TranslateController,
): Promise<void> {
  if (rest.toLowerCase() === "clear") {
    controller.history.clear();
    ctx.ui.notify("Cleared in-memory translation history.", "info");
    return;
  }
  await controller.openPanel(ctx, { initialTab: "history" });
}

const SUBCOMMAND_SPECS: Readonly<Record<string, SubcommandSpec>> = {
  help: { matches: (r) => !r, run: (_r, ctx) => { ctx.ui.notify(TR_USAGE, "info"); } },
  "-h": { matches: (r) => !r, run: (_r, ctx) => { ctx.ui.notify(TR_USAGE, "info"); } },
  "--help": { matches: (r) => !r, run: (_r, ctx) => { ctx.ui.notify(TR_USAGE, "info"); } },
  status: { matches: (r) => !r, run: (_r, ctx, _c, env) => { ctx.ui.notify(formatTranslateStatus(ctx, env), "info"); } },
  raw: { matches: (r) => !r, run: (_r, ctx, ctrl) => { ctrl.toggleRawDraft(ctx, { fromCommand: true }); } },
  draft: { matches: () => true, run: (r, ctx, ctrl) => handleDraftSubcommand(r, ctx, ctrl) },
  reply: {
    matches: (r) => parseReplySubcommandArgs(r) !== null,
    run: (r, ctx, ctrl) => {
      const parsed = parseReplySubcommandArgs(r)!;
      return ctrl.translateReplyByIndex(ctx, parsed.index, parsed.targetLang ?? "auto");
    },
  },
  r: {
    matches: (r) => parseReplySubcommandArgs(r) !== null,
    run: (r, ctx, ctrl) => {
      const parsed = parseReplySubcommandArgs(r)!;
      return ctrl.translateReplyByIndex(ctx, parsed.index, parsed.targetLang ?? "auto");
    },
  },
  model: { matches: (r) => !r || !/\s/u.test(r), run: (r, ctx, _c, env) => handleModelSubcommand(r, ctx, env) },
  lang: { matches: isValidLangSubcommandArgs, run: (r, ctx, _c, env) => handleLangSubcommand(r, ctx, env) },
  style: { matches: (r) => !r || !/\s/u.test(r), run: (r, ctx, _c, env) => handleStyleSubcommand(r, ctx, env) },
  glossary: { matches: isValidGlossarySubcommandArgs, run: (r, ctx, _c, env) => handleGlossarySubcommand(r, ctx, env) },
  dict: { matches: isValidGlossarySubcommandArgs, run: (r, ctx, _c, env) => handleGlossarySubcommand(r, ctx, env) },
  history: {
    matches: (r) => !r || r.toLowerCase() === "clear",
    run: (r, ctx, ctrl) => handleHistorySubcommand(r, ctx, ctrl),
  },
};

export async function handleTranslateSlashCommand(
  args: string,
  ctx: ExtensionContext,
  controller: TranslateController,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const trimmed = args.trim();
  if (!trimmed) {
    await controller.openPanel(ctx, { initialTab: "translate", initialMode: "compose" });
    return;
  }
  const { head, rest } = splitHeadRest(trimmed);
  const spec = SUBCOMMAND_SPECS[head];
  if (spec && spec.matches(rest)) {
    await spec.run(rest, ctx, controller, env);
    return;
  }

  const parsed = parseTranslateSlashTarget(trimmed);
  if (!parsed.text) {
    await controller.openPanel(ctx, {
      initialTab: "translate",
      initialMode: "compose",
      initialTargetMode: parsed.targetLang ?? "auto",
    });
    return;
  }
  await controller.openPanel(ctx, {
    initialTab: "translate",
    initialMode: "browse",
    initialSourceText: parsed.text,
    initialTargetMode: parsed.targetLang ?? "auto",
    initialOrigin: "panel",
    autoStart: true,
  });
}

export function getTranslateCompletions(prefix: string): Array<{ value: string; label: string; description?: string }> | null {
  const q = prefix.trimStart().toLowerCase();
  if (q.includes(" ")) return null;
  const matches = TR_COMPLETIONS.filter((item) => !q || item.value.startsWith(q));
  return matches.length > 0 ? matches.map((m) => ({ ...m })) : null;
}

export function registerTranslateCommands(
  pi: ExtensionAPI,
  controller: TranslateController,
  env: NodeJS.ProcessEnv,
): void {
  if (typeof pi.registerCommand !== "function") return;
  const def = {
    description: "Translate text, editor drafts, or assistant replies inline: /tr [<lang> <text> | draft | raw | reply | model | lang | style | glossary | history | status]",
    getArgumentCompletions: (prefix: string) => getTranslateCompletions(prefix),
    handler: async (args: string, ctx: ExtensionContext) => {
      await handleTranslateSlashCommand(args, ctx, controller, env);
    },
  };
  pi.registerCommand("tr", def);
  pi.registerCommand("translate", def);
}
