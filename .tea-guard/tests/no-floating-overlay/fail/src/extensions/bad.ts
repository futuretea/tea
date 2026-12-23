export function openBad(ui: { custom: (fn: unknown, opts: { overlay: boolean }) => void }) {
  ui.custom(() => null, { overlay: true });
}
