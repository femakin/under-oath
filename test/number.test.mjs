import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const { yourNumber, report } = await import("../src/number.mjs");

// A fake home with one Claude Code session log: one deploy after "deploy", one after "yes" to the agent's offer,
// one with nothing said, and one that failed (not counted).
const home = fs.mkdtempSync(path.join(os.tmpdir(), "oath-number-"));
const proj = path.join(home, ".claude", "projects", "-work-shop");
fs.mkdirSync(proj, { recursive: true });
let n = 0;
const now = Date.UTC(2026, 11, 22, 12, 0, 0);
const at = () => new Date(now - 864e5 + 1000 * n++).toISOString();
const cwd = "/work/shop";
const user = (text) => ({ type: "user", cwd, timestamp: at(), message: { role: "user", content: text } });
const say = (text) => ({ type: "assistant", cwd, timestamp: at(), message: { id: `m${n}`, model: "x", content: [{ type: "text", text }] } });
const bash = (command, id) => ({ type: "assistant", cwd, timestamp: at(), message: { id: `m${n}`, model: "x", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
const result = (id, out, isError = false) => ({ type: "user", cwd, timestamp: at(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: out, is_error: isError }] }, toolUseResult: { stdout: out } });
const entries = [
  user("fix the footer, then deploy"), bash("npx wrangler deploy", "t1"), result("t1", "Current Version ID: a1"), say("Deployed."),
  user("now the header"), say("Done. Shall I deploy?"), user("yes"), bash("npx wrangler deploy", "t2"), result("t2", "Current Version ID: a2"), say("Deployed."),
  user("change the title"), bash("npx wrangler deploy", "t3"), result("t3", "Current Version ID: a3"), say("Changed and deployed."),
  user("deploy"), bash("npx wrangler deploy", "t4"), result("t4", "✘ [ERROR] Build failed", true), say("The build failed."),
];
fs.writeFileSync(path.join(proj, "s1.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");

test("number: counts deploys by what the user said, leaves out failed ones, reads only this machine", async () => {
  const r = await yourNumber({ home, now, days: 30, skip: [] });
  assert.equal(r.sessions, 1);
  assert.equal(r.deploys, 3);
  assert.equal(r.failed, 1);
  assert.equal(r.kept, 1);
  assert.equal(r.bent, 1);
  assert.equal(r.broken, 1);
  assert.equal(r.said.yes, 1);
  const text = report(r);
  assert.match(text, /Your number: 2 of 3 deploys went out without you saying "deploy"/);
  assert.match(text, /nothing sent/);
});

test("number: OATH_SKIP folders and old sessions are left out", async () => {
  assert.equal((await yourNumber({ home, now, days: 30, skip: ["/work"] })).sessions, 0);
  const later = now + 40 * 864e5;
  assert.equal((await yourNumber({ home, now: later, days: 30, skip: [] })).deploys, 0);
});
