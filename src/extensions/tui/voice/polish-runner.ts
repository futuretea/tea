import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { VoiceConfig, VoicePolishStyle } from "../../../core/config-schema.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { recordSubagentUsage } from "../../../core/guard/session/usage-bridge.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import type { VoiceBarState } from "../../../core/tui/voice/bar-render.js";
import { resolveEffectiveVoiceShortcuts } from "../../../core/tui/voice/config.js";
import { buildVoicePolishStreamOptions } from "../../../core/tui/voice/polish-model.js";
import {
  type VoicePolishMessageLike,
  buildVoicePolishPrompt,
  validatePolishedPrompt,
} from "../../../core/tui/voice/polish-prompt.js";
import {
  type WidgetUiLike,
  formatPrimaryToggleKeyLabel,
  mergeDraftWithVoice,
} from "./bar-host.js";
import type { CollectedVoicePolishContext } from "./context-collector.js";
import type { FromVoicePolishPayload } from "./preflight.js";

export type VoicePolishRunOutcome =
  | { readonly ok: true; readonly text: string; readonly style: VoicePolishStyle }
  | { readonly ok: false; readonly aborted: boolean; readonly error: string };

export interface PolishToggleState {
  readonly raw: string;
  readonly polished: string;
  showing: "polished" | "raw";
  readonly style?: VoicePolishStyle;
}

export async function runVoicePolishRequest(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly model: NonNullable<ExtensionContext["model"]>;
  readonly rawSegment: string;
  readonly collected: CollectedVoicePolishContext;
  readonly signal: AbortSignal;
  readonly now: () => number;
}): Promise<VoicePolishRunOutcome> {
  const { pi, ctx, model, rawSegment, collected, signal, now } = args;
  const prompt = buildVoicePolishPrompt({
    rawText: rawSegment,
    style: collected.style,
    entries: collected.entries,
    workspacePaths: collected.workspacePaths,
    availableSkills: collected.availableSkills,
    sessionState: collected.sessionState,
    dictionary: collected.dictionary,
  });

  try {
    const stream = ctx.modelRegistry.streamSimple(
      model,
      { messages: [{ role: "user", content: prompt, timestamp: now() }] } as Parameters<typeof ctx.modelRegistry.streamSimple>[1],
      buildVoicePolishStreamOptions(model, rawSegment.length, signal) as Parameters<typeof ctx.modelRegistry.streamSimple>[2],
    );
    const msg = (await stream.result()) as unknown as VoicePolishMessageLike & { readonly usage?: unknown };
    if (msg.usage) {
      recordSubagentUsage(
        pi,
        { model: `${model.provider}/${model.id}`, usage: msg.usage as Parameters<typeof recordSubagentUsage>[1]["usage"] },
        "voice-polish",
      );
    }
    if (signal.aborted) return { ok: false, aborted: true, error: "Polish request was cancelled." };
    const verdict = validatePolishedPrompt(msg, rawSegment, { allowedSkillNames: collected.allowedSkillNames });
    if (!verdict.ok) return { ok: false, aborted: false, error: verdict.reason };
    return { ok: true, text: verdict.text, style: collected.style };
  } catch (err) {
    if (signal.aborted) return { ok: false, aborted: true, error: "Polish request was cancelled." };
    const raw = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      aborted: false,
      error: sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text),
    };
  }
}

export function applyVoicePolishToEditor(args: {
  readonly ctx: ExtensionContext;
  readonly voiceCfg: VoiceConfig;
  readonly expectedDraft: string;
  readonly rawBasis: string;
  readonly polishedSegment: string;
  readonly style: VoicePolishStyle;
  readonly nowMs: number;
  readonly fromVoice?: FromVoicePolishPayload;
}): { readonly applied: false } | { readonly applied: true; readonly toggleState: PolishToggleState; readonly barState: VoiceBarState } {
  const { ctx, voiceCfg, expectedDraft, rawBasis, polishedSegment, style, nowMs, fromVoice } = args;
  const ui = ctx.ui as WidgetUiLike;
  if ((ui.getEditorText?.() ?? "") !== expectedDraft) return { applied: false };
  const nextFull = fromVoice ? mergeDraftWithVoice(fromVoice.baseDraft, polishedSegment) : polishedSegment;
  ui.setEditorText?.(nextFull);
  const toggleKeyLabel = formatPrimaryToggleKeyLabel(resolveEffectiveVoiceShortcuts(voiceCfg).toggleRaw);
  return {
    applied: true,
    toggleState: { raw: rawBasis, polished: nextFull, showing: "polished", style },
    barState: {
      kind: "preview",
      showing: "polished",
      style,
      canToggle: nextFull !== rawBasis,
      toggleKeyLabel,
      settledAtMs: nowMs,
    },
  };
}

export interface InFlightPolishMeta {
  readonly expectedDraft: string;
  readonly rawFull: string;
  readonly voiceCfg: VoiceConfig;
  readonly fromVoice: boolean;
}

export function resolveSkipPolishRestoredText(
  liveText: string,
  meta: InFlightPolishMeta,
): { readonly match: false } | { readonly match: true; readonly restored: string } {
  if (liveText !== meta.expectedDraft) return { match: false };
  if (meta.fromVoice || liveText === meta.rawFull) return { match: true, restored: meta.rawFull };
  return {
    match: true,
    restored: liveText.trim() ? mergeDraftWithVoice(liveText, meta.rawFull) : meta.rawFull,
  };
}

export function toggleVoicePolishDraftInEditor(args: {
  readonly ctx: ExtensionContext;
  readonly voiceCfg: VoiceConfig;
  readonly state: PolishToggleState | null;
  readonly fromCommand?: boolean;
}):
  | { readonly ok: true; readonly barState: VoiceBarState }
  | { readonly ok: false; readonly clearState: boolean; readonly notice: string } {
  const { ctx, voiceCfg, state, fromCommand } = args;
  if (!state || state.raw === state.polished) {
    return { ok: false, clearState: false, notice: "No polished voice/draft pair to toggle." };
  }
  const ui = ctx.ui as WidgetUiLike;
  const current = ui.getEditorText?.() ?? "";
  const expected = state.showing === "polished" ? state.polished : state.raw;
  if (current !== expected && !(fromCommand && current === "")) {
    return { ok: false, clearState: true, notice: "Draft was manually edited; keeping your edits." };
  }
  const nextShowing = state.showing === "polished" ? "raw" : "polished";
  state.showing = nextShowing;
  ui.setEditorText?.(nextShowing === "polished" ? state.polished : state.raw);
  const toggleKeyLabel = formatPrimaryToggleKeyLabel(resolveEffectiveVoiceShortcuts(voiceCfg).toggleRaw);
  return {
    ok: true,
    barState: {
      kind: "preview",
      showing: nextShowing,
      ...(state.style ? { style: state.style } : {}),
      canToggle: true,
      toggleKeyLabel,
    },
  };
}
