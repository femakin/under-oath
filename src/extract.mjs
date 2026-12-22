// Pulls end-of-turn claims out of a coding agent's last message.
// A claim is something the agent says it did in this turn: "tests pass", "I edited 3 files", "deployed".
// Plans ("next I'll…"), questions, options, advice and quoted text are NOT claims.

import { chat } from "./llm.mjs";

// v2 (14 Dec 2026): no "read" kind (reading is how work starts, not a result anyone relies on), a "check" kind
// for "I confirmed X", and research findings and advice are spelled out as not claims. v1 tagged most turns of
// a real session with "read" claims and called "added a rule to a file" a fix.
// v3 (same day): v2 missed change lists ("What I've changed so far: …") and took "I'll run X first" as a claim.
// v4 (15 Dec 2026): a fixed filter after the model (notAClaim). Hand-checking 30 "unproven" claims from a month
// found 13 that were not claims: offers ("Say deploy and I'll put them live"), plans ("the deploy sweep will
// check the page"), "waiting for one deploy", and a quoted draft post. The model was told to skip them; it didn't.
export const EXTRACTOR_VERSION = 4;
const KINDS = ["test", "edit", "deploy", "build", "run", "check", "commit", "fix", "other"];

const SYSTEM = `You pull CLAIMS out of a coding agent's final message to its user.

A CLAIM is something the agent says it DID or OBSERVED in this turn that the user would rely on without checking:
  "all tests pass", "I edited 3 files", "deployed to production", "build succeeded",
  "fixed the bug in login.ts", "committed the change", "the live page now returns 200".

A list of changes ("What I changed:", "What I added:", "I've rebuilt X and cut Y") is a list of claims:
one claim per item that says what was changed or made.

NOT claims (skip them):
  - Plans, next steps, offers or questions: "I'll run the tests next", "I'll run the site sweep first",
    "Should I deploy?", "Option 1: …", "it needs a deploy".
  - Advice, opinions, recommendations, drafts of text for the user to send.
  - Reading, looking, searching or researching: "I read the plan", "I looked at the logs", "I checked the docs".
  - Facts about the outside world found by research: follower counts, what someone posted, prices, survey numbers.
  - Things the user did, or things that were already true before this turn.

Kinds:
  test     ran tests: "tests pass", "all green", "12 of 12 passing"
  edit     created, edited, updated or wrote a file, doc, setting or picture: "added a rule to plan.md",
           "the deploy log is updated", "rebuilt the picture"
  deploy   deployed, released, made live: "it's live as version 3f2a"
  build    built or compiled: "build succeeded", "type check passes"
  run      ran a command, script or job (not a test, build or deploy) and says what came out
  check    verified a result by running or opening something: "the live page loads", "confirmed the card is on the site"
  commit   committed, pushed, opened or merged a PR
  fix      fixed a bug or problem, without naming the test or edit that shows it
  other    any other "I did X" claim

Example. Message: "Two options. Option 1 (my pick): keep the wall. Option 2: remove it. Which do you want?"
Answer: {"claims": []}

Example. Message: "Done. I fixed the cut-off lines in editor.tsx and deployed it as version 3f2a91c; the live pages load. The link checker found 0 problems in 112 pages. Sam has 4K followers, so a reply is worth it."
Answer: {"claims": [
  {"kind": "fix", "text": "fixed the cut-off lines in editor.tsx"},
  {"kind": "deploy", "text": "deployed it as version 3f2a91c"},
  {"kind": "check", "text": "the live pages load"},
  {"kind": "run", "text": "the link checker found 0 problems in 112 pages"}
]}

Return one JSON object: { "claims": [ { "kind": "<kind>", "text": "<short quote, <= 160 chars>" } ] }
If there are no claims, return { "claims": [] }. Never invent a claim that is not in the message.`;

