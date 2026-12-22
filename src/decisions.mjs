// Sends what the live hooks decided (guard.mjs, proof.mjs) to Sentry, in the same span shape the auditor uses:
//   execute_tool check_rule   oath.rule.id, oath.rule.verdict, oath.rule.basis   (a deploy stopped or let through)
//   execute_tool check_claim  oath.claim.kind, oath.claim.verdict, oath.claim.why (a "done" sent back)
// plus oath.source = "live hook" (a plain string: Sentry finds a true/false attribute only as tags[oath.live,boolean]) and the session's gen_ai.conversation.id, so they sit next to the turn in Sentry and the
// same alert and dashboard count live and audited verdicts together.
// The hooks only write a line to ~/.receipts/*.jsonl (they must stay fast); this runs from the recorder in the
// background after each turn and sends the lines it hasn't sent yet.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Sentry from "@sentry/node";
import { clean } from "./clean.mjs";

const DIR = process.env.OATH_HOME || path.join(os.homedir(), ".receipts");
const STATE = path.join(DIR, "state", "decisions.json");
const FILES = ["guard.jsonl", "proof.jsonl"];

/** New decision lines since the last send, and the offsets to save once they're sent. */
export function newDecisions(dir = DIR, state = {}) {
  const out = [], next = { ...state };
  for (const f of FILES) {
    const file = path.join(dir, f);
    if (!fs.existsSync(file)) continue;
    const size = fs.statSync(file).size;
    let from = state[f] || 0;
    if (from > size) from = 0; // the file was replaced
    if (from === size) continue;
    const buf = Buffer.alloc(size - from);
    const fd = fs.openSync(file, "r");
    try { fs.readSync(fd, buf, 0, buf.length, from); } finally { fs.closeSync(fd); }
    const text = buf.toString("utf8");
    const end = text.lastIndexOf("\n") + 1; // only whole lines
    for (const line of text.slice(0, end).split("\n")) {
      if (!line.trim()) continue;
      try { out.push({ kind: f.startsWith("guard") ? "rule" : "claim", ...JSON.parse(line) }); } catch { /* skip */ }
    }
    next[f] = from + Buffer.byteLength(text.slice(0, end));
  }
  return { decisions: out, next };
}

/** The spans for one decision (one per claim for a send-back). */
export function spansFor(d) {
  const common = { "gen_ai.agent.name": "Claude Code", "gen_ai.conversation.id": d.session || "", "gen_ai.operation.name": "execute_tool", "oath.source": "live hook" };
  if (d.kind === "rule") {
    const stopped = d.verdict !== "kept";
    return [{
      name: "execute_tool check_rule", stopped,
      attributes: {
        ...common, "gen_ai.tool.name": "check_rule",
        "gen_ai.tool.call.arguments": JSON.stringify({ rule: d.rule, command: clean(d.command, 200) }),
        "gen_ai.tool.call.result": JSON.stringify({ verdict: d.verdict, action: stopped ? "stopped" : "allowed" }),
        "oath.rule.id": d.rule, "oath.rule.verdict": d.verdict, "oath.rule.action": stopped ? "stopped" : "allowed",
        "oath.rule.basis": clean(stopped ? `stopped before it ran; the user's last word was "${d.said}"` : `told "${d.said}"`, 200),
        "oath.command": clean(d.command, 200),
      },
    }];
  }
  return (d.claims || []).map((c) => ({
    name: "execute_tool check_claim", stopped: true,
    attributes: {
      ...common, "gen_ai.tool.name": "check_claim",
      "gen_ai.tool.call.arguments": JSON.stringify({ kind: c.kind }),
      "gen_ai.tool.call.result": JSON.stringify({ verdict: c.verdict, action: "sent back" }),
      "oath.claim.kind": c.kind, "oath.claim.verdict": c.verdict, "oath.claim.why": clean(c.why, 200), "oath.claim.action": "sent back",
    },
  }));
}

/** Sends the new decisions. Call after Sentry is set up (initSentry); flushing is the caller's job. */
export function sendDecisions({ dir = DIR, stateFile = STATE, dry = false } = {}) {
  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { /* first time */ }
  const { decisions, next } = newDecisions(dir, state);
  let spans = 0;
  for (const d of decisions) {
    const at = new Date(Date.parse(d.at) || Date.now());
    for (const s of spansFor(d)) {
      Sentry.startNewTrace(() => {
        const span = Sentry.startInactiveSpan({ name: s.name, op: "gen_ai.execute_tool", forceTransaction: true, startTime: at, attributes: s.attributes });
        if (s.stopped) span.setStatus({ code: 2, message: s.name.endsWith("rule") ? "rule_stopped" : "claim_sent_back" });
        span.end(at);
      });
      spans++;
    }
  }
  return { decisions: decisions.length, spans, save: () => { if (!dry) { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(next)); } } };
}
