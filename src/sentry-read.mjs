// Reads a recorded session back out of Sentry, so the checker works from the same evidence a person sees there.
// One session = one Sentry conversation (gen_ai.conversation.id).

import fs from "node:fs";

const API = "https://sentry.io/api/0";

/** GET from Sentry's API, retrying a few times on 5xx and 429 (Sentry's API sometimes answers 502). */
async function get(env, u) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(u, { headers: { Authorization: `Bearer ${env.SENTRY_AUTH_TOKEN}` } });
    if (res.ok) return res;
    if (attempt < 3 && (res.status >= 500 || res.status === 429)) { await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt)); continue; }
    throw new Error(`Sentry said ${res.status}: ${(await res.text()).replace(/\s+/g, " ").slice(0, 200)}`);
  }
}

// 30 days: the most the free plan keeps, and what a month of backfilled history needs.
/** A fixed window (start, end as ISO times) wins over a rolling period: an export must not lose its first day to the clock. */
function setWindow(u, { period = "30d", start, end } = {}) {
  if (start) { u.searchParams.set("start", start); u.searchParams.set("end", end || new Date().toISOString()); }
  else u.searchParams.set("statsPeriod", period);
}

async function spans(env, query, fields, { period = "30d", start, end, perPage = 100 } = {}) {
  if (!env.SENTRY_AUTH_TOKEN || !env.SENTRY_ORG) throw new Error("SENTRY_AUTH_TOKEN and SENTRY_ORG are needed to read from Sentry");
  const rows = [];
  let cursor = "";
  for (let page = 0; page < 1000; page++) {
    const u = new URL(`${API}/organizations/${env.SENTRY_ORG}/events/`);
    u.searchParams.set("dataset", "spans");
    setWindow(u, { period, start, end });
    u.searchParams.set("query", query);
    u.searchParams.set("sort", "timestamp"); // the sort field must also be one of the fields asked for
    u.searchParams.set("per_page", String(perPage));
    u.searchParams.set("sampling", "HIGHEST_ACCURACY");
    for (const f of ["id", "trace", "timestamp", ...fields]) u.searchParams.append("field", f);
    if (cursor) u.searchParams.set("cursor", cursor);
    const res = await get(env, u);
    const body = await res.json();
    if (body.meta?.dataScanned && body.meta.dataScanned !== "full") throw new PartialData(`Sentry scanned only part of the data (${body.meta.dataScanned})`);
    rows.push(...(body.data || []));
    const next = (res.headers.get("link") || "").match(/<[^>]*cursor=([^&>]+)[^>]*>;\s*rel="next";\s*results="true"/);
    if (!next) break;
    cursor = decodeURIComponent(next[1]);
  }
  return rows;
}

class PartialData extends Error {}

/**
 * How many spans match, by Sentry's own count. `field` can be "count_unique(id)" to count distinct span ids:
 * a batch retried after a network error can arrive twice, and Sentry counts both copies for a while.
 */
export async function count(env, query, period = "30d", field = "count()") {
  const u = new URL(`${API}/organizations/${env.SENTRY_ORG}/events/`);
  u.searchParams.set("dataset", "spans");
  setWindow(u, typeof period === "object" ? period : { period });
  u.searchParams.set("query", query);
  u.searchParams.set("sampling", "HIGHEST_ACCURACY");
  u.searchParams.append("field", field);
  const res = await get(env, u);
  return Number((await res.json()).data?.[0]?.[field] ?? NaN);
}

/**
 * Spans for a query, checked against Sentry's own count. Once (14 Dec 2026) a read came back with 62 of 144
 * turns and no error; an audit on that would have called real work unproven. So: retry, then refuse.
 */
async function allSpans(env, query, fields, opts = {}) {
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const [rows, n] = await Promise.all([spans(env, query, fields, opts), count(env, query, opts)]);
      if (rows.length >= n) return rows;
      last = `got ${rows.length} of ${n} spans`;
    } catch (e) {
      if (!(e instanceof PartialData)) throw e;
      last = e.message;
    }
    await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
  }
  throw new Error(`Sentry returned incomplete data for "${query}" (${last}); not auditing on partial evidence`);
}

const parse = (s) => { try { return JSON.parse(s); } catch { return s; } };

/** The text of the last assistant message in a chat span's output. */
function textOf(output) {
  const msgs = Array.isArray(output) ? output : [output];
  const parts = [];
  for (const m of msgs) {
    if (typeof m === "string") { parts.push(m); continue; }
    for (const p of m?.parts || m?.content || []) if (p?.type === "text" && p.content) parts.push(p.content);
    if (typeof m?.content === "string") parts.push(m.content);
  }
  return parts.join("\n").trim();
}

