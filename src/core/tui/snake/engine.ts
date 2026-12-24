export type SnakeDirection = "up" | "down" | "left" | "right";
export type SnakeStatus = "ready" | "running" | "paused" | "gameover" | "won";

export interface SnakePoint {
  readonly x: number;
  readonly y: number;
}

export interface SnakeEngineOptions {
  readonly width?: number;
  readonly height?: number;
  readonly bestScore?: number;
  readonly rng?: () => number;
}

const DEFAULT_BOARD_WIDTH = 24;
const DEFAULT_BOARD_HEIGHT = 12;
const MIN_BOARD_WIDTH = 10;
const MIN_BOARD_HEIGHT = 6;
const BASE_TICK_MS = 150;
const MIN_TICK_MS = 75;
const MAX_QUEUED_TURNS = 2;

const DIR_DELTAS: Readonly<Record<SnakeDirection, SnakePoint>> = {
  up: { x: 0, y: -1 },
  down: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
  right: { x: 1, y: 0 },
};

const OPPOSITE_DIR: Readonly<Record<SnakeDirection, SnakeDirection>> = {
  up: "down",
  down: "up",
  left: "right",
  right: "left",
};

function pointKey(p: SnakePoint): string {
  return `${p.x},${p.y}`;
}

export function isOppositeDirection(a: SnakeDirection, b: SnakeDirection): boolean {
  return OPPOSITE_DIR[a] === b;
}

export class SnakeGameEngine {
  readonly width: number;
  readonly height: number;
  private readonly rng: () => number;
  private body: SnakePoint[] = [];
  private direction: SnakeDirection = "right";
  private turnQueue: SnakeDirection[] = [];
  private food: SnakePoint | null = null;
  private score = 0;
  private bestScore: number;
  private status: SnakeStatus = "ready";

  constructor(options: SnakeEngineOptions = {}) {
    this.width = Math.max(MIN_BOARD_WIDTH, Math.floor(options.width ?? DEFAULT_BOARD_WIDTH));
    this.height = Math.max(MIN_BOARD_HEIGHT, Math.floor(options.height ?? DEFAULT_BOARD_HEIGHT));
    this.bestScore = Math.max(0, Math.floor(options.bestScore ?? 0));
    this.rng = options.rng ?? Math.random;
    this.reset(false);
  }

  reset(autoStart = true): void {
    const midY = Math.floor(this.height / 2);
    const headX = Math.max(2, Math.floor(this.width / 2));
    this.body = [
      { x: headX, y: midY },
      { x: headX - 1, y: midY },
      { x: headX - 2, y: midY },
    ];
    this.direction = "right";
    this.turnQueue = [];
    this.score = 0;
    this.status = autoStart ? "running" : "ready";
    this.food = this.spawnFood();
  }

  getBody(): readonly SnakePoint[] {
    return this.body;
  }

  getFood(): SnakePoint | null {
    return this.food;
  }

  getDirection(): SnakeDirection {
    return this.direction;
  }

  getScore(): number {
    return this.score;
  }

  getBestScore(): number {
    return this.bestScore;
  }

  getStatus(): SnakeStatus {
    return this.status;
  }

  getTickIntervalMs(): number {
    return Math.max(MIN_TICK_MS, BASE_TICK_MS - this.score * 3);
  }

  getSpeedLevel(): number {
    return 1 + Math.floor(this.score / 5);
  }

  togglePause(): void {
    if (this.status === "ready") {
      this.status = "running";
      return;
    }
    if (this.status === "running") {
      this.status = "paused";
      return;
    }
    if (this.status === "paused") {
      this.status = "running";
    }
  }

  queueDirection(next: SnakeDirection): boolean {
    if (this.status === "gameover" || this.status === "won") return false;
    if (this.status === "ready" || this.status === "paused") {
      if (isOppositeDirection(this.direction, next)) return false;
      this.status = "running";
    }
    const lastPlanned = this.turnQueue.length > 0 ? this.turnQueue[this.turnQueue.length - 1]! : this.direction;
    if (next === lastPlanned || isOppositeDirection(lastPlanned, next)) return false;
    if (this.turnQueue.length >= MAX_QUEUED_TURNS) return false;
    this.turnQueue.push(next);
    return true;
  }

  private isOutOfBounds(p: SnakePoint): boolean {
    return p.x < 0 || p.x >= this.width || p.y < 0 || p.y >= this.height;
  }

  private hitsBody(p: SnakePoint, willEat: boolean): boolean {
    const limit = willEat ? this.body.length : this.body.length - 1;
    for (let i = 0; i < limit; i += 1) {
      const seg = this.body[i]!;
      if (seg.x === p.x && seg.y === p.y) return true;
    }
    return false;
  }

  step(): { readonly ateFood: boolean; readonly newBest: boolean; readonly ended: boolean } {
    if (this.status !== "running") {
      return { ateFood: false, newBest: false, ended: false };
    }
    const nextDir = this.turnQueue.shift();
    if (nextDir && !isOppositeDirection(this.direction, nextDir)) {
      this.direction = nextDir;
    }
    const head = this.body[0]!;
    const delta = DIR_DELTAS[this.direction];
    const nextHead: SnakePoint = { x: head.x + delta.x, y: head.y + delta.y };
    const willEat = this.food !== null && nextHead.x === this.food.x && nextHead.y === this.food.y;

    if (this.isOutOfBounds(nextHead) || this.hitsBody(nextHead, willEat)) {
      this.status = "gameover";
      return { ateFood: false, newBest: false, ended: true };
    }

    this.body.unshift(nextHead);
    if (!willEat) {
      this.body.pop();
      return { ateFood: false, newBest: false, ended: false };
    }

    this.score += 1;
    const newBest = this.score > this.bestScore;
    if (newBest) this.bestScore = this.score;
    this.food = this.spawnFood();
    const won = this.food === null;
    if (won) this.status = "won";
    return { ateFood: true, newBest, ended: won };
  }

  private spawnFood(): SnakePoint | null {
    const occupied = new Set(this.body.map(pointKey));
    const free: SnakePoint[] = [];
    for (let y = 0; y < this.height; y += 1) {
      for (let x = 0; x < this.width; x += 1) {
        if (!occupied.has(`${x},${y}`)) free.push({ x, y });
      }
    }
    if (free.length === 0) return null;
    const raw = this.rng();
    const clamped = Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : 0;
    return free[Math.floor(clamped * free.length)] ?? free[0] ?? null;
  }
}
