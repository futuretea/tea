import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, AutocompleteProvider, AutocompleteSuggestions } from "@earendil-works/pi-tui";
import type { SubagentCompletionCache } from "./subagent-overrides.js";
import { isInteractiveTuiMode } from "../session/branch-state.js";

function extractAgentMentionPrefix(line: string, cursorCol: number): string | null {
  const before = line.slice(0, cursorCol);
  const match = /(?:^|\s)(@[A-Za-z0-9._-]*)$/.exec(before);
  return match?.[1] ?? null;
}

const AGENT_PROVIDER_WRAPPED = Symbol.for("tea.agentAutocompleteWrapped");
const TEA_AUTOCOMPLETE_BASE = Symbol.for("tea.autocompleteWrappedBase");

export function attachAgentAutocompleteProvider(
  ctx: ExtensionContext,
  cache: SubagentCompletionCache,
): boolean {
  if (!isInteractiveTuiMode(ctx)) return false;
  const ui = ctx.ui as unknown as {
    addAutocompleteProvider?: (factory: (base: AutocompleteProvider) => AutocompleteProvider) => void;
  };
  if (typeof ui.addAutocompleteProvider !== "function") return false;

  ui.addAutocompleteProvider((base) => {
    if ((base as unknown as Record<symbol, unknown>)[AGENT_PROVIDER_WRAPPED]) return base;
    const wrapped: AutocompleteProvider & {
      [AGENT_PROVIDER_WRAPPED]: true;
      [TEA_AUTOCOMPLETE_BASE]: AutocompleteProvider;
    } = {
      [AGENT_PROVIDER_WRAPPED]: true,
      [TEA_AUTOCOMPLETE_BASE]: base,
      triggerCharacters: [...new Set([...(base.triggerCharacters ?? []), "@"])],
      async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
        const currentLine = lines[cursorLine] ?? "";
        const prefix = extractAgentMentionPrefix(currentLine, cursorCol);
        const baseRes = await base.getSuggestions(lines, cursorLine, cursorCol, options);
        if (!prefix || cache.roles.length === 0) return baseRes;

        const needle = prefix.slice(1).toLowerCase();
        const agentItems: AutocompleteItem[] = cache.roles
          .filter((role) => role.toLowerCase().startsWith(needle))
          .map((role) => ({ value: `@${role}`, label: `@${role}`, description: "subagent role" }));
        if (agentItems.length === 0) return baseRes;

        if (baseRes && baseRes.prefix === prefix) {
          const seen = new Set(agentItems.map((i) => i.value));
          const dedupBase = baseRes.items.filter((i) => !seen.has(i.value));
          return { prefix, items: [...agentItems, ...dedupBase] };
        }
        return { prefix, items: agentItems };
      },
      applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
        if (item.description === "subagent role" && prefix.startsWith("@")) {
          const line = lines[cursorLine] ?? "";
          const start = Math.max(0, cursorCol - prefix.length);
          const nextLine = `${line.slice(0, start)}${item.value} ${line.slice(cursorCol)}`;
          const nextLines = [...lines];
          nextLines[cursorLine] = nextLine;
          return { lines: nextLines, cursorLine, cursorCol: start + item.value.length + 1 };
        }
        return base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
      },
      shouldTriggerFileCompletion: base.shouldTriggerFileCompletion?.bind(base),
    };
    return wrapped;
  });
  return true;
}
