import { parseSkillBlock, VIRTUAL_MODEL_STATE_ENTRY } from "@earendil-works/pi-coding-agent";
import { type SubagentEffort, VALID_SUBAGENT_EFFORTS } from "../../config-schema.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import type { RouteDefinitionConfig, RoutePinMode, RouteTierConfig, RouteTierName } from "./config.js";
import {
  type RouteFailureAssessment,
  type RouteModelHealthTracker,
  assessStatelessRouteFailure,
  buildOrderedCandidatesAfter,
  formatRouteTierLabel,
  selectHealthAwareCandidate,
} from "./health.js";

export type RouteDecisionSource = "heuristic" | "classifier" | "pin" | "retry" | "direct" | "continuation";
export interface RouteDecisionRecord {
  ts: number; reason: "user" | "continuation" | "retry" | "direct"; tier: RouteTierName;
  fallbackIndex?: number; modelRef: string; thinkingLevel: SubagentEffort; source: RouteDecisionSource; detail: string;
}
export interface TeaRouteBranchState {
  tier: RouteTierName; fallbackIndex?: number; modelRef: string; thinkingLevel: SubagentEffort;
  pin: RoutePinMode; lastReason: string; lastSource: RouteDecisionSource; history: RouteDecisionRecord[];
}
export interface RouteMessageLike {
  role?: string; content?: unknown; stopReason?: string; errorMessage?: string;
  provider?: string; model?: string; customType?: string;
}
export interface RouteBranchEntryLike {
  type?: string; customType?: string; data?: unknown; details?: unknown; content?: unknown; message?: RouteMessageLike;
}
export interface ClassifierCallInput { systemPrompt: string; userPrompt: string; }
export type ClassifierCallResult = { ok: true; rawText: string } | { ok: false; error: string };
export interface EvaluateRouteDecisionInput {
  route: RouteDefinitionConfig; reason: "user" | "continuation" | "retry" | "direct";
  branchEntries?: readonly RouteBranchEntryLike[]; messages?: readonly RouteMessageLike[];
  previous?: { modelRef: string; thinkingLevel?: SubagentEffort };
  failed?: { modelRef: string; thinkingLevel?: SubagentEffort; stopReason?: string; errorMessage?: string };
  branchState?: TeaRouteBranchState; planPhase?: string; invokedSkills?: readonly string[];
  noEconomy?: boolean; workflowActive?: boolean; estimatedContextTokens?: number;
  now?: number; healthTracker?: RouteModelHealthTracker;
  callClassifier?: (input: ClassifierCallInput) => Promise<ClassifierCallResult>; signal?: AbortSignal;
}
export interface EvaluateRouteDecisionResult {
  tier: RouteTierName; fallbackIndex?: number; modelRef: string; thinkingLevel: SubagentEffort;
  source: RouteDecisionSource; reasonText: string; nextState?: TeaRouteBranchState;
}

