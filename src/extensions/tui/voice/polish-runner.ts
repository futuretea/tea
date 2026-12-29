import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { VoicePolishStyle } from "../../../core/config-schema.js";
import { redactHighConfidenceSecrets } from "../../../core/guard/secret-redact.js";
import { recordSubagentUsage } from "../../../core/guard/session/usage-bridge.js";
import { sanitizeTerminalInlineText } from "../../../core/guard/terminal-sanitize.js";
import { buildVoicePolishStreamOptions } from "../../../core/tui/voice/polish-model.js";
import {
  type VoicePolishMessageLike,
  buildVoicePolishPrompt,
  validatePolishedPrompt,
} from "../../../core/tui/voice/polish-prompt.js";
import type { CollectedVoicePolishContext } from "./context-collector.js";

export type VoicePolishRunOutcome =
  | { readonly ok: true; readonly text: string; readonly style: VoicePolishStyle }
  | { readonly ok: false; readonly aborted: boolean; readonly error: string };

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
