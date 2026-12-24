import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { measureVisibleWidth } from "../../src/core/tui-footer.js";
import {
  decodeNovelBuffer,
  isNovelChapterHeading,
  loadNovelFile,
  parseNovelText,
  wrapChapterLines,
  wrapNovelLine,
} from "../../src/core/tui/novel/parser.js";
import {
  readNovelShelf,
  removeNovelShelfEntry,
  resolveNovelStatePath,
  resolveUserNovelPath,
  saveNovelProgress,
} from "../../src/core/tui/novel/store.js";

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

describe("Novel parser & TOC extraction", () => {
  it("recognizes Chinese and English chapter headings while rejecting long prose", () => {
    expect(isNovelChapterHeading("第一章 风起云涌")).toBe(true);
    expect(isNovelChapterHeading("  第123回 江湖夜雨  ")).toBe(true);
    expect(isNovelChapterHeading("楔子 初雪")).toBe(true);
    expect(isNovelChapterHeading("Chapter 12: The Return")).toBe(true);
    expect(isNovelChapterHeading("普通的段落内容，第一句话而已。")).toBe(false);
    expect(isNovelChapterHeading(`第一章 ${"很长的正文".repeat(30)}`)).toBe(false);
  });

  it("extracts preface + chapters and strips ANSI/BiDi control escapes", () => {
    const raw = [
      "作者简介：一段卷首语",
      "",
      "第一章 \x1b[31m初遇\x1b[0m",
      "茶烟袅袅\u202e恶意反转\x1b]0;title\x07继续阅读",
      "",
      "第二章 重逢",
      "夜深人静。",
    ].join("\r\n");

    const novel = parseNovelText(raw, "/books/山茶记.txt", "utf-8");
    expect(novel.title).toBe("山茶记");
    expect(novel.generatedToc).toBe(false);
    expect(novel.chapters.map((c) => c.title)).toEqual(["序 / 卷首", "第一章 初遇", "第二章 重逢"]);
    expect(novel.lines[3]).toBe("茶烟袅袅恶意反转继续阅读");
  });

  it("generates balanced virtual TOC sections when no headings exist", () => {
    const raw = Array.from({ length: 260 }, (_, i) => `这是第 ${i + 1} 行正文内容。`).join("\n");
    const novel = parseNovelText(raw, "/books/随笔.txt", "utf-8");
    expect(novel.generatedToc).toBe(true);
    expect(novel.chapters.length).toBe(3);
    expect(novel.chapters[0]?.title).toContain("第 1 节");
    expect(novel.chapters[2]?.endLine).toBe(260);
  });

  it("decodes UTF-8 BOM and GB18030 Chinese bytes accurately", () => {
    // UTF-8 with BOM
    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("第一章 茶香", "utf8")]);
    const resUtf8 = decodeNovelBuffer(utf8Bom);
    expect(resUtf8.encoding).toBe("utf-8");
    expect(resUtf8.text).toBe("第一章 茶香");

    // GB18030 / GBK bytes for "第一章" = B5 DA D2 BB D5 C2
    const gbkBytes = Uint8Array.from([0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2]);
    const resGb = decodeNovelBuffer(gbkBytes);
    expect(resGb.encoding).toBe("gb18030");
    expect(resGb.text).toBe("第一章");
  });

  it("rejects directories and binary files with NUL bytes", () => {
    const dir = makeTempDir("tea-novel-bin-");
    expect(loadNovelFile(dir).ok).toBe(false);

    const binPath = join(dir, "fake.txt");
    writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    const loaded = loadNovelFile(binPath);
    expect(loaded.ok).toBe(false);
    if (!loaded.ok) expect(loaded.error).toContain("binary");
  });

  it("wraps CJK lines strictly within target terminal column width", () => {
    const line = "一盏清茶半卷书，窗外微雨落青石板，正是偷得浮生半日闲的好时光。";
    const wrapped = wrapNovelLine(line, 20);
    expect(wrapped.length).toBeGreaterThan(2);
    for (const part of wrapped) {
      expect(measureVisibleWidth(part)).toBeLessThanOrEqual(20);
    }

    const novel = parseNovelText(`第一章 开始\n${line}`, "/tmp/book.txt");
    const chLines = wrapChapterLines(novel, 0, 18);
    for (const part of chLines) {
      expect(measureVisibleWidth(part)).toBeLessThanOrEqual(18);
    }
  });
});

describe("Novel bookshelf store", () => {
  it("resolves ~/ and relative paths and persists/removes shelf entries atomically", async () => {
    expect(resolveUserNovelPath("~/books/a.txt", "/work", "/home/u")).toBe("/home/u/books/a.txt");
    expect(resolveUserNovelPath('"./story.txt"', "/work", "/home/u")).toBe("/work/story.txt");

    const teaHome = makeTempDir("tea-novel-store-");
    expect(readNovelShelf(teaHome)).toEqual([]);

    await saveNovelProgress(teaHome, {
      path: "/books/one.txt",
      title: "one",
      chapterIndex: 2,
      chapterTitle: "第三章",
      lineOffset: 10,
      totalChapters: 10,
      percent: 25,
      updatedAt: "2026-12-24T00:00:00.000Z",
    });
    await saveNovelProgress(teaHome, {
      path: "/books/two.txt",
      title: "two",
      chapterIndex: 0,
      chapterTitle: "第一章",
      lineOffset: 0,
      totalChapters: 5,
      percent: 0,
      updatedAt: "2026-12-24T00:01:00.000Z",
    });

    const shelf = readNovelShelf(teaHome);
    expect(shelf.map((s) => s.title)).toEqual(["two", "one"]);

    await removeNovelShelfEntry(teaHome, "/books/two.txt");
    expect(readNovelShelf(teaHome).map((s) => s.title)).toEqual(["one"]);

    // Corrupt JSON is preserved without clobbering
    const statePath = resolveNovelStatePath(teaHome);
    writeFileSync(statePath, "{corrupt", "utf8");
    expect(readNovelShelf(teaHome)).toEqual([]);
    await saveNovelProgress(teaHome, {
      path: "/books/three.txt",
      title: "three",
      chapterIndex: 0,
      chapterTitle: "",
      lineOffset: 0,
      totalChapters: 1,
      percent: 0,
      updatedAt: "2026-12-24T00:02:00.000Z",
    });
    expect(readFileSync(statePath, "utf8")).toBe("{corrupt");

    // Symlink target is refused on both read and write
    const symHome = makeTempDir("tea-novel-sym-");
    const victim = join(symHome, "victim.json");
    writeFileSync(victim, '{"books":[{"path":"/secret","title":"secret"}]}\n', "utf8");
    symlinkSync(victim, resolveNovelStatePath(symHome));
    expect(readNovelShelf(symHome)).toEqual([]);
    await saveNovelProgress(symHome, {
      path: "/books/x.txt",
      title: "x",
      chapterIndex: 0,
      chapterTitle: "",
      lineOffset: 0,
      totalChapters: 1,
      percent: 0,
      updatedAt: "2026-12-24T00:03:00.000Z",
    });
    expect(readFileSync(victim, "utf8")).toBe('{"books":[{"path":"/secret","title":"secret"}]}\n');

    // Non-regular file (directory) is rejected cleanly via fd fstat
    const dirRes = loadNovelFile(symHome);
    expect(dirRes.ok).toBe(false);
    if (!dirRes.ok) expect(dirRes.error).toContain("Not a regular file");
  });
});
