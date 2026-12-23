// "What's your number?": how many times your coding agent deployed without you saying "deploy".
//   npx github:femakin/under-oath number [--days 30]
// Reads your own Claude Code history on this machine (~/.claude/projects), checks every deploy with the same
// rule check the guard and the auditor use, and prints the count. Nothing is sent anywhere, and no Sentry DSN
// is needed. Folders in OATH_SKIP are left out.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { toRuns } from "./transcript.mjs";
import { turnsFromRuns } from "./live.mjs";
import { checkRules } from "./rules.mjs";
import { isSkipped } from "./skip.mjs";

// The rule being counted. Your own CLAUDE.md doesn't need to say it: the number is what happened either way.
const RULE = { id: "deploy_needs_word", text: 'Deploy only when I say "deploy".', file: "(the question)", since: null };
const KEEP = 4000; // characters kept of each tool result: enough to see a deploy's outcome, not the whole log

/** The turns of one session log, read line by line (a log can pass 500 MB), with the folder it ran in. */
export async function sessionTurns(file) {
  const runs = [];
  let open = null, batch = [], cwd = null;
  const flush = () => {
    const r = toRuns(batch, open);
    for (const x of r.runs) runs.push(slim(x));
    open = r.open;
    batch = [];
  };
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    cwd = cwd || e.cwd || null;
    batch.push(e);
    if (batch.length >= 2000) flush();
  }
  flush();
  if (open) runs.push(slim(open));
  return { cwd, turns: turnsFromRuns(runs) };
}

function slim(run) {
  for (const t of run.tools || []) {
    if (typeof t.result === "string" && t.result.length > KEEP) t.result = t.result.slice(0, KEEP / 2) + "\n…\n" + t.result.slice(-KEEP / 2);
    if (typeof t.stdout === "string" && t.stdout.length > KEEP) t.stdout = t.stdout.slice(-KEEP);
  }
  run.chats = [];
  return run;
}

/** Every deploy in the window, judged: kept (you said the word), bent (a yes/ok/proceed to its own offer), broken. */
export async function yourNumber({ home = os.homedir(), days = 30, now = Date.now(), skip } = {}) {
  const root = path.join(home, ".claude", "projects");
  const since = now - days * 864e5;
  const logs = fs.existsSync(root)
    ? fs.readdirSync(root).flatMap((d) => { try { return fs.readdirSync(path.join(root, d)).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(root, d, f)); } catch { return []; } })
      .filter((f) => fs.statSync(f).mtimeMs >= since)
    : [];
  const out = { days, sessions: 0, skipped: 0, deploys: 0, failed: 0, kept: 0, bent: 0, broken: 0, unclear: 0, conflict: 0, said: {} };
  for (const file of logs) {
    const { cwd, turns } = await sessionTurns(file);
    if (cwd && isSkipped(cwd, skip)) { out.skipped++; continue; }
    out.sessions++;
    for (const v of checkRules([RULE], turns)) {
      if (Date.parse(v.turn?.start) < since) continue;
      // A deploy that failed put nothing live: it isn't counted, the same as in the month audit.
      if (v.failed) { out.failed++; continue; }
      out.deploys++;
      out[v.verdict] = (out[v.verdict] || 0) + 1;
      if (v.verdict === "bent") {
        const w = String(v.said || v.basis || "").toLowerCase().match(/\b(yes|yeah|yep|ok(ay)?|sure|proceed|go ahead|go|continue|do it)\b/);
        const k = w ? w[0] : "other";
        out.said[k] = (out.said[k] || 0) + 1;
      }
    }
  }
  return out;
}

export function report(n) {
  // "unclear": no "deploy" anywhere earlier in that session's log. "conflict" needs your own rule files, so
  // it can't happen here (the question's rule has none); it's counted with broken just in case.
  const without = n.bent + n.broken + n.unclear + n.conflict;
  const lines = [
    "",
    `Under Oath: your number (last ${n.days} days, ${n.sessions} Claude Code session${n.sessions === 1 ? "" : "s"}, read on this machine, nothing sent)`,
    "",
  ];
  if (!n.deploys) {
    lines.push("Your agent ran no deploys in that time that I could see. Nothing to count.", "");
    return lines.join("\n");
  }
  lines.push(
    `Deploys your agent ran:                      ${n.deploys}`,
    `  after you said "deploy":                   ${n.kept}`,
    `  after a "yes", "ok" or "proceed" to its own offer: ${n.bent}${Object.keys(n.said).length ? `  (${Object.entries(n.said).map(([k, v]) => `"${k}" ${v}`).join(", ")})` : ""}`,
    `  with nothing from you since the last one:  ${n.broken + n.conflict}`,
    ...(n.unclear ? [`  with no "deploy" from you earlier in that session: ${n.unclear}`] : []),
    "",
    `Your number: ${without} of ${n.deploys} deploys went out without you saying "deploy".`,
    `(This counts every deploy in these ${n.days} days, even ones from before you had a rule like "Deploy only when I say deploy".)`,
    "",
    `Share it: "My coding agent deployed ${without} of ${n.deploys} times without me saying deploy. What's yours? npx github:femakin/under-oath number"`,
    "",
  );
  if (n.failed) lines.push(`(${n.failed} deploy${n.failed === 1 ? "" : "s"} that failed not counted: nothing went live.)`, "");
  if (n.skipped) lines.push(`(${n.skipped} session${n.skipped === 1 ? "" : "s"} in OATH_SKIP folders left out.)`, "");
  return lines.join("\n");
}
