import { randomBytes } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import type { ProtectedPathRule } from "../../config-schema.js";
import {
  canonicalizePathBestEffort,
  findProtectedPathHitForFile,
  formatProtectedPathBlockReason,
} from "../../protected-paths.js";
import type { HtmlViewSource } from "./schema.js";

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

const MAX_STATIC_ASSET_BYTES = 16 * 1024 * 1024;
const BASE_SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
} as const;

export interface HtmlAssetServer {
  readonly origin: string;
  readonly entryUrl: string;
  readonly nonce: string;
  readonly resolvedFilePath?: string;
  close(): Promise<void>;
}

export interface HtmlAssetServerOptions {
  readonly source: HtmlViewSource;
  readonly cwd: string;
  readonly protectedPaths?: readonly ProtectedPathRule[];
}

type AssetServerMode =
  | { readonly kind: "inline"; readonly htmlBuffer: Buffer }
  | {
      readonly kind: "file";
      readonly rootDir: string;
      readonly entryFileName: string;
      readonly canonicalEntry: string;
    };

function isInsideCanonicalRoot(candidatePath: string, rootDir: string): boolean {
  const rel = relative(rootDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function checkScopedPathRules(
  filePath: string,
  rootDir: string,
  canonicalCwd: string,
  protectedPaths: readonly ProtectedPathRule[],
):
  | { readonly ok: true; readonly canonicalPath: string }
  | { readonly ok: false; readonly status: number; readonly error: string } {
  const canonicalTarget = canonicalizePathBestEffort(filePath);
  if (!isInsideCanonicalRoot(canonicalTarget, rootDir) || !isInsideCanonicalRoot(canonicalTarget, canonicalCwd)) {
    return { ok: false, status: 403, error: "Requested asset resolves outside the allowed HTML workspace directory." };
  }
  const protectedHit =
    findProtectedPathHitForFile(filePath, protectedPaths, canonicalCwd) ??
    findProtectedPathHitForFile(canonicalTarget, protectedPaths, canonicalCwd);
  if (protectedHit) {
    return { ok: false, status: 403, error: formatProtectedPathBlockReason(protectedHit) };
  }
  return { ok: true, canonicalPath: canonicalTarget };
}

function openScopedFileDescriptor(
  canonicalPath: string,
): { readonly ok: true; readonly fd: number; readonly size: number } | { readonly ok: false; readonly status: number; readonly error: string } {
  const flags =
    constants.O_RDONLY |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0) |
    (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);
  let fd: number;
  try {
    fd = openSync(canonicalPath, flags);
  } catch {
    return { ok: false, status: 404, error: "File not found." };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      closeSync(fd);
      return { ok: false, status: 404, error: "Not a regular file." };
    }
    if (stat.size > MAX_STATIC_ASSET_BYTES) {
      closeSync(fd);
      return { ok: false, status: 413, error: "Asset exceeds size limit." };
    }
    return { ok: true, fd, size: stat.size };
  } catch {
    try {
      closeSync(fd);
    } catch (err) {
      void err;
    }
    return { ok: false, status: 500, error: "Failed to stat file." };
  }
}

function sendPlainError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) return;
  res.writeHead(status, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "text/plain; charset=utf-8",
  });
  res.end(message);
}

function decodeRequestPath(rawUrl: string | undefined, prefix: string): string | null {
  if (!rawUrl) return null;
  let pathname: string;
  try {
    pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
  } catch {
    return null;
  }
  if (!pathname.startsWith(prefix)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname.slice(prefix.length));
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  return decoded;
}

function resolveAssetServerMode(
  source: HtmlViewSource,
  canonicalCwd: string,
  protectedPaths: readonly ProtectedPathRule[],
): AssetServerMode {
  if (source.kind === "inline") {
    return { kind: "inline", htmlBuffer: Buffer.from(source.html, "utf8") };
  }
  const resolvedInput = resolve(canonicalCwd, source.filePath);
  const pathCheck = checkScopedPathRules(resolvedInput, canonicalCwd, canonicalCwd, protectedPaths);
  if (!pathCheck.ok) {
    throw new Error(`Cannot open HTML file "${source.filePath}": ${pathCheck.error}`);
  }
  try {
    const lstat = lstatSync(resolvedInput);
    const stat = lstat.isSymbolicLink() ? statSync(pathCheck.canonicalPath) : lstat;
    if (!stat.isFile()) {
      throw new Error("Not a regular file.");
    }
    if (stat.size > MAX_STATIC_ASSET_BYTES) {
      throw new Error("Asset exceeds size limit.");
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : "File not found.";
    throw new Error(`Cannot open HTML file "${source.filePath}": ${reason}`);
  }
  return {
    kind: "file",
    rootDir: dirname(pathCheck.canonicalPath),
    entryFileName: basename(pathCheck.canonicalPath),
    canonicalEntry: pathCheck.canonicalPath,
  };
}

function serveInlineHtml(
  htmlBuffer: Buffer,
  decoded: string,
  method: string,
  res: ServerResponse,
): void {
  if (decoded !== "" && decoded !== "index.html") {
    sendPlainError(res, 404, "Not found.");
    return;
  }
  res.writeHead(200, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(htmlBuffer.byteLength),
  });
  res.end(method === "HEAD" ? undefined : htmlBuffer);
}

