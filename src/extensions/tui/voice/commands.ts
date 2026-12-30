import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveLocalConfigPath, resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import {
  type VoiceConfigPatch,
  isValidVoiceApiKeyEnvName,
  isValidVoicePolishStyle,
  isValidVoiceSttPreset,
  normalizeVoiceDictionary,
  normalizeVoiceSttBaseUrl,
  persistVoiceConfig,
  resolveEffectiveVoiceShortcuts,
} from "../../../core/tui/voice/config.js";
import { resolveVoicePolishModel } from "../../../core/tui/voice/polish-model.js";
import { detectVoiceRecorderBackend } from "../../../core/tui/voice/recorder.js";
import {
  type VoiceModelRegistryLike,
  resolveVoiceSttAvailability,
} from "../../../core/tui/voice/stt-auth.js";
import { isInteractiveTuiMode, readSelectedModel } from "../../session/branch-state.js";
import type { VoiceController } from "./controller.js";
import { pickVoicePolishModelInteractively } from "./panel-host.js";

const POLISH_USAGE = "Usage: /polish [light | struct | raw | status | model [provider/model | reset]] [text]";
const VOICE_USAGE =
  "Usage: /voice [setup | start | stop | cancel | status | preset <deepseek|groq|openai|siliconflow|local|reset> | hold <on|off> | model <id|reset> | url <baseUrl|reset> | key-env <ENV|reset> | lang <code|auto> | style <light|struct> | auto-polish <on|off> | dict [add <term>|rm <term>|list|clear]]";
const RESET_WORDS = new Set(["reset", "default", "clear"]);
const SAFE_MODEL_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
const SAFE_LANG_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

function splitHeadRest(raw: string): { readonly head: string; readonly rest: string } {
  const trimmed = raw.trim();
  const idx = trimmed.search(/\s/u);
  if (idx === -1) return { head: trimmed.toLowerCase(), rest: "" };
  return { head: trimmed.slice(0, idx).toLowerCase(), rest: trimmed.slice(idx + 1).trim() };
}

async function saveAndNotify(
  ctx: ExtensionContext,
  env: NodeJS.ProcessEnv,
  patch: VoiceConfigPatch,
  successText: (fileName: string) => string,
): Promise<void> {
  const saved = await persistVoiceConfig(resolveLocalConfigPath(resolveTeaHome(env)), patch);
  if (!saved.ok) {
    ctx.ui.notify(`Failed to save voice config: ${sanitizeTerminalInlineText(saved.error)}`, "error");
    return;
  }
  ctx.ui.notify(successText(basename(saved.configPath)), "info");
}

function formatVoiceStatusLine(ctx: ExtensionContext, env: NodeJS.ProcessEnv): { message: string; level: "info" | "warning" } {
  const resolved = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env);
  const cfg = resolved.effective.voice;
  const selectedModel = readSelectedModel(ctx);
  const stt = resolveVoiceSttAvailability({
    config: cfg,
    configErrors: resolved.errors,
    registry: ctx.modelRegistry as unknown as VoiceModelRegistryLike | undefined,
    activeModel: selectedModel,
    env,
  });
  const rec = detectVoiceRecorderBackend(env);
  const sc = resolveEffectiveVoiceShortcuts(cfg);
  const polishModel = cfg.polishModel
    ? cfg.polishModel
    : selectedModel
      ? `session (${selectedModel.provider}/${selectedModel.id})`
      : "session model";
  const sttLabel = stt.status === "active"
    ? `${stt.preset ?? "custom"}:${sanitizeTerminalInlineText(stt.model)} (${sanitizeTerminalInlineText(stt.source)})`
    : stt.status === "error"
      ? `error: ${sanitizeTerminalInlineText(stt.error)}`
      : stt.status;
  const recLabel = rec.ok ? sanitizeTerminalInlineText(rec.backend.label) : `missing (${sanitizeTerminalInlineText(rec.installHint)})`;
  const keys = `holdSpace=${cfg.holdToTalk ? "on" : "off"} rec=${sc.record[0] ?? "off"} polish=${sc.polish[0] ?? "off"} raw=${sc.toggleRaw[0] ?? "off"}`;
  return {
    level: stt.status === "error" ? "warning" : "info",
    message: `Voice: ${cfg.enabled ? "on" : "off"} · style=${cfg.polishStyle} · autoPolish=${cfg.autoPolish ? "on" : "off"} · polishModel=${sanitizeTerminalInlineText(polishModel)} · STT=${sttLabel} · recorder=${recLabel} · dict=${cfg.dictionary.length} · ${keys}`,
  };
}

