import { randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Socket } from "node:net";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import {
  classifyFmHostname,
  classifyFmUrlHost,
  inferAudioExtensionFromContentType,
  isLikelyHlsUrl,
  isLikelyPlaylistContent,
  parsePlaylistUrls,
  validateFmStreamUrl,
} from "./catalog.js";

const MAX_REDIRECTS = 5;
const MAX_PLAYLIST_DEPTH = 2;
const MAX_PLAYLIST_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 8000;
const RELAY_CONNECT_TIMEOUT_MS = 10000;
const USER_AGENT = "futuretea-tea-fm/1.0";

/**
 * Extracts and sanitizes the `StreamTitle` field from an ICY metadata payload.
 */
export function parseIcyMetadataBlock(raw: string): string | null {
  const cleaned = raw.replace(/\0+$/g, "");
  if (!cleaned) return null;
  const match = /StreamTitle='([\s\S]*?)';(?:\s*[A-Za-z0-9_-]+=|\s*$)/i.exec(cleaned)
    ?? /StreamTitle='([^']*)'/i.exec(cleaned);
  if (!match?.[1]) return null;
  const title = sanitizeTerminalInlineText(match[1]);
  return title || null;
}

export interface IcyStripChunkResult {
  readonly audioChunks: readonly Buffer[];
  readonly titles: readonly string[];
}

/**
 * Streaming O(1)-memory parser that strips interleaved ICY metadata frames
 * from Shoutcast/Icecast HTTP audio streams and surfaces StreamTitle updates.
 */
export class IcyStripTransformer {
  private readonly metaint: number;
  private audioRemaining: number;
  private metaRemaining = -1;
  private metaChunks: Buffer[] = [];

  constructor(metaint: number) {
    this.metaint = Math.max(1, Math.floor(metaint));
    this.audioRemaining = this.metaint;
  }

  push(chunk: Buffer): IcyStripChunkResult {
    const audioChunks: Buffer[] = [];
    const titles: string[] = [];
    let offset = 0;

    while (offset < chunk.length) {
      if (this.metaRemaining === -1 && this.audioRemaining > 0) {
        const take = Math.min(this.audioRemaining, chunk.length - offset);
        audioChunks.push(chunk.subarray(offset, offset + take));
        offset += take;
        this.audioRemaining -= take;
      } else if (this.metaRemaining === -1 && this.audioRemaining === 0) {
        const metaLen = (chunk[offset] ?? 0) * 16;
        offset += 1;
        if (metaLen === 0) {
          this.audioRemaining = this.metaint;
        } else {
          this.metaRemaining = metaLen;
          this.metaChunks = [];
        }
      } else {
        const take = Math.min(this.metaRemaining, chunk.length - offset);
        this.metaChunks.push(chunk.subarray(offset, offset + take));
        offset += take;
        this.metaRemaining -= take;
        if (this.metaRemaining === 0) {
          const text = Buffer.concat(this.metaChunks).toString("utf8");
          const title = parseIcyMetadataBlock(text);
          if (title) titles.push(title);
          this.metaChunks = [];
          this.metaRemaining = -1;
          this.audioRemaining = this.metaint;
        }
      }
    }

    return { audioChunks, titles };
  }
}

export type ResolvedStreamTarget =
  | { readonly mode: "direct"; readonly url: string; readonly contentType: string }
  | {
      readonly mode: "relay";
      readonly url: string;
      readonly contentType: string;
      readonly extensionHint: string;
      readonly icyName?: string;
    };

function sanitizeHttpContentType(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.replace(/[\r\n\x00-\x1f\x7f]/g, "").trim();
  return cleaned && /^[\x20-\x7e]+$/.test(cleaned) ? cleaned.slice(0, 128) : fallback;
}

