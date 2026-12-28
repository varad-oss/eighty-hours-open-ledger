// One organization's trouble must not read as another's fault: a statement whose only problem is its network's totals.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const { describeVerdict } = await import("../ledger/verdict-view.js");
const { statementState } = await import("../wallet.js");
const { verdictLine } = await import("../site-actions.js");

const IDS = ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility"];
/** @param {Record<string, string>} reasons @returns {any} A verdict with these checks failed. */
const verdict = (reasons) => ({ ok: false, version: "2.1", checks: IDS.map((id) => (id in reasons ? { id, ok: false, reason: reasons[id] } : { id, ok: true })) });
const facts = /** @type {const} */ ({ subject: "match", inMonth: true, pinned: true });

test("a sister site that is down, or a network over its total, holds the statement and does not count it", () => {
  for (const reason of ["umbrella_unavailable", "umbrella_capacity_exceeded"]) {
    const v = verdict({ capacity_umbrella: reason });
    assert.equal(statementState(v, facts), "held");
    const view = describeVerdict(v, "match", { singleScan: true });
    assert.equal(view.state, "held");
    assert.match(view.headline, /^Not confirmed yet\..*not a finding against the member/);
  }
});

test("anything else wrong is still a failure", () => {
  for (const reasons of [{ capacity_issuer: "capacity_exceeded", capacity_umbrella: "skipped:capacity_issuer" }, { capacity_umbrella: "missing_umbrella_voucher" }, { capacity_umbrella: "umbrella_unavailable", period: "outside_program_period" }]) {
    assert.equal(statementState(verdict(/** @type {any} */ (reasons)), facts), "failed");
    assert.equal(describeVerdict(verdict(/** @type {any} */ (reasons)), "match").state, "fail");
  }
  assert.equal(describeVerdict(verdict({ capacity_umbrella: "umbrella_unavailable" }), "mismatch").state, "fail");
});

test("the card and the assistant say it in words, in English and in Spanish", async () => {
  assert.match(verdictLine({ name: "Northgate Pantry", hours: 46, kind: "hours", state: "held", counted: false, view: { rows: [] } }), /does not count \(its network's total hours/);
  for (const lang of ["en", "es"]) {
    const dict = JSON.parse(await readFile(new URL(`../i18n/${lang}.json`, import.meta.url), "utf8"));
    assert.ok(dict["card.held"] && dict["card.why.held"], lang);
  }
});
