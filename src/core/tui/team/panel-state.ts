import { matchesKey } from "@earendil-works/pi-tui";
import type {
  RouteDefinitionConfig,
  SubagentEffort,
  TeamPlanHandoffMode,
  TeamRoleKey,
} from "../../config-schema.js";
import type { ActiveTeamScope } from "../../config/routing/team-config.js";
import type { TeamConfigTarget } from "../../config/routing/team-store.js";
import {
  type MouseHitBox,
  type TuiMouseEventLike,
  type TuiMouseResultLike,
  findMouseHit,
  isLeftClick,
  isPointerHoverOrPress,
  resolveListNavigationIndex,
} from "../action-hint.js";
import {
  type ProfileEditorAction,
  ProfileEditorState,
  createProfileEditorDraft,
} from "./profile-editor-state.js";
import { type RouteEditorAction, RouteEditorState, createRouteEditorDraft } from "./route-editor-state.js";

export type TeamPanelTab = "team" | "profiles" | "routes" | "advanced";

export const TEAM_PANEL_TABS: readonly { readonly id: TeamPanelTab; readonly label: string }[] = [
  { id: "team", label: "Team" },
  { id: "profiles", label: "Profiles" },
  { id: "routes", label: "Routes" },
  { id: "advanced", label: "Advanced" },
] as const;

export type TeamRowSection = "execution" | "review" | "utility";

export interface TeamRoleDisplayRow {
  readonly role: TeamRoleKey;
  readonly label: string;
  readonly shortLabel: string;
  readonly section: TeamRowSection;
  readonly description: string;
  readonly modelRef?: string;
  readonly resolvedPrimaryRef?: string;
  readonly effort?: SubagentEffort;
  readonly availableEfforts: readonly SubagentEffort[];
  readonly isRoute: boolean;
  readonly sourceLabel: string;
  readonly isExplicit: boolean;
  readonly isInherited: boolean;
  readonly healthError?: string;
  readonly statusTag?: string;
}

export interface TeamProfileDisplayRow {
  readonly key: string;
  readonly profileId?: string;
  readonly displayName: string;
  readonly isBase: boolean;
  readonly isActive: boolean;
  readonly isDefault: boolean;
  readonly leaderRef?: string;
  readonly workerRef?: string;
  readonly roleSummary: string;
  readonly sourceLabel: string;
  readonly healthError?: string;
}

export interface TeamRouteDisplayRow {
  readonly route: RouteDefinitionConfig;
  readonly usedByRoles: readonly string[];
  readonly healthError?: string;
}

export type TeamAdvancedRowId =
  | "advisorEnabled"
  | "advisorMaxCalls"
  | "advisorMaxContext"
  | "planHandoff"
  | "promptSuggestionModel"
  | "voicePolishModel"
  | "customCards";

export const TEAM_ADVANCED_ROWS: readonly TeamAdvancedRowId[] = [
  "advisorEnabled",
  "advisorMaxCalls",
  "advisorMaxContext",
  "planHandoff",
  "promptSuggestionModel",
  "voicePolishModel",
  "customCards",
] as const;

export interface TeamPanelBanner {
  readonly level: "info" | "warning" | "error";
  readonly text: string;
}

export interface TeamPanelSnapshot {
  readonly activeTeamKey: string;
  readonly activeTeamProfileId?: string;
  readonly activeTeamName: string;
  readonly activeTeamScope: ActiveTeamScope;
  readonly activeTeamIsDefault: boolean;
  readonly defaultTeamKey: string;
  readonly profiles: readonly TeamProfileDisplayRow[];
  readonly rows: readonly TeamRoleDisplayRow[];
  readonly routes: readonly TeamRouteDisplayRow[];
  readonly advisorEnabled: boolean;
  readonly advisorActive: boolean;
  readonly advisorStandbyReason?: "same-as-current" | "disabled" | "unset" | "unresolved";
  readonly advisorMaxCalls: number;
  readonly advisorMaxContext: number;
  readonly planHandoff: TeamPlanHandoffMode;
  readonly promptSuggestionModel?: string;
  readonly voicePolishModel?: string;
  readonly fastModelRef?: string;
  readonly customCardsSummary: readonly string[];
  readonly leaderSummary: string;
  readonly saveTarget: TeamConfigTarget;
  readonly saveTargetLabel: string;
  readonly hasAnyExplicitSubRole: boolean;
}

