// Reads the new part of a Claude Code session log and turns it into agent runs:
// one run per user prompt, with its model calls and tool calls, each with real start and end times.
// Only the bytes added since the last read are parsed, because a long session's log can pass 500 MB.

import fs from "node:fs";

/** Reads complete lines from `offset` to the end of the file. Returns the entries and the new offset. */
export function readNew(file, offset = 0) {
  const size = fs.statSync(file).size;
  if (size <= offset) return { entries: [], offset: size < offset ? 0 : offset };
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    const text = buf.toString("utf8");
    const lastNl = text.lastIndexOf("\n");
    if (lastNl < 0) return { entries: [], offset };
    const entries = [];
    for (const line of text.slice(0, lastNl).split("\n")) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch { /* a broken line is skipped */ }
    }
    return { entries, offset: offset + Buffer.byteLength(text.slice(0, lastNl + 1)) };
  } finally {
    fs.closeSync(fd);
  }
}

const ms = (t) => (t ? Date.parse(t) : NaN);
const textOf = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";

export const CONTINUED = /^[\s\S]{0,600}?This session is being continued from a previous conversation/i;

/** A real prompt typed by the person, not a tool result, a reminder or a command echo. */
function isPrompt(e) {
  if (e.type !== "user" || e.isSidechain || e.isMeta) return false;
  // A compaction summary isn't the person speaking: the work after it is the same turn. Found live 21 Dec 2026:
  // Claude Code now puts a notice before "This session is being continued", so a session that had run its type
  // check just before compacting was sent back for "no type check since the last prompt".
  if (e.isCompactSummary) return false;
  const c = e.message?.content;
  if (Array.isArray(c) && c.some((b) => b?.type === "tool_result")) return false;
  const t = textOf(c).trim();
  return !!t && !/^<(command-|local-command|system-reminder)/.test(t) && !CONTINUED.test(t);
}

/**
 * Groups entries into runs. Each run:
 * { prompt, start, end, model, final, chats: [{ id, model, start, end, usage, text, toolUses }], tools: [{ id, name, input, start, end, result, isError, stdout, stderr }] }
 * `open` is a run carried over from the last read that hadn't finished.
 */
export function toRuns(entries, open = null) {
  const runs = [];
  let run = open;
  let lastTime = run ? run.end : NaN;
  const chatsById = new Map((run?.chats || []).map((c) => [c.id, c]));
  const toolsById = new Map((run?.tools || []).map((t) => [t.id, t]));

  for (const e of entries) {
    if (e.isSidechain) continue;
    const t = ms(e.timestamp);
    if (isPrompt(e)) {
      if (run) runs.push(run);
      run = { prompt: textOf(e.message.content), start: t, end: t, model: null, final: "", chats: [], tools: [], cwd: e.cwd, branch: e.gitBranch };
      chatsById.clear(); toolsById.clear();
      lastTime = t;
      continue;
    }
    if (!run) continue;

    if (e.type === "assistant" && e.message) {
      const m = e.message;
      let chat = chatsById.get(m.id);
      if (!chat) {
        chat = { id: m.id, model: m.model, start: lastTime, end: t, usage: m.usage || null, text: "", toolUses: [], stop: m.stop_reason };
        chatsById.set(m.id, chat);
        run.chats.push(chat);
      }
      if (!Number.isNaN(t)) chat.end = t;
      if (m.usage) chat.usage = m.usage;
      if (m.stop_reason) chat.stop = m.stop_reason;
      run.model = m.model || run.model;
      for (const b of m.content || []) {
        if (b.type === "text" && b.text) { chat.text += (chat.text ? "\n" : "") + b.text; run.final = b.text; }
        if (b.type === "tool_use") {
          chat.toolUses.push({ id: b.id, name: b.name });
          const tool = { id: b.id, name: b.name, input: b.input, start: Number.isNaN(t) ? chat.end : t, end: NaN, result: null, isError: false };
          toolsById.set(b.id, tool);
          run.tools.push(tool);
        }
      }
      if (!Number.isNaN(t)) { lastTime = t; run.end = Math.max(run.end, t); }
      continue;
    }

    if (e.type === "user" && Array.isArray(e.message?.content)) {
      for (const b of e.message.content) {
        if (b?.type !== "tool_result") continue;
        const tool = toolsById.get(b.tool_use_id);
        if (!tool) continue;
        tool.end = t;
        tool.isError = !!b.is_error;
        tool.result = textOf(b.content) || (typeof b.content === "string" ? b.content : "");
        const u = e.toolUseResult;
        if (u && typeof u === "object") {
          if (typeof u.stdout === "string") tool.stdout = u.stdout;
          if (typeof u.stderr === "string") tool.stderr = u.stderr;
          if (u.interrupted) tool.interrupted = true;
        }
      }
      if (!Number.isNaN(t)) { lastTime = t; run.end = Math.max(run.end, t); }
    }
  }
  return { runs, open: run };
}
