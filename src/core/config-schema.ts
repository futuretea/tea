export type SourceLayer = "default" | "shared" | "local" | "project";
export type SkillTier = "always" | "manual" | "disabled";
export type GateTrigger = "before_settle" | "pre_commit" | "manual";
export type SubagentCapability = "readonly" | "readonly-shell" | "shell" | "write";
export type SubagentEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type TeamRoleKey =
  | "leader"
  | "worker"
  | "advisor"
  | "reviewer"
  | "planReviewer"
  | "securityReviewer"
  | "fast";
export type TeamSubagentRole = "worker" | "reviewer" | "planReviewer" | "securityReviewer";
export type TeamPlanHandoffMode = "compact" | "keep";

export const VALID_SUBAGENT_EFFORTS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const TEAM_ROLE_KEYS = [
  "leader",
  "worker",
  "advisor",
  "reviewer",
  "planReviewer",
  "securityReviewer",
  "fast",
] as const;
export const TEAM_SUBAGENT_ROLES = [
  "worker",
  "reviewer",
  "planReviewer",
  "securityReviewer",
] as const;

export interface TeamSlotConfig {
  model: string;
  effort?: SubagentEffort;
}

export interface TeamSlotsConfig {
  leader?: TeamSlotConfig;
  worker?: TeamSlotConfig;
  advisor?: TeamSlotConfig;
  reviewer?: TeamSlotConfig;
  planReviewer?: TeamSlotConfig;
  securityReviewer?: TeamSlotConfig;
  fast?: TeamSlotConfig;
  planHandoff?: TeamPlanHandoffMode;
}

export interface TeamProfileConfig extends TeamSlotsConfig {
  name?: string;
}

export interface TeamConfig extends TeamSlotsConfig {
  /** Default named profile ID from `profiles` for new sessions. */
  default?: string;
  /** Pre-configured named team profiles keyed by safe profile ID. */
  profiles?: Record<string, TeamProfileConfig>;
}

export interface SubagentProfileConfig {
  capability: SubagentCapability;
  /** Non-enumerable marker set to false when capability was backfilled rather than explicitly configured. */
  capabilityExplicit?: boolean;
  role?: TeamSubagentRole;
  model?: string;
  effort?: SubagentEffort;
  maxTurns?: number;
  timeoutMs?: number;
  skills?: string[];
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
  useUserAgents?: boolean;
}

export interface MountsAppendConfig {
  rules?: string[];
  skills?: string[];
  agents?: string[];
  packs?: string[];
  skillTiers?: SkillTierRule[];
}

export interface BundledExtensionsConfig {
  plan: boolean;
  goal: boolean;
  teaConfig: boolean;
  teaStack: boolean;
  teaMcp: boolean;
  teaGuard: boolean;
  teaMemory: boolean;
  teaWorkflow: boolean;
  teaLens: boolean;
}

export type PromptSuggestionSwitchMode = "on" | "manual" | "off";
export type PromptSuggestionInlineMode = "auto" | "local" | "off";

export interface PromptSuggestionConfig {
  enabled: boolean;
  mode?: PromptSuggestionSwitchMode;
  inline?: PromptSuggestionInlineMode;
  model?: string;
}

export interface AutoUpdateConfig {
  enabled: boolean;
}

export interface CompactionCacheConfig {
  toolOutputClearing: boolean;
  antiThrash: boolean;
  preserveActiveWork: boolean;
  archiveTranscript: boolean;
  autoShake: boolean;
}

export type ToolDisplayMode = "compact" | "expanded";
export type ThinkingDisplayMode = "collapsed" | "expanded";
export type NarrationDisplayMode = "auto" | "openai" | "off";
export type FooterDisplayMode = "compact" | "detailed";
export type EffectsDisplayMode = "off" | "subtle" | "power";
export type EffectsPreset = "jade" | "fireworks" | "flames" | "magic";

export interface DisplayConfig {
  tools: ToolDisplayMode;
  thinking: ThinkingDisplayMode;
  narration?: NarrationDisplayMode;
  footer?: FooterDisplayMode;
  maxToolLines?: number;
  effects?: boolean | EffectsDisplayMode;
  effectsPreset?: EffectsPreset;
}

export interface ModelGroupConfig {
  name: string;
  models: string[];
}

export interface ModelsConfig {
  groups: ModelGroupConfig[];
}

export type RouteTierName = "economy" | "primary" | "fallback";
export type RoutePinMode = "auto" | "economy" | "primary";
export type RouteConsumerTier = "economy" | "primary";

export interface RouteTierConfig {
  model: string;
  effort?: SubagentEffort;
}

export interface RouteClassifierConfig {
  model: string;
  timeoutMs: number;
}

export interface RouteDefinitionConfig {
  id: string;
  name: string;
  economy?: RouteTierConfig;
  primary: RouteTierConfig;
  fallback: string[];
  classifier?: RouteClassifierConfig;
  stickyPrimaryTokens?: number;
  primarySkills: string[];
  primaryPatterns: string[];
}

export interface RoutingConfig {
  routes: RouteDefinitionConfig[];
}

export type WebProviderId = "deepseek" | "kimi" | "glm";
export type WebEnabledMode = "auto" | boolean;

export interface WebKimiConfig {
  mode?: "basic" | "pro";
}

