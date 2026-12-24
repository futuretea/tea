import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

function installIsolatedTestHome() {
  if (globalThis.__teaTestHomeInstalled) return;
  globalThis.__teaTestHomeInstalled = true;
  const isolatedHome = mkdtempSync(join(tmpdir(), "tea-test-home-"));
  process.env.HOME = isolatedHome;
  process.env.USERPROFILE = isolatedHome;
  process.once("exit", () => {
    try {
      rmSync(isolatedHome, { recursive: true, force: true });
    } catch (err) {
      void err;
    }
  });
}

installIsolatedTestHome();

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]);

function getAllowedOrigins() {
  const raw = process.env.TEA_TEST_ALLOWED_ORIGIN ?? "";
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function isAllowedHost(host) {
  if (!host) return true;
  const normalized = String(host).replace(/^\[|\]$/g, "").toLowerCase();
  if (LOOPBACK_HOSTS.has(normalized)) return true;
  for (const origin of getAllowedOrigins()) {
    try {
      if (new URL(origin).hostname.toLowerCase() === normalized) return true;
    } catch {
      if (origin.toLowerCase() === normalized) return true;
    }
  }
  return false;
}

function isAllowedUrl(input) {
  let raw = "";
  if (typeof input === "string") raw = input;
  else if (input instanceof URL) raw = input.href;
  else if (input && typeof input === "object" && "url" in input && typeof input.url === "string") {
    raw = input.url;
  }
  if (!raw) return { allowed: true, display: "" };
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "file:" || parsed.protocol === "data:") return { allowed: true, display: raw };
    if (getAllowedOrigins().has(parsed.origin)) return { allowed: true, display: raw };
    return { allowed: isAllowedHost(parsed.hostname), display: raw };
  } catch {
    return { allowed: false, display: raw };
  }
}

export function installNetworkDenyGuard() {
  if (globalThis.__teaNetworkDenyInstalled) return;
  globalThis.__teaNetworkDenyInstalled = true;

  if (typeof globalThis.fetch === "function") {
    const origFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = (input, init) => {
      const check = isAllowedUrl(input);
      if (!check.allowed) {
        return Promise.reject(new Error(`[network-deny] Blocked outbound fetch during offline test: ${check.display}`));
      }
      return origFetch(input, init);
    };
  }

  const origConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function patchedConnect(...args) {
    const first = args[0];
    let host;
    let isUnixPipe = false;
    if (typeof first === "string") {
      if (/^\d+$/.test(first)) {
        host = typeof args[1] === "string" ? args[1] : undefined;
      } else {
        isUnixPipe = true;
      }
    } else if (Array.isArray(first) && first[0] && typeof first[0] === "object") {
      if (typeof first[0].path === "string") isUnixPipe = true;
      else if (typeof first[0].host === "string") host = first[0].host;
    } else if (first && typeof first === "object") {
      if (typeof first.path === "string") isUnixPipe = true;
      else if (typeof first.host === "string") host = first.host;
    } else if (typeof first === "number" && typeof args[1] === "string") {
      host = args[1];
    }
    if (!isUnixPipe && !isAllowedHost(host)) {
      throw new Error(`[network-deny] Blocked outbound TCP socket connection during offline test: ${host}`);
    }
    return origConnect.apply(this, args);
  };
}

installNetworkDenyGuard();