export type TeamPanelAction =
  | { readonly kind: "pick_role_model"; readonly role: TeamRoleKey }
  | { readonly kind: "step_role_effort"; readonly role: TeamRoleKey; readonly delta: -1 | 1 }
  | { readonly kind: "clear_role"; readonly role: TeamRoleKey }
  | { readonly kind: "use_profile"; readonly teamId: string }
  | { readonly kind: "reset_session_team" }
  | { readonly kind: "set_default_profile"; readonly profileId: string | null }
  | { readonly kind: "delete_profile"; readonly profileId: string }
  | { readonly kind: "toggle_advisor" }
  | { readonly kind: "toggle_save_target" }
  | { readonly kind: "delete_route"; readonly routeId: string }
  | { readonly kind: "step_advisor_max_calls"; readonly delta: -1 | 1 }
  | { readonly kind: "step_advisor_max_context"; readonly delta: -1 | 1 }
  | { readonly kind: "toggle_plan_handoff" }
  | { readonly kind: "pick_utility_model"; readonly utility: "promptSuggestion" | "voicePolish" }
  | { readonly kind: "clear_utility_model"; readonly utility: "promptSuggestion" | "voicePolish" }
  | { readonly kind: "close" }
  | RouteEditorAction
  | ProfileEditorAction;

export interface TeamPanelHitMap {
  readonly tabHits: readonly MouseHitBox<TeamPanelTab>[];
  readonly rowMap: ReadonlyMap<number, number>;
  readonly saveTargetHit?: MouseHitBox<"save_target">;
}

export class TeamPanelState {
  snapshot: TeamPanelSnapshot;
  tab: TeamPanelTab = "team";
  teamIndex = 0;
  profilesIndex = 0;
  routesIndex = 0;
  advancedIndex = 0;
  hoveredTab?: TeamPanelTab;
  routeEditor: RouteEditorState | null = null;
  profileEditor: ProfileEditorState | null = null;
  banner?: TeamPanelBanner;

  constructor(initial: TeamPanelSnapshot) {
    this.snapshot = initial;
    const activeIdx = initial.profiles.findIndex((p) => p.isActive);
    if (activeIdx >= 0) this.profilesIndex = activeIdx;
  }

  updateSnapshot(next: TeamPanelSnapshot, banner?: TeamPanelBanner): void {
    this.snapshot = next;
    if (banner !== undefined) this.banner = banner;
    this.clampIndices();
  }

  setBanner(banner: TeamPanelBanner | undefined): void {
    this.banner = banner;
  }

  openRouteEditor(existing?: RouteDefinitionConfig, usedByRoles: readonly string[] = []): void {
    this.routeEditor = new RouteEditorState(createRouteEditorDraft(existing, usedByRoles));
    this.banner = undefined;
  }

  closeRouteEditor(): void {
    this.routeEditor = null;
  }

  openProfileEditor(initialCopyFromKey?: string): void {
    const existingProfileIds = this.snapshot.profiles
      .map((p) => p.profileId)
      .filter((id): id is string => Boolean(id));
    const copyCandidates = this.snapshot.profiles.map((p) => ({
      key: p.key,
      label: p.displayName !== p.key ? `${p.key} (${p.displayName})` : p.key,
    }));
    this.profileEditor = new ProfileEditorState(
      createProfileEditorDraft({ existingProfileIds, copyCandidates, initialCopyFromKey }),
    );
    this.banner = undefined;
  }

  closeProfileEditor(): void {
    this.profileEditor = null;
  }

  private clampIndices(): void {
    this.teamIndex = this.snapshot.rows.length > 0
      ? Math.max(0, Math.min(this.snapshot.rows.length - 1, this.teamIndex))
      : 0;
    const profileListLen = this.snapshot.profiles.length + 1;
    this.profilesIndex = Math.max(0, Math.min(profileListLen - 1, this.profilesIndex));
    const routeListLen = this.snapshot.routes.length + 1;
    this.routesIndex = Math.max(0, Math.min(routeListLen - 1, this.routesIndex));
    this.advancedIndex = Math.max(0, Math.min(TEAM_ADVANCED_ROWS.length - 1, this.advancedIndex));
  }

  private stepTab(delta: -1 | 1): void {
    const idx = TEAM_PANEL_TABS.findIndex((t) => t.id === this.tab);
    const next = TEAM_PANEL_TABS[(idx + delta + TEAM_PANEL_TABS.length) % TEAM_PANEL_TABS.length]!;
    this.tab = next.id;
    this.banner = undefined;
  }

