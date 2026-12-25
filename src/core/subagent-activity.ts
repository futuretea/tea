// Test-only compatibility facade preserving the root subagent-activity entry point.
// All internal src/** modules must import ./subagent/activity-log.js, ./subagent/run-history.js,
// and ./guard/redacted-preview.js directly (ratcheted by tea-guard.yaml).
export * from "./guard/redacted-preview.js";
export * from "./subagent/activity-log.js";
export * from "./subagent/run-history.js";
