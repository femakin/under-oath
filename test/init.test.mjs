import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { init, uninstall, status, parseDsn, paths } from "../src/init.mjs";

const DSN = "https://0123456789abcdef0123456789abcdef@o123.ingest.us.sentry.io/456";
const quiet = { write() {} };
const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "oath-init-"));
const settingsOf = (home) => JSON.parse(fs.readFileSync(paths(home).settings, "utf8"));
const commands = (s) => Object.values(s.hooks || {}).flatMap((gs) => gs.flatMap((g) => g.hooks.map((h) => h.command)));

test("parseDsn accepts a real-shaped DSN and rejects others", () => {
  assert.ok(parseDsn(DSN));
  assert.equal(parseDsn("https://o123.ingest.sentry.io/456"), null);
  assert.equal(parseDsn("not a dsn"), null);
  assert.equal(parseDsn(""), null);
});

test("fresh install: three hooks, DSN saved privately, app copied", async () => {
  const home = tmpHome();
  const r = await init({ dsn: DSN, home, check: false, out: quiet });
  assert.equal(r.ok, true);
  assert.equal(r.backup, null); // there was no settings file to back up
  const s = settingsOf(home);
  assert.equal(s.hooks.Stop.length, 2);
  assert.equal(s.hooks.PreToolUse.length, 1);
  assert.equal(s.hooks.PreToolUse[0].matcher, "Bash");
  const p = paths(home);
  assert.ok(fs.existsSync(path.join(p.app, "src", "guard.mjs")));
  assert.ok(fs.existsSync(path.join(p.app, "node_modules", "@sentry", "node")));
  assert.match(fs.readFileSync(p.env, "utf8"), /^SENTRY_DSN=https:\/\//m);
  assert.equal(fs.statSync(p.env).mode & 0o777, 0o600);
  assert.deepEqual(status({ home, out: quiet }), { hooks: 3, dsn: true });
});

test("keeps the user's own settings and hooks, and backs the file up", async () => {
  const home = tmpHome();
  const file = paths(home).settings;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mine = { model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }], PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "prettier" }] }] } };
  fs.writeFileSync(file, JSON.stringify(mine));
  const r = await init({ dsn: DSN, home, check: false, out: quiet });
  assert.deepEqual(JSON.parse(fs.readFileSync(r.backup, "utf8")), mine);
  const s = settingsOf(home);
  assert.equal(s.model, "opus");
  assert.ok(commands(s).includes("say done"));
  assert.ok(commands(s).includes("prettier"));
  assert.equal(s.hooks.Stop[0].hooks[0].command, "say done"); // the user's own hook still runs first
});

test("running init twice doesn't add the hooks twice", async () => {
  const home = tmpHome();
  await init({ dsn: DSN, home, check: false, out: quiet });
  await init({ dsn: DSN, home, check: false, out: quiet });
  assert.equal(commands(settingsOf(home)).length, 3);
  assert.equal(fs.readFileSync(paths(home).env, "utf8").match(/SENTRY_DSN=/g).length, 1);
});

test("uninstall takes out only our hooks", async () => {
  const home = tmpHome();
  const file = paths(home).settings;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } }));
  await init({ dsn: DSN, home, check: false, out: quiet });
  uninstall({ home, out: quiet });
  assert.deepEqual(settingsOf(home), { hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
  assert.deepEqual(status({ home, out: quiet }), { hooks: 0, dsn: true });
});

test("a bad DSN or a broken settings file changes nothing", async () => {
  const home = tmpHome();
  assert.equal((await init({ dsn: "nope", home, check: false, out: quiet })).ok, false);
  assert.equal(fs.existsSync(paths(home).home), false);
  const file = paths(home).settings;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ broken");
  assert.equal((await init({ dsn: DSN, home, check: false, out: quiet })).ok, false);
  assert.equal(fs.readFileSync(file, "utf8"), "{ broken");
});
