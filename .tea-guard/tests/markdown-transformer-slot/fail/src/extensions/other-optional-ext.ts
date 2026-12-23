export function reg(pi: { registerMarkdownTransformer?: (fn: unknown) => void }) {
  pi.registerMarkdownTransformer?.(() => null);
}
