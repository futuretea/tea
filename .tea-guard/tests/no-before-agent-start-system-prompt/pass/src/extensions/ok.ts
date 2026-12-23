export function callClassifier(streamSimple: (arg: { systemPrompt: string }) => void, prompt: string) {
  streamSimple({ systemPrompt: prompt });
  return {
    message: { customType: "tea-notice", content: "ok", display: false },
  };
}
