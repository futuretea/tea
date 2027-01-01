import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  BATCH_EDIT_TOOL_NAME,
  type BatchEditFileInput,
  executeBatchEditPreflight,
  formatBatchEditSummary,
} from "../../core/guard/tool-call/batch-edit.js";

const BatchEditReplacementSchema = Type.Object({
  oldText: Type.String({
    description: "Exact text to replace. Must match a unique, non-overlapping region in the target file.",
  }),
  newText: Type.String({
    description: "Replacement text for this edit block.",
  }),
});

const BatchEditFileSchema = Type.Object({
  path: Type.String({
    description: "Relative or absolute path to the file to edit.",
  }),
  edits: Type.Array(BatchEditReplacementSchema, {
    minItems: 1,
    description: "One or more exact, non-overlapping replacements for this file.",
  }),
});

export const BatchEditParams = Type.Object({
  files: Type.Array(BatchEditFileSchema, {
    minItems: 1,
    description:
      "Ordered list of files and targeted replacements. All files are preflighted in memory and version-checked before any disk write occurs.",
  }),
});

export function registerBatchEditExtension(pi: ExtensionAPI): void {
  pi.registerTool({
    name: BATCH_EDIT_TOOL_NAME,
    label: "batch_edit",
    description:
      "Apply targeted exact-match edits across multiple files with full in-memory preflight and pre-write file-version verification. " +
      "If any file fails match/access/guardrail/version checks, 0 files are written to disk. " +
      "If an I/O error happens during the write phase, reports exact written and unwritten files without claiming false atomicity.",
    promptSnippet:
      "Apply coordinated exact-match edits across multiple files with in-memory preflight (0 writes if any file fails matching or version check)",
    promptGuidelines: [
      "Use batch_edit when a signature or symbol change spans multiple files so all matches are preflight-verified before writing the first file.",
      "Do not assume disk-level atomicity if a write-phase I/O error occurs; inspect the reported writtenFiles and unwrittenFiles or use /rewind.",
    ],
    parameters: BatchEditParams,
    annotations: { readOnlyHint: false },
    executionMode: "sequential",
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const files = (params.files ?? []) as BatchEditFileInput[];
      const result = await executeBatchEditPreflight({
        cwd: ctx.cwd,
        files,
        signal,
      });
      return {
        content: [{ type: "text", text: formatBatchEditSummary(result) }],
        details: result,
        ...(result.ok ? {} : { isError: true }),
      };
    },
  });
}
