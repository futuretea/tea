// Compatibility facade preserving the root subagent-activity entry point.
// Internal core/subagent modules must import ./activity-log.js, ./run-history.js,
// and ../guard/redacted-preview.js directly (ratcheted by tea-guard.yaml).
export * from "./guard/redacted-preview.js";
export * from "./subagent/activity-log.js";
export * from "./subagent/run-history.js";
