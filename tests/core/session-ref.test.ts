import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  READONLY_SUBAGENT_EXCLUDED_TOOLS,
  SUBAGENT_ALWAYS_EXCLUDED_TOOLS,
} from "../../src/core/subagent/subagent-isolation.js";
import { SessionRefIndexStore } from "../../src/core/tui/session-ref/index-store.js";
import {
  computeUniqueSessionRefPrefixes,
  extractSessionRefAutocompletePrefix,
  extractSessionRefMentions,
  formatSessionRefToken,
} from "../../src/core/tui/session-ref/mention.js";
import { createPiSessionSourceAdapter } from "../../src/core/tui/session-ref/pi-adapter.js";
import { MAX_SESSION_FILE_BYTES } from "../../src/core/tui/session-ref/pi-extract.js";
import { createDefaultSessionRefService } from "../../src/core/tui/session-ref/service.js";
import { READ_REFERENCED_SESSION_TOOL } from "../../src/extensions/session/session-ref-state.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function encodePiDir(cwd: string): string {
  const resolved = resolve(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function writePiSessionFile(
  teaHome: string,
  cwd: string,
  id: string,
  entries: readonly Record<string, unknown>[],
  options?: { dir?: string; fileName?: string; timestamp?: string; version?: number },
): string {
  const dir = options?.dir ?? join(teaHome, "sessions", encodePiDir(cwd));
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, options?.fileName ?? `${id}.jsonl`);
  const header: Record<string, unknown> = {
    type: "session",
    id,
    timestamp: options?.timestamp ?? "2026-12-20T10:00:00.000Z",
    cwd,
  };
  if (options?.version !== undefined) header.version = options.version;
  else header.version = 3;
  const lines = [JSON.stringify(header), ...entries.map((e) => JSON.stringify(e))];
  writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");
  return filePath;
}

function makeSyntheticAwsKey(): string {
  return ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
}

