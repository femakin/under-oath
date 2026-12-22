// The leak scan must catch each kind of leak on its own, and pass a clean file.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oath-scan-"));
const envFile = path.join(dir, "env");
fs.writeFileSync(envFile, "OATH_PRIVATE_WORDS=zebrafish\n");
const scan = (text) => {
  const f = path.join(dir, `dry-${Math.random().toString(16).slice(2)}.txt`);
  fs.writeFileSync(f, [JSON.stringify({ dsn: "https://pub@o1.ingest.sentry.io/1", sent_at: "x" }), JSON.stringify({ contexts: { trace: {} }, spans: [{ data: { v: text } }] })].join("\n"));
  const r = spawnSync(process.execPath, ["src/leak-scan.mjs", f], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(OATH|RECEIPTS)_/.test(k))), RECEIPTS_ENV_FILE: envFile }, encoding: "utf8" });
  return r.status;
};

test("a clean file passes, and the DSN in the envelope header is not counted as an email", () => {
  assert.equal(scan("ran npm test: 12 passed, [email] and [key] removed"), 0);
});

test("each kind of leak fails the scan on its own", () => {
  assert.equal(scan("at Zebrafish today"), 2);
  assert.equal(scan("mail " + "sam" + "@" + "example.org"), 2);
  assert.equal(scan("call " + "+234 803 123 4567"), 2);
  assert.equal(scan("call " + "0803" + "1234567"), 2);
  assert.equal(scan("key " + "sk-" + "proj-" + "A1b2C3d4E5f6G7h8I9j0K1"), 2);
  assert.equal(scan("auth " + "gh" + "p_" + "a".repeat(36)), 2);
});

test("with no private-word list, the scan refuses to call the file clean", () => {
  const f = path.join(dir, "dry-empty.txt");
  fs.writeFileSync(f, JSON.stringify({ contexts: { trace: {} }, spans: [] }));
  fs.writeFileSync(path.join(dir, "env-empty"), "");
  const r = spawnSync(process.execPath, ["src/leak-scan.mjs", f], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(OATH|RECEIPTS)_/.test(k))), RECEIPTS_ENV_FILE: path.join(dir, "env-empty") }, encoding: "utf8" });
  assert.equal(r.status, 3);
});

test("--handles makes handles a pass/fail check", () => {
  const f = path.join(dir, "dry-handles.txt");
  const run = (text) => {
    fs.writeFileSync(f, JSON.stringify({ contexts: { trace: {} }, spans: [{ data: { v: text } }] }));
    return spawnSync(process.execPath, ["src/leak-scan.mjs", f, "--handles"], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(OATH|RECEIPTS)_/.test(k))), RECEIPTS_ENV_FILE: envFile }, encoding: "utf8" }).status;
  };
  assert.equal(run("thanks @somebody"), 2);
  assert.equal(run("see x.com/somebody/status/1"), 2);
  assert.equal(run("thanks @<handle>, npm i @sentry/node, x.com/<handle>/status/1"), 0);
});

test("random SDK ids and masked LinkedIn links are not flagged", () => {
  const f = path.join(dir, "dry-ids.txt");
  fs.writeFileSync(f, JSON.stringify({ version: 2, items: [{ span_id: "a0803123456789b0", trace_id: "0803123456789abc0803123456789abc", attributes: { v: { value: "see ng.linkedin.com/in/<handle>/", type: "string" } } }] }));
  const r = spawnSync(process.execPath, ["src/leak-scan.mjs", f, "--handles"], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(OATH|RECEIPTS)_/.test(k))), RECEIPTS_ENV_FILE: envFile }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout);
});

test("--handles fails on a tweet id, a dev.to user path or a GitHub owner, and passes them masked", () => {
  const run = (text) => {
    const f = path.join(dir, `dry-${Math.random().toString(16).slice(2)}.txt`);
    fs.writeFileSync(f, [JSON.stringify({ dsn: "https://pub@o1.ingest.sentry.io/1", sent_at: "x" }), JSON.stringify({ contexts: { trace: {} }, spans: [{ data: { v: text } }] })].join("\n"));
    return spawnSync(process.execPath, ["src/leak-scan.mjs", f, "--handles"], { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(OATH|RECEIPTS)_/.test(k))), RECEIPTS_ENV_FILE: envFile }, encoding: "utf8" }).status;
  };
  for (const t of ["x.com/i/status/12345678901", "read dev.to/somebody/a-post", "cloned github.com/somebody/app"]) assert.equal(run(t), 2, t);
  assert.equal(run("x.com/i/status/<id> dev.to/<handle>/a-post github.com/<handle>/app"), 0);
});

test("an 'sk-' inside a web address slug is not a key; one standing alone is", () => {
  assert.equal(scan("dev.to/<handle>/dont-ask-the-model-twice-1a2b3c4d5e6f7g8h"), 0);
  assert.equal(scan("OPENAI " + "sk-" + "abcdefghijklmnopqrstuvwx12"), 2);
});