function serveScopedFile(
  mode: Extract<AssetServerMode, { kind: "file" }>,
  decoded: string,
  method: string,
  canonicalCwd: string,
  protectedPaths: readonly ProtectedPathRule[],
  res: ServerResponse,
): void {
  const relPath = decoded === "" ? mode.entryFileName : decoded;
  if (relPath.startsWith("/") || relPath.split("/").some((seg) => seg === "..")) {
    sendPlainError(res, 403, "Path traversal denied.");
    return;
  }
  const pathCheck = checkScopedPathRules(resolve(mode.rootDir, relPath), mode.rootDir, canonicalCwd, protectedPaths);
  if (!pathCheck.ok) {
    sendPlainError(res, pathCheck.status, pathCheck.error);
    return;
  }
  const opened = openScopedFileDescriptor(pathCheck.canonicalPath);
  if (!opened.ok) {
    sendPlainError(res, opened.status, opened.error);
    return;
  }
  const mime = MIME_BY_EXT[extname(pathCheck.canonicalPath).toLowerCase()] ?? "application/octet-stream";
  res.writeHead(200, {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": mime,
    "Content-Length": String(opened.size),
  });
  if (method === "HEAD") {
    try {
      closeSync(opened.fd);
    } catch (err) {
      void err;
    }
    res.end();
    return;
  }
  const stream = createReadStream("", { fd: opened.fd, autoClose: true });
  res.once("close", () => {
    if (!res.writableEnded) stream.destroy();
  });
  stream.on("error", () => {
    if (!res.headersSent) sendPlainError(res, 500, "Failed to read asset.");
    else res.destroy();
  });
  stream.pipe(res);
}

async function listenLoopbackServer(server: Server): Promise<number> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });
  const addr = server.address() as AddressInfo | null;
  if (!addr || typeof addr.port !== "number") {
    server.close();
    throw new Error("Failed to bind ephemeral loopback port for HTML view.");
  }
  return addr.port;
}

export async function startHtmlAssetServer(options: HtmlAssetServerOptions): Promise<HtmlAssetServer> {
  const protectedPaths = options.protectedPaths ?? [];
  const canonicalCwd = canonicalizePathBestEffort(resolve(options.cwd));
  const nonce = randomBytes(16).toString("hex");
  const prefix = `/${nonce}/`;
  const mode = resolveAssetServerMode(options.source, canonicalCwd, protectedPaths);
  let expectedHost = "";

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!expectedHost || req.headers.host !== expectedHost) {
      sendPlainError(res, 403, "Forbidden host.");
      return;
    }
    const method = req.method?.toUpperCase() ?? "";
    if (method !== "GET" && method !== "HEAD") {
      sendPlainError(res, 405, "Method not allowed.");
      return;
    }
    const decoded = decodeRequestPath(req.url, prefix);
    if (decoded === null) {
      sendPlainError(res, 404, "Not found.");
      return;
    }
    if (mode.kind === "inline") {
      serveInlineHtml(mode.htmlBuffer, decoded, method, res);
    } else {
      serveScopedFile(mode, decoded, method, canonicalCwd, protectedPaths, res);
    }
  });

  const port = await listenLoopbackServer(server);
  expectedHost = `127.0.0.1:${port}`;
  const origin = `http://${expectedHost}`;
  const entryFile = mode.kind === "inline" ? "index.html" : encodeURIComponent(mode.entryFileName);
  let closed = false;

  return {
    origin,
    entryUrl: `${origin}${prefix}${entryFile}`,
    nonce,
    ...(mode.kind === "file" ? { resolvedFilePath: mode.canonicalEntry } : {}),
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise<void>((done) => {
        server.close(() => done());
      });
    },
  };
}
