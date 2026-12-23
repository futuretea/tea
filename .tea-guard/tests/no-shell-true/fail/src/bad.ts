import { spawnSync } from "node:child_process";
export function runBad() {
  return spawnSync("echo", ["hi"], { shell: true });
}
