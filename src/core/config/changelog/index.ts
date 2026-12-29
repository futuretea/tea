import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { updateJsonObjectFileLocked } from "../../fs-atomic.js";
import { sanitizeTerminalInlineText } from "../../guard/terminal-sanitize.js";
import { readInstalledTeaVersion } from "../auto-update.js";

const SEMVER_CORE_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/i;
const RELEASE_HEADING_RE = /^##\s+\[?v?(\d+\.\d+\.\d+[^\s\]]*)\]?(?:\s*[-–—]\s*(.+))?$/i;
const UNRELEASED_HEADING_RE = /^##\s+\[?unreleased\]?(?:\s*[-–—]\s*(.+))?$/i;

export function normalizeChangelogVersion(raw: string): string {
  return sanitizeTerminalInlineText(raw).replace(/^v(?=\d)/i, "");
}

export interface TeaChangelogEntry {
  readonly version: string;
  readonly date?: string;
  readonly unreleased?: boolean;
  readonly lines: readonly string[];
}

export interface PendingTeaChangelog {
  readonly previousVersion: string;
  readonly currentVersion: string;
  readonly entries: readonly TeaChangelogEntry[];
}

/**
 * Resolves the bundled CHANGELOG.md at the root of the @futuretea/tea package.
 * Works identically from src/core/config/changelog/index.ts and dist/core/config/changelog/index.js.
 */
export function resolveBundledChangelogPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "CHANGELOG.md");
}

export function parseSemverCore(raw: string): readonly [number, number, number] | null {
  const match = SEMVER_CORE_RE.exec(raw.trim());
  if (!match?.[1] || !match[2] || !match[3]) return null;
  return [Number.parseInt(match[1], 10), Number.parseInt(match[2], 10), Number.parseInt(match[3], 10)];
}

export function compareSemverCore(a: string, b: string): number | null {
  const pa = parseSemverCore(a);
  const pb = parseSemverCore(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  }
  return 0;
}

function finalizeEntry(
  header: { version: string; date?: string; unreleased?: boolean },
  rawLines: string[],
): TeaChangelogEntry {
  let start = 0;
  let end = rawLines.length;
  while (start < end && rawLines[start] === "") start += 1;
  while (end > start && rawLines[end - 1] === "") end -= 1;
  return {
    version: header.version,
    ...(header.date ? { date: header.date } : {}),
    ...(header.unreleased ? { unreleased: true } : {}),
    lines: rawLines.slice(start, end),
  };
}

export function parseTeaChangelog(markdown: string): TeaChangelogEntry[] {
  const entries: TeaChangelogEntry[] = [];
  let current: { version: string; date?: string; unreleased?: boolean } | null = null;
  let currentLines: string[] = [];

  for (const rawLine of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    const clean = sanitizeTerminalInlineText(rawLine).trimEnd();
    if (clean.startsWith("## ")) {
      if (current && currentLines.some((l) => l.length > 0)) {
        entries.push(finalizeEntry(current, currentLines));
      }
      const rel = RELEASE_HEADING_RE.exec(clean);
      const unrel = rel ? null : UNRELEASED_HEADING_RE.exec(clean);
      if (rel?.[1]) {
        const date = rel[2]?.trim();
        current = { version: rel[1].trim(), ...(date ? { date } : {}) };
        currentLines = [];
      } else if (unrel) {
        current = { version: "Unreleased", unreleased: true };
        currentLines = [];
      } else {
        current = null;
        currentLines = [];
      }
      continue;
    }
    if (current) currentLines.push(clean.trimStart() === "" ? "" : clean);
  }

  if (current && currentLines.some((l) => l.length > 0)) {
    entries.push(finalizeEntry(current, currentLines));
  }
  return entries;
}

export function readBundledTeaChangelog(changelogPath: string = resolveBundledChangelogPath()): TeaChangelogEntry[] {
  if (!existsSync(changelogPath)) return [];
  try {
    return parseTeaChangelog(readFileSync(changelogPath, "utf8"));
  } catch {
    return [];
  }
}

