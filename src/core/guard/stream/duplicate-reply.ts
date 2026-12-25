/**
 * Lightweight Unicode (CJK + Latin) character-bigram similarity check used as a
 * cheap loop-breaker for `announced-next-step-ext` so auto-continue stops when the
 * model merely restates its previous reply.
 */

const MIN_COMPARABLE_CHARS = 40;
const STRIP_NOISE_RE = /[\s\p{P}\p{S}]+/gu;

function normalizeForBigrams(text: string): string {
  return text.toLowerCase().replace(STRIP_NOISE_RE, "");
}

function buildCharBigrams(normalized: string): Set<string> {
  const set = new Set<string>();
  for (let i = 0; i < normalized.length - 1; i += 1) {
    set.add(normalized.slice(i, i + 2));
  }
  return set;
}

export function computeReplyOverlapRatio(previousText: string, currentText: string): number {
  const a = normalizeForBigrams(previousText);
  const b = normalizeForBigrams(currentText);
  if (a.length < MIN_COMPARABLE_CHARS || b.length < MIN_COMPARABLE_CHARS) return 0;
  if (a === b) return 1;

  const setA = buildCharBigrams(a);
  const setB = buildCharBigrams(b);
  const minSize = Math.min(setA.size, setB.size);
  if (minSize === 0) return 0;

  let shared = 0;
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const gram of smaller) {
    if (larger.has(gram)) shared += 1;
  }
  return shared / minSize;
}

export function isNearDuplicateReply(
  previousText: string | undefined,
  currentText: string | undefined,
  threshold = 0.7,
): boolean {
  if (!previousText || !currentText) return false;
  return computeReplyOverlapRatio(previousText, currentText) >= threshold;
}
