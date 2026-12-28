// Every string exists in English and Spanish, with the same placeholders, and Spanish covers every fixed
// sentence the ledger can show for a failed check.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const { I18n, VERDICT_PREFIX } = await import("../i18n.js");
const en = JSON.parse(await readFile(new URL("../i18n/en.json", import.meta.url), "utf8"));
const es = JSON.parse(await readFile(new URL("../i18n/es.json", import.meta.url), "utf8"));
const pageKeys = (/** @type {Record<string, string>} */ d) => Object.keys(d).filter((k) => !k.startsWith(VERDICT_PREFIX)).sort();
const holes = (/** @type {string} */ s) => [...s.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]).sort().join(",");

test("Spanish has a string for every English key, and nothing extra", () => {
  assert.deepEqual(pageKeys(es), pageKeys(en));
});

test("each string has the same placeholders in both languages and none is empty", () => {
  for (const key of pageKeys(en)) {
    assert.ok(en[key].trim() !== "" && es[key].trim() !== "", key);
    assert.equal(holes(es[key]), holes(en[key]), key);
  }
});

test("Spanish covers every check label and every fixed reason the ledger can show", async () => {
  const source = await readFile(new URL("../ledger/verdict-view.js", import.meta.url), "utf8");
  const reasons = source.slice(source.indexOf("const REASONS"), source.indexOf("const KNOWN_IDS"));
  const tokens = [...reasons.matchAll(/^\s+"?([a-z_/0-9]+)"?: "/gm)].map((m) => m[1]);
  assert.ok(tokens.length >= 25, `found ${tokens.length}`);
  for (const token of tokens) {
    assert.ok(typeof es[`${VERDICT_PREFIX}reason.${token}`] === "string", `missing reason ${token}`);
  }
  for (const id of ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility", "subject_binding"]) {
    assert.ok(typeof es[`${VERDICT_PREFIX}check.${id}`] === "string", id);
  }
});

test("t() fills placeholders, falls back to English, and never throws on a missing key", () => {
  const i = new I18n({ en: { a: "Hello {name}", b: "only English" }, es: { a: "Hola {name}" } }, "es");
  assert.equal(i.t("a", { name: "Ana" }), "Hola Ana");
  assert.equal(i.t("b"), "only English");
  assert.equal(i.t("zzz"), "zzz");
  i.setLang("en");
  assert.equal(i.t("a", { name: "Ana" }), "Hello Ana");
});

test("a placeholder value is never read as a placeholder itself", () => {
  const i = new I18n({ en: { a: "{x} and {y}" } }, "en");
  assert.equal(i.t("a", { x: "{y}", y: "2" }), "{y} and 2");
});

test("the exemption category names are exactly the published rules' five, in both languages", async () => {
  const rules = JSON.parse(await readFile(new URL("../../juniper-coverage/rules/medicaid-ce.json", import.meta.url), "utf8"));
  const wanted = [...rules.exemption_categories].sort();
  assert.equal(wanted.length, 5);
  for (const [lang, dict] of [["en", en], ["es", es]]) {
    const have = Object.keys(dict).filter((k) => k.startsWith("exemption.cat.") && k !== "exemption.cat.unknown").map((k) => k.slice("exemption.cat.".length)).sort();
    assert.deepEqual(have, wanted, `${lang}: exemption.cat.* must be the rules' exemption_categories`);
    for (const category of wanted) {
      assert.ok(dict[`exemption.cat.${category}`].trim() !== "", `${lang}: ${category}`);
    }
  }
});
