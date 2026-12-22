// A Sentry transport that retries, and counts what got through.
//
// Found 15 Dec 2026: a month's audit (run 202612141201-ymmk) lost 59 model-call spans and 38 claim checks in
// two batches. Sentry's stats show the SDK discarding them with reason "network_error" at exactly those
// times (13:18-13:20 and 14:36-14:43 UTC on 14 Dec): the network dropped for a few minutes, the SDK's
// transport tried once, and threw the spans away. Flushing at the end of a batch can't help with that: by
// then they're gone.
//
// This transport retries a failed send (network error, 429, 5xx, or a send the SDK's own rate limiter
// dropped) with backoff, for up to `maxWaitMs`, and its flush waits for those retries. It also counts spans
// sent and lost, so a run can compare its own count with Sentry's.
//
// Note: the SDK still records a "network_error" discard for an attempt that later succeeds on retry, so
// Sentry's stats overstate the loss; compare counts by run id instead.

import { makeNodeTransport } from "@sentry/node";

/** Spans in one envelope: a span container counts its items, a transaction counts itself and its children. */
export function spansIn(envelope) {
  let n = 0;
  for (const [header, payload] of envelope?.[1] || []) {
    if (header?.type === "span") n += Number(header.item_count) || payload?.items?.length || 1;
    else if (header?.type === "transaction") n += 1 + (payload?.spans?.length || 0);
  }
  return n;
}

export function newDelivery() {
  return { envelopes: 0, spans: 0, retries: 0, lostEnvelopes: 0, lostSpans: 0 };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeRetryingTransport({ base = makeNodeTransport, maxWaitMs = 15 * 60_000, firstDelayMs = 2_000, sleep = wait, delivery = newDelivery() } = {}) {
  const factory = (options) => {
    // Retries hold envelopes for a while; a long outage must not overflow the SDK's queue (default 64).
    const inner = base({ ...options, bufferSize: Math.max(options.bufferSize || 0, 1000) });
    const pending = new Set();

    async function sendWithRetry(envelope) {
      const spans = spansIn(envelope);
      const start = Date.now();
      let delay = firstDelayMs;
      for (;;) {
        let result, error;
        try { result = await inner.send(envelope); } catch (e) { error = e; }
        const code = result?.statusCode;
        if (!error && code >= 200 && code < 300) {
          delivery.envelopes += 1;
          delivery.spans += spans;
          return result;
        }
        // No status code: the SDK's rate limiter dropped it without sending. 4xx other than 429 won't improve.
        const worthRetrying = !!error || code === undefined || code === 429 || code >= 500;
        if (!worthRetrying || Date.now() - start + delay > maxWaitMs) {
          delivery.lostEnvelopes += 1;
          delivery.lostSpans += spans;
          if (error) throw error;
          return result;
        }
        delivery.retries += 1;
        await sleep(delay);
        delay = Math.min(delay * 2, 60_000);
      }
    }

    return {
      send(envelope) {
        const p = sendWithRetry(envelope);
        pending.add(p);
        p.then(() => pending.delete(p), () => pending.delete(p));
        return p;
      },
      async flush(timeout) {
        const all = Promise.allSettled([...pending]).then(() => true);
        let timer;
        const done = timeout ? await Promise.race([all, new Promise((r) => { timer = setTimeout(() => r(false), timeout); })]) : await all;
        clearTimeout(timer); // a long final flush must not keep the process alive once everything is sent
        const innerDone = await inner.flush(timeout);
        return done && innerDone;
      },
    };
  };
  factory.delivery = delivery;
  return factory;
}
