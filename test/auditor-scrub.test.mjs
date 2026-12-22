// The auditor re-sends text read back from Sentry, so what it sends must be scrubbed like the recorder's.
// End to end: real Sentry SDK, the auditor's own options, a transport that keeps what would have been sent.
import test from "node:test";
import assert from "node:assert/strict";
import * as Sentry from "@sentry/node";
import { createTransport } from "@sentry/core";
import { auditorSentryOptions } from "../src/audit.mjs";

test("auditor spans go out with private words and emails removed", async () => {
  const sent = [];
  const env = { SENTRY_DSN: "https://public@o0.ingest.sentry.io/1", OATH_PRIVATE_WORDS: "zebrafish, Quokka Labs" };
  Sentry.init(auditorSentryOptions(env, {
    transport: (o) => createTransport(o, async (req) => { sent.push(typeof req.body === "string" ? req.body : Buffer.from(req.body).toString("utf8")); return { statusCode: 200 }; }),
  }));

  const root = Sentry.startInactiveSpan({
    name: "invoke_agent Under Oath auditor", op: "gen_ai.invoke_agent", forceTransaction: true,
    attributes: { "gen_ai.conversation.id": "audit-zebrafish-1", "oath.audit.target_session": "Zebrafish session" },
  });
  const child = Sentry.startInactiveSpan({
    name: "execute_tool check_claim", op: "gen_ai.execute_tool", parentSpan: root,
    attributes: {
      "gen_ai.tool.call.arguments": JSON.stringify({ kind: "deploy", text: "deployed zebrafish.com for quokka labs, mail sam@example.org" }),
      "oath.rule.basis": 'told "deploy the ZEBRAFISH site"',
    },
  });
  child.end();
  root.end();
  await Sentry.flush(5000);

  const body = sent.join("\n");
  assert.ok(body.includes("check_claim"), "the spans were sent");
  assert.ok(!/zebrafish|quokka labs/i.test(body), "no private word, in any case, in root or child spans");
  assert.ok(!body.includes("sam@example.org"), "emails are cleaned too");
  assert.ok(body.includes("<private>"), "private words are replaced, not dropped");
});

test("handles are masked by default for every sender", async () => {
  const { scrubbing, hidePrivate } = await import("../src/send.mjs");
  scrubbing({ OATH_PRIVATE_WORDS: "zebrafish" });
  assert.equal(hidePrivate("thanks @somebody, see api.fxtwitter.com/somebody/status/1"), "thanks @<handle>, see api.fxtwitter.com/<handle>/status/1");
  scrubbing({ OATH_PRIVATE_WORDS: "zebrafish", OATH_MASK_HANDLES: "0" });
  assert.equal(hidePrivate("thanks @somebody"), "thanks @somebody");
  scrubbing({ OATH_PRIVATE_WORDS: "zebrafish" });
});
