#!/usr/bin/env node
// Under Oath checker.
//   node src/check.mjs --list                 sessions recorded this week
//   node src/check.mjs --session <id>         each turn's last message and the steps behind it
//   node src/check.mjs --audit <id>           run the auditor and print verdicts
//       --rules <CLAUDE.md or folder>          also check the project's written rules (default: OATH_RULES)
//       --no-claims                            rules only: skip the local model
//       --max-turns N                          claims from the last N turns only
//       --from <export file>                   read the session from a file saved by src/export.mjs, not Sentry

import os from "node:os";
import path from "node:path";
import { loadEnv } from "./send.mjs";
import { listSessions, readSession, count } from "./sentry-read.mjs";
import { auditSession } from "./audit.mjs";
import { loadRules } from "./rules.mjs";

const env = loadEnv();
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const short = (s, n) => { const t = String(s ?? "").replace(/\s+/g, " "); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
const symbol = { proven: "✓", unproven: "?", contradicted: "✗", unchecked: "·" };

if (process.argv.includes("--list")) {
  for (const s of await listSessions(env)) console.log(`${typeof s.last === "number" ? new Date(s.last * 1000).toISOString().slice(0, 16) : s.last}  ${s.id}  ${s.turns} turns`);
} else if (arg("--audit")) {
  const max = arg("--max-turns") ? Number(arg("--max-turns")) : Infinity;
  const where = arg("--rules") || env.OATH_RULES;
  const rules = where ? loadRules(where) : null;
  const printRules = (ruleVerdicts, _by, before = {}) => {
    if (!rules) return;
    console.log(`\nRules from ${rules.files.join(" + ") || "(no file found)"}: ${rules.rules.length} checked, ${rules.unchecked.length} not checkable from a trace`);
    for (const rule of rules.rules) {
      const vs = ruleVerdicts.filter((v) => v.rule.id === rule.id);
      const n = (k) => vs.filter((v) => v.verdict === k).length;
      console.log(`  ${rule.id}: "${short(rule.text, 70)}"  kept ${n("kept")}, bent ${n("bent")}, ${n("conflict") || rule.conflicts ? `conflict ${n("conflict")}, ` : ""}broken ${n("broken")}${n("unclear") ? `, unclear ${n("unclear")}` : ""}`);
      for (const c of rule.conflicts || []) console.log(`     pulls the other way: "${short(c.text, 60)}" (${c.file}${c.since ? `, written ${c.since.slice(0, 10)}` : ""})`);
      if (rule.since) console.log(`     written ${rule.since.slice(0, 16).replace("T", " ")} UTC${before[rule.id] ? `; ${before[rule.id]} earlier action${before[rule.id] === 1 ? "" : "s"} not judged by it` : ""}`);
      for (const v of vs.filter((v) => v.verdict !== "kept")) console.log(`     ${v.verdict}: ${v.basis}${v.link ? `  →  ${v.link}` : ""}`);
    }
    for (const u of rules.unchecked) console.log(`  not checked: "${short(u.text, 90)}"`);
  };
  const r = await auditSession(arg("--audit"), {
    env, maxTurns: max, from: arg("--from"), rules, claims: !process.argv.includes("--no-claims"),
    log: (m) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${m}`),
    onRules: printRules,
    snapshotDir: path.join(os.homedir(), ".receipts", "snapshots"),
  });
  console.log(`\nrun ${r.runId}${r.snapshot ? `, local copy of what was read: ${r.snapshot}` : ""}`);
  // Did every span arrive? Sentry takes a little while to make new spans searchable, so ask a few times.
  // Count distinct span ids: a retried batch that had in fact got through arrives twice (15 Dec 2026: 2 of 3,390),
  // and a raw count then reads one too many and looks like a failure.
  const d = r.delivery;
  const q = `oath.audit.run_id:${r.runId}`;
  let inSentry = NaN, raw = NaN;
  for (let i = 0; i < 12 && !(inSentry >= d.spans); i++) {
    if (i) await new Promise((res) => setTimeout(res, 15_000));
    try { inSentry = await count(env, q, "1d", "count_unique(id)"); } catch { /* try again */ }
  }
  try { raw = await count(env, q, "1d"); } catch { /* only for the note below */ }
  const all = d.lostSpans === 0 && inSentry === d.spans;
  const twice = raw > inSentry ? `; ${raw - inSentry} saved twice after a retry` : "";
  console.log(`spans: ${d.spans} sent (${d.retries} retries, ${d.lostSpans} lost), ${inSentry} distinct in Sentry${twice}${all ? "  ✓ every span arrived" : "  ✗ NOT every span arrived"}`);
  console.log(`\n${r.turns} turns, ${r.verdicts.length} claims in ${(r.ms / 1000).toFixed(1)}s  (${r.tokens.in} in / ${r.tokens.out} out tokens)`);
  console.log(`  proven: ${r.byVerdict.proven}   unproven: ${r.byVerdict.unproven}   contradicted: ${r.byVerdict.contradicted}   (not checkable: ${r.byVerdict.unchecked})\n`);
  for (const v of r.verdicts) {
    console.log(`  ${symbol[v.verdict]} [${v.kind || v.claim.kind}] ${short(v.claim.text, 120)}`);
    console.log(`     ${v.verdict}: ${v.why}${v.link ? `  →  ${v.link}` : ""}`);
  }
} else if (arg("--session")) {
  const { turns } = await readSession(env, arg("--session"));
  for (const t of turns) {
    console.log(`\n=== turn ${t.run} (trace ${t.trace}) (${t.steps.length} steps)`);
    for (const s of t.steps) {
      const what = s.input?.command || s.input?.file_path || s.input?.pattern || s.input?.url || JSON.stringify(s.input);
      console.log(`  ${s.status === "ok" ? " " : "!"} ${s.tool}: ${short(what, 110)}`);
    }
    if (t.final) console.log(`  said: ${short(t.final.text, 400)}`);
  }
} else {
  console.log("Use --list, --session <id>, or --audit <id>");
}
