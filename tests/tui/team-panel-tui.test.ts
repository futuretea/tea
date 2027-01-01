import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { clearEffectiveConfigCache } from "../../src/core/config/config-cache.js";
import { VIRTUAL_MODEL_API, VIRTUAL_ROUTE_PROVIDER } from "../../src/core/config/routing/config.js";
import { renderTeamPanel } from "../../src/core/tui/team/panel-render.js";
import { type TeamPanelBanner, type TeamPanelHitMap, type TeamPanelSnapshot, TeamPanelState } from "../../src/core/tui/team/panel-state.js";
import { type FooterThemeAdapter, measureVisibleWidth } from "../../src/core/tui/tui-primitives.js";
import { registerTeamExtension } from "../../src/extensions/router/team/index.js";
import { buildTeamPanelSnapshot, openTeamPanel } from "../../src/extensions/router/team/panel-host.js";
import { handleTeamProfileAction } from "../../src/extensions/router/team/profile-actions.js";
import { handleDeleteRouteAction, handleRouteEditorAction } from "../../src/extensions/router/team/route-editor-host.js";
import { renderInVirtualTerminal } from "./virtual-terminal.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
  clearEffectiveConfigCache();
  while (cleanups.length > 0) cleanups.pop()?.();
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ANSI_THEME: FooterThemeAdapter = {
  fg(color, text) {
    const code = color === "accent" ? "36" : color === "success" ? "32" : color === "error" ? "31" : color === "warning" ? "33" : "37";
    return `\x1b[${code}m${text}\x1b[0m`;
  },
  bold(text) {
    return `\x1b[1m${text}\x1b[0m`;
  },
};

function makeSampleSnapshot(): TeamPanelSnapshot {
  return {
    activeTeamKey: "claude",
    activeTeamProfileId: "claude",
    activeTeamName: "Claude",
    activeTeamScope: "session",
    activeTeamIsDefault: true,
    defaultTeamKey: "claude",
    profiles: [
      {
        key: "claude",
        profileId: "claude",
        displayName: "Claude",
        isBase: false,
        isActive: true,
        isDefault: true,
        leaderRef: "tea/leader-ha",
        workerRef: "anthropic/claude-sonnet-4-6",
        roleSummary: "Leader tea/leader-ha · Worker anthropic/claude-sonnet-4-6·medium",
        sourceLabel: "shared",
      },
      {
        key: "codex",
        profileId: "codex",
        displayName: "Codex",
        isBase: false,
        isActive: false,
        isDefault: false,
        leaderRef: "openai/gpt-5.4",
        roleSummary: "Leader openai/gpt-5.4·high",
        sourceLabel: "local",
      },
    ],
    rows: [
      {
        role: "leader", label: "Leader", shortLabel: "Leader", section: "execution",
        description: "Main session orchestrator.", modelRef: "tea/leader-ha", resolvedPrimaryRef: "anthropic/claude-opus-4-6",
        effort: "high", availableEfforts: [], isRoute: true, sourceLabel: "shared", isExplicit: true, isInherited: false,
      },
      {
        role: "worker", label: "Worker", shortLabel: "Worker", section: "execution",
        description: "Coding & fixes.", modelRef: "anthropic/claude-sonnet-4-6", effort: "medium",
        availableEfforts: ["off", "low", "medium", "high"], isRoute: false, sourceLabel: "local", isExplicit: true, isInherited: false,
      },
      {
        role: "advisor", label: "Advisor", shortLabel: "Advisor", section: "execution",
        description: "Tool-free second opinion.", modelRef: "tea/leader-ha", resolvedPrimaryRef: "anthropic/claude-opus-4-6",
        effort: "high", availableEfforts: [], isRoute: true, sourceLabel: "← Leader", isExplicit: false, isInherited: true, statusTag: "[standby]",
      },
      {
        role: "reviewer", label: "Work Review", shortLabel: "Work Rev", section: "review",
        description: "Code review.", modelRef: "openai/gpt-5.4", effort: "high",
        availableEfforts: ["low", "medium", "high"], isRoute: false, sourceLabel: "shared", isExplicit: true, isInherited: false,
      },
      {
        role: "planReviewer", label: "Plan Review", shortLabel: "Plan Rev", section: "review",
        description: "Plan review.", modelRef: "openai/gpt-5.4", effort: "high",
        availableEfforts: ["low", "medium", "high"], isRoute: false, sourceLabel: "← Work Review", isExplicit: false, isInherited: true,
      },
      {
        role: "securityReviewer", label: "Security Review", shortLabel: "Sec Rev", section: "review",
        description: "Security review.", modelRef: "openai/gpt-5.4", effort: "high",
        availableEfforts: ["low", "medium", "high"], isRoute: false, sourceLabel: "← Work Review", isExplicit: false, isInherited: true,
      },
      {
        role: "fast", label: "Fast Utility", shortLabel: "Fast", section: "utility",
        description: "Lightweight utility.", modelRef: "openai/gpt-5-mini",
        availableEfforts: ["off"], isRoute: false, sourceLabel: "shared", isExplicit: true, isInherited: false,
      },
    ],
    routes: [
      {
        route: {
          id: "leader-ha", name: "Leader HA",
          primary: { model: "anthropic/claude-opus-4-6", effort: "high" },
          fallback: ["openai/gpt-5.4"],
          primarySkills: [], primaryPatterns: [],
        },
        usedByRoles: ["Leader", "Advisor"],
      },
    ],
    advisorEnabled: true,
    advisorActive: false,
    advisorStandbyReason: "same-as-current",
    advisorMaxCalls: 2,
    advisorMaxContext: 48_000,
    planHandoff: "compact",
    fastModelRef: "openai/gpt-5-mini",
    customCardsSummary: [],
    leaderSummary: "tea/leader-ha",
    saveTarget: "local",
    saveTargetLabel: "tea.local.json",
    hasAnyExplicitSubRole: true,
  };
}

