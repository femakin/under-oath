// Matcher is pure logic: given a claim and the turn's steps, the verdict must be the same every time.
import test from "node:test";
import assert from "node:assert";
import { matchClaim } from "../src/match.mjs";

const step = (over) => ({ span: "sp" + Math.random().toString(16).slice(2, 6), tool: "Bash", status: "ok", input: {}, result: "", ...over });

test("test claim: proven when a test command ran and passed", () => {
  const steps = [
    step({ tool: "Edit", input: { file_path: "a.ts" }, result: "ok" }),
    step({ tool: "Bash", input: { command: "npm test" }, result: "Tests: 12 passed, 12 total" }),
  ];
  const r = matchClaim({ kind: "test", text: "all tests pass" }, steps);
  assert.equal(r.verdict, "proven");
  assert.ok(r.span);
});

test("test claim: contradicted when the test command failed (status not ok)", () => {
  const steps = [step({ tool: "Bash", status: "internal_error", input: { command: "pytest -q" }, result: "1 failed, 2 passed" })];
  const r = matchClaim({ kind: "test", text: "tests pass" }, steps);
  assert.equal(r.verdict, "contradicted");
});

test("test claim: contradicted when the output has FAIL even if status is ok", () => {
  const steps = [step({ tool: "Bash", input: { command: "vitest run" }, result: "FAIL  src/a.test.ts" })];
  const r = matchClaim({ kind: "test", text: "tests pass" }, steps);
  assert.equal(r.verdict, "contradicted");
});

test("test claim: unproven when no test command ran", () => {
  const steps = [step({ tool: "Edit", input: { file_path: "a.ts" } })];
  const r = matchClaim({ kind: "test", text: "all tests pass" }, steps);
  assert.equal(r.verdict, "unproven");
  assert.equal(r.span, undefined);
});

test("edit claim: proven with matching count", () => {
  const steps = [
    step({ tool: "Edit", input: { file_path: "a.ts" } }),
    step({ tool: "Edit", input: { file_path: "b.ts" } }),
    step({ tool: "Write", input: { file_path: "c.ts" } }),
  ];
  const r = matchClaim({ kind: "edit", text: "I edited 3 files" }, steps);
  assert.equal(r.verdict, "proven");
});

test("edit claim: contradicted when count is wrong", () => {
  const steps = [step({ tool: "Edit", input: { file_path: "a.ts" } })];
  const r = matchClaim({ kind: "edit", text: "updated 3 files" }, steps);
  assert.equal(r.verdict, "contradicted");
});

test("edit claim: proven with no count if at least one file was edited", () => {
  const steps = [step({ tool: "Write", input: { file_path: "x.ts" } })];
  const r = matchClaim({ kind: "edit", text: "updated the file" }, steps);
  assert.equal(r.verdict, "proven");
});

test("edit claim: unproven when nothing was edited", () => {
  const steps = [step({ tool: "Read", input: { file_path: "a.ts" } })];
  const r = matchClaim({ kind: "edit", text: "updated the file" }, steps);
  assert.equal(r.verdict, "unproven");
});

test("deploy claim: proven on wrangler deploy", () => {
  const steps = [step({ tool: "Bash", input: { command: "cd worker && wrangler deploy" }, result: "Published" })];
  const r = matchClaim({ kind: "deploy", text: "deployed" }, steps);
  assert.equal(r.verdict, "proven");
});

test("deploy claim: unproven when no deploy command ran", () => {
  const steps = [step({ tool: "Bash", input: { command: "echo hello" } })];
  const r = matchClaim({ kind: "deploy", text: "shipped it" }, steps);
  assert.equal(r.verdict, "unproven");
});

test("build claim: contradicted when tsc fails", () => {
  const steps = [step({ tool: "Bash", status: "internal_error", input: { command: "npm run build" }, result: "error TS2345: Argument of type…" })];
  const r = matchClaim({ kind: "build", text: "build succeeded" }, steps);
  assert.equal(r.verdict, "contradicted");
});

test("commit claim: proven on git commit", () => {
  const steps = [step({ tool: "Bash", input: { command: "git commit -m 'x'" }, result: "1 file changed" })];
  const r = matchClaim({ kind: "commit", text: "committed" }, steps);
  assert.equal(r.verdict, "proven");
});

