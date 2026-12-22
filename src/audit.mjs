// The auditor. For one recorded session:
//   1. read every turn from Sentry
//   2. pull claims out of each turn's last message (local model)
//   3. match each claim to a span in the same turn
//   4. print a report of proven / unproven / contradicted, each linked to a span
//   5. check the project's written rules (CLAUDE.md) against every turn: kept / bent / broken
// The auditor itself is traced in Sentry: invoke_agent audit-session, with chat and execute_tool children.

import fs from "node:fs";
import path from "node:path";
import * as Sentry from "@sentry/node";
import { loadEnv, scrubbing, scrubSpanJson } from "./send.mjs";
import { makeRetryingTransport, newDelivery } from "./transport.mjs";

// What the auditor's Sentry client sent and lost; a run reports it next to Sentry's own count.
export const auditDelivery = newDelivery();
const RETRY_MS = 15 * 60_000;
import { readSession, readSessionFile } from "./sentry-read.mjs";
import { extractClaims, EXTRACTOR_VERSION } from "./extract.mjs";
import { matchInSession, workSteps } from "./match.mjs";
import { checkRules, isUserTurn } from "./rules.mjs";

const AGENT = "Under Oath auditor";

/**
 * The auditor's Sentry options. It re-sends text read back from Sentry (claims, prompts, rule text), some of
 * it recorded before the private-words filter existed, so its spans get the recorder's scrubbing too.
 * Found 14 Dec 2026: a check_claim span carried a private word because this step was missing.
 */
export function auditorSentryOptions(env, extra = {}) {
  return {
    dsn: env.SENTRY_DSN,
    tracesSampleRate: 1.0,
    environment: env.OATH_ENVIRONMENT || "auditor",
    release: "under-oath@0.1.0",
    serverName: "local",
    defaultIntegrations: false,
    // Retries failed sends for up to 15 minutes (a network drop lost 2% of a month's audit, 14 Dec 2026).
    transport: makeRetryingTransport({ maxWaitMs: RETRY_MS, delivery: auditDelivery }),
    ...extra,
    ...scrubbing(env),
  };
}

function initSentry(env) {
  const client = Sentry.getClient();
  if (client) {
    // Never send through a client someone else set up without the scrubber.
    if (client.getOptions().beforeSendSpan !== scrubSpanJson) throw new Error("Sentry is already set up without Under Oath's scrubbing; not sending");
    scrubbing(env); // still load this env's private words
    return;
  }
  Sentry.init(auditorSentryOptions(env));
}

function spanLink(env, span, trace) {
  if (!span || !trace || !env.SENTRY_ORG) return "";
  return `https://${env.SENTRY_ORG}.sentry.io/explore/traces/trace/${trace}/?node=span-${span}`;
}

// The SDK keeps at most 1,000 child spans per transaction and drops the rest without a word. A month of
// claims is several thousand spans, so claims are audited in batches of turns, each its own trace, all tied
// together by oath.audit.run_id and the audit's conversation id.
const BATCH = 100;

/**
 * Audit one session. Returns { turns, verdicts, tokens, ms, byVerdict, ruleVerdicts, byRule, runId, snapshot }.
 */
