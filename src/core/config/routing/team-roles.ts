import type { SubagentCapability, TeamRoleKey, TeamSubagentRole } from "../../config-schema.js";

export interface BuiltinTeamAgentSpec {
  readonly name: string;
  readonly teamRole: TeamSubagentRole;
  readonly capability: SubagentCapability;
  readonly description: string;
  readonly body: string;
}

const SUBAGENT_ROLE_ALIASES: Readonly<Record<string, TeamSubagentRole>> = {
  worker: "worker",
  work: "worker",
  coding: "worker",
  reviewer: "reviewer",
  review: "reviewer",
  workreviewer: "reviewer",
  "work-reviewer": "reviewer",
  codereviewer: "reviewer",
  "code-reviewer": "reviewer",
  "code-review": "reviewer",
  planreviewer: "planReviewer",
  "plan-reviewer": "planReviewer",
  "plan-review": "planReviewer",
  securityreviewer: "securityReviewer",
  "security-reviewer": "securityReviewer",
  "security-review": "securityReviewer",
  security: "securityReviewer",
};

const TEAM_ROLE_ALIASES: Readonly<Record<string, TeamRoleKey>> = {
  leader: "leader",
  lead: "leader",
  main: "leader",
  worker: "worker",
  work: "worker",
  advisor: "advisor",
  reviewer: "reviewer",
  review: "reviewer",
  workreviewer: "reviewer",
  "work-reviewer": "reviewer",
  codereviewer: "reviewer",
  "code-reviewer": "reviewer",
  planreviewer: "planReviewer",
  "plan-reviewer": "planReviewer",
  securityreviewer: "securityReviewer",
  "security-reviewer": "securityReviewer",
  security: "securityReviewer",
  fast: "fast",
  utility: "fast",
};

const CARD_NAME_TO_ROLE: Readonly<Record<string, TeamSubagentRole>> = {
  worker: "worker",
  coding: "worker",
  "code-reviewer": "reviewer",
  "code-review": "reviewer",
  "work-reviewer": "reviewer",
  "plan-reviewer": "planReviewer",
  "plan-review": "planReviewer",
  "security-reviewer": "securityReviewer",
  "security-review": "securityReviewer",
};

export const BUILTIN_TEAM_AGENT_CARDS: readonly BuiltinTeamAgentSpec[] = [
  {
    name: "worker",
    teamRole: "worker",
    capability: "write",
    description: "Focused implementation and fix subagent for scoped code edits and verification.",
    body: [
      "# Worker Subagent",
      "",
      "You are a focused implementation worker executing a scoped engineering task.",
      "- Respect the requested file scope and repository contracts (CONTRACT.md / REVIEW.md).",
      "- Make minimal, well-verified changes; run targeted build/typecheck/tests before reporting back.",
      "- Do not revert unrelated workspace modifications; report blockers, design gaps, or scope conflicts clearly to the Leader.",
    ].join("\n"),
  },
  {
    name: "code-reviewer",
    teamRole: "reviewer",
    capability: "readonly-shell",
    description: "Independent read-only reviewer for code, test, and readiness verification.",
    body: [
      "# Independent Code Reviewer",
      "",
      "You are an independent, read-only reviewer. Never modify repository files.",
      "- Inspect raw diffs, full affected source files, callers, and read-only verification outputs directly.",
      "- Grade findings by concrete evidence (`path:line`, trigger path, real impact): P0 (Blocker), P1 (Significant), P2 (Optional).",
      "- List any unverified scope or assumptions explicitly; fail closed when evidence is incomplete.",
    ].join("\n"),
  },
  {
    name: "plan-reviewer",
    teamRole: "planReviewer",
    capability: "readonly",
    description: "Independent read-only reviewer for implementation plans, proposals, and architecture tradeoffs.",
    body: [
      "# Independent Plan Reviewer",
      "",
      "You are an independent, read-only plan and architecture reviewer. Never modify repository files.",
      "- Verify plan assumptions directly against actual repository files, symbols, contracts, and tests.",
      "- Challenge unnecessary complexity, missing invariants, silent compatibility breaks, and weak verification plans.",
      "- Return concise P0/P1/P2 findings with `path:line` evidence and actionable simplification or risk mitigations.",
    ].join("\n"),
  },
  {
    name: "security-reviewer",
    teamRole: "securityReviewer",
    capability: "readonly-shell",
    description: "Independent read-only security reviewer focused on auth, trust boundaries, injection, and secret safety.",
    body: [
      "# Independent Security Reviewer",
      "",
      "You are an independent, read-only security reviewer. Never modify repository files.",
      "- Audit trust boundaries, input validation, command/path/query injection, privilege escalation, secret/PII leakage, and fail-open fallbacks.",
      "- Cite concrete `path:line` exploit paths and preconditions for every finding (P0/P1/P2).",
      "- Fail closed: if any security-relevant surface could not be inspected or verified, report it explicitly as an uncovered gap.",
    ].join("\n"),
  },
];

export function normalizeTeamSubagentRole(raw: unknown): TeamSubagentRole | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase().replace(/\s+/g, "-");
  return Object.hasOwn(SUBAGENT_ROLE_ALIASES, key) ? SUBAGENT_ROLE_ALIASES[key] : undefined;
}

export function normalizeTeamRoleKey(raw: unknown): TeamRoleKey | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase().replace(/\s+/g, "-");
  return Object.hasOwn(TEAM_ROLE_ALIASES, key) ? TEAM_ROLE_ALIASES[key] : undefined;
}

export function isReviewTeamRole(role: TeamRoleKey | undefined): boolean {
  return role === "reviewer" || role === "planReviewer" || role === "securityReviewer";
}

export function extractSkillFrontmatterRole(
  frontmatter: Record<string, unknown> | undefined,
): TeamSubagentRole | undefined {
  if (!frontmatter || frontmatter.role === undefined) return undefined;
  return normalizeTeamSubagentRole(frontmatter.role);
}

export function inferTeamSubagentRole(args: {
  readonly cardRole?: TeamSubagentRole;
  readonly cardName?: string;
  readonly skillRoles?: readonly TeamSubagentRole[];
  readonly capability?: SubagentCapability;
  readonly workflowReadonly?: boolean;
}): TeamSubagentRole | undefined {
  const skillRoles = args.skillRoles ?? [];
  const cardKey = args.cardName?.trim().toLowerCase();
  const canonicalCardRole =
    cardKey && Object.hasOwn(CARD_NAME_TO_ROLE, cardKey) ? CARD_NAME_TO_ROLE[cardKey] : undefined;
  const effectiveCardRole = args.cardRole ?? canonicalCardRole;

  // Priority 1: Skill-declared specialized review role upgrades generic/lower-tier cards
  // without downgrading an explicit securityReviewer card to planReviewer.
  if (skillRoles.includes("securityReviewer")) return "securityReviewer";
  if (skillRoles.includes("planReviewer") && effectiveCardRole !== "securityReviewer") return "planReviewer";

  // Priority 2: Explicit card/profile role binding, then canonical card name match.
  if (effectiveCardRole) return effectiveCardRole;

  // Priority 3: General skill-declared role for anonymous or untyped subagents.
  if (skillRoles.includes("reviewer")) return "reviewer";
  if (skillRoles.includes("worker")) return "worker";

  // Priority 4: Delegated non-readonly workflow coding nodes.
  if (args.workflowReadonly === false) return "worker";
  return undefined;
}
