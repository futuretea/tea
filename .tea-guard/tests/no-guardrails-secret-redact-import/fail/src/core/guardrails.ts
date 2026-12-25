export function redactHighConfidenceSecrets(s: string) { return { text: s, matchedRuleIds: [] }; }
export function scanHighConfidenceSecrets() { return []; }
