import test from "node:test";
import assert from "node:assert/strict";
import { setPrivateWords, hidePrivate, scrubbing } from "../src/send.mjs";

test("private words are hidden, any case, longest first", () => {
  setPrivateWords("acme, acme_corp, x.y");
  assert.equal(hidePrivate("Deploy ACME_corp to acme.com"), "Deploy <private> to <private>.com");
});

test("dots in a word are matched literally", () => {
  setPrivateWords("x.y");
  assert.equal(hidePrivate("x.y and xzy"), "<private> and xzy");
});

test("no list, no change", () => {
  setPrivateWords("");
  assert.equal(hidePrivate("acme"), "acme");
});

test("a handle holding a private word is masked whole, link and tweet id too", () => {
  scrubbing({ OATH_PRIVATE_WORDS: "zebrafish" }); // as every sender sets it up: masking on by default
  const out = hidePrivate("did you check https://x.com/zebrafish_t/status/1234567890123 and @zebrafish_hq?");
  assert.equal(out, "did you check https://x.com/<handle>/status/<id> and @<handle>?");
  scrubbing({ OATH_PRIVATE_WORDS: "", OATH_MASK_HANDLES: "0" });
});
