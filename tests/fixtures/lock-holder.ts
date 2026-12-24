/**
 * Another live process that holds the trusted-file lock, writing the same
 * on-disk record the module writes. It stands in for a writer caught in the
 * middle of its critical section.
 *
 * usage: bun lock-holder.ts <directory> <name> <release|abandon>
 * stdout: "held <token>".
 * `release`: stdin "release" → removes the lock, prints "released", exits 0.
 * `abandon`: exits 0 at once and leaves the lock behind, as a crash would.
 */
import { closeSync, fsyncSync, openSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const [directory, name, mode] = process.argv.slice(2);
if (!directory || !name || (mode !== "release" && mode !== "abandon")) {
  console.log("usage-error");
  process.exit(2);
}

const token = randomBytes(16).toString("hex");
const lockPath = join(directory, `${name}.lock`);
const fd = openSync(lockPath, "wx", 0o600);
writeSync(
  fd,
  `${JSON.stringify({
    scheme: "trophilot/trusted-file.lock.v1",
    pid: process.pid,
    token,
    acquiredAt: new Date().toISOString(),
  })}\n`,
);
fsyncSync(fd);
closeSync(fd);
console.log(`held ${token}`);

if (mode === "abandon") {
  process.exit(0);
}
process.stdin.on("data", (chunk) => {
  if (String(chunk).trim() === "release") {
    unlinkSync(lockPath);
    console.log("released");
    process.exit(0);
  }
});
process.stdin.on("end", () => {
  unlinkSync(lockPath);
  process.exit(0);
});