async function verifyPublicDnsResolution(url: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error("Stream request cancelled.");
  const hostname = new URL(url).hostname;
  const hostClass = classifyFmHostname(hostname);
  if (hostClass !== "public") {
    throw new Error("Stream URL points to a blocked local, private, or metadata host.");
  }
  let records: ReadonlyArray<{ readonly address: string }>;
  try {
    records = await dnsLookup(hostname, { all: true });
  } catch {
    return;
  }
  for (const record of records) {
    if (classifyFmHostname(record.address) !== "public") {
      throw new Error("Stream hostname resolved to a private or link-local IP address.");
    }
  }
}

function openHttpGet(
  targetUrl: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Stream request cancelled."));
      return;
    }
    const parsed = new URL(targetUrl);
    const requester = parsed.protocol === "https:" ? httpsRequest : httpRequest;
    const req = requester(
      parsed,
      {
        method: "GET",
        headers: {
          "Icy-MetaData": "1",
          "User-Agent": USER_AGENT,
          Accept: "*/*",
        },
      },
      (res) => {
        cleanup();
        resolve(res);
      },
    );
    const onAbort = () => {
      cleanup();
      req.destroy(new Error("Stream request cancelled."));
      reject(new Error("Stream request cancelled."));
    };
    const cleanup = () => {
      req.setTimeout(0);
      signal?.removeEventListener("abort", onAbort);
    };
    req.setTimeout(timeoutMs, () => {
      cleanup();
      req.destroy(new Error("Stream connection timed out."));
    });
    req.on("error", (err) => {
      cleanup();
      reject(err);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    req.end();
  });
}

async function openFollowingRedirects(
  rawUrl: string,
  timeoutMs: number,
  options?: { readonly signal?: AbortSignal; readonly requirePublic?: boolean },
): Promise<{ readonly url: string; readonly res: IncomingMessage }> {
  let currentUrl = rawUrl;
  const requirePublic = options?.requirePublic ?? classifyFmUrlHost(rawUrl) === "public";

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const check = validateFmStreamUrl(currentUrl, { allowPrivate: !requirePublic });
    if (!check.ok) throw new Error(check.reason);
    if (requirePublic) await verifyPublicDnsResolution(check.url, options?.signal);

    const res = await openHttpGet(check.url, timeoutMs, options?.signal);
    const status = res.statusCode ?? 0;
    const location = typeof res.headers.location === "string" ? res.headers.location : "";
    if (status >= 300 && status < 400 && location) {
      res.destroy();
      currentUrl = new URL(location, check.url).toString();
      continue;
    }
    if (status < 200 || status >= 300) {
      res.destroy();
      throw new Error(`Stream server returned HTTP ${status || "error"}.`);
    }
    return { url: check.url, res };
  }
  throw new Error("Too many stream redirects.");
}

function readBoundedResponse(
  res: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      res.destroy();
      reject(new Error("Stream request cancelled."));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const timer = setTimeout(() => fail(new Error("Playlist download timed out.")), timeoutMs);
    timer.unref?.();
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!res.destroyed) res.destroy();
      reject(err);
    };
    const onAbort = () => fail(new Error("Stream request cancelled."));
    signal?.addEventListener("abort", onAbort, { once: true });

    res.on("data", (chunk: Buffer) => {
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        res.destroy();
        finish();
        return;
      }
      chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
      total += Math.min(chunk.length, remaining);
      if (total >= maxBytes) {
        res.destroy();
        finish();
      }
    });
    res.on("end", finish);
    res.on("close", finish);
    res.on("error", (err) => fail(err));
  });
}

/**
 * Resolves redirects and `.pls`/`.m3u` playlists into a final audio stream target.
 */