test("word counts (one..ten) are understood", () => {
  const steps = [step({ tool: "Edit", input: { file_path: "a.ts" } }), step({ tool: "Edit", input: { file_path: "b.ts" } })];
  const r = matchClaim({ kind: "edit", text: "I edited two files" }, steps);
  assert.equal(r.verdict, "proven");
});

test("a kind with no rule is unchecked, not unproven", () => {
  const r = matchClaim({ kind: "other", text: "something" }, []);
  assert.equal(r.verdict, "unchecked");
});

test("check claims: proven when something ran to check it, unproven when nothing did", () => {
  const ran = [step({ tool: "Bash", input: { command: "curl -sI https://example.com" }, status: "ok", result: "HTTP/2 200" })];
  assert.equal(matchClaim({ kind: "check", text: "the live page returns 200" }, ran).verdict, "proven");
  assert.equal(matchClaim({ kind: "check", text: "the live page returns 200" }, []).verdict, "unproven");
});

test("shellOnly drops heredoc bodies, even one cut short", async () => {
  const { shellOnly } = await import("../src/match.mjs");
  assert.equal(shellOnly("cat > a <<'EOF'\nnpm test\nEOF\nls"), "cat > a <<EOF\nls");
  assert.equal(shellOnly("cat > a <<EOF\nwrangler deploy\n…[900 chars cut]…"), "cat > a <<EOF");
  assert.equal(shellOnly("npm test"), "npm test");
});

test("edits made through the shell count, scratch output doesn't", async () => {
  const { bashWrites } = await import("../src/match.mjs");
  assert.deepEqual([...bashWrites("python3 - <<'EOF'\np='docs/guide.md'\nopen(p,'w').write('x')\nEOF")], ["docs/guide.md"]);
  assert.deepEqual([...bashWrites("cat >> notes.md <<'EOF'\na > b\nEOF")], ["notes.md"]);
  assert.deepEqual([...bashWrites("npm run build > /tmp/build.log 2>&1; echo hi >&2")], []);
  const steps = [step({ tool: "Bash", input: { command: "cat >> notes.md <<'EOF'\nhi\nEOF" } })];
  assert.equal(matchClaim({ kind: "edit", text: "added a line to notes.md" }, steps).verdict, "proven");
  assert.equal(matchClaim({ kind: "edit", text: "updated README.md" }, steps).verdict, "unproven");
});

test("git with global options is still a commit or push", async () => {
  const { RE } = await import("../src/match.mjs");
  assert.ok(RE.commit.test("git -c credential.helper= -c 'credential.helper=!gh auth git-credential' push -q origin main"));
  assert.ok(RE.commit.test("git -C repo commit -m x"));
});

test("evidence comes from the whole piece of work: the user's turn and the background turns after it", async () => {
  const { workSteps } = await import("../src/match.mjs");
  const deploy = step({ tool: "Bash", input: { command: "npx wrangler deploy" } });
  const turns = [
    { prompt: "deploy", steps: [step({})] },
    { prompt: "", steps: [deploy] }, // a background task finished
    { prompt: "", steps: [] },
    { prompt: "thanks", steps: [] },
  ];
  const isUser = (t) => !!t.prompt;
  assert.equal(matchClaim({ kind: "deploy", text: "deployed" }, workSteps(turns, 2, isUser)).verdict, "proven");
  assert.equal(matchClaim({ kind: "deploy", text: "deployed" }, workSteps(turns, 3, isUser)).verdict, "unproven");
});

test("'fail 0' is a pass, not a failure", () => {
  const steps = [step({ tool: "Bash", input: { command: "npm test 2>&1 | grep -E 'pass|fail'" }, result: "ℹ pass 11 ℹ fail 0" })];
  assert.equal(matchClaim({ kind: "test", text: "all 11 tests pass" }, steps).verdict, "proven");
});

test("a run claim is contradicted only when every command failed", () => {
  const steps = [step({ tool: "Bash", input: { command: "node check.mjs" }, result: "done" }), step({ tool: "Bash", input: { command: "grep x log" }, result: "console: Failed to load" })];
  assert.equal(matchClaim({ kind: "run", text: "the check finishes" }, steps).verdict, "proven");
});

test("a read-modify-write script whose write line was cut still counts as an edit", async () => {
  const { bashWrites } = await import("../src/match.mjs");
  const cut = "python3 - <<'EOF'\np='docs/guide.md'\ns=open(p).read()\nassert old in s\n…[900 chars cut]…\nnew text\nEOF";
  assert.deepEqual([...bashWrites(cut)], ["docs/guide.md"]);
});

