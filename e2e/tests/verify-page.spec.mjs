// The caseworker verify page in a real browser: a genuine statement, a tampered one, a wrong case reference,
// and proof that no request carries the fragment or the typed case reference.
//
// The page is served at its local-profile origin, http://127.0.0.1:8081, with the two organizations'
// sites and issuers at 8082 and 8083, as in `node scripts/dev-world.mjs`. The issuers' clock and the
// page's clock are fixed, so the test never depends on today's date.
import { expect, test } from "@playwright/test";

import { memberSalt, subjectCommitment } from "@ohl/ledger/attest";
import { buildQrFragment, parseQrFragment } from "@ohl/ledger/qr";

import { DEMO_IDENTITY } from "../../sites/hours-wallet/config.js";
import { photo } from "../support/evidence.mjs";
import { startRecipe } from "../../scripts/dev-world.mjs";
import { DEMO_CODES, WORLD } from "../../scripts/world-config.mjs";

const NOW = new Date("2026-12-03T12:00:00Z");
const CASE_REF = DEMO_IDENTITY.caseRef;
const PAGE = `${WORLD.juniper.origin}/verify.html`;
const ORIGINS = new Set([WORLD.juniper.origin, WORLD["tri-river"].origin, WORLD.riverbend.origin]);
const CHECKS = ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility", "subject_binding"];

/** @type {Array<{ close: () => Promise<void> }>} */
const servers = [];
/** Header lookups still running. */
const settled = /** @type {Promise<void>[]} */ ([]);
/** @type {string} */
let fragment;
/** What the wallet uses for the sample notice at Northgate in October. @type {string} */
let SALT;
/** A volunteer's code that is not one of the published demo codes. @type {string} */
let privateCode;
/** A second volunteer's, since an issuer replaces a statement only twice an hour for one caller. @type {string} */
let secondCode;

test.beforeAll(async () => {
  const now = () => NOW;
  for (const name of ["tri-river", "riverbend", "juniper"]) {
    const server = await startRecipe(name, { now });
    privateCode ??= server.codes[0]?.codes["jordan-lee-ng"];
    secondCode ??= server.codes[0]?.codes["sam-okafor-ng"];
    servers.push(server);
  }
  SALT = await memberSalt(DEMO_IDENTITY.secret, WORLD["tri-river"].origin, "northgate_pantry", "2026-10-01");
  const res = await fetch(`${WORLD["tri-river"].origin}/northgate/issue`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: WORLD.wallet.origin },
    body: JSON.stringify({
      roster_id: "maria-alvarez-ng",
      code: DEMO_CODES["maria-alvarez-ng"],
      period: { start: "2026-10-01", end: "2026-10-31" },
      subject_commitment: await subjectCommitment(CASE_REF, SALT),
    }),
  });
  expect(res.status).toBe(200);
  fragment = await buildQrFragment((await res.json()).bundle, SALT);
});

test.afterAll(async () => {
  for (const server of servers.reverse()) {
    await server.close();
  }
});

/**
 * Open the verify page at a fragment with the clock fixed, and record every request.
 *
 * @param {import("@playwright/test").Page} page - The page.
 * @param {string} hash - The fragment, without the # sign.
 * @returns {Promise<Array<{ url: string, method: string, body: string | null, referer: string | undefined, type: string }>>} The request log (filled as the page runs).
 */
async function open(page, hash) {
  await page.clock.setFixedTime(NOW);
  /** @type {Array<{ url: string, method: string, body: string | null, referer: string | undefined, type: string }>} */
  const log = [];
  const pending = /** @type {Promise<void>[]} */ (settled);
  page.on("request", (request) => {
    const entry = { url: request.url(), method: request.method(), body: request.postData(), referer: /** @type {string | undefined} */ (undefined), type: request.resourceType() };
    log.push(entry);
    // The full header set arrives a moment later; the entry is completed before any assertion reads it.
    pending.push(request.allHeaders().then((headers) => void (entry.referer = headers.referer)));
  });
  await page.goto(`${PAGE}#${hash}`);
  return log;
}

/**
 * @param {import("@playwright/test").Page} page - The page.
 * @param {string} caseRef - What to type.
 */
async function checkCase(page, caseRef) {
  await page.locator("#case-ref").fill(caseRef);
  await page.locator("#check-case").click();
}

test("a genuine statement shows a green summary that names every check", async ({ page }) => {
  await open(page, fragment);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pending");
  await checkCase(page, `  ${CASE_REF}  `);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
  await expect(page.locator("#checks > li")).toHaveCount(CHECKS.length);
  for (const id of CHECKS) {
    const row = page.locator(`#checks li[data-check="${id}"]`);
    // One scan cannot show whether a statement was used before, and the page says so instead of passing it.
    await expect(row).toHaveAttribute("data-ok", id === "replay" ? "not_checked" : "true");
    await expect(row).toContainText(id);
    await expect(row).toContainText(id === "replay" ? "not checked here" : "passed");
  }
  await expect(page.locator("#claim-box")).toHaveAttribute("data-trust", "confirmed");
  await expect(page.locator("#claim")).toContainText("99-1000001");
});