async function handlePolishModelSubcommand(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  if (!rest) {
    if (isInteractiveTuiMode(ctx)) {
      const res = await pickVoicePolishModelInteractively(ctx, env);
      if (res.message) ctx.ui.notify(sanitizeTerminalInlineText(res.message), res.changed ? "info" : "warning");
      return;
    }
    ctx.ui.notify(POLISH_USAGE, "info");
    return;
  }
  if (RESET_WORDS.has(rest.toLowerCase())) {
    await saveAndNotify(ctx, env, { polishModel: null }, (f) => `Semantic polish model reset to session model (saved to ${f}).`);
    return;
  }
  const resolved = resolveVoicePolishModel({ configuredModelRef: rest, sessionModel: undefined, registry: ctx.modelRegistry });
  if (!resolved.ok) {
    ctx.ui.notify(`Cannot set polish model: ${sanitizeTerminalInlineText(redactHighConfidenceSecrets(resolved.error).text)}`, "error");
    return;
  }
  const canonical = `${resolved.model.provider}/${resolved.model.id}`;
  await saveAndNotify(ctx, env, { polishModel: canonical }, (f) => `Semantic polish model set to ${sanitizeTerminalInlineText(canonical)} (saved to ${f}).`);
}

async function handleVoiceDictAdd(current: readonly string[], arg: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const terms = arg.split(/[,\n]+/u).map((t) => t.trim()).filter(Boolean);
  if (terms.length === 0) { ctx.ui.notify("Usage: /voice dict add <term1, term2>", "warning"); return; }
  const next = normalizeVoiceDictionary([...current, ...terms]);
  await saveAndNotify(ctx, env, { dictionary: next }, (f) => `Voice dictionary updated (${next.length} terms, saved to ${f}).`);
}

async function handleVoiceDictRemove(current: readonly string[], arg: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const target = arg.trim().toLowerCase();
  if (!target) { ctx.ui.notify("Usage: /voice dict rm <term>", "warning"); return; }
  const next = current.filter((t) => t.toLowerCase() !== target);
  if (next.length === current.length) {
    ctx.ui.notify(`Term "${sanitizeTerminalInlineText(arg)}" not found in voice dictionary.`, "warning");
    return;
  }
  await saveAndNotify(ctx, env, { dictionary: next }, (f) => `Removed term from voice dictionary (${next.length} remaining, saved to ${f}).`);
}

async function handleVoiceDictSubcommand(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const current = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env).effective.voice.dictionary;
  const { head: sub, rest: arg } = splitHeadRest(rest);
  if (!sub || sub === "list") {
    ctx.ui.notify(
      current.length > 0
        ? `Voice dictionary (${current.length}): ${sanitizeTerminalInlineText(current.join(", "))}`
        : "Voice dictionary is empty. Add terms with /voice dict add <term>.",
      "info",
    );
    return;
  }
  if (sub === "clear") {
    await saveAndNotify(ctx, env, { dictionary: [] }, (f) => `Cleared voice dictionary (saved to ${f}).`);
    return;
  }
  if (sub === "add") { await handleVoiceDictAdd(current, arg, ctx, env); return; }
  if (sub === "rm" || sub === "remove") { await handleVoiceDictRemove(current, arg, ctx, env); return; }
  ctx.ui.notify("Usage: /voice dict [add <term> | rm <term> | list | clear]", "warning");
}

