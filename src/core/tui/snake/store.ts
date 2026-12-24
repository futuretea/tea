import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { updateJsonObjectFileLocked, validateRegularFileNoSymlink } from "../../fs-atomic.js";

const SNAKE_STATE_FILENAME = "snake-state.json";

export function resolveSnakeStatePath(teaHome: string): string {
  return join(teaHome, SNAKE_STATE_FILENAME);
}

export function readSnakeBestScore(teaHome: string): number {
  const filePath = resolveSnakeStatePath(teaHome);
  if (!existsSync(filePath) || !validateRegularFileNoSymlink(filePath).ok) return 0;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return 0;
    const raw = (parsed as { bestScore?: unknown }).bestScore;
    return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
  } catch {
    return 0;
  }
}

export async function saveSnakeBestScore(teaHome: string, score: number): Promise<number> {
  const candidate = Math.max(0, Math.floor(score));
  const filePath = resolveSnakeStatePath(teaHome);
  const res = await updateJsonObjectFileLocked<number>({
    filePath,
    mutate(current) {
      const prev =
        typeof current.bestScore === "number" && Number.isFinite(current.bestScore) && current.bestScore >= 0
          ? Math.floor(current.bestScore)
          : 0;
      const nextBest = Math.max(prev, candidate);
      if (nextBest === prev && typeof current.bestScore === "number") {
        return { result: nextBest };
      }
      return {
        next: {
          ...current,
          bestScore: nextBest,
          updatedAt: new Date().toISOString(),
        },
        result: nextBest,
      };
    },
  });
  return res.ok ? res.result : candidate;
}
