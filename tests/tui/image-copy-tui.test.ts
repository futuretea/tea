import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ClipboardImageInput,
  copyImageToClipboard,
} from "../../src/core/tui/code-copy/clipboard-image.js";
import {
  CODEBLOCK_COPY_ENTRY_TYPE,
  parseCodeBlockCopyEntryData,
} from "../../src/core/tui/code-copy/extract.js";
import {
  collectSessionImages,
  detectImageMimeFromBytes,
  extractImagesForCopyEntry,
  extractImagesForTurnEnd,
  extractTextImageReferences,
  hasPotentialImagesForTurnEnd,
  inspectLocalImageFile,
  loadExtractedImagePayload,
} from "../../src/core/tui/code-copy/extract-images.js";
import { resolveCandidateFilePath } from "../../src/core/tui/code-copy/image-io.js";
import { ImagePickerState, renderImagePicker } from "../../src/core/tui/code-copy/image-panel.js";
import { renderCodeBlockCopyBar } from "../../src/core/tui/code-copy/panel.js";
import { resolveSlashCommandSyntaxHint } from "../../src/core/tui/terminal-ux.js";
import { type FooterThemeAdapter, measureVisibleWidth, stripAnsi } from "../../src/core/tui-footer.js";
import {
  TeaImagePickerPanel,
  registerCodeBlockCopyExtension,
} from "../../src/extensions/tui/code-copy/index.js";
import { TranscriptViewportController } from "../../src/extensions/tui/terminal-ux/viewport-scroll.js";

const THEME: FooterThemeAdapter = {
  fg: (color, text) => `\x1b[${color === "success" ? "32" : color === "accent" ? "36" : color === "dim" ? "2" : "37"}m${text}\x1b[0m`,
  bold: (text) => `\x1b[1m${text}\x1b[0m`,
};

// Valid 1x1 transparent PNG
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_B64, "base64");

// Minimal valid 1x1 GIF89a
const TINY_GIF_B64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
const TINY_GIF_BYTES = Buffer.from(TINY_GIF_B64, "base64");

// Minimal JPEG header bytes (SOI + APP0 + SOF0 2x3)
const TINY_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
  0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x03, 0x00, 0x02, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
]);
const TINY_JPEG_B64 = TINY_JPEG_BYTES.toString("base64");

const createdTempDirs: string[] = [];