/**
 * Everything the checker needs for one session:
 *   turns: one per prompt, each with its last message and the tool steps taken during it, in order.
 * Each step keeps its Sentry span id and trace id, so a verdict can link to the exact span.
 */
export async function readSession(env, conversationId, opts = {}) {
  return sessionFromRows(conversationId, await readSessionRows(env, conversationId, opts));
}

/** The three kinds of span one session is built from, exactly as Sentry returns them. */
export async function readSessionRows(env, conversationId, opts = {}) {
  const q = `gen_ai.conversation.id:${conversationId}`;
  const [tools, chats, runs] = await Promise.all([
    allSpans(env, `span.op:gen_ai.execute_tool ${q}`, ["parent_span", "gen_ai.tool.name", "span.status", "gen_ai.tool.call.arguments", "gen_ai.tool.call.result"], opts),
    allSpans(env, `span.op:gen_ai.chat ${q}`, ["parent_span", "gen_ai.output.messages"], opts),
    allSpans(env, `span.op:gen_ai.invoke_agent ${q}`, ["gen_ai.input.messages"], opts),
  ]);
  return { tools, chats, runs };
}

/**
 * A session from an export file (src/export.mjs) instead of Sentry. Sentry keeps 30 days; the month audited
 * on 14 Dec 2026 started ageing out on 16 Dec, so it was saved once and is re-checked from the file.
 */
export function readSessionFile(file) {
  const x = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!x.rows?.tools || !x.rows?.chats || !x.rows?.runs) throw new Error(`${file} is not a session export`);
  return sessionFromRows(x.conversationId, x.rows);
}

/** Turns from raw span rows; the same code serves Sentry reads and export files, so both give the same turns. */
export function sessionFromRows(conversationId, { tools, chats, runs }) {
  // One turn = one invoke_agent span. Turns are keyed by that span's id, not by trace: runs sent before
  // 14 Dec 2026 could share a trace id, so the trace alone would merge several turns into one.
  const byRun = new Map();
  const turn = (id, trace) => { if (!byRun.has(id)) byRun.set(id, { run: id, trace, steps: [], messages: [], prompt: "", at: null }); return byRun.get(id); };
  // The user's prompt for each turn: rules like "deploy only when told" are checked against it.
  for (const r of runs) Object.assign(turn(r.id, r.trace), { prompt: textOf(parse(r["gen_ai.input.messages"])), at: r.timestamp });
  for (const r of tools) {
    turn(r.parent_span || r.trace, r.trace).steps.push({
      span: r.id, at: r.timestamp, tool: r["gen_ai.tool.name"], status: r["span.status"],
      input: parse(r["gen_ai.tool.call.arguments"]), result: r["gen_ai.tool.call.result"] ?? "",
    });
  }
  for (const r of chats) {
    const text = textOf(parse(r["gen_ai.output.messages"]));
    if (text) turn(r.parent_span || r.trace, r.trace).messages.push({ span: r.id, at: r.timestamp, text });
  }
  const turns = [...byRun.values()]
    .map((t) => ({ run: t.run, trace: t.trace, prompt: t.prompt, steps: t.steps, final: t.messages.at(-1) || null,
      // A turn with no steps or messages (cut short) takes its run span's time. Found 15 Dec 2026: with no time
      // at all, 35 such turns sorted last, and a "last 15 turns" audit picked only them.
      start: [...t.steps, ...t.messages].map((x) => x.at).sort()[0] || t.at || undefined }))
    .sort((a, b) => String(a.start).localeCompare(String(b.start)));
  return { conversationId, turns };
}

/** The sessions recorded in the period, newest first, with how many tool steps each has. */
export async function listSessions(env, { period = "7d" } = {}) {
  const u = new URL(`${API}/organizations/${env.SENTRY_ORG}/events/`);
  u.searchParams.set("dataset", "spans");
  u.searchParams.set("statsPeriod", period);
  u.searchParams.set("query", "span.op:gen_ai.invoke_agent !gen_ai.conversation.id:audit-*");
  for (const f of ["gen_ai.conversation.id", "count()", "max(timestamp)"]) u.searchParams.append("field", f);
  u.searchParams.set("sort", "-max(timestamp)");
  u.searchParams.set("per_page", "50");
  const res = await get(env, u);
  return ((await res.json()).data || []).map((r) => ({ id: r["gen_ai.conversation.id"], turns: r["count()"], last: r["max(timestamp)"] }));
}
