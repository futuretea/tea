import { evaluateToolCallGuardrail } from "../guardrails.js";
import { redactHighConfidenceSecrets } from "../guard/secret-redact.js";
export const ok = [evaluateToolCallGuardrail, redactHighConfidenceSecrets];
