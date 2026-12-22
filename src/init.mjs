#!/usr/bin/env node
// `under-oath init`: one command to put Claude Code under oath.
// 1. asks for (or takes --dsn) your Sentry DSN and checks Sentry accepts it;
// 2. copies this tool to ~/.under-oath/app so the hooks keep working after npx's cache is cleared;
// 3. writes the DSN to ~/.under-oath/app/.env (private to you, mode 600);
// 4. backs up ~/.claude/settings.json, then adds three hooks: the recorder (Stop), the proof check (Stop)
//    and the deploy guard (PreToolUse on Bash). Running it again replaces them; nothing else in the file changes.
// `under-oath uninstall` takes the three hooks out again. `under-oath status` shows what is installed.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const HOOKS = [
  { event: "Stop", file: "hook.mjs", what: "recorder: sends each session to Sentry, cleaned first" },
  { event: "Stop", file: "proof.mjs", what: "proof check: sends a turn back once when \"done\" has nothing behind it" },
  { event: "PreToolUse", matcher: "Bash", file: "guard.mjs", what: "deploy guard: stops a deploy you didn't ask for with the word \"deploy\"" },
];

export const paths = (home = os.homedir()) => ({
  home: path.join(home, ".under-oath"),
  app: path.join(home, ".under-oath", "app"),
  env: path.join(home, ".under-oath", "app", ".env"),
  settings: path.join(home, ".claude", "settings.json"),
});

/** A Sentry DSN looks like https://<key>@<host>/<project id>. Returns its parts or null. */
export function parseDsn(dsn) {
  const m = /^https:\/\/([0-9a-f]{16,64})@([a-z0-9.-]+\.[a-z]{2,})\/(\d+)$/i.exec(String(dsn || "").trim());
  return m ? { key: m[1], host: m[2], project: m[3] } : null;
}

/** Sends one small "installed" event, so the user sees Sentry accept it. Returns true on HTTP 200. */
export async function checkDsn(dsn) {
  const d = parseDsn(dsn);
  if (!d) return false;
  const id = crypto.randomUUID().replace(/-/g, "");
  const now = new Date().toISOString();
  const body = [
    JSON.stringify({ event_id: id, sent_at: now }),
    JSON.stringify({ type: "event" }),
    JSON.stringify({ event_id: id, timestamp: now, level: "info", platform: "node", message: "Under Oath installed" }),
  ].join("\n");
  try {
    const r = await fetch(`https://${d.host}/api/${d.project}/envelope/`, {
      method: "POST",
      headers: { "Content-Type": "application/x-sentry-envelope", "X-Sentry-Auth": `Sentry sentry_version=7, sentry_key=${d.key}, sentry_client=under-oath-init/0.1` },
      body,
      signal: AbortSignal.timeout(15000),
    });
    return r.ok;
  } catch {
    return false;
  }
}

const ours = (h, app) => typeof h?.command === "string" && HOOKS.some((x) => h.command.includes(path.join(app, "src", x.file)));

/** Returns settings with our hooks removed (and empty groups dropped). Other hooks are left as they were. */
export function withoutOurs(settings, app) {
  const s = structuredClone(settings || {});
  if (!s.hooks) return s;
  for (const event of Object.keys(s.hooks)) {
    s.hooks[event] = (s.hooks[event] || [])
      .map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !ours(h, app)) }))
      .filter((g) => g.hooks.length);
    if (!s.hooks[event].length) delete s.hooks[event];
  }
  if (!Object.keys(s.hooks).length) delete s.hooks;
  return s;
}

/** Returns settings with our three hooks added once, after any the user already has. */
export function withOurs(settings, app, node = process.execPath) {
  const s = withoutOurs(settings, app);
  s.hooks = s.hooks || {};
  for (const x of HOOKS) {
    const group = { ...(x.matcher ? { matcher: x.matcher } : {}), hooks: [{ type: "command", command: `"${node}" "${path.join(app, "src", x.file)}"`, timeout: 10 }] };
    (s.hooks[x.event] = s.hooks[x.event] || []).push(group);
  }
  return s;
}

function readSettings(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  if (!text.trim()) return {};
  return JSON.parse(text); // a broken settings file stops the install rather than being overwritten
}

