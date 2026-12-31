import { Type, type Static } from "typebox";
import { sanitizeTerminalInlineText, sanitizeTerminalMultilineText } from "../../guard/terminal-sanitize.js";

export const HTML_VIEW_TOOL_NAME = "html_view";
export const MAX_INLINE_HTML_BYTES = 512 * 1024;
export const MAX_SUBMIT_PAYLOAD_BYTES = 64 * 1024;
export const MAX_CANCEL_REASON_CHARS = 500;
export const MAX_TITLE_CHARS = 120;

export const HTML_VIEW_PROMPT_SNIPPET =
  "Interactive HTML for user decisions: open for visual choices, batch decisions or live parameter tradeoffs; offer graph exploration or configuration forms first; explain in text.";

export const HTML_VIEW_TOOL_DESCRIPTION = [
  "Render a full HTML/CSS/JS page in a lightweight native OS WebView popup window and wait for user interaction.",
  "Honor explicit requests to open or avoid a window. Otherwise, do the analysis first and default to text for advice and explanations.",
  "Open proactively only when the user needs to choose and interaction helps with visual comparisons, batch decisions or live parameter tradeoffs.",
  "For complex relationship graphs or multi-field configuration forms, offer first and wait for consent. Use `ask_user` for simple choices.",
  "Provide either `html` (self-contained HTML string, <= 512 KiB) or `file` (workspace HTML file path), not both.",
  "The page receives a frozen `window.tea` bridge before page scripts run:",
  "- `window.tea.submit(data)` submits a JSON-serializable payload (<= 64 KiB) and closes the window.",
  "- `window.tea.cancel(reason?)` cancels and closes the window.",
  "Ordinary HTML forms without `window.tea.submit(...)` remain interactive inside the page.",
  "The user can always close the window immediately with Esc, Cmd+W / close button, or Esc/Ctrl+C in the terminal.",
  "Requires the tea-html native WebView helper and a local desktop GUI session.",
].join(" ");

export const HtmlViewParameters = Type.Object({
  title: Type.Optional(
    Type.String({
      description: "Short plain-text title displayed in the window and terminal panel header.",
    }),
  ),
  html: Type.Optional(
    Type.String({
      description: "Self-contained HTML document (<= 512 KiB). Mutually exclusive with `file`.",
    }),
  ),
  file: Type.Optional(
    Type.String({
      description: "Workspace-relative or absolute path to an HTML file inside the current workspace. Mutually exclusive with `html`.",
    }),
  ),
});

export type HtmlViewToolInput = Static<typeof HtmlViewParameters>;

export type HtmlViewSource =
  | { readonly kind: "inline"; readonly html: string }
  | { readonly kind: "file"; readonly filePath: string };

export interface NormalizedHtmlViewRequest {
  readonly title: string;
  readonly source: HtmlViewSource;
}

export type HtmlViewPanelOutcome =
  | { readonly kind: "submitted"; readonly data: unknown; readonly serializedJson: string }
  | { readonly kind: "cancelled"; readonly reason?: string }
  | { readonly kind: "aborted" }
  | { readonly kind: "ui_unavailable" }
  | { readonly kind: "helper_unavailable"; readonly message: string }
  | { readonly kind: "gui_unavailable"; readonly message: string; readonly filePath?: string }
  | { readonly kind: "error"; readonly message: string };

export type HtmlViewStatus = HtmlViewPanelOutcome["kind"];

export interface HtmlViewToolDetails {
  readonly status: HtmlViewStatus;
  readonly title: string;
  readonly sourceKind: HtmlViewSource["kind"];
  readonly filePath?: string;
  readonly data?: unknown;
  readonly reason?: string;
  readonly message?: string;
}

export function sanitizeHtmlViewTitle(raw: unknown, fallback = "HTML View"): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = sanitizeTerminalInlineText(raw).trim();
  if (!cleaned) return fallback;
  return cleaned.length > MAX_TITLE_CHARS ? `${cleaned.slice(0, MAX_TITLE_CHARS - 1)}…` : cleaned;
}

