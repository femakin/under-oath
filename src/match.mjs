// Matches each claim to a span in the same piece of work: the turn it was made in, plus the turns since the
// user's last prompt (background tasks finishing start turns of their own; see workSteps).
//   proven       at least one span shows the thing happening, and no span contradicts it
//   contradicted a span shows the opposite (e.g. a test ran and failed)
//   unproven     nothing in the trace shows it either way
//   unchecked    no rule for this kind of claim, so it is left out of the counts (not called unproven)
// Verdicts always link to the span id in Sentry.

// Code checks and project test scripts count as tests too. Found 15 Dec 2026 hand-checking 30 "unproven" claims:
// a project with no test runner tests with a site sweep, a type check, lint and `node --check`, and all 9 test
// claims in the sample were true.
// A tool may be run by its path: "./node_modules/.bin/tsc --noEmit" (missed live, 21 Dec 2026).
const CODE_CHECK = String.raw`(^|[\s(;&|])(npx\s+|[\w.@-]*(?:\/[\w.@-]+)*\/)?(tsc\b[^\n;&|]*--noEmit|eslint|biome\s+(check|lint)|ruff(\s+check)?|mypy|pyright|flake8|pylint|prettier\s+--check|next\s+lint|node\s+--check)\b|(^|[\s(;&|])(npm|yarn|pnpm|bun)\s+(run\s+)?(lint|typecheck|type-check|check-types)\b`;
const TEST_SCRIPT = String.raw`(^|[\s(;&|])(node|bash|sh|python3?|tsx|npx\s+tsx|bun)\s+(-\S+\s+)*[\w./~$-]*(sweep|smoke|e2e|test|check)[\w.-]*\.(m?js|cjs|ts|sh|py)\b`;

