import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const CLEAR_USAGE = "Usage: /clear (alias for /new — starts a new session)";

async function handleClearAliasCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
  const trimmed = args.trim();
  if (trimmed.length > 0) {
    const normalized = trimmed.toLowerCase();
    if (normalized === "help" || normalized === "-h" || normalized === "--help") {
      ctx.ui.notify(CLEAR_USAGE, "info");
      return;
    }
    ctx.ui.notify(CLEAR_USAGE, "warning");
    return;
  }

  await ctx.newSession({
    withSession: async (nextCtx) => {
      nextCtx.ui.notify("New session started", "info");
    },
  });
}

export function registerClearExtension(pi: ExtensionAPI): void {
  pi.registerCommand("clear", {
    description: "Start a new session (alias for /new)",
    async handler(args, ctx) {
      await handleClearAliasCommand(args, ctx);
    },
  });
}
