export type SourceLayer = "default" | "shared" | "local" | "project";
export type SkillTier = "always" | "manual" | "disabled";
export type GateTrigger = "before_settle" | "pre_commit" | "manual";
export type AdapterHook = "status" | "prompt" | "verify";
export type SubagentCapability = "readonly" | "readonly-shell" | "shell" | "write";
export type SubagentEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const VALID_SUBAGENT_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface SubagentProfileConfig {
  capability: SubagentCapability;
  model?: string;
  effort?: SubagentEffort;
  maxTurns?: number;
  timeoutMs?: number;
}

export interface SubagentsConfig {
  defaultCapability: SubagentCapability;
  profiles: Record<string, SubagentProfileConfig>;
}

export interface SkillTierRule {
  match: {
    pathGlob?: string;
    nameGlob?: string;
    nameListFile?: string;
    frontmatter?: Record<string, string | boolean | string[]>;
  };
  tier: SkillTier;
}

export interface SkillBudgetConfig {
  maxAlwaysCount: number;
  maxAlwaysChars: number;
}

export interface MountsConfig {
  rules: string[];
  skills: string[];
  agents?: string[];
  packs?: string[];
  skillTiers: SkillTierRule[];
  skillBudget?: Partial<SkillBudgetConfig>;
}

export interface ProtectedPathRule {
  glob: string;
  reason?: string;
  sourceLayer: SourceLayer;
}

export interface GuardrailsConfig {
  planReadonly: boolean;
  gitWriteAuth: boolean;
  secretDrop: boolean;
  protectedPaths?: ProtectedPathRule[];
}

export interface GateConfig {
  id: string;
  command: string[];
  triggers: GateTrigger[];
  timeoutMs: number;
  enabled: boolean;
  onMissing: "warn" | "block";
  sourceLayer: SourceLayer;
  requiresTrust: boolean;
}

export interface AdapterConfig {
  id: string;
  scriptPath: string;
  command: string[];
  hooks: AdapterHook[];
  timeoutMs: number;
  enabled: boolean;
  sourceLayer: SourceLayer;
  requiresTrust: boolean;
}

export interface TeaEffectiveConfig {
  teaHome: string;
  piSettings: Record<string, unknown>;
  mounts: MountsConfig;
  guardrails: GuardrailsConfig;
  subagents: SubagentsConfig;
  gates: GateConfig[];
  adapters: AdapterConfig[];
}

export interface ConfigResolveResult {
  effective: TeaEffectiveConfig;
  sources: string[];
  warnings: string[];
}

export interface SyncPiSettingsResult {
  settingsPath: string;
  syncedKeys: string[];
  warnings: string[];
}

export const NON_EXECUTABLE_PI_KEYS = [
  "theme",
  "quietStartup",
  "tuiMode",
  "defaultThinkingLevel",
  "hideThinkingBlock",
  "compaction",
  "terminal",
] as const;

export const DEFAULT_SKILL_BUDGET: SkillBudgetConfig = {
  maxAlwaysCount: 30,
  maxAlwaysChars: 16_000,
};