export const MAX_ROUTE_HISTORY = 20;
const DEFAULT_STICKY_PRIMARY_THRESHOLD = 20_000;
const MAX_CLASSIFIER_MSG_CHARS = 1_200;
const MAX_REASON_CHARS = 160;
const VALID_TIERS = new Set<string>(["economy", "primary", "fallback"]);
const VALID_PINS = new Set<string>(["auto", "economy", "primary"]);
const VALID_SOURCES = new Set<string>(["heuristic", "classifier", "pin", "retry", "direct", "continuation"]);
const VALID_REASONS = new Set<string>(["user", "continuation", "retry", "direct"]);
const VALID_EFFORTS = new Set<string>(VALID_SUBAGENT_EFFORTS);
const SKILL_TAG_BLOCK_RE = /<skill\b[^>]*>[\s\S]*?<\/skill>/gi;
const NOISE_TAG_BLOCK_RE = /<(?:system-reminder|tea-runaway-hint)\b[^>]*>[\s\S]*?<\/(?:system-reminder|tea-runaway-hint)>/gi;
const SKILL_OPEN_NAME_RE = /<skill\b[^>]*\bname="([^"]+)"/gi;
const FENCED_CODE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const RAW_SKILL_MENTION_RE = /(?:^|[\s([{"'，。；：、])\/skill:([A-Za-z0-9._:@-]+)(?!\/)/g;
const FENCED_JSON_RE = /^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```$/i;
const CORRECTION_SIGNAL_RE = /(?:不对|错了|还是不行|没解决|重新来|不是这个意思|that'?s wrong|still broken|didn'?t work|not what i asked|try again)/i;
const COMPLEX_ACTION_ZH_RE = /(?:重构|修改|改一下|改下|修复|修一下|实现|编写|新增|删除|迁移|排查|调试|优化|设计|架构|审查|写一个|写个|帮我改|帮我写|帮我修|改造|拆分|升级|bug)/i;
const COMPLEX_ACTION_EN_RE = /\b(?:refactor|implement|fix|debug|edit|modify|rewrite|migrate|architect|design|build|create|add|remove|delete|update|patch|optimize|review|audit|investigate|troubleshoot|bug)\b/i;
const SIMPLE_READONLY_ZH_RE = /(?:解释|说明|介绍|概括|总结|概述|查询|查看|列出|什么是|啥是|是什么|干什么用|的作用|什么意思|怎么用|用法|哪里定义|在哪|区别是什么|有何区别)/;
const SIMPLE_READONLY_EN_RE = /^(?:what\s+(?:is|are|does|do)|how\s+does|where\s+(?:is|are)|why\s+does|explain|summarize|describe|list|show\s+me|define|tell\s+me\s+about)\b/i;
const CLASSIFIER_SYSTEM_PROMPT =
  'You are a conservative model router. Choose "economy" only for simple read-only lookups, short explanations, definitions, or summaries. Choose "primary" for coding, editing, debugging, refactoring, architecture, multi-step analysis, or any ambiguous request. Reply ONLY with strict JSON: {"tier":"economy"|"primary","reason":"short reason"}';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isEnumValue = (v: unknown, set: ReadonlySet<string>): boolean => typeof v === "string" && set.has(v);
const isValidOptionalIndex = (v: unknown): boolean => v === undefined || (typeof v === "number" && Number.isInteger(v) && v >= 0);
const defaultTierEffort = (tier: RouteTierConfig): SubagentEffort => tier.effort ?? "off";
const sanitizeReason = (raw: string): string => sanitizeTerminalInlineText(redactHighConfidenceSecrets(raw).text).slice(0, MAX_REASON_CHARS);
const tierConfigFor = (route: RouteDefinitionConfig, tier: "economy" | "primary"): RouteTierConfig =>
  (tier === "economy" && route.economy ? route.economy : route.primary);
const appendHistory = (prev: readonly RouteDecisionRecord[] | undefined, record: RouteDecisionRecord): RouteDecisionRecord[] =>
  (prev ? [...prev, record] : [record]).slice(-MAX_ROUTE_HISTORY);

function isRouteDecisionRecord(v: unknown): v is RouteDecisionRecord {
  return isRecord(v) && [
    typeof v.ts === "number" && Number.isFinite(v.ts), isEnumValue(v.reason, VALID_REASONS), isEnumValue(v.tier, VALID_TIERS),
    isValidOptionalIndex(v.fallbackIndex), isNonEmptyStr(v.modelRef), isEnumValue(v.thinkingLevel, VALID_EFFORTS),
    isEnumValue(v.source, VALID_SOURCES), typeof v.detail === "string",
  ].every(Boolean);
}

export function isTeaRouteBranchState(v: unknown): v is TeaRouteBranchState {
  return isRecord(v) && [
    isEnumValue(v.tier, VALID_TIERS), isValidOptionalIndex(v.fallbackIndex), isNonEmptyStr(v.modelRef),
    isEnumValue(v.thinkingLevel, VALID_EFFORTS), isEnumValue(v.pin, VALID_PINS), typeof v.lastReason === "string",
    isEnumValue(v.lastSource, VALID_SOURCES), Array.isArray(v.history) && v.history.every(isRouteDecisionRecord),
  ].every(Boolean);
}

export function readLatestRouteBranchState(branchEntries: readonly RouteBranchEntryLike[], provider: string, routeId: string): TeaRouteBranchState | undefined {
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    const entry = branchEntries[i];
    if (entry?.type !== "custom" || entry.customType !== VIRTUAL_MODEL_STATE_ENTRY || !isRecord(entry.data)) continue;
    if (entry.data.provider === provider && entry.data.modelId === routeId && isTeaRouteBranchState(entry.data.state)) return entry.data.state;
  }
  return undefined;
}

function makeBranchState(args: {
  tier: RouteTierName; fallbackIndex?: number; modelRef: string; thinkingLevel: SubagentEffort;
  pin: RoutePinMode; source: RouteDecisionSource; reason: EvaluateRouteDecisionInput["reason"];
  detail: string; prevHistory?: readonly RouteDecisionRecord[]; now: number;
}): TeaRouteBranchState {
  const fb = args.fallbackIndex !== undefined ? { fallbackIndex: args.fallbackIndex } : {};
  const record: RouteDecisionRecord = { ts: args.now, reason: args.reason, tier: args.tier, ...fb, modelRef: args.modelRef, thinkingLevel: args.thinkingLevel, source: args.source, detail: args.detail };
  return { tier: args.tier, ...fb, modelRef: args.modelRef, thinkingLevel: args.thinkingLevel, pin: args.pin, lastReason: args.detail, lastSource: args.source, history: appendHistory(args.prevHistory, record) };
}

export function createPinnedRouteBranchState(
  prev: TeaRouteBranchState | undefined, pin: RoutePinMode, route: RouteDefinitionConfig, now = Date.now(),
): TeaRouteBranchState {
  let target: { tier: RouteTierName; fallbackIndex?: number; modelRef: string; thinkingLevel: SubagentEffort };
  if (pin === "economy" && route.economy) {
    target = { tier: "economy", modelRef: route.economy.model, thinkingLevel: defaultTierEffort(route.economy) };
  } else if (pin === "primary" || (pin === "economy" && !route.economy)) {
    target = { tier: "primary", modelRef: route.primary.model, thinkingLevel: defaultTierEffort(route.primary) };
  } else if (prev) {
    target = { tier: prev.tier, fallbackIndex: prev.fallbackIndex, modelRef: prev.modelRef, thinkingLevel: prev.thinkingLevel };
  } else {
    target = { tier: "primary", modelRef: route.primary.model, thinkingLevel: defaultTierEffort(route.primary) };
  }
  const effectivePin: RoutePinMode = pin === "economy" && !route.economy ? "primary" : pin;
  return makeBranchState({ ...target, pin: effectivePin, source: "pin", reason: "user", detail: effectivePin === "auto" ? "pin cleared (auto)" : `pinned to ${effectivePin}`, prevHistory: prev?.history, now });
}

function unwrapLeadingSkillBlocks(text: string): { names: string[]; rest: string } {
  const names: string[] = [];
  let rest = text;
  for (let i = 0; i < 8; i += 1) {
    const parsed = parseSkillBlock(rest.trimStart());
    if (!parsed) break;
    names.push(parsed.name);
    rest = parsed.userMessage ?? "";
  }
  return { names, rest };
}

export function stripSkillBlocksAndNoise(text: string): string {
  return unwrapLeadingSkillBlocks(text).rest.replace(SKILL_TAG_BLOCK_RE, "").replace(NOISE_TAG_BLOCK_RE, "").trim();
}

function extractRawText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((p): p is { type: "text"; text: string } => isRecord(p) && p.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
}

function addSkillName(target: string[], seen: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const cleaned = raw.trim().replace(/[.:：]+$/, "");
  if (!cleaned || seen.has(cleaned)) return;
  seen.add(cleaned);
  target.push(cleaned);
}

function addSkillNamesFromFields(obj: unknown, arrayKey: string, singleKey: string, out: string[], seen: Set<string>): void {
  if (!isRecord(obj)) return;
  if (Array.isArray(obj[arrayKey])) obj[arrayKey].forEach((n) => addSkillName(out, seen, n));
  addSkillName(out, seen, obj[singleKey]);
}

function collectSkillsFromText(rawText: string, out: string[], seen: Set<string>): void {
  const { names, rest } = unwrapLeadingSkillBlocks(rawText);
  names.forEach((n) => addSkillName(out, seen, n));
  for (const m of rawText.matchAll(SKILL_OPEN_NAME_RE)) addSkillName(out, seen, m[1]);
  const clean = rest.replace(SKILL_TAG_BLOCK_RE, "").replace(NOISE_TAG_BLOCK_RE, "").replace(FENCED_CODE_RE, " ").replace(INLINE_CODE_RE, " ");
  for (const m of clean.matchAll(RAW_SKILL_MENTION_RE)) addSkillName(out, seen, m[1]);
}

function sliceLatestTurnEntries(branchEntries: readonly RouteBranchEntryLike[]): readonly RouteBranchEntryLike[] {
  let lastUserIdx = -1;
  for (let i = branchEntries.length - 1; i >= 0; i -= 1) {
    if (branchEntries[i]?.type === "message" && branchEntries[i]?.message?.role === "user") { lastUserIdx = i; break; }
  }
  const searchEnd = lastUserIdx >= 0 ? lastUserIdx - 1 : branchEntries.length - 1;
  for (let i = searchEnd; i >= 0; i -= 1) {
    const role = branchEntries[i]?.type === "message" ? branchEntries[i]?.message?.role : undefined;
    if (role === "assistant" || role === "user" || role === "toolResult") return branchEntries.slice(i + 1);
  }
  return branchEntries;
}

export function extractInvokedSkillsFromBranch(branchEntries: readonly RouteBranchEntryLike[], fallbackUserText?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of sliceLatestTurnEntries(branchEntries)) {
    if (entry.type === "custom" && entry.customType === "tea-turn-header") {
      addSkillNamesFromFields(entry.data, "skillNames", "skillName", out, seen);
    } else if (entry.type === "custom_message" && entry.customType === "tea-skill-invocation") {
      addSkillNamesFromFields(entry.details, "names", "name", out, seen);
      collectSkillsFromText(extractRawText(entry.content), out, seen);
    } else if (entry.type === "message" && entry.message?.role === "user") {
      collectSkillsFromText(extractRawText(entry.message.content), out, seen);
    }
  }
  if (fallbackUserText) collectSkillsFromText(fallbackUserText, out, seen);
  return out;
}

function extractConversationMessages(branchEntries?: readonly RouteBranchEntryLike[], messages?: readonly RouteMessageLike[]): RouteMessageLike[] {
  const isConv = (m: RouteMessageLike | undefined): m is RouteMessageLike => Boolean(m && !m.customType && (m.role === "user" || m.role === "assistant"));
  const fromBranch = (branchEntries ?? []).filter((e) => e.type === "message" && isConv(e.message)).map((e) => e.message!);
  return fromBranch.length > 0 ? fromBranch : (messages ?? []).filter(isConv);
}

export function buildClassifierInput(branchEntries: readonly RouteBranchEntryLike[], messages?: readonly RouteMessageLike[]): ClassifierCallInput {
  const conv = extractConversationMessages(branchEntries, messages);
  const userIndices = conv.map((m, idx) => (m.role === "user" ? idx : -1)).filter((idx) => idx >= 0);
  const startIdx = userIndices.length >= 2 ? userIndices[userIndices.length - 2]! : (userIndices[0] ?? Math.max(0, conv.length - 2));
  const lines: string[] = [];
  for (const msg of conv.slice(startIdx).slice(-4)) {
    const cleaned = stripSkillBlocksAndNoise(extractRawText(msg.content));
    if (!cleaned) continue;
    const redacted = redactHighConfidenceSecrets(cleaned).text;
    const clipped = redacted.length > MAX_CLASSIFIER_MSG_CHARS ? `${redacted.slice(0, MAX_CLASSIFIER_MSG_CHARS)}...` : redacted;
    lines.push(`${msg.role === "user" ? "User" : "Assistant"}: ${clipped}`);
  }
  return { systemPrompt: CLASSIFIER_SYSTEM_PROMPT, userPrompt: lines.join("\n\n") };
}

export function parseClassifierResponse(rawText: string): { ok: true; tier: "economy" | "primary"; reason: string } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, error: "empty classifier response" };
  let parsed: unknown;
  try { parsed = JSON.parse(FENCED_JSON_RE.exec(trimmed)?.[1]?.trim() ?? trimmed); } catch { return { ok: false, error: "invalid JSON from classifier" }; }
  if (!isRecord(parsed)) return { ok: false, error: "classifier response must be a JSON object" };
  if (parsed.tier !== "economy" && parsed.tier !== "primary") return { ok: false, error: `unknown classifier tier "${String(parsed.tier)}"` };
  const reason = typeof parsed.reason === "string" ? sanitizeReason(parsed.reason) : "";
  return { ok: true, tier: parsed.tier, reason: reason || "classifier decision" };
}

function buildDecisionResult(args: {
  reason: EvaluateRouteDecisionInput["reason"]; tier: RouteTierName; fallbackIndex?: number;
  modelRef: string; thinkingLevel: SubagentEffort; source: RouteDecisionSource;
  reasonText: string; branchState?: TeaRouteBranchState; now: number;
}): EvaluateRouteDecisionResult {
  const safeReason = sanitizeReason(args.reasonText) || args.source;
  const fb = args.fallbackIndex !== undefined ? { fallbackIndex: args.fallbackIndex } : {};
  const nextState = makeBranchState({ tier: args.tier, ...fb, modelRef: args.modelRef, thinkingLevel: args.thinkingLevel, pin: args.branchState?.pin ?? "auto", source: args.source, reason: args.reason, detail: safeReason, prevHistory: args.branchState?.history, now: args.now });
  return { tier: args.tier, ...fb, modelRef: args.modelRef, thinkingLevel: args.thinkingLevel, source: args.source, reasonText: safeReason, nextState };
}

function buildUserTierResult(
  route: RouteDefinitionConfig, tier: "economy" | "primary", source: RouteDecisionSource,
  reasonText: string, branchState: TeaRouteBranchState | undefined, now: number,
): EvaluateRouteDecisionResult {
  const cfg = tierConfigFor(route, tier);
  return buildDecisionResult({ reason: "user", tier, modelRef: cfg.model, thinkingLevel: defaultTierEffort(cfg), source, reasonText, branchState, now });
}

function sameModelRefIgnoreCase(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function modelRefMatchesConfigured(configuredRef: string, runtimeRef: string, allowBareSuffix: boolean): boolean {
  const cfg = configuredRef.trim().toLowerCase();
  const rt = runtimeRef.trim().toLowerCase();
  if (!cfg || !rt) return false;
  if (cfg === rt) return true;
  if (!allowBareSuffix) return false;
  const rtSlash = rt.indexOf("/");
  if (!cfg.includes("/") && rtSlash > 0 && rtSlash < rt.length - 1) return rt.slice(rtSlash + 1) === cfg;
  const cfgSlash = cfg.indexOf("/");
  if (!rt.includes("/") && cfgSlash > 0 && cfgSlash < cfg.length - 1) return cfg.slice(cfgSlash + 1) === rt;
  return false;
}

function matchEconomyOrPrimaryTier(
  route: RouteDefinitionConfig, modelRef: string, thinkingLevel: SubagentEffort | undefined, allowBareSuffix: boolean,
): RouteTierName | undefined {
  const matchesPrimary = modelRefMatchesConfigured(route.primary.model, modelRef, allowBareSuffix);
  if (!route.economy) return matchesPrimary ? "primary" : undefined;
  const matchesEconomy = modelRefMatchesConfigured(route.economy.model, modelRef, allowBareSuffix);
  if (sameModelRefIgnoreCase(route.economy.model, route.primary.model) || (matchesEconomy && matchesPrimary)) {
    if (!matchesEconomy && !matchesPrimary) return undefined;
    const ecoEffort = defaultTierEffort(route.economy);
    const priEffort = defaultTierEffort(route.primary);
    if (ecoEffort === priEffort) return undefined;
    return thinkingLevel === ecoEffort ? "economy" : thinkingLevel === priEffort ? "primary" : undefined;
  }
  if (matchesEconomy) return "economy";
  return matchesPrimary ? "primary" : undefined;
}

function matchTierPass(
  route: RouteDefinitionConfig, modelRef: string, thinkingLevel: SubagentEffort | undefined,
  branchState: TeaRouteBranchState | undefined, allowBareSuffix: boolean,
): { tier: RouteTierName; fallbackIndex?: number } | undefined {
  const directTier = matchEconomyOrPrimaryTier(route, modelRef, thinkingLevel, allowBareSuffix);
  if (directTier) return { tier: directTier };
  const fbIdx = route.fallback.findIndex((fb) => modelRefMatchesConfigured(fb, modelRef, allowBareSuffix));
  if (fbIdx < 0) return undefined;
  const keptFb = branchState?.tier === "fallback" && branchState.fallbackIndex !== undefined ? route.fallback[branchState.fallbackIndex] : undefined;
  const kept = keptFb !== undefined && modelRefMatchesConfigured(keptFb, modelRef, allowBareSuffix);
  return { tier: "fallback", fallbackIndex: kept ? branchState!.fallbackIndex : fbIdx };
}

function inferTierFromSelection(
  route: RouteDefinitionConfig, modelRef: string, thinkingLevel: SubagentEffort | undefined, branchState?: TeaRouteBranchState,
): { tier: RouteTierName; fallbackIndex?: number } {
  return matchTierPass(route, modelRef, thinkingLevel, branchState, false) ?? matchTierPass(route, modelRef, thinkingLevel, branchState, true) ?? { tier: branchState?.tier ?? "primary", fallbackIndex: branchState?.fallbackIndex };
}

function applyCooldownRedirect(
  decision: EvaluateRouteDecisionResult,
  route: RouteDefinitionConfig,
  healthTracker: RouteModelHealthTracker | undefined,
  branchState: TeaRouteBranchState | undefined,
  now: number,
): EvaluateRouteDecisionResult {
  if (!healthTracker) return decision;
  const status = healthTracker.getStatus(decision.modelRef, now);
  if (status.status !== "cooling") return decision;

  const alternatives = buildOrderedCandidatesAfter(route, decision.tier, decision.fallbackIndex);
  const healthyAlt = alternatives.find((c) => !healthTracker.isCooling(c.modelRef, now));
  const picked =
    healthyAlt ??
    selectHealthAwareCandidate(
      [{ tier: decision.tier, fallbackIndex: decision.fallbackIndex, modelRef: decision.modelRef, thinkingLevel: decision.thinkingLevel }, ...alternatives],
      healthTracker,
      now,
    )?.target;
  if (
    !picked ||
    (picked.tier === decision.tier &&
      sameModelRefIgnoreCase(picked.modelRef, decision.modelRef) &&
      picked.fallbackIndex === decision.fallbackIndex)
  ) {
    return decision;
  }

  const remainingSec = Math.max(1, Math.ceil(status.remainingCooldownMs / 1_000));
  const kindLabel = status.kind ?? "failure";
  const reasonText = `${formatRouteTierLabel(decision.tier, decision.fallbackIndex)} cooling (${kindLabel}, ${remainingSec}s left) -> ${formatRouteTierLabel(picked.tier, picked.fallbackIndex)}`;
  return buildDecisionResult({
    reason: "user",
    tier: picked.tier,
    ...(picked.fallbackIndex !== undefined ? { fallbackIndex: picked.fallbackIndex } : {}),
    modelRef: picked.modelRef,
    thinkingLevel: picked.thinkingLevel,
    source: decision.source,
    reasonText,
    branchState,
    now,
  });
}

function pickRetryTarget(
  route: RouteDefinitionConfig,
  failedTier: RouteTierName,
  failedFbIdx: number | undefined,
  healthTracker: RouteModelHealthTracker | undefined,
  assessment: RouteFailureAssessment,
  now: number,
): { tier: RouteTierName; fallbackIndex?: number; modelRef: string; reasonText: string } {
  const candidates = buildOrderedCandidatesAfter(route, failedTier, failedFbIdx);
  const picked = selectHealthAwareCandidate(candidates, healthTracker, now);
  if (picked) {
    const fromLabel = formatRouteTierLabel(failedTier, failedFbIdx);
    const toLabel = formatRouteTierLabel(picked.target.tier, picked.target.fallbackIndex);
    const detail = assessment.kind !== "unknown" ? ` (${assessment.reason})` : "";
    return {
      tier: picked.target.tier,
      ...(picked.target.fallbackIndex !== undefined ? { fallbackIndex: picked.target.fallbackIndex } : {}),
      modelRef: picked.target.modelRef,
      reasonText: `retry escalated from ${fromLabel} to ${toLabel}${detail}`,
    };
  }
  if (route.fallback.length > 0 && failedTier === "fallback") {
    const holdIdx = Math.min(failedFbIdx ?? 0, route.fallback.length - 1);
    return { tier: "fallback", fallbackIndex: holdIdx, modelRef: route.fallback[holdIdx]!, reasonText: `retry holding fallback[${holdIdx}] (last fallback)` };
  }
  const suffix = route.fallback.length === 0 && failedTier === "primary" ? " (no fallback configured)" : "";
  return { tier: "primary", modelRef: route.primary.model, reasonText: `retry holding primary${suffix}` };
}

function evaluateRetryDecision(input: EvaluateRouteDecisionInput, now: number): EvaluateRouteDecisionResult {
  const { route, branchState, failed, healthTracker } = input;
  const failedState = failed
    ? inferTierFromSelection(route, failed.modelRef, failed.thinkingLevel, branchState)
    : { tier: branchState?.tier ?? "primary", fallbackIndex: branchState?.fallbackIndex };
  const failedModelRef =
    failed?.modelRef ??
    branchState?.modelRef ??
    (failedState.tier === "economy" && route.economy ? route.economy.model : route.primary.model);
  const failedThinkingLevel =
    failed?.thinkingLevel ??
    branchState?.thinkingLevel ??
    (failedState.tier === "economy" && route.economy ? defaultTierEffort(route.economy) : defaultTierEffort(route.primary));

  const assessment = healthTracker
    ? healthTracker.recordFailure(failedModelRef, failed, now)
    : assessStatelessRouteFailure(failed, now);
  if (assessment.action === "stay") {
    return buildDecisionResult({
      reason: "retry",
      tier: failedState.tier,
      ...(failedState.fallbackIndex !== undefined ? { fallbackIndex: failedState.fallbackIndex } : {}),
      modelRef: failedModelRef,
      thinkingLevel: failedThinkingLevel,
      source: "retry",
      reasonText: `retry staying on ${formatRouteTierLabel(failedState.tier, failedState.fallbackIndex)}: ${assessment.reason}`,
      branchState,
      now,
    });
  }
  const target = pickRetryTarget(route, failedState.tier, failedState.fallbackIndex, healthTracker, assessment, now);
  return buildDecisionResult({
    reason: "retry",
    ...target,
    thinkingLevel: defaultTierEffort(route.primary),
    source: "retry",
    branchState,
    now,
  });
}

function evaluateContinuationDecision(input: EvaluateRouteDecisionInput, now: number): EvaluateRouteDecisionResult {
  const { route, branchState, previous, healthTracker } = input;
  if (!previous) {
    return buildDecisionResult({ reason: "continuation", tier: "primary", modelRef: route.primary.model, thinkingLevel: defaultTierEffort(route.primary), source: "continuation", reasonText: "continuation missing previous response; defaulting to primary", branchState, now });
  }
  healthTracker?.recordSuccess(previous.modelRef);
  const thinkingLevel = previous.thinkingLevel ?? branchState?.thinkingLevel ?? defaultTierEffort(route.primary);
  const inferred = inferTierFromSelection(route, previous.modelRef, thinkingLevel, branchState);
  return { tier: inferred.tier, ...(inferred.fallbackIndex !== undefined ? { fallbackIndex: inferred.fallbackIndex } : {}), modelRef: previous.modelRef, thinkingLevel, source: "continuation", reasonText: "continuation locked to active turn", nextState: branchState };
}

function findContextPrimarySignal(input: EvaluateRouteDecisionInput, latestUser: RouteMessageLike | undefined): string | null {
  if (input.planPhase === "planning" || input.planPhase === "reviewing") return `plan phase ${input.planPhase}`;
  const rawLatest = latestUser ? extractRawText(latestUser.content) : "";
  const skillList =
    input.invokedSkills !== undefined
      ? input.invokedSkills
      : extractInvokedSkillsFromBranch(input.branchEntries ?? [], rawLatest);
  const skills = new Set(skillList.map((s) => s.toLowerCase()));
  const hitSkill = input.route.primarySkills.find((s) => skills.has(s.toLowerCase()));
  if (hitSkill) return `primarySkill "${hitSkill}"`;
  if (!latestUser) return "missing user prompt";
  if (Array.isArray(latestUser.content) && latestUser.content.some((p) => isRecord(p) && p.type === "image")) return "multimodal image input";
  return null;
}

function findPriorAssistantFault(conv: readonly RouteMessageLike[], latestUser: RouteMessageLike | undefined): string | null {
  const latestIdx = latestUser ? conv.lastIndexOf(latestUser) : conv.length;
  for (let i = latestIdx - 1; i >= 0; i -= 1) {
    const prev = conv[i];
    if (prev?.role !== "assistant") continue;
    return prev.stopReason === "error" || prev.stopReason === "aborted" || prev.errorMessage ? `prior turn ${prev.stopReason ?? "error"}` : null;
  }
  return null;
}

function findPromptTextPrimarySignal(route: RouteDefinitionConfig, userText: string): string | null {
  if (!userText) return "empty or unparseable user prompt";
  const lower = userText.toLowerCase();
  const hitPattern = route.primaryPatterns.find((p) => p && lower.includes(p.toLowerCase()));
  if (hitPattern) return `primaryPattern "${hitPattern}"`;
  if (CORRECTION_SIGNAL_RE.test(userText)) return "user correction signal";
  if (userText.length > 400 || userText.split(/\r?\n/).length >= 5 || userText.includes("```")) return "long or multi-line prompt";
  if (COMPLEX_ACTION_ZH_RE.test(userText) || COMPLEX_ACTION_EN_RE.test(userText)) return "code editing or complex task signal";
  return null;
}

function isSimpleReadonlyPrompt(userText: string): boolean {
  return userText.length <= 240 && userText.split(/\r?\n/).length <= 3 && (SIMPLE_READONLY_ZH_RE.test(userText) || SIMPLE_READONLY_EN_RE.test(userText));
}

async function tryClassifierDecision(input: EvaluateRouteDecisionInput): Promise<{ tier: "economy" | "primary"; reason: string } | { fallbackNote: string }> {
  if (!input.route.classifier || !input.callClassifier) return { fallbackNote: "" };
  try {
    const res = await input.callClassifier(buildClassifierInput(input.branchEntries ?? [], input.messages));
    if (input.signal?.aborted) throw input.signal.reason ?? new Error("Route request aborted.");
    if (!res.ok) return { fallbackNote: `classifier fallback (${sanitizeReason(res.error)})` };
    const parsed = parseClassifierResponse(res.rawText);
    return parsed.ok ? { tier: parsed.tier, reason: parsed.reason } : { fallbackNote: `classifier fallback (${parsed.error})` };
  } catch (err) {
    if (input.signal?.aborted) throw err;
    return { fallbackNote: `classifier fallback (${sanitizeReason(err instanceof Error ? err.message : String(err))})` };
  }
}

function isWarmContextPrimarySticky(input: EvaluateRouteDecisionInput): boolean {
  const stickyThreshold = input.route.stickyPrimaryTokens ?? DEFAULT_STICKY_PRIMARY_THRESHOLD;
  if (stickyThreshold <= 0 || input.branchState?.tier !== "primary") return false;
  const tokens = input.estimatedContextTokens;
  return typeof tokens === "number" && Number.isFinite(tokens) && tokens >= stickyThreshold;
}

function evaluatePreHeuristicOverride(input: EvaluateRouteDecisionInput, now: number): EvaluateRouteDecisionResult | undefined {
  const { route, branchState } = input;
  if (!route.economy) return buildUserTierResult(route, "primary", "heuristic", "HA route (primary only)", branchState, now);
  if (input.noEconomy) return buildUserTierResult(route, "primary", "heuristic", "role requires primary (no-economy)", branchState, now);
  const pin = branchState?.pin ?? "auto";
  if (pin === "economy" || pin === "primary") return buildUserTierResult(route, pin, "pin", `pinned to ${pin}`, branchState, now);
  if (input.workflowActive) return buildUserTierResult(route, "primary", "heuristic", "active workflow (sticky primary)", branchState, now);
  if (isWarmContextPrimarySticky(input)) return buildUserTierResult(route, "primary", "heuristic", "sticky primary (warm context cache)", branchState, now);
  return undefined;
}

async function evaluateUserDecision(input: EvaluateRouteDecisionInput, now: number): Promise<EvaluateRouteDecisionResult> {
  const override = evaluatePreHeuristicOverride(input, now);
  if (override) return override;
  const { route, branchState } = input;
  const conv = extractConversationMessages(input.branchEntries, input.messages);
  const latestUser = [...conv].reverse().find((m) => m.role === "user");
  const userText = latestUser ? stripSkillBlocksAndNoise(extractRawText(latestUser.content)) : "";
  const strong = findContextPrimarySignal(input, latestUser) ?? findPromptTextPrimarySignal(route, userText) ?? findPriorAssistantFault(conv, latestUser);
  if (strong) return buildUserTierResult(route, "primary", "heuristic", strong, branchState, now);
  const classified = await tryClassifierDecision(input);
  if ("tier" in classified) return buildUserTierResult(route, classified.tier, "classifier", classified.reason, branchState, now);
  const simple = isSimpleReadonlyPrompt(userText);
  const baseDetail = simple ? "simple read-only query" : "conservative default to primary";
  const reason = classified.fallbackNote ? `${baseDetail}; ${classified.fallbackNote}` : baseDetail;
  return buildUserTierResult(route, simple ? "economy" : "primary", "heuristic", reason, branchState, now);
}

export async function evaluateRouteDecision(input: EvaluateRouteDecisionInput): Promise<EvaluateRouteDecisionResult> {
  const now = input.now ?? Date.now();
  if (input.reason === "direct") {
    const directTier: "economy" | "primary" = !input.noEconomy && input.route.economy ? "economy" : "primary";
    const cfg = tierConfigFor(input.route, directTier);
    return {
      tier: directTier,
      modelRef: cfg.model,
      thinkingLevel: defaultTierEffort(cfg),
      source: "direct",
      reasonText: `direct request routed to ${directTier}`,
      nextState: undefined,
    };
  }
  if (input.reason === "continuation") return evaluateContinuationDecision(input, now);
  if (input.reason === "retry") return evaluateRetryDecision(input, now);
  const userDecision = await evaluateUserDecision(input, now);
  return applyCooldownRedirect(userDecision, input.route, input.healthTracker, input.branchState, now);
}