async function handleVoicePresetCmd(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  if (!rest) { ctx.ui.notify("Usage: /voice preset <deepseek | groq | openai | siliconflow | local | reset>", "warning"); return; }
  const low = rest.toLowerCase();
  if (RESET_WORDS.has(low)) {
    await saveAndNotify(ctx, env, { stt: { preset: null } }, (f) => `Voice STT preset reset to auto-detect (saved to ${f}).`);
    return;
  }
  if (!isValidVoiceSttPreset(low)) {
    ctx.ui.notify("Unsupported STT preset. Use deepseek, groq, openai, siliconflow, local, or reset.", "warning");
    return;
  }
  await saveAndNotify(ctx, env, { stt: { preset: low } }, (f) => `Voice STT preset set to ${low} (saved to ${f}).`);
}

async function handleVoiceHoldCmd(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const low = rest.toLowerCase();
  if (low !== "on" && low !== "off") { ctx.ui.notify("Usage: /voice hold <on | off>", "warning"); return; }
  await saveAndNotify(ctx, env, { holdToTalk: low === "on" }, (f) => `Hold-Space Push-to-Talk set to ${low} (saved to ${f}).`);
}

async function handleVoiceModelCmd(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  if (!rest) { ctx.ui.notify("Usage: /voice model <stt-model-id | reset>", "warning"); return; }
  if (RESET_WORDS.has(rest.toLowerCase())) {
    await saveAndNotify(ctx, env, { stt: { model: null } }, (f) => `Voice STT model reset to preset default (saved to ${f}).`);
    return;
  }
  if (!SAFE_MODEL_ID_RE.test(rest)) { ctx.ui.notify("Invalid STT model identifier.", "warning"); return; }
  await saveAndNotify(ctx, env, { stt: { model: rest } }, (f) => `Voice STT model set to ${sanitizeTerminalInlineText(rest)} (saved to ${f}).`);
}

async function handleVoiceUrlCmd(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  if (!rest) { ctx.ui.notify("Usage: /voice url <https://...|http://127.0.0.1:...|reset>", "warning"); return; }
  if (RESET_WORDS.has(rest.toLowerCase())) {
    await saveAndNotify(ctx, env, { stt: { baseUrl: null } }, (f) => `Voice STT baseUrl reset to preset default (saved to ${f}).`);
    return;
  }
  const norm = normalizeVoiceSttBaseUrl(rest);
  if (!norm.ok) { ctx.ui.notify(norm.error, "error"); return; }
  await saveAndNotify(ctx, env, { stt: { baseUrl: norm.url } }, (f) => `Voice STT baseUrl set to ${norm.url} (saved to ${f}).`);
}

async function handleVoiceKeyEnvCmd(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  if (!rest) { ctx.ui.notify("Usage: /voice key-env <ENV_VAR_NAME | reset>", "warning"); return; }
  if (RESET_WORDS.has(rest.toLowerCase())) {
    await saveAndNotify(ctx, env, { stt: { apiKeyEnv: null } }, (f) => `Voice STT apiKeyEnv cleared (saved to ${f}).`);
    return;
  }
  if (!isValidVoiceApiKeyEnvName(rest)) {
    ctx.ui.notify("voice.stt.apiKeyEnv must be an uppercase environment variable name (e.g. DEEPSEEK_API_KEY), never a literal key.", "error");
    return;
  }
  await saveAndNotify(ctx, env, { stt: { apiKeyEnv: rest } }, (f) => `Voice STT apiKeyEnv set to ${rest} (saved to ${f}).`);
}

async function handleVoiceLangCmd(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  if (!rest) { ctx.ui.notify("Usage: /voice lang <zh|en|auto>", "warning"); return; }
  const low = rest.toLowerCase();
  if (low === "auto" || RESET_WORDS.has(low)) {
    await saveAndNotify(ctx, env, { stt: { language: null } }, (f) => `Voice STT language set to auto-detect (saved to ${f}).`);
    return;
  }
  if (!SAFE_LANG_RE.test(rest)) {
    ctx.ui.notify('Invalid language code (expected ISO code like "zh" or "en", or "auto").', "warning");
    return;
  }
  await saveAndNotify(ctx, env, { stt: { language: rest } }, (f) => `Voice STT language set to ${rest} (saved to ${f}).`);
}