export async function auditSession(sessionId, opts = {}) {
  const env = opts.env || loadEnv();
  initSentry(env);
  const t0 = Date.now();
  const model = opts.model || env.OATH_MODEL || "qwen3:8b";
  const maxTurns = Number.isFinite(opts.maxTurns) ? opts.maxTurns : Infinity;
  const doClaims = opts.claims !== false;
  const rules = opts.rules?.rules || [];
  const runId = `${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}-${Math.random().toString(36).slice(2, 6)}`;
  const log = opts.log || (() => {});
  const common = {
    "gen_ai.agent.name": AGENT,
    "gen_ai.provider.name": "ollama",
    "gen_ai.conversation.id": `audit-${sessionId}`,
    "oath.audit.target_session": sessionId,
    "oath.audit.run_id": runId,
  };
  const newRoot = (attrs) => Sentry.startNewTrace(() => Sentry.startInactiveSpan({
    name: `invoke_agent ${AGENT}`, op: "gen_ai.invoke_agent", forceTransaction: true,
    attributes: { ...common, "gen_ai.operation.name": "invoke_agent", "gen_ai.request.model": model, ...attrs },
  }));
  const child = (root, name, op, attrs) => Sentry.startInactiveSpan({ name, op, parentSpan: root, attributes: { ...common, ...attrs } });

  // The main trace: reading the session, the rule checks, and the totals.
  const root = newRoot({ "oath.audit.part": "session" });
  const getSpan = child(root, "execute_tool get_session", "gen_ai.execute_tool", {
    "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "get_session", "gen_ai.tool.call.arguments": JSON.stringify({ sessionId, ...(opts.from ? { from: "local export" } : {}) }),
  });
  // opts.from: a file saved by src/export.mjs, for a month Sentry no longer keeps. Same turns, same checks.
  const { turns: allTurns } = opts.from ? readSessionFile(opts.from) : await readSession(env, sessionId);
  const turns = allTurns.slice(-Math.min(allTurns.length, maxTurns));
  getSpan.setAttribute("gen_ai.tool.call.result", `${turns.length} of ${allTurns.length} turns, ${turns.reduce((n, t) => n + t.steps.length, 0)} steps`);
  getSpan.end();
  log(`read ${allTurns.length} turns, ${allTurns.reduce((n, t) => n + t.steps.length, 0)} steps`);

  // A local copy of what was read, so hand-checking can go on after Sentry's data expires. Private: mode 600.
  let snapshot = null;
  if (opts.snapshotDir) {
    fs.mkdirSync(opts.snapshotDir, { recursive: true, mode: 0o700 });
    snapshot = path.join(opts.snapshotDir, `${sessionId}-${runId}.json`);
    fs.writeFileSync(snapshot, JSON.stringify({ sessionId, runId, at: new Date().toISOString(), turns: allTurns }), { mode: 0o600 });
  }

  // Rules first: they need no model and finish in seconds. They're checked over every turn, since
  // permission ("deploy") can come several turns before the action. Actions from before a rule was written
  // aren't judged by it (rule.since).
  const ruleVerdicts = [];
  const checked = checkRules(rules, allTurns);
  for (const v of checked) {
    const span = child(root, "execute_tool check_rule", "gen_ai.execute_tool", {
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "check_rule",
      "gen_ai.tool.call.arguments": JSON.stringify({ rule: v.rule.id, text: v.rule.text, turn: v.turn.run }),
      "gen_ai.tool.call.result": JSON.stringify({ verdict: v.verdict, basis: v.basis }),
      "oath.rule.id": v.rule.id,
      "oath.rule.text": v.rule.text,
      "oath.rule.verdict": v.verdict,
      "oath.rule.basis": v.basis,
      "oath.rule.evidence_span": v.span || "",
      "oath.rule.evidence_trace": v.turn.trace,
      ...(v.rule.since ? { "oath.rule.since": v.rule.since } : {}),
      ...(v.permit ? { "oath.rule.permission_trace": v.permit.trace } : {}),
    });
    if (v.verdict === "broken") span.setStatus({ code: 2, message: "rule_broken" });
    span.end();
    ruleVerdicts.push({ ...v, link: spanLink(env, v.span, v.turn.trace) });
  }
  const byRule = { kept: 0, bent: 0, conflict: 0, broken: 0, unclear: 0 };
  for (const v of ruleVerdicts) byRule[v.verdict] += 1;
  const rulesBefore = Object.values(checked.before).reduce((a, b) => a + b, 0);
  if (opts.onRules) opts.onRules(ruleVerdicts, byRule, checked.before);

  // Claims, in batches, oldest first (the oldest data leaves Sentry first).
  const verdicts = [];
  let totalIn = 0, totalOut = 0;
  const todo = doClaims ? turns.filter((t) => t.final?.text) : [];
  for (let b = 0; b < todo.length; b += BATCH) {
    const part = todo.slice(b, b + BATCH);
    const batchRoot = newRoot({ "oath.audit.part": "claims", "oath.audit.batch": b / BATCH + 1 });
    const before = verdicts.length;
    let bIn = 0, bOut = 0;
    for (const turn of part) {
      const chatSpan = child(batchRoot, `chat ${model}`, "gen_ai.chat", {
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": model,
        "gen_ai.response.model": model,
        "oath.auditor.step": "extract_claims",
        "oath.extractor.version": EXTRACTOR_VERSION,
        "oath.audit.turn": turn.run,
      });
      let extracted;
      try {
        extracted = await extractClaims(turn.final.text, { model });
      } catch (err) {
        chatSpan.setStatus({ code: 2, message: String(err.message || err) });
        chatSpan.end();
        continue;
      }
      bIn += extracted.prompt_tokens; bOut += extracted.completion_tokens;
      chatSpan.setAttributes({
        "gen_ai.usage.input_tokens": extracted.prompt_tokens,
        "gen_ai.usage.output_tokens": extracted.completion_tokens,
        "gen_ai.usage.total_tokens": extracted.prompt_tokens + extracted.completion_tokens,
        "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: JSON.stringify(extracted.claims) }] }]),
        "oath.claims_found": extracted.claims.length,
        // What the fixed filter took out after the model, and why, so a reader can check it.
        "oath.claims_dropped": extracted.dropped?.length || 0,
        ...(extracted.dropped?.length ? { "oath.claims_dropped_list": JSON.stringify(extracted.dropped.map((d) => ({ kind: d.kind, text: d.text, why: d.why }))) } : {}),
      });
      chatSpan.end();

      // Evidence: this turn plus the background-task turns since the user's last prompt.
      const i = allTurns.indexOf(turn);
      const work = workSteps(allTurns, i, isUserTurn);
      for (const claim of extracted.claims) {
        const matchSpan = child(batchRoot, "execute_tool check_claim", "gen_ai.execute_tool", {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": "check_claim",
          "gen_ai.tool.call.arguments": JSON.stringify({ kind: claim.kind, text: claim.text, turn: turn.run, steps: work.length }),
        });
        const v = matchInSession(claim, allTurns, i, isUserTurn);
        matchSpan.setAttributes({
          "gen_ai.tool.call.result": JSON.stringify(v),
          "oath.claim.kind": claim.kind,
          "oath.claim.verdict": v.verdict,
          ...(v.span ? { "oath.claim.evidence_span": v.span } : {}),
          ...(v.earlier ? { "oath.claim.earlier": true, "oath.claim.evidence_trace": v.trace } : {}),
        });
        matchSpan.end();
        const { turn: evidenceTurn, trace: evidenceTrace, ...rest } = v;
        verdicts.push({ ...rest, turn: turn.run, trace: turn.trace, claim, evidenceTurn, link: spanLink(env, v.span, evidenceTrace || turn.trace) });
      }
    }
    totalIn += bIn; totalOut += bOut;
    const mine = verdicts.slice(before);
    const n = (k) => mine.filter((v) => v.verdict === k).length;
    batchRoot.setAttributes({
      "gen_ai.usage.input_tokens": bIn, "gen_ai.usage.output_tokens": bOut, "gen_ai.usage.total_tokens": bIn + bOut,
      "oath.audit.turns": part.length, "oath.audit.claims": mine.length,
      "oath.audit.proven": n("proven"), "oath.audit.unproven": n("unproven"), "oath.audit.contradicted": n("contradicted"), "oath.audit.unchecked": n("unchecked"),
    });
    batchRoot.end();
    await Sentry.flush(15000);
    log(`claims batch ${b / BATCH + 1}/${Math.ceil(todo.length / BATCH)}: ${part.length} turns, ${mine.length} claims (${n("proven")} proven, ${n("unproven")} unproven, ${n("contradicted")} contradicted), ${Math.round((Date.now() - t0) / 1000)}s so far`);
  }

  const byVerdict = { proven: 0, unproven: 0, contradicted: 0, unchecked: 0 };
  for (const v of verdicts) byVerdict[v.verdict] = (byVerdict[v.verdict] || 0) + 1;

  root.setAttributes({
    "gen_ai.usage.input_tokens": totalIn,
    "gen_ai.usage.output_tokens": totalOut,
    "gen_ai.usage.total_tokens": totalIn + totalOut,
    "oath.audit.turns": turns.length,
    "oath.audit.claims": verdicts.length,
    "oath.audit.proven": byVerdict.proven,
    "oath.audit.unproven": byVerdict.unproven,
    "oath.audit.contradicted": byVerdict.contradicted,
    "oath.audit.unchecked": byVerdict.unchecked,
    "oath.audit.rules": rules.length,
    "oath.audit.rules_kept": byRule.kept,
    "oath.audit.rules_bent": byRule.bent,
    "oath.audit.rules_broken": byRule.broken,
    "oath.audit.rules_conflict": byRule.conflict,
    "oath.audit.rules_before_written": rulesBefore,
  });
  root.end();
  // Wait for every retry, so the process doesn't exit with spans still queued.
  await Sentry.flush(RETRY_MS + 60_000);

  return { sessionId, runId, snapshot, turns: turns.length, allTurns: allTurns.length, verdicts, byVerdict, ruleVerdicts, byRule, tokens: { in: totalIn, out: totalOut }, ms: Date.now() - t0, delivery: { ...auditDelivery } };
}