  private handleTeamTabInput(data: string): TeamPanelAction | null {
    if (data === "t") {
      this.tab = "profiles";
      this.banner = undefined;
      return null;
    }
    const nav = resolveListNavigationIndex(data, this.teamIndex, this.snapshot.rows.length, 5);
    if (nav !== undefined) { this.teamIndex = nav; this.banner = undefined; return null; }
    const row = this.snapshot.rows[this.teamIndex];
    if (!row) return null;
    if (matchesKey(data, "enter")) return { kind: "pick_role_model", role: row.role };
    if (data === " " && row.role === "advisor") return { kind: "toggle_advisor" };
    if (matchesKey(data, "left") || matchesKey(data, "right")) {
      const delta: -1 | 1 = matchesKey(data, "left") ? -1 : 1;
      if (row.isRoute) {
        this.banner = { level: "info", text: "Effort is managed per tier by this smart route. Press Tab to edit it in Routes." };
        return null;
      }
      return { kind: "step_role_effort", role: row.role, delta };
    }
    if (data === "c" || matchesKey(data, "backspace")) {
      if (row.role === "leader" && !row.isExplicit) {
        this.banner = { level: "info", text: "Leader is using settings.json default. Press Enter to switch models." };
        return null;
      }
      return { kind: "clear_role", role: row.role };
    }
    return null;
  }

  private handleProfileItemAction(data: string, item: TeamProfileDisplayRow): TeamPanelAction | null {
    if (matchesKey(data, "enter") || data === " ") return { kind: "use_profile", teamId: item.key };
    if (data === "d") { this.openProfileEditor(item.key); return null; }
    if (data === "D") return { kind: "set_default_profile", profileId: item.profileId ?? null };
    if (data === "x" || matchesKey(data, "backspace")) {
      if (!item.profileId) {
        this.banner = { level: "info", text: "Implicit base team cannot be deleted; clear its roles in Team tab instead." };
        return null;
      }
      return { kind: "delete_profile", profileId: item.profileId };
    }
    return null;
  }

  private handleProfilesTabInput(data: string): TeamPanelAction | null {
    const total = this.snapshot.profiles.length + 1;
    const nav = resolveListNavigationIndex(data, this.profilesIndex, total, 5);
    if (nav !== undefined) { this.profilesIndex = nav; this.banner = undefined; return null; }
    if (data === "n") { this.openProfileEditor(); return null; }
    if (data === "r") return { kind: "reset_session_team" };

    const item = this.snapshot.profiles[this.profilesIndex];
    if (!item) {
      if (matchesKey(data, "enter") || data === " ") this.openProfileEditor();
      return null;
    }
    return this.handleProfileItemAction(data, item);
  }

  private handleRoutesTabInput(data: string): TeamPanelAction | null {
    const total = this.snapshot.routes.length + 1;
    const nav = resolveListNavigationIndex(data, this.routesIndex, total, 5);
    if (nav !== undefined) { this.routesIndex = nav; this.banner = undefined; return null; }
    if (data === "n") { this.openRouteEditor(undefined, []); return null; }
    const isNewRow = this.routesIndex === this.snapshot.routes.length;
    if (matchesKey(data, "enter") || data === " ") {
      if (isNewRow) { this.openRouteEditor(undefined, []); return null; }
      const item = this.snapshot.routes[this.routesIndex];
      if (item) this.openRouteEditor(item.route, item.usedByRoles);
      return null;
    }
    if ((data === "d" || matchesKey(data, "backspace")) && !isNewRow) {
      const item = this.snapshot.routes[this.routesIndex];
      if (item) return { kind: "delete_route", routeId: item.route.id };
    }
    return null;
  }

  private resolveUtilityRowAction(
    utility: "promptSuggestion" | "voicePolish",
    intent: "activate" | "clear" | "left" | "right",
  ): TeamPanelAction | null {
    if (intent === "activate") return { kind: "pick_utility_model", utility };
    return intent === "clear" ? { kind: "clear_utility_model", utility } : null;
  }

  private resolveAdvancedRowAction(
    id: TeamAdvancedRowId,
    intent: "activate" | "clear" | "left" | "right",
  ): TeamPanelAction | null {
    if (id === "promptSuggestionModel") return this.resolveUtilityRowAction("promptSuggestion", intent);
    if (id === "voicePolishModel") return this.resolveUtilityRowAction("voicePolish", intent);
    if (intent === "clear") return null;
    if (id === "advisorEnabled") return { kind: "toggle_advisor" };
    if (id === "planHandoff") return { kind: "toggle_plan_handoff" };
    const delta: -1 | 1 = intent === "left" ? -1 : 1;
    if (id === "advisorMaxCalls") return { kind: "step_advisor_max_calls", delta };
    if (id === "advisorMaxContext") return { kind: "step_advisor_max_context", delta };
    return null;
  }

