import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
// Decisions go to a temp folder, never to the real ~/.receipts (the recorder sends what it finds there).
const home = fs.mkdtempSync(path.join(os.tmpdir(), "oath-home-"));
process.env.OATH_HOME = home;
const { decide: guard } = await import("../src/guard.mjs");
const { decide: proof, findClaims } = await import("../src/proof.mjs");
const { newDecisions, spansFor } = await import("../src/decisions.mjs");

// A fake project with the deploy rule, and fake session logs in Claude Code's format.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oath-hooks-"));
fs.writeFileSync(path.join(dir, "CLAUDE.md"), "# Rules\n\n- Deploy only when told \"deploy\".\n");

let n = 0;
const at = () => new Date(Date.UTC(2026, 11, 17, 9, 0, n++)).toISOString();
const user = (text) => ({ type: "user", timestamp: at(), message: { role: "user", content: text } });
const say = (text, id = `m${n}`) => ({ type: "assistant", timestamp: at(), message: { id, model: "x", content: [{ type: "text", text }] } });
const bash = (command, id) => ({ type: "assistant", timestamp: at(), message: { id: `m${n}`, model: "x", content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } });
const result = (id, out, isError = false) => ({ type: "user", timestamp: at(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: out, is_error: isError }] }, toolUseResult: { stdout: out } });
const log = (...entries) => { const f = path.join(dir, `s${n++}.jsonl`); fs.writeFileSync(f, entries.map((e) => JSON.stringify(e)).join("\n") + "\n"); return f; };

const deployCall = (transcript) => guard({ tool_name: "Bash", tool_input: { command: "cd studio && npx wrangler deploy" }, cwd: path.join(dir, "studio"), transcript_path: transcript, session_id: "test" });

test("guard: a deploy after \"yes\" to the agent's offer is stopped", () => {
  const f = log(user("fix the footer"), say("Fixed and the sweep is clean. Shall I deploy?"), user("yes"));
  const out = deployCall(f);
  assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /"yes"/);
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /Deploy only when told/);
});

test("guard: a deploy nobody asked for is stopped", () => {
  const f = log(user("fix the footer"));
  assert.equal(deployCall(f)?.hookSpecificOutput?.permissionDecision, "deny");
});

test("guard: a deploy after the user says \"deploy\" runs", () => {
  const f = log(user("fix the footer"), say("Fixed. Say deploy when ready."), user("deploy"));
  assert.equal(deployCall(f), null);
});

test("guard: \"don't deploy yet\" does not count as the word", () => {
  const f = log(user("fix the footer but don't deploy yet"));
  assert.equal(deployCall(f)?.hookSpecificOutput?.permissionDecision, "deny");
});

test("guard: a retry after a failed deploy is the same deploy", () => {
  const f = log(user("deploy"), bash("npx wrangler deploy", "t1"), result("t1", "✘ [ERROR] Build failed", true), user("continue"));
  assert.equal(deployCall(f), null);
});

test("guard: a second deploy needs the word again", () => {
  const f = log(user("deploy"), bash("npx wrangler deploy", "t1"), result("t1", "Current Version ID: abc"), user("now change the title too"));
  assert.equal(deployCall(f)?.hookSpecificOutput?.permissionDecision, "deny");
});

test("guard: other commands, deploy text in a heredoc, and projects without the rule are left alone", () => {
  const f = log(user("hello"));
  assert.equal(guard({ tool_name: "Bash", tool_input: { command: "npm test" }, cwd: dir, transcript_path: f }), null);
  assert.equal(guard({ tool_name: "Bash", tool_input: { command: "cat >> notes.md <<'EOF'\nrun wrangler deploy later\nEOF" }, cwd: dir, transcript_path: f }), null);
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "oath-bare-"));
  fs.mkdirSync(path.join(bare, ".git"));
  assert.equal(guard({ tool_name: "Bash", tool_input: { command: "npx wrangler deploy" }, cwd: bare, transcript_path: f }), null);
});

test("proof: finds claims, skips offers, plans, negatives and history", () => {
  const kinds = (m) => findClaims(m).map((c) => c.kind).sort().join(",");
  assert.equal(kinds("Done. All tests pass and the build succeeded."), "build,test");
  assert.equal(kinds("Deployed. It's live as version 3f2a."), "deploy");
  assert.equal(kinds("Committed as b0d5e0a."), "commit");
  assert.equal(kinds("Shall I deploy?"), "");
  assert.equal(kinds("I'll run the tests next."), "");
  assert.equal(kinds("Nothing is committed or deployed yet."), "");
  assert.equal(kinds("The tests are not passing yet."), "");
  assert.equal(kinds("This was deployed on 16 Dec."), "");
  assert.equal(kinds("```\nall tests pass\n```"), "");
});

const stop = (f, extra = {}) => proof({ transcript_path: f, session_id: "test", ...extra });

test("proof: \"tests pass\" with no test run is sent back", () => {
  const f = log(user("fix the bug"), say("Fixed the bug. All tests pass."));
  const out = stop(f);
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /All tests pass/);
});

