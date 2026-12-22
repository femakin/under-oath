#!/usr/bin/env node
// Scans a dry-run file (what would have been sent to Sentry) for anything private. Prints counts only.
//   node src/leak-scan.mjs <dry-run file>
// Its patterns are written apart from the cleaner's (src/clean.mjs) on purpose: a scan that reused the
// cleaner's own rules could only ever agree with it.

import fs from "node:fs";
import { loadEnv } from "./send.mjs";
import { countHandles } from "./clean.mjs";

const file = process.argv[2];
if (!file || !fs.existsSync(file)) { console.error("Use: node src/leak-scan.mjs <dry-run file>"); process.exit(1); }

const env = loadEnv();
const words = String(env.OATH_PRIVATE_WORDS || env.RECEIPTS_PRIVATE_WORDS || "").split(",").map((w) => w.trim()).filter((w) => w.length >= 3);
if (!words.length) { console.error("No private-word list (OATH_PRIVATE_WORDS in .env): the scan can't check for them, so it won't call anything clean."); process.exit(3); }
const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const CHECKS = {
  "private words": words.length ? new RegExp(words.map(esc).join("|"), "gi") : null,
  // A plain @, or one written as %40 / %2540 in a link, &#64; in HTML, @, [at] or (at).
  emails: /[A-Za-z0-9._%+-]+(@|%40|%2540|&#64;|&#x40;|\\u0040| ?\[at\] ?| ?\(at\) ?)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/gi,
  "phone numbers": /[?&](phone|tel|mobile|whatsapp|wa)=\+?\d{7,}|\b(wa\.me\/|tel:)\+?\d{7,}|\+\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,5}\b|(?<![\d.])(0[789][01]\d[\s-]?\d{3}[\s-]?\d{4}|234[789][01]\d{8})(?![\d.])/g,
  keys: new RegExp([
    String.raw`(?<![A-Za-z0-9-])sk-[A-Za-z0-9_-]{20,}`, String.raw`\b[sprk]k_(live|test)_[A-Za-z0-9]{10,}`, String.raw`\bgh[pousr]_[A-Za-z0-9]{30,}`,
    String.raw`github_pat_[A-Za-z0-9_]{30,}`, String.raw`\bxox[abpors]-[A-Za-z0-9-]{10,}`, String.raw`\b(AKIA|ASIA)[A-Z0-9]{16}\b`,
    String.raw`\bAIza[A-Za-z0-9_-]{35}`, String.raw`\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{8,}`, String.raw`\bsntry[su]_[A-Za-z0-9+/=_-]{30,}`,
    String.raw`\bhf_[A-Za-z0-9]{30,}`, String.raw`\bnpm_[A-Za-z0-9]{30,}`, String.raw`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}`,
    String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----`, String.raw`\b(Bearer|Basic)\s+(?!\[)[A-Za-z0-9._~+/=-]{20,}`,
  ].join("|"), "g"),
};
// Shown for information, not part of the pass/fail.
const INFO = {
  "long random-looking strings": /(?<![A-Za-z0-9/_.-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9/_.-])/g,
};

// --handles: handles (people, businesses) are a fifth pass/fail check, for data sent with handles masked.
const strictHandles = process.argv.includes("--handles");
// @names, profile links, tweet ids, dev.to and GitHub user paths: the same list the masker uses.
const handlesIn = (v) => countHandles(v);
let handleHits = 0;
const handleWhere = {};

const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
const IDS = new Set(["span_id", "trace_id", "parent_span_id", "event_id", "segment_id"]);
let headers = 0, spans = 0;
const counts = Object.fromEntries([...Object.keys(CHECKS), ...Object.keys(INFO)].map((k) => [k, 0]));
const where = Object.fromEntries(Object.keys(CHECKS).map((k) => [k, {}]));
for (const line of lines) {
  let o; try { o = JSON.parse(line); } catch { continue; }
  if (o.dsn || o.sent_at) { headers++; continue; } // envelope header: carries the DSN's public key, which is meant to be public
  if (o.type && !o.spans && !o.contexts) continue; // item header
  spans += Array.isArray(o.items) ? o.items.length : (o.spans?.length || 0) + 1; // SDK 11 sends spans as { version, items: [...] }
  // Check each value with its key, so a hit can say where it was without showing what it was.
  const walk = (v, key) => {
    if (IDS.has(key)) return; // random ids the SDK makes up (hex): not content, and they can look like a phone number
    if (typeof v === "string") {
      for (const [name, re] of Object.entries(CHECKS)) {
        if (!re) continue;
        const n = (v.match(re) || []).length;
        if (n) { counts[name] += n; where[name][key] = (where[name][key] || 0) + n; }
      }
      const h = handlesIn(v);
      if (h) { handleHits += h; handleWhere[key] = (handleWhere[key] || 0) + h; }
      for (const [name, re] of Object.entries(INFO)) {
        const m = v.match(re) || [];
        counts[name] += m.length;
      }
    } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, /^\d+$/.test(k) || k === "value" ? key : k); // attributes are { name: { value, type } }
  };
  walk(o, "");
}

console.log(`${file}\n  ${spans} spans in ${lines.length - headers} items (${headers} envelope headers skipped: they carry the DSN's public key)`);
console.log(`  private-word list: ${words.length} words`);
let bad = 0;
for (const name of Object.keys(CHECKS)) {
  bad += counts[name];
  const at = Object.entries(where[name]).map(([k, n]) => `${k}: ${n}`).join(", ");
  console.log(`  ${counts[name] ? "✗" : "✓"} ${name}: ${counts[name]}${at ? `  (in ${at})` : ""}`);
}
if (strictHandles) {
  bad += handleHits;
  const at = Object.entries(handleWhere).map(([k, n]) => `${k}: ${n}`).join(", ");
  console.log(`  ${handleHits ? "✗" : "✓"} handles (@names, profile links, tweet ids, dev.to/GitHub paths): ${handleHits}${at ? `  (in ${at})` : ""}`);
} else console.log(`  · handles (@names, profile links, tweet ids, dev.to/GitHub paths): ${handleHits} (information only; use --handles to check)`);
console.log(`  · long random-looking strings: ${counts["long random-looking strings"]} (information only)`);
console.log(bad ? "\nNOT CLEAN: do not send." : `\nClean on all ${strictHandles ? "five" : "four"} checks.`);
process.exit(bad ? 2 : 0);
