import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { resolvePositiveTerminalRows } from "../../../core/tui/action-hint.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import type { PromptEffectsState } from "./composer-effects-host.js";
import { RideMotion } from "./ride-motion.js";

const THEME = "tea-ember";
const WIDGET = "tea-ride";
const ACTIONS = [
  { value: "on", label: "on", description: "Temporarily switch to Ember and show the ride track" },
  { value: "off", label: "off", description: "Remove the track and restore the previous palette" },
  { value: "status", label: "status", description: "Show the current ride mode" },
];

type UI = ExtensionContext["ui"];
type GetComposer = () => { focused: boolean; isShowingAutocomplete(): boolean; disposeEffects(): void } | undefined;

// The live ui.theme is a forwarding proxy. Keep a concrete Theme, never that
// proxy or a string: setTheme(name) would persist to the user's settings.
function enter(ui: UI): Theme | undefined {
  const name = ui.theme.name;
  const previous = name && ui.getTheme(name);
  const ember = ui.getTheme(THEME);
  if (!previous || !ember) {
    ui.notify(!ember ? "Ride needs the bundled tea-ember theme." : "Ride cannot restore this unnamed or unavailable theme.", "warning");
    return;
  }
  if (name !== THEME && !ui.setTheme(ember).success) {
    ui.notify("Ride could not switch to tea-ember.", "error");
    return;
  }
  return previous;
}

class RideController {
  private active?: { previous: Theme; setting?: string; motion: RideMotion };

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly getEffects: () => PromptEffectsState,
    private readonly getComposer: GetComposer,
  ) {}

  get motion(): RideMotion | undefined {
    return this.active?.motion;
  }

  readonly composerState = (): PromptEffectsState => {
    const state = this.getEffects();
    const motion = this.motion;
    if (!motion || state.mode === "off") return state;
    return { mode: "subtle", preset: state.preset, onRideInput: submit => motion.typing(submit) };
  };

  private start(ctx: ExtensionContext): void {
    const ui = ctx.ui;
    if (this.active && ui.theme.name === THEME) return;
    const editor = this.getComposer();
    if (!editor) {
      ui.notify("Ride requires the Tea prompt editor.", "warning");
      return;
    }
    // isIdle() is also false during manual compaction, which never emits agent_settled.
    const working = ctx.signal !== undefined;
    const setting = this.pi.getSettings().theme;
    const previous = enter(ui);
    if (!previous) return;
    if (this.active) {
      // Reapply after Pi previews or selects another palette, without restarting the ride.
      this.active.previous = previous;
      this.active.setting = setting;
      return;
    }
    editor.disposeEffects();
    ui.setWidget(WIDGET, (tui, theme) => {
      const motion = new RideMotion(() => tui.requestRender());
      this.active = { previous, setting, motion };
      if (working) motion.start();
      return {
        render: width => {
          const rows = resolvePositiveTerminalRows(tui.terminal.rows, process.stdout.rows);
          // Native selectors such as /tree replace the editor without a ui_prompt_start.
          const visible = editor.focused && !editor.isShowingAutocomplete() && this.getEffects().mode !== "off";
          return motion.render(width, rows, theme, visible);
        },
        invalidate() {},
        dispose() { motion.stopClock(); },
      };
    }, { placement: "aboveEditor" });
  }

  stop(ui: UI): void {
    if (!this.active) return;
    const { previous, setting, motion } = this.active;
    motion.stopClock();
    this.active = undefined;
    ui.setWidget(WIDGET, undefined);
    this.getComposer()?.disposeEffects();
    // A later /settings selection may itself be Ember (or a pair containing it).
    if (ui.theme.name !== THEME || previous.name === THEME || this.pi.getSettings().theme !== setting) return;
    if (!ui.setTheme(previous).success) {
      ui.notify("Could not restore the previous theme. Choose it in /settings.", "error");
    }
  }

  command(args: string, ctx: ExtensionContext): void {
    if (!isInteractiveTuiMode(ctx)) return;
    const action = args.trim().toLowerCase() || (this.active ? "off" : "on");
    if (action === "on") {
      this.start(ctx);
      if (!this.active) return;
    } else if (action === "off") this.stop(ctx.ui);
    else if (action !== "status") {
      ctx.ui.notify("Usage: /ride [on|off|status]", "warning");
      return;
    }
    const muted = this.getEffects().mode === "off";
    const detail = muted ? "track muted; check /effects status" : "7 rows; needs 34×22";
    const hint = ctx.ui.theme.name === THEME ? "/ride off to exit." : "/ride on to reapply Ember.";
    ctx.ui.notify(this.active ? `Ride: on (${detail}). ${hint}` : "Ride: off.", "info");
  }
}

export function registerRide(pi: ExtensionAPI, getEffects: () => PromptEffectsState, getComposer: GetComposer) {
  const ride = new RideController(pi, getEffects, getComposer);
  pi.registerCommand("ride", {
    description: "Toggle the seven-row ride track and Ember palette for this session: /ride [on|off|status]",
    getArgumentCompletions(prefix) {
      const matches = ACTIONS.filter(item => item.value.startsWith(prefix.trimStart().toLowerCase()));
      return matches.length ? matches : null;
    },
    async handler(args, ctx) { ride.command(args, ctx); },
  });
  bindRideEvents(pi, ride);
  return ride;
}

function bindRideEvents(pi: ExtensionAPI, ride: RideController): void {
  let failed = false;
  pi.on("session_tree", () => { failed = false; ride.motion?.reset(); });
  pi.on("agent_start", () => { failed = false; ride.motion?.start(); });
  pi.on("message_update", event => { ride.motion?.stream(event.assistantMessageEvent.type); });
  pi.on("message_end", ({ message }) => {
    if (ride.motion && message.role === "assistant") failed = message.stopReason === "error" || message.stopReason === "aborted";
  });
  pi.on("tool_execution_start", event => { ride.motion?.tool(event.toolCallId, event.toolName, event.parentToolCallId); });
  pi.on("tool_execution_end", event => { ride.motion?.tool(event.toolCallId); });
  pi.on("ui_prompt_start", () => { ride.motion?.setPrompt(true); });
  pi.on("ui_prompt_end", () => { ride.motion?.setPrompt(false); });
  pi.on("agent_settled", event => { ride.motion?.reset(event.aborted || failed ? "STOP" : "DONE"); });
  pi.on("session_shutdown", (_event, ctx) => { if (ride.motion) ride.stop(ctx.ui); });
}
