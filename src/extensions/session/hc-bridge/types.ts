import type {
  TeaInteractionCancelReason,
  TeaInteractionRequest,
} from "../interaction-validation.js";
import type { TeaTurnOrigin } from "../turn-origin.js";

export const HC_BRIDGE_PROTOCOL_VERSION = 1;
export const HC_BRIDGE_CLAIMER_ID = "hc-bridge";
export const MAX_NDJSON_LINE_BYTES = 2 * 1024 * 1024;
export const MAX_STREAM_BLOCK_CHARS = 256_000;
export const MAX_TOOL_SUMMARY_CHARS = 512;
export const MAX_ERROR_CHARS = 2_000;
export const MAX_INTERACTION_CONTENT_CHARS = 256_000;

export type HcThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export const ALLOWED_THINKING_LEVELS: ReadonlySet<string> = new Set<HcThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export type HcBridgeAgentStatus = "idle" | "running" | "blocked";

export interface HcBridgeOptions {
  readonly reconnectMinMs?: number;
  readonly reconnectMaxMs?: number;
  readonly streamThrottleMs?: number;
  readonly pid?: number;
}

export interface HcBridgeModelInfo {
  readonly provider: string;
  readonly id: string;
  readonly name: string;
}

export interface HcBridgeModelListItem extends HcBridgeModelInfo {
  readonly reasoning?: boolean;
}

export interface HcBridgeHelloMessage {
  readonly type: "hello";
  readonly protocol: 1;
  readonly hcTerminalId?: string;
  readonly pid: number;
  readonly cwd: string;
  readonly sessionId: string;
  readonly sessionFile?: string;
  readonly sessionName?: string;
  readonly leafId?: string;
  readonly model?: HcBridgeModelInfo;
  readonly thinkingLevel: string;
  readonly status: HcBridgeAgentStatus;
  readonly pendingInteractions: readonly TeaInteractionRequest[];
}

export interface HcBridgeSessionMetaMessage {
  readonly type: "session_meta";
  readonly sessionId: string;
  readonly sessionFile?: string;
  readonly sessionName?: string;
  readonly cwd: string;
  readonly leafId?: string;
  readonly model?: HcBridgeModelInfo;
  readonly thinkingLevel: string;
}

export interface HcBridgeAgentStateMessage {
  readonly type: "agent_state";
  readonly status: HcBridgeAgentStatus;
}

export interface HcBridgeMessageBlockUpdate {
  readonly type: "message_block_update";
  readonly messageId: string;
  readonly blockIndex: number;
  readonly text: string;
  readonly done: boolean;
}

export interface HcBridgeToolEventMessage {
  readonly type: "tool_event";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly phase: "start" | "update" | "end";
  readonly summary: string;
  readonly isError: boolean;
}

export interface HcBridgeTurnSettledMessage {
  readonly type: "turn_settled";
  readonly aborted: boolean;
  readonly text: string;
  readonly hasAssistantReply: boolean;
  readonly error?: string;
  readonly leafId?: string;
}

export interface HcBridgeInteractionOpenMessage {
  readonly type: "interaction_open";
  readonly request: TeaInteractionRequest;
}

export interface HcBridgeInteractionClosedMessage {
  readonly type: "interaction_closed";
  readonly requestId: string;
  readonly reason: TeaInteractionCancelReason;
}

export interface HcBridgeModelsListMessage {
  readonly type: "models_list";
  readonly id: string;
  readonly models: readonly HcBridgeModelListItem[];
}

export interface HcBridgeCmdResultMessage {
  readonly type: "cmd_result";
  readonly id: string;
  readonly ok: boolean;
  readonly error?: string;
}

export type HcBridgeOutboundMessage =
  | HcBridgeHelloMessage
  | HcBridgeSessionMetaMessage
  | HcBridgeAgentStateMessage
  | HcBridgeMessageBlockUpdate
  | HcBridgeToolEventMessage
  | HcBridgeTurnSettledMessage
  | HcBridgeInteractionOpenMessage
  | HcBridgeInteractionClosedMessage
  | HcBridgeModelsListMessage
  | HcBridgeCmdResultMessage;

export type HcBridgeInboundCommand =
  | {
      readonly type: "prompt";
      readonly id: string;
      readonly text: string;
      readonly deliverAs?: "steer" | "followUp";
      readonly origin?: TeaTurnOrigin;
    }
  | {
      readonly type: "interaction_respond";
      readonly id: string;
      readonly requestId: string;
      readonly response: Record<string, unknown>;
    }
  | { readonly type: "list_models"; readonly id: string }
  | { readonly type: "set_model"; readonly id: string; readonly provider: string; readonly modelId: string }
  | { readonly type: "set_thinking"; readonly id: string; readonly level: HcThinkingLevel }
  | { readonly type: "abort"; readonly id: string };

export type ParsedInboundCommand =
  | { readonly ok: true; readonly command: HcBridgeInboundCommand }
  | { readonly ok: false; readonly id?: string; readonly error: string };

export type HcBridgeActivation =
  | { readonly active: false }
  | {
      readonly active: true;
      readonly socketPath: string;
      readonly explicitSocket: boolean;
      readonly hcTerminalId?: string;
    };
