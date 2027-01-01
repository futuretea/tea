import { createHash } from "node:crypto";
import type { PrefixDriftKind } from "../guard/session/usage-parsing.js";

export type { PrefixDriftKind };

export interface PrefixFingerprint {
  readonly systemHash: string;
  readonly toolsHash: string;
}

interface TurnPrefixSnapshot extends PrefixFingerprint {
  readonly modelKey: string;
}

function sha256Short(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function stableJson(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function extractSystemPayload(opts: Record<string, unknown>): Record<string, unknown> {
  const skills = Array.isArray(opts.skills)
    ? opts.skills.map((s) => {
        if (!s || typeof s !== "object") return s;
        const rec = s as Record<string, unknown>;
        return {
          name: rec.name,
          filePath: rec.filePath,
          description: rec.description,
          disableModelInvocation: Boolean(rec.disableModelInvocation),
        };
      })
    : undefined;

  const contextFiles = Array.isArray(opts.contextFiles)
    ? opts.contextFiles.map((f) => {
        if (!f || typeof f !== "object") return f;
        const rec = f as Record<string, unknown>;
        return { path: rec.path, content: rec.content };
      })
    : undefined;

  return {
    customPrompt: opts.customPrompt,
    appendSystemPrompt: opts.appendSystemPrompt,
    forceSystemPrompt: opts.forceSystemPrompt,
    cwd: opts.cwd,
    sections: opts.sections,
    contextFiles,
    skills,
  };
}

export function fingerprintSystemPromptOptions(options: unknown): PrefixFingerprint | undefined {
  if (!options || typeof options !== "object") return undefined;
  const opts = options as Record<string, unknown>;
  const tools = Array.isArray(opts.selectedTools) ? opts.selectedTools : [];
  return {
    systemHash: sha256Short(stableJson(extractSystemPayload(opts))),
    toolsHash: sha256Short(stableJson(tools)),
  };
}

export class PrefixStabilityMonitor {
  private baseline: TurnPrefixSnapshot | null = null;
  private pending: TurnPrefixSnapshot | null = null;

  reset(): void {
    this.baseline = null;
    this.pending = null;
  }

  observeBeforeTurn(input: { readonly modelKey?: string; readonly systemPromptOptions?: unknown }): void {
    const fp = fingerprintSystemPromptOptions(input.systemPromptOptions);
    if (!fp) {
      this.pending = null;
      return;
    }
    this.pending = {
      modelKey: input.modelKey ?? "",
      systemHash: fp.systemHash,
      toolsHash: fp.toolsHash,
    };
  }

  commitTurnEnd(answered: boolean): PrefixDriftKind | undefined {
    const current = this.pending;
    this.pending = null;
    if (!current || !answered) return undefined;

    const prev = this.baseline;
    this.baseline = current;
    if (!prev || prev.modelKey !== current.modelKey) return undefined;

    const sysChanged = current.systemHash !== prev.systemHash;
    const toolsChanged = current.toolsHash !== prev.toolsHash;
    if (sysChanged && toolsChanged) return "system+tools";
    if (sysChanged) return "system";
    if (toolsChanged) return "tools";
    return undefined;
  }
}
