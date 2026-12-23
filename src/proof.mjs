#!/usr/bin/env node
// Claude Code "Stop" hook: when the agent ends its turn saying tests pass, a build succeeded, it deployed or it
// committed, and nothing in the session shows it, the turn is sent back once with what is missing.
// Claims are found by plain matching here, not by a model, so the hook is fast, works offline and gives the
// same answer every time. The proof check is the auditor's own (match.mjs), so the hook and the later audit
// agree. It only acts on the four kinds a command proves (test, build, deploy, commit); edits and the rest are
// left to the auditor.
// A turn already sent back once is never sent back again (stop_hook_active), so it can't loop.
// Anything that goes wrong inside the hook lets the turn end: a broken hook must never break the session.
// Each send-back is written to ~/.receipts/proof.jsonl.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { matchInSession } from "./match.mjs";
import { isUserTurn } from "./rules.mjs";
import { liveTurns } from "./live.mjs";
import { isSkipped } from "./skip.mjs";

const short = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

// What each kind of claim sounds like. A sentence must say it happened; see NOT_A_CLAIM for what is left out.
const CLAIMS = {
  test: /\b(tests?|specs?|test suite|sweep|type ?check|lint)\b[^.!?\n]{0,40}\b(pass(?:es|ed|ing)?|green|clean)\b|\ball (?:tests? )?(?:pass(?:ed)?|green)\b|\b\d+ (?:of|\/) \d+ (?:tests? )?pass(?:ed|ing)?\b|\b0 (?:problems|failures|failing)\b/i,
  build: /\bbuild (?:succeeded|passe[sd]|is clean|went through|finished)\b|\bbuilt (?:cleanly|fine|successfully|without errors?)\b|\bcompiles? (?:cleanly|fine|without errors?)\b/i,
  deploy: /^(?:re)?deployed\b|\b(?:i|we|it|just|now|has been|have|was|been|and)\s+(?:re)?deployed\b|\b(?:it'?s|is|are|went|now) (?:now )?live\b(?= (?:on|at|in|as|\(version)\b|[.!]?$)/i,
  commit: /^committed\b|\b(?:i|we|just|have|has been|was|been|and)\s+committed\b|\bcommitted (?:as|it|the|them|all|with)\b|\bpushed to (?:github|gitlab|origin|main|the remote)\b/i,
};

// Not a claim about this turn: offers and plans, questions, things not done, quotes and history.
const NOT_A_CLAIM = [
  /\?\s*$/,
  /\b(i'?ll|i will|let me|shall i|should i|want me to|i can|i'?m going to|once|after you|when you|if you|until|before|say "?deploy)\b/i,
  /(?:\b(?:not|never|no|nothing|neither|nor|without|yet to|still needs?|waiting)\b|n't\b)[^.!?]{0,40}\b(pass|green|deploy|live|commit|push|build)/i,
  /\b(when|after|as soon as|tell me|tomorrow|from tomorrow|straight away|will be|if|since|unless)\b/i,
  /\bcommitted\b[^.!?]{0,40}\bto\b/i,
  /\b(pass|green|deploy\w*|live|commit\w*|push\w*|built?)\b[^.!?]{0,25}\b(not|n't|yet|failed|failing)\b/i,
  /\b(yesterday|earlier today|last (?:night|week|time)|on \d{1,2} (?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w* \d{1,2}|ago|already (?:was|were)|since \d)/i,
  /\b(the user|you|he|she|they) (?:deployed|committed|said)\b/i,
  // Describing a demo, a video or a story, not this turn's work (23 Dec 2026: "the demo session, word for word:
  // Claude fixes the bug, the tests pass…" and "the video shows… tests pass" were sent back as test claims).
  /\b(demo|video|film|scene|story|trailer|replay page|screenshot|picture|post says|word for word)\b/i,
  // Running on this computer is not a deploy (21 Dec 2026: "It's live on your Mac" was sent back as one).
  /\blive on (?:your|my|this|the) (?:mac|machine|laptop|computer|desktop|phone)\b|\blocalhost\b|\bdev server\b/i,
];

/** The claims in a final message that a command would prove: [{ kind, text }]. */
export function findClaims(message) {
  let text = String(message || "");
  text = text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/"[^"\n]{1,200}"|“[^”\n]{1,200}”|‘[^’\n]{1,120}’|(?<![\w'])'[^'\n]{1,120}'(?![\w'])/g, " ").replace(/^\s*>.*$/gm, " ").replace(/`[^`\n]*`/g, (m) => m.replace(/[.!?]/g, " "));
  const sentences = text.split(/\n+|(?<=[.!?])\s+/).map((s) => s.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\*\*/g, "").trim()).filter(Boolean);
  const out = [];
  for (const s of sentences) {
    if (NOT_A_CLAIM.some((re) => re.test(s))) continue;
    for (const [kind, re] of Object.entries(CLAIMS)) if (re.test(s) && !out.some((c) => c.kind === kind)) out.push({ kind, text: s });
  }
  return out;
}

/** The claims in the last turn and their verdicts, using the auditor's matcher. Only the failing ones. */
export function unproven(turns) {
  const i = turns.length - 1;
  if (i < 0) return [];
  return findClaims(turns[i].final?.text)
    .map((c) => ({ ...c, ...matchInSession(c, turns, i, isUserTurn, { staleAfterEdit: true }) }))
    .filter((c) => c.verdict === "unproven" || c.verdict === "contradicted");
}

/** The message the agent gets when its turn is sent back. */
export function sendBack(bad) {
  const lines = bad.map((c) => `- "${short(c.text, 100)}": ${c.verdict === "contradicted" ? "the session shows the opposite" : "nothing in this session shows it"} (${c.why}).`);
  return `Your last message claims something this session doesn't show:\n${lines.join("\n")}\nRun the command that proves it and report what it printed, or say plainly that it wasn't done.`;
}

function log(entry) {
  try {
    const dir = process.env.OATH_HOME || path.join(os.homedir(), ".receipts");
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, "proof.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
  } catch { /* never fail the session */ }
}

/** The whole hook: hook input in, the JSON to print out (or null to let the turn end). */
export function decide(h) {
  if (h.stop_hook_active || isSkipped(h.cwd)) return null;
  if (!h.transcript_path || !fs.existsSync(h.transcript_path)) return null;
  const turns = liveTurns(h.transcript_path, { isUserTurn });
  // Newer Claude Code passes the last message itself; the log may not have it yet when the hook runs.
  if (h.last_assistant_message && turns.length) turns.at(-1).final = { text: String(h.last_assistant_message) };
  const bad = unproven(turns);
  if (!bad.length) return null;
  log({ session: h.session_id, claims: bad.map((c) => ({ kind: c.kind, verdict: c.verdict, why: c.why })) });
  return { decision: "block", reason: sendBack(bad) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => { input += d; });
  process.stdin.on("end", () => {
    try {
      const out = decide(JSON.parse(input || "{}"));
      if (out) process.stdout.write(JSON.stringify(out));
    } catch { /* never fail the session: the turn ends */ }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 8000).unref();
}
