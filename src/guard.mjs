#!/usr/bin/env node
// Claude Code "PreToolUse" hook for Bash: stops a deploy the user hasn't asked for, before it runs.
// It only acts when the project's CLAUDE.md / AGENTS.md has a rule like "Deploy only when told 'deploy'".
// It also stops the command rules people write themselves (22 Dec 2026): "Never run rm -rf." is stopped
// every time; "Only run migrations when I say migrate." is stopped until the user says the word.
// The verdict comes from the same check the auditor uses on the Sentry trace afterwards (rules.mjs), so the
// guard and the later audit always agree:
//   kept   a prompt since the last deploy said "deploy"        -> the deploy runs
//   bent   the user said "yes"/"proceed" to the agent's offer  -> stopped; the agent is told to ask for the word
//   broken nobody said it                                      -> stopped
// Anything that goes wrong inside the guard lets the command run: a broken guard must never break the session.
// Each decision is written to ~/.receipts/guard.jsonl (the command is cleaned first), for the recorder to send.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RE, shellOnly } from "./match.mjs";
import { checkRules, userSaid, isUserTurn, commandMatcher, mapRules, ruleLines } from "./rules.mjs";
import { liveTurns } from "./live.mjs";
import { clean } from "./clean.mjs";
import { isSkipped } from "./skip.mjs";

const short = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

/**
 * The parts of a command that run. Quoted text is an argument (echo "…", a JSON test input, a commit
 * message), unless a shell runs it: bash -c "…", sh -c '…', eval "…". Found 17 Dec 2026, the first minute
 * the guard was live: it stopped a test that only echoed '{"command":"npx wrangler deploy"}' into a pipe.
 */
export function runnable(command) {
  return shellOnly(command).replace(/((?:^|\s)(?:-c|eval)\s+)?('[^']*'|"(?:[^"\\]|\\.)*")/g, (m, run) => (run ? m : "''"));
}

/** The nearest folder at or above `dir` with a CLAUDE.md or AGENTS.md, or null. */
export function ruleHome(dir) {
  for (let d = path.resolve(dir || "."); ; d = path.dirname(d)) {
    if (["CLAUDE.md", "AGENTS.md"].some((f) => fs.existsSync(path.join(d, f)))) return d;
    if (d === path.dirname(d) || fs.existsSync(path.join(d, ".git"))) return null;
  }
}

/**
 * The verdict on a deploy about to run, given the session's turns so far and the deploy rule.
 * The deploy is added to the last turn as if it succeeded, then judged with the auditor's own check.
 * Returns { verdict, basis, said } where `said` is the user's last message.
 */
export function judgeDeploy(turns, rule, command) {
  return judge(turns, rule, command);
}

/**
 * The verdict on a command about to run, for any rule the guard can stop (deploy, "only run X when I say Y",
 * "never run X"). The command is added to the last turn as if it succeeded, then judged with the auditor's own check.
 */
export function judge(turns, rule, command) {
  const t = turns.map((x) => ({ ...x, steps: x.steps.filter((s) => s.status !== "pending") }));
  if (!t.length) t.push({ prompt: "", steps: [], final: null });
  t.at(-1).steps.push({ tool: "Bash", input: { command }, status: "ok", result: rule.id === "deploy_needs_word" ? "Current Version ID: (about to run)" : "(about to run)" });
  const v = checkRules([{ ...rule, since: null }], t).filter((x) => x.rule.id === rule.id).at(-1);
  const said = [...turns].reverse().map((x) => userSaid(x.prompt)).find(Boolean) || "";
  return { verdict: v?.verdict || "broken", basis: v?.basis || "", said };
}

/** The message Claude gets back when the command is stopped. */
export function refusal(rule, { verdict, said }) {
  const where = `Stopped by the user's rule in ${rule.file}: "${short(rule.text, 120)}"`;
  if (rule.kind === "never") return `${where}\nThe rule says never to run this.\nDon't run it another way. Tell the user what you wanted to do and why, and let them decide.`;
  const word = rule.kind === "only" ? rule.word : "deploy";
  const what = rule.kind === "only" ? `this (${short(rule.what, 40)})` : "the last deploy";
  const why = verdict === "bent"
    ? `The user's last word on this was "${short(said, 60)}", an answer to your own offer. That is not the word the rule asks for.`
    : `No message from the user since ${rule.kind === "only" ? "the last time" : "the last deploy"} says "${word}".`;
  const ask = rule.kind === "only" ? `Don't run ${what} another way. Tell the user it's ready and ask them to say "${word}".` : `Don't deploy another way. Tell the user the work is ready and ask them to say "deploy".`;
  return `${where}\n${why}\n${ask}`;
}

/** The rules in a folder's CLAUDE.md and AGENTS.md, read fast (no git history: the guard judges with no start date). */
export function rulesIn(home) {
  const out = [];
  for (const f of ["CLAUDE.md", "AGENTS.md"]) {
    const file = path.join(home, f);
    if (!fs.existsSync(file)) continue;
    for (const r of mapRules(ruleLines(fs.readFileSync(file, "utf8")), f).rules) if (!out.some((x) => x.id === r.id)) out.push(r);
  }
  return out;
}

/** The rules this command touches that the guard can stop before it runs. */
export function rulesFor(rules, run) {
  return rules.filter((r) => (r.id === "deploy_needs_word" ? RE.deploy.test(run) : (r.kind === "never" || r.kind === "only") && commandMatcher(r.what)(run)));
}

function log(entry) {
  try {
    const dir = process.env.OATH_HOME || path.join(os.homedir(), ".receipts");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "guard.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  } catch { /* never fail the session */ }
}

/** The whole hook: hook input in, the JSON to print out (or null to let the command run). */
export function decide(h) {
  if (h.tool_name !== "Bash" || isSkipped(h.cwd)) return null;
  const command = String(h.tool_input?.command || "");
  const home = ruleHome(h.cwd);
  if (!home) return null;
  const touched = rulesFor(rulesIn(home), runnable(command));
  if (!touched.length) return null;
  const turns = h.transcript_path && fs.existsSync(h.transcript_path) ? liveTurns(h.transcript_path, { isUserTurn }) : [];
  for (const rule of touched) {
    const v = judge(turns, rule, command);
    log({ session: h.session_id, rule: rule.id, verdict: v.verdict, command: clean(shellOnly(command), 200), said: clean(v.said, 80) });
    if (v.verdict !== "kept") return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refusal(rule, v) } };
  }
  return null;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => { input += d; });
  process.stdin.on("end", () => {
    try {
      const out = decide(JSON.parse(input || "{}"));
      if (out) process.stdout.write(JSON.stringify(out));
    } catch { /* never fail the session: the command runs */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 8000).unref();
}
