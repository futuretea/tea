import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as fsAtomic from "../../src/core/fs-atomic.js";
import * as pkgRoot from "../../src/index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "tea-fs-atomic-test-"): string {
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

describe("fs-atomic primitives", () => {
  it("keeps public package root exports from fs-atomic unchanged (4 original functions only)", () => {
    expect(typeof pkgRoot.createIfMissingAtomicWx).toBe("function");
    expect(typeof pkgRoot.atomicWriteJsonFile).toBe("function");
    expect(typeof pkgRoot.copyFileAtomicWithMode).toBe("function");
    expect(typeof pkgRoot.acquireFileLockWithBackoff).toBe("function");
    expect("atomicWriteTextFile" in pkgRoot).toBe(false);
    expect("writeFileExclusive" in pkgRoot).toBe(false);
    expect("updateJsonObjectFileLocked" in pkgRoot).toBe(false);
    expect("validateRegularFileNoSymlink" in pkgRoot).toBe(false);
  });

  it("validateRegularFileNoSymlink allows missing/regular files and refuses symlinks and directories", () => {
    const dir = makeTempDir();
    const missing = join(dir, "missing.json");
    const regular = join(dir, "regular.json");
    const subDir = join(dir, "subdir");
    const target = join(dir, "target.json");
    const link = join(dir, "link.json");

    writeFileSync(regular, "{}\n", "utf8");
    writeFileSync(target, "{}\n", "utf8");
    mkdirSync(subDir);
    symlinkSync(target, link);

    expect(fsAtomic.validateRegularFileNoSymlink(missing)).toEqual({ ok: true });
    expect(fsAtomic.validateRegularFileNoSymlink(regular)).toEqual({ ok: true });
    expect(fsAtomic.validateRegularFileNoSymlink(subDir).ok).toBe(false);
    const linkRes = fsAtomic.validateRegularFileNoSymlink(link);
    expect(linkRes.ok).toBe(false);
    if (!linkRes.ok) expect(linkRes.error).toMatch(/symlink/i);
  });

  it("preserves corrupt, empty (when disallowed), or non-object JSON bytes without overwriting", async () => {
    const dir = makeTempDir();
    const corruptPath = join(dir, "corrupt.json");
    const arrayPath = join(dir, "array.json");
    const emptyPath = join(dir, "empty.json");

    const corruptBytes = "{ not valid json !!!\n";
    const arrayBytes = "[1, 2, 3]\n";
    writeFileSync(corruptPath, corruptBytes, "utf8");
    writeFileSync(arrayPath, arrayBytes, "utf8");
    writeFileSync(emptyPath, "", "utf8");

    const corruptRes = await fsAtomic.updateJsonObjectFileLocked({
      filePath: corruptPath,
      mutate: (cur) => ({ next: { ...cur, touched: true }, result: true }),
    });
    expect(corruptRes.ok).toBe(false);
    if (!corruptRes.ok) expect(corruptRes.stage).toBe("parse");
    expect(readFileSync(corruptPath, "utf8")).toBe(corruptBytes);

    const arrayRes = await fsAtomic.updateJsonObjectFileLocked({
      filePath: arrayPath,
      mutate: (cur) => ({ next: { ...cur, touched: true }, result: true }),
    });
    expect(arrayRes.ok).toBe(false);
    if (!arrayRes.ok) expect(arrayRes.stage).toBe("parse");
    expect(readFileSync(arrayPath, "utf8")).toBe(arrayBytes);

    const emptyDisallowedRes = await fsAtomic.updateJsonObjectFileLocked({
      filePath: emptyPath,
      allowEmptyAsObject: false,
      mutate: (cur) => ({ next: { ...cur, touched: true }, result: true }),
    });
    expect(emptyDisallowedRes.ok).toBe(false);
    if (!emptyDisallowedRes.ok) expect(emptyDisallowedRes.stage).toBe("parse");
    expect(readFileSync(emptyPath, "utf8")).toBe("");

    // Default allowEmptyAsObject=true treats empty file as {}
    const emptyAllowedRes = await fsAtomic.updateJsonObjectFileLocked({
      filePath: emptyPath,
      mutate: (cur) => ({ next: { ...cur, seeded: 1 }, result: "ok" }),
    });
    expect(emptyAllowedRes).toEqual({ ok: true, result: "ok", wrote: true });
    expect(JSON.parse(readFileSync(emptyPath, "utf8"))).toEqual({ seeded: 1 });

    // allowCorruptFallback=true recovers best-effort cache file
    const fallbackRes = await fsAtomic.updateJsonObjectFileLocked({
      filePath: corruptPath,
      allowCorruptFallback: true,
      mutate: (cur) => ({ next: { ...cur, recovered: true }, result: "recovered" }),
    });
    expect(fallbackRes).toEqual({ ok: true, result: "recovered", wrote: true });
    expect(JSON.parse(readFileSync(corruptPath, "utf8"))).toEqual({ recovered: true });
  });

  it("refuses symlinked parent directory, target file, and lock-wait TOCTOU symlink without modifying target", async () => {
    const dir = makeTempDir();
    const externalDir = makeTempDir("tea-fs-atomic-ext-");
    const externalFile = join(externalDir, "secret.json");
    const sentinel = '{"keep":"untouched"}\n';
    writeFileSync(externalFile, sentinel, "utf8");

    // 1. Symlinked target file
    const linkTarget = join(dir, "settings.json");
    symlinkSync(externalFile, linkTarget);
    const resTarget = await fsAtomic.updateJsonObjectFileLocked({
      filePath: linkTarget,
      mutate: (cur) => ({ next: { ...cur, pwned: true }, result: true }),
    });
    expect(resTarget.ok).toBe(false);
    if (!resTarget.ok) expect(resTarget.stage).toBe("path");
    expect(readFileSync(externalFile, "utf8")).toBe(sentinel);

    // 2. Symlinked parent directory
    const linkDir = join(dir, "linked-home");
    symlinkSync(externalDir, linkDir);
    const resDir = await fsAtomic.updateJsonObjectFileLocked({
      filePath: join(linkDir, "secret.json"),
      mutate: (cur) => ({ next: { ...cur, pwned: true }, result: true }),
    });
    expect(resDir.ok).toBe(false);
    if (!resDir.ok) expect(resDir.stage).toBe("path");
    expect(readFileSync(externalFile, "utf8")).toBe(sentinel);

    // 3. Zero-hook TOCTOU: replace regular file with symlink while another holder owns the lock
    const toctouPath = join(dir, "toctou.json");
    writeFileSync(toctouPath, '{"v":1}\n', "utf8");
    const release = await fsAtomic.acquireFileLockWithBackoff(toctouPath);
    const pendingUpdate = fsAtomic.updateJsonObjectFileLocked({
      filePath: toctouPath,
      mutate: (cur) => ({ next: { ...cur, v: 2 }, result: true }),
    });
    // Allow pendingUpdate to pass pre-check and begin backoff waiting on the lock
    await new Promise((r) => setTimeout(r, 40));
    unlinkSync(toctouPath);
    symlinkSync(externalFile, toctouPath);
    release();

    const toctouRes = await pendingUpdate;
    expect(toctouRes.ok).toBe(false);
    if (!toctouRes.ok) expect(toctouRes.stage).toBe("path");
    expect(lstatSync(toctouPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(externalFile, "utf8")).toBe(sentinel);
  });

  it("serializes concurrent locked JSON updates without losing keys", async () => {
    const dir = makeTempDir();
    const statePath = join(dir, "shared.json");

    const results = await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        fsAtomic.updateJsonObjectFileLocked({
          filePath: statePath,
          mutate: (cur) => ({
            next: { ...cur, [`k${idx}`]: idx },
            result: idx,
          }),
        }),
      ),
    );

    for (const res of results) {
      expect(res.ok).toBe(true);
    }
    const finalObj = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, number>;
    for (let idx = 0; idx < 8; idx += 1) {
      expect(finalObj[`k${idx}`]).toBe(idx);
    }

    // Skips write when mutate returns next: undefined
    const noWrite = await fsAtomic.updateJsonObjectFileLocked({
      filePath: statePath,
      mutate: () => ({ result: "noop" }),
    });
    expect(noWrite).toEqual({ ok: true, result: "noop", wrote: false });
  });

  it("cleans up temp file on atomic write failure and rejects existing file on writeFileExclusive", () => {
    const dir = makeTempDir();

    // atomicWriteTextFile succeeds with mode and atomicWriteJsonFile delegates cleanly
    const textPath = join(dir, "nested", "note.txt");
    fsAtomic.atomicWriteTextFile(textPath, "hello\n", { dirMode: 0o700, mode: 0o600 });
    expect(readFileSync(textPath, "utf8")).toBe("hello\n");
    if (process.platform !== "win32") {
      expect(statSync(textPath).mode & 0o777).toBe(0o600);
    }

    // Rename failure (destination is a directory) leaves zero leftover .tmp files
    const dirTarget = join(dir, "occupied-dir");
    mkdirSync(dirTarget);
    expect(() => fsAtomic.atomicWriteTextFile(dirTarget, "fail\n")).toThrow(/EISDIR|EPERM|EACCES|ENOTEMPTY|rename/i);
    const leftoverTmp = readdirSync(dir).filter((f) => f.endsWith(".tmp"));
    expect(leftoverTmp).toEqual([]);

    // writeFileExclusive creates new file and refuses EEXIST without clobbering
    const exclPath = join(dir, "exclusive.md");
    fsAtomic.writeFileExclusive(exclPath, "first\n", 0o600);
    expect(existsSync(exclPath)).toBe(true);
    expect(readFileSync(exclPath, "utf8")).toBe("first\n");
    expect(() => fsAtomic.writeFileExclusive(exclPath, "second\n", 0o600)).toThrow(/EEXIST/);
    expect(readFileSync(exclPath, "utf8")).toBe("first\n");
  });

  it("enforces atomic, corrupt-safe, symlink-safe, no-op, and lock-contention guarantees in updateJsonObjectFileLockedSync", async () => {
    const dir = makeTempDir();
    const syncPath = join(dir, "nested", "sync-state.json");

    // 1. Creates new JSON file with 0600 mode and skips disk write on next: undefined
    const created = fsAtomic.updateJsonObjectFileLockedSync({
      filePath: syncPath,
      mutate: (cur) => ({ next: { ...cur, count: 1 }, result: "created" }),
    });
    expect(created).toEqual({ ok: true, result: "created", wrote: true });
    expect(JSON.parse(readFileSync(syncPath, "utf8"))).toEqual({ count: 1 });
    if (process.platform !== "win32") {
      expect(statSync(syncPath).mode & 0o777).toBe(0o600);
    }

    const noop = fsAtomic.updateJsonObjectFileLockedSync({
      filePath: syncPath,
      mutate: () => ({ result: "unchanged" }),
    });
    expect(noop).toEqual({ ok: true, result: "unchanged", wrote: false });

    // 2. Refuses corrupt JSON without overwriting (allowCorruptFallback=false)
    const corruptPath = join(dir, "corrupt-sync.json");
    writeFileSync(corruptPath, "{broken", "utf8");
    const corruptRes = fsAtomic.updateJsonObjectFileLockedSync({
      filePath: corruptPath,
      allowCorruptFallback: false,
      mutate: (cur) => ({ next: { ...cur, ok: true }, result: true }),
    });
    expect(corruptRes.ok).toBe(false);
    if (!corruptRes.ok) expect(corruptRes.stage).toBe("parse");
    expect(readFileSync(corruptPath, "utf8")).toBe("{broken");

    // 3. Respects allowEmptyAsObject=false vs true
    const emptyPath = join(dir, "empty-sync.json");
    writeFileSync(emptyPath, "   \n", "utf8");
    const rejectEmpty = fsAtomic.updateJsonObjectFileLockedSync({
      filePath: emptyPath,
      allowEmptyAsObject: false,
      mutate: (cur) => ({ next: { ...cur, ok: true }, result: true }),
    });
    expect(rejectEmpty.ok).toBe(false);
    if (!rejectEmpty.ok) expect(rejectEmpty.stage).toBe("parse");

    const allowEmpty = fsAtomic.updateJsonObjectFileLockedSync({
      filePath: emptyPath,
      allowEmptyAsObject: true,
      mutate: (cur) => ({ next: { ...cur, ok: true }, result: true }),
    });
    expect(allowEmpty).toEqual({ ok: true, result: true, wrote: true });

    // 4. Refuses symlinked target AND symlinked parent directory
    const outsideDir = makeTempDir();
    const outsideFile = join(outsideDir, "outside.json");
    writeFileSync(outsideFile, '{"keep":true}\n', "utf8");
    const symTarget = join(dir, "sym-sync.json");
    symlinkSync(outsideFile, symTarget);
    const symTargetRes = fsAtomic.updateJsonObjectFileLockedSync({
      filePath: symTarget,
      symlinkPolicy: "refuse",
      mutate: (cur) => ({ next: { ...cur, hacked: true }, result: true }),
    });
    expect(symTargetRes.ok).toBe(false);
    if (!symTargetRes.ok) expect(symTargetRes.stage).toBe("path");
    expect(readFileSync(outsideFile, "utf8")).toBe('{"keep":true}\n');

    const symParent = join(dir, "sym-parent");
    symlinkSync(outsideDir, symParent);
    const symParentRes = fsAtomic.updateJsonObjectFileLockedSync({
      filePath: join(symParent, "child.json"),
      symlinkPolicy: "refuse",
      mutate: (cur) => ({ next: { ...cur, hacked: true }, result: true }),
    });
    expect(symParentRes.ok).toBe(false);
    if (!symParentRes.ok) expect(symParentRes.stage).toBe("path");
    expect(existsSync(join(outsideDir, "child.json"))).toBe(false);

    // 5. Lock contention exhaustion returns stage: "lock" cleanly
    const release = await fsAtomic.acquireFileLockWithBackoff(syncPath);
    try {
      const contended = fsAtomic.updateJsonObjectFileLockedSync({
        filePath: syncPath,
        mutate: (cur) => ({ next: { ...cur, count: 2 }, result: true }),
      });
      expect(contended.ok).toBe(false);
      if (!contended.ok) expect(contended.stage).toBe("lock");
    } finally {
      release();
    }
  });
});