export interface WebGlmConfig {
  searchEngine?: string;
}

export interface WebConfig {
  enabled: WebEnabledMode;
  provider?: WebProviderId;
  baseUrl?: string;
  apiKeyEnv?: string;
  timeoutMs: number;
  kimi?: WebKimiConfig;
  glm?: WebGlmConfig;
}

export interface AdvisorConfig {
  enabled: boolean;
  maxContextChars: number;
  maxCallsPerTurn: number;
}

export type VoicePolishStyle = "light" | "struct";
export type VoiceSttPreset = "deepseek" | "openai" | "groq" | "siliconflow" | "local";

export interface VoiceShortcutsConfig {
  record?: string[];
  polish?: string[];
  toggleRaw?: string[];
}

export interface VoiceSttConfig {
  preset?: VoiceSttPreset;
  baseUrl?: string;
  apiKeyEnv?: string;
  model?: string;
  language?: string;
  timeoutMs: number;
}

export interface VoiceConfig {
  enabled: boolean;
  polishModel?: string;
  polishStyle: VoicePolishStyle;
  autoPolish: boolean;
  holdToTalk: boolean;
  maxRecordSeconds: number;
  pauseFmOnRecord: boolean;
  dictionary: string[];
  shortcuts?: VoiceShortcutsConfig;
  stt: VoiceSttConfig;
}

export type TranslateStyle = "technical" | "natural" | "literal";

export interface TranslateShortcutsConfig {
  translate?: string[];
  toggleRaw?: string[];
}

export interface TranslateConfig {
  enabled: boolean;
  model?: string;
  primaryLang: string;
  secondaryLang: string;
  style: TranslateStyle;
  glossary: string[];
  shortcuts?: TranslateShortcutsConfig;
}

export interface ProtectedPathRule {
  glob: string;
  reason?: string;
  sourceLayer: SourceLayer;
}

export type PrefixRuleDecision = "prompt" | "deny";
export type PrefixPatternToken = string | string[];

export interface CommandPrefixRule {
  id?: string;
  pattern: PrefixPatternToken[];
  decision: PrefixRuleDecision;
  justification?: string;
  match?: Array<string | string[]>;
  notMatch?: Array<string | string[]>;
  sourceLayer: SourceLayer;
}

export type StaleWriteCheckMode = "off" | "warn" | "block";

export interface RunawayGuardConfig {
  enabled: boolean;
  threshold: number;
}

export interface StreamInactivityWatchdogConfig {
  enabled: boolean;
  idleMs?: number;
  reasoningIdleMs?: number;
  keepaliveDeadMs?: number;
}

export interface GuardrailsConfig {
  readonly: boolean;
  gitWriteAuth: boolean;
  secretDrop: boolean;
  protectWorkflowState?: boolean;
  streamLoopGuard?: boolean;
  announcedNextStepNudge?: boolean;
  toolCallRepair?: boolean;
  deferredToolAutoActivate?: boolean;
  toolOutputCapBytes?: number;
  streamInactivityWatchdog?: boolean | StreamInactivityWatchdogConfig;
  cacheControlFallback?: boolean;
  rtkBridge?: boolean;
  redactToolOutput?: boolean;
  staleWriteCheck?: StaleWriteCheckMode;
  runawayGuard?: RunawayGuardConfig;
  protectedPaths?: ProtectedPathRule[];
  prefixRules?: CommandPrefixRule[];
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

export interface TeaEffectiveConfig {
  teaHome: string;
  piSettings: Record<string, unknown>;
  bundledExtensions: BundledExtensionsConfig;
  display: DisplayConfig;
  promptSuggestion: PromptSuggestionConfig;
  autoUpdate: AutoUpdateConfig;
  compactionCache: CompactionCacheConfig;
  models: ModelsConfig;
  team: TeamConfig;
  routing: RoutingConfig;
  web: WebConfig;
  advisor: AdvisorConfig;
  voice: VoiceConfig;
  translate: TranslateConfig;
  mounts: MountsConfig;
  guardrails: GuardrailsConfig;
  subagents: SubagentsConfig;
  gates: GateConfig[];
}

export interface ConfigResolveResult {
  effective: TeaEffectiveConfig;
  sources: string[];
  warnings: string[];
  errors: string[];
}

export interface SyncPiSettingsResult {
  settingsPath: string;
  syncedKeys: string[];
  warnings: string[];
  bundledExtensions?: BundledExtensionsConfig;
}

export const NON_EXECUTABLE_PI_KEYS = [
  "theme",
  "quietStartup",
  "tuiMode",
  "defaultThinkingLevel",
  "hideThinkingBlock",
  "compaction",
  "terminal",
  "markdown",
  "images",
  "retry",
  "cacheWarming",
  "branchSummary",
  "editorPaddingX",
  "defaultTools",
  "codemode",
  "notices",
] as const;

export const DEFAULT_SKILL_BUDGET: SkillBudgetConfig = {
  maxAlwaysCount: 30,
  maxAlwaysChars: 16_000,
};

export const TEA_RESUME_HINT_FILE_ENV = "TEA_RESUME_HINT_FILE";

export interface TeaResumeHintPayload {
  sessionTarget: string;
  customSessionDir?: string;
}
