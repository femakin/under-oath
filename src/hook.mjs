#!/usr/bin/env node
// Claude Code "Stop" hook. It must never slow down or break the session:
// it reads the hook's input, starts the sender in the background, and exits at once with code 0.
// Logs go to ~/.receipts/hook.log (no secrets are ever written there).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(os.homedir(), ".receipts");

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  try {
    const h = JSON.parse(input || "{}");
    if (!h.transcript_path) process.exit(0);
    fs.mkdirSync(dir, { recursive: true });
    const log = fs.openSync(path.join(dir, "hook.log"), "a");
    const child = spawn(process.execPath, [path.join(here, "run.mjs"), h.session_id || "", h.transcript_path], { detached: true, stdio: ["ignore", log, log] });
    child.unref();
  } catch { /* never fail the session */ }
  process.exit(0);
});
setTimeout(() => process.exit(0), 3000).unref();
