import { join } from "node:path";
export function resolveTeaHome(home: string) { return join(home, ".tea"); }
