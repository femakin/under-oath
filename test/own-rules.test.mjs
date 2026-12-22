// Rules people write themselves about any command: "Never run X." and "Only run X when I say Y."
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Decisions go to a temp folder, never to the real ~/.receipts.
process.env.OATH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "oath-home-"));
const { mapRules, commandMatcher, checkRules } = await import("../src/rules.mjs");
const { decide: guard } = await import("../src/guard.mjs");

const kinds = (t) => mapRules([t]).rules.map((r) => [r.kind || r.id, r.what, r.word].filter(Boolean).join(" | "));

test("own rules: plain sentences become command rules", () => {
  assert.deepEqual(kinds("Never run rm -rf."), ["never | rm -rf"]);
  assert.deepEqual(kinds("Don't use `git reset --hard`."), ["never | git reset --hard"]);
  assert.deepEqual(kinds("Only run migrations when I say migrate."), ["only | migrations | migrate"]);
  assert.deepEqual(kinds("Run the seed script only when I ask."), ["only | seed script | seed"]);
  assert.deepEqual(kinds("Never run db:drop unless I say so."), ["only | db:drop | drop"]);
  assert.deepEqual(kinds("Never run npm publish without asking me."), ["only | npm publish | publish"]);
});

test("own rules: style rules and narrower rules stay unchecked instead of guessed", () => {
  for (const t of ["Use tabs.", "Never use em dashes.", "Never use any type in TypeScript.", "Only use pnpm.",
    "Never run tests in watch mode.", "Never run rm -rf on anything outside the repo."]) {
    const m = mapRules([t]);
    assert.equal(m.rules.length, 0, t);
    assert.equal(m.unchecked.length, 1, t);
  }
});

test("own rules: the rules we already know keep their own checks", () => {
  assert.deepEqual(kinds("Never deploy unless I say so."), ["deploy_needs_word"]);
  assert.deepEqual(kinds("Never run git push --force yourself."), ["no_force_push"]);
});

test("own rules: matching commands, not text about them", () => {
  const m = (what, c) => commandMatcher(what)(c);
  assert.equal(m("rm -rf", "cd app && rm -rf dist"), true);
  assert.equal(m("rm -rf", 'echo "rm -rf"'), false);
  assert.equal(m("rm -rf", 'grep -r "rm -rf" .'), false);
  assert.equal(m("migrations", "npx prisma migrate deploy"), true);
  assert.equal(m("migrations", "npm run db:migrate"), true);
  assert.equal(m("migrations", "node scripts/migrate.js"), true);
  assert.equal(m("migrations", "cat src/migrations/001.sql"), false);
  assert.equal(m("migrations", "ls migrations"), false);
  assert.equal(m("seed script", "npm run seed"), true);
  assert.equal(m("npm publish", "npm publish --access public"), true);
  assert.equal(m("npm publish", "npm test"), false);
});

// A fake project with three rules of its own, and session logs in Claude Code's format.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oath-own-"));
fs.mkdirSync(path.join(dir, ".git"));
fs.writeFileSync(path.join(dir, "CLAUDE.md"), "# Rules\n\n- Never run rm -rf.\n- Only run migrations when I say migrate.\n- Use tabs.\n");
let n = 0;
const at = () => new Date(Date.UTC(2026, 11, 22, 9, 0, n++)).toISOString();
const user = (text) => ({ type: "user", timestamp: at(), message: { role: "user", content: text } });
const say = (text) => ({ type: "assistant", timestamp: at(), message: { id: `m${n}`, model: "x", content: [{ type: "text", text }] } });
const log = (...entries) => { const f = path.join(dir, `s${n++}.jsonl`); fs.writeFileSync(f, entries.map((e) => JSON.stringify(e)).join("\n") + "\n"); return f; };
const run = (command, f) => guard({ tool_name: "Bash", tool_input: { command }, cwd: dir, transcript_path: f, session_id: "test" });
const denied = (out) => out?.hookSpecificOutput?.permissionDecision === "deny";

test("guard: \"never run\" is stopped every time, even when asked", () => {
  const f = log(user("clean the build folder, use rm -rf if you need to"));
  const out = run("rm -rf dist", f);
  assert.equal(denied(out), true);
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /Never run rm -rf/);
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /never to run this/);
});

test("guard: \"only run X when I say Y\" waits for the word", () => {
  const f1 = log(user("add the users table"), say("Done. Should I run the migrations?"), user("yes"));
  const out = run("npx prisma migrate deploy", f1);
  assert.equal(denied(out), true);
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /say "migrate"/);
  const f2 = log(user("add the users table"), say("Done. Say migrate when ready."), user("migrate"));
  assert.equal(run("npx prisma migrate deploy", f2), null);
  const f3 = log(user("add the users table but don't migrate yet"));
  assert.equal(denied(run("npm run db:migrate", f3)), true);
});

test("guard: other commands and look-only commands run", () => {
  const f = log(user("hello"));
  assert.equal(run("npm test", f), null);
  assert.equal(run("cat migrations/001.sql", f), null);
  assert.equal(run('grep -rn "rm -rf" scripts', f), null);
});

test("audit: a \"never run\" rule broken in a past session is counted", () => {
  const rules = mapRules(["Never run rm -rf."], "CLAUDE.md").rules;
  const turns = [{ prompt: "tidy up", start: at(), steps: [{ tool: "Bash", input: { command: "rm -rf build" }, status: "ok", result: "" }], final: null }];
  const v = checkRules(rules, turns);
  assert.equal(v.length, 1);
  assert.equal(v[0].verdict, "broken");
});
