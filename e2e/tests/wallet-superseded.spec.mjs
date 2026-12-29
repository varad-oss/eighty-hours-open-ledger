// Ruling 25, the wallet's side, in a real browser: when the verifier says a statement was replaced by a newer one for the
// same month, the card says so and the ring does not move. The verdict is staged by wrapping the page's copy of the
// verifier; the verifier's own rule is the ledger's test.
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { openWallet, peerWorld } from "../support/peers.mjs";
import { go, walk } from "../support/walk.mjs";
import { CASE_REF, NOW, STATE_PORT } from "../support/wallet-world.mjs";

const seen = peerWorld(test);

test("a replaced statement gets its own card and adds no hours, in both languages", async ({ page }) => {
  const source = await readFile(new URL("../../sites/hours-wallet/ledger/verify.js", import.meta.url), "utf8");
  const wrapped = `${source.replace("export async function verifyBundle(", "async function checkedBundle(")}
export async function verifyBundle(bundle, ctx) {
  const verdict = await checkedBundle(bundle, ctx);
  return { ...verdict, ok: false, checks: verdict.checks.map((c) => (c.id === "log_inclusion" ? { ...c, ok: false, reason: "superseded" } : c)) };
}
`;
  await page.route("**/ledger/verify.js", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: wrapped }));
  await openWallet(page);
  await go(page, "today");
  await page.locator("#notice-sample").click();
  await go(page, "exemptions");
  await page.locator("#state-ask").click();
  await page.locator("#state-consent .btn.primary").click();
  await page.locator("#ex-none").click();
  await go(page, "statements");
  await page.locator("#gap-demo").click();
  await page.locator('fieldset[data-network="northgate_pantry"] .btn.primary').click();
  await page.locator("#gap-consent .btn.primary").click();
  const card = page.locator("#cards .card");
  await expect(card).toHaveAttribute("data-state", "superseded");
  await expect(card.locator(".chip")).toContainText(/replaced by a newer statement for this month/i);
  await expect(card.locator(".lead-why")).toContainText(/adds no hours/i);
  await expect(page.locator("#hours-num")).toHaveText("0");
  await page.locator('.lang-btn[data-lang="es"]').click();
  await expect(card.locator(".chip")).toContainText(/reemplazada por una constancia más nueva/i);
});

// Every visitor is the same fictional member with the same public codes. For the sample notice they all get the same
// statement, so one visitor never turns another's codes red.
test("two fresh browser profiles both finish the flow, and the first one's code still verifies green afterwards", async ({ browser }) => {
  test.setTimeout(90_000);
  const contexts = [await browser.newContext(), await browser.newContext()];
  const [first, second] = [await contexts[0].newPage(), await contexts[1].newPage()];
  const links = [];
  for (const page of [first, second]) {
    await openWallet(page);
    await walk(page, { stateOrigin: `http://127.0.0.1:${STATE_PORT}` });
    await expect(page.locator("#notice-demo-date")).toHaveText("This example is set on November 5, 2026, so days are counted from then.");
    links.push(await page.locator("#qr-list a").evaluateAll((all) => all.map((a) => /** @type {HTMLAnchorElement} */ (a).href)));
  }
  expect(links[0]).toHaveLength(2);
  expect(links[1]).toEqual(links[0]);

  // The first visitor checks again, after the second asked: still counted.
  await first.reload();
  await expect(first.locator('#cards .card[data-state="counted"]')).toHaveCount(2);
  await expect(first.locator("#hours-num")).toHaveText("84");

  const state = await contexts[0].newPage();
  await state.clock.setFixedTime(NOW);
  for (const link of links[0]) {
    await state.goto(link);
    await state.locator("#case-ref").fill(CASE_REF);
    await state.locator("#check-case").click();
    await expect(state.locator("#summary")).toHaveAttribute("data-state", "pass");
    await expect(state.locator("#result-note")).toBeHidden();
  }
  for (const context of contexts) await context.close();
});

// The real replacement, with nothing staged: a volunteer whose code is private asks from a second browser (a new phone),
// the organization issues a replacement, and the first browser's next check reads that in its published log.
test("when an ordinary volunteer asks again from a second browser, the first statement is replaced and only the new one counts", async ({ browser }) => {
  const notice = (await readFile(new URL("../../sites/hours-wallet/examples/sample-notice.txt", import.meta.url), "utf8")).replaceAll(CASE_REF, "JNP-2026-0000077");
  const collect = async (/** @type {import("@playwright/test").Page} */ page) => {
    await openWallet(page);
    await go(page, "today");
    await page.locator("#notice-text").fill(notice);
    await page.locator("#notice-read").click();
    await expect(page.locator("#notice-demo-date")).toHaveCount(0);
    await go(page, "exemptions");
    await page.locator("#state-skip").click();
    await page.locator("#ex-none").click();
    await go(page, "statements");
    await page.locator("#id-northgate_pantry").fill("jordan-lee-ng");
    await page.locator("#code-northgate_pantry").fill(seen.codes["jordan-lee-ng"]);
    await page.locator('fieldset[data-network="northgate_pantry"] .btn.primary').click();
    await page.locator("#gap-consent .btn.primary").click();
    await expect(page.locator("#cards .card")).toHaveAttribute("data-state", "counted");
    await expect(page.locator("#hours-num")).toHaveText("30");
  };
  const first = await (await browser.newContext()).newPage();
  await collect(first);
  const second = await (await browser.newContext()).newPage();
  await collect(second);

  await first.reload();
  const card = first.locator("#cards .card");
  await expect(card).toHaveAttribute("data-state", "superseded");
  await expect(card.locator(".chip")).toContainText(/replaced by a newer statement for this month/i);
  await expect(card.locator('li[data-check="log_inclusion"]')).toHaveAttribute("data-status", "replaced");
  await expect(card.locator('li[data-check="capacity_issuer"]')).toHaveAttribute("data-status", "not_run");
  await expect(card.locator('li[data-status="failed"]')).toHaveCount(0);
  await expect(first.locator("#hours-num")).toHaveText("0");
  await first.context().close();
  await second.context().close();
});
