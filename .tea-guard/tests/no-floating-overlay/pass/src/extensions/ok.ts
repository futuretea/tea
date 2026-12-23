export function openOk(ui: { custom: (fn: unknown) => void }) {
  // overlay: true in comment is ignored
  ui.custom(() => null);
}
