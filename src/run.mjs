// Runs in the background after each Claude Code turn: node src/run.mjs <session id> <log path>
// One sender per session at a time, so two quick turns can't send the same run twice.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sendSession } from "./send.mjs";

const [sessionId, transcriptPath] = process.argv.slice(2);
const lockDir = path.join(os.homedir(), ".receipts", "locks");
fs.mkdirSync(lockDir, { recursive: true });
const lock = path.join(lockDir, `${(sessionId || "x").replace(/[^A-Za-z0-9_-]/g, "")}.lock`);

async function main() {
  for (let i = 0; i < 40; i++) {
    try { fs.mkdirSync(lock); break; } catch {
      // A lock older than 2 minutes is from a sender that died.
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 120_000) fs.rmdirSync(lock); } catch { /* gone already */ }
      await new Promise((r) => setTimeout(r, 500));
      if (i === 39) return;
    }
  }
  try {
    const r = await sendSession({ sessionId, transcriptPath });
    console.log(`${new Date().toISOString()} ${sessionId.slice(0, 8)} sent ${r.sent} runs, ${r.chats ?? 0} model calls, ${r.tools ?? 0} tool calls, ${r.live ?? 0} live verdicts${r.reason ? ` (${r.reason})` : ""}`);
  } catch (e) {
    console.log(`${new Date().toISOString()} ${String(sessionId).slice(0, 8)} failed: ${String(e?.message || e).slice(0, 200)}`);
  } finally {
    try { fs.rmdirSync(lock); } catch { /* fine */ }
  }
}
main();
