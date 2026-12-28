// Ruling 25, the wallet's side: a statement the verifier says was replaced by a newer one gets its own card and adds no
// hours. The verifier is the ledger's; here the page's reading of its verdict is tested.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const { describeVerdict } = await import("../ledger/verdict-view.js");
const { I18n } = await import("../i18n.js");
const { statementState } = await import("../wallet.js");
const { verdictLine } = await import("../site-actions.js");

const passed = (id) => ({ id, ok: true });
const failed = (id, reason) => ({ id, ok: false, reason });
const run = (checks, over = {}) => statementState({ ok: checks.every((c) => c.ok), checks }, { subject: "match", inMonth: true, pinned: true, ...over });

test("a verdict that says superseded, as its own check or as a reason, is the superseded card, whatever else it says", () => {
  assert.equal(run([passed("signature"), failed("superseded", "superseded")]), "superseded");
  assert.equal(run([passed("signature"), failed("log_inclusion", "superseded")]), "superseded");
  assert.equal(run([failed("replay", "nonce_replayed,superseded")], { inMonth: false }), "superseded");
});

test("a statement is not called replaced when its signature or its issuer is not good", () => {
  assert.equal(run([failed("signature", "bad_signature"), failed("superseded", "superseded")]), "failed");
  assert.equal(run([failed("superseded", "superseded")], { pinned: false }), "not_recognized");
});

test("a superseded check that passed or was skipped changes nothing, and the other states are as they were", () => {
  assert.equal(run([passed("signature"), passed("superseded")]), "counted");
  assert.equal(run([failed("signature", "bad_signature"), failed("superseded", "skipped:signature")]), "failed");
  assert.equal(run([passed("signature")], { subject: "mismatch" }), "unmatched");
  assert.equal(run([passed("signature")], { inMonth: false }), "wrong_month");
  assert.equal(statementState(null, { subject: "match", inMonth: true, pinned: true }), "unchecked");
});

test("the assistant's line and the card's words say it was replaced, in English and in Spanish", async () => {
  const line = verdictLine({ name: "Northgate Pantry", hours: 46, kind: "hours", state: "superseded", counted: false, view: { rows: [{ label: "Public log", ok: false }] } });
  assert.equal(line, "Northgate Pantry: 46 hours claimed, does not count (replaced by a newer statement for this month).");
  for (const [lang, words] of [["en", /replaced by a newer statement for this month/i], ["es", /reemplazada por una constancia más nueva de este mes/i]]) {
    const dict = JSON.parse(await readFile(new URL(`../i18n/${lang}.json`, import.meta.url), "utf8"));
    assert.match(dict["card.superseded"] ?? "", words, lang);
    assert.ok(dict["card.why.superseded"], lang);
  }
});

test("the card's rows call the replaced check replaced, and the ones that could not run not run, never failed", async () => {
  const ids = ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility"];
  const reasons = { log_inclusion: "superseded", capacity_issuer: "skipped:log_inclusion", capacity_umbrella: "skipped:capacity_issuer" };
  const checks = ids.map((id) => (id in reasons ? failed(id, reasons[/** @type {keyof typeof reasons} */ (id)]) : passed(id)));
  const result = {
    view: describeVerdict({ ok: false, version: "2.1", checks }, "match"),
    verdictChecks: checks.map((c) => ({ id: c.id, ok: c.ok, tokens: "reason" in c ? [c.reason] : [], status: c.ok ? "passed" : "failed" })),
  };
  const dicts = Object.fromEntries(await Promise.all(["en", "es"].map(async (l) => [l, JSON.parse(await readFile(new URL(`../i18n/${l}.json`, import.meta.url), "utf8"))])));
  for (const [lang, notRun] of [["en", "Not run, because the statement was replaced."], ["es", "No se hizo, porque la constancia fue reemplazada."]]) {
    const rows = new I18n(dicts, lang).rows(result);
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
    assert.equal(byId.log_inclusion.status, "replaced", lang);
    assert.deepEqual([byId.capacity_issuer.status, byId.capacity_umbrella.status], ["not_run", "not_run"], lang);
    assert.deepEqual(byId.capacity_issuer.notes, [notRun], lang);
    assert.equal(rows.some((row) => row.status === "failed"), false, lang);
    for (const key of ["card.tick.replaced", "card.tick.not_run", "card.check.replaced", "card.check.not_run"]) {
      assert.ok(dicts[lang][key], `${lang} ${key}`);
    }
    assert.match(dicts[lang]["card.why.superseded"], lang === "en" ? /^Signed and registered, but a newer statement for this month exists.*adds no hours/ : /^Firmada y registrada.*no suma horas/);
  }
});