  private handleAdvancedTabInput(data: string): TeamPanelAction | null {
    const nav = resolveListNavigationIndex(data, this.advancedIndex, TEAM_ADVANCED_ROWS.length, 5);
    if (nav !== undefined) { this.advancedIndex = nav; this.banner = undefined; return null; }
    const id = TEAM_ADVANCED_ROWS[this.advancedIndex];
    if (!id) return null;
    if (matchesKey(data, "left")) return this.resolveAdvancedRowAction(id, "left");
    if (matchesKey(data, "right")) return this.resolveAdvancedRowAction(id, "right");
    if (matchesKey(data, "enter") || data === " ") return this.resolveAdvancedRowAction(id, "activate");
    if (data === "c" || matchesKey(data, "backspace")) return this.resolveAdvancedRowAction(id, "clear");
    return null;
  }

  handleInput(data: string): TeamPanelAction | null {
    if (this.routeEditor) return this.routeEditor.handleInput(data);
    if (this.profileEditor) return this.profileEditor.handleInput(data);
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") return { kind: "close" };
    if (matchesKey(data, "tab")) { this.stepTab(1); return null; }
    if (matchesKey(data, "shift+tab")) { this.stepTab(-1); return null; }
    if (data === "s") return { kind: "toggle_save_target" };
    if (this.tab === "team") return this.handleTeamTabInput(data);
    if (this.tab === "profiles") return this.handleProfilesTabInput(data);
    if (this.tab === "routes") return this.handleRoutesTabInput(data);
    return this.handleAdvancedTabInput(data);
  }

  private setActiveTabRowIndex(rowIdx: number): boolean {
    if (this.tab === "team") {
      if (this.teamIndex === rowIdx) return false;
      this.teamIndex = rowIdx;
      return true;
    }
    if (this.tab === "profiles") {
      if (this.profilesIndex === rowIdx) return false;
      this.profilesIndex = rowIdx;
      return true;
    }
    if (this.tab === "routes") {
      if (this.routesIndex === rowIdx) return false;
      this.routesIndex = rowIdx;
      return true;
    }
    if (this.advancedIndex === rowIdx) return false;
    this.advancedIndex = rowIdx;
    return true;
  }

  private handleMouseHover(
    event: TuiMouseEventLike,
    hitMap: TeamPanelHitMap,
  ): { readonly render: boolean; readonly result?: TuiMouseResultLike } {
    const tabHit = findMouseHit(hitMap.tabHits, event.x, event.y);
    let changed = false;
    if (tabHit !== this.hoveredTab) { this.hoveredTab = tabHit; changed = true; }
    const rowIdx = typeof event.y === "number" ? hitMap.rowMap.get(event.y) : undefined;
    if (rowIdx !== undefined && this.setActiveTabRowIndex(rowIdx)) changed = true;
    return { render: changed, result: changed ? { handled: true, render: true } : undefined };
  }

  private handleMouseClick(
    event: TuiMouseEventLike,
    hitMap: TeamPanelHitMap,
  ): { readonly render: boolean; readonly action?: TeamPanelAction; readonly result?: TuiMouseResultLike } {
    const tabHit = findMouseHit(hitMap.tabHits, event.x, event.y);
    if (tabHit) {
      this.tab = tabHit;
      this.hoveredTab = undefined;
      this.banner = undefined;
      return { render: true, result: { handled: true } };
    }
    if (hitMap.saveTargetHit && findMouseHit([hitMap.saveTargetHit], event.x, event.y)) {
      return { render: true, action: { kind: "toggle_save_target" }, result: { handled: true } };
    }
    const rowIdx = typeof event.y === "number" ? hitMap.rowMap.get(event.y) : undefined;
    if (rowIdx === undefined) return { render: false };
    this.setActiveTabRowIndex(rowIdx);
    const action = this.handleInput("\r");
    return { render: true, ...(action ? { action } : {}), result: { handled: true } };
  }

  handleMouse(
    event: TuiMouseEventLike,
    hitMap: TeamPanelHitMap | null,
  ): { readonly render: boolean; readonly action?: TeamPanelAction; readonly result?: TuiMouseResultLike } {
    if (!hitMap || this.routeEditor || this.profileEditor) return { render: false };
    if (event.type === "wheel" && event.wheelDelta) {
      this.handleInput(event.wheelDelta > 0 ? "j" : "k");
      return { render: true, result: { handled: true } };
    }
    if (isPointerHoverOrPress(event)) return this.handleMouseHover(event, hitMap);
    if (isLeftClick(event)) return this.handleMouseClick(event, hitMap);
    return { render: false };
  }
}