function makeSyntheticGhToken(): string {
  return ["ghp", "_", "1234567890", "abcdefghijklmnopqrstuvwxyz", "1234"].join("");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("core/session-ref", () => {
  it("excludes read_referenced_session from subagent and /btw tool pools", () => {
    expect(SUBAGENT_ALWAYS_EXCLUDED_TOOLS).toContain(READ_REFERENCED_SESSION_TOOL);
    expect(READONLY_SUBAGENT_EXCLUDED_TOOLS).toContain(READ_REFERENCED_SESSION_TOOL);
  });

  it("discovers current vs all projects, customSessionDir, and ignores abandoned branches", async () => {
    const root = makeTempDir("tea-sref-");
    const teaHome = join(root, "tea-home");
    const projA = join(root, "proj-a");
    const projB = join(root, "proj-b");
    const customDir = join(root, "custom-sessions");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    writePiSessionFile(teaHome, projA, "sess-alpha-1111", [
      { type: "session_info", id: "info-1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", name: "Routing Architecture Discussion" },
      { type: "message", id: "m1", parentId: "info-1", timestamp: "2026-12-20T10:00:02.000Z", message: { role: "user", content: "How should smart routing fall back?" } },
      { type: "message", id: "m-abandoned", parentId: "m1", timestamp: "2026-12-20T10:00:03.000Z", message: { role: "assistant", content: [{ type: "text", text: "ABANDONED_BRANCH_MARKER" }] } },
      {
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-12-20T10:00:04.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "We should fail closed on unresolved route models." },
            { type: "toolCall", id: "tc1", name: "read", arguments: { path: "src/core/config/routing/engine.ts" } },
          ],
        },
      },
    ]);

    writePiSessionFile(teaHome, projB, "sess-beta-2222", [
      { type: "message", id: "b1", parentId: null, timestamp: "2026-12-21T10:00:00.000Z", message: { role: "user", content: "Cross-project migration checklist" } },
      { type: "message", id: "b2", parentId: "b1", timestamp: "2026-12-21T10:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "Checklist verified." }] } },
    ]);

    writePiSessionFile(
      teaHome,
      projA,
      "sess-custom-3333",
      [{ type: "message", id: "c1", parentId: null, timestamp: "2026-12-22T10:00:00.000Z", message: { role: "user", content: "Custom dir session" } }],
      { dir: customDir },
    );

    const service = createDefaultSessionRefService(teaHome);

    const currentOnly = await service.listSessions({ cwd: projA, scope: "current" });
    expect(currentOnly.map((s) => s.id)).toEqual(["sess-alpha-1111"]);
    expect(currentOnly[0]!.title).toBe("Routing Architecture Discussion");
    expect(currentOnly[0]!.filesTouched).toContain("src/core/config/routing/engine.ts");

    const customOnly = await service.listSessions({ cwd: projA, scope: "current", sessionDir: customDir });
    expect(customOnly.map((s) => s.id)).toEqual(["sess-custom-3333"]);

    const allSessions = await service.listSessions({ cwd: projA, scope: "all" });
    expect(new Set(allSessions.map((s) => s.id))).toEqual(new Set(["sess-alpha-1111", "sess-beta-2222"]));
    expect(allSessions.find((s) => s.id === "sess-alpha-1111")?.isCurrentProject).toBe(true);
    expect(allSessions.find((s) => s.id === "sess-beta-2222")?.isCurrentProject).toBe(false);

    const attached = await service.resolveAndPrepareRef({ queryId: "sess-alpha", cwd: projA });
    expect(attached.ok).toBe(true);
    if (!attached.ok) return;

    const searchAbandoned = service.inspectAuthorizedRef([attached.ref], { ref: attached.ref.id, action: "search", query: "ABANDONED_BRANCH_MARKER" });
    expect(searchAbandoned.ok && searchAbandoned.text.includes("0 matches")).toBe(true);

    const searchActive = service.inspectAuthorizedRef([attached.ref], { ref: attached.ref.id, action: "search", query: "fail closed" });
    expect(searchActive.ok && searchActive.text.includes("Turn 1")).toBe(true);
  });

  it("handles v1 migration, v3 context_edit omission/replacement, cyclic parentId safety, and rejects unsafe header IDs", async () => {
    const root = makeTempDir("tea-sref-pi-edge-");
    const teaHome = join(root, "tea-home");
    const proj = join(root, "proj");
    mkdirSync(proj, { recursive: true });

    // v1 session (no id/parentId on entries)
    writePiSessionFile(
      teaHome,
      proj,
      "sess-v1-1111",
      [
        { type: "message", timestamp: "2026-12-20T10:00:01.000Z", message: { role: "user", content: "First v1 turn" } },
        { type: "message", timestamp: "2026-12-20T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "First v1 answer" }] } },
        { type: "message", timestamp: "2026-12-20T10:00:03.000Z", message: { role: "user", content: "Second v1 turn" } },
      ],
      { version: 1 },
    );

    // v3 session with context_edit (omitting m2 and replacing m1)
    writePiSessionFile(teaHome, proj, "sess-edit-2222", [
      { type: "message", id: "e1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", message: { role: "user", content: "ORIGINAL_BEFORE_EDIT" } },
      { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-20T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "OMITTED_SECRET_ANSWER" }] } },
      { type: "context_edit", id: "e3", parentId: "e2", timestamp: "2026-12-20T10:00:03.000Z", targetId: "e1", replacement: { content: "EDITED_USER_TEXT" } },
      { type: "context_edit", id: "e4", parentId: "e3", timestamp: "2026-12-20T10:00:04.000Z", targetId: "e2", replacement: null },
    ]);

    // Cyclic parentId links (must NOT hang!)
    writePiSessionFile(teaHome, proj, "sess-cycle-3333", [
      { type: "message", id: "c1", parentId: "c2", timestamp: "2026-12-20T10:00:01.000Z", message: { role: "user", content: "Cycle node 1" } },
      { type: "message", id: "c2", parentId: "c1", timestamp: "2026-12-20T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Cycle node 2" }] } },
    ]);

    // Unsafe terminal escapes in session header ID -> must be rejected
    writePiSessionFile(teaHome, proj, "sess-\u001b[31m\u202ebad", [
      { type: "message", id: "x1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", message: { role: "user", content: "Bad id" } },
    ], { fileName: "bad-id.jsonl" });

    const service = createDefaultSessionRefService(teaHome);
    const listed = await service.listSessions({ cwd: proj, scope: "current" });
    expect(listed.map((s) => s.id).sort()).toEqual(["sess-cycle-3333", "sess-edit-2222", "sess-v1-1111"]);

    const v1Ref = await service.resolveAndPrepareRef({ queryId: "sess-v1-1111", cwd: proj });
    expect(v1Ref.ok && v1Ref.index.turnCount === 2).toBe(true);

    const editRef = await service.resolveAndPrepareRef({ queryId: "sess-edit-2222", cwd: proj });
    expect(editRef.ok).toBe(true);
    if (editRef.ok) {
      const turns = service.inspectAuthorizedRef([editRef.ref], { ref: editRef.ref.id, action: "read_turns", startTurn: 1, endTurn: 2 });
      expect(turns.ok).toBe(true);
      if (turns.ok) {
        expect(turns.text).toContain("EDITED_USER_TEXT");
        expect(turns.text).not.toContain("ORIGINAL_BEFORE_EDIT");
        expect(turns.text).not.toContain("OMITTED_SECRET_ANSWER");
      }
    }
  });

  it("redacts high-confidence secrets BEFORE writing catalog/detail caches and BEFORE truncating straddling boundaries", async () => {
    const root = makeTempDir("tea-sref-secret-");
    const teaHome = join(root, "tea-home");
    const proj = join(root, "proj");
    mkdirSync(proj, { recursive: true });

    const fakeAws = makeSyntheticAwsKey();
    const fakeGh = makeSyntheticGhToken();
    const padding = "x".repeat(190);
    writePiSessionFile(teaHome, proj, "sess-secret-9999", [
      { type: "message", id: "s1", parentId: null, timestamp: "2026-12-20T12:00:00.000Z", message: { role: "user", content: `${padding} ${fakeAws} ${fakeGh}` } },
      { type: "message", id: "s2", parentId: "s1", timestamp: "2026-12-20T12:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: `Revoked ${fakeAws} and ${fakeGh}.` }] } },
    ]);

    const service = createDefaultSessionRefService(teaHome);
    const resolved = await service.resolveAndPrepareRef({ queryId: "sess-secret-9999", cwd: proj });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;

    const catalogRaw = readFileSync(service.indexStore.catalogPath, "utf8");
    expect(catalogRaw).not.toContain(fakeAws);
    expect(catalogRaw).not.toContain(fakeGh);
    expect(statSync(service.indexStore.catalogPath).mode & 0o777).toBe(0o600);

    const detailFiles = readdirSync(service.indexStore.detailDir).filter((f) => f.endsWith(".v1.json"));
    expect(detailFiles).toHaveLength(1);
    const detailRaw = readFileSync(join(service.indexStore.detailDir, detailFiles[0]!), "utf8");
    expect(detailRaw).not.toContain(fakeAws);
    expect(detailRaw).not.toContain(fakeGh);

    // Truncated turn read where secret straddles truncation budget must never leak raw prefix
    const turnsRes = service.inspectAuthorizedRef([resolved.ref], {
      ref: resolved.ref.id,
      action: "read_turns",
      startTurn: 1,
      endTurn: 1,
      maxChars: 400,
    });
    expect(turnsRes.ok).toBe(true);
    if (turnsRes.ok) {
      expect(turnsRes.text).not.toContain(fakeAws);
      expect(turnsRes.text).not.toContain(fakeGh);
      expect(turnsRes.text).toContain("[REDACTED:");
    }
  });

  it("self-heals corrupt cache, refuses symlinked cache parent dirs, prunes >200 detail files, and fails closed on missing/corrupt source", async () => {
    const root = makeTempDir("tea-sref-heal-");
    const teaHome = join(root, "tea-home");
    const proj = join(root, "proj");
    mkdirSync(proj, { recursive: true });

    const sourcePath = writePiSessionFile(teaHome, proj, "sess-heal-4444", [
      { type: "message", id: "h1", parentId: null, timestamp: "2026-12-20T13:00:00.000Z", message: { role: "user", content: "Original topic" } },
    ]);

    const adapter = createPiSessionSourceAdapter(teaHome);
    const store = new SessionRefIndexStore(teaHome);
    const service = createDefaultSessionRefService(teaHome);

    const first = await service.resolveAndPrepareRef({ queryId: "sess-heal-4444", cwd: proj });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    // Corrupt both catalog and detail files -> self-heals cleanly
    writeFileSync(store.catalogPath, "{corrupt json!!!", "utf8");
    for (const f of readdirSync(store.detailDir)) writeFileSync(join(store.detailDir, f), "{bad detail", "utf8");
    const listed = await service.listSessions({ cwd: proj, scope: "current" });
    expect(listed).toHaveLength(1);
    const outlineHealed = service.inspectAuthorizedRef([first.ref], { ref: first.ref.id, action: "outline" });
    expect(outlineHealed.ok && outlineHealed.text.includes("Original topic")).toBe(true);

    // Prune >200 detail cache files cleanly
    for (let i = 0; i < 205; i += 1) {
      writeFileSync(join(store.detailDir, `dummy-${String(i).padStart(4, "0")}.v1.json`), "{}", "utf8");
    }
    store.writeDetail(first.index);
    expect(readdirSync(store.detailDir).filter((f) => f.endsWith(".v1.json")).length).toBeLessThanOrEqual(200);

    // Replace rootDir with symlink to external dir -> must refuse writing or deleting inside target
    const outsideDir = join(root, "outside-target");
    mkdirSync(outsideDir, { recursive: true });
    const sentinel = join(outsideDir, "keep.v1.json");
    writeFileSync(sentinel, "{\"sentinel\":true}", "utf8");
    rmSync(store.rootDir, { recursive: true, force: true });
    symlinkSync(outsideDir, store.rootDir);

    expect(store.loadCatalog().size).toBe(0);
    store.saveCatalog(new Map([[first.index.refKey, listed[0]!]]));
    store.writeDetail(first.index);
    expect(existsSync(sentinel)).toBe(true);
    expect(existsSync(join(outsideDir, "catalog.v1.json"))).toBe(false);
    expect(lstatSync(store.rootDir).isSymbolicLink()).toBe(true);

    // Source corruption & deletion MUST fail closed
    writeFileSync(sourcePath, "NOT_JSON_HEADER\n", "utf8");
    expect(service.verifyAttachedRefs([first.ref]).ok).toBe(false);

    rmSync(sourcePath, { force: true });
    const verifyMissing = service.verifyAttachedRefs([first.ref]);
    expect(verifyMissing.ok).toBe(false);
    if (!verifyMissing.ok) expect(verifyMissing.failures[0]!.code).toBe("not_found");
    expect(service.inspectAuthorizedRef([first.ref], { ref: first.ref.id, action: "outline" }).ok).toBe(false);
    expect(adapter.verifyLocator(sourcePath, "sess-heal-4444").ok).toBe(false);
  });

  it("excludes currentSessionId from UUIDv7 prefix matches while rejecting exact self-ref and enforcing allowlist", async () => {
    const root = makeTempDir("tea-sref-auth-");
    const teaHome = join(root, "tea-home");
    const projA = join(root, "proj-a");
    const projB = join(root, "proj-b");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    // Current session in projA shares UUIDv7 prefix with target session in projB
    writePiSessionFile(teaHome, projA, "0194abcd-1111", [
      { type: "message", id: "u1", parentId: null, timestamp: "2026-12-20T10:00:00.000Z", message: { role: "user", content: "Active" } },
    ]);
    writePiSessionFile(teaHome, projB, "0194abcd-2222", [
      { type: "message", id: "u1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", message: { role: "user", content: "Other project target" } },
    ]);

    const service = createDefaultSessionRefService(teaHome);

    // Exact self-reference rejected
    const selfRes = await service.resolveAndPrepareRef({ queryId: "0194abcd-1111", cwd: projA, currentSessionId: "0194abcd-1111" });
    expect(selfRes.ok).toBe(false);
    if (!selfRes.ok) expect(selfRes.code).toBe("self_reference");

    // Prefix 0194abcd resolves cleanly to 0194abcd-2222 without colliding with excluded active session!
    const prefixRes = await service.resolveAndPrepareRef({ queryId: "0194abcd", cwd: projA, currentSessionId: "0194abcd-1111" });
    expect(prefixRes.ok).toBe(true);
    if (!prefixRes.ok) return;
    expect(prefixRes.ref.id).toBe("0194abcd-2222");

    // Allowlist denies unreferenced session
    const denied = service.inspectAuthorizedRef([prefixRes.ref], { ref: "0194abcd-1111", action: "outline" });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error).toContain("Access denied");

    // Unreadable file fails closed (skip when running as root)
    if (process.getuid?.() !== 0) {
      chmodSync(prefixRes.ref.locator, 0o000);
      try {
        expect(service.verifyAttachedRefs([prefixRes.ref]).ok).toBe(false);
      } finally {
        chmodSync(prefixRes.ref.locator, 0o600);
      }
    }
  });

  it("refuses symlinks, out-of-root locators, oversized files, symlinked cache leaves, and keeps currentSessionId in catalog", async () => {
    const root = makeTempDir("tea-sref-confine-");
    const teaHome = join(root, "tea-home");
    const proj = join(root, "proj");
    const outsideDir = join(root, "outside");
    mkdirSync(proj, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const legitimatePath = writePiSessionFile(teaHome, proj, "sess-legit-1111", [
      { type: "message", id: "m1", parentId: null, timestamp: "2026-12-20T10:00:00.000Z", message: { role: "user", content: "Legit" } },
    ]);
    const currentPath = writePiSessionFile(teaHome, proj, "sess-cur-0000", [
      { type: "message", id: "c1", parentId: null, timestamp: "2026-12-20T10:00:01.000Z", message: { role: "user", content: "Current" } },
    ]);
    const outsideSession = writePiSessionFile(
      teaHome,
      proj,
      "sess-escape-9999",
      [{ type: "message", id: "x1", parentId: null, timestamp: "2026-12-20T10:00:02.000Z", message: { role: "user", content: "SECRET_OUTSIDE" } }],
      { dir: outsideDir },
    );

    // Plant symlinked subdir & symlinked .jsonl inside <TEA_HOME>/sessions
    const sessionsRoot = join(teaHome, "sessions");
    symlinkSync(outsideDir, join(sessionsRoot, "--symlink-dir--"));
    symlinkSync(outsideSession, join(sessionsRoot, encodePiDir(proj), "linked.jsonl"));

    // Oversized sparse session file (> MAX_SESSION_FILE_BYTES)
    const hugePath = writePiSessionFile(teaHome, proj, "sess-huge-2222", [
      { type: "message", id: "h1", parentId: null, timestamp: "2026-12-20T10:00:03.000Z", message: { role: "user", content: "Huge" } },
    ]);
    truncateSync(hugePath, MAX_SESSION_FILE_BYTES + 4096);

    const service = createDefaultSessionRefService(teaHome);
    const listedAll = await service.listSessions({ cwd: proj, scope: "all", currentSessionId: "sess-cur-0000" });
    expect(listedAll.map((s) => s.id)).toEqual(["sess-legit-1111"]);

    // Crafted out-of-root locator MUST be rejected by verifyAttachedRefs and inspectAuthorizedRef
    const forgedOutsideRef = {
      refKey: "pi:sess-escape-9999",
      source: "pi",
      id: "sess-escape-9999",
      locator: outsideSession,
      cwd: proj,
      title: "Forged",
      attachedAtMs: Date.now(),
    };
    const forgedSymlinkRef = {
      ...forgedOutsideRef,
      locator: join(sessionsRoot, encodePiDir(proj), "linked.jsonl"),
    };
    const hugeRef = {
      refKey: "pi:sess-huge-2222",
      source: "pi",
      id: "sess-huge-2222",
      locator: hugePath,
      cwd: proj,
      title: "Huge",
      attachedAtMs: Date.now(),
    };

    expect(service.verifyAttachedRefs([forgedOutsideRef]).ok).toBe(false);
    expect(service.inspectAuthorizedRef([forgedOutsideRef], { ref: "sess-escape-9999", action: "outline" }).ok).toBe(false);
    expect(service.verifyAttachedRefs([forgedSymlinkRef]).ok).toBe(false);
    expect(service.inspectAuthorizedRef([forgedSymlinkRef], { ref: "sess-escape-9999", action: "outline" }).ok).toBe(false);
    expect(service.verifyAttachedRefs([hugeRef]).ok).toBe(false);

    // Pre-seed current session in catalog, then list scope="all" with currentSessionId -> must NOT evict current session
    const curAttach = await service.resolveAndPrepareRef({ queryId: "sess-cur-0000", cwd: proj });
    expect(curAttach.ok).toBe(true);
    expect(service.indexStore.loadCatalog().has("pi:sess-cur-0000")).toBe(true);
    await service.listSessions({ cwd: proj, scope: "all", currentSessionId: "sess-cur-0000" });
    expect(service.indexStore.loadCatalog().has("pi:sess-cur-0000")).toBe(true);

    // Symlinked leaf cache file must be refused rather than unlinked
    const leafTarget = join(outsideDir, "catalog-sentinel.json");
    writeFileSync(leafTarget, "{\"keep\":true}", "utf8");
    rmSync(service.indexStore.catalogPath, { force: true });
    symlinkSync(leafTarget, service.indexStore.catalogPath);
    service.indexStore.saveCatalog(new Map());
    expect(lstatSync(service.indexStore.catalogPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(leafTarget, "utf8")).toBe("{\"keep\":true}");
    expect(existsSync(legitimatePath) && existsSync(currentPath)).toBe(true);
  });

  it("extracts # autocomplete prefixes and #ref: mentions while ignoring code spans, URLs, headings, and bare #123 issues", () => {
    expect(extractSessionRefAutocompletePrefix("看下 #缓存", 6)).toEqual({ prefix: "#缓存", start: 3, needle: "缓存" });
    expect(extractSessionRefAutocompletePrefix("compare #ref:auth", 17)).toEqual({ prefix: "#ref:auth", start: 8, needle: "auth" });
    expect(extractSessionRefAutocompletePrefix("## heading", 2)).toBeNull();
    expect(extractSessionRefAutocompletePrefix("https://a.com#sec", 17)).toBeNull();
    expect(extractSessionRefAutocompletePrefix("C#", 2)).toBeNull();

    expect(formatSessionRefToken({ id: "a1b2c3d49999", title: "缓存优化 讨论" })).toBe("#ref:缓存优化-讨论:a1b2c3d4");
    expect(formatSessionRefToken({ id: "a1b2c3d49999", title: "a1b2c3d4" })).toBe("#ref:a1b2c3d4");
    // Punctuated ASCII & CJK titles must always round-trip cleanly through extractSessionRefMentions
    for (const trickyTitle of ["How does routing work?", "Fix auth, retry!", "为什么报错？"]) {
      const token = formatSessionRefToken({ id: "deadbeef1234", title: trickyTitle });
      expect(extractSessionRefMentions(`看看 ${token} 吧`).map((m) => m.idQuery)).toEqual(["deadbeef"]);
    }

    const prompt = [
      "看下 #ref:缓存优化:sess-1111 和 #ref:sess-2222，以及 PR #1234。",
      "```code``` #ref:inline-ok:sess-6666",
      "忽略行内 `#ref:in-code-3333` 与 `example ``` #ref:in-inline-7777` 与 https://example.com#ref:in-url-4444。",
      "单独的反引号 ` 不应吞掉下一行代码块",
      "```ts",
      "// #ref:in-fence-5555",
      "```",
      "代码块后的真实引用 #ref:after-fence:sess-8888。",
      "重复引用 #ref:dup:sess-1111 应去重。",
    ].join("\n");
    const mentions = extractSessionRefMentions(prompt);
    expect(mentions.map((m) => m.idQuery)).toEqual(["sess-1111", "sess-2222", "sess-6666", "sess-8888"]);

    // Colliding UUIDv7 8-char prefixes are automatically disambiguated while non-colliding IDs stay 8 chars
    const prefixes = computeUniqueSessionRefPrefixes([
      { id: "0194abcd-1111-7000-8000-aaaaaaaaaaaa" },
      { id: "0194abcd-2222-7000-8000-bbbbbbbbbbbb" },
      { id: "0194ffff-3333-7000-8000-cccccccccccc" },
    ]);
    expect(prefixes.get("0194abcd-1111-7000-8000-aaaaaaaaaaaa")).toBe("0194abcd-1111");
    expect(prefixes.get("0194abcd-2222-7000-8000-bbbbbbbbbbbb")).toBe("0194abcd-2222");
    expect(prefixes.get("0194ffff-3333-7000-8000-cccccccccccc")).toBe("0194ffff");
  });

  it("filters 0-turn empty sessions unless attached, sorts All Projects chronologically, and groups sibling git worktrees", async () => {
    const root = makeTempDir("tea-sref-ux-");
    const teaHome = join(root, "tea-home");
    const repoMain = join(root, "repo-main");
    const repoWt = join(root, "repo-wt-a");
    const otherProj = join(root, "other-proj");
    mkdirSync(join(repoMain, ".git", "worktrees", "wt-a"), { recursive: true });
    mkdirSync(repoWt, { recursive: true });
    mkdirSync(otherProj, { recursive: true });
    writeFileSync(join(repoWt, ".git"), `gitdir: ${join(repoMain, ".git", "worktrees", "wt-a")}\n`, "utf8");
    writeFileSync(join(repoMain, ".git", "worktrees", "wt-a", "commondir"), "../..\n", "utf8");
    writeFileSync(join(repoMain, ".git", "worktrees", "wt-a", "gitdir"), `${join(repoWt, ".git")}\n`, "utf8");

    const mainFile = writePiSessionFile(teaHome, repoMain, "sess-main-old", [
      { type: "message", id: "u1", parentId: null, timestamp: "2026-12-10T10:00:00.000Z", message: { role: "user", content: "Main repo task" } },
      { type: "message", id: "a1", parentId: "u1", timestamp: "2026-12-10T10:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "Done on main." }] } },
    ]);
    const wtFile = writePiSessionFile(teaHome, repoWt, "sess-wt-mid", [
      { type: "message", id: "u2", parentId: null, timestamp: "2026-12-15T10:00:00.000Z", message: { role: "user", content: "Worktree feature" } },
    ]);
    const otherFile = writePiSessionFile(teaHome, otherProj, "sess-other-newest", [
      { type: "message", id: "u3", parentId: null, timestamp: "2026-12-22T10:00:00.000Z", message: { role: "user", content: "Newest cross-project" } },
    ]);
    // 0-turn empty session (header only)
    writePiSessionFile(teaHome, repoWt, "sess-empty-0000", []);

    utimesSync(mainFile, new Date("2026-12-10T10:00:00Z"), new Date("2026-12-10T10:00:00Z"));
    utimesSync(wtFile, new Date("2026-12-15T10:00:00Z"), new Date("2026-12-15T10:00:00Z"));
    utimesSync(otherFile, new Date("2026-12-22T10:00:00Z"), new Date("2026-12-22T10:00:00Z"));

    const service = createDefaultSessionRefService(teaHome);

    // From worktree: Current Project discovers both wt and main repo sessions, hiding 0-turn empty session,
    // even when Pi passes its default cwd sessionDir!
    const defaultWtSessionDir = join(teaHome, "sessions", encodePiDir(repoWt));
    const cur = await service.listSessions({ cwd: repoWt, scope: "current", sessionDir: defaultWtSessionDir });
    expect(cur.map((s) => s.id)).toEqual(["sess-wt-mid", "sess-main-old"]);
    expect(cur.every((s) => s.isCurrentProject)).toBe(true);

    // If the empty session is explicitly included (e.g. attached), it remains visible for detachment
    const curWithAttachedEmpty = await service.listSessions({
      cwd: repoWt,
      scope: "current",
      includeRefKeys: new Set(["pi:sess-empty-0000"]),
    });
    expect(curWithAttachedEmpty.map((s) => s.id)).toContain("sess-empty-0000");

    // All Projects sorts purely chronologically (newest cross-project first!)
    const all = await service.listSessions({ cwd: repoWt, scope: "all" });
    expect(all.map((s) => s.id)).toEqual(["sess-other-newest", "sess-wt-mid", "sess-main-old"]);

    // Cached list & outline preview work offline
    const cached = service.listCachedSessions({ cwd: repoWt, scope: "current" });
    expect(cached.map((s) => s.id)).toEqual(["sess-wt-mid", "sess-main-old"]);
    const preview = service.getSessionOutlinePreview(cur[1]!);
    expect(preview.ok && preview.lines.some((l) => l.includes("Done on main."))).toBe(true);
  });
});
