// Fake secrets only. They are built from pieces so the file itself never holds a key-shaped string.
import test from "node:test";
import assert from "node:assert/strict";
import { clean, isPrivateFile, isDataCommand } from "../src/clean.mjs";

const r = (n, set = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789") => Array.from({ length: n }, (_, i) => set[(i * 7 + 3) % set.length]).join("");
const FAKES = {
  openai: "sk-" + "proj-" + r(40),
  anthropic: "sk-" + "ant-" + r(40),
  stripeLive: "sk_" + "live_" + r(24),
  github: "gh" + "p_" + r(36),
  githubPat: "github" + "_pat_" + r(40),
  aws: "AK" + "IA" + "ABCDEFGHIJKLMNOP",
  google: "AI" + "za" + r(35),
  resend: "re" + "_" + r(30),
  sentryToken: "sntry" + "u_" + r(64),
  slack: "xo" + "xb-" + r(30),
  jwt: "ey" + "J" + r(20) + "." + "ey" + "J" + r(30) + "." + r(30),
  hex: "a1b2c3d4e5f6".repeat(5),
  random: r(48) + "9Zq",
};

test("removes every known key shape", () => {
  for (const [name, key] of Object.entries(FAKES)) {
    const out = clean(`here it is: ${key} ok`);
    assert.ok(!out.includes(key), `${name} got through: ${out}`);
  }
});

test("removes NAME=value secrets and JSON secrets", () => {
  const env = `OPENAI_API_KEY=${r(30)}\nBETTER_AUTH_SECRET="${r(20)}"\nDATABASE_URL=postgres://admin:${r(12)}@db.host/x\nSENTRY_DSN=https://${r(32)}@o1.ingest.sentry.io/2`;
  const out = clean(env);
  assert.ok(!out.includes(r(30)) && !out.includes(r(20)) && !out.includes(r(12)) && !out.includes(r(32)), out);
  const json = clean(`{"apiKey": "${r(24)}", "password": "hunter2hunter2", "name": "ok"}`);
  assert.ok(!json.includes(r(24)) && !json.includes("hunter2"), json);
  assert.ok(json.includes('"name": "ok"'));
});

test("removes auth headers and secrets in web addresses", () => {
  const out = clean(`curl -H "Authorization: Bearer ${r(40)}" "https://api.x.com/v1?token=${r(20)}&page=2"`);
  assert.ok(!out.includes(r(40)) && !out.includes(r(20)), out);
  assert.ok(out.includes("page=2"));
});

test("removes emails and phone numbers", () => {
  const out = clean("Mail jane.doe+shop@example.com or call +234 803 123 4567, or 08031234567, or +1 (415) 555-0100.");
  for (const bad of ["jane.doe", "example.com", "803 123", "08031234567", "555-0100"]) assert.ok(!out.includes(bad), `${bad} got through: ${out}`);
});

test("removes phone numbers in links and international numbers written without +", () => {
  const n = "234" + "803" + "1234567";
  const out = clean(`Order on https://api.whatsapp.com/send?phone=${n}&text=hi or wa.me/${n}, tel:+${n}, or call ${n} today.`);
  assert.ok(!out.includes("1234567"), `a number got through: ${out}`);
  assert.ok(out.includes("text=hi"), "the rest of the link stays");
});

test("keeps ordinary code and numbers readable", () => {
  const code = "const total = price * 1350; // 1080x1350, $11.73, ₦1,000, 2026-12-12, commit a54a260, at 1797081759123 ms";
  assert.equal(clean(code), code);
  const cmd = "npx tsc --noEmit && node --test test/ && git log --oneline -3";
  assert.equal(clean(cmd), cmd);
});

test("cuts long text but keeps the start and the end", () => {
  const long = "START " + "x".repeat(10000) + " END";
  const out = clean(long, 500);
  assert.ok(out.length < 560 && out.startsWith("START") && out.endsWith("END"), out.length);
});

test("never throws", () => {
  const loop = {}; loop.self = loop;
  assert.equal(typeof clean(loop), "string");
  assert.equal(clean(null), "");
});

test("spots private files and data commands", () => {
  for (const p of ["/a/.env", "/a/.env.local", "studio/.dev.vars", "key.pem", "x/.data/studio.sqlite", "~/.ssh/id_ed25519", "gsc-key.json"]) assert.ok(isPrivateFile(p), p);
  for (const p of ["src/app.ts", "README.md", "env.example.md"]) assert.ok(!isPrivateFile(p), p);
  for (const c of ["sqlite3 .data/studio.sqlite 'select * from users'", "npx wrangler d1 execute mydb --remote", "cat .env", "printenv"]) assert.ok(isDataCommand(c), c);
  for (const c of ["npm test", "git status", "npx tsc --noEmit"]) assert.ok(!isDataCommand(c), c);
});

test("handles are masked, package names and code at-words are not", async () => {
  const { maskHandles } = await import("../src/clean.mjs");
  const out = maskHandles("thanks @somebody. See x.com/SomeBuilder/status/1, facebook.com/somepage, tiktok.com/@shop_x, linkedin.com/in/jane-doe");
  for (const name of ["somebody", "SomeBuilder", "somepage", "shop_x", "jane-doe"]) assert.ok(!out.includes(name), `${name} got through: ${out}`);
  assert.ok(out.includes("@<handle>.") && out.includes("x.com/<handle>/status/1"), out);
  const code = "npm i @sentry/node @types/node; @media (max-width: 9px) {} /** @param x */ x.com/i/flow git stash@{1} under-oath@0.1.0";
  assert.equal(maskHandles(code), code);
});

test("X/Twitter mirror links and any subdomain are masked too", async () => {
  const { maskHandles } = await import("../src/clean.mjs");
  const links = ["https://api.fxtwitter.com/somebody/status/123", "vxtwitter.com/somebody", "https://fixupx.com/somebody/status/1", "mobile.twitter.com/somebody", "twitter.com/somebody", "fixvx.com/somebody", "nitter.net/somebody"];
  for (const l of links) assert.ok(!maskHandles(l).includes("somebody"), `${l} -> ${maskHandles(l)}`);
  const keep = "api.x.com/2/tweets api.x.com/1.1/statuses dropbox.com/s/abc netflix.com/title";
  assert.equal(maskHandles(keep), keep);
});

test("labels can't be mistaken for code: [removed-key], not [key]", () => {
  const out = clean(`here: ${FAKES.openai} and ${FAKES.jwt}`);
  assert.ok(out.includes("[removed-key]") && out.includes("[removed-token]"), out);
  assert.ok(!/\[(key|token)\]/.test(out), out);
  assert.equal(clean(`API_KEY=${FAKES.openai}`), "API_KEY=[removed]");
});

test("tweet ids, dev.to and GitHub user paths are masked; site pages and public orgs stay", async () => {
  const { maskHandles, handlesByKind } = await import("../src/clean.mjs");
  const cases = [
    ["https://x.com/somebody/status/1234567890123", "https://x.com/<handle>/status/<id>"],
    ["x.com/i/web/status/9876543210 and twitter.com/i/status/12345678", "x.com/i/web/status/<id> and twitter.com/i/status/<id>"],
    ["https://dev.to/somebody/how-i-built-it-3kd2", "https://dev.to/<handle>/how-i-built-it-3kd2"],
    ["dev.to/feed/somebody, dev.to/api/articles?username=somebody", "dev.to/feed/<handle>, dev.to/api/articles?username=<handle>"],
    ["https://github.com/somebody/repo.git", "https://github.com/<handle>/repo.git"],
    ["api.github.com/repos/somebody/x gist.github.com/somebody/abc somebody.github.io github.com/orgs/someco/people", "api.github.com/repos/<handle>/x gist.github.com/<handle>/abc <handle>.github.io github.com/orgs/<handle>/people"],
  ];
  for (const [input, want] of cases) {
    assert.equal(maskHandles(input), want);
    assert.ok(Object.keys(handlesByKind(input)).length > 0, `not counted: ${input}`);
    assert.deepEqual(handlesByKind(want), {}, `still counted after masking: ${want}`);
  }
  const keep = "dev.to/t/javascript dev.to/settings github.com/settings/tokens github.com/getsentry/sentry-javascript github.com/vercel/next.js api.x.com/2/tweets";
  assert.equal(maskHandles(keep), keep);
  assert.deepEqual(handlesByKind(keep), {});
});

test("profiles as /@name paths and blog subdomains are masked; package sites keep their scopes", async () => {
  const { maskHandles, handlesByKind } = await import("../src/clean.mjs");
  assert.equal(maskHandles("https://medium.com/@somebody99/my-post-1a2b"), "https://medium.com/@<handle>/my-post-1a2b");
  assert.equal(maskHandles("mastodon.social/@somebody and somebody.hashnode.dev/post and somebody.substack.com"), "mastodon.social/@<handle> and <handle>.hashnode.dev/post and <handle>.substack.com");
  const keep = "https://unpkg.com/@sentry/browser@9/build.js npmjs.com/package/@sentry/node esm.sh/@scope/pkg www.substack.com docs.github.io";
  assert.equal(maskHandles(keep), keep);
  assert.deepEqual(handlesByKind(keep), {});
  assert.ok(handlesByKind("medium.com/@somebody/post")["profile links"]);
});

test("cutting long text never leaves half an emoji (Sentry rejects the whole envelope)", async () => {
  const { cut } = await import("../src/clean.mjs");
  for (let shift = 0; shift < 4; shift++) {
    const s = "a".repeat(799 + shift) + "🚀".repeat(400) + "b".repeat(1200);
    for (const out of [cut(s, 2000), clean(s, 2000)]) {
      assert.equal(out, out.toWellFormed(), `half a character at shift ${shift}`);
      assert.doesNotThrow(() => JSON.parse(JSON.stringify(out)));
    }
  }
  assert.equal(clean("x \uD83D y"), "x � y"); // a lone half from the source becomes the replacement mark
});

import { keepCommand } from "../src/clean.mjs";

test("commands: the shell part is kept whole, a long heredoc body is cut but keeps the lines that name files", () => {
  const body = Array.from({ length: 80 }, (_, i) => `line ${i} of a long note that nobody needs in full`).join("\n");
  const cmd = `cd ~/p && python3 - <<'PY'\n${body}\np="docs/daily-people.md"\n${body}\nPY\ngit add docs && git commit -q -m "Notes" && git log --oneline -1`;
  const kept = keepCommand(cmd);
  assert.ok(kept.length < cmd.length);
  assert.match(kept, /chars cut/);
  assert.match(kept, /p="docs\/daily-people\.md"/);
  assert.match(kept, /\nPY\ngit add docs && git commit -q -m "Notes" && git log --oneline -1$/);
  assert.equal(keepCommand("npm test && git commit -m x"), "npm test && git commit -m x");
});

test("removes emails whose @ is written another way (links, HTML, [at])", () => {
  const out = clean("/unsubscribe?e=jane.doe%40example.com&t=x, /u?e=bob%2540shop.example.org, mail sam&#64;corp.example.com, kim [at] firm.example.net");
  for (const bad of ["jane.doe", "example.com", "bob", "shop.example.org", "sam", "corp.example.com", "kim", "firm.example.net"]) assert.ok(!out.includes(bad), `${bad} got through: ${out}`);
  assert.ok(out.includes("/unsubscribe?e=[email]"), `the rest of the link stays: ${out}`);
  assert.equal(clean("width: 40%; look at the docs"), "width: 40%; look at the docs");
});
