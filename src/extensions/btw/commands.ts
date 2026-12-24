import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BtwThreadMode } from "../../core/btw/side-session.js";

export const BTW_USAGE =
  "Usage: /btw [question] | ask [question] | new [question] | tangent [question] | inject | summarize | clear";

const BTW_SUBCOMMANDS: ReadonlyArray<readonly [string, string]> = [
  ["ask", "Read-only side question (read/grep/find/ls only)"],
  ["new", "Start a fresh contextual side thread"],
  ["tangent", "Start a contextless side thread"],
  ["inject", "Inject BTW thread into the main session"],
  ["summarize", "Summarize and inject BTW thread into main session"],
  ["clear", "Clear the current BTW side thread"],
  ["help", "Show /btw usage"],
];

const BTW_MODE_SUBCOMMANDS: Readonly<Record<string, { readonly mode: BtwThreadMode; readonly fresh: boolean }>> = {
  ask: { mode: "readonly", fresh: false },
  new: { mode: "contextual", fresh: true },
  tangent: { mode: "tangent", fresh: true },
};

const BTW_HELP_TOKENS = new Set(["help", "--help", "-h"]);

export type ParsedBtwCommand =
  | { readonly kind: "help" }
  | { readonly kind: "clear" }
  | { readonly kind: "handoff"; readonly summarize: boolean }
  | { readonly kind: "ask"; readonly mode: BtwThreadMode; readonly rest: string; readonly fresh: boolean };

export function parseBtwCommandArgs(rawArgs: string): ParsedBtwCommand {
  const trimmed = rawArgs.trim();
  const tokenMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  const head = (tokenMatch?.[1] ?? "").toLowerCase();
  const rest = tokenMatch?.[2]?.trim() ?? "";

  if (!rest) {
    if (BTW_HELP_TOKENS.has(head)) return { kind: "help" };
    if (head === "clear") return { kind: "clear" };
    if (head === "inject") return { kind: "handoff", summarize: false };
    if (head === "summarize") return { kind: "handoff", summarize: true };
  }
  const modeSpec = Object.hasOwn(BTW_MODE_SUBCOMMANDS, head) ? BTW_MODE_SUBCOMMANDS[head] : undefined;
  if (modeSpec) {
    return { kind: "ask", mode: modeSpec.mode, rest, fresh: modeSpec.fresh };
  }
  return { kind: "ask", mode: "contextual", rest: trimmed, fresh: false };
}

export function registerBtwSlashCommand(
  pi: ExtensionAPI,
  onDispatch: (args: string, ctx: ExtensionContext) => Promise<void>,
): void {
  pi.registerCommand("btw", {
    description: "Guarded side conversation: /btw [question | ask | new | tangent | inject | summarize | clear]",
    getArgumentCompletions(prefix: string) {
      if (prefix.includes(" ")) return null;
      const needle = prefix.trim().toLowerCase();
      const matches = BTW_SUBCOMMANDS.filter(([v]) => v.startsWith(needle)).map(([v, description]) => ({
        value: v,
        label: v,
        description,
      }));
      return matches.length > 0 ? matches : null;
    },
    async handler(args, ctx) {
      await onDispatch(args, ctx);
    },
  });
}
