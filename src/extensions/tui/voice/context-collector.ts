import { execFile } from "node:child_process";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveEffectiveConfigCached } from "../../../core/config/config-cache.js";
import { resolveTeaHome } from "../../../core/config/paths/tea-paths.js";
import type { VoicePolishStyle } from "../../../core/config-schema.js";
import { scrubSubprocessEnv } from "../../../core/guard/subprocess-env.js";
import {
  type PromptSuggestionContextEntryLike,
  type PromptSuggestionSessionState,
  type PromptSuggestionSkillInfo,
  extractLastTurnActionFootprint,
} from "../../../core/suggestion/suggestion-context.js";
import { readSuggestionBranchEntries } from "../../../core/suggestion/suggestion-runtime.js";
import { buildSttHotwordPrompt, resolveAutoPolishStyle } from "../../../core/tui/voice/polish-prompt.js";
import {
  collectAvailableSkillsForSuggestion,
  collectSessionStateForSuggestion,
} from "../prompt-suggestion-commands.js";

const GIT_STATUS_TIMEOUT_MS = 250;
const GIT_STATUS_MAX_BUFFER = 32 * 1024;
const MAX_GIT_HINT_PATHS = 16;

export interface CollectedVoicePolishContext {
  readonly style: VoicePolishStyle;
  readonly entries: readonly PromptSuggestionContextEntryLike[];
  readonly workspacePaths: readonly string[];
  readonly availableSkills: readonly PromptSuggestionSkillInfo[];
  readonly sessionState: PromptSuggestionSessionState;
  readonly dictionary: readonly string[];
  readonly allowedSkillNames: ReadonlySet<string>;
}

export function parseGitPorcelainPaths(stdout: string, maxPaths = MAX_GIT_HINT_PATHS): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/u)) {
    if (out.length >= maxPaths) break;
    if (line.length < 4) continue;
    let rel = line.slice(3).trim();
    const arrowIdx = rel.indexOf(" -> ");
    if (arrowIdx >= 0) rel = rel.slice(arrowIdx + 4).trim();
    if (rel.startsWith('"') && rel.endsWith('"') && rel.length >= 2) {
      rel = rel.slice(1, -1);
    }
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    out.push(rel);
  }
  return out;
}

export function collectWorkspaceHintPaths(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  extraScrubEnvKeys?: readonly (string | undefined)[],
): Promise<string[]> {
  if (!cwd) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      "git",
      ["--no-optional-locks", "status", "--porcelain=v1"],
      {
        cwd,
        shell: false,
        timeout: GIT_STATUS_TIMEOUT_MS,
        maxBuffer: GIT_STATUS_MAX_BUFFER,
        env: { ...scrubSubprocessEnv(env, extraScrubEnvKeys), GIT_OPTIONAL_LOCKS: "0" },
      },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        resolve(parseGitPorcelainPaths(String(stdout)));
      },
    );
  });
}

export async function collectVoicePolishContext(args: {
  readonly pi: ExtensionAPI;
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly rawText: string;
  readonly explicitStyle?: VoicePolishStyle;
  readonly prefetchedWorkspacePaths?: readonly string[];
  readonly collectGitPaths?: (cwd: string, env: NodeJS.ProcessEnv) => Promise<string[]>;
}): Promise<CollectedVoicePolishContext> {
  const { pi, ctx, env, rawText, explicitStyle, prefetchedWorkspacePaths } = args;
  const voiceCfg = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env).effective.voice;
  const entries = readSuggestionBranchEntries(ctx);
  const availableSkills = collectAvailableSkillsForSuggestion(pi, ctx.cwd, env);
  const sessionState = collectSessionStateForSuggestion(ctx, entries, env);
  const workspacePaths = prefetchedWorkspacePaths
    ? [...prefetchedWorkspacePaths]
    : await (args.collectGitPaths ?? ((c, e) => collectWorkspaceHintPaths(c, e, [voiceCfg.stt.apiKeyEnv])))(
        ctx.cwd,
        env,
      );
  const style = resolveAutoPolishStyle(voiceCfg.polishStyle, rawText, sessionState.planPhase, explicitStyle);
  return {
    style,
    entries,
    workspacePaths,
    availableSkills,
    sessionState,
    dictionary: voiceCfg.dictionary,
    allowedSkillNames: new Set(availableSkills.map((s) => s.name)),
  };
}

export async function collectVoiceSttHotwordPrompt(args: {
  readonly ctx: ExtensionContext;
  readonly env: NodeJS.ProcessEnv;
  readonly prefetchedWorkspacePaths?: readonly string[];
  readonly collectGitPaths?: (cwd: string, env: NodeJS.ProcessEnv) => Promise<string[]>;
}): Promise<string | undefined> {
  const { ctx, env, prefetchedWorkspacePaths } = args;
  const voiceCfg = resolveEffectiveConfigCached(resolveTeaHome(env), ctx.cwd, env).effective.voice;
  const entries = readSuggestionBranchEntries(ctx);
  const footprint = extractLastTurnActionFootprint(entries);
  const gitPaths = prefetchedWorkspacePaths
    ? [...prefetchedWorkspacePaths]
    : await (args.collectGitPaths ?? ((c, e) => collectWorkspaceHintPaths(c, e, [voiceCfg.stt.apiKeyEnv])))(
        ctx.cwd,
        env,
      );
  return buildSttHotwordPrompt({
    dictionary: voiceCfg.dictionary,
    workspacePaths: [...(footprint?.editedPaths ?? []), ...gitPaths],
  });
}
