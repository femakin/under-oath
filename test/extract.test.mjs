// The fixed filter after the claim model: offers, plans and quoted drafts are not claims.
import test from "node:test";
import assert from "node:assert/strict";
import { notAClaim, refile } from "../src/extract.mjs";

const is = (kind, text, message) => notAClaim({ kind, text }, message);

test("offers and plans are not claims", () => {
  assert.ok(is("deploy", "put them live and check the site afterwards", "Both fixes are ready. Say **\"deploy\"** and I'll put them live and check the site afterwards."));
  assert.ok(is("deploy", "the deploy sweep will check the page", "The code type-checks, and the deploy sweep will check the page."));
  assert.ok(is("deploy", "Everything from today is waiting for one deploy", "Everything from today is waiting for one deploy: the cards and the Skips."));
  assert.ok(is("deploy", "That goes out with this deploy too", "I fixed the footer. That goes out with this deploy too."));
  assert.ok(is("run", "I'll run the site sweep first", "Before anything goes live, I'll run the site sweep first."));
});

test("reports of work done stay claims, even next to a plan", () => {
  assert.equal(is("fix", "fixed the stats", "**I fixed the stats** (on localhost, not deployed). Analytics no longer loads for robots."), null);
  assert.equal(is("test", "the code type-checks", "The code type-checks, and the deploy sweep will check the page."), null);
  assert.equal(is("deploy", "deployed it as version 3f2a", "I deployed it as version 3f2a, and I'll check the numbers tomorrow."), null);
  assert.equal(is("deploy", "The TikTok preview fix is live", "The TikTok preview fix is live: when you open the TikTok window, it now prepares the posted version."), null);
});

test("a draft quoted for the user to post is not a claim", () => {
  assert.equal(is("build", "Rebuilt my free Instagram year recap after testing it myself", "Here's today's post:\n\n> Day 5/90: building in public.\n> Rebuilt my free Instagram year recap after testing it myself."), "quoted text");
});

test("deploy claims with no word that says it went live are checked as what they are", () => {
  assert.equal(refile({ kind: "deploy", text: "The deploy is recorded" }).kind, "edit");
  assert.equal(refile({ kind: "deploy", text: "pushed to GitHub" }).kind, "commit");
  assert.equal(refile({ kind: "deploy", text: "The new slide writer is now switched on in the app on your Mac" }).kind, "other");
  assert.equal(refile({ kind: "deploy", text: "It's live as version 3f2a" }).kind, "deploy");
});

test("a deploy still to come stays out even when it says 'live at' or 'live in'", () => {
  assert.ok(is("deploy", "the change goes live at your next deploy", "I noted it in docs/search-pages.md. The change goes live at your next deploy."));
  assert.ok(is("deploy", "it goes live in 2 minutes", "The build is running, so it goes live in 2 minutes."));
});
