import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SnakeGameEngine } from "../../src/core/tui/snake/engine.js";
import { readSnakeBestScore, resolveSnakeStatePath, saveSnakeBestScore } from "../../src/core/tui/snake/store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("SnakeGameEngine", () => {
  it("moves forward, buffers valid turns, and ignores opposite directions", () => {
    const engine = new SnakeGameEngine({ width: 12, height: 8, rng: () => 0 });
    expect(engine.getStatus()).toBe("ready");
    const initialHead = engine.getBody()[0]!;

    // Opposite direction (left while facing right) is ignored
    expect(engine.queueDirection("left")).toBe(false);
    expect(engine.getStatus()).toBe("ready");

    // Queue rapid up -> left (2-turn buffer); should start game and turn cleanly without reversing
    expect(engine.queueDirection("up")).toBe(true);
    expect(engine.queueDirection("left")).toBe(true);
    expect(engine.getStatus()).toBe("running");

    engine.step();
    expect(engine.getBody()[0]).toEqual({ x: initialHead.x, y: initialHead.y - 1 });
    engine.step();
    expect(engine.getBody()[0]).toEqual({ x: initialHead.x - 1, y: initialHead.y - 1 });
  });

  it("grows snake, increments score, updates bestScore, and tightens tick interval on eating food", () => {
    const engine = new SnakeGameEngine({ width: 10, height: 6, bestScore: 0, rng: () => 0 });
    engine.togglePause(); // ready -> running
    const baseTick = engine.getTickIntervalMs();

    // Navigate directly onto deterministic food at (0, 0)
    const food = engine.getFood();
    expect(food).toEqual({ x: 0, y: 0 });
    // Head starts at (5, 3). Go up 3 times to (5, 0), then left 5 times to (0, 0).
    engine.queueDirection("up");
    for (let i = 0; i < 3; i += 1) engine.step();
    engine.queueDirection("left");
    let ate = false;
    let newBest = false;
    for (let i = 0; i < 5; i += 1) {
      const res = engine.step();
      if (res.ateFood) {
        ate = true;
        newBest = res.newBest;
      }
    }
    expect(ate).toBe(true);
    expect(newBest).toBe(true);
    expect(engine.getScore()).toBe(1);
    expect(engine.getBestScore()).toBe(1);
    expect(engine.getBody().length).toBe(4);
    expect(engine.getTickIntervalMs()).toBeLessThan(baseTick);
  });

  it("ends game on wall collision", () => {
    const engine = new SnakeGameEngine({ width: 10, height: 6, rng: () => 0 });
    engine.togglePause();
    let ended = false;
    for (let i = 0; i < 10; i += 1) {
      const res = engine.step();
      if (res.ended) {
        ended = true;
        break;
      }
    }
    expect(ended).toBe(true);
    expect(engine.getStatus()).toBe("gameover");
  });

  it("supports pause and resume without advancing while paused", () => {
    const engine = new SnakeGameEngine({ width: 12, height: 8, rng: () => 0 });
    engine.togglePause(); // running
    engine.togglePause(); // paused
    expect(engine.getStatus()).toBe("paused");
    const before = engine.getBody()[0];
    engine.step();
    expect(engine.getBody()[0]).toEqual(before);
    engine.togglePause(); // running
    engine.step();
    expect(engine.getBody()[0]).not.toEqual(before);
  });
});

describe("Snake best score store", () => {
  it("persists monotonic high score atomically and preserves corrupt/symlink targets safely", async () => {
    const teaHome = makeTempDir("tea-snake-store-");
    expect(readSnakeBestScore(teaHome)).toBe(0);

    expect(await saveSnakeBestScore(teaHome, 12)).toBe(12);
    expect(readSnakeBestScore(teaHome)).toBe(12);
    // Lower score must not overwrite higher best score
    expect(await saveSnakeBestScore(teaHome, 5)).toBe(12);
    expect(readSnakeBestScore(teaHome)).toBe(12);

    // Corrupt JSON must be preserved without clobbering
    const statePath = resolveSnakeStatePath(teaHome);
    writeFileSync(statePath, "{broken", "utf8");
    expect(readSnakeBestScore(teaHome)).toBe(0);
    await saveSnakeBestScore(teaHome, 99);
    expect(readFileSync(statePath, "utf8")).toBe("{broken");

    // Symlink target must be refused
    const teaHomeSym = makeTempDir("tea-snake-sym-");
    const victim = join(teaHomeSym, "victim.json");
    writeFileSync(victim, '{"keep":true}\n', "utf8");
    symlinkSync(victim, resolveSnakeStatePath(teaHomeSym));
    await saveSnakeBestScore(teaHomeSym, 50);
    expect(readFileSync(victim, "utf8")).toBe('{"keep":true}\n');
  });
});
