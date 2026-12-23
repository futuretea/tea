export function reg(pi: { registerToolRenderer?: (fn: unknown) => void }) {
  pi.registerToolRenderer?.(() => null);
}
