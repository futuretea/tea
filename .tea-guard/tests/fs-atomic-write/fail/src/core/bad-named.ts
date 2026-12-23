import { writeFileSync } from "node:fs";
export function saveBad(p: string) {
  writeFileSync(p, "bad", "utf8");
}
