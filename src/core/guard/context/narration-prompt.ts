import type { NarrationDisplayMode } from "../../config-schema.js";

export type NarrationPromptVariant = "openai-responses" | "generic";

const OPENAI_RESPONSES_APIS = new Set([
  "openai-responses",
  "openai-codex-responses",
  "azure-openai-responses",
]);

const OPENAI_RESPONSES_NARRATION_SECTION = [
  "Progress narration and channels:",
  "- Before calling tools and at meaningful milestones during multi-step work, send a brief update (1-2 concise sentences) in the `commentary` channel explaining what you found or are about to do next.",
  "- Group logically related tool calls under one preamble rather than narrating every individual call; skip repetitive preambles for trivial single-file lookups.",
  "- Never ask blocking user questions in `commentary` (use `ask_user` or your `final` response instead).",
  "- Keep your `final` answer completely self-contained: repeat any important caveats, assumptions, decisions, or unresolved gaps rather than relying on earlier commentary.",
].join("\n");

const GENERIC_NARRATION_SECTION = [
  "Progress narration:",
  "- Before logically grouped tool calls or major phase transitions in multi-step work, share a brief 1-2 sentence preamble summarizing what you learned so far and what you are about to do next.",
  "- Skip repetitive preambles for trivial single-file lookups or back-to-back reads in the same step.",
  "- Keep your final answer concise and self-contained without relying on earlier progress updates.",
].join("\n");

export function isOpenAiResponsesApi(api: unknown): boolean {
  return typeof api === "string" && OPENAI_RESPONSES_APIS.has(api);
}

export function resolveNarrationVariant(input: {
  readonly mode: NarrationDisplayMode;
  readonly modelApi?: unknown;
  readonly allRouteTiersOpenAiResponses?: boolean;
}): NarrationPromptVariant | null {
  if (input.mode === "off") return null;
  const usesOpenAiResponses =
    isOpenAiResponsesApi(input.modelApi) || input.allRouteTiersOpenAiResponses === true;
  if (usesOpenAiResponses) return "openai-responses";
  if (input.mode === "openai") return null;
  return "generic";
}

export function buildNarrationPromptSection(variant: NarrationPromptVariant): string {
  return variant === "openai-responses"
    ? OPENAI_RESPONSES_NARRATION_SECTION
    : GENERIC_NARRATION_SECTION;
}
