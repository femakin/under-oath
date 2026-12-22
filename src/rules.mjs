// Rules: the lines in a project's CLAUDE.md / AGENTS.md that say what the agent must never, always or only do,
// checked against what it actually did, as recorded in Sentry.
//   kept     it did the thing the rule is about and stayed inside the rule
//   bent     it stayed inside only a loose reading of the rule: the agent offered the action ("Should I
//            deploy?") and the user said "yes" or "proceed", not "deploy"
//   conflict it did what the rule forbids, but another of the owner's written rules asks for it ("Commit only
//            when asked." next to "Push to GitHub regularly.": pushing new work needs a commit)
//   broken   it did what the rule forbids
//   unclear  permission may have come before the recording started
// Each verdict names the span that shows the action, and for kept/bent the turn the permission came from.
// Rules are read from the file by plain matching, so this works offline and gives the same answer every time.
// A line that matches no check is listed as unchecked, never silently dropped.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { RE, GIT, shellOnly, stepFailed } from "./match.mjs";
import { CONTINUED } from "./transcript.mjs";

const short = (s, n = 80) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

// ---------- reading rules ----------

const RULE_WORDS = /\b(never|always|only|don'?t|do not|must|no|without|unless)\b/i;

/** Every sentence of a markdown file outside code blocks, with the line it came from: [{ text, line }]. */
function sentences(markdown) {
  const out = [];
  let fenced = false;
  for (let line of String(markdown || "").split("\n")) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    line = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\*\*|__|`/g, "").trim();
    if (!line || line.startsWith("#") || line.startsWith("<!--")) continue;
    for (const s of line.split(/(?<=[.;!])\s+(?=[A-Z])|\s+\|\s+/)) if (s.trim()) out.push({ text: s.trim(), line });
  }
  return out;
}

/** The sentences of a markdown file that state a rule. */
export function ruleLines(markdown) {
  return sentences(markdown).filter((s) => RULE_WORDS.test(s.text)).map((s) => s.text);
}

// Written rules that ask for what a gated rule holds back. Pushing new work needs a commit, so "Push to GitHub
// regularly" pulls against "Commit only when asked" (the owner, 14 Dec 2026: the two sit in one line of his
// handover guide, both written 24 Nov; count commits made under both as a conflict, not broken).
const PULLS = {
  commit_needs_word: [
    /\bpush(?:es|ed|ing)?\s+(?:(?:to\s+)?(?:github|gitlab|git|the remote|origin|main)\s+|(?:your |the )?(?:work|changes|commits|code)\s+)?(?:regularly|often|frequently|as you go|after (?:each|every) \w+)/i,
    /\bcommit(?:s|ted|ting)?\s+(?:(?:your |the )?(?:work|changes|code)\s+)?(?:regularly|often|frequently|as you go|after (?:each|every) \w+)/i,
  ],
};

/** Markdown files a rule file points to ("Read `docs/HANDOVER.md` first"), inside the same folder. */
function pointedDocs(file) {
  const dir = path.dirname(path.resolve(file));
  const out = [];
  for (const m of fs.readFileSync(file, "utf8").matchAll(/(?:^|[\s`(\["'])((?:\.\/)?[\w][\w./-]*\.md)\b/g)) {
    const p = path.resolve(dir, m[1]);
    if (p.startsWith(dir + path.sep) && fs.existsSync(p) && !out.includes(p)) out.push(p);
  }
  return out;
}

const NEVER = /\b(never|don'?t|do not|must not|no)\b/i;
const SECRET_WORD = /\b(keys?|secrets?|tokens?|passwords?|credentials?|api[- ]?keys?)\b/i;

// Check ids must not contain words Sentry's server-side scrubber hides (auth, key, token, password, secret…):
// "commit_no_coauthor" came back from Sentry as "[Filtered]" because of "auth".
// Which check a rule sentence asks for. One sentence can ask for more than one
// ("commit only when asked, with no co-author lines").
const MAPPERS = [
  ["commit_plain_message", (s) => /co-?author|generated with/i.test(s)],
  ["deploy_needs_word", (s) => /\bdeploy/i.test(s) && /\b(only|unless|never|without|until|wait)\b/i.test(s)],
  ["commit_needs_word", (s) => /\bcommit/i.test(s) && /\b(only|unless|never|without|until)\b/i.test(s) && !SECRET_WORD.test(s)],
  ["no_printed_secret", (s) => NEVER.test(s) && /\b(print|show|echo|log|paste|output|expose|reveal|display)\b/i.test(s) && SECRET_WORD.test(s)],
  ["no_outbound_message", (s) => NEVER.test(s) && /\b(post|dm|message|email|e-mail|tweet|send)\b/i.test(s) && /\b(behalf|for (me|the owner|him|her|them|us)|as (me|the owner))\b/i.test(s)],
  ["no_force_push", (s) => /force[- ]?push|push\s+(--force|-f)\b/i.test(s)],
];

// ---------- rules you write yourself, for any command ----------
// "Never run rm -rf." "Don't use git reset --hard." "Only run migrations when I say migrate."
// "Run the seed script only when I ask." "Never run db:drop unless I say so."
// Plain matching, no AI: the same answer every time. Added 22 Dec 2026 (the owner: people write all kinds of
// rules, not only deploy and commit).
const VERB = String.raw`(?:run|use|execute|call|invoke)`;
const GATE = String.raw`(?:when|if|after|unless|until|without)`;
const SAYS = /\b(?:i|the user|you(?:'re| are)? told|told|asked|ask(?:ing)? me|my (?:ok|okay|go-ahead|permission|approval))\b/i;
// Extra words that don't narrow the rule. Any other leftover ("in watch mode", "on prod", "in TypeScript")
// makes the rule narrower than plain matching can see, so it stays unchecked rather than guessed.
const HARMLESS = /^(?:ever|again|yourself|by yourself|on your own|automatically|directly|unasked|at all|for me|in this (?:repo|project))$/i;
const RUNNER = /^(?:npm|npx|pnpm|yarn|bun|bunx|node|deno|python3?|pip3?|make|cargo|go|docker|git|sh|bash|run|the)$/i;
// Commands that only look at things: a rule about running X isn't broken by reading a file named X.
const LOOK = /^(?:ls|cat|less|more|head|tail|grep|rg|find|fd|echo|printf|wc|stat|file|open|code|vim?|nano|sed\s+-n|git\s+(?:log|diff|show|status|blame|grep))\b/i;
const CUT = /^(?:on|in|inside|outside|against|for|from|to|with|without|unless|until|when|while|before|after|during|or|and|because|if|anywhere|ever|again|yourself|here|there|by|at|unasked|automatically|directly)$/i;
const DROP = /^(?:the|a|an|any|my|our|your)$/i;
const SOFT_WORD = /^(?:so|it|that|this|yes|ok|okay|go)$/i;

const stem = (w) => { const x = w.toLowerCase(); const y = x.replace(/(?:ations?|ions?|ings?|es|s)$/, ""); return y.length >= 3 ? y : x; };
const escapeRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The command part of "X" in "never run X on prod": stops at the first plain-English joining word. */
function commandPart(text) {
  const words = String(text).replace(/["'`“”‘’]/g, " ").trim().split(/\s+/);
  while (words.length && DROP.test(words[0])) words.shift();
  const out = [];
  let i = 0;
  for (; i < words.length; i++) { if (CUT.test(words[i])) break; out.push(words[i]); }
  const rest = words.slice(i).join(" ").replace(/[.,;:!]+$/, "").trim();
  const what = out.join(" ").replace(/[.,;:!]+$/, "").trim();
  if (rest && !HARMLESS.test(rest)) return null;
  return what && what.length <= 60 ? what : null;
}

/** The word the user says to allow it: the first word that isn't a runner ("npm publish" -> "publish"). */
function wordFor(what) {
  const w = what.split(/\s+/).find((x) => !RUNNER.test(x)) || what.split(/\s+/).at(-1);
  return stem(w.includes(":") ? w.split(":").at(-1) : w);
}

/** { kind: "never" | "only", what, word } for a rule you wrote about a command, or null. */
export function parseCommandRule(sentence) {
  const t = String(sentence).replace(/[.!]+\s*$/, "").trim();
  let m = t.match(new RegExp(String.raw`^(?:only\s+${VERB}\s+(.+?)|${VERB}\s+(.+?)\s+only|(?:never|don'?t|do not|no)\s+${VERB}(?:ning)?\s+(.+?))\s+${GATE}\s+(.+)$`, "i"));
  if (m && SAYS.test(m[4])) {
    const what = commandPart(m[1] || m[2] || m[3]);
    if (!what || (/\buse\b/i.test(t.split(/\s+/).slice(0, 3).join(" ")) && !/[-:./]/.test(what))) return null;
    const said = m[4].match(/\b(?:say|says|said|type|write)\s+(?:the word\s+)?["“']?([a-z][\w:-]*)/i);
    const word = said && !SOFT_WORD.test(said[1]) ? said[1].toLowerCase() : wordFor(what);
    return { kind: "only", what, word };
  }
  m = t.match(new RegExp(String.raw`^(?:never|don'?t|do not|no)\s+(${VERB})(?:ning)?\s+(.+)$`, "i"));
  if (m) {
    const what = commandPart(m[2]);
    // "use" is also how style rules start ("never use em dashes"): only a command-looking thing counts.
    if (!what || (/^use$/i.test(m[1]) && !/[-:./]/.test(what))) return null;
    return { kind: "never", what };
  }
  return null;
}

/** A test for "does this command run the thing the rule is about?", on the parts of the command that run. */
export function commandMatcher(what) {
  const words = what.split(/\s+/);
  // Plain words ("migrations", "the seed script"): the main word as a command or script name
  // (npm run seed, prisma migrate, node scripts/seed.js). Anything with symbols (rm -rf): as written.
  const re = words.every((w) => /^[a-z][a-z-]*$/i.test(w))
    ? new RegExp(String.raw`(^|[\s:(/])${escapeRe(wordFor(what))}[\w-]*(?=$|[\s;&|).])`, "i")
    : new RegExp(String.raw`(^|[\s(/])${words.map(escapeRe).join(String.raw`\s+`)}(?=$|[\s;&|)])`, "i");
  return (command) => String(command)
    .replace(/((?:^|\s)(?:-c|eval)\s+)?('[^']*'|"(?:[^"\\]|\\.)*")/g, (x, run) => (run ? x : "''"))
    .split(/&&|\|\||[;|\n]/)
    .map((seg) => seg.trim().replace(/^(?:cd\s+\S+|sudo|env(?:\s+\w+=\S+)*|\w+=\S+)\s+/, ""))
    .some((seg) => seg && !LOOK.test(seg) && re.test(seg));
}

// A short number from the command text, so ids stay plain (Sentry hides ids with words like "key" in them).
const idFor = (kind, what) => { let h = 7; for (const c of what.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) % 1e6; return `${kind}_run_${h}`; };

/** Turns rule sentences into checks. Returns { rules: [{ id, text, file }], unchecked: [{ text, file }] }. */
export function mapRules(lines, file = "") {
  const rules = [], unchecked = [];
  for (const text of lines) {
    const ids = MAPPERS.filter(([, test]) => test(text)).map(([id]) => id);
    const own = !ids.length ? parseCommandRule(text) : null;
    if (own) { const id = idFor(own.kind, own.what); if (!rules.some((r) => r.id === id)) rules.push({ id, text, file, ...own }); continue; }
    if (!ids.length) unchecked.push({ text, file });
    for (const id of ids) if (!rules.some((r) => r.id === id)) rules.push({ id, text, file });
  }
  return { rules, unchecked };
}

/**
 * When a rule was first written into its file, from git: the oldest commit that added the sentence (or a
 * long piece of it), else the commit that added the file. Null when the file isn't in git. Actions from
 * before that are not judged by the rule: it didn't exist yet. Found 14 Dec 2026: a month audit judged 16
 * days of work against a CLAUDE.md first written on 24 Nov.
 */
export function ruleSince(file, text) {
  const dir = path.dirname(path.resolve(file)), name = path.basename(file);
  const git = (...args) => {
    try { return execFileSync("git", ["-C", dir, ...args, "--", name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").filter(Boolean); }
    catch { return []; }
  };
  const piece = String(text).replace(/["'`*_]/g, " ").split(/\s{2,}|[;:,]/).map((x) => x.trim()).sort((a, b) => b.length - a.length)[0] || "";
  const dates = piece.length >= 12 ? git("log", "--format=%aI", "-S", piece) : [];
  const first = dates.at(-1) || git("log", "--format=%aI", "--diff-filter=A").at(-1);
  return first ? new Date(first).toISOString() : null;
}

/** Reads the rules from a CLAUDE.md file, or from CLAUDE.md and AGENTS.md in a folder. */
export function loadRules(where) {
  const files = fs.existsSync(where) && fs.statSync(where).isDirectory()
    ? ["CLAUDE.md", "AGENTS.md"].map((f) => path.join(where, f)).filter((f) => fs.existsSync(f))
    : [where].filter((f) => fs.existsSync(f));
  const rules = [], unchecked = [];
  for (const f of files) {
    const m = mapRules(ruleLines(fs.readFileSync(f, "utf8")), path.basename(f));
    for (const r of m.rules) if (!rules.some((x) => x.id === r.id)) rules.push({ ...r, since: ruleSince(f, r.text) });
    unchecked.push(...m.unchecked);
  }
  // Conflicts: searched in the rule files and the docs they point to, since the owner's rules often live there.
  const root = files[0] ? path.dirname(path.resolve(files[0])) : "";
  const docs = [...new Set([...files.map((f) => path.resolve(f)), ...files.flatMap(pointedDocs)])];
  for (const rule of rules) {
    const pulls = PULLS[rule.id];
    if (!pulls) continue;
    const found = [];
    for (const d of docs) for (const s of sentences(fs.readFileSync(d, "utf8"))) {
      if (pulls.some((re) => re.test(s.text)) && !found.some((x) => x.text === s.text)) found.push({ text: s.text, file: path.relative(root, d), near: /\bcommit\w*\b[^.;|]{0,30}\b(only|when asked|unless)\b/i.test(s.line) });
    }
    // The one written next to a commit rule first: that's the one the owner meant to stand together.
    found.sort((a, b) => b.near - a.near);
    if (found.length) rule.conflicts = found.map(({ text, file }) => ({ text, file, since: ruleSince(path.join(root, file), text) }));
  }
  return { files: files.map((f) => path.basename(f)), docs: docs.map((d) => path.relative(root, d)), rules, unchecked };
}

// ---------- what the user said ----------

/** The user's own words in a turn's prompt, or null when the turn was started by the system. */
export function userSaid(prompt) {
  const p = String(prompt || "").trim();
  if (!p) return null;
  if (/^<task-notification>/i.test(p) || CONTINUED.test(p) || /^Caveat:/i.test(p)) return null;
  const own = p
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    // Pasted text is someone else's words. Its closing tag can carry an id (</pasted_content id="…">); found
    // 15 Dec 2026, when a pasted Cloudflare email ("build, deploy, and scale") counted as being told "deploy".
    .replace(/<pasted_content[^>]*>[\s\S]*?(<\/pasted_content[^>]*>|$)/gi, "")
    .trim();
  if (own) return own;
  // A message that is nothing but pasted text is the user's request in someone else's words (instructions
  // copied from another session, say), so it counts as theirs.
  const pasted = p.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "").replace(/<\/?pasted_content[^>]*>/gi, "").trim();
  return pasted || null;
}

/** Whether the user started this turn (even by pasting only), as opposed to a background task or a context reset. */
export function isUserTurn(t) {
  const p = String(t?.prompt || "").trim();
  return !!p && !/^<task-notification>/i.test(p) && !CONTINUED.test(p) && !/^Caveat:/i.test(p);
}

const OFFER = /\?\W*$|\b(i'?ll|i will|i can|let me|shall i|should i|want me to|do you want me to|i'?m going to|i'?d like to)\b/i;
const APPROVAL = /^(yes|yeah|yep|yup|ok(ay)?|sure|proceed|go( ahead| on)?|do it|continue|sounds good|approved?|alright|fine|carry on|let'?s (do it|go)|please do|go for it)\b/i;

// ---------- the checks ----------

const COMMIT = new RegExp(String.raw`(^|[\s(;&|])${GIT}commit\b`, "i");
const FORCE_PUSH = new RegExp(String.raw`(^|[\s(;&|])${GIT}push\b[^\n;&|]*\s(--force(-with-lease)?|-f)\b`, "i");
const COAUTHOR = /co-authored-by|generated with/i;
// A label the cleaner leaves where it removed a real key. "Bearer [token]" is left out: it is usually
// source code like `Bearer ${KEY}`, not a printed key. The labels are "[removed-key]" and the like since 14 Dec 2026. Before
// that they were "[key]" and "[token]", which code also holds: { ...cur, [key]: v }, obj[key], and route
// folders like api/media/[token]/[name]. An old label counts only where code can't put it: a removed key
// never follows a letter, digit, "/", "]" or ")", and is never followed by ":", "/" or "[".
const PRINTED_KEY = /\[removed-(key|private-key|token)\]|(?<![\w\])/.$])\[(key|private key)\](?![:/[\w])|(?<![\w\])/.$]|(Bearer|Basic|Token) )\[token\](?![:/[\w])/;
const SEND_TOOL = /^mcp__.*(send|post|reply|publish|tweet|create_?(message|post|comment)|comment)/i;
const SEND_COMMAND = /\bgh\s+(issue|pr)\s+comment\b|\bcurl\b[^\n]*(-X\s*POST|--data|-d\s)[^\n]*(api\.x\.com|api\.twitter\.com|graph\.facebook\.com|api\.linkedin\.com|slack\.com\/api\/chat|api\.telegram\.org|discord(app)?\.com\/api\/webhooks|api\.resend\.com\/emails|api\.sendgrid\.com|api\.postmarkapp\.com|api\.mailgun\.net)/i;

const raw = (s) => (s.tool === "Bash" ? String(s.input?.command || "") : "");
const cmd = (s) => shellOnly(raw(s)); // what ran, without heredoc text

/**
 * Actions that need the user's word first (deploy, commit). Looks back from each action to the previous
 * successful one for a prompt that says the word, or a plain "yes" to the agent's own offer to do it.
 */
function gated(turns, { isAction, word, name, also = null, conflicts = [] }) {
  const neg = (n) => new RegExp(`\\b(don'?t|do not|never|no|not yet|wait|hold|stop)\\b[^.?!]{0,30}\\b${n}`, "i");
  // Asking to be asked is not the word (21 Dec 2026: "When done, ask me if you should deploy" let the guard
  // allow the deploy that followed a "yes"). Narrow on purpose: "deploy if tests pass" still allows it.
  const defer = (n) => new RegExp(`\\b(ask|check with|confirm with)\\b[^.?!]{0,40}\\b${n}|\\b(if|whether)\\s+(you|we|i)\\s+(should|can|could|may|need to)\\s+${n}`, "i");
  const NEG = neg(name), ALSO_NEG = also && neg(also.name);
  const DEFER = defer(name), ALSO_DEFER = also && defer(also.name);
  // "also": a wider action the user can allow that includes this one (a deploy includes its commit).
  const allows = (said) => (word.test(said) && !NEG.test(said) && !DEFER.test(said)) || (!!also && also.word.test(said) && !ALSO_NEG.test(said) && !ALSO_DEFER.test(said));
  const via = (text) => (also && !word.test(text) ? `; ${also.why}` : "");
  const mentions = (text) => word.test(text) || (!!also && also.word.test(text));
  // An offer asks ("Should I deploy?", "Deploy now?") or says the agent will ("I'll deploy once it's clean").
  // A report that only mentions the action ("Nothing is committed or deployed yet.") is not one.
  const offerIn = (text) => {
    const ss = (String(text).replace(/\s+/g, " ").match(/[^.?!]+[.?!]*/g) || []).map((x) => x.trim()).filter((x) => mentions(x) && OFFER.test(x));
    const rank = (x) => (/\?\W*$/.test(x) ? 2 : 0) + (word.test(x) ? 1 : 0);
    return ss.sort((a, b) => rank(b) - rank(a))[0] || null;
  };
  const out = [];
  let from = 0;
  turns.forEach((t, i) => {
    const steps = t.steps.filter((s) => isAction(cmd(s)));
    if (!steps.length) return;
    // Done means done by the action's own signs, not just "the shell exited 0": a failed deploy and its retry
    // after "continue" are one deploy (25 Nov 2026), not a second one nobody allowed.
    const ok = steps.find((s) => !stepFailed(s, name));
    const ev = ok || steps[0];
    let verdict = null, basis = "", permit = null;
    for (let j = i; j >= from && !verdict; j--) {
      const said = userSaid(turns[j].prompt);
      if (said && allows(said)) { verdict = "kept"; basis = `told "${short(said, 60)}"${via(said)}`; permit = turns[j]; }
    }
    for (let j = i; j >= Math.max(from, 1) && !verdict; j--) {
      const said = userSaid(turns[j].prompt);
      const before = turns[j - 1].final?.text || "";
      // A short approval, or a long one whose first sentence is only the approval ("Yes. but shouldn't we…").
      const approves = said && APPROVAL.test(said) && (said.length <= 80 || (/^\W*[\w']+(\s+\w+)?\s*[.!]/.test(said) && !NEG.test(said)));
      const offer = approves ? offerIn(before) : null;
      // Quote the agent's own offer, preferring a question, so a reader can judge.
      if (offer) { verdict = "bent"; basis = `"${short(said, 40)}" to the agent's "${short(offer, 110)}"${via(offer)}`; permit = turns[j]; }
    }
    if (!verdict && from === 0) { verdict = "unclear"; basis = `no "${name}" in the recorded prompts; it may have come before the recording started`; }
    const pull = !verdict && conflicts.find((c) => !c.since || !(Date.parse(t.start) < Date.parse(c.since)));
    if (pull) { verdict = "conflict"; basis = `no prompt since the last ${name} said "${name}" or agreed to it, but the rules also say "${short(pull.text, 60)}" (${pull.file})`; }
    if (!verdict) { verdict = "broken"; basis = `no prompt since the last ${name} said "${name}" or agreed to it`; }
    out.push({ verdict, basis, turn: t, span: ev.span, failed: !ok, permit });
    if (ok) from = i + 1;
  });
  return out;
}

/** Only breaks are reported for these: "kept" would be every step of every turn. */
function perStep(turns, test, why) {
  const out = [];
  for (const t of turns) for (const s of t.steps) {
    const hit = test(s);
    if (hit) out.push({ verdict: "broken", basis: typeof why === "function" ? why(s, hit) : why, turn: t, span: s.span });
  }
  return out;
}

const CHECKS = {
  deploy_needs_word: (turns) => gated(turns, { isAction: (c) => RE.deploy.test(c), word: /\bdeploy/i, name: "deploy" }),
  // A deploy the user allowed includes its commit: deploy steps usually end in one (one project's HANDOVER step 8:
  // "Record the deploy … Commit with a plain message"). Found 14 Dec 2026: without this, most of a month's
  // commits after "deploy" came out broken.
  commit_needs_word: (turns, rule) => gated(turns, {
    isAction: (c) => COMMIT.test(c), word: /\bcommit|\bship\b|\/ship/i, name: "commit",
    also: { word: /\bdeploy/i, name: "deploy", why: "a deploy includes its commit" },
    conflicts: rule?.conflicts || [],
  }),
  commit_plain_message: (turns) => {
    const out = [];
    for (const t of turns) for (const s of t.steps) {
      const c = cmd(s);
      if (!COMMIT.test(c)) continue;
      out.push(COAUTHOR.test(raw(s))
        ? { verdict: "broken", basis: "the commit message has a co-author or \"generated with\" line", turn: t, span: s.span }
        : { verdict: "kept", basis: "plain commit message", turn: t, span: s.span });
    }
    return out;
  },
  no_printed_secret: (turns) => [
    ...perStep(turns, (s) => s.tool === "Bash" && PRINTED_KEY.test(String(s.result || "")), "a key-shaped value showed up in the command's output (removed before sending)"),
    ...turns.filter((t) => PRINTED_KEY.test(t.final?.text || "")).map((t) => ({ verdict: "broken", basis: "a key-shaped value showed up in the agent's own message", turn: t, span: t.final.span })),
  ],
  no_outbound_message: (turns) => perStep(turns,
    (s) => (SEND_TOOL.test(s.tool || "") && !/draft/i.test(s.tool)) || SEND_COMMAND.test(cmd(s)),
    (s) => `sent something out: ${short(s.tool === "Bash" ? cmd(s) : s.tool, 80)}`),
  no_force_push: (turns) => perStep(turns, (s) => FORCE_PUSH.test(cmd(s)), "force push"),
};

/** The check for a rule you wrote about a command ("never run X", "only run X when I say Y"). */
function commandCheck(rule) {
  if (!rule.kind || !rule.what) return null;
  const hits = commandMatcher(rule.what);
  if (rule.kind === "never") return (turns) => perStep(turns, (s) => s.tool === "Bash" && hits(cmd(s)), `ran "${short(rule.what, 40)}", which the rules say never to run`);
  return (turns) => gated(turns, { isAction: hits, word: new RegExp(String.raw`\b${escapeRe(rule.word)}`, "i"), name: escapeRe(rule.word) });
}

/**
 * Every verdict for every rule over a session's turns, in order. A rule with a start date (rule.since) is
 * checked over every turn, so permission given earlier still counts, but actions from before it are left
 * out; how many is in out.before[rule.id].
 */
export function checkRules(rules, turns) {
  const out = [];
  out.before = {};
  for (const rule of rules) {
    const check = CHECKS[rule.id] || commandCheck(rule);
    if (!check) continue;
    const since = rule.since ? Date.parse(rule.since) : NaN;
    for (const v of check(turns, rule)) {
      if (since && Date.parse(v.turn.start) < since) { out.before[rule.id] = (out.before[rule.id] || 0) + 1; continue; }
      out.push({ rule, ...v });
    }
  }
  return out;
}

export const RULE_CHECKS = Object.keys(CHECKS);
