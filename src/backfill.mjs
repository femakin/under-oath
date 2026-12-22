#!/usr/bin/env node
// Sends older turns of a session log to Sentry: the same spans and the same cleaning as the live recorder,
// into their own environment (default "history"), with their real times.
//   node src/backfill.mjs --log <session.jsonl> --from 2026-11-16 --to 2026-12-12T13:22:39Z [--dry out.txt]
// --dry writes what would be sent to a local file instead, to scan it first. Nothing is sent in a dry run.
// The log is streamed line by line: a long session's log can pass 500 MB, more than one string can hold.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import * as Sentry from "@sentry/node";
import { loadEnv, initSentry, sendRun } from "./send.mjs";
import { toRuns } from "./transcript.mjs";

const arg = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
const log = arg("--log"), dry = arg("--dry");
const from = Date.parse(arg("--from") || ""), to = Date.parse(arg("--to") || "");
if (!log || !fs.existsSync(log) || Number.isNaN(from) || Number.isNaN(to)) {
  console.error("Use --log <session.jsonl> --from <date> --to <date> [--dry out.txt] [--environment history]");
  process.exit(1);
}

// History is old work full of other people's handles: always masked (the owner, 14 Dec 2026).
const env = { ...loadEnv(), OATH_ENVIRONMENT: arg("--environment") || "history", OATH_MASK_HANDLES: "1", OATH_RETRY_SECONDS: process.env.OATH_RETRY_SECONDS || "900", ...(dry ? { RECEIPTS_DRY: dry } : {}) };
if (!dry && !env.SENTRY_DSN) { console.error("No SENTRY_DSN"); process.exit(1); }
// The dry-run transport appends, so start from an empty file: found 14 Dec 2026, a second dry run into the
// same file was scanned together with the first one's output, from before a fix.
if (dry) fs.writeFileSync(dry, "", { mode: 0o600 });
const sessionId = path.basename(log, ".jsonl");
initSentry(env);

// Entries are turned into turns in batches (toRuns carries an unfinished turn over), so memory stays small.
let open = null, batch = [], sent = 0, tools = 0, chats = 0, first = null, last = null;
async function sendDone(runs) {
  for (const run of runs) {
    if (!(run.start >= from && run.start < to)) continue;
    Sentry.startNewTrace(() => sendRun(run, { sessionId, env }));
    sent++; tools += run.tools.length; chats += run.chats.length;
    first ??= run.start; last = run.start;
    if (sent % 25 === 0) await Sentry.flush(15000);
  }
}
async function flushBatch() {
  const r = toRuns(batch, open);
  batch = []; open = r.open;
  await sendDone(r.runs);
}

const lines = readline.createInterface({ input: fs.createReadStream(log, { encoding: "utf8" }), crlfDelay: Infinity });
const startAt = from - 6 * 3600e3; // a turn's prompt can come a while before its steps
for await (const line of lines) {
  const m = line.match(/"timestamp":"([^"]+)"/); // cheap filter before parsing a line that can be megabytes long
  if (!m) continue;
  const t = Date.parse(m[1]);
  if (t < startAt) continue;
  if (t >= to + 6 * 3600e3) break;
  try { batch.push(JSON.parse(line)); } catch { continue; }
  if (batch.length >= 5000) await flushBatch();
}
await flushBatch();
if (open) await sendDone([open]);
await Sentry.flush(30000);

const day = (t) => new Date(t).toISOString().slice(0, 16);
console.log(`${dry ? "DRY RUN, nothing sent: " : ""}${sent} turns, ${chats} model calls, ${tools} tool calls from ${sessionId.slice(0, 8)}`
  + (sent ? ` (${day(first)} → ${day(last)} UTC) to environment "${env.OATH_ENVIRONMENT}"` : ""));
