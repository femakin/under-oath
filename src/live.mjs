// Reads the live session log for the in-session hooks (guard.mjs, proof.mjs): the turns of the session so far,
// in the same shape the auditor gets from Sentry, so the same checks give the same answers live and later.
// A long session's log can pass 500 MB, so only its tail is read; if the tail holds no prompt from the user,
// more is read.

import fs from "node:fs";
import { readNew, toRuns } from "./transcript.mjs";

const textOf = (content) =>
  typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "";

/** Turns from runs: { prompt, steps: [{ tool, input, status, result }], final: { text }, start }. */
export function turnsFromRuns(runs) {
  return runs.map((r) => ({
    prompt: r.prompt,
    start: Number.isNaN(r.start) ? undefined : new Date(r.start).toISOString(),
    steps: r.tools.map((t) => ({
      tool: t.name, input: t.input || {},
      // A tool with no result yet (the one a PreToolUse hook is deciding about) has no status.
      status: t.result == null ? "pending" : t.isError ? "error" : "ok",
      result: String(t.result ?? t.stdout ?? ""),
    })),
    final: r.final ? { text: r.final } : null,
  }));
}

/** The session's turns, oldest first, from at least the last `wantPrompts` prompts the user typed. */
export function liveTurns(file, { tail = 8 << 20, wantPrompts = 1, isUserTurn = () => true } = {}) {
  const size = fs.statSync(file).size;
  for (let start = Math.max(0, size - tail); ; start = Math.max(0, start - tail * 4)) {
    // Start on a line boundary: readNew reads complete lines from the offset, so skip the partial first one.
    let offset = start;
    if (start > 0) {
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(Math.min(1 << 20, size - start));
        fs.readSync(fd, buf, 0, buf.length, start);
        const nl = buf.indexOf(10);
        offset = nl < 0 ? size : start + nl + 1;
      } finally { fs.closeSync(fd); }
    }
    const { entries } = readNew(file, offset);
    const { runs, open } = toRuns(entries);
    const turns = turnsFromRuns(open ? [...runs, open] : runs);
    if (start === 0 || turns.filter(isUserTurn).length >= wantPrompts) return turns;
  }
}

export { textOf };
