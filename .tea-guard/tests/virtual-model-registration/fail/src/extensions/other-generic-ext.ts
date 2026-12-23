export function reg(pi: { registerVirtualModel?: <T>(def: T) => void }) {
  pi.registerVirtualModel?.<{ id: string }>({ id: "x" });
}