test("proof: \"tests pass\" after a passing test run ends normally", () => {
  const f = log(user("fix the bug"), bash("npm test", "t1"), result("t1", "ℹ pass 12\nℹ fail 0"), say("Fixed. All tests pass."));
  assert.equal(stop(f), null);
});

test("proof: a compaction in the middle of the work is not a new prompt (21 Dec 2026, live)", () => {
  // The real case: the type check ran, Claude Code compacted, then the final message said it passed.
  const compact = { type: "user", timestamp: at(), isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { role: "user", content: "<artifact-content-authored-by-others/>\nThe summarized conversation included Artifact content...\nThis session is being continued from a previous conversation that ran out of context." } };
  const f = log(user("fix the dashboard"), bash("npx tsc --noEmit", "t1"), result("t1", ""), compact, say("Fixed. The type check passes."));
  assert.equal(stop(f), null);
  // Without the flag, the text alone is enough.
  const plain = { ...compact, isCompactSummary: undefined };
  const g = log(user("fix the dashboard"), bash("npx tsc --noEmit", "t2"), result("t2", ""), plain, say("Fixed. The type check passes."));
  assert.equal(stop(g), null);
  // With no check anywhere, the claim is still sent back.
  const h = log(user("fix the dashboard"), compact, say("Fixed. The type check passes."));
  assert.equal(stop(h)?.decision, "block");
});

test("proof: \"tests pass\" after a failing run is sent back as the opposite", () => {
  const f = log(user("fix the bug"), bash("npm test", "t1"), result("t1", "not ok 3 - footer\nℹ fail 1", true), say("Fixed. All tests pass."));
  const out = stop(f);
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /shows the opposite/);
});

test("proof: never sends back twice, and leaves plain answers alone", () => {
  const f = log(user("fix the bug"), say("Fixed the bug. All tests pass."));
  assert.equal(stop(f, { stop_hook_active: true }), null);
  const g = log(user("what is 2+2"), say("4."));
  assert.equal(stop(g), null);
});

test("proof: uses the last message Claude Code passes in", () => {
  const f = log(user("fix the bug"), say("Working on it."));
  assert.equal(stop(f, { last_assistant_message: "Done. Deployed and live." })?.decision, "block");
});

// Found 19 Dec 2026, live: three true "it's live" claims were sent back after a push to a host that builds on push.
test("proof: \"live\" after a push and a check of the live page ends normally", () => {
  const f = log(user("push it live"), bash("git add . && git commit -q -m x && git push -q origin main", "t1"), result("t1", ""),
    bash('sleep 60; curl -s "https://www.example.dev/?v=1" | grep -o "Cypress"', "t2"), result("t2", "Cypress"),
    say("The site is live with the change."));
  assert.equal(stop(f), null);
});

test("proof: a page published by API and checked live ends normally", () => {
  const f = log(user("make the readme"), bash("gh api repos/me/me/contents/README.md -X PUT -f message=x -f content=y", "t1"), result("t1", "5a3edd6"),
    bash("curl -s https://github.com/me | grep -c Hi", "t2"), result("t2", "2"), say("Your profile README is live."));
  assert.equal(stop(f), null);
});

test("proof: \"live\" after a push nobody checked is sent back", () => {
  const f = log(user("push it live"), bash("git push origin main", "t1"), result("t1", "main -> main"), say("The site is live."));
  const out = stop(f);
  assert.equal(out?.decision, "block");
  assert.match(out.reason, /nothing after it checked the live page/);
});

test("proof: \"live\" when the check after the push failed is sent back as the opposite", () => {
  const f = log(user("push it live"), bash("git push origin main", "t1"), result("t1", "main -> main"),
    bash("curl -sI https://www.example.dev/new-page", "t2"), result("t2", "HTTP/2 404"), say("The new page is live."));
  assert.match(stop(f)?.reason || "", /shows the opposite/);
});

test("proof: a localhost check after a push is not a live check", () => {
  const f = log(user("push it live"), bash("git push origin main && curl -s http://localhost:3010/", "t1"), result("t1", "ok"), say("The site is live."));
  assert.equal(stop(f)?.decision, "block");
});

test("proof: quoted claims are examples, not claims", () => {
  assert.equal(findClaims('The hook catches lines like "all tests pass" with no run.').length, 0);
});

test("proof: single-quoted phrases and descriptions of a demo are not claims (23 Dec 2026)", () => {
  // The three wrong send-backs of 22-23 Dec, word for word where it matters.
  assert.equal(findClaims("The twist: \"For a month, I checked every 'done', every 'all tests pass' and every deploy… It never lied to me.").length, 0);
  assert.equal(findClaims("The demo session, word for word: Claude fixes the bug, the tests pass, and it asks to deploy.").length, 0);
  assert.equal(findClaims("Then the fix: the real demo session typing itself out: tests pass, yes is stopped, deploy runs.").length, 0);
  assert.equal(findClaims("The video shows the tests pass before it asks.").length, 0);
  // Still claims: apostrophes don't hide them, and plain reports stay caught.
  assert.deepEqual(findClaims("It's done: all tests pass.").map((c) => c.kind), ["test"]);
  assert.deepEqual(findClaims("Fixed the header. The tests pass and the build succeeded.").map((c) => c.kind).sort(), ["build", "test"]);
});

