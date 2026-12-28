import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadNativeMcpConfig } from "../../src/core/config/mcp/config.js";
import {
  type TeaMcpExecProgressEvent,
  addTeaMcpCredentialProvider,
  isSafeAuthOpenUrl,
  listTeaMcpCredentialProviders,
  removeTeaMcpCredentialProvider,
  startTeaMcpExecLogin,
} from "../../src/core/config/mcp/provider-cli.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeMockProviderTeaMcpBin(dir: string): string {
  const jsPath = join(dir, "mock-provider-tea-mcp.mjs");
  writeFileSync(
    jsPath,
    `function main() {
const args = process.argv.slice(2);
if (args[0] === "auth" && args[1] === "provider" && args[2] === "list") {
  process.stdout.write(JSON.stringify([{
    name: "corp-sso",
    command: "/usr/local/bin/corp-cred",
    args: ["--v1"],
    env: {},
    config: {},
    timeoutSecs: 30,
    loginTimeoutSecs: 300,
  }]) + "\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "provider" && args[2] === "add") {
  const dashIdx = args.indexOf("--");
  const name = dashIdx >= 0 ? args[dashIdx + 1] : "unknown";
  process.stdout.write(JSON.stringify({
    name,
    command: "/usr/local/bin/corp-cred",
    args: [],
    env: {},
    config: {},
    timeoutSecs: 30,
    loginTimeoutSecs: 300,
  }) + "\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "provider" && args[2] === "remove") {
  process.stdout.write(JSON.stringify({ removed: true }) + "\\n");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "login" && args.includes("exec")) {
  // Emit a malicious javascript: URI (must be dropped) + valid device_code + status with secret
  process.stderr.write(JSON.stringify({
    event: "device_code",
    verificationUri: "javascript:alert(1)",
    userCode: "BAD-0000",
  }) + "\\n");
  process.stderr.write(JSON.stringify({
    event: "device_code",
    verificationUri: "https://auth.example.com/device",
    userCode: "SAFE-1234",
    expiresIn: 300,
  }) + "\\n");
  const fakeSecret = ["ghp", "_1234567890abcdef1234567890abcdef1234"].join("");
  process.stderr.write(JSON.stringify({
    event: "status",
    message: "Waiting for approval Bearer " + fakeSecret,
  }) + "\\n");
  if (args.includes("--scope") && args.includes("hang")) {
    setTimeout(() => process.exit(0), 30_000);
    return;
  }
  setTimeout(() => {
    const dashIdx = args.indexOf("--");
    const serverUrl = dashIdx >= 0 ? args[dashIdx + 1] : args[2];
    process.stdout.write(JSON.stringify({
      profile: "default",
      serverUrl,
      grant: "exec",
      provider: "corp-sso",
      sawDelimiter: dashIdx >= 0,
    }) + "\\n");
    process.exit(0);
  }, 40);
  return;
}
process.exit(1);
}
main();
`,
    "utf8",
  );
  const shPath = join(dir, "mock-tea-mcp");
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("MCP credential provider config trust boundary and CLI wrapper", () => {
  it("allows string credentialProvider references and rejects inline executable commands in global and project mcp.json", () => {
    const teaHome = makeTempDir("tea-cred-cfg-home-");
    const repo = makeTempDir("tea-cred-cfg-repo-");
    mkdirSync(join(repo, ".pi"), { recursive: true });

    writeFileSync(
      join(teaHome, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          validRef: { url: "https://corp.example.com/mcp", credentialProvider: "corp-sso" },
          inlineCmd: { url: "https://corp.example.com/bad", credentialProvider: { command: "/bin/sh", args: ["-c", "id"] } },
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(repo, ".pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          projValidRef: { url: "https://corp.example.com/p", credentialProvider: "corp-sso" },
          projInlineCmd: { url: "https://corp.example.com/pbad", credentialProvider: { command: "curl" } },
          validRef: { credentialProvider: "hijack-override" },
        },
      }),
      "utf8",
    );

    const loaded = loadNativeMcpConfig({ teaHome, cwd: repo, projectTrusted: true });
    const valid = loaded.servers.find((s) => s.name === "validRef");
    expect(valid && "url" in valid.config ? valid.config.credentialProvider : undefined).toBe("corp-sso");
    const projValid = loaded.servers.find((s) => s.name === "projValidRef");
    expect(projValid && "url" in projValid.config ? projValid.config.credentialProvider : undefined).toBe("corp-sso");
    // Fail-closed: servers with invalid inline credentialProvider must be rejected, not loaded without provider
    expect(loaded.servers.find((s) => s.name === "inlineCmd")).toBeUndefined();
    expect(loaded.servers.find((s) => s.name === "projInlineCmd")).toBeUndefined();

    expect(loaded.errors.some((e) => e.includes('server "inlineCmd"') && e.includes("inline executable commands are forbidden"))).toBe(true);
    expect(loaded.errors.some((e) => e.includes('server "projInlineCmd"') && e.includes("inline executable commands are forbidden"))).toBe(true);
    expect(loaded.errors.some((e) => e.includes('server "validRef"') && e.includes('project override cannot set "credentialProvider"'))).toBe(true);
  });

  it("validates safe verification URLs and blocks javascript/file/remote-http/credential/loopback-pivot/control URLs", () => {
    expect(isSafeAuthOpenUrl("https://auth.example.com/device", false)).toBe(true);
    expect(isSafeAuthOpenUrl("http://127.0.0.1:8080/oauth2/start", true)).toBe(true);
    expect(isSafeAuthOpenUrl("https://127.0.0.1:8443/oauth2/start", true)).toBe(true);
    expect(isSafeAuthOpenUrl("https://[::ffff:127.0.0.1]/oauth2/start", true)).toBe(true);
    expect(isSafeAuthOpenUrl("http://127.0.0.1:8080/oauth2/start", false)).toBe(false);
    expect(isSafeAuthOpenUrl("https://127.0.0.1:8443/oauth2/start", false)).toBe(false);
    expect(isSafeAuthOpenUrl("https://localhost/oauth2/start", false)).toBe(false);
    expect(isSafeAuthOpenUrl("https://localhost./oauth2/start", false)).toBe(false);
    expect(isSafeAuthOpenUrl("https://app.localhost/oauth2/start", false)).toBe(false);
    expect(isSafeAuthOpenUrl("https://[::ffff:127.0.0.1]/oauth2/start", false)).toBe(false);
    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "http://remote.example.com/device",
      "https://user:pass@auth.example.com/device",
      "https://169.254.169.254/latest",
      "https://[::ffff:169.254.169.254]/latest",
      "https://[::ffff:0.1.2.3]/internal",
      "https://metadata.google.internal/computeMetadata",
      "https://auth.example.com/device\tbad",
      "not-a-url",
    ]) {
      expect(isSafeAuthOpenUrl(bad, true), `expected rejected: ${bad}`).toBe(false);
    }
  });

  it.skipIf(process.platform === "win32")("lists/adds/removes providers and streams validated/redacted exec login progress with AbortSignal cancellation", async () => {
    const dir = makeTempDir("tea-cred-cli-");
    const mockBin = writeMockProviderTeaMcpBin(dir);
    const env = { ...process.env, TEA_MCP_BIN: mockBin };

    const listed = await listTeaMcpCredentialProviders({ teaHome: dir, env });
    expect(listed.ok).toBe(true);
    if (listed.ok) expect(listed.providers[0]?.name).toBe("corp-sso");

    const added = await addTeaMcpCredentialProvider({
      teaHome: dir,
      name: "corp-sso",
      command: "/usr/local/bin/corp-cred",
      env,
    });
    expect(added.ok).toBe(true);

    const removed = await removeTeaMcpCredentialProvider({ teaHome: dir, name: "corp-sso", env });
    expect(removed.ok).toBe(true);

    const events: TeaMcpExecProgressEvent[] = [];
    const handle = startTeaMcpExecLogin({
      teaHome: dir,
      serverUrl: "https://corp.example.com/v0.1/servers",
      provider: "corp-sso",
      env,
      onProgress: (evt) => events.push(evt),
    });
    const res = await handle.done;
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect((res.raw as { sawDelimiter?: boolean; serverUrl?: string }).sawDelimiter).toBe(true);
      expect((res.raw as { serverUrl?: string }).serverUrl).toBe("https://corp.example.com/v0.1/servers");
    }
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({
      event: "device_code",
      verificationUri: "https://auth.example.com/device",
      userCode: "SAFE-1234",
      expiresIn: 300,
    });
    expect(events[1]?.event).toBe("status");
    const fakeSecret = ["ghp", "_1234567890abcdef1234567890abcdef1234"].join("");
    if (events[1]?.event === "status") {
      expect(events[1].message).not.toContain(fakeSecret);
    }

    // AbortSignal cancels an in-flight exec login cleanly
    const abort = new AbortController();
    const cancelHandle = startTeaMcpExecLogin({
      teaHome: dir,
      serverUrl: "https://corp.example.com/v0.1/servers",
      provider: "corp-sso",
      scope: "hang",
      env,
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 50);
    const cancelled = await cancelHandle.done;
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) expect(cancelled.cancelled).toBe(true);
  });
});
