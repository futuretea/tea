import { spawnSync } from "node:child_process";
export function runOk() {
  // shell: true inside comments is ignored
  return spawnSync("echo", ["shell: true"], { shell: false });
}
