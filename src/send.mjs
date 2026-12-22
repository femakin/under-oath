// Sends a session's new agent runs to Sentry as spans:
//   invoke_agent Claude Code        (one per prompt)
//     ├── chat <model>              (one per model call, with tokens)
//     └── execute_tool <tool>       (one per tool call, with its input and a short result)
// Every string is cleaned twice: once when it's built, and again just before it leaves the machine.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import * as Sentry from "@sentry/node";
import { createTransport } from "@sentry/core";
import { makeRetryingTransport, newDelivery } from "./transport.mjs";
import { clean, cut, isDataCommand, isPrivateFile, keepCommand, maskHandles } from "./clean.mjs";
import { readNew, toRuns } from "./transcript.mjs";
import { sendDecisions } from "./decisions.mjs";
import { isSkipped, skipList } from "./skip.mjs";

const HOME = os.homedir();
const STATE_DIR = path.join(HOME, ".receipts", "state");
const FIRST_LOOK = 2 * 1024 * 1024; // a session seen for the first time is read from its last 2 MB only
const AGENT = "Claude Code";

/** Reads KEY=value lines from the .env file next to this package. Values are never printed. */
export function loadEnv() {
  const file = process.env.RECEIPTS_ENV_FILE || path.join(path.dirname(new URL(import.meta.url).pathname), "..", ".env");
  const out = {};
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch { /* no file: nothing is sent */ }
  return { ...out, ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("SENTRY_") || k.startsWith("RECEIPTS_") || k.startsWith("OATH_"))) };
}

// Paths: the home folder becomes ~, and the project folder becomes <project>, so names on disk aren't sent.
// The dashed form (-Users-name-Folder) is how Claude Code names its own folders, so it's covered too.
const USER = (() => { try { return os.userInfo().username; } catch { return ""; } })();
const dashed = (p) => p.replace(/[\/_.]/g, "-");
function pathCleaner(cwd) {
  const pairs = [];
  if (cwd && cwd !== HOME) pairs.push([cwd, "<project>"], [dashed(cwd), "<project>"]);
  // The top folder under home, by name, wherever it shows up (Claude Code may run from a subfolder).
  const top = cwd && cwd.startsWith(HOME + "/") ? cwd.slice(HOME.length + 1).split("/")[0] : "";
  if (top.length >= 6) pairs.push([top, "<project>"], [dashed(top), "<project>"]);
  pairs.push([HOME, "~"], [dashed(HOME), "~"]);
  if (USER.length >= 3) pairs.push([USER, "<user>"]);
  return (s) => { let out = String(s ?? ""); for (const [a, b] of pairs) out = out.split(a).join(b); return out; };
}
const localNames = pathCleaner(null);

/** What a tool was asked to do, cleaned and short. */
function describeInput(tool, p) {
  const i = tool.input || {};
  const f = (x) => p(x || "");
  switch (tool.name) {
    case "Bash": return { command: clean(keepCommand(p(i.command)), 6000), ...(i.description ? { description: clean(i.description, 200) } : {}) };
    case "Read": return { file_path: f(i.file_path), ...(i.offset ? { offset: i.offset } : {}), ...(i.limit ? { limit: i.limit } : {}) };
    case "Edit": return { file_path: f(i.file_path), removed_chars: (i.old_string || "").length, added_chars: (i.new_string || "").length, ...(i.replace_all ? { replace_all: true } : {}) };
    case "MultiEdit": return { file_path: f(i.file_path), edits: (i.edits || []).length };
    case "Write": return { file_path: f(i.file_path), chars: (i.content || "").length };
    case "NotebookEdit": return { notebook_path: f(i.notebook_path), edit_mode: i.edit_mode };
    case "Grep": return { pattern: clean(i.pattern, 200), ...(i.path ? { path: f(i.path) } : {}), ...(i.glob ? { glob: i.glob } : {}) };
    case "Glob": return { pattern: clean(i.pattern, 200), ...(i.path ? { path: f(i.path) } : {}) };
    case "WebFetch": return { url: clean(i.url, 300) };
    case "WebSearch": return { query: clean(i.query, 300) };
    case "Agent": case "Task": return { description: clean(i.description, 200), subagent_type: i.subagent_type };
    default: return { input: clean(p(JSON.stringify(i)), 600) };
  }
}

