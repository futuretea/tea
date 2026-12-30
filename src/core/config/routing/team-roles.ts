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
  "review-plan": "planReviewer",
  securityreviewer: "securityReviewer",
  "security-reviewer": "securityReviewer",
  "review-security": "securityReviewer",
  security: "securityReviewer",
  fast: "fast",
  utility: "fast",
};

const SECURITY_REVIEW_SKILLS = new Set(["review-security", "prelaunch-pentest", "secret-leak-audit"]);
const PLAN_REVIEW_SKILLS = new Set(["review-plan", "review-proposal", "review-system-design"]);
const WORK_REVIEW_SKILLS = new Set(["review-code", "review-test", "feature-ready", "review-web", "review-ux", "review-doc"]);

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
  return SUBAGENT_ROLE_ALIASES[key];
}

export function normalizeTeamRoleKey(raw: unknown): TeamRoleKey | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase().replace(/\s+/g, "-");
  return TEAM_ROLE_ALIASES[key];
}

export function isReviewTeamRole(role: TeamRoleKey | undefined): boolean {
  return role === "reviewer" || role === "planReviewer" || role === "securityReviewer";
}

export function inferTeamSubagentRole(args: {
  readonly cardRole?: TeamSubagentRole;
  readonly cardName?: string;
  readonly skills?: readonly string[];
  readonly capability?: SubagentCapability;
  readonly workflowReadonly?: boolean;
}): TeamSubagentRole | undefined {
  // Priority 1: Explicit security/plan review skill overrides generic reviewer cards.
  const loweredSkills = (args.skills ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (loweredSkills.some((s) => SECURITY_REVIEW_SKILLS.has(s))) return "securityReviewer";
  if (loweredSkills.some((s) => PLAN_REVIEW_SKILLS.has(s))) return "planReviewer";

  // Priority 2: Explicit card/profile role binding.
  if (args.cardRole) return args.cardRole;

  // Priority 3: Work/code review skills.
  if (loweredSkills.some((s) => WORK_REVIEW_SKILLS.has(s))) return "reviewer";

  // Priority 4: Canonical card name match.
  if (args.cardName) {
    const mapped = CARD_NAME_TO_ROLE[args.cardName.trim().toLowerCase()];
    if (mapped) return mapped;
  }

  // Priority 5: Delegated non-readonly workflow coding nodes.
  if (args.workflowReadonly === false) return "worker";
  return undefined;
}
