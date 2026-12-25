import type { GateTrigger } from "../config-schema.js";

export interface GateBypassAuditRecord {
  reason: string;
  trigger: GateTrigger;
  gateIds: string[];
  timestamp: string;
}

export type BypassTriggerScope = "any" | "pre_commit" | "before_settle";

export interface ActiveBypassToken {
  reason: string;
  triggerScope: BypassTriggerScope;
  issuedAt: string;
}

export class GateBypassManager {
  private active: ActiveBypassToken | null = null;

  issueOnce(reason: string, triggerScope: BypassTriggerScope = "any"): ActiveBypassToken {
    const trimmed = reason.trim();
    if (!trimmed) {
      throw new Error("Gate bypass requires a non-empty reason.");
    }
    this.active = {
      reason: trimmed,
      triggerScope,
      issuedAt: new Date().toISOString(),
    };
    return { ...this.active };
  }

  getActive(): ActiveBypassToken | null {
    return this.active ? { ...this.active } : null;
  }

  clear(): void {
    this.active = null;
  }

  tryConsume(
    trigger: GateTrigger,
    gateIds: string[],
    writeAudit: (record: GateBypassAuditRecord) => void,
  ): { bypassed: boolean; auditRecord?: GateBypassAuditRecord; error?: string } {
    if (!this.active) return { bypassed: false };
    const scopeMatches =
      this.active.triggerScope === "any"
        ? trigger === "pre_commit" || trigger === "before_settle"
        : this.active.triggerScope === trigger;
    if (!scopeMatches) return { bypassed: false };

    const record: GateBypassAuditRecord = {
      reason: this.active.reason,
      trigger,
      gateIds: [...gateIds],
      timestamp: new Date().toISOString(),
    };

    try {
      writeAudit(record);
    } catch (err) {
      this.active = null;
      return {
        bypassed: false,
        error: `Gate bypass refused because audit persistence failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    this.active = null;
    return { bypassed: true, auditRecord: record };
  }
}
