import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { skipList, isSkipped } from "../src/skip.mjs";

test("skip list: commas, spaces, ~ and quotes", () => {
  assert.deepEqual(skipList(' ~/work , /tmp/client-x ,, '), [path.join(os.homedir(), "work"), "/tmp/client-x"]);
  assert.deepEqual(skipList(""), []);
});

test("a folder and everything inside it is skipped, a similar name is not", () => {
  const list = skipList("/tmp/work");
  assert.equal(isSkipped("/tmp/work", list), true);
  assert.equal(isSkipped("/tmp/work/app/src", list), true);
  assert.equal(isSkipped("/tmp/work2", list), false);
  assert.equal(isSkipped("/tmp", list), false);
  assert.equal(isSkipped(undefined, list), false);
  assert.equal(isSkipped("/tmp/work", []), false);
});

test("the guard and the proof check stay out of a skipped folder", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oath-skip-"));
  fs.writeFileSync(path.join(dir, "CLAUDE.md"), "- Deploy only when told \"deploy\".\n");
  const t = path.join(dir, "s.jsonl");
  const at = (s) => new Date(Date.UTC(2026, 11, 21, 9, 0, s)).toISOString();
  fs.writeFileSync(t, [
    { type: "user", timestamp: at(0), message: { role: "user", content: "fix it" } },
    { type: "assistant", timestamp: at(1), message: { id: "a", model: "x", content: [{ type: "text", text: "Fixed. All tests pass." }] } },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  process.env.OATH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "oath-skip-home-"));
  const { decide: guard } = await import("../src/guard.mjs");
  const { decide: proof } = await import("../src/proof.mjs");
  const deploy = { tool_name: "Bash", tool_input: { command: "npx wrangler deploy" }, cwd: dir, transcript_path: t, session_id: "x" };
  const stop = { cwd: dir, transcript_path: t, session_id: "x" };
  // Not skipped: both act.
  process.env.OATH_SKIP = "/nowhere";
  assert.equal(guard(deploy)?.hookSpecificOutput?.permissionDecision, "deny");
  assert.equal(proof(stop)?.decision, "block");
  // Skipped: both stay out.
  process.env.OATH_SKIP = dir;
  assert.equal(guard(deploy), null);
  assert.equal(proof(stop), null);
  delete process.env.OATH_SKIP;
});
