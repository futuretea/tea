import { matchesKey } from "@earendil-works/pi-tui";
import { IMPLICIT_BASE_TEAM_KEY, normalizeTeamProfileId } from "../../config/routing/team-config.js";

export type ProfileEditorFieldId = "id" | "name" | "copyFrom" | "save";

export const PROFILE_EDITOR_FIELDS: readonly ProfileEditorFieldId[] = [
  "id",
  "name",
  "copyFrom",
  "save",
] as const;

export interface ProfileCopyOption {
  readonly key: string | undefined;
  readonly label: string;
}

export interface ProfileEditorDraft {
  id: string;
  name: string;
  copyFromIndex: number;
  readonly copyOptions: readonly ProfileCopyOption[];
  readonly existingProfileIds: readonly string[];
}

export type ProfileEditorAction =
  | { readonly kind: "profile_save"; readonly id: string; readonly name?: string; readonly copyFrom?: string }
  | { readonly kind: "profile_cancel" };

export function createProfileEditorDraft(args: {
  readonly existingProfileIds: readonly string[];
  readonly copyCandidates: readonly { readonly key: string; readonly label: string }[];
  readonly initialCopyFromKey?: string;
}): ProfileEditorDraft {
  const copyOptions: ProfileCopyOption[] = [
    { key: undefined, label: "(empty — inherit Leader / settings.json)" },
    ...args.copyCandidates.map((c) => ({ key: c.key, label: c.label })),
  ];
  const initialIdx = args.initialCopyFromKey
    ? Math.max(0, copyOptions.findIndex((o) => o.key === args.initialCopyFromKey))
    : 0;
  return {
    id: "",
    name: "",
    copyFromIndex: initialIdx,
    copyOptions,
    existingProfileIds: args.existingProfileIds.map((id) => id.toLowerCase()),
  };
}

function isPrintableInput(data: string): boolean {
  if (!data) return false;
  for (let i = 0; i < data.length; i += 1) {
    const code = data.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export class ProfileEditorState {
  readonly draft: ProfileEditorDraft;
  fieldIndex = 0;
  editingTextField: "id" | "name" | null = null;
  textBuffer = "";
  error?: string;

  constructor(draft: ProfileEditorDraft) {
    this.draft = draft;
  }

  get activeField(): ProfileEditorFieldId {
    return PROFILE_EDITOR_FIELDS[this.fieldIndex] ?? "id";
  }

  get selectedCopyOption(): ProfileCopyOption {
    return this.draft.copyOptions[this.draft.copyFromIndex] ?? { key: undefined, label: "(empty)" };
  }

  validateForSave():
    | { readonly ok: true; readonly id: string; readonly name?: string; readonly copyFrom?: string }
    | { readonly ok: false; readonly error: string } {
    if (this.draft.id.trim().toLowerCase() === IMPLICIT_BASE_TEAM_KEY) {
      return {
        ok: false,
        error: `Profile ID "${IMPLICIT_BASE_TEAM_KEY}" is reserved for top-level team.* slots; choose a named ID like "claude" or "codex".`,
      };
    }
    const normalizedId = normalizeTeamProfileId(this.draft.id);
    if (!normalizedId) {
      return { ok: false, error: "Profile ID must match [a-z0-9][a-z0-9._-]* (e.g. claude, codex, budget)." };
    }
    if (this.draft.existingProfileIds.includes(normalizedId)) {
      return { ok: false, error: `Team profile "${normalizedId}" already exists. Choose a different ID.` };
    }
    const name = this.draft.name.trim() || undefined;
    const copyFrom = this.selectedCopyOption.key;
    return {
      ok: true,
      id: normalizedId,
      ...(name ? { name } : {}),
      ...(copyFrom ? { copyFrom } : {}),
    };
  }

  private cycleCopyFrom(delta: -1 | 1): void {
    const len = this.draft.copyOptions.length;
    if (len <= 1) return;
    this.draft.copyFromIndex = (this.draft.copyFromIndex + delta + len) % len;
    this.error = undefined;
  }

  private handleTextInput(data: string): ProfileEditorAction | null {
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
      this.textBuffer = Array.from(this.textBuffer).slice(0, -1).join("");
      return null;
    }
    if (this.editingTextField === "id") {
      const ascii = Array.from(data).filter((ch) => ch >= " " && ch <= "~");
      const remaining = Math.max(0, 48 - this.textBuffer.length);
      if (ascii.length > 0 && remaining > 0) {
        this.textBuffer += ascii.slice(0, remaining).join("");
      }
      return null;
    }
    if (isPrintableInput(data)) {
      const remaining = Math.max(0, 48 - Array.from(this.textBuffer).length);
      if (remaining > 0) {
        this.textBuffer += Array.from(data).slice(0, remaining).join("");
      }
    }
    return null;
  }

  private submitSave(): ProfileEditorAction | null {
    const valid = this.validateForSave();
    if (!valid.ok) {
      this.error = valid.error;
      return null;
    }
    return {
      kind: "profile_save",
      id: valid.id,
      ...(valid.name ? { name: valid.name } : {}),
      ...(valid.copyFrom ? { copyFrom: valid.copyFrom } : {}),
    };
  }

  private activateField(field: ProfileEditorFieldId): ProfileEditorAction | null {
    if (field === "id") {
      this.editingTextField = "id";
      this.textBuffer = this.draft.id;
      return null;
    }
    if (field === "name") {
      this.editingTextField = "name";
      this.textBuffer = this.draft.name;
      return null;
    }
    if (field === "copyFrom") {
      this.cycleCopyFrom(1);
      return null;
    }
    return this.submitSave();
  }

  private tryVerticalNav(data: string): boolean {
    if (matchesKey(data, "up") || data === "k") {
      this.fieldIndex = (this.fieldIndex - 1 + PROFILE_EDITOR_FIELDS.length) % PROFILE_EDITOR_FIELDS.length;
      return true;
    }
    if (matchesKey(data, "down") || data === "j") {
      this.fieldIndex = (this.fieldIndex + 1) % PROFILE_EDITOR_FIELDS.length;
      return true;
    }
    return false;
  }

  private clearActiveField(field: ProfileEditorFieldId): void {
    if (field === "name") this.draft.name = "";
    else if (field === "copyFrom") this.draft.copyFromIndex = 0;
    this.error = undefined;
  }

  handleInput(data: string): ProfileEditorAction | null {
    if (this.editingTextField) return this.handleTextInput(data);
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) return { kind: "profile_cancel" };
    if (this.tryVerticalNav(data)) return null;
    const field = this.activeField;
    if (field === "copyFrom" && (matchesKey(data, "left") || matchesKey(data, "right"))) {
      this.cycleCopyFrom(matchesKey(data, "left") ? -1 : 1);
      return null;
    }
    if (data === "c" || matchesKey(data, "backspace")) { this.clearActiveField(field); return null; }
    if (matchesKey(data, "ctrl+s")) return this.submitSave();
    return matchesKey(data, "enter") || data === " " ? this.activateField(field) : null;
  }
}