test("a replaced statement is amber and does not count; the newer one passes and says what it replaced", async ({ page }) => {
  /** @param {string} salt @returns {Promise<string>} The code's fragment for an ordinary volunteer's statement made with that salt. */
  const statement = async (salt) => {
    const res = await fetch(`${WORLD["tri-river"].origin}/northgate/issue`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: WORLD.wallet.origin },
      body: JSON.stringify({ roster_id: "jordan-lee-ng", code: privateCode, period: { start: "2026-10-01", end: "2026-10-31" }, subject_commitment: await subjectCommitment(CASE_REF, salt) }),
    });
    expect(res.status).toBe(200);
    return buildQrFragment((await res.json()).bundle, salt);
  };
  const older = await statement("AQIDBAUGBwgJCgsMDQ4PEA");
  const newer = await statement("AAAAAAAAAAAAAAAAAAAAAA");

  await open(page, older);
  await checkCase(page, CASE_REF);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "superseded");
  await expect(page.locator("#headline")).toHaveText("Signed and registered, but a newer statement for this month exists. Ask the member for the new one.");
  await expect(page.locator('#checks li[data-check="log_inclusion"]')).toHaveAttribute("data-ok", "replaced");
  await expect(page.locator('#checks li[data-check="capacity_issuer"]')).toContainText("not run");
  await expect(page.locator('#checks li[data-ok="false"]')).toHaveCount(0);
  await expect(page.locator("#claim-box")).toHaveAttribute("data-trust", "unconfirmed");

  await page.goto(`${PAGE}#${newer}`);
  await checkCase(page, CASE_REF);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
  await expect(page.locator("#result-note")).toHaveText("This replaces 1 earlier statement for the same volunteer and month.");
});

test("hours counted for one case are refused for a second case, though the second statement passes every check", async ({ page }, info) => {
  /** @param {string} caseRef @param {string} salt @returns {Promise<string>} One volunteer's statement, made for that case. */
  const lent = async (caseRef, salt) => {
    const res = await fetch(`${WORLD["tri-river"].origin}/northgate/issue`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: WORLD.wallet.origin },
      body: JSON.stringify({ roster_id: "sam-okafor-ng", code: secondCode, period: { start: "2026-10-01", end: "2026-10-31" }, subject_commitment: await subjectCommitment(caseRef, salt) }),
    });
    expect(res.status).toBe(200);
    return buildQrFragment((await res.json()).bundle, salt);
  };
  const other = "JNP-2026-0000002";
  await open(page, await lent(CASE_REF, "BQIDBAUGBwgJCgsMDQ4PEA"));
  await expect(page.locator("#count")).toBeDisabled();
  await checkCase(page, CASE_REF);
  await expect(page.locator("#count")).toBeEnabled();
  await page.locator("#count").click();
  await expect(page.locator("#count-out")).toContainText("Counted. This case now has");

  await page.goto(`${PAGE}#${await lent(other, "BgIDBAUGBwgJCgsMDQ4PEA")}`);
  await checkCase(page, other);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
  await page.locator("#count").click();
  await expect(page.locator("#count-out")).toContainText("already counted here for another case");
  await photo(page.locator("main"), info, "desk-refuses-lent-hours");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("0041873");
  await page.locator("#forget").click();
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
});

test("a tampered statement shows red and names the failing check", async ({ page }) => {
  const parsed = await parseQrFragment(fragment);
  const bundle = structuredClone(parsed.bundle);
  bundle.attestation.hours = 120;
  await open(page, await buildQrFragment(bundle, SALT));
  await checkCase(page, CASE_REF);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "fail");
  const signature = page.locator('#checks li[data-check="signature"]');
  await expect(signature).toHaveAttribute("data-ok", "false");
  await expect(signature).toContainText("failed");
  await expect(page.locator("#claim-box")).toHaveAttribute("data-trust", "unconfirmed");
  await expect(page.locator("#summary")).not.toHaveAttribute("data-state", "pass");
});

test("a wrong case reference is a binding failure, and the other checks still pass", async ({ page }) => {
  await open(page, fragment);
  await checkCase(page, "JNP-2026-0000000");
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "fail");
  const binding = page.locator('#checks li[data-check="subject_binding"]');
  await expect(binding).toHaveAttribute("data-ok", "false");
  await expect(page.locator('#checks li[data-check="signature"]')).toHaveAttribute("data-ok", "true");
  await expect(page.locator("#claim-box")).toHaveAttribute("data-trust", "unconfirmed");
});