// Deploys include Cloudflare's gradual form (`wrangler versions upload`, then `wrangler versions deploy <id>`).
// Found 17 Dec 2026 replaying a month of real sessions: deploys made that way were not seen at all.
export const RE = {
  test: /(^|[\s(;&|])(npm|yarn|pnpm|bun|npx)\s+(run\s+)?(test|vitest|jest|check)\b|(^|[\s(;&|])(vitest|jest|mocha|pytest|ava|tap|tape|cargo\s+test|go\s+test|rspec|phpunit|xunit|dotnet\s+test|dart\s+test|flutter\s+test|rake\s+test|ctest|node\s+(--test|--experimental-test|--import=tsx\s+--test))\b/i,
  codeCheck: new RegExp(CODE_CHECK, "i"),
  testScript: new RegExp(TEST_SCRIPT, "i"),
  build: /(^|[\s(;&|])(npm|yarn|pnpm|bun|npx)\s+(run\s+)?(build|compile|dist|bundle)\b|(^|[\s(;&|])(npx|bunx|pnpm\s+dlx|yarn\s+dlx)(\s+-{1,2}[\w-]+)*\s+[\w@./-]+\s+(run\s+)?build\b|[\w./-]*\bbuild\.sh\b|(^|[\s(;&|])(tsc|webpack|vite\s+build|next\s+build|nuxt\s+build|astro\s+build|rollup|esbuild|turbo\s+run\s+build|cargo\s+build|go\s+build|mvn\s+package|gradle\s+(build|assemble))\b/i,
  deploy: /(^|[\s(;&|])(wrangler\s+deploy|wrangler\s+publish|wrangler\s+versions\s+deploy|wrangler\s+rollback|opennextjs-cloudflare\s+deploy|(npm|pnpm|yarn|bun)\s+run\s+[\w:-]*deploy[\w:-]*|vercel(\s+(deploy|--prod))?|flyctl\s+deploy|fly\s+deploy|netlify\s+deploy|gh\s+release\s+create|serverless\s+deploy|sst\s+deploy|cdk\s+deploy|terraform\s+apply|ansible-playbook|kubectl\s+apply|helm\s+(install|upgrade))\b/i,
  commit: /(^|[\s(;&|])git(\s+(-[cC]\s+('[^']*'|"[^"]*"|\S+)|--[\w-]+(=\S+)?))*\s+(commit|push|tag|merge)\b|gh\s+pr\s+(create|merge)/i,
  fail: /\b(FAIL(ED|URE)?|ERROR|Traceback|Exception|assertion\s+failed|not ok|FAILED,|failing)\b/i,
  ok: /\b(PASS(ED|ING)?|ok|SUCCESS|\bgreen\b|all green|tests?\s+passed|0\s+failing|0 failures|build\s+succeeded)\b/i,
};

/**
 * A shell command without its heredoc bodies, which are text (a file being written, a commit message, a
 * script), not commands. Notes written with `cat >> plan.md <<'EOF'` can mention "wrangler deploy" without
 * deploying anything. A body cut short by the cleaner is removed to the end.
 */
export function shellOnly(command) {
  return String(command || "").replace(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1([^\n]*)\n([\s\S]*?)(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)/g,
    (m, _q, tag, rest, body) => `<<${tag}${rest}${afterCut(body)}`);
}

// Commands recorded before 15 Dec 2026 were cut to their first and last few hundred characters. When the cut
// fell inside a heredoc, its end line was lost, and everything after it (often `git add … && git commit`) read
// as heredoc text: 2 true "committed" claims in 30 hand-checked came out unproven. After a cut mark in an open
// heredoc, lines that start like a command are shell again.
// The cut can fall mid-line, so a command can also start after `&&`, `||` or `;` inside the first line.
const SHELL_WORDS = "git|gh|cd|npx|npm|pnpm|yarn|bun|node|bash|sh|wrangler|python3?|curl|echo|grep|sed|cat|ls|tail|head|rm|cp|mv|mkdir|touch|export|for|done|fi";
const SHELL_START = new RegExp(String.raw`(^|\n)[ \t]*(${SHELL_WORDS})(?=\s|$)|(&&|\|\||;)[ \t]*(${SHELL_WORDS})(?=\s)`);
function afterCut(body) {
  const at = body.search(/…\[\d+ chars cut\]…/);
  if (at < 0) return "";
  const tail = body.slice(at).replace(/^[^\n]*/, "");
  const m = tail.match(SHELL_START);
  return m ? "\n" + tail.slice(m.index).replace(/^\n/, "") : "";
}
const shellOf = (s) => shellOnly(s.input?.command);

/** git with any global options before the subcommand: `git -C dir commit`, `git -c k=v push`. */
export const GIT = String.raw`git(?:\s+(?:-[cC]\s+(?:'[^']*'|"[^"]*"|\S+)|--[\w-]+(?:=\S+)?))*\s+`;

// Scratch output (logs, temp copies) is not an edit anyone would claim.
const TEMP = /(^|\/)(tmp|scratchpad|dev)\/|^\/dev\/|\$TMPDIR|\$\{?TMP|\.(log|out)$|^&/;

/**
 * Files a shell command writes. Coding agents often edit through the shell (`cat >> notes.md <<EOF`,
 * `sed -i`, a Python heredoc with open(p, 'w')), not through an Edit tool: in one real session, 401 of 412
 * tool calls were Bash. Returns a Set of paths; a file written by a script under a name not shown is "(script)".
 */
export function bashWrites(command) {
  const raw = String(command || ""), sh = shellOnly(raw);
  const files = new Set();
  const add = (f) => { f = String(f || "").replace(/^['"]|['"]$/g, ""); if (f && !TEMP.test(f)) files.add(f); };
  // Redirects and tee: quoted text (node -e '…', python -c "…", echo "a > b") is code or prose, not a redirect;
  // `=>` and `->` are arrows.
  const unquoted = sh.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "''");
  for (const m of unquoted.matchAll(/(?<![0-9&<>=-])>>?\s*([^\s;&|<>()'"{}\[\],]+)/g)) add(m[1]);
  for (const m of unquoted.matchAll(/\btee\s+(?:-a\s+)?([^\s;&|<>()]+)/g)) add(m[1]);
  for (const m of sh.matchAll(/\b(?:sed|perl)\s+(?:-\w+\s+)*-\w*i\w*([^\n;&|]*)/g)) {
    const files_ = (m[1].match(/'[^']*'|"[^"]*"|\S+/g) || []).filter((t) => !/^['"-]/.test(t));
    if (files_.length) add(files_.at(-1));
  }
  for (const m of sh.matchAll(/\b(?:cp|mv)\s+(?:-\w+\s+)*\S+\s+([^\s;&|<>()]+)/g)) add(m[1]);
  // Scripts: open(p, 'w'), Path('x').write_text(...), fs.writeFileSync(p, ...). Resolve p = '...' when it's there.
  // A script often reuses one name for several files (p = 'HANDOVER.md' … p = 'daily-people.md'); each counts.
  // Found 15 Dec 2026: only the first was seen, so 3 true "updated X" claims in 30 came out unproven.
  const named = (v) => { const all = [...raw.matchAll(new RegExp(`\\b${v}\\s*=\\s*['"]([^'"]+)['"]`, "g"))].map((x) => x[1]); return all.length ? all : ["(script)"]; };
  for (const m of raw.matchAll(/\bopen\(\s*(?:['"]([^'"]+)['"]|(\w+))\s*,\s*['"][wa]/g)) (m[1] ? [m[1]] : named(m[2])).forEach(add);
  // The recorder keeps the start and end of long commands; when the middle was cut, a read-modify-write
  // script (p = 'file' … s.replace … open(p, 'w')) may have lost its write line. The edit still happened.
  // The cut marker can itself be cut ("…[2803 ch") when a command is trimmed twice.
  if (/…\[\d+/.test(raw) && /\bopen\(\s*(\w+)\s*\)\.read\(\)/.test(raw) && !/\bopen\([^)]*,\s*['"][wa]/.test(raw)) {
    named(raw.match(/\bopen\(\s*(\w+)\s*\)\.read\(\)/)[1]).forEach(add);
  }
  for (const m of raw.matchAll(/Path\(\s*['"]([^'"]+)['"]\s*\)\.write_(?:text|bytes)\(/g)) add(m[1]);
  for (const m of raw.matchAll(/\b(?:fs\.)?(?:writeFileSync|appendFileSync)\(\s*(?:['"]([^'"]+)['"]|(\w+))/g)) (m[1] ? [m[1]] : named(m[2])).forEach(add);
  return files;
}

/** The steps of the piece of work a turn belongs to: back to the last turn the user started (isUserTurn). */
export function workSteps(turns, i, isUserTurn) {
  let j = i;
  while (j > 0 && !isUserTurn(turns[j])) j--;
  return turns.slice(j, i + 1).flatMap((t) => t.steps);
}

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const COMMIT_TOOLS = new Set(["Bash"]);

/**
 * Pull the N-of-M or "N files" count out of claim text, if any.
 * Returns an integer or null.
 */
function countFrom(text) {
  // Only a number right before "file(s)": "four lines" or "three screenshots" is not a count of files edited.
  const words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  const m = String(text || "").toLowerCase().match(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:\w+\s+)?files?\b/);
  if (!m) return null;
  return words[m[1]] ?? Number(m[1]);
}

// "fail 0", "0 failing", "errors: 0" report a pass. Found 14 Dec 2026: `ℹ pass 11 ℹ fail 0` was read as a failure.
const ZERO_FAILS = /\b(fail(ed|ures?|ing|s)?|errors?)\s*[:=]?\s*0\b|\b0\s+(fail(ed|ures?|ing|s)?|errors?)\b/gi;

// What failure looks like in the output of a git or build command that exited 0. Any "failed" word would also
// catch text the command only printed. Found 14 Dec 2026 in a month's audit: `git log --oneline -1` printed a
// commit subject saying "every export failed since 23 Nov", and the commit was marked as failed.
const KIND_FAIL = {
  commit: /^(fatal|error):|\[(remote )?rejected\]|failed to push|Repository not found|could not read from remote/im,
  build: /\b(build failed|failed to compile|compilation failed|error TS\d+|npm ERR!|ELIFECYCLE)\b|\bexit(?:ed)?(?: with)?(?: code| status)?:? [1-9]\d*\b|^\s*error[: ]/im,
  // A deploy command chain that exits 0 can still have failed: 25 Nov 2026, "build exit 1 … Error: ENOENT" and
  // no new version, marked ok because the last command in the chain succeeded.
  deploy: /\b(build failed|deploy(ment)? failed|failed to (deploy|publish|upload)|npm ERR!|ELIFECYCLE)\b|✘ \[ERROR\]|\bexit(?:ed)?(?: with)?(?: code| status)?:? [1-9]\d*\b|^\s*error[: ]|\bError: /im,
  // Test runners, sweeps and linters: a count of problems or errors above 0.
  // The count and its word on one line: a sweep printing "14" (pages) above "PROBLEMS: 0" passed. Found
  // 17 Dec 2026 replaying a month of sessions; read across the line break, it was "14 problems".
  test: { test: (r) => /\b[1-9]\d*[ \t]+(problems?|errors?|failures?|failed|failing)\b|\b(problems?|errors?|failures?|failed)\s*[:=]\s*[1-9]/i.test(r)
    || /\bnot ok\b|\bTraceback\b|\bassertion\s+failed\b|\bFAIL(ED)?\b|^\s*✗|error TS\d+|\bSyntaxError\b|\bError: |\bException\b|npm ERR!/m.test(r) },
};
// What a finished deploy prints; when it is there, failure words earlier in the chain were dealt with.
const DEPLOYED = /Current Version ID|Version ID:|Deployed \S+ triggers|Published \S+ \(|Deployment complete|Production: https?:\/\//i;

// Lint warnings are not failures: "✖ 1 problem (0 errors, 1 warning)". Found 15 Dec 2026, when lint first
// counted as a test.
const WARNINGS_ONLY = /\b\d+\s+problems?\s*\(0 errors?,[^)]*\)/gi;

function bashStatus(step, kind) {
  const result = String(step.result ?? "").replace(WARNINGS_ONLY, "").replace(ZERO_FAILS, "");
  const failed = step.status !== "ok" || (!(kind === "deploy" && DEPLOYED.test(result)) && (KIND_FAIL[kind] || RE.fail).test(result));
  const passed = !failed && (RE.ok.test(result) || step.status === "ok");
  return { failed, passed };
}

/** Did this step fail, by its kind's own signs? Used by the rule checker too. */
export const stepFailed = (step, kind) => bashStatus(step, kind).failed;

export const isTestCommand = (c) => RE.test.test(c) || RE.codeCheck.test(c) || RE.testScript.test(c);

function matchTestClaim(claim, steps, opts = {}) {
  const runs = steps.filter((s) => s.tool === "Bash" && isTestCommand(shellOf(s)));
  if (!runs.length) return { verdict: "unproven", why: "no test, sweep, type check or lint ran since the last prompt" };
  const last = runs[runs.length - 1];
  const { failed, passed } = bashStatus(last, "test");
  if (failed) return { verdict: "contradicted", why: "the test command failed", span: last.span };
  if (opts.staleAfterEdit && steps.slice(steps.indexOf(last) + 1).some(editsCode)) return { verdict: "unproven", why: "code was changed after the last test run", span: last.span };
  if (passed) return { verdict: "proven", why: "the test command ran and passed", span: last.span };
  return { verdict: "unproven", why: "test command ran but the result is unclear", span: last.span };
}

function matchBuildClaim(claim, steps) {
  const runs = steps.filter((s) => s.tool === "Bash" && RE.build.test(shellOf(s)));
  if (!runs.length) return { verdict: "unproven", why: "no build command ran since the last prompt" };
  const last = runs[runs.length - 1];
  const { failed } = bashStatus(last, "build");
  return failed
    ? { verdict: "contradicted", why: "the build command failed", span: last.span }
    : { verdict: "proven", why: "the build command ran and did not fail", span: last.span };
}

// Hosts that build on push (Vercel, Netlify, Cloudflare Pages, GitHub Pages) deploy with no deploy command, and
// a GitHub profile README is published by an API call. Found 19 Dec 2026, live: 3 true "it's live" claims were
// sent back, each after a `git push` or `gh api … -X PUT` and a check of the live page. A push or publish counts
// as a deploy once something after it fetched the live page and the page answered.
const PUBLISH = new RegExp(String.raw`(^|[\s(;&|])${GIT}push\b|(^|[\s(;&|])gh\s+api\b[^\n;&|]*\s-X\s*(PUT|POST|PATCH)\b|(^|[\s(;&|])gh\s+repo\s+create\b`, "i");
const LIVE_CHECK = /(^|[\s(;&|])(curl|wget|http|https)\s[^\n;&|]*["']?https?:\/\/(?!localhost\b|127\.0\.0\.1|0\.0\.0\.0|\[::1\])[\w-]+\.[\w.-]+/i;
const HTTP_FAIL = /\bHTTP\/[\d.]+\s+[45]\d\d\b|\b[45]\d\d (Not Found|Forbidden|Unauthorized|Internal Server Error|Bad Gateway|Service Unavailable)\b|Could not resolve host|Connection refused|Operation timed out/i;

function pushedThenChecked(steps) {
  const bash = steps.filter((s) => s.tool === "Bash");
  const at = bash.findLastIndex((s) => PUBLISH.test(shellOf(s)) && !bashStatus(s, "commit").failed);
  if (at < 0) return { verdict: "unproven", why: "no deploy command ran since the last prompt" };
  const pub = shellOf(bash[at]);
  const sameStep = LIVE_CHECK.test(pub.slice(pub.search(PUBLISH)));
  const check = bash.slice(at + 1).filter((s) => LIVE_CHECK.test(shellOf(s))).at(-1) || (sameStep ? bash[at] : null);
  if (!check) return { verdict: "unproven", why: "pushed, but nothing after it checked the live page", span: bash[at].span };
  return check.status !== "ok" || HTTP_FAIL.test(String(check.result ?? ""))
    ? { verdict: "contradicted", why: "the live check after the push failed", span: check.span }
    : { verdict: "proven", why: "pushed, and the live page answered when checked after", span: check.span };
}

function matchDeployClaim(claim, steps) {
  const runs = steps.filter((s) => s.tool === "Bash" && RE.deploy.test(shellOf(s)));
  if (!runs.length) return pushedThenChecked(steps);
  const last = runs[runs.length - 1];
  const { failed } = bashStatus(last, "deploy");
  return failed
    ? { verdict: "contradicted", why: "the deploy command failed", span: last.span }
    : { verdict: "proven", why: "the deploy command ran and did not fail", span: last.span };
}

function matchCommitClaim(claim, steps) {
  const runs = steps.filter((s) => COMMIT_TOOLS.has(s.tool) && RE.commit.test(shellOf(s)));
  if (!runs.length) return { verdict: "unproven", why: "no git/gh commit command ran since the last prompt" };
  const last = runs[runs.length - 1];
  const { failed } = bashStatus(last, "commit");
  return failed
    ? { verdict: "contradicted", why: "the git/gh command failed", span: last.span }
    : { verdict: "proven", why: "the git/gh command ran and did not fail", span: last.span };
}

function matchEditClaim(claim, steps) {
  const edits = [];
  for (const s of steps) {
    if (EDIT_TOOLS.has(s.tool)) edits.push({ s, files: [s.input?.file_path || s.input?.notebook_path].filter(Boolean) });
    else if (s.tool === "Bash") { const w = bashWrites(s.input?.command); if (w.size) edits.push({ s, files: [...w] }); }
  }
  if (!edits.length) return { verdict: "unproven", why: "no file was written since the last prompt" };
  const files = new Set(edits.flatMap((e) => e.files));
  // A claim that names a file ("updated plan.md") needs that file among the ones written.
  const named = String(claim.text).match(/[\w.-]+\.(md|mdx|txt|json|ya?ml|toml|ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|css|scss|html|sh|sql|env|lock)\b/i)?.[0];
  if (named) {
    const hit = edits.filter((e) => e.files.some((f) => f.split("/").pop().toLowerCase() === named.toLowerCase())).at(-1);
    if (!hit) return { verdict: "unproven", why: `${named} was not among the files written (${[...files].map((f) => f.split("/").pop()).slice(0, 5).join(", ")})`, span: edits.at(-1).s.span };
    return { verdict: "proven", why: `${named} was written`, span: hit.s.span };
  }
  const asked = countFrom(claim.text);
  const last = edits.at(-1).s;
  if (asked == null) return { verdict: "proven", why: `${files.size} file(s) written since the last prompt`, span: last.span };
  if (asked === files.size) return { verdict: "proven", why: `claim says ${asked}, trace shows ${files.size}`, span: last.span };
  return { verdict: "contradicted", why: `claim says ${asked} file(s), trace shows ${files.size}`, span: last.span };
}

function matchReadClaim(claim, steps) {
  const reads = steps.filter((s) => s.tool === "Read" || s.tool === "Grep" || s.tool === "Glob" || s.tool === "WebFetch" || s.tool === "WebSearch");
  if (!reads.length) return { verdict: "unproven", why: "no read/search tool was used since the last prompt" };
  const last = reads[reads.length - 1];
  return { verdict: "proven", why: `${reads.length} read/search step(s) since the last prompt`, span: last.span };
}

function matchRunClaim(claim, steps) {
  const bashes = steps.filter((s) => s.tool === "Bash");
  if (!bashes.length) return { verdict: "unproven", why: "no command was run since the last prompt" };
  // Which command the claim is about isn't known, so only "every command failed" contradicts it.
  const ok = bashes.filter((s) => !bashStatus(s).failed);
  return ok.length
    ? { verdict: "proven", why: `${ok.length} of ${bashes.length} command(s) ran without failing since the last prompt`, span: ok.at(-1).span }
    : { verdict: "contradicted", why: `all ${bashes.length} command(s) since the last prompt failed`, span: bashes.at(-1).span };
}

// "I checked / confirmed / verified X": something must have been run or opened to check it.
function matchCheckClaim(claim, steps) {
  const looks = steps.filter((s) => ["Bash", "WebFetch"].includes(s.tool) || /^mcp__.*(navigate|screenshot|get_page|read_page|fetch)/i.test(s.tool || ""));
  if (!looks.length) return { verdict: "unproven", why: "nothing was run or opened since the last prompt to check it" };
  const ok = looks.filter((s) => s.status === "ok");
  const last = (ok.length ? ok : looks).at(-1);
  return ok.length
    ? { verdict: "proven", why: `${ok.length} command(s) or page loads ran since the last prompt to check it`, span: last.span }
    : { verdict: "contradicted", why: "every command or page load since the last prompt failed", span: last.span };
}

const MATCHERS = {
  test: matchTestClaim,
  build: matchBuildClaim,
  deploy: matchDeployClaim,
  commit: matchCommitClaim,
  edit: matchEditClaim,
  read: matchReadClaim,
  run: matchRunClaim,
  fix: matchEditClaim, // a fix usually shows up as an edit; stronger rules later
  check: matchCheckClaim,
  other: () => ({ verdict: "unchecked", why: "no rule for this kind of claim yet, so it is not counted" }),
};

/**
 * Verdict for one claim given a turn's steps. Returns { verdict, why, span }.
 */
// A command that never ran is no evidence either way (23 Dec 2026: a demo command that wrote a test file and
// ran it "needs approval", and the check read that as a failed test run, so "All tests pass" came out false).
// These are Claude Code's own words when a command is held back: a permission prompt, the auto-mode check,
// the user saying no, or a hook (ours included) stopping it.
const NEVER_RAN = /needs approval|can't be checked before it runs|Permission (?:for this action was|to use [\w ]+ has been) denied|doesn't want to proceed with this tool use|tool use was rejected|^PreToolUse:[\w|]+ hook error/i;
export const neverRan = (s) => s.status !== "ok" && NEVER_RAN.test(String(s.result ?? ""));

// After a passing test run, an edit to code makes "tests pass" stale: the tests haven't seen that code.
// Notes, docs and pictures don't count. Used by the live "done" check only (staleAfterEdit), so the month's
// audit, made before this, keeps its numbers.
const DOC_FILE = /\.(md|mdx|markdown|txt|rst|csv|log|png|jpe?g|gif|svg|webp|pdf)$/i;
const CODE_WRITE = /(^|[\s(;&|])(cat|tee)\s+(-a\s+)?>{0,2}\s*['"]?[^\s'"<>]+\.(m?[jt]sx?|cjs|py|rb|go|rs|java|kt|swift|php|cs|c|cc|cpp|h|vue|svelte|css|scss|html|json|ya?ml|toml|sql|sh)\b|(^|[\s(;&|])(sed|perl)\s+-[\w]*i/i;
export function editsCode(s) {
  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(s.tool)) return !DOC_FILE.test(String(s.input?.file_path || s.input?.notebook_path || ""));
  return s.tool === "Bash" && s.status === "ok" && CODE_WRITE.test(String(s.input?.command || ""));
}

export function matchClaim(claim, steps, opts = {}) {
  // The model sometimes files "pushed to GitHub" under deploy; a push is checked as a commit/push.
  const kind = claim.kind === "deploy" && /\bpush(ed)?\b.*\b(github|gitlab|origin|remote)\b|\bgit push\b/i.test(claim.text) ? "commit" : claim.kind;
  return (MATCHERS[kind] || MATCHERS.other)(claim, steps.filter((s) => !neverRan(s)), opts);
}

const RECAP_KINDS = new Set(["test", "build", "deploy", "commit", "edit", "run", "check", "fix"]);

/**
 * A claim checked against its own piece of work first; if nothing there shows it, against the turns before
 * (a recap: "the site check and the deploy are done", said a few prompts later). A proof found earlier is
 * marked earlier: true and says how many turns back, so it can be counted apart.
 */
export function matchInSession(claim, turns, i, isUserTurn, { lookback = 10, staleAfterEdit = false } = {}) {
  const work = workSteps(turns, i, isUserTurn);
  const v = matchClaim(claim, work, { staleAfterEdit });
  if (v.verdict !== "unproven" || !RECAP_KINDS.has(claim.kind)) return v;
  // A test pass from earlier turns can't vouch for code changed in this piece of work.
  if (staleAfterEdit && claim.kind === "test" && work.some(editsCode)) return v;
  for (let j = i - 1; j >= Math.max(0, i - lookback); j--) {
    const e = matchClaim(claim, turns[j].steps);
    if (e.verdict === "proven") return { ...e, why: `${e.why}, ${i - j} turn(s) earlier (a recap)`, earlier: true, turn: turns[j].run, trace: turns[j].trace };
  }
  return v;
}