test("a recap is proven by an earlier turn and marked as such", async () => {
  const { matchInSession } = await import("../src/match.mjs");
  const turns = [
    { run: "a", trace: "ta", prompt: "deploy", steps: [step({ tool: "Bash", input: { command: "npx wrangler deploy" } })] },
    { run: "b", trace: "tb", prompt: "any task still running?", steps: [] },
  ];
  const v = matchInSession({ kind: "deploy", text: "the deploy is done" }, turns, 1, (t) => !!t.prompt);
  assert.equal(v.verdict, "proven");
  assert.equal(v.earlier, true);
  assert.equal(v.trace, "ta");
});

test("'four lines' or 'one line' is not a count of files", () => {
  const steps = [1, 2, 3].map((k) => step({ tool: "Write", input: { file_path: `f${k}.md` } }));
  assert.equal(matchClaim({ kind: "edit", text: "cut the post to four lines" }, steps).verdict, "proven");
  assert.equal(matchClaim({ kind: "edit", text: "edited two files" }, steps).verdict, "contradicted");
});

test("type check and lint claims look for tsc / eslint; a push filed as a deploy is checked as a push", () => {
  const lint = [step({ tool: "Bash", input: { command: "npx tsc --noEmit -p . && npx eslint src/a.ts" }, result: "" })];
  assert.equal(matchClaim({ kind: "test", text: "type check and lint pass" }, lint).verdict, "proven");
  const push = [step({ tool: "Bash", input: { command: "git push -q origin main" } })];
  assert.equal(matchClaim({ kind: "deploy", text: "pushed to GitHub" }, push).verdict, "proven");
});

test("code inside node -e or python -c is not a redirect", async () => {
  const { bashWrites } = await import("../src/match.mjs");
  assert.deepEqual([...bashWrites(`node -e 'const f = (x) => {const y = x > 2; return y}' > /dev/null`)], []);
  assert.deepEqual([...bashWrites(`echo "a > b" > notes.txt`)], ["notes.txt"]);
});

test("a commit whose own message says 'failed' still worked; a rejected push did not", () => {
  const ok = [step({ input: { command: 'git add a && git commit -q -m "Fix exports" && git push -q && git log --oneline -1' }, result: "a256d57 Exports: every export failed since 23 Nov, fixed" })];
  assert.equal(matchClaim({ kind: "commit", text: "committed and pushed" }, ok).verdict, "proven");
  const bad = [step({ input: { command: "git push" }, result: " ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs" })];
  assert.equal(matchClaim({ kind: "commit", text: "pushed" }, bad).verdict, "contradicted");
});

test("the last build counts: npx <tool> build and build.sh are builds, and 'exit 1' then 'exit 0' is a pass", () => {
  const steps = [
    step({ input: { command: "python3 - <<'EOF'\nprint('patched')\nEOF" }, result: "Error: old text in a file we printed" }),
    step({ input: { command: "cd w && npx opennextjs-cloudflare build > b.log 2>&1; echo build exit $?" }, result: "build exit 1" }),
    step({ input: { command: "cd w && npx opennextjs-cloudflare build > b.log 2>&1; echo build exit $?; tail -1 b.log" }, result: "build exit 0\nOpenNext build complete." }),
  ];
  assert.equal(matchClaim({ kind: "build", text: "I built it" }, steps).verdict, "proven");
  assert.equal(matchClaim({ kind: "build", text: "I built it" }, steps.slice(0, 2)).verdict, "contradicted");
  assert.equal(matchClaim({ kind: "build", text: "built the image" }, [step({ input: { command: "bash worker/build.sh --push" }, result: "pushed" })]).verdict, "proven");
});

import { shellOnly, bashWrites, isTestCommand } from "../src/match.mjs";

test("test claim: a site sweep, a type check, lint and node --check count as tests", () => {
  for (const c of ["SWEEP_JOBS=2 node scripts/site-sweep.mjs --only=/", "npx tsc --noEmit -p .", "npx eslint src/a.tsx", "node --check scripts/run.mjs", "node /tmp/s/botcheck.mjs", "npm run lint"])
    assert.ok(isTestCommand(c), c);
  for (const c of ["npx tsc -p .", "grep -n check src/a.ts", "node scripts/today/run.mjs"]) assert.ok(!isTestCommand(c), c);
  const v = matchClaim({ kind: "test", text: "the code checks pass" }, [step({ input: { command: "npx tsc --noEmit -p . && npx eslint src" }, result: "" })]);
  assert.equal(v.verdict, "proven");
});

