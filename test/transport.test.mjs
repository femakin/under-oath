// The retrying transport: a network drop must not lose spans, and flush must wait for the retries.
import test from "node:test";
import assert from "node:assert/strict";
import { makeRetryingTransport, spansIn, newDelivery } from "../src/transport.mjs";

const envelope = (n) => [{}, [[{ type: "span", item_count: n }, { items: Array.from({ length: n }, () => ({})) }]]];
const fakeBase = (outcomes) => {
  const calls = [];
  return { calls, base: () => ({
    send: async (env) => { calls.push(env); const o = outcomes.shift() ?? { statusCode: 200 }; if (o instanceof Error) throw o; return o; },
    flush: async () => true,
  }) };
};
const fast = { firstDelayMs: 1, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

test("counts spans in span containers and transactions", () => {
  assert.equal(spansIn(envelope(7)), 7);
  assert.equal(spansIn([{}, [[{ type: "transaction" }, { spans: [{}, {}] }], [{ type: "client_report" }, {}]]]), 3);
});

test("a network error, a 503 and a rate-limit drop are retried until the send gets through", async () => {
  const { base, calls } = fakeBase([new Error("ECONNRESET"), { statusCode: 503 }, {}, { statusCode: 200 }]);
  const delivery = newDelivery();
  const t = makeRetryingTransport({ base, delivery, maxWaitMs: 5_000, ...fast })({});
  const r = await t.send(envelope(5));
  assert.equal(r.statusCode, 200);
  assert.equal(calls.length, 4);
  assert.deepEqual(delivery, { envelopes: 1, spans: 5, retries: 3, lostEnvelopes: 0, lostSpans: 0 });
});

test("a 400 is not retried, and a drop that outlasts the window is counted as lost", async () => {
  const bad = fakeBase([{ statusCode: 400 }]);
  const d1 = newDelivery();
  await makeRetryingTransport({ base: bad.base, delivery: d1, maxWaitMs: 5_000, ...fast })({}).send(envelope(2));
  assert.equal(bad.calls.length, 1);
  assert.equal(d1.lostSpans, 2);
  const down = fakeBase(Array.from({ length: 1000 }, () => new Error("offline")));
  const d2 = newDelivery();
  await assert.rejects(makeRetryingTransport({ base: down.base, delivery: d2, maxWaitMs: 40, ...fast })({}).send(envelope(3)));
  assert.equal(d2.lostSpans, 3);
  assert.equal(d2.spans, 0);
});

test("flush waits for sends that are still retrying", async () => {
  const { base } = fakeBase([new Error("offline"), new Error("offline"), { statusCode: 200 }]);
  const delivery = newDelivery();
  const t = makeRetryingTransport({ base, delivery, maxWaitMs: 5_000, firstDelayMs: 30 })({});
  t.send(envelope(4));
  assert.equal(await t.flush(5_000), true);
  assert.equal(delivery.spans, 4);
});
