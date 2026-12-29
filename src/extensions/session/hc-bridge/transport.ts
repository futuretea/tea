import { createConnection, type Socket } from "node:net";
import {
  type HcBridgeHelloMessage,
  type HcBridgeOutboundMessage,
  MAX_NDJSON_LINE_BYTES,
} from "./types.js";

const DEFAULT_RECONNECT_MIN_MS = 200;
const DEFAULT_RECONNECT_MAX_MS = 10_000;
const DEFAULT_STABLE_CONN_MS = 2_000;
const DEFAULT_MAX_QUEUE_SIZE = 256;

interface QueuedFrame {
  readonly line: string;
  readonly droppable: boolean;
}

export interface HcBridgeTransportOptions {
  readonly socketPath: string;
  readonly reconnectMinMs?: number;
  readonly reconnectMaxMs?: number;
  readonly maxQueueSize?: number;
  readonly onConnect: () => HcBridgeHelloMessage | null;
  readonly onLine: (line: string) => void;
  readonly onDisconnect: () => void;
}

export class HcBridgeTransport {
  private readonly socketPath: string;
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxQueueSize: number;
  private readonly onConnect: () => HcBridgeHelloMessage | null;
  private readonly onLine: (line: string) => void;
  private readonly onDisconnect: () => void;

  private running = false;
  private connected = false;
  private socket: Socket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs: number;

  private waitingDrain = false;
  private readonly outboundQueue: QueuedFrame[] = [];

  private readChunks: Buffer[] = [];
  private readBytes = 0;
  private discardingOversized = false;

  constructor(options: HcBridgeTransportOptions) {
    this.socketPath = options.socketPath;
    this.reconnectMinMs = Math.max(10, options.reconnectMinMs ?? DEFAULT_RECONNECT_MIN_MS);
    this.reconnectMaxMs = Math.max(this.reconnectMinMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.maxQueueSize = Math.max(16, options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE);
    this.onConnect = options.onConnect;
    this.onLine = options.onLine;
    this.onDisconnect = options.onDisconnect;
    this.backoffMs = this.reconnectMinMs;
  }

  isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    this.running = true;
    this.backoffMs = this.reconnectMinMs;
    if (!this.socket && !this.reconnectTimer) {
      this.connectNow();
    }
  }

  stop(): void {
    this.running = false;
    this.clearReconnectTimer();
    this.clearStabilityTimer();
    const active = this.socket;
    this.socket = null;
    this.connected = false;
    this.waitingDrain = false;
    this.outboundQueue.length = 0;
    this.resetReadBuffer();
    if (active && !active.destroyed) {
      active.destroy();
    }
  }

  send(msg: HcBridgeOutboundMessage): boolean {
    if (!this.connected || !this.socket || this.socket.destroyed) return false;
    let line: string;
    try {
      line = `${JSON.stringify(msg)}\n`;
    } catch {
      return false;
    }
    if (Buffer.byteLength(line, "utf8") > MAX_NDJSON_LINE_BYTES) return false;
    const droppable = msg.type === "message_block_update" || msg.type === "tool_event";
    if (!this.waitingDrain && this.outboundQueue.length === 0) {
      try {
        if (!this.socket.write(line)) this.waitingDrain = true;
        return true;
      } catch {
        return false;
      }
    }
    this.enqueueFrame({ line, droppable });
    return true;
  }

  private enqueueFrame(frame: QueuedFrame): void {
    if (this.outboundQueue.length >= this.maxQueueSize) {
      const droppableIdx = this.outboundQueue.findIndex((item) => item.droppable);
      this.outboundQueue.splice(droppableIdx >= 0 ? droppableIdx : 0, 1);
    }
    this.outboundQueue.push(frame);
  }

  private flushQueue(): void {
    if (!this.connected || !this.socket || this.socket.destroyed) {
      this.waitingDrain = false;
      this.outboundQueue.length = 0;
      return;
    }
    this.waitingDrain = false;
    while (this.outboundQueue.length > 0) {
      const next = this.outboundQueue.shift()!;
      try {
        if (!this.socket.write(next.line)) {
          this.waitingDrain = true;
          return;
        }
      } catch {
        this.waitingDrain = false;
        this.outboundQueue.length = 0;
        return;
      }
    }
  }

