import { redactPemPrivateKeys } from "./pem-redact.js";

interface CompiledSecretRule {
  readonly id: string;
  readonly regex: RegExp;
  readonly redactGlobalRegex?: RegExp;
}

const SECRET_RULES: ReadonlyArray<CompiledSecretRule> = [
  { id: "secret/pem-private-key", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { id: "secret/aws-access-key", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, redactGlobalRegex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: "secret/github-token", regex: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/, redactGlobalRegex: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/g },
  {
    id: "secret/openai-anthropic-key",
    regex: /\bsk-(?:ant-[A-Za-z0-9_-]{20,}|proj-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,})\b/,
    redactGlobalRegex: /\bsk-(?:ant-[A-Za-z0-9_-]{20,}|proj-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{32,})\b/g,
  },
  { id: "secret/groq-api-key", regex: /\bgsk_[A-Za-z0-9]{20,}\b/, redactGlobalRegex: /\bgsk_[A-Za-z0-9]{20,}\b/g },
  { id: "secret/slack-token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/, redactGlobalRegex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
];

export function scanHighConfidenceSecrets(text: string): string[] {
  const matched: string[] = [];
  for (const rule of SECRET_RULES) {
    if (rule.regex.test(text)) matched.push(rule.id);
  }
  return matched;
}

export function redactHighConfidenceSecrets(text: string): { text: string; matchedRuleIds: string[] } {
  let redacted = text;
  const matchedRuleIds: string[] = [];
  for (const rule of SECRET_RULES) {
    if (!rule.redactGlobalRegex) {
      const pem = redactPemPrivateKeys(redacted, `[REDACTED:${rule.id}]`);
      if (pem.matched) {
        matchedRuleIds.push(rule.id);
        redacted = pem.text;
      }
      continue;
    }
    const globalRegex = rule.redactGlobalRegex;
    globalRegex.lastIndex = 0;
    if (!globalRegex.test(redacted)) continue;
    matchedRuleIds.push(rule.id);
    globalRegex.lastIndex = 0;
    redacted = redacted.replace(globalRegex, `[REDACTED:${rule.id}]`);
  }
  return { text: redacted, matchedRuleIds };
}