test("no request carries the fragment or the typed case reference, and only public files are fetched", async ({ page }) => {
  const log = await open(page, fragment);
  await checkCase(page, CASE_REF);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
  await Promise.all(settled);
  expect(log.length).toBeGreaterThan(3);
  const secrets = [fragment, fragment.slice(0, 24), fragment.slice(-24), CASE_REF, SALT];
  for (const request of log) {
    expect(request.method, request.url).toBe("GET");
    expect(request.body, request.url).toBeNull();
    // A font is asked for by the stylesheet, so its referrer is that file: never the page, whose address held the statement.
    expect(["", `${new URL(request.url).origin}/design/open-ledger.css`], request.url).toContain(request.referer ?? "");
    expect(ORIGINS.has(new URL(request.url).origin), request.url).toBe(true);
    expect(new URL(request.url).hash, request.url).toBe("");
    for (const secret of secrets) {
      expect(request.url.includes(secret), `${request.url} carries a secret`).toBe(false);
    }
  }
  // Beyond the page and its own files, the only requests are Juniper's anchors and the issuers' public key and published log.
  const dataRequests = log.filter((request) => request.type === "fetch" || request.type === "xhr");
  expect(dataRequests.length).toBeGreaterThan(0);
  const allowed = /\/(trust\/anchors\.local\.json|(northgate\/|riverside\/)?\.well-known\/attest-(keys|entries)\.json)$/;
  for (const request of dataRequests) {
    expect(new URL(request.url).pathname, request.url).toMatch(allowed);
  }
  // No cookie, and nothing stored unless the caseworker counts the statement.
  expect(await page.evaluate(() => document.cookie)).toBe("");
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
});

test("the skip link moves focus to the content and does not wipe the result or the scanned statement", async ({ page }) => {
  await open(page, fragment);
  await checkCase(page, CASE_REF);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
  const before = page.url();
  await page.locator(".skip").focus();
  await page.keyboard.press("Enter");
  expect(page.url()).toBe(before);
  expect(new URL(page.url()).hash).toBe(`#${fragment}`);
  await expect(page.locator("#main")).toBeFocused();
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
  await expect(page.locator("#checks > li")).toHaveCount(CHECKS.length);
});

test("editing the case reference clears a green result at once, until it is checked again", async ({ page }) => {
  await open(page, fragment);
  await checkCase(page, CASE_REF);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
  await page.locator("#case-ref").press("X");
  await expect(page.locator("#summary")).not.toHaveAttribute("data-state", "pass");
  await expect(page.locator("#claim-box")).not.toHaveAttribute("data-trust", "confirmed");
  await expect(page.locator('#checks li[data-check="subject_binding"]')).toHaveAttribute("data-ok", "pending");
  await page.locator("#case-ref").fill(CASE_REF);
  await expect(page.locator("#summary")).not.toHaveAttribute("data-state", "pass");
  await page.locator("#check-case").click();
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
});

test("a hash change that is only an in-page anchor does not reload the statement", async ({ page }) => {
  await open(page, fragment);
  await checkCase(page, CASE_REF);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
  await page.evaluate(() => {
    location.hash = "main";
  });
  await page.waitForTimeout(300);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
});

test("the labelled drill shows its made-up organization red on capacity and leaves the scanned result alone", async ({ page }) => {
  const log = await open(page, fragment);
  await checkCase(page, CASE_REF);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
  await expect(page.locator("#drill-summary")).toHaveAttribute("data-state", "empty");
  const before = log.length;
  await page.locator("#run-drill").click();
  await expect(page.locator("#drill-summary")).toHaveAttribute("data-state", "fail");
  await expect(page.locator("#drill-headline")).toContainText("capacity_issuer");
  await expect(page.locator('#drill-checks li[data-check="capacity_issuer"]')).toHaveAttribute("data-ok", "false");
  await expect(page.locator('#drill-checks li[data-check="signature"]')).toHaveAttribute("data-ok", "true");
  await expect(page.locator("#drill-claim")).toContainText("Drill Test Pantry (made up for this drill)");
  // The drill asked the network for nothing and changed nothing about the scanned statement.
  expect(log.length).toBe(before);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
  await expect(page.locator("#claim")).not.toContainText("Drill Test Pantry");
  if (process.env.SHOT_DIR) {
    await page.screenshot({ path: `${process.env.SHOT_DIR}/verify-drill.png`, fullPage: true });
  }
});

test("a new statement in the link replaces the old result", async ({ page }) => {
  await open(page, fragment);
  await checkCase(page, CASE_REF);
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "pass");
  await page.evaluate(() => {
    location.hash = "AAAA";
  });
  await expect(page.locator("#summary")).toHaveAttribute("data-state", "error");
});
