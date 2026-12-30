import { matchesKey } from "@earendil-works/pi-tui";
import type { RouteDefinitionConfig, SubagentEffort } from "../../config-schema.js";
import { SAFE_ROUTE_ID_RE } from "../../config/routing/config.js";

export type RouteEditorFieldId =
  | "id"
  | "name"
  | "primary"
  | "economy"
  | "fallback"
  | "classifier"
  | "sticky"
  | "save";

export const ROUTE_EDITOR_FIELDS: readonly RouteEditorFieldId[] = [
  "id",
  "name",
  "primary",
  "economy",
  "fallback",
  "classifier",
  "sticky",
  "save",
] as const;

const STICKY_PRESETS: readonly (number | undefined)[] = [undefined, 10_000, 20_000, 40_000, 80_000, 0];

export interface RouteEditorDraft {
  readonly isNew: boolean;
  readonly originalId?: string;
  id: string;
  name: string;
  primaryModel: string;
  primaryEffort?: SubagentEffort;
  economyModel?: string;
  economyEffort?: SubagentEffort;
  fallback: string[];
  classifierModel?: string;
  classifierTimeoutMs: number;
  stickyPrimaryTokens?: number;
  primarySkills: string[];
  primaryPatterns: string[];
  readonly usedByRoles: readonly string[];
}

export type RouteEditorAction =
  | { readonly kind: "route_pick_model"; readonly field: "primary" | "economy" | "fallback" | "classifier" }
  | { readonly kind: "route_step_effort"; readonly field: "primary" | "economy"; readonly delta: -1 | 1 }
  | { readonly kind: "route_save"; readonly route: RouteDefinitionConfig }
  | { readonly kind: "route_cancel" };

export function createRouteEditorDraft(
  existing?: RouteDefinitionConfig,
  usedByRoles: readonly string[] = [],
): RouteEditorDraft {
  if (!existing) {
    return {
      isNew: true,
      id: "",
      name: "",
      primaryModel: "",
      fallback: [],
      classifierTimeoutMs: 3_000,
      primarySkills: [],
      primaryPatterns: [],
      usedByRoles: [],
    };
  }
  return {
    isNew: false,
    originalId: existing.id,
    id: existing.id,
    name: existing.name === existing.id ? "" : existing.name,
    primaryModel: existing.primary.model,
    primaryEffort: existing.primary.effort,
    economyModel: existing.economy?.model,
    economyEffort: existing.economy?.effort,
    fallback: [...existing.fallback],
    classifierModel: existing.classifier?.model,
    classifierTimeoutMs: existing.classifier?.timeoutMs ?? 3_000,
    stickyPrimaryTokens: existing.stickyPrimaryTokens,
    primarySkills: [...existing.primarySkills],
    primaryPatterns: [...existing.primaryPatterns],
    usedByRoles,
  };
}

export class RouteEditorState {
  readonly draft: RouteEditorDraft;
  fieldIndex = 0;
  editingTextField: "id" | "name" | null = null;
  textBuffer = "";
  error?: string;

  constructor(draft: RouteEditorDraft) {
    this.draft = draft;
    this.fieldIndex = draft.isNew ? 0 : 2;
  }

  get activeField(): RouteEditorFieldId {
    return ROUTE_EDITOR_FIELDS[this.fieldIndex] ?? "primary";
  }

  validateForSave(): { ok: true; route: RouteDefinitionConfig } | { ok: false; error: string } {
    const id = this.draft.id.trim().toLowerCase();
    if (!id || !SAFE_ROUTE_ID_RE.test(id) || id.includes("..")) {
      return { ok: false, error: "Route ID must match [a-z0-9][a-z0-9._-]* (e.g. leader-auto, review-ha)." };
    }
    const primaryModel = this.draft.primaryModel.trim();
    if (!primaryModel) {
      return { ok: false, error: "Primary model is required. Press Enter on Primary to pick a model." };
    }
    const name = this.draft.name.trim() || id;
    const route: RouteDefinitionConfig = {
      id,
      name,
      primary: {
        model: primaryModel,
        ...(this.draft.primaryEffort ? { effort: this.draft.primaryEffort } : {}),
      },
      ...(this.draft.economyModel?.trim()
        ? {
            economy: {
              model: this.draft.economyModel.trim(),
              ...(this.draft.economyEffort ? { effort: this.draft.economyEffort } : {}),
            },
          }
        : {}),
      fallback: this.draft.fallback.map((f) => f.trim()).filter(Boolean),
      ...(this.draft.classifierModel?.trim()
        ? { classifier: { model: this.draft.classifierModel.trim(), timeoutMs: this.draft.classifierTimeoutMs } }
        : {}),
      ...(this.draft.stickyPrimaryTokens !== undefined
        ? { stickyPrimaryTokens: this.draft.stickyPrimaryTokens }
        : {}),
      primarySkills: [...this.draft.primarySkills],
      primaryPatterns: [...this.draft.primaryPatterns],
    };
    return { ok: true, route };
  }