function makeTempDir(prefix = "tea-img-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdTempDirs.length > 0) {
    const dir = createdTempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Reply image extraction, security guards, clipboard writer, bar chips, and /image picker", () => {
  it("detects raster image magic bytes and enforces protectedPaths, symlinks, and byte limits on local files", () => {
    expect(detectImageMimeFromBytes(TINY_PNG_BYTES)).toBe("image/png");
    expect(detectImageMimeFromBytes(TINY_GIF_BYTES)).toBe("image/gif");
    expect(detectImageMimeFromBytes(TINY_JPEG_BYTES)).toBe("image/jpeg");
    expect(detectImageMimeFromBytes(Buffer.from("not an image"))).toBeNull();

    const root = makeTempDir();
    const docsDir = join(root, "docs");
    const secretDir = join(root, "secrets");
    mkdirSync(docsDir, { recursive: true });
    mkdirSync(secretDir, { recursive: true });

    const okPng = join(docsDir, "arch.png");
    const spacePng = join(docsDir, "my chart.png");
    const fakePng = join(docsDir, "fake.png");
    const secretPng = join(secretDir, "key.png");
    const allowedLink = join(docsDir, "latest.png");
    const secretLink = join(docsDir, "leak.png");
    const danglingLink = join(docsDir, "broken.png");

    writeFileSync(okPng, TINY_PNG_BYTES);
    writeFileSync(spacePng, TINY_PNG_BYTES);
    writeFileSync(fakePng, "plain text pretending to be png");
    writeFileSync(secretPng, TINY_PNG_BYTES);
    symlinkSync(okPng, allowedLink);
    symlinkSync(secretPng, secretLink);
    symlinkSync(join(docsDir, "missing.png"), danglingLink);

    const protectedPaths = [{ glob: "secrets/**", reason: "Secret directory", sourceLayer: "default" as const }];

    const inspected = inspectLocalImageFile("docs/arch.png", { cwd: root, protectedPaths });
    expect(inspected).toMatchObject({ mimeType: "image/png", widthPx: 1, heightPx: 1 });

    // URL-encoded spaces and file:// URI work
    expect(inspectLocalImageFile("docs/my%20chart.png", { cwd: root, protectedPaths })?.mimeType).toBe("image/png");
    expect(inspectLocalImageFile(pathToFileURL(spacePng).href, { cwd: root, protectedPaths })?.mimeType).toBe("image/png");

    // Legitimate symlink works; protected direct path, symlink into protected path, dangling symlink, fake image, and oversized image are rejected
    expect(inspectLocalImageFile("docs/latest.png", { cwd: root, protectedPaths })?.mimeType).toBe("image/png");
    expect(inspectLocalImageFile("secrets/key.png", { cwd: root, protectedPaths })).toBeNull();
    expect(inspectLocalImageFile("docs/leak.png", { cwd: root, protectedPaths })).toBeNull();
    expect(inspectLocalImageFile("docs/broken.png", { cwd: root, protectedPaths })).toBeNull();
    expect(inspectLocalImageFile("docs/fake.png", { cwd: root, protectedPaths })).toBeNull();
    expect(inspectLocalImageFile("docs/arch.png", { cwd: root, protectedPaths, maxBytes: 10 })).toBeNull();

    // Protocol-relative URLs, UNC shares (including mixed-slash), remote file:// hosts, and unknown URI schemes fail before any FS access
    expect(resolveCandidateFilePath("//evil.com/share/a.png", root, root)).toBeNull();
    expect(resolveCandidateFilePath("\\\\evil.com\\share\\a.png", root, root)).toBeNull();
    expect(resolveCandidateFilePath("/\\evil.com/share/a.png", root, root)).toBeNull();
    expect(resolveCandidateFilePath("\\/evil.com/share/a.png", root, root)).toBeNull();
    expect(resolveCandidateFilePath("file://evil.com/share/a.png", root, root)).toBeNull();
    expect(resolveCandidateFilePath("smb://evil.com/share/a.png", root, root)).toBeNull();
    expect(resolveCandidateFilePath(`file://localhost${okPng}`, root, root)).toBe(okPng);

    // Payload loader re-validates on copy time (including deletion and protected paths)
    const extracted = extractTextImageReferences("See ![Arch](docs/arch.png)", { cwd: root, protectedPaths });
    expect(extracted).toHaveLength(1);
    const loadedOk = loadExtractedImagePayload(extracted[0]!, { cwd: root, protectedPaths });
    expect(loadedOk.ok).toBe(true);
    if (loadedOk.ok) expect(Buffer.from(loadedOk.bytes).equals(TINY_PNG_BYTES)).toBe(true);

    rmSync(okPng);
    const loadedMissing = loadExtractedImagePayload(extracted[0]!, { cwd: root, protectedPaths });
    expect(loadedMissing.ok).toBe(false);
    if (!loadedMissing.ok) expect(loadedMissing.error).toContain("no longer available");
  });

  it("extracts Markdown, data-URL, inline-code, file URI, and CJK-delimited local image refs while skipping code fences, thinking, and remote URLs", () => {
    const root = makeTempDir();
    mkdirSync(join(root, "out"), { recursive: true });
    writeFileSync(join(root, "out", "diagram.png"), TINY_PNG_BYTES);
    writeFileSync(join(root, "out", "fig 1.gif"), TINY_GIF_BYTES);
    writeFileSync(join(root, "out", "plot.jpg"), TINY_JPEG_BYTES);
    writeFileSync(join(root, "out", "cjk.png"), TINY_PNG_BYTES);
    writeFileSync(join(root, "local.png"), TINY_PNG_BYTES);

    const fileUri = pathToFileURL(join(root, "out", "plot.jpg")).href;
    const text = [
      "📊🎨 ![Arch\x1b]0;pwn\x07\u202e](out/diagram.png \"Title\")",
      "![Spaced](<out/fig 1.gif>)",
      `Inline data: ![badge\x1b]0;pwn\x07\u202e](data:image/png;base64,${TINY_PNG_B64})`,
      `Standalone data:\ndata:image/gif;base64,${TINY_GIF_B64}\n\nNext paragraph after standalone data URL`,
      `Standalone link: ${fileUri}`,
      "🚀 已生成图表 ./out/cjk.png，请查看。",
      "Remote should be ignored: 📊📊 ![remote](https://example.com/a.png) https://example.com/view?img=local.png //cdn.example.com/local.png file://evil.com/local.png",
      "Missing file ignored: ![ghost](out/does-not-exist.png)",
      "```markdown",
      "![Inside fence should be ignored](local.png)",
      `data:image/gif;base64,${TINY_GIF_B64}`,
      "```",
    ].join("\n\n");

    const refs = extractTextImageReferences(text, { cwd: root });
    expect(refs.map((r) => ({ label: r.label, origin: r.origin, mimeType: r.mimeType }))).toEqual([
      { label: "diagram.png", origin: "markdown", mimeType: "image/png" },
      { label: "fig 1.gif", origin: "markdown", mimeType: "image/gif" },
      { label: "badge", origin: "data-url", mimeType: "image/png" },
      { label: "inline.gif", origin: "data-url", mimeType: "image/gif" },
      { label: "plot.jpg", origin: "path", mimeType: "image/jpeg" },
      { label: "cjk.png", origin: "path", mimeType: "image/png" },
    ]);
    // Local file inside fence or remote query param was never pulled in
    expect(refs.some((r) => r.label === "local.png")).toBe(false);
    // Labels are sanitized against control / BiDi sequences
    expect(refs.every((r) => !/[\x1b\u202e]/.test(r.label))).toBe(true);
  });

  it("extracts toolResult images across an exchange, deduplicates against reply text, isolates exchanges, and collects tool-only turns", () => {
    const root = makeTempDir();
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs", "arch.png"), TINY_PNG_BYTES);
    writeFileSync(join(root, "docs", "extra.gif"), TINY_GIF_BYTES);

    const branchEntries: unknown[] = [
      { id: "u1", type: "message", message: { role: "user", content: "Inspect old" } },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc-old", name: "mcp__browser__screenshot", arguments: {} }],
        },
      },
      {
        id: "tr1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc-old",
          toolName: "mcp__browser__screenshot",
          content: [{ type: "image", data: TINY_GIF_B64, mimeType: "image/gif" }],
        },
      },
      { id: "a1-final", type: "message", message: { role: "assistant", content: [{ type: "text", text: "Old screenshot." }] } },
      { id: "u2", type: "message", message: { role: "user", content: "Read arch.png" } },
      {
        id: "a2",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc-read", name: "read", arguments: { path: "docs/arch.png" } }],
        },
      },
      {
        id: "tr2",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc-read",
          toolName: "read",
          content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }],
        },
      },
      {
        id: "a2-final",
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "![hidden](docs/extra.gif)" },
            { type: "text", text: "Reviewed `docs/arch.png` and generated `docs/extra.gif`." },
          ],
        },
      },
      { id: "c2", type: "custom", customType: CODEBLOCK_COPY_ENTRY_TYPE, data: {} },
    ];

    // Works even when owning assistant message is already persisted at tail of branchEntries
    expect(hasPotentialImagesForTurnEnd(branchEntries.slice(0, -1), "No hint in text", "a2-final")).toBe(true);
    const turnImages = extractImagesForTurnEnd(
      branchEntries.slice(0, -1),
      (branchEntries[7] as { message: { content: unknown } }).message.content,
      "a2-final",
      { cwd: root },
    );
    expect(turnImages.map((i) => ({ label: i.label, origin: i.origin, kind: i.source.kind }))).toEqual([
      { label: "arch.png", origin: "tool", kind: "inline" },
      { label: "extra.gif", origin: "path", kind: "file" },
    ]);

    // Reload extraction via entryId recovers the exact same images without leaking exchange 1
    const reloadedImages = extractImagesForCopyEntry(branchEntries, "c2", "a2-final", { cwd: root });
    expect(reloadedImages.map((i) => i.label)).toEqual(["arch.png", "extra.gif"]);

    // Session collection orders newest exchange first and also catches trailing tool-only exchanges
    branchEntries.push(
      { id: "u3", type: "message", message: { role: "user", content: "Screenshot and abort" } },
      {
        id: "a3",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc-abort", name: "mcp__web__capture", arguments: {} }],
        },
      },
      {
        id: "tr3",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc-abort",
          toolName: "mcp__web__capture",
          content: [{ type: "image", data: TINY_PNG_B64, mimeType: "image/png" }],
        },
      },
    );
    const sessionImages = collectSessionImages(branchEntries, { cwd: root });
    expect(sessionImages.map((i) => ({ label: i.label, msg: i.messageIndex }))).toEqual([
      { label: "capture.png", msg: 0 },
      { label: "arch.png", msg: 1 },
      { label: "extra.gif", msg: 1 },
      { label: "screenshot.gif", msg: 2 },
    ]);
  });

  it("writes images to platform clipboards safely with PNG normalization, env scrubbing, temp cleanup, and clear headless errors", async () => {
    const tempRoot = makeTempDir("tea-clip-root-");
    const calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv; input?: Uint8Array | string; fileExisted?: boolean }> = [];

    // macOS: converts JPEG -> PNG, uses argv-bound osascript without string interpolation, scrubs secrets, cleans temp file
    await copyImageToClipboard(
      { bytes: TINY_JPEG_BYTES, mimeType: "image/jpeg" },
      {
        platform: "darwin",
        env: { PATH: "/usr/bin", OPENAI_API_KEY: "sk-secret" },
        tempRootDir: tempRoot,
        convertToPngFn: async () => ({ data: TINY_PNG_B64, mimeType: "image/png" }),
        runCommand: async (cmd, args, opts) => {
          const tmpFile = args[args.length - 1]!;
          calls.push({ cmd, args, env: opts?.env, fileExisted: existsSync(tmpFile) });
          return Buffer.alloc(0);
        },
      },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe("osascript");
    expect(calls[0]!.args).toContain("set the clipboard to (read (POSIX file (item 1 of argv)) as «class PNGf»)");
    expect(calls[0]!.fileExisted).toBe(true);
    expect(existsSync(calls[0]!.args[calls[0]!.args.length - 1]!)).toBe(false);
    expect(calls[0]!.env?.OPENAI_API_KEY).toBeUndefined();

    // Linux Wayland pipes PNG directly to wl-copy
    calls.length = 0;
    await copyImageToClipboard(
      { bytes: TINY_PNG_BYTES, mimeType: "image/png" },
      {
        platform: "linux",
        isWsl: false,
        env: { WAYLAND_DISPLAY: "wayland-0", ANTHROPIC_API_KEY: "secret" },
        runCommand: async (cmd, args, opts) => {
          calls.push({ cmd, args, env: opts?.env, input: opts?.input });
          return Buffer.alloc(0);
        },
      },
    );
    expect(calls[0]).toMatchObject({ cmd: "wl-copy", args: ["--type", "image/png"] });
    expect(Buffer.from(calls[0]!.input as Uint8Array).equals(TINY_PNG_BYTES)).toBe(true);
    expect(calls[0]!.env?.ANTHROPIC_API_KEY).toBeUndefined();

    // Linux X11 pipes PNG to xclip
    calls.length = 0;
    await copyImageToClipboard(
      { bytes: TINY_PNG_BYTES },
      {
        platform: "linux",
        isWsl: false,
        env: { DISPLAY: ":0" },
        runCommand: async (cmd, args, opts) => {
          calls.push({ cmd, args, input: opts?.input });
          return Buffer.alloc(0);
        },
      },
    );
    expect(calls[0]).toMatchObject({ cmd: "xclip", args: ["-selection", "clipboard", "-t", "image/png", "-i"] });

    // Linux WSL falls back to wslpath + powershell.exe -STA with base64-encoded path (immune to smart quotes)
    calls.length = 0;
    const trickyWinPath = "C:\\Temp\\smart\u2019quote\\clip.png";
    await copyImageToClipboard(
      { bytes: TINY_PNG_BYTES },
      {
        platform: "linux",
        isWsl: true,
        env: {},
        tempRootDir: tempRoot,
        runCommand: async (cmd, args) => {
          calls.push({ cmd, args });
          if (cmd === "wslpath") return Buffer.from(`${trickyWinPath}\n`, "utf8");
          return Buffer.alloc(0);
        },
      },
    );
    expect(calls.map((c) => c.cmd)).toEqual(["wslpath", "powershell.exe"]);
    expect(calls[1]!.args).toContain("-STA");
    const psCmd = calls[1]!.args[calls[1]!.args.length - 1]!;
    expect(psCmd).not.toContain(trickyWinPath);
    expect(psCmd).toContain(Buffer.from(trickyWinPath, "utf8").toString("base64"));

    // Windows passes temp path via env var (zero PowerShell string interpolation)
    calls.length = 0;
    await copyImageToClipboard(
      { bytes: TINY_PNG_BYTES },
      {
        platform: "win32",
        env: { GEMINI_API_KEY: "secret" },
        tempRootDir: tempRoot,
        runCommand: async (cmd, args, opts) => {
          calls.push({ cmd, args, env: opts?.env, fileExisted: Boolean(opts?.env?.TEA_CLIP_IMAGE_PATH && existsSync(opts.env.TEA_CLIP_IMAGE_PATH)) });
          return Buffer.alloc(0);
        },
      },
    );
    expect(calls[0]!.cmd).toBe("powershell.exe");
    expect(calls[0]!.fileExisted).toBe(true);
    expect(existsSync(calls[0]!.env!.TEA_CLIP_IMAGE_PATH!)).toBe(false);
    expect(calls[0]!.env?.GEMINI_API_KEY).toBeUndefined();

    // Headless Linux reports explicit OSC 52 limitation
    await expect(
      copyImageToClipboard(
        { bytes: TINY_PNG_BYTES },
        { platform: "linux", isWsl: false, env: {}, runCommand: async () => undefined },
      ),
    ).rejects.toThrow(/OSC 52/);

    // Non-image bytes rejected
    await expect(
      copyImageToClipboard({ bytes: Buffer.from("hello") }, { platform: "darwin", env: {} }),
    ).rejects.toThrow(/Unsupported or invalid image/);
  });

  it("renders width-safe reply bar image chips and /image picker across repository width targets", () => {
    const single = renderCodeBlockCopyBar({
      blocks: [],
      images: [{ label: "arch.png", mimeType: "image/png" }],
      showCopyReply: true,
      width: 80,
      theme: THEME,
    });
    expect(stripAnsi(single.lines[0]!)).toBe(" [copy reply]  [copy img · arch.png]");
    expect(single.hits.map((h) => h.value)).toEqual([{ kind: "reply" }, { kind: "image", index: 0 }]);

    const multi = renderCodeBlockCopyBar({
      blocks: [{ lang: "ts", lineCount: 10 }],
      images: [
        { label: "a.png", mimeType: "image/png" },
        { label: "b.jpg", mimeType: "image/jpeg" },
        { label: "c.gif", mimeType: "image/gif" },
      ],
      showCopyReply: true,
      copiedImageIndex: 0,
      width: 80,
      theme: THEME,
    });
    const plainMulti = stripAnsi(multi.lines[0]!);
    expect(plainMulti).toContain("[copy reply]");
    expect(plainMulti).toContain("[copied img #1 ✓]");
    expect(plainMulti).toContain("[+2 img…]");
    expect(plainMulti).toContain("[copy ts · 10L]");

    for (const width of [40, 60, 80, 100, 120, 160]) {
      const rendered = renderCodeBlockCopyBar({
        blocks: [{ lang: "ts", lineCount: 10 }],
        images: [
          { label: "architecture-overview.png", mimeType: "image/png" },
          { label: "second.jpg", mimeType: "image/jpeg" },
        ],
        showScrollTop: true,
        showCopyReply: true,
        width,
        theme: THEME,
      });
      expect(measureVisibleWidth(rendered.lines[0]!)).toBeLessThanOrEqual(width);
    }

    const pickerState = new ImagePickerState([
      {
        index: 0,
        messageIndex: 0,
        label: "arch.png",
        origin: "tool",
        toolName: "read",
        mimeType: "image/png",
        widthPx: 1280,
        heightPx: 720,
        source: { kind: "inline", data: TINY_PNG_B64, mimeType: "image/png" },
      },
      {
        index: 1,
        messageIndex: 1,
        label: "chart.jpg",
        origin: "markdown",
        mimeType: "image/jpeg",
        source: { kind: "file", rawRef: "docs/chart.jpg", resolvedPath: "/tmp/docs/chart.jpg", canonicalPath: "/tmp/docs/chart.jpg", sizeBytes: 4096 },
      },
    ]);
    for (const width of [40, 60, 80, 120, 160]) {
      const lines = renderImagePicker(pickerState, width, THEME, { terminalRows: 12 });
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(measureVisibleWidth(line)).toBeLessThanOrEqual(width);
    }
    expect(resolveSlashCommandSyntaxHint("/image")).toBe("/image [number|latest]");
  });

  it("integrates turn_end metadata, bar click copy/flash/rollback, reload lazy extraction, and /image command & panel", async () => {
    const root = makeTempDir();
    const teaHome = makeTempDir("tea-home-");
    const env = { ...process.env, TEA_HOME: teaHome };
    mkdirSync(join(root, "out"), { recursive: true });
    writeFileSync(join(root, "out", "diagram.png"), TINY_PNG_BYTES);

    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const entryRenderers = new Map<string, Function>();
    const appended: Array<{ type: string; data: unknown }> = [];
    const copiedImages: ClipboardImageInput[] = [];
    const notices: Array<{ msg: string; level?: string }> = [];
    let failImageCopy = false;

    const pi = {
      on(ev: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, def);
      },
      registerEntryRenderer(type: string, fn: Function) {
        entryRenderers.set(type, fn);
      },
      appendEntry(type: string, data: unknown) {
        appended.push({ type, data });
      },
    } as unknown as ExtensionAPI;

    const viewport = new TranscriptViewportController();
    viewport.attachTui({ mode: "regular", terminal: { rows: 30, columns: 80 } });

    registerCodeBlockCopyExtension(
      pi,
      () => {},
      viewport,
      (payload) => {
        if (failImageCopy) throw new Error("clipboard offline");
        copiedImages.push(payload);
      },
      env,
    );

    const openedPanels: TeaImagePickerPanel[] = [];
    const branchEntries: unknown[] = [
      { id: "u1", type: "message", message: { role: "user", content: "Show diagrams" } },
      {
        id: "a1-tool",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc1", name: "mcp__browser__screenshot", arguments: {} }],
        },
      },
      {
        id: "tr1",
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          toolName: "mcp__browser__screenshot",
          content: [{ type: "image", data: TINY_GIF_B64, mimeType: "image/gif" }],
        },
      },
      {
        id: "a1-final",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Screenshot captured and chart saved to ![Diagram](out/diagram.png)." }],
        },
      },
    ];

    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: root,
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries },
      ui: {
        notify: (msg: string, level?: string) => notices.push({ msg, level }),
        setStatus: () => {},
        custom: async <T,>(factory: (tui: { requestRender(): void; terminal?: { rows?: number } }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => TeaImagePickerPanel) =>
          new Promise<T>((resolveDone) => {
            const panel = factory({ requestRender: () => {}, terminal: { rows: 24 } }, THEME, {}, resolveDone);
            openedPanels.push(panel);
            panel.render(80);
            panel.handleInput("2"); // quick-pick second image (diagram.png)
          }),
      },
    } as unknown as ExtensionContext;

    for (const fn of handlers.get("turn_end") ?? []) {
      await fn({ message: (branchEntries[3] as { message: unknown }).message, messageEntryId: "a1-final" }, ctx);
    }

    expect(appended).toHaveLength(1);
    const rawJson = JSON.stringify(appended[0]?.data);
    // Base64 payloads are NEVER duplicated into session JSONL
    expect(rawJson).not.toContain(TINY_GIF_B64);
    expect(rawJson).not.toContain(TINY_PNG_B64);
    expect(parseCodeBlockCopyEntryData(appended[0]?.data)).toEqual({
      count: 0,
      langs: [],
      lineCounts: [],
      imageCount: 2,
      imageLabels: ["screenshot.gif", "diagram.png"],
      imageMimes: ["image/gif", "image/png"],
      messageId: "a1-final",
      copyReply: true,
    });

    // Reloaded bar renders both direct image buttons and lazily extracts on click
    const renderer = entryRenderers.get(CODEBLOCK_COPY_ENTRY_TYPE)!;
    const reloadedData = JSON.parse(rawJson);
    const barComp = renderer({ id: "c1", data: reloadedData }, { expanded: false, outputPad: 1 }, THEME) as {
      render(w: number): string[];
      handleMouse(e: unknown): unknown;
    };
    const barLine = stripAnsi(barComp.render(90)[0]!);
    expect(barLine).toBe(" [copy reply]  [copy img #1 · screenshot.gif]  [copy img #2 · diagram.png]");

    const img1X = barLine.indexOf("[copy img #1") + 2;
    expect(barComp.handleMouse({ type: "click", button: "left", x: img1X, y: 0 })).toEqual({ handled: true, render: true });
    await Promise.resolve();
    expect(copiedImages).toHaveLength(1);
    expect(copiedImages[0]!.mimeType).toBe("image/gif");
    expect(Buffer.from(copiedImages[0]!.bytes).equals(TINY_GIF_BYTES)).toBe(true);
    expect(stripAnsi(barComp.render(90)[0]!)).toContain("[copied img #1 ✓]");

    // Copy error rolls back flash and notifies error
    failImageCopy = true;
    const img2X = stripAnsi(barComp.render(90)[0]!).indexOf("[copy img #2") + 2;
    barComp.handleMouse({ type: "click", button: "left", x: img2X, y: 0 });
    await new Promise((r) => setTimeout(r, 10));
    expect(stripAnsi(barComp.render(90)[0]!)).not.toContain("[copied img #2 ✓]");
    expect(notices.some((n) => n.level === "error" && n.msg.includes("clipboard offline"))).toBe(true);
    failImageCopy = false;

    // /image command: /image latest, /image 2, /image (interactive panel), invalid usage
    const imageCmd = commands.get("image")!;
    expect(imageCmd).toBeDefined();

    copiedImages.length = 0;
    await imageCmd.handler("latest", ctx);
    expect(copiedImages).toHaveLength(1);
    expect(copiedImages[0]!.mimeType).toBe("image/gif");

    copiedImages.length = 0;
    await imageCmd.handler("2", ctx);
    expect(copiedImages).toHaveLength(1);
    expect(copiedImages[0]!.mimeType).toBe("image/png");

    copiedImages.length = 0;
    await imageCmd.handler("", ctx);
    expect(openedPanels[0]).toBeInstanceOf(TeaImagePickerPanel);
    expect(openedPanels[0]?.capturesViewportInput).toBe(true);
    expect(copiedImages).toHaveLength(1);
    expect(copiedImages[0]!.mimeType).toBe("image/png");

    notices.length = 0;
    await imageCmd.handler("bogus", ctx);
    expect(notices.some((n) => n.level === "warning" && n.msg.includes("Usage: /image"))).toBe(true);

    // Fail-closed guardrail test: corrupt TEA_HOME config blocks local file reads while inline toolResult still copies
    writeFileSync(join(teaHome, "tea.config.json"), "{ invalid json");
    copiedImages.length = 0;
    await imageCmd.handler("1", ctx);
    expect(copiedImages).toHaveLength(1);
    expect(copiedImages[0]!.mimeType).toBe("image/gif");
    notices.length = 0;
    await imageCmd.handler("2", ctx);
    expect(notices.some((n) => n.level === "warning" && n.msg.includes("Image #2 not found"))).toBe(true);
  });

  it("supports /image picker mouse hover, wheel, click, session_tree force-close, and non-TUI select fallback", async () => {
    const root = makeTempDir();
    const teaHome = makeTempDir("tea-home-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const copiedImages: ClipboardImageInput[] = [];

    const pi = {
      on(ev: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, def);
      },
      registerEntryRenderer() {},
      appendEntry() {},
    } as unknown as ExtensionAPI;

    registerCodeBlockCopyExtension(pi, () => {}, undefined, (payload) => { copiedImages.push(payload); }, env);

    const branchEntries: unknown[] = [
      { id: "u1", type: "message", message: { role: "user", content: "imgs" } },
      {
        id: "tr1",
        type: "message",
        message: {
          role: "toolResult",
          toolName: "mcp__shot__one",
          content: [
            { type: "image", data: TINY_PNG_B64, mimeType: "image/png" },
            { type: "image", data: TINY_GIF_B64, mimeType: "image/gif" },
          ],
        },
      },
    ];

    // Interactive panel mouse hover, wheel, and left-click on row 2
    let renderCalls = 0;
    const interactiveCtx = {
      mode: "tui",
      hasUI: true,
      cwd: root,
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries },
      ui: {
        notify: () => {},
        setStatus: () => {},
        custom: async <T,>(factory: (tui: { requestRender(): void; terminal?: { rows?: number } }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => TeaImagePickerPanel) =>
          new Promise<T>((resolveDone) => {
            const panel = factory({ requestRender: () => { renderCalls += 1; }, terminal: { rows: 24 } }, THEME, {}, resolveDone);
            const lines = panel.render(80);
            const row2Y = lines.findIndex((l) => stripAnsi(l).includes("GIF"));
            expect(row2Y).toBeGreaterThan(0);
            expect(panel.handleMouse({ type: "move", x: 5, y: row2Y })).toEqual({ handled: true, render: true });
            expect(panel.state.snapshot.selectedIndex).toBe(1);
            expect(panel.handleMouse({ type: "wheel", wheelDelta: -1 })).toEqual({ handled: true });
            expect(panel.state.snapshot.selectedIndex).toBe(0);
            expect(panel.handleMouse({ type: "click", button: "left", x: 5, y: row2Y })).toEqual({ handled: true });
          }),
      },
    } as unknown as ExtensionContext;

    await commands.get("image")!.handler("", interactiveCtx);
    expect(renderCalls).toBeGreaterThanOrEqual(2);
    expect(copiedImages).toHaveLength(1);
    expect(copiedImages[0]!.mimeType).toBe("image/gif");

    // session_tree force-closes open panel without copying
    copiedImages.length = 0;
    let panelResolved = false;
    const closingCtx = {
      mode: "tui",
      hasUI: true,
      cwd: root,
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries },
      ui: {
        notify: () => {},
        setStatus: () => {},
        custom: async <T,>(factory: (tui: { requestRender(): void; terminal?: { rows?: number } }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => TeaImagePickerPanel) =>
          new Promise<T>((resolveDone) => {
            const panel = factory({ requestRender: () => {}, terminal: { rows: 24 } }, THEME, {}, (v) => {
              panelResolved = true;
              resolveDone(v);
            });
            panel.render(80);
            for (const fn of handlers.get("session_tree") ?? []) fn({}, closingCtx);
          }),
      },
    } as unknown as ExtensionContext;
    await commands.get("image")!.handler("", closingCtx);
    expect(panelResolved).toBe(true);
    expect(copiedImages).toHaveLength(0);

    // Non-TUI fallback uses ui.select
    const selectCtx = {
      mode: "rpc",
      hasUI: true,
      cwd: root,
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries },
      ui: {
        notify: () => {},
        select: async (_title: string, options: string[]) => options[0],
      },
    } as unknown as ExtensionContext;
    await commands.get("image")!.handler("", selectCtx);
    expect(copiedImages).toHaveLength(1);
    expect(copiedImages[0]!.mimeType).toBe("image/png");
  });

  it("prevents overlapping async copy errors from clearing newer flashes and prevents index shift when an earlier local image disappears on reload", async () => {
    const root = makeTempDir();
    const teaHome = makeTempDir("tea-home-");
    const env = { ...process.env, TEA_HOME: teaHome };
    mkdirSync(join(root, "out"), { recursive: true });
    const firstFile = join(root, "out", "first.png");
    const secondFile = join(root, "out", "second.gif");
    writeFileSync(firstFile, TINY_PNG_BYTES);
    writeFileSync(secondFile, TINY_GIF_BYTES);

    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();
    const entryRenderers = new Map<string, Function>();
    const appended: Array<{ type: string; data: unknown }> = [];
    const notices: Array<{ msg: string; level?: string }> = [];
    const copied: ClipboardImageInput[] = [];
    const rejectors: Array<(err: Error) => void> = [];
    let callCount = 0;

    const pi = {
      on(ev: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      registerCommand() {},
      registerEntryRenderer(type: string, fn: Function) { entryRenderers.set(type, fn); },
      appendEntry(type: string, data: unknown) { appended.push({ type, data }); },
    } as unknown as ExtensionAPI;

    registerCodeBlockCopyExtension(
      pi,
      () => {},
      undefined,
      async (payload) => {
        callCount += 1;
        if (callCount === 1) {
          await new Promise<void>((_res, rej) => { rejectors.push(rej); });
        }
        copied.push(payload);
      },
      env,
    );

    const branchEntries: unknown[] = [
      { id: "u1", type: "message", message: { role: "user", content: "two files" } },
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "![First](out/first.png) and ![Second](out/second.gif)" }],
        },
      },
    ];
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: root,
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries },
      ui: { notify: (msg: string, level?: string) => notices.push({ msg, level }), setStatus: () => {} },
    } as unknown as ExtensionContext;

    for (const fn of handlers.get("turn_end") ?? []) {
      await fn({ message: (branchEntries[1] as { message: unknown }).message, messageEntryId: "a1" }, ctx);
    }

    const renderer = entryRenderers.get(CODEBLOCK_COPY_ENTRY_TYPE)!;
    const liveBar = renderer({ id: "c1", data: appended[0]!.data }, { expanded: false, outputPad: 1 }, THEME) as {
      render(w: number): string[];
      handleMouse(e: unknown): unknown;
    };
    const line = stripAnsi(liveBar.render(90)[0]!);
    // Start slow copy #1, then complete fast copy #2; late failure of #1 must NOT clear #2's [copied img #2 ✓] flash
    liveBar.handleMouse({ type: "click", button: "left", x: line.indexOf("[copy img #1") + 2, y: 0 });
    await Promise.resolve();
    liveBar.handleMouse({ type: "click", button: "left", x: line.indexOf("[copy img #2") + 2, y: 0 });
    await Promise.resolve();
    rejectors[0]?.(new Error("late failure"));
    await new Promise((r) => setTimeout(r, 10));
    expect(stripAnsi(liveBar.render(90)[0]!)).toContain("[copied img #2 ✓]");
    expect(copied).toHaveLength(1);
    expect(copied[0]!.mimeType).toBe("image/gif");

    // Delete first.png and reload entry: clicking slot #1 must report missing (NOT silently copy second.gif!), while slot #2 still copies second.gif
    rmSync(firstFile);
    copied.length = 0;
    notices.length = 0;
    const reloadedBar = renderer(
      { id: "c1", data: JSON.parse(JSON.stringify(appended[0]!.data)) },
      { expanded: false, outputPad: 1 },
      THEME,
    ) as {
      render(w: number): string[];
      handleMouse(e: unknown): unknown;
    };
    const reloadedLine = stripAnsi(reloadedBar.render(90)[0]!);
    reloadedBar.handleMouse({ type: "click", button: "left", x: reloadedLine.indexOf("[copy img #1") + 2, y: 0 });
    expect(copied).toHaveLength(0);
    expect(notices.some((n) => n.level === "warning" && n.msg.includes("no longer available"))).toBe(true);

    reloadedBar.handleMouse({ type: "click", button: "left", x: reloadedLine.indexOf("[copy img #2") + 2, y: 0 });
    await Promise.resolve();
    expect(copied).toHaveLength(1);
    expect(copied[0]!.mimeType).toBe("image/gif");
  });

  it("sanitizes terminal control and BiDi sequences from image copy error notifications", async () => {
    const root = makeTempDir();
    const teaHome = makeTempDir("tea-home-");
    const env = { ...process.env, TEA_HOME: teaHome };
    const evilName = "shot\x1b]52;c;evil\x07\u202e\x1b[31m.png";
    const evilPath = join(root, evilName);
    writeFileSync(evilPath, TINY_PNG_BYTES);

    // Core loader sanitizes untrusted local paths in failure messages (ENOENT + invalid raster bytes)
    rmSync(evilPath);
    const missingLoaded = loadExtractedImagePayload(
      {
        index: 1,
        label: "shot.png",
        origin: "path",
        mimeType: "image/png",
        source: { kind: "file", rawRef: evilName, resolvedPath: evilPath, canonicalPath: evilPath },
      },
      { cwd: root },
    );
    expect(missingLoaded.ok).toBe(false);
    if (!missingLoaded.ok) {
      expect(missingLoaded.error).toContain("Image file is no longer available:");
      expect(missingLoaded.error).not.toMatch(/[\x00-\x1f\x7f\u202a-\u202e]/);
      expect(missingLoaded.error).toContain("shot");
    }

    writeFileSync(evilPath, "not-an-image");
    const invalidLoaded = loadExtractedImagePayload(
      {
        index: 1,
        label: "shot.png",
        origin: "path",
        mimeType: "image/png",
        source: { kind: "file", rawRef: evilName, resolvedPath: evilPath, canonicalPath: evilPath },
      },
      { cwd: root },
    );
    expect(invalidLoaded.ok).toBe(false);
    if (!invalidLoaded.ok) {
      expect(invalidLoaded.error).toContain("File is not a supported raster image:");
      expect(invalidLoaded.error).not.toMatch(/[\x00-\x1f\x7f\u202a-\u202e]/);
      expect(invalidLoaded.error).toContain("shot");
    }

    // Both /image command and reply action bar sanitize clipboard/load failure errors
    const cleanFile = join(root, "diagram.png");
    writeFileSync(cleanFile, TINY_PNG_BYTES);
    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => unknown>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
    const entryRenderers = new Map<string, Function>();
    const appended: Array<{ type: string; data: unknown }> = [];
    const notices: Array<{ msg: string; level?: string }> = [];

    const pi = {
      on(ev: string, fn: (e: unknown, ctx: ExtensionContext) => unknown) {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) {
        commands.set(name, def);
      },
      registerEntryRenderer(type: string, fn: Function) { entryRenderers.set(type, fn); },
      appendEntry(type: string, data: unknown) { appended.push({ type, data }); },
    } as unknown as ExtensionAPI;

    registerCodeBlockCopyExtension(
      pi,
      () => {},
      undefined,
      async () => {
        throw new Error("xclip failed:\n\x1b]52;c;ZGF0YQ==\x07\x1b[31mboom\u202e");
      },
      env,
    );

    const branchEntries: unknown[] = [
      { id: "u1", type: "message", message: { role: "user", content: "show" } },
      {
        id: "a1",
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: "![Diagram](diagram.png)" }] },
      },
    ];
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: root,
      sessionManager: { getBranch: () => branchEntries, getEntries: () => branchEntries },
      ui: { notify: (msg: string, level?: string) => notices.push({ msg, level }), setStatus: () => {} },
    } as unknown as ExtensionContext;

    for (const fn of handlers.get("turn_end") ?? []) {
      await fn({ message: (branchEntries[1] as { message: unknown }).message, messageEntryId: "a1" }, ctx);
    }

    await commands.get("image")!.handler("latest", ctx);
    const bar = entryRenderers.get(CODEBLOCK_COPY_ENTRY_TYPE)!(
      { id: "c1", data: appended[0]!.data },
      { expanded: false, outputPad: 1 },
      THEME,
    ) as { render(w: number): string[]; handleMouse(e: unknown): unknown };
    const line = stripAnsi(bar.render(90)[0]!);
    bar.handleMouse({ type: "click", button: "left", x: line.indexOf("[copy img") + 2, y: 0 });
    await new Promise((r) => setTimeout(r, 10));

    const errorNotices = notices.filter((n) => n.level === "error");
    expect(errorNotices).toHaveLength(2);
    for (const notice of errorNotices) {
      expect(notice.msg).toContain("Copy image failed:");
      expect(notice.msg).toContain("boom");
      expect(notice.msg).not.toMatch(/[\x00-\x1f\x7f\u202a-\u202e]/);
    }
  });
});
