import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { renderForm, renderAttestationRows } from "../src/form.js";

const template = await readFile(new URL("./fixtures/juniper-ce-form.html", import.meta.url), "utf8");

const data = (over = {}) => ({
  legal_name: "Alex Example",
  case_ref: "JNP-2026-0041873",
  program: "medicaid",
  period_start: "2026-10-01",
  period_end: "2026-10-31",
  attestation_rows: renderAttestationRows([
    { organization: "Northgate Pantry", activity: "food_bank", dates: "2026-10-01 to 2026-10-15", hours: 20, contact: "Pat Example 555-0100" },
  ]),
  total_hours: 20,
  qr_note: "Scan the code to verify.",
  ...over,
});

test("fills every field of the Juniper template", () => {
  const html = renderForm(template, data(), { rawFields: ["attestation_rows"] });
  assert.equal(typeof html, "string");
  assert.ok(html.includes("Alex Example"));
  assert.ok(html.includes("JNP-2026-0041873"));
  assert.ok(html.includes("<td>Northgate Pantry</td>"));
  assert.ok(html.includes("<td colspan=\"2\">20</td>"));
  assert.ok(!/\{\{/.test(html));
});

test("escapes <script> in legal_name", () => {
  const html = renderForm(template, data({ legal_name: "<script>alert(1)</script>" }), { rawFields: ["attestation_rows"] });
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
});

test("escapes & < > quotes and backticks", () => {
  const html = renderForm("<p>{{a}}</p>", { a: `&<>"'\`` });
  assert.equal(html, "<p>&amp;&lt;&gt;&quot;&#39;&#96;</p>");
});

test("without rawFields, attestation_rows is escaped too", () => {
  const html = renderForm(template, data());
  assert.ok(html.includes("&lt;tr&gt;"));
  assert.ok(!html.includes("<td>Northgate Pantry</td>"));
});

test("only the named raw fields are left unescaped", () => {
  const html = renderForm(template, data({ legal_name: "<b>x</b>" }), { rawFields: ["attestation_rows"] });
  assert.ok(html.includes("&lt;b&gt;x&lt;/b&gt;"));
});

test("a missing field throws TypeError listing all missing names", () => {
  const d = data();
  delete d.legal_name;
  delete d.qr_note;
  assert.throws(
    () => renderForm(template, d, { rawFields: ["attestation_rows"] }),
    (e) => e instanceof TypeError && e.message.includes("legal_name") && e.message.includes("qr_note") && !e.message.includes("total_hours"),
  );
});

test("extra data keys are ignored", () => {
  assert.equal(renderForm("{{a}}", { a: "x", b: "y", __proto__x: "z" }), "x");
});

test("values must be strings or finite numbers", () => {
  for (const bad of [null, undefined, NaN, Infinity, {}, [], true, 10n]) {
    assert.throws(() => renderForm("{{a}}", { a: /** @type {any} */ (bad) }), TypeError);
  }
  assert.equal(renderForm("{{a}}", { a: 0 }), "0");
  assert.equal(renderForm("{{a}}", { a: 12.5 }), "12.5");
});

test("inherited properties do not satisfy a placeholder", () => {
  assert.throws(() => renderForm("{{constructor}}", {}), TypeError);
});

test("substituted values are not re-scanned for placeholders", () => {
  assert.equal(renderForm("{{a}}{{b}}", { a: "{{b}}", b: "ok" }), "{{b}}ok");
});

test("text that is not a valid placeholder is left alone", () => {
  assert.equal(renderForm("{{ A }} {{1x}} {x-y} {{}}", {}), "{{ A }} {{1x}} {x-y} {{}}");
});

test("rawFields must name strings", () => {
  assert.throws(() => renderForm("{{a}}", { a: "x" }, { rawFields: /** @type {any} */ ("a") }), TypeError);
  assert.throws(() => renderForm("{{a}}", { a: "x" }, { rawFields: [/** @type {any} */ (1)] }), TypeError);
});

test("renderAttestationRows escapes each cell", () => {
  const rows = renderAttestationRows([
    { organization: "<img src=x onerror=1>", activity: "a&b", dates: "d", hours: 3, contact: `"q"` },
  ]);
  assert.ok(!rows.includes("<img"));
  assert.ok(rows.includes("&lt;img src=x onerror=1&gt;"));
  assert.ok(rows.includes("a&amp;b"));
  assert.ok(rows.includes("&quot;q&quot;"));
  assert.ok(rows.includes("<td>3</td>"));
  assert.equal(renderAttestationRows([]), "");
});

test("renderAttestationRows rejects bad rows", () => {
  assert.throws(() => renderAttestationRows(/** @type {any} */ (null)), TypeError);
  assert.throws(() => renderAttestationRows([/** @type {any} */ ({ organization: "x" })]), TypeError);
});
