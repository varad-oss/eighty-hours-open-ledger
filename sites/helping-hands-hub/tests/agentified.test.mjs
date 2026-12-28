// The assistant mount (site.js) on the home page. This site has no site actions at all, so the skill's
// template tests for dialogs, refusals and approved calls have nothing to test here: DIALOGS is empty and the
// runtime never asks the visitor to confirm. What stays is what site.js still does: send every confirmation to
// the runtime's own dialog, name and focus the consent card, and leave the page usable when the assistant cannot boot.
import assert from "node:assert/strict";
import test from "node:test";

import { StubElement } from "./stub_element.mjs";
import { LABEL, installDocument, readText } from "./site_harness.mjs";

await installDocument();
const { AssistantMount } = await import("../site.js");

/** The consent cards the stand-in shows in the chat when asked, oldest first. */
let shownCards = [];
/** The function that answers the waiting consent card. */
let answerCard = /** @type {((answer: string) => void) | null} */ (null);

/**
 * Stand in for the runtime's consent card: show the cards in the chat and wait for the test.
 *
 * @returns {Promise<string>} The visitor's answer.
 */
function pendingCard() {
  document.provide("#ns-msgs .ns-consent", shownCards);
  return new Promise((resolve) => {
    answerCard = resolve;
  });
}

/**
 * @param {string} text - The card title's text.
 * @returns {{ card: StubElement, title: StubElement }} A stand-in card and its title.
 */
function consentCard(text) {
  const card = new StubElement("div");
  const title = new StubElement("div");
  title.textContent = text;
  card.provide(".ns-consent-title", [title]);
  return { card, title };
}

test("the greeting is filled in and says what the assistant cannot do", () => {
  assert.ok(!AssistantMount.GREETING.includes("TODO"));
  assert.ok(AssistantMount.GREETING.startsWith(LABEL), "the first thing the assistant says is what this site is");
  assert.match(AssistantMount.GREETING, /not a real organization/);
  assert.match(AssistantMount.GREETING, /never give anyone your Social Security number or your diagnosis/i);
});

test("there are no site actions, so there are no dialogs, and every confirmation goes to the runtime's dialog", async () => {
  assert.deepEqual(AssistantMount.DIALOGS, {});
  const asked = [];
  AssistantMount.defaultReview = async (/** @type {any[]} */ items) => {
    asked.push(items);
    return false;
  };
  document.provide("#ns-input", [new StubElement("textarea")]);
  const dialogs = document.body.children.length;
  const items = [{ action: "anything", origin: "http://localhost:8080", effect: "read", arguments: {} }];
  assert.equal(await AssistantMount.review(items), false);
  assert.deepEqual(asked, [items]);
  assert.equal(document.body.children.length, dialogs, "this page's dialog opened");
});

test("the consent card gets focus while it waits, and focus then returns to the chat", async () => {
  const older = consentCard("Contact Older Partner on your behalf?");
  const newest = consentCard("Contact Partner Site on your behalf?");
  document.provide("#ns-msgs .ns-consent", [older.card]);
  shownCards = [older.card, newest.card];
  const chatInput = new StubElement("textarea");
  document.provide("#ns-input", [chatInput]);
  AssistantMount.defaultConsent = pendingCard;
  const answer = AssistantMount.consent({ kind: "network", peerLabel: "Partner Site", peerOrigin: "partner.example", requestText: "What do you offer?" });
  assert.equal(newest.card.getAttribute("role"), "group");
  assert.equal(newest.card.getAttribute("aria-label"), newest.title.textContent);
  assert.equal(newest.title.tabIndex, -1);
  assert.equal(newest.title.focused, true);
  assert.notEqual(older.title.focused, true);
  assert.notEqual(chatInput.focused, true);
  /** @type {any} */ (answerCard)("decline");
  assert.equal(await answer, "decline");
  assert.equal(chatInput.focused, true);
});

test("a visitor typing in the page's own form keeps focus when a consent card appears", async () => {
  const newest = consentCard("Contact Partner Site on your behalf?");
  document.provide("#ns-msgs .ns-consent", []);
  shownCards = [newest.card];
  const chatInput = new StubElement("textarea");
  document.provide("#ns-input", [chatInput]);
  const field = new StubElement("input");
  field.closest = () => null;
  document.activeElement = field;
  try {
    AssistantMount.defaultConsent = pendingCard;
    const answer = AssistantMount.consent({ kind: "network", peerLabel: "Partner Site", peerOrigin: "partner.example", requestText: "What do you offer?" });
    assert.equal(newest.card.getAttribute("role"), "group");
    assert.notEqual(newest.title.focused, true);
    /** @type {any} */ (answerCard)("decline");
    assert.equal(await answer, "decline");
    assert.notEqual(chatInput.focused, true);
  } finally {
    document.activeElement = null;
  }
});

test("when the assistant cannot boot, the status line says so and the page is left alone", async () => {
  const status = new StubElement("p");
  status.textContent = "Connecting the assistant...";
  document.provide("#assistant-status", [status]);
  const errors = [];
  const original = console.error;
  console.error = (/** @type {unknown[]} */ ...args) => errors.push(args);
  try {
    // Node has no `window`, so the runtime's boot cannot find its DOM: the same path as a failed boot.
    assert.equal(await AssistantMount.start(), null);
  } finally {
    console.error = original;
  }
  assert.match(status.textContent, /could not load\. You can still use the page directly/);
  assert.equal(errors.length, 1);
});

test("the home page's assistant section is filled in, optional and has every slot the runtime fills", async () => {
  const page = await readText("index.html");
  assert.ok(!page.includes("<Site name>"));
  const section = /<section id="assistant"[\s\S]*?<\/section>/.exec(page)?.[0] ?? "";
  assert.ok(section, "index.html has no assistant section");
  assert.ok(!section.includes("TODO"));
  assert.match(section, /assistant is optional/i);
  assert.match(section, /free AI server and on to a model provider/);
  assert.match(section, /LLM provider you choose/);
  for (const slot of ["header", "chat", "agents", "settings"]) {
    assert.ok(section.includes(`data-ns-slot="${slot}"`), slot);
  }
  assert.ok(section.includes('id="assistant-status"') && section.includes('id="agent-app"'));
  assert.equal(page.match(/<script\b/g)?.length, 2, "the page loads two scripts: site.js and hub.js");
  assert.match(page, /<script type="module" src="site\.js"><\/script>/);
  // The assistant must not be described as sending nothing anywhere.
  assert.doesNotMatch(page, /nothing (is )?sent|no data leaves/i);
});
