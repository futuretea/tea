export interface BuiltinWorkflowTemplate {
  readonly name: string;
  readonly description: string;
  readonly sourceText: string;
}

export const BUILTIN_WORKFLOW_TEMPLATES: readonly BuiltinWorkflowTemplate[] = [
  {
    name: "review-cycle",
    description: "Produce deliverable -> independent readonly review -> bounded rework loop (max 3 reworks)",
    sourceText: `workflow "review-cycle" {
  runs_dir = ".tea-workflow/runs"
  budget   = 3
  entry    = work

  request {
    required = ["goal"]
    types {
      goal:        string
      request_ref: path
    }
  }

  node work {
    execution   = "coordinator"
    skill       = "using-tea-stack"
    goal        = "Produce or revise deliverable for request.goal (and optional request.request_ref) within authorized scope, then write a JSON manifest of reviewed file paths to outputs.files"
    outputs     = ["files"]
    write_scope = request.scope
    max_visits  = 4
    on "ok"             -> review
    on "needs_decision" -> pause
    on "failed"         -> block("work_failed")
  }

  node review {
    execution       = "delegated"
    skill           = "review-code"
    goal            = "Independently review files listed in read_scope and report typed verdict and blocker count"
    read_scope_from = upstream.outputs.files
    readonly        = true
    distinct_from   = [run.owner, node.work.executors]
    max_visits      = 4
    facts {
      verdict:  enum("pass", "fail")
      blockers: int
    }
    on "ok" when facts.verdict == "pass" && facts.blockers == 0 -> finish
    on "ok"     -> work cost 1
    on "failed" -> block("reviewer_failed")
  }
}
`,
  },
];