async function handleVoiceStyleCmd(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const low = rest.toLowerCase();
  if (!isValidVoicePolishStyle(low)) { ctx.ui.notify("Usage: /voice style <light | struct>", "warning"); return; }
  await saveAndNotify(ctx, env, { polishStyle: low }, (f) => `Default polish style set to ${low} (saved to ${f}).`);
}

async function handleVoiceAutoPolishCmd(rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv): Promise<void> {
  const low = rest.toLowerCase();
  if (low !== "on" && low !== "off") { ctx.ui.notify("Usage: /voice auto-polish <on | off>", "warning"); return; }
  await saveAndNotify(ctx, env, { autoPolish: low === "on" }, (f) => `Auto semantic polish after voice transcription set to ${low} (saved to ${f}).`);
}

type VoiceConfigHandler = (rest: string, ctx: ExtensionContext, env: NodeJS.ProcessEnv) => Promise<void>;

const VOICE_CONFIG_HANDLERS: Readonly<Record<string, VoiceConfigHandler>> = {
  preset: handleVoicePresetCmd,
  provider: handleVoicePresetCmd,
  hold: handleVoiceHoldCmd,
  model: handleVoiceModelCmd,
  url: handleVoiceUrlCmd,
  "key-env": handleVoiceKeyEnvCmd,
  lang: handleVoiceLangCmd,
  style: handleVoiceStyleCmd,
  "auto-polish": handleVoiceAutoPolishCmd,
  dict: handleVoiceDictSubcommand,
};

function getPolishCompletions(prefix: string) {
  const norm = prefix.trimStart().toLowerCase();
  const items = [
    { value: "light", label: "light", description: "Fidelity cleanup (remove fillers, fix technical homophones)" },
    { value: "struct", label: "struct", description: "Structured bullet cleanup for long requirements" },
    { value: "raw", label: "raw", description: "Toggle between polished draft and raw transcript" },
    { value: "status", label: "status", description: "Show voice/polish model, STT, and shortcut status" },
    { value: "model", label: "model [provider/model|reset]", description: "Pick or set dedicated polish model" },
  ].filter((item) => item.value.startsWith(norm));
  return items.length > 0 ? items : null;
}

function getVoiceCompletions(prefix: string) {
  const norm = prefix.trimStart().toLowerCase();
  if (norm.startsWith("preset ") || norm.startsWith("provider ")) {
    const head = norm.startsWith("provider ") ? "provider" : "preset";
    const sub = norm.slice(head.length + 1).trim();
    const presets = ["deepseek", "groq", "openai", "siliconflow", "local", "reset"]
      .map((p) => ({ value: `${head} ${p}`, label: `${head} ${p}`, description: `Use ${p} STT preset` }))
      .filter((item) => item.value.startsWith(`${head} ${sub}`));
    return presets.length > 0 ? presets : null;
  }
  if (norm.startsWith("hold ")) {
    const sub = norm.slice("hold ".length).trim();
    const opts = ["on", "off"]
      .map((v) => ({ value: `hold ${v}`, label: `hold ${v}`, description: `${v === "on" ? "Enable" : "Disable"} Hold-Space Push-to-Talk` }))
      .filter((item) => item.value.startsWith(`hold ${sub}`));
    return opts.length > 0 ? opts : null;
  }
  const items = [
    { value: "setup", label: "setup", description: "Open interactive Voice setup, provider & live mic/STT test panel" },
    { value: "start", label: "start", description: "Start voice recording" },
    { value: "stop", label: "stop", description: "Stop recording, transcribe, and polish" },
    { value: "cancel", label: "cancel", description: "Cancel active recording or polish" },
    { value: "status", label: "status", description: "Show voice STT, recorder, polish model, and shortcuts" },
    { value: "preset ", label: "preset <deepseek|groq|openai|siliconflow|local|reset>", description: "Select STT provider preset" },
    { value: "hold ", label: "hold <on|off>", description: "Toggle Hold-Space Push-to-Talk" },
    { value: "model ", label: "model <id|reset>", description: "Override STT model ID" },
    { value: "url ", label: "url <baseUrl|reset>", description: "Set custom STT baseUrl" },
    { value: "key-env ", label: "key-env <ENV|reset>", description: "Set STT API key environment variable name" },
    { value: "lang ", label: "lang <zh|en|auto>", description: "Set STT language hint" },
    { value: "style ", label: "style <light|struct>", description: "Set default semantic polish style" },
    { value: "auto-polish ", label: "auto-polish <on|off>", description: "Toggle automatic polish after transcription" },
    { value: "dict ", label: "dict [add|rm|list|clear]", description: "Manage technical vocabulary hotwords" },
  ].filter((item) => item.value.startsWith(norm));
  return items.length > 0 ? items : null;
}