describe("/team TUI panel rendering, responsive layout, and keyboard/mouse state", () => {
  it("renders all 4 tabs, Route Editor, and Profile Editor with zero wrapped rows across 120/100/80/60/40 cols", async () => {
    const state = new TeamPanelState(makeSampleSnapshot());
    for (const tab of ["team", "profiles", "routes", "advanced"] as const) {
      state.tab = tab;
      for (const cols of [120, 100, 80, 60, 40]) {
        const lines = renderTeamPanel(state, cols, ANSI_THEME, { terminalRows: 24 });
        expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
        const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
        expect(vt.wrappedRows).toEqual([]);
      }
    }

    state.tab = "profiles";
    state.openProfileEditor("claude");
    for (const cols of [120, 80, 60, 40]) {
      const lines = renderTeamPanel(state, cols, ANSI_THEME, { terminalRows: 24 });
      expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
      expect(vt.wrappedRows).toEqual([]);
    }
    state.closeProfileEditor();

    state.tab = "routes";
    state.openRouteEditor(state.snapshot.routes[0]!.route, ["Leader"]);
    for (const cols of [120, 80, 60, 40]) {
      const lines = renderTeamPanel(state, cols, ANSI_THEME, { terminalRows: 24 });
      expect(lines.every((l) => measureVisibleWidth(l) <= cols)).toBe(true);
      const vt = await renderInVirtualTerminal(lines, { cols, rows: lines.length + 2 });
      expect(vt.wrappedRows).toEqual([]);
    }
  });

  it("handles Profiles tab switching, duplicate, set-default, delete, reset, and Profile Editor validation", () => {
    const state = new TeamPanelState(makeSampleSnapshot());
    // Pressing 't' in Team tab jumps directly to Profiles tab
    expect(state.handleInput("t")).toBeNull();
    expect(state.tab).toBe("profiles");

    // Move to "codex" row -> Enter emits use_profile, D emits set_default_profile, x emits delete_profile
    state.handleInput("j");
    expect(state.handleInput("\r")).toEqual({ kind: "use_profile", teamId: "codex" });
    expect(state.handleInput("D")).toEqual({ kind: "set_default_profile", profileId: "codex" });
    expect(state.handleInput("x")).toEqual({ kind: "delete_profile", profileId: "codex" });
    expect(state.handleInput("r")).toEqual({ kind: "reset_session_team" });

    // Press 'd' to duplicate "codex" -> opens Profile Editor pre-populated with copyFrom="codex"
    expect(state.handleInput("d")).toBeNull();
    expect(state.profileEditor).not.toBeNull();
    expect(state.profileEditor?.selectedCopyOption.key).toBe("codex");

    // Empty ID fails cleanly
    expect(state.handleInput("\x13")).toBeNull();
    expect(state.profileEditor?.error).toContain("Profile ID");

    // Duplicate ID "claude" fails cleanly
    state.handleInput("\r");
    for (const ch of "claude") state.handleInput(ch);
    state.handleInput("\r");
    expect(state.handleInput("\x13")).toBeNull();
    expect(state.profileEditor?.error).toContain("already exists");

    // Valid new ID "budget" + CJK display name emits profile_save
    state.handleInput("\r");
    for (let i = 0; i < 6; i += 1) state.handleInput("\x7f");
    for (const ch of "budget") state.handleInput(ch);
    state.handleInput("\r");
    state.handleInput("j"); // Name field
    state.handleInput("\r");
    state.handleInput("省钱版");
    state.handleInput("\r");
    expect(state.handleInput("\x13")).toEqual({
      kind: "profile_save",
      id: "budget",
      name: "省钱版",
      copyFrom: "codex",
    });
  });

  it("handles keyboard actions, inline effort on routes vs physical, mouse tab/row/save-target clicks, and Route Editor validation", () => {
    const state = new TeamPanelState(makeSampleSnapshot());
    let hitMap: TeamPanelHitMap | null = null;
    renderTeamPanel(state, 100, ANSI_THEME, { onHitMap: (m) => { hitMap = m; } });
    expect(hitMap).not.toBeNull();

    // Leader is a smart route -> pressing right arrow displays helpful info banner instead of emitting step_role_effort
    expect(state.handleInput("\x1b[C")).toBeNull();
    expect(state.banner?.text).toContain("managed per tier by this smart route");

    // Down to Worker (physical model) -> right arrow emits step_role_effort
    state.handleInput("j");
    expect(state.handleInput("\x1b[C")).toEqual({ kind: "step_role_effort", role: "worker", delta: 1 });
    expect(state.handleInput("\r")).toEqual({ kind: "pick_role_model", role: "worker" });

    // Down to Advisor -> Space emits toggle_advisor
    state.handleInput("j");
    expect(state.handleInput(" ")).toEqual({ kind: "toggle_advisor" });

    // 's' toggles save target
    expect(state.handleInput("s")).toEqual({ kind: "toggle_save_target" });

    // Mouse click on Routes tab switches tab cleanly
    const routesTabHit = hitMap!.tabHits.find((t) => t.value === "routes")!;
    const clickRes = state.handleMouse({ type: "click", button: "left", x: routesTabHit.startX, y: routesTabHit.row }, hitMap);
    expect(clickRes.render).toBe(true);
    expect(state.tab).toBe("routes");

    // Mouse click on Save target pill emits toggle_save_target
    const saveClick = state.handleMouse(
      { type: "click", button: "left", x: hitMap!.saveTargetHit!.startX, y: hitMap!.saveTargetHit!.row },
      hitMap,
    );
    expect(saveClick.action).toEqual({ kind: "toggle_save_target" });

    // Open new route editor and validate empty ID/primary fail cleanly
    state.handleInput("n");
    expect(state.routeEditor).not.toBeNull();
    expect(state.handleInput("\x13")).toBeNull(); // Ctrl+S -> error because ID is empty
    expect(state.routeEditor?.error).toContain("Route ID");

    // Type ID "review-ha" + assign primary + Ctrl+S emits route_save with economy omitted (HA route)
    state.handleInput("\r"); // enter text edit for ID
    for (const ch of "review-ha") state.handleInput(ch);
    state.handleInput("\r"); // confirm ID
    state.routeEditor!.draft.primaryModel = "openai/gpt-5.4";
    const saved = state.handleInput("\x13");
    expect(saved).toMatchObject({
      kind: "route_save",
      route: { id: "review-ha", primary: { model: "openai/gpt-5.4" } },
    });
    if (saved?.kind === "route_save") expect(saved.route.economy).toBeUndefined();
  });
});