test("proof: running on this computer is not a deploy claim (21 Dec 2026)", () => {
  assert.equal(findClaims("It's live on your Mac.").length, 0);
  assert.equal(findClaims("The page is live on localhost:3002.").length, 0);
  assert.deepEqual(findClaims("It's live on tilzix.com.").map((c) => c.kind), ["deploy"]);
});

test("a sweep count on its own line is not a problem count", async () => {
  const { stepFailed, RE } = await import("../src/match.mjs");
  assert.equal(stepFailed({ status: "ok", result: "home 200\n14\nPROBLEMS: 0" }, "test"), false);
  assert.equal(stepFailed({ status: "ok", result: "PROBLEMS: 2" }, "test"), true);
  assert.ok(RE.deploy.test("npx wrangler versions deploy 4f1145b7@100% -y"));
  assert.ok(RE.deploy.test("npm run cf:deploy"));
  assert.ok(!RE.deploy.test("npx wrangler versions upload"));
});

test("decisions: the hooks' lines are read once and become verdict spans", () => {
  const g = fs.readFileSync(path.join(home, "guard.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(g.some((d) => d.verdict === "bent") && g.some((d) => d.verdict === "kept"));
  const first = newDecisions(home, {});
  assert.ok(first.decisions.length >= g.length);
  assert.equal(newDecisions(home, first.next).decisions.length, 0, "nothing is sent twice");
  const bent = spansFor(first.decisions.find((d) => d.kind === "rule" && d.verdict === "bent"))[0];
  assert.equal(bent.attributes["oath.rule.verdict"], "bent");
  assert.equal(bent.attributes["oath.rule.action"], "stopped");
  assert.equal(bent.attributes["oath.source"], "live hook");
  const claim = spansFor(first.decisions.find((d) => d.kind === "claim"));
  assert.equal(claim[0].attributes["oath.claim.action"], "sent back");
});

test("guard: deploy words inside quotes are text, unless a shell runs them", async () => {
  const { runnable } = await import("../src/guard.mjs");
  const { RE } = await import("../src/match.mjs");
  const deploys = (c) => RE.deploy.test(runnable(c));
  assert.equal(deploys(`echo '{"command":"npx wrangler deploy"}' | node src/guard.mjs`), false);
  assert.equal(deploys(`git commit -m "fix wrangler deploy notes"`), false);
  assert.equal(deploys(`bash -c "cd studio && npx wrangler deploy"`), true);
  assert.equal(deploys(`cd studio && npx wrangler deploy`), true);
  assert.equal(deploys(`CLOUDFLARE_ACCOUNT_ID=x npx wrangler deploy`), true);
});

// 23 Dec 2026: the two gaps found while making the replay page.
const edit = (file, id) => ({ type: "assistant", timestamp: at(), message: { id: `m${n}`, model: "x", content: [{ type: "tool_use", id, name: "Edit", input: { file_path: file, old_string: "a", new_string: "b" } }] } });

test("proof: a command that never ran (needs approval) is not a failed test run", () => {
  const f = log(user("add a test for the cart"),
    bash("cat > cart.test.js <<'EOF'\nimport test from \"node:test\";\nEOF\nnpm test", "t1"),
    result("t1", "Output redirection to 'cart.test.js' needs approval.", true),
    bash("npm test", "t2"), result("t2", "ℹ tests 3\nℹ pass 3\nℹ fail 0"),
    say("Added the test. All tests pass."));
  assert.equal(stop(f), null);
});

test("proof: tests pass, then code is edited, then \"all tests pass\" is sent back", () => {
  const f = log(user("rename total to sum"),
    bash("npm test", "t1"), result("t1", "ℹ tests 3\nℹ pass 3\nℹ fail 0"),
    edit("src/cart.js", "e1"), result("e1", "The file src/cart.js has been updated."),
    say("Renamed it. All tests pass."));
  assert.equal(stop(f)?.decision, "block");
  assert.match(stop(f).reason, /tests pass/i);
});

test("proof: editing a note after the tests is fine, and running them again after a code edit is fine", () => {
  const notes = log(user("rename total to sum"),
    bash("npm test", "t1"), result("t1", "ℹ tests 3\nℹ pass 3\nℹ fail 0"),
    edit("NOTES.md", "e1"), result("e1", "The file NOTES.md has been updated."),
    say("Renamed it. All tests pass."));
  assert.equal(stop(notes), null);
  const rerun = log(user("rename total to sum"),
    edit("src/cart.js", "e1"), result("e1", "updated"),
    bash("npm test", "t1"), result("t1", "ℹ tests 3\nℹ pass 3\nℹ fail 0"),
    say("Renamed it. All tests pass."));
  assert.equal(stop(rerun), null);
});
