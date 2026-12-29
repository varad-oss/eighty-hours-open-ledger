// The copied files match their sources, and the shipped counterfeit example is a red card in the wallet.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

const here = (/** @type {string} */ p) => new URL(`../${p}`, import.meta.url);

test("the vendored ledger copy equals packages/ledger/src", async () => {
  for (const file of await readdir(here("ledger"))) {
    if (!file.endsWith(".js")) {
      continue;
    }
    assert.equal(await readFile(here(`ledger/${file}`), "utf8"), await readFile(new URL(`../../../packages/ledger/src/${file}`, import.meta.url), "utf8"), file);
  }
});

test("the sample notice equals the ledger's fixture", async () => {
  assert.equal(await readFile(here("examples/sample-notice.txt"), "utf8"), await readFile(new URL("../../../packages/ledger/test/fixtures/sample-notice.txt", import.meta.url), "utf8"));
});

test("the page loads no inline script, uses no innerHTML, and says it is fictional", async () => {
  const html = await readFile(here("app.html"), "utf8");
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(html));
  assert.match(html, /script-src 'self'/);
  for (const file of ["ui/app.js", "ui/dom.js", "ui/qr.js", "ui/sheet.js", "ui/router.js", "ui/pages.js", "site.js", "site-actions.js"]) {
    assert.ok(!/\.(innerHTML|outerHTML)\b|insertAdjacentHTML\(|document\.write\(/.test(await readFile(here(file), "utf8")), file);
  }
  const en = JSON.parse(await readFile(here("i18n/en.json"), "utf8"));
  assert.match(JSON.stringify(en), /fictional/);
});
