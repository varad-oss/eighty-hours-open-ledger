// The built site (dist/), in a real browser, under the headers it will be hosted with. See support/hosted.mjs: a local
// rehearsal of Cloudflare Pages and the Workers, not Cloudflare itself. Run: pnpm e2e
import { expect, test } from "@playwright/test";

import { handleProxy } from "../../workers/wallet-proxy/src/proxy.js";
import { InMemoryStore } from "../../workers/wallet-proxy/src/store.js";
import { hostedRehearsal, SITES, WORKERS } from "../support/hosted.mjs";
import { NOW } from "../support/wallet-world.mjs";
import { ready, walk } from "../support/walk.mjs";

/** @type {Awaited<ReturnType<typeof hostedRehearsal>>} */
let hosted;
/** @type {any[]} */
let upstream;
test.beforeEach(async () => {
  upstream = [];
  const store = new InMemoryStore({ now: () => NOW.getTime() });
  const AI = {
    run: async (/** @type {string} */ model, /** @type {any} */ input) => {
      upstream.push({ model, ...input });
      return { model, choices: [{ message: { role: "assistant", content: "The notice asks for 80 hours." }, finish_reason: "stop" }], usage: { total_tokens: 20 } };
    },
  };
  // The proxy as the build configured it, with a stand-in for Cloudflare's AI binding and no key. No real model.
  const proxy = (/** @type {Request} */ request, /** @type {Record<string, string>} */ vars) =>
    handleProxy(request, { ...vars, AI }, { store, now: () => NOW });
  hosted = await hostedRehearsal({ now: () => NOW, proxy });
});
test.afterEach(async () => {
  await hosted.close();
});

/** A context on the built site, with every CSP violation and page error collected. */
async function visit(browser, url) {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, locale: "en" });
  const seen = await hosted.serve(context);
  const page = await context.newPage();
  /** @type {string[]} */
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && !/favicon/.test(`${m.text()} ${m.location().url}`) && errors.push(`${m.text()} ${m.location().url}`));
  await page.clock.setFixedTime(NOW);
  await page.goto(url);
  return { context, page, errors, ...seen };
}

test("the hosted build does the whole flow under its own CSP and CORS headers", async ({ browser }) => {
  const { context, page, errors, outside } = await visit(browser, `${SITES["hours-wallet"]}/`);
  await ready(page);
  await walk(page, { stateOrigin: WORKERS["juniper-state"] });
  expect(outside).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});

test("the hosted counterfeit example is read and does not count", async ({ browser }) => {
  const { context, page, outside } = await visit(browser, `${SITES["hours-wallet"]}/`);
  await ready(page);
  await page.locator("#notice-sample").click();
  await page.locator("#state-skip").click();
  await page.locator("#ex-none").click();
  await page.locator("#paste-box summary").click();
  await page.locator("#paste-example").click();
  const card = page.locator("#cards .card").first();
  await expect(card).toHaveAttribute("data-state", "not_recognized");
  await expect(page.locator("#ring-num")).toHaveText("0");
  expect(outside).toEqual([]);
  await context.close();
});

test("every hosted page loads with its assistant and nothing the CSP blocks", async ({ browser }) => {
  const pages = [
    [`${SITES["hours-wallet"]}/proof`, "body"],
    [`${SITES["juniper-coverage"]}/`, "body"],
    [`${SITES["juniper-coverage"]}/verify`, "body"],
    [`${SITES["tri-river-food"]}/`, "body"],
    [`${SITES["tri-river-food"]}/northgate/`, "body"],
    [`${SITES["riverbend-health"]}/`, "body"],
    [`${SITES["pca-vouchers"]}/`, "body"],
    [`${SITES["helping-hands-hub"]}/`, "body"],
  ];
  for (const [url, selector] of pages) {
    const { context, page, errors, outside } = await visit(browser, url);
    await expect(page.locator(selector)).toBeVisible();
    await page.waitForLoadState("networkidle");
    expect(errors, url).toEqual([]);
    expect(outside, url).toEqual([]);
    await context.close();
  }
});

test("the hosted chat answers through the hosted proxy configuration, with no key in the browser", async ({ browser }) => {
  const { context, page, errors, outside, requests } = await visit(browser, `${SITES["hours-wallet"]}/`);
  await ready(page);
  await page.locator("details:has(#ns-input)").first().evaluate((el) => {
    /** @type {HTMLDetailsElement} */ (el).open = true;
  });
  await page.locator("#ns-input").fill("How many hours does the notice ask for?");
  await page.locator("#ns-send").click();
  await expect(page.locator("body")).toContainText("The notice asks for 80 hours.");
  expect(upstream.length).toBeGreaterThan(0);
  expect(upstream.every((sent) => sent.model === "@cf/google/gemma-4-26b-a4b-it")).toBe(true);
  expect(requests.some((r) => r === `POST ${WORKERS["wallet-proxy"]}/v1/chat/completions`)).toBe(true);
  expect(outside).toEqual([]);
  expect(errors).toEqual([]);
  await context.close();
});

test("every other hosted assistant answers a visitor with no key, through the proxy as the build configured it", async ({ browser }) => {
  for (const site of ["juniper-coverage", "tri-river-food", "riverbend-health"]) {
    const before = upstream.length;
    const { context, page, errors, outside, requests } = await visit(browser, `${SITES[site]}/`);
    /** @type {Array<string | undefined>} */
    const authorization = [];
    page.on("request", (request) => request.url().startsWith(WORKERS["wallet-proxy"]) && authorization.push(request.headers().authorization));
    await expect(page.locator("#assistant-status")).toHaveText(/free assistant is connected/i);
    await page.locator("#ns-input").fill("What do you offer?");
    await page.locator("#ns-send").click();
    await expect(page.locator("#ns-msgs")).toContainText("The notice asks for 80 hours.");
    expect(upstream.length, site).toBe(before + 1);
    expect(requests.filter((r) => r === `POST ${WORKERS["wallet-proxy"]}/v1/chat/completions`), site).toHaveLength(1);
    expect(authorization.length, site).toBeGreaterThan(0);
    expect(authorization.every((value) => value === undefined), `${site}: an Authorization header reached the proxy`).toBe(true);
    expect(outside, site).toEqual([]);
    expect(errors, site).toEqual([]);
    await context.close();
  }
});
