/**
 * Mechanical settlement & grading consistency checks for delegated workflow reviews.
 * Prevents stale or hallucinated `verdict: "pass"` settlements when a bound delegated
 * subagent ended abnormally or when blockers / structured criteria contradict a pass.
 */

export interface DelegatedReviewSettlementInput {
  readonly attemptId: string;
  readonly lastDelegatedStatus?: string;
  readonly outcome: "ok" | "needs_decision" | "failed";
  readonly facts?: Record<string, unknown>;
}

export interface ReviewSettlementCheckResult {
  readonly ok: boolean;
  readonly reason?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateSingleCriterion(
  item: unknown,
  index: number,
  seenIds: Set<string>,
): { ok: true; id: string; effectivePass: boolean } | { ok: false; reason: string } {
  if (!isPlainObject(item)) return { ok: false, reason: `facts.criteria[${index}] must be an object.` };
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) return { ok: false, reason: `facts.criteria[${index}] is missing a non-empty string id.` };
  if (seenIds.has(id)) return { ok: false, reason: `facts.criteria contains duplicate criterion id "${id}".` };
  seenIds.add(id);
  if (typeof item.passed !== "boolean") return { ok: false, reason: `facts.criteria["${id}"].passed must be a boolean.` };

  let effectivePass = item.passed;
  if (item.threshold !== undefined) {
    if (typeof item.threshold !== "number" || !Number.isFinite(item.threshold)) {
      return { ok: false, reason: `facts.criteria["${id}"].threshold must be a finite number.` };
    }
    if (typeof item.score !== "number" || !Number.isFinite(item.score)) {
      return { ok: false, reason: `facts.criteria["${id}"].score must be a finite number when threshold is set.` };
    }
    if (item.score < item.threshold) effectivePass = false;
  }
  return { ok: true, id, effectivePass };
}

function validateStructuredCriteria(
  criteria: unknown,
  verdict: unknown,
): ReviewSettlementCheckResult {
  if (criteria === undefined) return { ok: true };
  if (!Array.isArray(criteria) || criteria.length === 0) {
    return { ok: false, reason: "facts.criteria must be a non-empty array when provided." };
  }
  const seenIds = new Set<string>();
  const failedIds: string[] = [];

  for (let i = 0; i < criteria.length; i += 1) {
    const res = validateSingleCriterion(criteria[i], i, seenIds);
    if (!res.ok) return res;
    if (!res.effectivePass) failedIds.push(res.id);
  }

  if (verdict === "pass" && failedIds.length > 0) {
    return {
      ok: false,
      reason: `Cannot settle verdict="pass" while criteria failed: ${failedIds.join(", ")}.`,
    };
  }
  return { ok: true };
}

export function validateDelegatedReviewSettlement(
  input: DelegatedReviewSettlementInput,
): ReviewSettlementCheckResult {
  const verdict = input.facts?.verdict;
  const blockers = input.facts?.blockers;

  if (
    input.lastDelegatedStatus &&
    input.lastDelegatedStatus !== "completed" &&
    input.outcome === "ok" &&
    verdict === "pass"
  ) {
    return {
      ok: false,
      reason: `Delegated attempt "${input.attemptId}" ended with status "${input.lastDelegatedStatus}" (not "completed") and cannot be settled with outcome="ok" and verdict="pass".`,
    };
  }

  if (verdict === "pass" && typeof blockers === "number" && Number.isFinite(blockers) && blockers > 0) {
    return {
      ok: false,
      reason: `Cannot settle verdict="pass" with blockers=${blockers}. Set verdict="fail" or resolve all blockers first.`,
    };
  }

  return validateStructuredCriteria(input.facts?.criteria, verdict);
}
