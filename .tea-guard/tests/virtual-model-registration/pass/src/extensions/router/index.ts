export function reg(pi: { registerVirtualModel: (def: unknown) => void }) {
  pi.registerVirtualModel({ id: "x" });
}