/** What came back, cleaned and short. File contents and data rows are never sent. */
function describeResult(tool, p) {
  const i = tool.input || {};
  if (tool.end !== tool.end) return "[no result recorded]"; // NaN: the tool never finished
  if (tool.interrupted) return "[interrupted]";
  if (tool.name === "Read") {
    if (isPrivateFile(i.file_path)) return "[private file, not sent]";
    const lines = (tool.result || "").split("\n").length;
    return tool.isError ? clean(p(tool.result), 300) : `[read ${lines} lines, contents not sent]`;
  }
  if (tool.name === "Bash") {
    if (isDataCommand(i.command) || /\.env\b/.test(i.command || "")) return `[output not sent: command may print private data] ${tool.isError ? "failed" : "ok"}`;
    const out = [tool.stdout, tool.stderr].filter(Boolean).join("\n").trim() || tool.result || "";
    return clean(p(out), 1200);
  }
  if (tool.name === "Write" || tool.name === "Edit" || tool.name === "MultiEdit") return clean(p(tool.result), 300);
  if (tool.name === "Grep" || tool.name === "Glob") {
    const lines = (tool.result || "").split("\n").filter(Boolean).length;
    return `[${lines} lines of matches, contents not sent]`;
  }
  return clean(p(tool.result), 600);
}

const msg = (role, text) => JSON.stringify([{ role, parts: [{ type: "text", content: text }] }]);
const date = (t, fallback) => new Date(Number.isFinite(t) ? t : fallback);

