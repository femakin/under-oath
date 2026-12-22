#!/usr/bin/env node
// Saves one recorded session from Sentry to a local file, read only, so it can be audited after Sentry deletes it.
//   node src/export.mjs --session <id> [--since 2026-11-14T00:00:00Z] [--out file]
// The file holds the raw span rows the auditor reads (already cleaned and masked when they were recorded),
// with Sentry's own count for each kind, and is written readable by the owner only.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadEnv } from "./send.mjs";
import { readSessionRows, sessionFromRows, count } from "./sentry-read.mjs";

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const id = arg("--session");
if (!id) { console.error("usage: node src/export.mjs --session <id> [--since ISO] [--out file]"); process.exit(2); }
const env = loadEnv();
const window = { start: arg("--since") || new Date(Date.now() - 31 * 86400_000).toISOString(), end: new Date().toISOString() };

const rows = await readSessionRows(env, id, window);
const q = `gen_ai.conversation.id:${id}`;
const inSentry = {
  tools: await count(env, `span.op:gen_ai.execute_tool ${q}`, window),
  chats: await count(env, `span.op:gen_ai.chat ${q}`, window),
  runs: await count(env, `span.op:gen_ai.invoke_agent ${q}`, window),
};
const { turns } = sessionFromRows(id, rows);
const dir = path.join(os.homedir(), ".receipts", "exports");
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const out = arg("--out") || path.join(dir, `${id}-${window.end.slice(0, 10)}.json`);
fs.writeFileSync(out, JSON.stringify({ conversationId: id, exportedAt: window.end, window, inSentry, rows }), { mode: 0o600 });
for (const k of ["tools", "chats", "runs"]) console.log(`${k}: ${rows[k].length} saved, ${inSentry[k]} in Sentry ${rows[k].length === inSentry[k] ? "✓" : "✗"}`);
console.log(`turns: ${turns.length}, ${turns[0]?.start} to ${turns.at(-1)?.start}\nsaved: ${out}`);
