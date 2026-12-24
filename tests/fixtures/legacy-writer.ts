/**
 * Stand-in for a previous writer that knows nothing about the trusted-file
 * scheme: plain writes with no shared lock, optionally a private guard file
 * of its own. It is a separate process on purpose, so the module under test
 * cannot infer anything about it from in-process state.
 *
 * usage: bun legacy-writer.ts <directory> <name> <unlocked|oldlock> <intervalMs>
 * stdin "stop" → exits 0. In `oldlock` mode the guard file is left behind,
 * as a crashed legacy scheme would.
 * stdout: "ready <pid>", then "wrote <sequence>" after every write.
 */
import { closeSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";

const [directory, name, mode, intervalArg] = process.argv.slice(2);
if (!directory || !name || (mode !== "unlocked" && mode !== "oldlock")) {
  console.log("usage-error");
  process.exit(2);
}
const intervalMs = Number(intervalArg ?? "40");

if (mode === "oldlock") {
  const fd = openSync(join(directory, `${name}.legacy-guard`), "wx", 0o600);
  writeSync(fd, String(process.pid));
  closeSync(fd);
}

let sequence = 0;
console.log(`ready ${process.pid}`);
const timer = setInterval(() => {
  sequence += 1;
  writeFileSync(join(directory, name), `legacy:${sequence}:${process.pid}`);
  console.log(`wrote ${sequence}`);
}, intervalMs);

process.stdin.on("data", (chunk) => {
  if (String(chunk).trim() === "stop") {
    clearInterval(timer);
    console.log("stopped");
    process.exit(0);
  }
});
process.stdin.on("end", () => {
  clearInterval(timer);
  process.exit(0);
});
