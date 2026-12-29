import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { resolvePositiveTerminalRows } from "../../../core/tui/action-hint.js";
import { isInteractiveTuiMode } from "../../session/branch-state.js";
import type { PromptEffectsState } from "./composer-effects-host.js";
import { RideMotion } from "./ride-motion.js";

const DARK_THEME = "tea-ember";
const LIGHT_THEME = "tea-ember-light";
const WIDGET = "tea-ride";
type Scene = "ride" | "dive";
type RidePalette = { previous: Theme; rideTheme: string; setting?: string };
const LABEL = { ride: "Ride", dive: "Dive" };

type UI = ExtensionContext["ui"];
type GetComposer = () => { focused: boolean; isShowingAutocomplete(): boolean; disposeEffects(): void } | undefined;

function resolveRideThemeName(theme: Pick<Theme, "appearance">): string {
  return theme.appearance === "light" ? LIGHT_THEME : DARK_THEME;
}

function isRideThemeName(name: string | undefined): boolean {
  return name === DARK_THEME || name === LIGHT_THEME;
}

// The live ui.theme is a forwarding proxy. Keep a concrete Theme, never that
// proxy or a string: setTheme(name) would persist to the user's settings.
function enter(ui: UI): { previous: Theme; rideTheme: string } | undefined {
  const name = ui.theme.name;
  const rideTheme = resolveRideThemeName(ui.theme);
  const previous = name && ui.getTheme(name);
  const ember = ui.getTheme(rideTheme);
  if (!previous || !ember) {
    ui.notify(!ember ? `Ride needs the bundled ${rideTheme} theme.` : "Ride cannot restore this unnamed or unavailable theme.", "warning");
    return;
  }
  if (name !== rideTheme && !ui.setTheme(ember).success) {
    ui.notify(`Ride could not switch to ${rideTheme}.`, "error");
    return;
  }
  return { previous, rideTheme };
}

function restore(ui: UI, palette: RidePalette, currentSetting: string | undefined): boolean {
  const { previous, rideTheme, setting } = palette;
  // A later /settings selection may itself be Ember (or a pair containing it).
  if (ui.theme.name !== rideTheme || previous.name === rideTheme || currentSetting !== setting) return true;
  if (ui.setTheme(previous).success) return true;
  ui.notify("Could not restore the previous theme. Choose it in /settings.", "error");
  return false;
}

type SceneState = { scene: "ride"; palette: RidePalette } | { scene: "dive" };

