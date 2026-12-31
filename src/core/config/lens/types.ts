export type LensConfidence = "exact" | "partial" | "warming" | "textual";
export type LensLanguage =
  | "go"
  | "typescript"
  | "javascript"
  | "rust"
  | "python"
  | "java"
  | "kotlin"
  | "scala"
  | "swift"
  | "php"
  | "ruby"
  | "csharp"
  | "c"
  | "cpp"
  | "lua";

export interface LensResponseEnvelope<T> {
  readonly schema_version: number;
  readonly command: string;
  readonly workspace: string;
  readonly language?: string;
  readonly backend?: string;
  readonly confidence: LensConfidence;
  readonly elapsed_ms: number;
  readonly warnings?: readonly string[];
  readonly data: T;
}

export interface LensDiagnosticItem {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  readonly severity: "error" | "warning" | "info" | "hint";
  readonly code?: string;
  readonly source?: string;
  readonly message: string;
  readonly symbol?: string;
  readonly fingerprint: string;
}

export interface LensCheckData {
  readonly mode: string;
  readonly session_id?: string;
  readonly checked_files: readonly string[];
  readonly deferred: boolean;
  readonly clean?: boolean;
  readonly error_count: number;
  readonly warning_count: number;
  readonly introduced: readonly LensDiagnosticItem[];
  readonly resolved: readonly LensDiagnosticItem[];
  readonly remaining: readonly LensDiagnosticItem[];
  readonly remaining_total: number;
  readonly compiler_sections?: ReadonlyArray<{
    readonly language: string;
    readonly command: string;
    readonly exit_code: number;
    readonly ok: boolean;
    readonly output: string;
  }>;
}

export interface LensRenameData {
  readonly old_name: string;
  readonly new_name: string;
  readonly applied: boolean;
  readonly plan_hash: string;
  readonly total_files: number;
  readonly total_edits: number;
  readonly files: ReadonlyArray<{
    readonly file: string;
    readonly edits: number;
    readonly samples: readonly string[];
  }>;
  readonly blocked_paths?: readonly string[];
  readonly mutated_files?: readonly string[];
  readonly completeness?: {
    readonly uncovered_count: number;
    readonly uncovered_files: number;
    readonly samples: readonly string[];
  };
}

export interface LensWorkerSummary {
  readonly workspace: string;
  readonly language: string;
  readonly backend: string;
  readonly state: string;
  readonly opened_docs: number;
  readonly idle_secs: number;
  readonly pid?: number | null;
}

export interface LensDaemonStatusData {
  readonly running: boolean;
  readonly pid?: number | null;
  readonly endpoint: string;
  readonly log_path: string;
  readonly workers: readonly LensWorkerSummary[];
}

export interface LensWarmData {
  readonly workspace: string;
  readonly started: ReadonlyArray<{ readonly language: string; readonly backend: string }>;
  readonly skipped_missing_lsp: readonly string[];
}

export interface LensErrorBody {
  readonly category: string;
  readonly message: string;
  readonly retryable?: boolean;
  readonly hint?: string;
}

export class TeaLensError extends Error {
  readonly category: string;
  readonly retryable: boolean;
  readonly hint?: string;

  constructor(body: LensErrorBody) {
    super(body.message);
    this.name = "TeaLensError";
    this.category = body.category;
    this.retryable = Boolean(body.retryable);
    this.hint = body.hint;
  }
}