  private clearReconnectTimer(): void {
    if (!this.reconnectTimer) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private clearStabilityTimer(): void {
    if (!this.stabilityTimer) return;
    clearTimeout(this.stabilityTimer);
    this.stabilityTimer = null;
  }

  private armStabilityTimer(socket: Socket): void {
    this.clearStabilityTimer();
    const stableMs = Math.min(DEFAULT_STABLE_CONN_MS, this.reconnectMaxMs);
    const timer = setTimeout(() => {
      this.stabilityTimer = null;
      if (socket === this.socket && this.connected && this.running) {
        this.backoffMs = this.reconnectMinMs;
      }
    }, stableMs);
    timer.unref?.();
    this.stabilityTimer = timer;
  }

  private resetReadBuffer(): void {
    this.readChunks = [];
    this.readBytes = 0;
    this.discardingOversized = false;
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.reconnectMaxMs);
    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.running && !this.socket) this.connectNow();
    }, delay);
    timer.unref?.();
    this.reconnectTimer = timer;
  }

  private connectNow(): void {
    if (!this.running || this.socket) return;
    let socket: Socket;
    try {
      socket = createConnection(this.socketPath);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.on("error", () => this.handleSocketGone(socket));
    socket.on("close", () => this.handleSocketGone(socket));
    socket.on("drain", () => {
      if (socket === this.socket) this.flushQueue();
    });
    socket.on("connect", () => this.handleSocketConnect(socket));
    socket.on("data", (chunk: Buffer) => {
      if (socket === this.socket) this.handleData(chunk);
    });
  }

  private handleSocketConnect(socket: Socket): void {
    if (socket !== this.socket || !this.running) {
      socket.destroy();
      return;
    }
    this.outboundQueue.length = 0;
    this.waitingDrain = false;
    this.resetReadBuffer();

    const hello = this.onConnect();
    if (!hello || socket !== this.socket || !this.running) {
      socket.destroy();
      return;
    }
    try {
      const helloLine = `${JSON.stringify(hello)}\n`;
      if (Buffer.byteLength(helloLine, "utf8") > MAX_NDJSON_LINE_BYTES) {
        socket.destroy();
        return;
      }
      if (!socket.write(helloLine)) this.waitingDrain = true;
      this.connected = true;
      this.armStabilityTimer(socket);
    } catch {
      socket.destroy();
    }
  }

  private handleSocketGone(socket: Socket): void {
    if (socket !== this.socket) return;
    this.clearStabilityTimer();
    const wasConnected = this.connected;
    this.socket = null;
    this.connected = false;
    this.waitingDrain = false;
    this.outboundQueue.length = 0;
    this.resetReadBuffer();
    if (!socket.destroyed) socket.destroy();
    if (wasConnected) {
      try {
        this.onDisconnect();
      } catch (err) {
        void err;
      }
    }
    if (this.running) this.scheduleReconnect();
  }

  private handleData(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, offset);
      if (this.discardingOversized) {
        if (nlIdx === -1) return;
        this.discardingOversized = false;
        offset = nlIdx + 1;
        continue;
      }
      if (nlIdx === -1) {
        const tail = offset === 0 ? chunk : chunk.subarray(offset);
        if (this.readBytes + tail.length > MAX_NDJSON_LINE_BYTES) {
          this.readChunks = [];
          this.readBytes = 0;
          this.discardingOversized = true;
        } else {
          this.readChunks.push(tail);
          this.readBytes += tail.length;
        }
        return;
      }
      const seg = chunk.subarray(offset, nlIdx);
      offset = nlIdx + 1;
      if (this.readBytes + seg.length > MAX_NDJSON_LINE_BYTES) {
        this.readChunks = [];
        this.readBytes = 0;
        continue;
      }
      this.readChunks.push(seg);
      const rawLine = Buffer.concat(this.readChunks, this.readBytes + seg.length).toString("utf8");
      this.readChunks = [];
      this.readBytes = 0;
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (!line.trim()) continue;
      try {
        this.onLine(line);
      } catch (err) {
        void err;
      }
    }
  }
}
