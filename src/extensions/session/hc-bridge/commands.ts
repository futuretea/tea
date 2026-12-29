import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TEA_INTERACTION_RESPOND_EVENT } from "../interaction-validation.js";
import { TEA_TURN_ORIGIN_EVENT } from "../turn-origin.js";
import { redactAndTruncateInline } from "./protocol.js";
import type { HcBridgeTransport } from "./transport.js";
import {
  HC_BRIDGE_CLAIMER_ID,
  type HcBridgeInboundCommand,
  MAX_ERROR_CHARS,
} from "./types.js";

export interface HcCommandDeps {
  readonly pi: ExtensionAPI;
  readonly transport: HcBridgeTransport;
  readonly getLastCtx: () => ExtensionContext | null;
  readonly emitSafe: (channel: string, payload: unknown) => void;
}

export function sendCmdResult(transport: HcBridgeTransport, id: string, ok: boolean, error?: string): void {
  const safeError = error ? redactAndTruncateInline(error, MAX_ERROR_CHARS) : undefined;
  transport.send({
    type: "cmd_result",
    id,
    ok,
    ...(safeError ? { error: safeError } : {}),
  });
}

function runPromptCommand(
  deps: HcCommandDeps,
  cmd: Extract<HcBridgeInboundCommand, { type: "prompt" }>,
): void {
  try {
    if (cmd.origin) {
      deps.emitSafe(TEA_TURN_ORIGIN_EVENT, { action: "enqueue", origin: cmd.origin, text: cmd.text });
    }
    deps.pi.sendUserMessage(cmd.text, cmd.deliverAs ? { deliverAs: cmd.deliverAs } : undefined);
    sendCmdResult(deps.transport, cmd.id, true);
  } catch (err) {
    sendCmdResult(deps.transport, cmd.id, false, err instanceof Error ? err.message : String(err));
  }
}

function runInteractionRespondCommand(
  deps: HcCommandDeps,
  cmd: Extract<HcBridgeInboundCommand, { type: "interaction_respond" }>,
): void {
  const isDeclined = cmd.response.kind === "declined" && typeof cmd.response.claimerId !== "string";
  deps.emitSafe(TEA_INTERACTION_RESPOND_EVENT, {
    ...cmd.response,
    ...(isDeclined ? { claimerId: HC_BRIDGE_CLAIMER_ID } : {}),
    requestId: cmd.requestId,
  });
  sendCmdResult(deps.transport, cmd.id, true);
}

function runListModelsCommand(deps: HcCommandDeps, id: string): void {
  const ctx = deps.getLastCtx();
  if (!ctx?.modelRegistry) {
    sendCmdResult(deps.transport, id, false, "Model registry unavailable");
    return;
  }
  try {
    const available = ctx.modelRegistry.getAvailable();
    deps.transport.send({
      type: "models_list",
      id,
      models: available.map((m) => ({
        provider: String(m.provider),
        id: m.id,
        name: m.name || m.id,
        ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
      })),
    });
  } catch (err) {
    sendCmdResult(deps.transport, id, false, err instanceof Error ? err.message : String(err));
  }
}

async function runSetModelCommand(
  deps: HcCommandDeps,
  cmd: Extract<HcBridgeInboundCommand, { type: "set_model" }>,
): Promise<void> {
  const ctx = deps.getLastCtx();
  if (!ctx?.modelRegistry) {
    sendCmdResult(deps.transport, cmd.id, false, "Model registry unavailable");
    return;
  }
  try {
    const available = ctx.modelRegistry.getAvailable();
    const found = available.find((m) => String(m.provider) === cmd.provider && m.id === cmd.modelId);
    if (!found) {
      sendCmdResult(deps.transport, cmd.id, false, `Model not available: ${cmd.provider}/${cmd.modelId}`);
      return;
    }
    const ok = await deps.pi.setModel(found);
    sendCmdResult(deps.transport, cmd.id, ok, ok ? undefined : `Failed to set model: ${cmd.provider}/${cmd.modelId}`);
  } catch (err) {
    sendCmdResult(deps.transport, cmd.id, false, err instanceof Error ? err.message : String(err));
  }
}

function runSetThinkingCommand(
  deps: HcCommandDeps,
  cmd: Extract<HcBridgeInboundCommand, { type: "set_thinking" }>,
): void {
  try {
    deps.pi.setThinkingLevel(cmd.level);
    sendCmdResult(deps.transport, cmd.id, true);
  } catch (err) {
    sendCmdResult(deps.transport, cmd.id, false, err instanceof Error ? err.message : String(err));
  }
}

function runAbortCommand(deps: HcCommandDeps, id: string): void {
  const ctx = deps.getLastCtx();
  if (!ctx) {
    sendCmdResult(deps.transport, id, false, "Session context unavailable");
    return;
  }
  try {
    ctx.abort();
    sendCmdResult(deps.transport, id, true);
  } catch (err) {
    sendCmdResult(deps.transport, id, false, err instanceof Error ? err.message : String(err));
  }
}

export function executeInboundCommand(deps: HcCommandDeps, cmd: HcBridgeInboundCommand): void {
  switch (cmd.type) {
    case "prompt":
      runPromptCommand(deps, cmd);
      return;
    case "interaction_respond":
      runInteractionRespondCommand(deps, cmd);
      return;
    case "list_models":
      runListModelsCommand(deps, cmd.id);
      return;
    case "set_model":
      void runSetModelCommand(deps, cmd);
      return;
    case "set_thinking":
      runSetThinkingCommand(deps, cmd);
      return;
    case "abort":
      runAbortCommand(deps, cmd.id);
      return;
  }
}