describe("/team extension live host, persistence, CLI subcommands, and lifecycle guards", () => {
  it("supports /team set, status, clear, completions, live route registration, and pre-aborted / session_tree cleanup", async () => {
    const teaHome = makeTempDir("tea-team-ext-home-");
    const repo = makeTempDir("tea-team-ext-repo-");
    const notifications: Array<{ text: string; level: string }> = [];
    const registeredVirtuals = new Map<string, { provider: string; id: string }>();
    const handlers = new Map<string, Array<(e: unknown, ctx: ExtensionContext) => void>>();
    const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (p: string) => unknown }>();

    const physicalModels = [
      { provider: "anthropic", id: "claude-opus-4-6", reasoning: true },
      { provider: "anthropic", id: "claude-sonnet-4-6", reasoning: true },
      { provider: "openai", id: "gpt-5.4", reasoning: true },
    ];
    let currentModel: Record<string, unknown> = physicalModels[0]!;
    let currentThinking = "high";

    const pi = {
      events: { emit() {} },
      on(event: string, fn: (e: unknown, ctx: ExtensionContext) => void) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand(name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (p: string) => unknown }) {
        commands.set(name, def);
      },
      registerVirtualModel(def: { provider: string; id: string }) {
        registeredVirtuals.set(`${def.provider}/${def.id}`, def);
      },
      unregisterVirtualModel(provider: string, id: string) {
        registeredVirtuals.delete(`${provider}/${id}`);
      },
      async setModel(m: Record<string, unknown>) { currentModel = m; return true; },
      setThinkingLevel(l: string) { currentThinking = l; },
    } as unknown as ExtensionAPI;

    const env = { ...process.env, HOME: teaHome, TEA_HOME: teaHome };
    registerTeamExtension(pi, env);
    expect(commands.has("team")).toBe(true);
    const cmd = commands.get("team")!;
    expect(cmd.getArgumentCompletions?.("se")).toBeTruthy();
    expect(cmd.getArgumentCompletions?.("set plan")).toBeTruthy();

    const makeCtx = (extra?: Partial<ExtensionContext>) =>
      ({
        cwd: repo,
        hasUI: true,
        mode: "tui",
        get model() { return currentModel; },
        get thinkingLevel() { return currentThinking; },
        modelRegistry: {
          getAll: () => [
            ...physicalModels,
            ...[...registeredVirtuals.values()].map((v) => ({ ...v, api: VIRTUAL_MODEL_API, reasoning: false })),
          ],
          find: (p: string, id: string) =>
            [...physicalModels, ...[...registeredVirtuals.values()].map((v) => ({ ...v, api: VIRTUAL_MODEL_API }))]
              .find((m) => m.provider === p && m.id === id),
          hasConfiguredAuth: () => true,
        },
        sessionManager: { getBranch: () => [], getEntries: () => [] },
        ui: {
          notify(text: string, level = "info") { notifications.push({ text, level }); },
          setStatus() {},
        },
        ...extra,
      }) as unknown as ExtensionContext;

    const ctx = makeCtx();
    await cmd.handler("set worker anthropic/claude-sonnet-4-6 medium --save=local", ctx);
    const localJson = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as { team?: Record<string, unknown> };
    expect(localJson.team?.worker).toEqual({ model: "anthropic/claude-sonnet-4-6", effort: "medium" });

    // Setting leader syncs settings.json AND live model
    writeFileSync(join(teaHome, "settings.json"), JSON.stringify({}), "utf8");
    await cmd.handler("set leader openai/gpt-5.4 high --save=shared", ctx);
    expect((currentModel as { id: string }).id).toBe("gpt-5.4");
    const settings = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(settings.defaultProvider).toBe("openai");
    expect(settings.defaultModel).toBe("gpt-5.4");

    // Status reflects updated team
    notifications.length = 0;
    await cmd.handler("status", ctx);
    expect(notifications.at(-1)?.text).toContain("openai/gpt-5.4");
    expect(notifications.at(-1)?.text).toContain("anthropic/claude-sonnet-4-6");

    // Snapshot builds cleanly with route usage
    const snap = buildTeamPanelSnapshot({ ctx, env, saveTarget: "local" });
    expect(snap.rows).toHaveLength(7);
    expect(snap.rows.find((r) => r.role === "worker")?.sourceLabel).toBe("local");

    // Pre-aborted signal MUST NOT mount ui.custom
    let customMounted = false;
    const ac = new AbortController();
    ac.abort();
    await openTeamPanel({
      pi,
      ctx: makeCtx({
        ui: {
          notify() {},
          setStatus() {},
          async custom() { customMounted = true; return undefined; },
        } as unknown as ExtensionContext["ui"],
      }),
      env,
      getEpoch: () => 0,
      setActiveCloser: () => {},
      clearActiveCloser: () => {},
      signal: ac.signal,
    });
    expect(customMounted).toBe(false);

    // Mounted panel exposes capturesViewportInput=true and closes cleanly on session_tree
    let capturedViewport = false;
    let closeResolved = false;
    const interactiveCtx = makeCtx({
      ui: {
        notify() {},
        setStatus() {},
        async custom<T>(factory: (tui: { requestRender(): void }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => { capturesViewportInput?: boolean; render(w: number): string[] }) {
          return await new Promise<T>((resolve) => {
            const comp = factory({ requestRender() {} }, ANSI_THEME, {}, (val) => { closeResolved = true; resolve(val); });
            capturedViewport = comp.capturesViewportInput === true;
            expect(comp.render(100).length).toBeGreaterThan(8);
            queueMicrotask(() => {
              for (const fn of handlers.get("session_tree") ?? []) fn({}, interactiveCtx);
            });
          });
        },
      } as unknown as ExtensionContext["ui"],
    });
    await cmd.handler("", interactiveCtx);
    expect(capturedViewport).toBe(true);
    expect(closeResolved).toBe(true);

    // Clear worker override
    await cmd.handler("clear worker --save=local", ctx);
    const localAfterClear = JSON.parse(readFileSync(join(teaHome, "tea.local.json"), "utf8")) as { team?: Record<string, unknown> };
    expect(localAfterClear.team?.worker).toBeNull();
  });

  it("clamps body height adaptively on short terminals (12-14 rows), keeps cursor visible with accurate hitMap, and sanitizes route fallbacks", () => {
    const base = makeSampleSnapshot();
    const manyRoutes = Array.from({ length: 12 }, (_, idx) => ({
      route: {
        id: `route-${idx + 1}`,
        name: `Route ${idx + 1}`,
        primary: { model: "anthropic/claude-opus-4-6", effort: "high" as const },
        fallback: [`openai/gpt-5.4\x1b[31m-evil-${idx + 1}\x07`],
        primarySkills: [],
        primaryPatterns: [],
      },
      usedByRoles: idx === 0 ? ["Leader"] : [],
    }));
    const state = new TeamPanelState({ ...base, routes: manyRoutes });

    // Team tab on a 14-row terminal must fit within terminalRows and show overflow indicator
    const hitMapRef: { current: TeamPanelHitMap | null } = { current: null };
    const teamShort = renderTeamPanel(state, 90, ANSI_THEME, { terminalRows: 14, onHitMap: (m) => { hitMapRef.current = m; } });
    expect(teamShort.length).toBeLessThanOrEqual(14);
    expect(teamShort.join("\n")).toContain("more below");
    expect(teamShort.join("\n")).toContain("›");

    // Navigate down to last role ("Fast") and verify cursor stays visible and hitMap matches visible row
    for (let i = 0; i < 6; i += 1) state.handleInput("j");
    const teamBottom = renderTeamPanel(state, 90, ANSI_THEME, { terminalRows: 14, onHitMap: (m) => { hitMapRef.current = m; } });
    expect(teamBottom.length).toBeLessThanOrEqual(14);
    expect(teamBottom.join("\n")).toContain("Fast");
    expect(teamBottom.join("\n")).toContain("more above");
    const mappedValues = [...(hitMapRef.current?.rowMap.values() ?? [])];
    expect(mappedValues).toContain(6);

    // Routes tab with 12 routes on a 12-row terminal clamps height and strips raw ANSI/BEL from fallback strings
    state.handleInput("\t"); // Team -> Profiles
    state.handleInput("\t"); // Profiles -> Routes
    expect(state.tab).toBe("routes");
    const routesShort = renderTeamPanel(state, 100, ANSI_THEME, { terminalRows: 12 });
    expect(routesShort.length).toBeLessThanOrEqual(12);
    const routesJoined = routesShort.join("\n");
    expect(routesJoined).toContain("more below");
    expect(routesJoined).not.toContain("\x07");
    expect(routesJoined).not.toContain("\x1b[31m-evil-1");

    // Route Editor subview on a 12-row terminal also clamps height cleanly
    state.openRouteEditor(manyRoutes[0]!.route, ["Leader"]);
    const editorShort = renderTeamPanel(state, 100, ANSI_THEME, { terminalRows: 12 });
    expect(editorShort.length).toBeLessThanOrEqual(12);
    expect(editorShort.join("\n")).toContain("›");
  });

  it("executes live route-editor-host and profile-actions mutations: save, reconcile, in-use refusal, cross-layer warnings, default cleanup, and stale guards", async () => {
    const teaHome = makeTempDir("tea-panel-hosts-home-");
    const repo = makeTempDir("tea-panel-hosts-repo-");
    const env = { ...process.env, TEA_HOME: teaHome };

    writeFileSync(
      join(teaHome, "settings.json"),
      JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-opus-4-6", defaultThinkingLevel: "high" }),
      "utf8",
    );
    writeFileSync(
      join(teaHome, "tea.config.json"),
      JSON.stringify({
        routing: {
          routes: [
            {
              id: "shared-ha",
              name: "Shared HA",
              primary: { model: "anthropic/claude-opus-4-6", effort: "high" },
              fallback: ["openai/gpt-5.4"],
            },
          ],
        },
        team: {
          default: "claude",
          profiles: {
            claude: {
              name: "Claude",
              leader: { model: "anthropic/claude-opus-4-6", effort: "high" },
              worker: { model: "tea/shared-ha" },
            },
          },
        },
      }),
      "utf8",
    );

    const physicalModels = [
      { provider: "anthropic", id: "claude-opus-4-6", name: "Opus", reasoning: true, api: "anthropic-messages" },
      { provider: "openai", id: "gpt-5.4", name: "GPT-5.4", reasoning: true, api: "openai-responses" },
      { provider: "anthropic", id: "claude-haiku-4-5", name: "Haiku", reasoning: false, api: "anthropic-messages" },
    ];
    const registeredVirtuals = new Map<string, { provider: string; id: string; name?: string; api: string; reasoning: boolean }>();
    registeredVirtuals.set("shared-ha", { provider: VIRTUAL_ROUTE_PROVIDER, id: "shared-ha", name: "Shared HA", api: VIRTUAL_MODEL_API, reasoning: false });
    let currentModel: { provider: string; id: string; api?: string; reasoning?: boolean } = physicalModels[0]!;
    let currentEffort = "high";
    const entries: Array<{ type: string; customType: string; data: unknown }> = [];
    const banners: Array<TeamPanelBanner | undefined> = [];
    const statuses = new Map<string, string | undefined>();

    const pi = {
      registerVirtualModel(def: { provider: string; id: string; name?: string }) {
        registeredVirtuals.set(def.id, { ...def, api: VIRTUAL_MODEL_API, reasoning: false });
      },
      unregisterVirtualModel(_provider: string, id: string) {
        registeredVirtuals.delete(id);
      },
      appendEntry(customType: string, data: unknown) {
        entries.push({ type: "custom", customType, data });
      },
      async setModel(m: { provider: string; id: string; api?: string; reasoning?: boolean }) {
        currentModel = m;
        return true;
      },
      setThinkingLevel(level: string) {
        currentEffort = level;
      },
      getThinkingLevel: () => currentEffort,
      events: { emit() {}, on: () => () => {} },
    } as unknown as ExtensionAPI;

    const allModels = () => [...physicalModels, ...registeredVirtuals.values()];
    const ctx = {
      cwd: repo,
      hasUI: true,
      mode: "tui",
      get model() {
        return currentModel;
      },
      get thinkingLevel() {
        return currentEffort;
      },
      modelRegistry: {
        getAll: allModels,
        find: (p: string, id: string) => allModels().find((m) => m.provider === p && m.id === id),
        hasConfiguredAuth: () => true,
      },
      sessionManager: { getBranch: () => entries, getEntries: () => entries },
      ui: {
        notify() {},
        setStatus: (k: string, v: string | undefined) => statuses.set(k, v),
        // Used by openGroupedModelPicker during route_pick_model: select Haiku (non-reasoning) immediately
        async custom<T>(factory: (tui: { requestRender(): void }, theme: FooterThemeAdapter, kb: unknown, done: (v: T) => void) => { handleInput(k: string): void; render(w: number): string[] }) {
          return await new Promise<T>((resolve) => {
            const comp = factory({ requestRender() {} }, ANSI_THEME, {}, (val) => resolve(val));
            comp.handleInput("h");
            comp.handleInput("a");
            comp.handleInput("i");
            comp.handleInput("k");
            comp.handleInput("u");
            comp.handleInput("\r");
          });
        },
      },
    } as unknown as ExtensionContext;

    const state = new TeamPanelState(buildTeamPanelSnapshot({ ctx, env, saveTarget: "local" }));
    let isCurrentFlag = true;
    const makeRouteHost = (saveTarget: "local" | "shared") => ({
      pi,
      ctx,
      env,
      saveTarget,
      state,
      signal: new AbortController().signal,
      isCurrent: () => isCurrentFlag,
      refreshPanel: (banner?: TeamPanelBanner) => {
        banners.push(banner);
        state.updateSnapshot(buildTeamPanelSnapshot({ ctx, env, saveTarget }), banner);
      },
    });

    // 1. route_pick_model clears incompatible effort when switching primary to non-reasoning model, then route_step_effort reports unsupported
    state.openRouteEditor(
      { id: "fast-ha", name: "Fast HA", primary: { model: "anthropic/claude-opus-4-6", effort: "high" }, fallback: [], primarySkills: [], primaryPatterns: [] },
      [],
    );
    await handleRouteEditorAction(makeRouteHost("local"), { kind: "route_pick_model", field: "primary" });
    expect(state.routeEditor?.draft.primaryModel).toBe("anthropic/claude-haiku-4-5");
    expect(state.routeEditor?.draft.primaryEffort).toBeUndefined();
    await handleRouteEditorAction(makeRouteHost("local"), { kind: "route_step_effort", field: "primary", delta: 1 });
    expect(state.routeEditor?.error).toContain("does not support configurable effort");

    // 2. route_save persists new route to tea.local.json and reconciles registered virtual models live
    await handleRouteEditorAction(makeRouteHost("local"), {
      kind: "route_save",
      route: {
        id: "fast-ha",
        name: "Fast HA",
        primary: { model: "openai/gpt-5.4", effort: "medium" },
        fallback: ["anthropic/claude-haiku-4-5"],
        primarySkills: [],
        primaryPatterns: [],
      },
    });
    expect(state.routeEditor).toBeNull();
    expect(registeredVirtuals.has("fast-ha")).toBe(true);
    expect(banners.at(-1)?.level).toBe("info");

    // 3. handleDeleteRouteAction refuses deletion while route is referenced by a team role
    await handleDeleteRouteAction(makeRouteHost("shared"), "shared-ha");
    expect(banners.at(-1)?.level).toBe("warning");
    expect(banners.at(-1)?.text).toContain("Cannot delete tea/shared-ha");
    expect(registeredVirtuals.has("shared-ha")).toBe(true);

    // 4. handleDeleteRouteAction warns on cross-layer shadowing when deleting a shared route from local scope
    await handleDeleteRouteAction(makeRouteHost("local"), "fast-ha");
    expect(banners.at(-1)?.level).toBe("info");
    expect(registeredVirtuals.has("fast-ha")).toBe(false);
    // Add an unused shared route and try deleting from local scope -> cross-layer warning
    await handleRouteEditorAction(makeRouteHost("shared"), {
      kind: "route_save",
      route: { id: "shared-unused", name: "Unused Shared", primary: { model: "openai/gpt-5.4" }, fallback: [], primarySkills: [], primaryPatterns: [] },
    });
    await handleDeleteRouteAction(makeRouteHost("local"), "shared-unused");
    expect(banners.at(-1)?.level).toBe("warning");
    expect(banners.at(-1)?.text).toContain("tea.config.json");
    expect(registeredVirtuals.has("shared-unused")).toBe(true);

    // 5. handleTeamProfileAction: profile_save copies slots, activates new profile, and switches to Team tab
    let profileChangedCount = 0;
    const makeProfileHost = (saveTarget: "local" | "shared") => ({
      pi,
      ctx,
      env,
      saveTarget,
      state,
      isCurrent: () => isCurrentFlag,
      refreshPanel: (banner?: TeamPanelBanner) => {
        banners.push(banner);
        state.updateSnapshot(buildTeamPanelSnapshot({ ctx, env, saveTarget }), banner);
      },
      onProfilesChanged: () => {
        profileChangedCount += 1;
      },
    });
    state.tab = "profiles";
    await handleTeamProfileAction(makeProfileHost("local"), {
      kind: "profile_save",
      id: "codex-copy",
      name: "Codex Copy",
      copyFrom: "claude",
    });
    expect(state.tab).toBe("team");
    expect(state.snapshot.activeTeamKey).toBe("codex-copy");
    expect(profileChangedCount).toBe(1);

    // 6. set_default_profile updates team.default and syncs settings.json; delete_profile warns on cross-layer shared profile
    await handleTeamProfileAction(makeProfileHost("local"), { kind: "set_default_profile", profileId: "codex-copy" });
    expect(banners.at(-1)?.level).toBe("info");
    await handleTeamProfileAction(makeProfileHost("local"), { kind: "delete_profile", profileId: "claude" });
    expect(banners.at(-1)?.level).toBe("warning");
    expect(banners.at(-1)?.text).toContain("tea.config.json");

    // 7. Deleting active default local profile clears dangling team.default, re-syncs settings.json, and resets active session
    await handleTeamProfileAction(makeProfileHost("local"), { kind: "delete_profile", profileId: "codex-copy" });
    expect(banners.at(-1)?.level).toBe("info");
    expect(state.snapshot.activeTeamKey).toBe("claude");
    const settingsAfterDelete = JSON.parse(readFileSync(join(teaHome, "settings.json"), "utf8")) as Record<string, unknown>;
    expect(settingsAfterDelete.defaultProvider).toBe("anthropic");
    expect(settingsAfterDelete.defaultModel).toBe("claude-opus-4-6");

    // 8. Stale isCurrent() === false suppresses post-await panel refresh cleanly
    const bannersBeforeStale = banners.length;
    isCurrentFlag = false;
    await handleTeamProfileAction(makeProfileHost("local"), { kind: "use_profile", teamId: "claude" });
    expect(banners.length).toBe(bannersBeforeStale);
  });
});
