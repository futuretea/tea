import { join } from "node:path";
export function badJoin(home: string) {
  return join(home, ".pi", "agent", "auth.json");
}
export const badWin = "C:\\Users\\demo\\.pi\\agent\\auth.json";
