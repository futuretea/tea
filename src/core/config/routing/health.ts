import type { SubagentEffort } from "../../config-schema.js";
import { redactHighConfidenceSecrets } from "../../guard/secret-redact.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import type { RouteDefinitionConfig, RouteTierName } from "./config.js";

export type RouteFailureKind =
  | "context_overflow"
  | "rate_limit"
  | "service_unavailable"
  | "transient_network"
  | "auth_or_permanent"
  | "unknown";

export type RouteModelHealthStatus = "healthy" | "degraded" | "cooling";

export interface RouteFailureInfo {
  readonly stopReason?: string;
  readonly errorMessage?: string;
}

export interface RouteModelHealthSnapshot {
  readonly modelRef: string;
  readonly status: RouteModelHealthStatus;
  readonly kind?: RouteFailureKind;
  readonly consecutiveFailures: number;
  readonly cooldownUntilMs?: number;
  readonly remainingCooldownMs: number;
  readonly retryAfterRespected?: boolean;
  readonly lastError?: string;
}

export interface RouteFailureAssessment {
  readonly kind: RouteFailureKind;
  readonly action: "stay" | "failover";
  readonly cooldownMs: number;
  readonly cooldownUntilMs?: number;
  readonly retryAfterMs?: number;
  readonly reason: string;
}

export const MIN_ROUTE_COOLDOWN_MS = 1_000;
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30_000;
export const DEFAULT_SERVICE_UNAVAILABLE_COOLDOWN_MS = 20_000;
export const DEFAULT_TRANSIENT_REPEAT_COOLDOWN_MS = 10_000;
export const DEFAULT_AUTH_FAILURE_COOLDOWN_MS = 60_000;
export const MAX_ROUTE_COOLDOWN_MS = 5 * 60_000;
export const TRANSIENT_NETWORK_WINDOW_MS = 30_000;
export const TRANSIENT_SAME_MODEL_RETRIES = 1;
const MAX_TRACKED_MODELS = 128;

const CONTEXT_OVERFLOW_RE =
  /context[_\s-]?length[_\s-]?exceeded|maximum\s+context\s+length|prompt\s+is\s+too\s+long|input\s+is\s+too\s+long|too\s+many\s+(?:input\s+)?tokens|exceeds?\s+the\s+(?:maximum|context|token)|request\s+(?:body\s+)?too\s+large|context\s+window|token\s+limit\s+exceeded|max_tokens.*exceed/i;

const RATE_LIMIT_STRONG_RE =
  /\b429\b|rate[_\s-]?limit|too\s+many\s+requests|(?:requests?|tokens?)\s+per\s+min|\b(?:tpm|rpm)\b|throttl(?:ed|ing)|quota[_\s-]?exceeded|insufficient[_\s-]?quota|resource[_\s-]?exhausted/i;

const SERVICE_UNAVAILABLE_RE =
  /(?:^|[\s:(\[])(?:http\s+)?(?:status\s*[:=]?\s*)?(?:500|502|503|504|529)(?!\s*(?:ms|s\b|sec|secs|seconds?|m\b|min|kb|mb|gb|bytes?|tokens?|chars?))\b|service\s+unavailable|overloaded|bad\s+gateway|gateway\s+timeout|internal\s+server\s+error|server[_\s-]?error|model[_\s-]?capacity|temporarily\s+unavailable|upstream\s+(?:error|unavailable)/i;

const AUTH_OR_PERMANENT_RE =
  /\b(?:401|403|404)\b|invalid[_\s-]?api[_\s-]?key|unauthorized|forbidden|authentication\s+failed|permission\s+denied|model[_\s-]?not[_\s-]?found|does\s+not\s+exist/i;

const TRANSIENT_NETWORK_RE =
  /\b(?:econnreset|etimedout|epipe|econnrefused|eai_again|enotfound|terminated)\b|socket\s+hang\s+up|fetch\s+failed|network\s+error|connection\s+(?:reset|closed|dropped|refused|aborted|lost)|stream\s+(?:closed|interrupted|reset|aborted)|premature\s+close|timed?\s+out/i;

const RETRY_AFTER_MS_RE = /\bretry-after-ms\s*[:=]\s*(\d+(?:\.\d+)?)/gi;
const RETRY_AFTER_NUM_RE = /\bretry-after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?|m|min|mins|minutes?)?\b/gi;
const RETRY_AFTER_HTTP_DATE_RE =
  /\bretry-after\s*[:=]\s*([A-Z][a-z]{2},\s+\d{1,2}\s+[A-Z][a-z]{2}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT)\b/gi;
const RATELIMIT_RESET_AFTER_RE =
  /\bx-ratelimit-reset-after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|m|min)?\b/gi;