export async function resolveStreamTarget(
  rawUrl: string,
  options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number; readonly depth?: number; readonly requirePublic?: boolean },
): Promise<ResolvedStreamTarget> {
  const depth = options?.depth ?? 0;
  const requirePublic = options?.requirePublic ?? classifyFmUrlHost(rawUrl) === "public";
  const check = validateFmStreamUrl(rawUrl, { allowPrivate: !requirePublic });
  if (!check.ok) throw new Error(check.reason);
  if (isLikelyHlsUrl(check.url)) {
    if (requirePublic) await verifyPublicDnsResolution(check.url, options?.signal);
    return { mode: "direct", url: check.url, contentType: "application/vnd.apple.mpegurl" };
  }

  const timeoutMs = options?.timeoutMs ?? PROBE_TIMEOUT_MS;
  const { url, res } = await openFollowingRedirects(check.url, timeoutMs, {
    signal: options?.signal,
    requirePublic,
  });
  const contentType = sanitizeHttpContentType(res.headers["content-type"], "audio/mpeg");
  const icyNameRaw = typeof res.headers["icy-name"] === "string" ? res.headers["icy-name"] : "";
  const icyName = sanitizeTerminalInlineText(icyNameRaw) || undefined;

  if (isLikelyHlsUrl(url, contentType)) {
    res.destroy();
    return { mode: "direct", url, contentType };
  }
  if (isLikelyPlaylistContent(url, contentType) && depth < MAX_PLAYLIST_DEPTH) {
    const body = await readBoundedResponse(res, MAX_PLAYLIST_BYTES, timeoutMs, options?.signal);
    const parsed = parsePlaylistUrls(body, url, { allowPrivate: !requirePublic });
    if (parsed.isHlsManifest) return { mode: "direct", url, contentType };
    const first = parsed.urls[0];
    if (!first) throw new Error("Playlist contained no playable HTTP(S) stream URL.");
    return resolveStreamTarget(first, { ...options, depth: depth + 1, requirePublic });
  }

  res.destroy();
  return {
    mode: "relay",
    url,
    contentType,
    extensionHint: inferAudioExtensionFromContentType(contentType, url),
    icyName,
  };
}

export interface FmStreamRelayOptions {
  readonly upstreamUrl: string;
  readonly contentType: string;
  readonly extensionHint: string;
  readonly requirePublic?: boolean;
  readonly onMetadata?: (title: string) => void;
  readonly onError?: (message: string) => void;
}

/**
 * Ephemeral localhost HTTP relay that strips ICY metadata in streaming O(1) memory,
 * reports live StreamTitle updates, and feeds pure audio bytes to any player backend.
 */
export class FmStreamRelay {
  private readonly options: FmStreamRelayOptions;
  private readonly requirePublic: boolean;
  private readonly nonce = randomBytes(16).toString("hex");
  private readonly sockets = new Set<Socket>();
  private server: Server | null = null;
  private port = 0;
  private activeUpstream: IncomingMessage | null = null;
  private activeUpstreamAbort: AbortController | null = null;
  private activeClientRes: ServerResponse | null = null;
  private closed = false;
  private streamEnded = false;
  private lastTitle = "";

  constructor(options: FmStreamRelayOptions) {
    this.options = options;
    this.requirePublic = options.requirePublic ?? classifyFmUrlHost(options.upstreamUrl) === "public";
  }

  get localUrl(): string {
    return `http://127.0.0.1:${this.port}/${this.nonce}/stream.${this.options.extensionHint}`;
  }

  get isEnded(): boolean {
    return this.closed || this.streamEnded;
  }