export function normalizeHtmlViewRequest(
  raw: unknown,
): { readonly ok: true; readonly request: NormalizedHtmlViewRequest } | { readonly ok: false; readonly error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "html_view requires an object with either `html` or `file`." };
  }
  const rec = raw as Record<string, unknown>;
  const hasHtml = typeof rec.html === "string" && rec.html.trim().length > 0;
  const hasFile = typeof rec.file === "string" && rec.file.trim().length > 0;
  if (hasHtml && hasFile) {
    return { ok: false, error: "html_view accepts either `html` or `file`, not both." };
  }
  if (!hasHtml && !hasFile) {
    return { ok: false, error: "html_view requires a non-empty `html` string or `file` path." };
  }

  if (hasHtml) {
    const html = rec.html as string;
    const byteLength = Buffer.byteLength(html, "utf8");
    if (byteLength > MAX_INLINE_HTML_BYTES) {
      return {
        ok: false,
        error: `Inline HTML exceeds the ${MAX_INLINE_HTML_BYTES} byte limit (got ${byteLength} bytes). Save it to a workspace file and pass \`file\` instead.`,
      };
    }
    return {
      ok: true,
      request: {
        title: sanitizeHtmlViewTitle(rec.title, "Interactive HTML"),
        source: { kind: "inline", html },
      },
    };
  }

  const filePath = (rec.file as string).trim();
  if (filePath.includes("\0")) {
    return { ok: false, error: "html_view `file` path must not contain null bytes." };
  }
  const defaultTitle = filePath.split(/[\\/]/).filter(Boolean).at(-1) || "HTML View";
  return {
    ok: true,
    request: {
      title: sanitizeHtmlViewTitle(rec.title, sanitizeHtmlViewTitle(defaultTitle, "HTML View")),
      source: { kind: "file", filePath },
    },
  };
}

export function validateSubmitPayload(
  data: unknown,
): { readonly ok: true; readonly data: unknown; readonly serializedJson: string } | { readonly ok: false; readonly error: string } {
  let serialized: string;
  try {
    serialized = JSON.stringify(data === undefined ? null : data);
  } catch {
    return { ok: false, error: "window.tea.submit(data) requires JSON-serializable data." };
  }
  if (typeof serialized !== "string") {
    return { ok: false, error: "window.tea.submit(data) requires JSON-serializable data." };
  }
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > MAX_SUBMIT_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: `window.tea.submit(data) payload exceeds ${MAX_SUBMIT_PAYLOAD_BYTES} bytes (got ${bytes} bytes).`,
    };
  }
  try {
    return { ok: true, data: JSON.parse(serialized) as unknown, serializedJson: serialized };
  } catch {
    return { ok: false, error: "window.tea.submit(data) produced invalid JSON." };
  }
}

export function sanitizeCancelReason(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = sanitizeTerminalInlineText(raw).trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_CANCEL_REASON_CHARS
    ? `${cleaned.slice(0, MAX_CANCEL_REASON_CHARS - 1)}…`
    : cleaned;
}

export function formatHtmlViewModelResult(
  request: NormalizedHtmlViewRequest,
  outcome: HtmlViewPanelOutcome,
): { readonly text: string; readonly details: HtmlViewToolDetails } {
  const base = {
    title: request.title,
    sourceKind: request.source.kind,
    ...(request.source.kind === "file" ? { filePath: request.source.filePath } : {}),
  };

  switch (outcome.kind) {
    case "submitted": {
      const safeJson = sanitizeTerminalMultilineText(outcome.serializedJson);
      return {
        text: `User submitted data from HTML view "${request.title}":\n${safeJson}`,
        details: { ...base, status: "submitted", data: outcome.data },
      };
    }
    case "cancelled": {
      const reasonSuffix = outcome.reason ? ` (reason: ${outcome.reason})` : "";
      return {
        text: `User closed HTML view "${request.title}" without submitting${reasonSuffix}. Do not immediately re-open html_view unless asked.`,
        details: { ...base, status: "cancelled", ...(outcome.reason ? { reason: outcome.reason } : {}) },
      };
    }
    case "aborted":
      return {
        text: `HTML view "${request.title}" was aborted before the user finished.`,
        details: { ...base, status: "aborted" },
      };
    case "ui_unavailable":
      return {
        text: "Interactive html_view UI is unavailable in this session mode (non-interactive or headless).",
        details: { ...base, status: "ui_unavailable" },
      };
    case "helper_unavailable":
      return {
        text: sanitizeTerminalMultilineText(outcome.message),
        details: {
          ...base,
          status: "helper_unavailable",
          message: sanitizeTerminalInlineText(outcome.message),
        },
      };
    case "gui_unavailable":
      return {
        text: sanitizeTerminalMultilineText(outcome.message),
        details: {
          ...base,
          status: "gui_unavailable",
          message: sanitizeTerminalInlineText(outcome.message),
        },
      };
    case "error":
      return {
        text: `HTML view "${request.title}" failed: ${sanitizeTerminalMultilineText(outcome.message)}`,
        details: {
          ...base,
          status: "error",
          message: sanitizeTerminalInlineText(outcome.message),
        },
      };
  }
}