class RideController {
  private active?: SceneState & { motion: RideMotion };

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
    return { mode: "subtle", preset: state.preset, onSceneInput: event => motion.typing(event) };
  };

  private start(scene: Scene, ctx: ExtensionContext): boolean {
    const { ui } = ctx;
    const active = this.active;
    if (active?.scene === scene && (active.scene === "dive" || ui.theme.name === active.palette.rideTheme)) return true;
    const editor = this.getComposer();
    if (!editor) {
      ui.notify(`${LABEL[scene]} requires the Tea prompt editor.`, "warning");
      return false;
    }
    let state: SceneState;
    if (scene === "ride") {
      const setting = this.pi.getSettings().theme;
      const entered = enter(ui);
      if (!entered) return false;
      state = { scene, palette: { ...entered, setting } };
    } else {
      if (active?.scene === "ride" && !restore(ui, active.palette, this.pi.getSettings().theme)) return false;
      state = { scene };
    }
    if (active) {
      this.active = { ...state, motion: active.motion };
      if (scene !== active.scene) {
        editor.disposeEffects();
        active.motion.setScene(scene);
      }
      return true;
    }
    // isIdle() is also false during manual compaction, which never emits agent_settled.
    const working = ctx.signal !== undefined;
    editor.disposeEffects();
    ui.setWidget(WIDGET, (tui) => {
      const motion = new RideMotion(() => tui.requestRender());
      this.active = { ...state, motion };
      if (scene === "dive") motion.setScene(scene);
      if (working) motion.start(true);
      return {
        render: width => {
          const rows = resolvePositiveTerminalRows(tui.terminal.rows, process.stdout.rows);
          // Native selectors such as /tree replace the editor without a ui_prompt_start.
          const visible = editor.focused && !editor.isShowingAutocomplete() && this.getEffects().mode !== "off";
          return motion.render(width, rows, ui.theme, visible);
        },
        invalidate() {},
        dispose() { motion.stopClock(); },
      };
    }, { placement: "aboveEditor" });
    return Boolean(this.active);
  }

  stop(ui: UI): void {
    const active = this.active;
    if (!active) return;
    active.motion.stopClock();
    this.active = undefined;
    ui.setWidget(WIDGET, undefined);
    this.getComposer()?.disposeEffects();
    if (active.scene === "ride") restore(ui, active.palette, this.pi.getSettings().theme);
  }

  command(scene: Scene, args: string, ctx: ExtensionContext): void {
    if (!isInteractiveTuiMode(ctx)) return;
    const selected = this.active?.scene === scene;
    const action = args.trim().toLowerCase() || (selected ? "off" : "on");
    if (action === "on") {
      if (!this.start(scene, ctx)) return;
    } else if (action === "off") {
      if (selected) this.stop(ctx.ui);
    } else if (action !== "status") {
      ctx.ui.notify(`Usage: /${scene} [on|off|status]`, "warning");
      return;
    }
    if (this.active?.scene !== scene) {
      ctx.ui.notify(`${LABEL[scene]}: off.`, "info");
      return;
    }
    const detail = this.getEffects().mode === "off" ? "muted; check /effects status" : "7 rows; needs 34×22";
    const hint = scene === "ride" && !isRideThemeName(ctx.ui.theme.name)
      ? "/ride on to reapply Ember."
      : `/${scene} off to exit.`;
    ctx.ui.notify(`${LABEL[scene]}: on (${detail}). ${hint}`, "info");
  }
}

export function registerRide(pi: ExtensionAPI, getEffects: () => PromptEffectsState, getComposer: GetComposer) {
  const ride = new RideController(pi, getEffects, getComposer);
  for (const scene of ["ride", "dive"] as const) {
    const title = scene === "ride" ? "motorcycle track and Ember palette" : "dolphin and tide in the current theme";
    const actions = [
      { value: "on", label: "on", description: `Show the ${title}` },
      { value: "off", label: "off", description: `Exit ${LABEL[scene]}` },
      { value: "status", label: "status", description: `Show the current ${scene} mode` },
    ];
    pi.registerCommand(scene, {
      description: `Toggle the seven-row ${title} for this session: /${scene} [on|off|status]`,
      getArgumentCompletions(prefix) {
        const matches = actions.filter(item => item.value.startsWith(prefix.trimStart().toLowerCase()));
        return matches.length ? matches : null;
      },
      async handler(args, ctx) { ride.command(scene, args, ctx); },
    });
  }
  bindRideEvents(pi, ride);
  return ride;
}

function bindRideEvents(pi: ExtensionAPI, ride: RideController): void {
  let failed = false;
  pi.on("session_tree", () => { failed = false; ride.motion?.reset(); });
  pi.on("agent_start", () => { failed = false; ride.motion?.start(); });
  pi.on("message_start", ({ message }) => { if (message.role === "assistant") ride.motion?.resetStream(); });
  pi.on("message_update", event => { ride.motion?.stream(event.assistantMessageEvent); });
  pi.on("message_end", ({ message }) => {
    if (ride.motion && message.role === "assistant") {
      ride.motion.resetStream();
      failed = message.stopReason === "error" || message.stopReason === "aborted";
    }
  });
  pi.on("tool_execution_start", event => { ride.motion?.tool(event.toolCallId, event.toolName, event.parentToolCallId); });
  pi.on("tool_execution_end", event => { ride.motion?.tool(event.toolCallId); });
  pi.on("ui_prompt_start", () => { ride.motion?.setPrompt(true); });
  pi.on("ui_prompt_end", () => { ride.motion?.setPrompt(false); });
  pi.on("agent_settled", event => { ride.motion?.reset(event.aborted || failed ? "STOP" : "DONE"); });
  pi.on("session_shutdown", (_event, ctx) => { if (ride.motion) ride.stop(ctx.ui); });
}