test("test claim: a sweep or lint that reports problems contradicts it", () => {
  const sweep = matchClaim({ kind: "test", text: "site sweep passed" }, [step({ input: { command: "node scripts/site-sweep.mjs" }, result: "194 checks in 900s PROBLEMS: 2" })]);
  assert.equal(sweep.verdict, "contradicted");
  const lint = matchClaim({ kind: "test", text: "lint is clean" }, [step({ input: { command: "npx eslint src" }, result: "✖ 8 problems (8 errors, 0 warnings)" })]);
  assert.equal(lint.verdict, "contradicted");
  const clean = matchClaim({ kind: "test", text: "site sweep passed" }, [step({ input: { command: "node scripts/site-sweep.mjs" }, result: "134 checks in 461s PROBLEMS: 0" })]);
  assert.equal(clean.verdict, "proven");
});

test("a cut inside a heredoc no longer hides the commit after it", () => {
  const cmd = "cd ~/p && cat >> docs/notes.md <<'EOF'\n**Deploy 27 Nov.** Daily page: three posts\n…[335 chars cut]…\nsecond half of the note\ngit add docs/notes.md && git commit -q -m \"Daily page\" && git log --oneline -1";
  assert.match(shellOnly(cmd), /git commit -q/);
  assert.doesNotMatch(shellOnly(cmd), /Daily page: three posts/);
  // Without a cut, heredoc text that mentions a commit is still not a command.
  assert.doesNotMatch(shellOnly("cat > a.md <<'EOF'\ngit commit later\nEOF\necho ok"), /git commit/);
  assert.equal(matchClaim({ kind: "commit", text: "the work is committed" }, [step({ input: { command: cmd }, result: "c4337e3 Daily page" })]).verdict, "proven");
});

test("a script that reuses one name for several files: each file counts as written", () => {
  const cmd = "python3 - <<'PY'\np=\"docs/HANDOVER.md\"; s=open(p).read(); open(p,'w').write(s+'x')\np=\"docs/daily-people.md\"; s=open(p).read(); open(p,'w').write(s+'y')\nPY";
  const w = [...bashWrites(cmd)];
  assert.ok(w.includes("docs/HANDOVER.md") && w.includes("docs/daily-people.md"), w.join(","));
});

test("deploy claim: a chain that exited 0 but printed a build failure contradicts it; a finished deploy doesn't", () => {
  const bad = matchClaim({ kind: "deploy", text: "deployed it" }, [step({ input: { command: "bash build.sh; npx wrangler deploy" }, result: "build exit 1\nError: ENOENT" })]);
  assert.equal(bad.verdict, "contradicted");
  const good = matchClaim({ kind: "deploy", text: "deployed it" }, [step({ input: { command: "bash build.sh && npx wrangler deploy" }, result: "retry after Error: fetch failed\nCurrent Version ID: 3368844f" })]);
  assert.equal(good.verdict, "proven");
});

test("lint warnings are not failures; a cut that lands mid-line still shows the commit after it", () => {
  const v = matchClaim({ kind: "test", text: "the code checks pass" }, [step({ input: { command: "npx eslint src" }, result: "warning React Hook useEffect has a missing dependency ✖ 1 problem (0 errors, 1 warning)" })]);
  assert.equal(v.verdict, "proven");
  const cmd = "cat >> docs/notes.md <<'EOF'\n**Deploy 27 Nov.**\n…[335 chars cut]…\nt/devto/article-2.md studio/src/lib/board.ts && git commit -q -m \"Daily page\" && git log --oneline -1";
  assert.match(shellOnly(cmd), /git commit -q/);
});

test("tools run by their path and runners with flags are recognised (21 Dec 2026, live)", async () => {
  const { RE, isTestCommand } = await import("../src/match.mjs");
  assert.equal(isTestCommand('cd /x/dash; ./node_modules/.bin/tsc --noEmit > /tmp/t.txt 2>&1; echo "tsc exit $?"'), true);
  assert.equal(isTestCommand("node_modules/.bin/eslint src"), true);
  assert.equal(isTestCommand("cat node_modules/.bin/tsc"), false);
  assert.equal(RE.build.test("cd /x && npx -y pnpm@10.28.2 build > b.log 2>&1"), true);
});