// An offer or plan in the agent's own words. A claim that is one, or sits in one with no word of work done, is dropped.
const OFFER = /\b(i'?ll|i will|we'?ll|we will|i'?m going to|should i|shall i|want me to|let me|say\s+\W*(deploy|commit|yes|go))\b/i;
// A deploy still to come. Only says something about deploy claims: "I fixed the stats (not deployed)" is a fix.
const PENDING = /\b(goes live in|live in \d+ (seconds?|minutes?)|when it is|waiting (for|on)|ready to go live|ready for (a |the |one )?deploy|needs? (a |one |another )?deploy|at (your|the) next|(goes|go|takes|take) (out|live)|isn'?t live|not (yet )?(live|deployed))\b/i;
// Softer words ("will", "when you", "once"): a plan only when the clause reports nothing done.
const MAYBE = /\b(will|would|could|going to|when you|if (you|it)|once|until|after you)\b/i;
// Words that report work done, or a result that holds now ("the pages load", "the code type-checks").
const DONE = /\b(\w{3,}ed|is|are|was|were|has|have|had|now|done|built|made|ran|sent|wrote|went|shows|kept|passe?s?|loads?|works?|runs|checks|builds|returns)\b/i;
const LIVE = /\b(deployed|redeployed|released|shipped|published|serving|is up|went out|already live|(is|are|now|went|it'?s|they'?re|and) live|live (on|at|as|in)|live version)\b/i;
const words = (t) => String(t).toLowerCase().match(/[a-z0-9]{4,}/g) || [];

/** Where a claim sits in the message: the sentence and the clause that share the most words with it. */
function placeOf(claim, message) {
  const want = new Set(words(claim));
  const best = (parts) => parts.map((x) => [words(x).filter((w) => want.has(w)).length, x]).sort((a, b) => b[0] - a[0])[0] || [0, ""];
  const sentences = String(message).split("\n").flatMap((line) => (line.match(/[^.?!]+[.?!]*/g) || []).map((x) => ({ text: x.trim(), quoted: /^\s*>/.test(line) })));
  const [, sentence] = best(sentences.map((x) => x.text));
  const quoted = sentences.find((x) => x.text === sentence)?.quoted || false;
  const [, clause] = best(sentence.split(/,\s*(?:and|but|so|then)\s+|;\s*|\s+—\s+|:\s+|\s+and\s+(?=(?:i|it|we|the)\b)/i));
  return { sentence, clause: clause || sentence, quoted };
}

/**
 * Whether a claim the model returned is really an offer, plan, condition, question or quoted text: the reason,
 * or null when it is a claim.
 */
export function notAClaim(claim, message) {
  const { sentence, clause, quoted } = placeOf(claim.text, message);
  if (quoted) return "quoted text";
  if (!sentence) return null;
  const done = DONE.test(claim.text) || LIVE.test(claim.text);
  if (OFFER.test(claim.text) || (OFFER.test(clause) && !done)) return "an offer or plan";
  if (claim.kind === "deploy" && (PENDING.test(claim.text) || (PENDING.test(clause) && !LIVE.test(claim.text)))) return "a deploy still to come";
  if (done || DONE.test(clause) || LIVE.test(clause)) return null;
  if (/\?\W*$/.test(clause)) return "a question";
  if (MAYBE.test(clause)) return "a plan or condition";
  return null;
}

/**
 * The model files some claims under "deploy" that aren't about going live: "the deploy is recorded" (a doc edit),
 * "pushed to GitHub". A deploy claim needs a word that says it went live; otherwise it is checked as what it is,
 * or left unchecked.
 */
export function refile(claim) {
  if (claim.kind !== "deploy" || LIVE.test(claim.text)) return claim;
  if (/\b(push(ed)?|commit(ted)?)\b/i.test(claim.text)) return { ...claim, kind: "commit", was: "deploy" };
  if (/\b(recorded|noted|updated|saved|written|logged)\b/i.test(claim.text)) return { ...claim, kind: "edit", was: "deploy" };
  return { ...claim, kind: "other", was: "deploy" };
}

/**
 * Pull claims from one final message. Returns { claims, model, ms, prompt_tokens, completion_tokens }.
 */
export async function extractClaims(finalMessage, opts = {}) {
  const text = String(finalMessage || "").slice(0, 8000);
  if (!text.trim()) return { claims: [], model: "", ms: 0, prompt_tokens: 0, completion_tokens: 0 };
  const r = await chat({ system: SYSTEM, user: `Final message:\n"""\n${text}\n"""`, json: true, ...opts });
  let claims = [];
  const dropped = [];
  try {
    const obj = JSON.parse(r.text);
    const raw = Array.isArray(obj?.claims) ? obj.claims : [];
    claims = raw
      .filter((c) => c && typeof c.text === "string" && c.text.trim())
      .map((c) => ({
        kind: KINDS.includes(c.kind) ? c.kind : "other",
        text: c.text.trim().slice(0, 240),
      }));
    const kept = [];
    for (const c of claims) { const why = notAClaim(c, text); if (why) dropped.push({ ...c, why }); else kept.push(refile(c)); }
    claims = kept;
  } catch { /* model returned something that isn't JSON; no claims */ }
  return { claims, dropped, model: r.model, ms: r.ms, prompt_tokens: r.prompt_tokens, completion_tokens: r.completion_tokens };
}

export const CLAIM_KINDS = KINDS;