export function selectNewTeaChangelogEntries(
  entries: readonly TeaChangelogEntry[],
  lastSeenVersion: string,
  currentVersion: string,
): TeaChangelogEntry[] {
  const last = parseSemverCore(lastSeenVersion);
  const curr = parseSemverCore(currentVersion);
  if (!last || !curr) return [];
  return entries.filter((entry) => {
    if (entry.unreleased) return false;
    const gtLast = compareSemverCore(entry.version, lastSeenVersion);
    const lteCurr = compareSemverCore(entry.version, currentVersion);
    return gtLast !== null && gtLast > 0 && lteCurr !== null && lteCurr <= 0;
  });
}

export function filterTeaChangelogEntries(
  entries: readonly TeaChangelogEntry[],
  query?: string,
): TeaChangelogEntry[] {
  const trimmed = query?.trim();
  if (!trimmed) return [...entries];
  const needle = trimmed.replace(/^v(?=\d)/i, "").toLowerCase();
  const byVersion = entries.filter(
    (entry) => entry.version.toLowerCase().includes(needle) || (entry.date?.toLowerCase().includes(needle) ?? false),
  );
  if (byVersion.length > 0) return byVersion;
  return entries.filter((entry) => entry.lines.some((line) => line.toLowerCase().includes(needle)));
}

export function formatTeaChangelogPlainText(
  entries: readonly TeaChangelogEntry[],
  query?: string,
): string {
  const filtered = filterTeaChangelogEntries(entries, query);
  if (filtered.length === 0) {
    return query?.trim()
      ? `No Tea changelog entries matched "${sanitizeTerminalInlineText(query.trim())}".`
      : "No Tea changelog entries available.";
  }
  return filtered
    .map((entry) => {
      const version = normalizeChangelogVersion(entry.version);
      const date = entry.date ? sanitizeTerminalInlineText(entry.date) : "";
      const heading = entry.unreleased ? "Unreleased" : `v${version}${date ? ` (${date})` : ""}`;
      return [heading, ...entry.lines].join("\n");
    })
    .join("\n\n");
}

/**
 * Checks whether Tea upgraded since the last fresh TUI launch for `teaHome` and atomically
 * records the current version in `<TEA_HOME>/update-state.json`.
 * - Fresh installs (no saved `lastChangelogVersion`) silently record the current version.
 * - Upgrades return the new entries `(lastChangelogVersion, currentVersion]` once.
 * - Same version, downgrades, or symlink/lock errors return `null` without throwing.
 */
export async function consumePendingTeaChangelog(options: {
  readonly teaHome: string;
  readonly currentVersion?: string;
  readonly changelogPath?: string;
}): Promise<PendingTeaChangelog | null> {
  const rawCurrent = (options.currentVersion ?? readInstalledTeaVersion()).trim();
  if (!parseSemverCore(rawCurrent)) return null;
  const currentVersion = normalizeChangelogVersion(rawCurrent);

  const statePath = join(options.teaHome, "update-state.json");
  const res = await updateJsonObjectFileLocked<string | null>({
    filePath: statePath,
    allowCorruptFallback: true,
    mutate: (raw) => {
      const prevRaw = typeof raw.lastChangelogVersion === "string" ? raw.lastChangelogVersion.trim() : "";
      if (!prevRaw) {
        return { next: { ...raw, lastChangelogVersion: currentVersion }, result: null };
      }
      const cmp = compareSemverCore(currentVersion, prevRaw);
      if (cmp === null) {
        return { next: { ...raw, lastChangelogVersion: currentVersion }, result: null };
      }
      if (cmp <= 0) {
        return { result: null };
      }
      return {
        next: { ...raw, lastChangelogVersion: currentVersion },
        result: normalizeChangelogVersion(prevRaw),
      };
    },
  });

  if (!res.ok || !res.result) return null;
  const entries = selectNewTeaChangelogEntries(
    readBundledTeaChangelog(options.changelogPath),
    res.result,
    currentVersion,
  );
  if (entries.length === 0) return null;
  return { previousVersion: res.result, currentVersion, entries };
}
