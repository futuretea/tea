/**
 * Deterministic stream testing utilities:
 * 1. Seeded `mulberry32` PRNG byte/text chunker splitting payloads mid-UTF-8 / mid-frame.
 * 2. Named `HoldRegistry` synchronization barriers (`reached`, `release`, `fail`, `cut`, `assertAllSettled`).
 */

export function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Deterministically splits a UTF-8 buffer into chunks of `1..maxChunkBytes`
 * (intentionally splitting multi-byte UTF-8 sequences and SSE frames).
 */
export function splitBytesDeterministically(
  input: Uint8Array | string,
  seed: number,
  maxChunkBytes = 7,
): Uint8Array[] {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  if (bytes.length === 0) return [];
  const cap = Math.max(1, Math.floor(maxChunkBytes));
  const nextRand = createMulberry32(seed);
  const chunks: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const size = Math.max(1, Math.min(bytes.length - offset, 1 + Math.floor(nextRand() * cap)));
    chunks.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  return chunks;
}

export type HoldResolution =
  | { readonly action: "release" }
  | { readonly action: "fail"; readonly error: Error }
  | { readonly action: "cut" };

export class NamedHold {
  readonly name: string;
  private isReached = false;
  private settled = false;
  private resolveReached: (() => void) | null = null;
  private resolveWait: ((res: HoldResolution) => void) | null = null;
  private readonly reachedPromise: Promise<void>;
  private readonly waitPromise: Promise<HoldResolution>;

  constructor(name: string) {
    this.name = name;
    this.reachedPromise = new Promise<void>((resolve) => {
      this.resolveReached = resolve;
    });
    this.waitPromise = new Promise<HoldResolution>((resolve) => {
      this.resolveWait = resolve;
    });
  }

  async arrive(): Promise<HoldResolution> {
    if (!this.isReached) {
      this.isReached = true;
      this.resolveReached?.();
      this.resolveReached = null;
    }
    return this.waitPromise;
  }

  reached(): Promise<void> {
    return this.reachedPromise;
  }

  release(): void {
    this.settle({ action: "release" });
  }

  fail(error: Error | string): void {
    this.settle({ action: "fail", error: typeof error === "string" ? new Error(error) : error });
  }

  cut(): void {
    this.settle({ action: "cut" });
  }

  get isSettled(): boolean {
    return this.settled;
  }

  private settle(resolution: HoldResolution): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveWait?.(resolution);
    this.resolveWait = null;
  }
}

export class HoldRegistry {
  private readonly holds = new Map<string, NamedHold>();

  hold(name: string): NamedHold {
    let existing = this.holds.get(name);
    if (!existing) {
      existing = new NamedHold(name);
      this.holds.set(name, existing);
    }
    return existing;
  }

  unsettled(): string[] {
    return [...this.holds.values()].filter((h) => !h.isSettled).map((h) => h.name);
  }

  assertAllSettled(): void {
    const stuck = this.unsettled();
    if (stuck.length > 0) {
      throw new Error(`HoldRegistry has unsettled hold(s): ${stuck.join(", ")}`);
    }
  }
}
