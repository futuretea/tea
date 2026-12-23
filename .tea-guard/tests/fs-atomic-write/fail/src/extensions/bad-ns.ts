import * as fs from "node:fs";
export function saveBadNs(p: string) {
  fs.writeFileSync(p, "bad", "utf8");
}
