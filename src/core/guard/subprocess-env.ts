const SCRUBBED_EXACT_ENV_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_ORG_ID",
  "AZURE_OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "MINIMAX_API_KEY",
  "DEEPSEEK_API_KEY",
  "MOONSHOT_API_KEY",
  "ZHIPU_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "SILICONFLOW_API_KEY",
  "XAI_API_KEY",
  "COHERE_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_SECURITY_TOKEN",
  "OTEL_EXPORTER_OTLP_HEADERS",
  "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
  "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
  "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
]);

/**
 * Scrubs sensitive parent-process provider/telemetry/IAM credentials before spawning
 * external gate child processes while preserving developer tool tokens (e.g. GH_TOKEN, NPM_TOKEN).
 */
export function scrubSubprocessEnv(
  env: NodeJS.ProcessEnv = process.env,
  extraScrubKeys?: readonly (string | undefined)[],
): NodeJS.ProcessEnv {
  const extraSet = extraScrubKeys?.length
    ? new Set(extraScrubKeys.filter((k): k is string => Boolean(k?.trim())).map((k) => k.trim().toUpperCase()))
    : null;
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (SCRUBBED_EXACT_ENV_KEYS.has(upper) || extraSet?.has(upper)) continue;
    cleaned[key] = value;
  }
  return cleaned;
}