const BODY_RETRY_IN_RE =
  /\b(?:retry|try\s+again|wait|reset)\s+(?:after|in)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?)\b/gi;
const BODY_RETRY_DELAY_RE =
  /\b(?:retryDelay|quotaResetDelay)["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)\s*(ms|s|m)\b/gi;

function sanitizeErrorPreview(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const redacted = redactHighConfidenceSecrets(raw).text;
  const clean = sanitizeTerminalInlineText(redacted);
  return clean ? clean.slice(0, 140) : undefined;
}

function unitToMs(value: number, rawUnit: string | undefined, defaultUnit: "s" | "ms" = "s"): number {
  const unit = (rawUnit ?? defaultUnit).toLowerCase();
  if (unit.startsWith("ms") || unit.startsWith("millisecond")) return Math.ceil(value);
  if (unit.startsWith("m")) return Math.ceil(value * 60_000);
  return Math.ceil(value * 1_000);
}

function collectRegexDelayHints(
  text: string,
  regex: RegExp,
  defaultUnit: "s" | "ms",
  out: number[],
): void {
  regex.lastIndex = 0;
  for (const match of text.matchAll(regex)) {
    const num = Number(match[1]);
    if (!Number.isFinite(num) || num < 0) continue;
    out.push(unitToMs(num, match[2], defaultUnit));
  }
}

/**
 * Parses Retry-After and provider reset delay hints from an error message.
 * Uses longest-wins merging across multiple hints, preserves explicit 0, and caps at `maxMs`.
 */
export function parseRetryAfterMs(
  errorMessage: string | undefined,
  nowMs = Date.now(),
  maxMs = MAX_ROUTE_COOLDOWN_MS,
): number | undefined {
  if (!errorMessage) return undefined;
  const candidates: number[] = [];
  collectRegexDelayHints(errorMessage, RETRY_AFTER_MS_RE, "ms", candidates);
  collectRegexDelayHints(errorMessage, RETRY_AFTER_NUM_RE, "s", candidates);
  collectRegexDelayHints(errorMessage, RATELIMIT_RESET_AFTER_RE, "s", candidates);
  collectRegexDelayHints(errorMessage, BODY_RETRY_IN_RE, "s", candidates);
  collectRegexDelayHints(errorMessage, BODY_RETRY_DELAY_RE, "s", candidates);

  RETRY_AFTER_HTTP_DATE_RE.lastIndex = 0;
  for (const match of errorMessage.matchAll(RETRY_AFTER_HTTP_DATE_RE)) {
    const parsed = Date.parse(match[1] ?? "");
    if (Number.isFinite(parsed)) {
      candidates.push(Math.max(0, parsed - nowMs));
    }
  }

  if (candidates.length === 0) return undefined;
  const longest = Math.max(...candidates);
  return Math.min(maxMs, Math.max(0, Math.ceil(longest)));
}

/** Classifies a failed model response to choose a failure-specific recovery strategy. */
export function classifyRouteFailure(failed: RouteFailureInfo | undefined): RouteFailureKind {
  const msg = failed?.errorMessage?.trim();
  if (!msg) return "unknown";
  if (RATE_LIMIT_STRONG_RE.test(msg)) return "rate_limit";
  if (CONTEXT_OVERFLOW_RE.test(msg)) return "context_overflow";
  if (SERVICE_UNAVAILABLE_RE.test(msg)) return "service_unavailable";
  if (AUTH_OR_PERMANENT_RE.test(msg)) return "auth_or_permanent";
  if (TRANSIENT_NETWORK_RE.test(msg)) return "transient_network";
  return "unknown";
}

function computeBoundedCooldownMs(
  baseMs: number,
  consecutiveFailures: number,
  retryAfterMs: number | undefined,
  maxMs: number,
): number {
  if (retryAfterMs !== undefined) {
    if (retryAfterMs <= 0) return 0;
    return Math.min(maxMs, Math.max(MIN_ROUTE_COOLDOWN_MS, retryAfterMs));
  }
  const exp = Math.min(4, Math.max(0, consecutiveFailures - 1));
  return Math.min(maxMs, Math.max(MIN_ROUTE_COOLDOWN_MS, baseMs * Math.pow(2, exp)));
}

/** Stateless fallback classification when no stateful RouteModelHealthTracker is attached. */
export function assessStatelessRouteFailure(
  failed: RouteFailureInfo | undefined,
  nowMs = Date.now(),
): RouteFailureAssessment {
  const kind = classifyRouteFailure(failed);
  if (kind === "context_overflow") {
    return { kind, action: "stay", cooldownMs: 0, reason: "context overflow; keeping model for post-compaction retry" };
  }
  if (kind === "transient_network") {
    return { kind, action: "stay", cooldownMs: 0, reason: "transient network error; retrying same model once" };
  }
  const retryAfterMs = parseRetryAfterMs(failed?.errorMessage, nowMs);
  const baseMs =
    kind === "rate_limit"
      ? DEFAULT_RATE_LIMIT_COOLDOWN_MS
      : kind === "service_unavailable"
        ? DEFAULT_SERVICE_UNAVAILABLE_COOLDOWN_MS
        : kind === "auth_or_permanent"
          ? DEFAULT_AUTH_FAILURE_COOLDOWN_MS
          : 0;
  const cooldownMs = baseMs > 0 ? computeBoundedCooldownMs(baseMs, 1, retryAfterMs, MAX_ROUTE_COOLDOWN_MS) : 0;
  return {
    kind,
    action: "failover",
    cooldownMs,
    ...(cooldownMs > 0 ? { cooldownUntilMs: nowMs + cooldownMs } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    reason: cooldownMs > 0 ? `${kind} (${Math.ceil(cooldownMs / 1_000)}s cooldown)` : `${kind} failure`,
  };
}

interface InternalModelHealthRecord {
  canonicalRef: string;
  kind: RouteFailureKind;
  consecutiveFailures: number;
  transientCount: number;
  lastTransientAtMs: number;
  cooldownUntilMs?: number;
  retryAfterRespected: boolean;
  lastError?: string;
}

function normalizeHealthModelKey(modelRef: string): string {
  return modelRef.trim().toLowerCase();
}

export interface RouteModelHealthTrackerOptions {
  readonly maxCooldownMs?: number;
  readonly transientSameModelRetries?: number;
  readonly transientWindowMs?: number;
}

/**
 * Tracks per-model health and bounded failure cooldowns for smart routing.
 * Cooldowns expire automatically on read so primary models recover without manual intervention.
 */
export class RouteModelHealthTracker {
  private readonly records = new Map<string, InternalModelHealthRecord>();
  private readonly maxCooldownMs: number;
  private readonly transientSameModelRetries: number;
  private readonly transientWindowMs: number;

  constructor(options: RouteModelHealthTrackerOptions = {}) {
    this.maxCooldownMs = Math.max(MIN_ROUTE_COOLDOWN_MS, options.maxCooldownMs ?? MAX_ROUTE_COOLDOWN_MS);
    this.transientSameModelRetries = Math.max(0, options.transientSameModelRetries ?? TRANSIENT_SAME_MODEL_RETRIES);
    this.transientWindowMs = Math.max(1_000, options.transientWindowMs ?? TRANSIENT_NETWORK_WINDOW_MS);
  }

  private resolveLookupKey(modelRef: string): string {
    const key = normalizeHealthModelKey(modelRef);
    if (!key || this.records.has(key) || key.includes("/")) return key;
    const suffix = `/${key}`;
    let matchedKey: string | undefined;
    for (const existingKey of this.records.keys()) {
      if (!existingKey.endsWith(suffix)) continue;
      if (matchedKey !== undefined) return key; // Ambiguous across multiple tracked providers
      matchedKey = existingKey;
    }
    return matchedKey ?? key;
  }

  private pruneExpiredRecord(modelKey: string, nowMs: number): InternalModelHealthRecord | undefined {
    const rec = this.records.get(modelKey);
    if (!rec) return undefined;
    const coolingActive = rec.cooldownUntilMs !== undefined && rec.cooldownUntilMs > nowMs;
    const transientActive = rec.transientCount > 0 && nowMs - rec.lastTransientAtMs < this.transientWindowMs;
    if (!coolingActive && !transientActive) {
      this.records.delete(modelKey);
      return undefined;
    }
    if (!coolingActive) rec.cooldownUntilMs = undefined;
    if (!transientActive) rec.transientCount = 0;
    return rec;
  }

  private saveRecord(modelKey: string, rec: InternalModelHealthRecord): void {
    this.records.delete(modelKey);
    this.records.set(modelKey, rec);
    if (this.records.size > MAX_TRACKED_MODELS) {
      const oldest = this.records.keys().next().value;
      if (oldest !== undefined) this.records.delete(oldest);
    }
  }

  private recordTransientFailure(
    modelKey: string,
    canonicalRef: string,
    prev: InternalModelHealthRecord | undefined,
    lastError: string | undefined,
    nowMs: number,
  ): RouteFailureAssessment {
    const withinWindow = prev !== undefined && nowMs - prev.lastTransientAtMs < this.transientWindowMs;
    const transientCount = withinWindow ? prev.transientCount + 1 : 1;
    if (transientCount <= this.transientSameModelRetries) {
      this.saveRecord(modelKey, {
        canonicalRef,
        kind: "transient_network",
        consecutiveFailures: prev?.consecutiveFailures ?? 0,
        transientCount,
        lastTransientAtMs: nowMs,
        retryAfterRespected: false,
        ...(lastError ? { lastError } : {}),
      });
      return {
        kind: "transient_network",
        action: "stay",
        cooldownMs: 0,
        reason: `transient network error; retrying same model (${transientCount}/${this.transientSameModelRetries})`,
      };
    }
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const cooldownMs = computeBoundedCooldownMs(
      DEFAULT_TRANSIENT_REPEAT_COOLDOWN_MS,
      consecutiveFailures,
      undefined,
      this.maxCooldownMs,
    );
    const cooldownUntilMs = nowMs + cooldownMs;
    this.saveRecord(modelKey, {
      canonicalRef,
      kind: "transient_network",
      consecutiveFailures,
      transientCount,
      lastTransientAtMs: nowMs,
      cooldownUntilMs,
      retryAfterRespected: false,
      ...(lastError ? { lastError } : {}),
    });
    return {
      kind: "transient_network",
      action: "failover",
      cooldownMs,
      cooldownUntilMs,
      reason: `repeated transient network error (${Math.ceil(cooldownMs / 1_000)}s cooldown)`,
    };
  }

  recordFailure(modelRef: string, failed: RouteFailureInfo | undefined, nowMs = Date.now()): RouteFailureAssessment {
    const kind = classifyRouteFailure(failed);
    if (kind === "context_overflow") {
      return {
        kind,
        action: "stay",
        cooldownMs: 0,
        reason: "context overflow; keeping model for post-compaction retry",
      };
    }

    const canonicalRef = modelRef.trim();
    const modelKey = this.resolveLookupKey(canonicalRef);
    const prev = this.pruneExpiredRecord(modelKey, nowMs);
    const effectiveCanonical = prev?.canonicalRef ?? canonicalRef;
    const lastError = sanitizeErrorPreview(failed?.errorMessage);
    if (kind === "transient_network") {
      return this.recordTransientFailure(modelKey, effectiveCanonical, prev, lastError, nowMs);
    }

    if (kind === "unknown") {
      return { kind, action: "failover", cooldownMs: 0, reason: "retry escalated after unspecified error" };
    }

    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const retryAfterMs = parseRetryAfterMs(failed?.errorMessage, nowMs, this.maxCooldownMs);
    const baseMs =
      kind === "rate_limit"
        ? DEFAULT_RATE_LIMIT_COOLDOWN_MS
        : kind === "service_unavailable"
          ? DEFAULT_SERVICE_UNAVAILABLE_COOLDOWN_MS
          : DEFAULT_AUTH_FAILURE_COOLDOWN_MS;
    const cooldownMs = computeBoundedCooldownMs(baseMs, consecutiveFailures, retryAfterMs, this.maxCooldownMs);
    const cooldownUntilMs = cooldownMs > 0 ? nowMs + cooldownMs : undefined;

    if (cooldownUntilMs !== undefined) {
      this.saveRecord(modelKey, {
        canonicalRef: effectiveCanonical,
        kind,
        consecutiveFailures,
        transientCount: 0,
        lastTransientAtMs: 0,
        cooldownUntilMs,
        retryAfterRespected: retryAfterMs !== undefined,
        ...(lastError ? { lastError } : {}),
      });
    } else {
      this.records.delete(modelKey);
    }

    const suffix = retryAfterMs !== undefined ? `Retry-After ${Math.ceil(cooldownMs / 1_000)}s` : `${Math.ceil(cooldownMs / 1_000)}s cooldown`;
    return {
      kind,
      action: "failover",
      cooldownMs,
      ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      reason: cooldownMs > 0 ? `${kind} (${suffix})` : `${kind} (Retry-After 0s)`,
    };
  }

  recordSuccess(modelRef: string): void {
    const key = normalizeHealthModelKey(modelRef);
    if (!key) return;
    this.records.delete(key);
    const resolvedKey = this.resolveLookupKey(modelRef);
    if (resolvedKey !== key) this.records.delete(resolvedKey);
    const slashIdx = key.indexOf("/");
    if (slashIdx > 0 && slashIdx < key.length - 1) {
      this.records.delete(key.slice(slashIdx + 1));
    }
  }

  getStatus(modelRef: string, nowMs = Date.now()): RouteModelHealthSnapshot {
    const key = this.resolveLookupKey(modelRef);
    const rec = this.pruneExpiredRecord(key, nowMs);
    if (!rec) {
      return { modelRef, status: "healthy", consecutiveFailures: 0, remainingCooldownMs: 0 };
    }
    if (rec.cooldownUntilMs !== undefined && rec.cooldownUntilMs > nowMs) {
      return {
        modelRef: rec.canonicalRef,
        status: "cooling",
        kind: rec.kind,
        consecutiveFailures: rec.consecutiveFailures,
        cooldownUntilMs: rec.cooldownUntilMs,
        remainingCooldownMs: Math.max(0, rec.cooldownUntilMs - nowMs),
        retryAfterRespected: rec.retryAfterRespected,
        ...(rec.lastError ? { lastError: rec.lastError } : {}),
      };
    }
    return {
      modelRef: rec.canonicalRef,
      status: "degraded",
      kind: rec.kind,
      consecutiveFailures: rec.consecutiveFailures,
      remainingCooldownMs: 0,
      ...(rec.lastError ? { lastError: rec.lastError } : {}),
    };
  }

  isCooling(modelRef: string, nowMs = Date.now()): boolean {
    return this.getStatus(modelRef, nowMs).status === "cooling";
  }

  listCooling(nowMs = Date.now()): RouteModelHealthSnapshot[] {
    const out: RouteModelHealthSnapshot[] = [];
    for (const modelRef of [...this.records.keys()]) {
      const snap = this.getStatus(modelRef, nowMs);
      if (snap.status === "cooling") out.push(snap);
    }
    return out;
  }

  clear(): void {
    this.records.clear();
  }
}

export interface RouteCandidateTarget {
  readonly tier: RouteTierName;
  readonly fallbackIndex?: number;
  readonly modelRef: string;
  readonly thinkingLevel: SubagentEffort;
}

export function formatRouteTierLabel(tier: RouteTierName, fallbackIndex?: number): string {
  return tier === "fallback" ? `fallback[${fallbackIndex ?? 0}]` : tier;
}

export function buildOrderedCandidatesAfter(
  route: RouteDefinitionConfig,
  tier: RouteTierName,
  fallbackIndex: number | undefined,
): RouteCandidateTarget[] {
  const priEffort = route.primary.effort ?? "off";
  const fallbacks: RouteCandidateTarget[] = route.fallback.map((modelRef, idx) => ({
    tier: "fallback",
    fallbackIndex: idx,
    modelRef,
    thinkingLevel: priEffort,
  }));
  if (tier === "economy") {
    return [{ tier: "primary", modelRef: route.primary.model, thinkingLevel: priEffort }, ...fallbacks];
  }
  if (tier === "primary") return fallbacks;
  const start = (fallbackIndex ?? 0) + 1;
  return start < fallbacks.length ? fallbacks.slice(start) : [];
}

export function selectHealthAwareCandidate(
  candidates: readonly RouteCandidateTarget[],
  healthTracker: RouteModelHealthTracker | undefined,
  now: number,
): { readonly target: RouteCandidateTarget; readonly skippedCooling: boolean } | undefined {
  if (candidates.length === 0) return undefined;
  if (!healthTracker) return { target: candidates[0]!, skippedCooling: false };
  let skippedCooling = false;
  for (const cand of candidates) {
    if (!healthTracker.isCooling(cand.modelRef, now)) return { target: cand, skippedCooling };
    skippedCooling = true;
  }
  let earliest = candidates[0]!;
  let earliestUntil = healthTracker.getStatus(earliest.modelRef, now).cooldownUntilMs ?? Number.POSITIVE_INFINITY;
  for (let i = 1; i < candidates.length; i += 1) {
    const cand = candidates[i]!;
    const until = healthTracker.getStatus(cand.modelRef, now).cooldownUntilMs ?? Number.POSITIVE_INFINITY;
    if (until < earliestUntil) {
      earliest = cand;
      earliestUntil = until;
    }
  }
  return { target: earliest, skippedCooling };
}

/**
 * Redirects an unwrapped virtual route target away from a cooling model toward
 * the first healthy candidate in route order (or earliest-expiring if all cool).
 */
export function selectHealthAwareUnwrappedTarget<TModel extends { readonly provider: string; readonly id: string }>(args: {
  readonly route: RouteDefinitionConfig;
  readonly preferredTier: "economy" | "primary";
  readonly preferredModel: TModel;
  readonly preferredThinkingLevel?: SubagentEffort;
  readonly healthTracker: RouteModelHealthTracker | undefined;
  readonly resolvePhysical: (
    modelRef: string,
    label: string,
  ) => { readonly ok: true; readonly model: TModel } | { readonly ok: false; readonly error: string };
  readonly now?: number;
}): { readonly model: TModel; readonly thinkingLevel?: SubagentEffort; readonly tier: RouteTierName } | undefined {
  const { route, preferredTier, preferredModel, preferredThinkingLevel, healthTracker, resolvePhysical } = args;
  if (!healthTracker) return undefined;
  const nowMs = args.now ?? Date.now();
  const preferredRef = `${preferredModel.provider}/${preferredModel.id}`;
  if (!healthTracker.isCooling(preferredRef, nowMs)) return undefined;

  const alternatives = buildOrderedCandidatesAfter(route, preferredTier, undefined);
  const resolvedAlts: Array<{ readonly cand: RouteCandidateTarget; readonly model: TModel }> = [];
  for (const cand of alternatives) {
    const res = resolvePhysical(cand.modelRef, `Route "${route.id}" ${formatRouteTierLabel(cand.tier, cand.fallbackIndex)}`);
    if (res.ok) {
      resolvedAlts.push({
        cand: { ...cand, modelRef: `${res.model.provider}/${res.model.id}` },
        model: res.model,
      });
    }
  }
  if (resolvedAlts.length === 0) return undefined;

  const preferredCand: RouteCandidateTarget = {
    tier: preferredTier,
    modelRef: preferredRef,
    thinkingLevel: preferredThinkingLevel ?? "off",
  };
  const healthyAlt = resolvedAlts.find((item) => !healthTracker.isCooling(item.cand.modelRef, nowMs));
  if (healthyAlt) {
    return { model: healthyAlt.model, thinkingLevel: healthyAlt.cand.thinkingLevel, tier: healthyAlt.cand.tier };
  }
  const picked = selectHealthAwareCandidate([preferredCand, ...resolvedAlts.map((x) => x.cand)], healthTracker, nowMs);
  if (!picked) return undefined;
  const matched = resolvedAlts.find(
    (item) => item.cand.tier === picked.target.tier && item.cand.fallbackIndex === picked.target.fallbackIndex,
  );
  if (!matched) return undefined;
  return { model: matched.model, thinkingLevel: matched.cand.thinkingLevel, tier: matched.cand.tier };
}
