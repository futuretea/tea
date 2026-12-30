import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type TeamCommandRuntime, getTeamArgumentCompletions, handleTeamCommand } from "./commands.js";

export { buildTeamPanelSnapshot, openTeamPanel } from "./panel-host.js";
export { formatTeamStatusText, getTeamArgumentCompletions, handleTeamCommand } from "./commands.js";

export function registerTeamExtension(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
  const runtime: TeamCommandRuntime = {
    sessionEpoch: 0,
    activeCloser: null,
  };

  const resetSession = () => {
    runtime.sessionEpoch += 1;
    const closer = runtime.activeCloser;
    runtime.activeCloser = null;
    closer?.();
  };

  pi.on("session_start", () => resetSession());
  pi.on("session_tree", () => resetSession());
  pi.on("session_shutdown", () => resetSession());

  pi.registerCommand("team", {
    description: "Configure team role models (leader, worker, advisor, reviewers, fast) & smart routes: /team [status | set | clear | help]",
    getArgumentCompletions: getTeamArgumentCompletions,
    async handler(args, ctx) {
      await handleTeamCommand({ pi, ctx, env, runtime, rawArgs: args });
    },
  });
}
