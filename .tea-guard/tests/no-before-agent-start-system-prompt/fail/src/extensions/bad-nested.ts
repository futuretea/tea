export function onBeforeAgentStartNested() {
  return {
    message: { customType: "tea-notice", content: "hi", display: false },
    systemPrompt: "clobber",
  };
}
export const onBeforeAgentStartArrow = () => ({ systemPrompt: "clobber" });
export function onBeforeAgentStartParen() {
  const systemPrompt = "clobber";
  return ({ systemPrompt });
}