function backup(file, home) {
  if (!fs.existsSync(file)) return null;
  const to = path.join(home, `settings.backup-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  fs.copyFileSync(file, to);
  return to;
}

function writeEnv(file, dsn) {
  let lines = [];
  try { lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l && !/^SENTRY_DSN=/.test(l)); } catch { /* new */ }
  fs.writeFileSync(file, [`SENTRY_DSN=${dsn}`, ...lines].join("\n") + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

// Copies the tool, then makes sure its one library (@sentry/node) loads from inside the copy. Run through npx,
// the library sits next to the package rather than inside it (found 21 Dec 2026: the recorder failed with
// "Cannot find package '@sentry/node'"), so then it is installed into the copy with npm.
function copyApp(app) {
  if (path.resolve(pkgDir) !== path.resolve(app)) {
    fs.mkdirSync(app, { recursive: true });
    const names = ["package.json", "src", "README.md", "LICENSE"];
    if (fs.existsSync(path.join(pkgDir, "node_modules", "@sentry", "node"))) names.push("node_modules");
    for (const name of names) {
      const from = path.join(pkgDir, name);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(app, name), { recursive: true, force: true, dereference: true });
    }
  }
  if (!loads(app)) {
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npm, ["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: app, stdio: "ignore", timeout: 180000 });
  }
  return loads(app);
}

const loads = (app) => {
  try {
    execFileSync(process.execPath, ["--input-type=module", "-e", "await import('@sentry/node')"], { cwd: app, stdio: "ignore", timeout: 30000 });
    return true;
  } catch {
    return false;
  }
};

async function askDsn(out) {
  if (!process.stdin.isTTY) return "";
  const rl = readline.createInterface({ input: process.stdin, output: out });
  out.write("Your Sentry DSN (Sentry → Settings → Projects → your project → Client Keys).\n");
  const a = await rl.question("DSN: ");
  rl.close();
  return a.trim();
}

export async function init({ dsn, home = os.homedir(), check = true, out = process.stdout } = {}) {
  const p = paths(home);
  const started = Date.now();
  dsn = dsn || process.env.SENTRY_DSN || (await askDsn(out));
  if (!parseDsn(dsn)) {
    out.write("That isn't a Sentry DSN. It looks like https://<key>@o123.ingest.us.sentry.io/456. Nothing was changed.\n");
    return { ok: false, reason: "bad dsn" };
  }
  if (check && !(await checkDsn(dsn))) {
    out.write("Sentry didn't accept that DSN (or couldn't be reached). Nothing was changed.\n");
    return { ok: false, reason: "dsn not accepted" };
  }
  let settings;
  try { settings = readSettings(p.settings); } catch {
    out.write(`${p.settings} isn't valid JSON, so it was left alone. Fix it and run init again.\n`);
    return { ok: false, reason: "settings not json" };
  }
  fs.mkdirSync(p.home, { recursive: true });
  if (!copyApp(p.app)) {
    out.write(`Couldn't install the Sentry library into ${p.app} (is npm on your PATH, and are you online?). Your Claude Code settings weren't changed.\n`);
    return { ok: false, reason: "library missing" };
  }
  writeEnv(p.env, dsn);
  const saved = backup(p.settings, p.home);
  fs.mkdirSync(path.dirname(p.settings), { recursive: true });
  fs.writeFileSync(p.settings, JSON.stringify(withOurs(settings, p.app), null, 2) + "\n");
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  out.write(
    [
      `Under Oath is on (${secs}s).`,
      ...HOOKS.map((x) => `  ✓ ${x.what}`),
      check ? "  ✓ Sentry accepted a test event: look for \"Under Oath installed\" in your project's Issues." : "",
      saved ? `Your old Claude Code settings are saved at ${saved}.` : "",
      "Start a new Claude Code session; its traces show up in Sentry → Insights → AI Agents.",
      `Undo: node "${path.join(p.app, "src", "init.mjs")}" uninstall`,
      "",
    ].filter((l) => l !== "").join("\n") + "\n",
  );
  return { ok: true, backup: saved, seconds: Number(secs) };
}

export function uninstall({ home = os.homedir(), out = process.stdout } = {}) {
  const p = paths(home);
  let settings;
  try { settings = readSettings(p.settings); } catch {
    out.write(`${p.settings} isn't valid JSON, so it was left alone.\n`);
    return { ok: false };
  }
  const saved = backup(p.settings, p.home);
  fs.writeFileSync(p.settings, JSON.stringify(withoutOurs(settings, p.app), null, 2) + "\n");
  out.write(`Under Oath's hooks are off. Everything else in your settings is unchanged${saved ? ` (backup: ${saved})` : ""}. Your Sentry data stays in Sentry; delete ${p.home} to remove the rest.\n`);
  return { ok: true };
}

export function status({ home = os.homedir(), out = process.stdout } = {}) {
  const p = paths(home);
  let settings = {};
  try { settings = readSettings(p.settings); } catch { /* shown as off */ }
  const all = Object.values(settings.hooks || {}).flatMap((gs) => gs.flatMap((g) => g.hooks || []));
  const on = HOOKS.map((x) => [x, all.some((h) => typeof h.command === "string" && h.command.includes(path.join(p.app, "src", x.file)))]);
  const dsn = fs.existsSync(p.env) && /^SENTRY_DSN=\S+/m.test(fs.readFileSync(p.env, "utf8"));
  out.write([...on.map(([x, y]) => `${y ? "✓" : "✗"} ${x.what}`), `${dsn ? "✓" : "✗"} Sentry DSN saved`, ""].join("\n"));
  return { hooks: on.filter(([, y]) => y).length, dsn };
}

const isMain = () => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (process.argv[1] && isMain()) {
  const [cmd = "init", ...rest] = process.argv.slice(2);
  const flag = (n) => { const i = rest.indexOf(n); return i >= 0 ? rest[i + 1] : undefined; };
  const run = { init: () => init({ dsn: flag("--dsn"), check: !rest.includes("--no-check") }), uninstall, status,
    // "What's your number?" (22 Dec 2026): reads your own history on this machine, needs no DSN, sends nothing.
    number: async () => { const { yourNumber, report } = await import("./number.mjs"); process.stdout.write(report(await yourNumber({ days: Number(flag("--days")) || 30 }))); } }[cmd];
  if (!run) { process.stdout.write("Usage: under-oath [init [--dsn <dsn>] | status | uninstall | number [--days 30]]\n"); process.exit(1); }
  const r = await run();
  process.exitCode = r && r.ok === false ? 1 : 0;
}
