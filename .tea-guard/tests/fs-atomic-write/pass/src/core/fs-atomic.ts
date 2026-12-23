import { writeFileSync } from "node:fs";
export function allowedInternalWrite(p: string, text: string) {
  writeFileSync(p, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
}