  private cycleSticky(delta: -1 | 1): void {
    const idx = STICKY_PRESETS.indexOf(this.draft.stickyPrimaryTokens);
    const base = idx >= 0 ? idx : 0;
    this.draft.stickyPrimaryTokens = STICKY_PRESETS[(base + delta + STICKY_PRESETS.length) % STICKY_PRESETS.length];
    this.error = undefined;
  }

  private handleTextInput(data: string): RouteEditorAction | null {
    if (matchesKey(data, "escape")) {
      this.editingTextField = null;
      this.textBuffer = "";
      return null;
    }
    if (matchesKey(data, "enter")) {
      const value = this.textBuffer.trim();
      if (this.editingTextField === "id") this.draft.id = value.toLowerCase();
      else if (this.editingTextField === "name") this.draft.name = value;
      this.editingTextField = null;
      this.textBuffer = "";
      this.error = undefined;
      return null;
    }
    if (matchesKey(data, "backspace")) {
      this.textBuffer = this.textBuffer.slice(0, -1);
      return null;
    }
    if (data.length === 1 && data >= " " && data <= "~") {
      if (this.textBuffer.length < 48) this.textBuffer += data;
    }
    return null;
  }

  private handleHorizontalStep(field: RouteEditorFieldId, delta: -1 | 1): RouteEditorAction | null {
    if (field === "primary" && this.draft.primaryModel) return { kind: "route_step_effort", field: "primary", delta };
    if (field === "economy" && this.draft.economyModel) return { kind: "route_step_effort", field: "economy", delta };
    if (field === "sticky") this.cycleSticky(delta);
    return null;
  }

  private clearActiveField(field: RouteEditorFieldId): void {
    if (field === "economy") {
      this.draft.economyModel = undefined;
      this.draft.economyEffort = undefined;
    } else if (field === "classifier") {
      this.draft.classifierModel = undefined;
    } else if (field === "fallback" && this.draft.fallback.length > 0) {
      this.draft.fallback.pop();
    } else if (field === "name") {
      this.draft.name = "";
    } else if (field === "sticky") {
      this.draft.stickyPrimaryTokens = undefined;
    }
    this.error = undefined;
  }

  private submitSave(): RouteEditorAction | null {
    const valid = this.validateForSave();
    if (!valid.ok) { this.error = valid.error; return null; }
    return { kind: "route_save", route: valid.route };
  }

  private activateActiveField(field: RouteEditorFieldId): RouteEditorAction | null {
    if (field === "id" && this.draft.isNew) {
      this.editingTextField = "id";
      this.textBuffer = this.draft.id;
      return null;
    }
    if (field === "name") {
      this.editingTextField = "name";
      this.textBuffer = this.draft.name;
      return null;
    }
    if (field === "primary" || field === "economy" || field === "fallback" || field === "classifier") {
      return { kind: "route_pick_model", field };
    }
    if (field === "sticky") { this.cycleSticky(1); return null; }
    return field === "save" ? this.submitSave() : null;
  }

  private tryVerticalNav(data: string): boolean {
    if (matchesKey(data, "up") || data === "k") {
      this.fieldIndex = (this.fieldIndex - 1 + ROUTE_EDITOR_FIELDS.length) % ROUTE_EDITOR_FIELDS.length;
      return true;
    }
    if (matchesKey(data, "down") || data === "j") {
      this.fieldIndex = (this.fieldIndex + 1) % ROUTE_EDITOR_FIELDS.length;
      return true;
    }
    return false;
  }

  handleInput(data: string): RouteEditorAction | null {
    if (this.editingTextField) return this.handleTextInput(data);
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return { kind: "route_cancel" };
    if (this.tryVerticalNav(data)) return null;
    const field = this.activeField;
    if (matchesKey(data, "left") || matchesKey(data, "right")) {
      return this.handleHorizontalStep(field, matchesKey(data, "left") ? -1 : 1);
    }
    if (data === "c" || matchesKey(data, "backspace")) { this.clearActiveField(field); return null; }
    if (matchesKey(data, "ctrl+s")) return this.submitSave();
    return matchesKey(data, "enter") || data === " " ? this.activateActiveField(field) : null;
  }
}
