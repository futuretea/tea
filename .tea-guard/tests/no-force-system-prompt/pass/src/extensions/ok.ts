export function updateSections(opts: { sections: Record<string, string> }) {
  // never assign forceSystemPrompt
  opts.sections.tea_test = "ok";
}
