import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

export const HTML_VIEW_CHROME_BIN_ENV = "TEA_HTML_VIEW_CHROME_BIN";

export interface BrowserDetectResultOk {
  readonly ok: true;
  readonly executablePath: string;
  readonly browserName: string;
}

export interface BrowserDetectResultErr {
  readonly ok: false;
  readonly message: string;
}

export type BrowserDetectResult = BrowserDetectResultOk | BrowserDetectResultErr;

export interface BrowserDetectOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly isExecutableFile?: (filePath: string) => boolean;
}

interface BrowserCandidate {
  readonly name: string;
  readonly path: string;
}

function defaultIsExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (platform === "win32") return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function darwinCandidates(env: NodeJS.ProcessEnv): BrowserCandidate[] {
  const home = env.HOME?.trim();
  const prefixes = home ? ["/Applications", join(home, "Applications")] : ["/Applications"];
  const apps: ReadonlyArray<readonly [string, string]> = [
    ["Google Chrome", "Google Chrome.app/Contents/MacOS/Google Chrome"],
    ["Chromium", "Chromium.app/Contents/MacOS/Chromium"],
    ["Microsoft Edge", "Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
    ["Brave Browser", "Brave Browser.app/Contents/MacOS/Brave Browser"],
    ["Google Chrome Canary", "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"],
  ];
  const results: BrowserCandidate[] = [];
  for (const prefix of prefixes) {
    for (const [name, rel] of apps) {
      results.push({ name, path: join(prefix, rel) });
    }
  }
  return results;
}

function win32Candidates(env: NodeJS.ProcessEnv): BrowserCandidate[] {
  const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(
    (item): item is string => typeof item === "string" && item.trim().length > 0,
  );
  const rels: ReadonlyArray<readonly [string, string]> = [
    ["Google Chrome", "Google\\Chrome\\Application\\chrome.exe"],
    ["Microsoft Edge", "Microsoft\\Edge\\Application\\msedge.exe"],
    ["Brave Browser", "BraveSoftware\\Brave-Browser\\Application\\brave.exe"],
    ["Chromium", "Chromium\\Application\\chrome.exe"],
  ];
  const results: BrowserCandidate[] = [];
  for (const root of roots) {
    for (const [name, rel] of rels) {
      results.push({ name, path: join(root, rel) });
    }
  }
  return results;
}

function pathCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): BrowserCandidate[] {
  const rawPath = env.PATH ?? "";
  if (!rawPath) return [];
  const dirs = rawPath.split(delimiter).filter(Boolean);
  const names: ReadonlyArray<readonly [string, string]> =
    platform === "win32"
      ? [
          ["Google Chrome", "chrome.exe"],
          ["Microsoft Edge", "msedge.exe"],
          ["Chromium", "chromium.exe"],
        ]
      : [
          ["Google Chrome", "google-chrome"],
          ["Google Chrome", "google-chrome-stable"],
          ["Chromium", "chromium"],
          ["Chromium", "chromium-browser"],
          ["Microsoft Edge", "microsoft-edge"],
          ["Microsoft Edge", "microsoft-edge-stable"],
          ["Brave Browser", "brave-browser"],
        ];
  const results: BrowserCandidate[] = [];
  for (const [name, bin] of names) {
    for (const dir of dirs) {
      results.push({ name, path: join(dir, bin) });
    }
  }
  return results;
}

export function detectSystemChromium(options: BrowserDetectOptions = {}): BrowserDetectResult {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const isExecutable =
    options.isExecutableFile ?? ((filePath: string) => defaultIsExecutableFile(filePath, platform));

  const override = env[HTML_VIEW_CHROME_BIN_ENV]?.trim();
  if (override) {
    if (isExecutable(override)) {
      return { ok: true, executablePath: override, browserName: "Custom Chromium" };
    }
    return {
      ok: false,
      message: `${HTML_VIEW_CHROME_BIN_ENV} points to a missing or non-executable file: ${override}`,
    };
  }

  const candidates: BrowserCandidate[] =
    platform === "darwin"
      ? [...darwinCandidates(env), ...pathCandidates(env, platform)]
      : platform === "win32"
        ? [...win32Candidates(env), ...pathCandidates(env, platform)]
        : pathCandidates(env, platform);

  for (const candidate of candidates) {
    if (isExecutable(candidate.path)) {
      return { ok: true, executablePath: candidate.path, browserName: candidate.name };
    }
  }

  return {
    ok: false,
    message: [
      "No locally installed Chromium-based browser (Chrome, Chromium, Edge, or Brave) was found.",
      `Install Google Chrome / Chromium or set ${HTML_VIEW_CHROME_BIN_ENV}=/path/to/chrome to use terminal HTML view.`,
    ].join(" "),
  };
}