  async start(): Promise<string> {
    if (this.closed) throw new Error("Relay already closed.");
    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch(() => {
        if (!res.headersSent && !res.destroyed) res.writeHead(500).end();
      });
    });
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          reject(new Error("Failed to bind local FM stream relay."));
          return;
        }
        this.port = addr.port;
        resolve();
      });
    });
    return this.localUrl;
  }

  private isAuthorizedRequest(req: IncomingMessage): boolean {
    const host = (req.headers.host ?? "").toLowerCase();
    if (host !== `127.0.0.1:${this.port}`) return false;
    const expectedPath = `/${this.nonce}/stream.${this.options.extensionHint}`;
    return req.url === expectedPath;
  }

  private async openUpstreamForClient(res: ServerResponse, controller: AbortController): Promise<IncomingMessage | null> {
    try {
      const opened = await openFollowingRedirects(this.options.upstreamUrl, RELAY_CONNECT_TIMEOUT_MS, {
        signal: controller.signal,
        requirePublic: this.requirePublic,
      });
      return opened.res;
    } catch (err) {
      if (this.closed || controller.signal.aborted || this.activeClientRes !== res) return null;
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
      const msg = sanitizeTerminalInlineText(err instanceof Error ? err.message : String(err));
      this.options.onError?.(msg || "Upstream stream error.");
      return null;
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.closed || !this.isAuthorizedRequest(req)) {
      res.writeHead(404).end();
      return;
    }
    if (req.method === "HEAD") {
      res.writeHead(200, { "Content-Type": this.options.contentType, "Cache-Control": "no-store" }).end();
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }

    this.abortActiveUpstream();
    const controller = new AbortController();
    this.activeUpstreamAbort = controller;
    this.activeClientRes = res;
    this.streamEnded = false;
    res.once("close", () => {
      if (this.activeClientRes === res) controller.abort();
    });

    const upRes = await this.openUpstreamForClient(res, controller);
    if (!upRes) return;

    if (this.closed || controller.signal.aborted || res.destroyed || res.headersSent || this.activeClientRes !== res) {
      upRes.destroy();
      return;
    }

    this.activeUpstream = upRes;
    const contentType = sanitizeHttpContentType(upRes.headers["content-type"], this.options.contentType);
    const metaint = Number(upRes.headers["icy-metaint"] ?? 0);
    res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-store" });
    this.pipeUpstream(upRes, res, Number.isFinite(metaint) && metaint > 0 ? new IcyStripTransformer(metaint) : null);
  }

  private applyBackpressure(upRes: IncomingMessage, res: ServerResponse): void {
    upRes.pause();
    res.once("drain", () => {
      if (!this.closed && !upRes.destroyed) upRes.resume();
    });
  }

  private emitTitles(titles: readonly string[]): void {
    for (const title of titles) {
      if (title === this.lastTitle) continue;
      this.lastTitle = title;
      this.options.onMetadata?.(title);
    }
  }

  private forwardChunk(
    chunk: Buffer,
    upRes: IncomingMessage,
    res: ServerResponse,
    stripper: IcyStripTransformer | null,
  ): void {
    if (!stripper) {
      if (!res.write(chunk)) this.applyBackpressure(upRes, res);
      return;
    }
    const { audioChunks, titles } = stripper.push(chunk);
    this.emitTitles(titles);
    let needDrain = false;
    for (const part of audioChunks) {
      if (part.length > 0 && !res.write(part)) needDrain = true;
    }
    if (needDrain) this.applyBackpressure(upRes, res);
  }

  private pipeUpstream(upRes: IncomingMessage, res: ServerResponse, stripper: IcyStripTransformer | null): void {
    const cleanup = () => {
      if (this.activeUpstream === upRes) {
        this.activeUpstream = null;
        this.streamEnded = true;
      }
      if (this.activeClientRes === res) this.activeClientRes = null;
      if (!upRes.destroyed) upRes.destroy();
      if (!res.destroyed) res.end();
    };

    res.on("close", cleanup);
    upRes.on("end", cleanup);
    upRes.on("error", (err) => {
      if (!this.closed && this.activeUpstream === upRes) {
        const msg = sanitizeTerminalInlineText(err.message);
        if (msg) this.options.onError?.(msg);
      }
      cleanup();
    });
    upRes.on("data", (chunk: Buffer) => {
      if (this.closed || res.destroyed) {
        upRes.destroy();
        return;
      }
      this.forwardChunk(chunk, upRes, res, stripper);
    });
  }

  private abortActiveUpstream(): void {
    this.activeUpstreamAbort?.abort();
    this.activeUpstreamAbort = null;
    if (this.activeUpstream && !this.activeUpstream.destroyed) {
      this.activeUpstream.destroy();
    }
    this.activeUpstream = null;
    if (this.activeClientRes && !this.activeClientRes.destroyed) {
      this.activeClientRes.end();
    }
    this.activeClientRes = null;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.abortActiveUpstream();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.server?.close();
    this.server = null;
  }
}