function registerPolishCommand(pi: ExtensionAPI, controller: VoiceController, env: NodeJS.ProcessEnv): void {
  pi.registerCommand("polish", {
    description: "Semantically polish the current draft or inline text (/polish [light|struct|raw|status|model] [text])",
    getArgumentCompletions: getPolishCompletions,
    async handler(args: string, ctx: ExtensionContext) {
      const { head, rest } = splitHeadRest(args);
      if (!head) { await controller.polishDraft(ctx, { fromCommand: true }); return; }
      if (head === "light" || head === "struct") {
        await controller.polishDraft(ctx, {
          style: head,
          fromCommand: true,
          ...(rest ? { explicitText: rest } : {}),
        });
        return;
      }
      if ((head === "raw" || head === "toggle") && !rest) {
        controller.toggleRawPolished(ctx, { fromCommand: true });
        return;
      }
      if (head === "status" && !rest) { const st = formatVoiceStatusLine(ctx, env); ctx.ui.notify(st.message, st.level); return; }
      if (head === "model") { await handlePolishModelSubcommand(rest, ctx, env); return; }
      if (head === "help" && !rest) { ctx.ui.notify(POLISH_USAGE, "info"); return; }
      // Treat arbitrary trailing text as inline draft text to polish into the editor.
      await controller.polishDraft(ctx, { explicitText: args.trim(), fromCommand: true });
    },
  });
}

function registerVoiceCommand(
  pi: ExtensionAPI,
  controller: VoiceController,
  env: NodeJS.ProcessEnv,
  openSetup: (ctx: ExtensionContext) => Promise<void>,
): void {
  pi.registerCommand("voice", {
    description: "Voice dictation & setup (/voice [setup|start|stop|cancel|status|preset|hold|lang|dict])",
    getArgumentCompletions: getVoiceCompletions,
    async handler(args: string, ctx: ExtensionContext) {
      const { head, rest } = splitHeadRest(args);
      if (!head) { await controller.toggleRecording(ctx); return; }
      if (head === "setup" || head === "config" || head === "settings") {
        await openSetup(ctx);
        return;
      }
      if (head === "start") { controller.startRecording(ctx); return; }
      if (head === "stop") { await controller.stopRecording(ctx, rest.toLowerCase() === "raw" ? "raw" : "polish"); return; }
      if (head === "cancel") {
        const cancelled = controller.cancelActiveWork(ctx);
        ctx.ui.notify(cancelled ? "Cancelled active voice operation." : "No active voice operation.", "info");
        return;
      }
      if (head === "status") { const st = formatVoiceStatusLine(ctx, env); ctx.ui.notify(st.message, st.level); return; }
      const cfgHandler = VOICE_CONFIG_HANDLERS[head];
      if (cfgHandler) { await cfgHandler(rest, ctx, env); return; }
      ctx.ui.notify(VOICE_USAGE, "warning");
    },
  });
}

export function registerVoiceCommands(
  pi: ExtensionAPI,
  controller: VoiceController,
  env: NodeJS.ProcessEnv,
  openSetup: (ctx: ExtensionContext) => Promise<void>,
): void {
  registerPolishCommand(pi, controller, env);
  registerVoiceCommand(pi, controller, env, openSetup);
}