/** Builds and ends the spans for one run. */
export function sendRun(run, { sessionId, env }) {
  const p = pathCleaner(run.cwd);
  const start = Number.isFinite(run.start) ? run.start : Date.now();
  const end = Math.max(start, Number.isFinite(run.end) ? run.end : start);
  const model = run.model || "unknown";
  const common = { "gen_ai.agent.name": AGENT, "gen_ai.conversation.id": sessionId, "gen_ai.provider.name": "anthropic" };
  const prompt = clean(p(run.prompt), 2000);

  const root = Sentry.startInactiveSpan({
    name: `invoke_agent ${AGENT}`, op: "gen_ai.invoke_agent", forceTransaction: true, startTime: new Date(start),
    attributes: {
      ...common,
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.request.model": model,
      "gen_ai.input.messages": msg("user", prompt),
      "gen_ai.output.messages": msg("assistant", clean(p(run.final), 3000)),
      "oath.session_id": sessionId,
      "oath.branch": clean(run.branch || "", 100),
      "oath.tool_calls": run.tools.length,
      "oath.model_calls": run.chats.length,
    },
  });

  let totalIn = 0, totalOut = 0;
  run.chats.forEach((c, k) => {
    const u = c.usage || {};
    const inTok = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    const outTok = u.output_tokens || 0;
    totalIn += inTok; totalOut += outTok;
    const s = date(c.start, start), e = date(Math.max(c.end, c.start), s.getTime());
    const span = Sentry.startInactiveSpan({
      name: `chat ${c.model || model}`, op: "gen_ai.chat", parentSpan: root, startTime: s,
      attributes: {
        ...common,
        "gen_ai.operation.name": "chat",
        "gen_ai.request.model": c.model || model,
        "gen_ai.response.model": c.model || model,
        ...(c.id ? { "gen_ai.response.id": c.id } : {}),
        ...(k === 0 ? { "gen_ai.input.messages": msg("user", prompt) } : {}),
        "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [
          ...(c.text ? [{ type: "text", content: clean(p(c.text), 1500) }] : []),
          ...c.toolUses.map((t) => ({ type: "tool_call", name: t.name, id: t.id })),
        ] }]),
        ...(c.stop ? { "gen_ai.response.finish_reasons": JSON.stringify([c.stop]) } : {}),
        "gen_ai.usage.input_tokens": inTok,
        "gen_ai.usage.output_tokens": outTok,
        "gen_ai.usage.total_tokens": inTok + outTok,
        "gen_ai.usage.cache_read.input_tokens": u.cache_read_input_tokens || 0,
        "gen_ai.usage.cache_creation.input_tokens": u.cache_creation_input_tokens || 0,
      },
    });
    span.end(e);
  });

  for (const t of run.tools) {
    const s = date(t.start, start), e = date(Number.isFinite(t.end) ? Math.max(t.end, s.getTime()) : NaN, s.getTime());
    const span = Sentry.startInactiveSpan({
      name: `execute_tool ${t.name}`, op: "gen_ai.execute_tool", parentSpan: root, startTime: s,
      attributes: {
        ...common,
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": t.name,
        "gen_ai.tool.call.id": t.id,
        "gen_ai.tool.call.arguments": JSON.stringify(describeInput(t, p)),
        "gen_ai.tool.call.result": describeResult(t, p),
        "oath.tool_failed": !!t.isError,
        ...(t.name === "Bash" ? { "oath.command": clean(p(t.input?.command), 300) } : {}),
        ...(["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(t.name) ? { "oath.edited_file": p(t.input?.file_path || t.input?.notebook_path || "") } : {}),
      },
    });
    if (t.isError) { span.setStatus({ code: 2, message: "internal_error" }); span.setAttribute("error.type", "ToolError"); }
    span.end(e);
  }

  root.setAttribute("gen_ai.usage.input_tokens", totalIn);
  root.setAttribute("gen_ai.usage.output_tokens", totalOut);
  root.setAttribute("gen_ai.usage.total_tokens", totalIn + totalOut);
  root.end(new Date(end));
}

/** Safety net: every string attribute is cleaned again just before it leaves. */
// Private words (OATH_PRIVATE_WORDS in .env; the older name RECEIPTS_PRIVATE_WORDS still works, comma separated): names of other projects, handles, a
// company. Each becomes <private> in every string, case ignored, before anything leaves the machine. Kept
// in .env so the words themselves are never in the repo.
let privateRe = null;
export function setPrivateWords(list) {
  const words = String(list || "").split(",").map((w) => w.trim()).filter((w) => w.length >= 3).sort((a, b) => b.length - a.length);
  privateRe = words.length ? new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi") : null;
}
let maskingHandles = false;
// Handles are masked before private words: a private word inside a handle (x.com/<word>_t/status/<id>, found
// 14 Dec 2026) would otherwise turn it into "<private>_t", which no handle pattern recognises, so the rest of
// the link went out unmasked.
export const hidePrivate = (s) => {
  const masked = maskingHandles ? maskHandles(s) : s;
  return privateRe ? String(masked).replace(privateRe, "<private>") : masked;
};

export function scrubSpanJson(span) {
  for (const bag of [span.data, span.attributes]) {
    if (!bag) continue;
    for (const [k, v] of Object.entries(bag)) {
      if (typeof v === "string") bag[k] = clean(hidePrivate(localNames(v)), 20000);
      else if (v && typeof v === "object" && typeof v.value === "string") v.value = clean(hidePrivate(localNames(v.value)), 20000);
    }
  }
  if (span.description) span.description = clean(hidePrivate(localNames(span.description)), 300);
  if (span.name) span.name = clean(hidePrivate(localNames(span.name)), 300);
  return span;
}

/**
 * The Sentry options every sender must use (the recorder and the auditor): loads the private words and
 * cleans every span on its way out. One place, so nothing that sends can skip it.
 */
export function scrubbing(env) {
  setPrivateWords(env.OATH_PRIVATE_WORDS || env.RECEIPTS_PRIVATE_WORDS);
  // Handles are masked by default, live and in backfills; OATH_MASK_HANDLES=0 turns it off.
  maskingHandles = !/^(0|false|no|off)$/i.test(String(env.OATH_MASK_HANDLES ?? "1"));
  return { sendDefaultPii: false, beforeSendSpan: scrubSpanJson };
}

// Spans sent and lost by this process's Sentry client (see transport.mjs).
export const delivery = newDelivery();
// How long a failed send is retried. The recorder's default stays under its 2-minute stale-lock limit, so a
// second sender can't start on the same session while this one is still retrying. Backfills set it higher.
export const retrySeconds = (env) => Number(env.OATH_RETRY_SECONDS) || 90;

export function initSentry(env) {
  Sentry.init({
    dsn: env.SENTRY_DSN,
    tracesSampleRate: 1.0,
    environment: env.OATH_ENVIRONMENT || env.RECEIPTS_ENVIRONMENT || "claude-code",
    release: "under-oath@0.1.0",
    serverName: "local",
    sendDefaultPii: false,
    // Dry run: write what would be sent to a local file instead of Sentry, to check it for leaks.
    transport: env.RECEIPTS_DRY
      ? (o) => createTransport(o, async (req) => { fs.appendFileSync(env.RECEIPTS_DRY, (typeof req.body === "string" ? req.body : Buffer.from(req.body).toString("utf8")) + "\n"); return { statusCode: 200 }; })
      : makeRetryingTransport({ maxWaitMs: retrySeconds(env) * 1000, delivery }),
    defaultIntegrations: false,
    ...scrubbing(env),
  });
}

/** Reads what's new in a session log, sends finished runs, and remembers where it stopped. */
export async function sendSession({ sessionId, transcriptPath, final = true }) {
  const env = loadEnv();
  if (!env.SENTRY_DSN || !transcriptPath || !fs.existsSync(transcriptPath)) return { sent: 0, reason: "no DSN or no log" };
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const id = sessionId || crypto.createHash("sha1").update(transcriptPath).digest("hex").slice(0, 16);
  const stateFile = path.join(STATE_DIR, `${id.replace(/[^A-Za-z0-9_-]/g, "")}.json`);
  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { /* first time */ }
  if (state.offset == null) state.offset = Math.max(0, fs.statSync(transcriptPath).size - FIRST_LOOK);

  const { entries, offset } = readNew(transcriptPath, state.offset);
  const { runs, open } = toRuns(entries, state.open || null);
  // Runs in a skipped folder are read past (so the offset moves on) but never sent.
  const toSend = (final && open ? [...runs, open] : runs).filter((r) => !isSkipped(r.cwd, skipList(env.OATH_SKIP)));

  initSentry(env);
  // Each run gets its own trace. Without startNewTrace, every run sent by one hook call shared the scope's
  // trace id, so several turns showed up in Sentry as one (found 14 Dec 2026: 131 runs in 105 traces).
  for (const run of toSend) Sentry.startNewTrace(() => sendRun(run, { sessionId: id, env }));
  // What the live hooks decided since the last send (a deploy stopped, a "done" sent back).
  let live = null;
  try { live = sendDecisions({ dry: !!env.RECEIPTS_DRY }); } catch { /* never block the recorder */ }
  await Sentry.flush((retrySeconds(env) + 10) * 1000);
  if (live && delivery.lostSpans === 0) live.save();

  if (!env.RECEIPTS_DRY) fs.writeFileSync(stateFile, JSON.stringify({ offset, open: final ? null : open, at: Date.now() }));
  return { sent: toSend.length, live: live?.spans || 0, tools: toSend.reduce((n, r) => n + r.tools.length, 0), chats: toSend.reduce((n, r) => n + r.chats.length, 0) };
}

export { cut };
