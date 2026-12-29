// The home page's moving parts do what they show: the example's signature is really checked, the ribbon can be
// held, turned and paused, 92 of 100 sheets fall, and all of it works with reduced motion asked for.
import { expect, test } from "@playwright/test";

import { NOW, startWalletWorld } from "../support/wallet-world.mjs";

const HOME = "http://localhost:8080/";
/** @type {{ close: () => Promise<void> }} */
let world;
test.beforeAll(async () => {
  world = await startWalletWorld({ now: () => NOW });
});
test.afterAll(async () => {
  await world?.close();
});

for (const reducedMotion of /** @type {const} */ (["no-preference", "reduce"])) {
  test(`changing one hour fails the signature check, and putting it back passes (${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion });
    /** @type {string[]} */
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(HOME);
    const result = page.locator("#try-result");
    await page.locator("#try").scrollIntoViewIfNeeded();
    await expect(result).toHaveText("Signature checked. The pantry signed 52 hours.");
    await page.getByRole("button", { name: "One hour more" }).click();
    await expect(result).toHaveText("The check failed. The pantry never signed 53 hours.");
    await expect(page.locator("#try-hours")).toHaveText("53");
    await page.getByRole("button", { name: "Español" }).click();
    await expect(result).toHaveText("La revisión falló. El comedor nunca firmó 53 horas.");
    await page.getByRole("button", { name: "English" }).click();
    await page.getByRole("button", { name: "Put it back" }).click();
    await expect(result).toHaveText("Signature checked. The pantry signed 52 hours.");

    // The ribbon drifts by itself, so it can be stopped. With reduced motion it never starts, and there is nothing to stop.
    if (reducedMotion === "reduce") await expect(page.locator("#pause")).toBeHidden();
    else {
      await page.getByRole("button", { name: "Pause the movement" }).click();
      await expect(page.getByRole("button", { name: "Start the movement" })).toBeVisible();
    }

    await page.locator("#hundred").scrollIntoViewIfNeeded();
    await expect(page.locator("#hundred.has-fallen .falls")).toHaveCount(92);
    expect(errors).toEqual([]);
  });
}

test("the ribbon is drawn, a hand turns it, and the phone follows the steps", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(HOME);
  await expect(page.locator("#pause")).toBeVisible();
  await page.locator("#pause").click();
  const picture = { clip: { x: 760, y: 120, width: 480, height: 640 } };
  // Once paused it comes to rest: two pictures half a second apart are the same. A slow machine takes longer to get there.
  let still = await page.screenshot(picture);
  await expect(async () => {
    const before = still;
    await page.waitForTimeout(500);
    still = await page.screenshot(picture);
    expect(still.equals(before)).toBe(true);
  }).toPass({ timeout: 20_000 });
  await page.mouse.move(900, 450);
  await page.mouse.down();
  await expect(page.locator("#threads")).toHaveClass("is-held");
  await page.mouse.move(1160, 450, { steps: 12 });
  await page.mouse.up();
  await expect(page.locator("#threads")).not.toHaveClass("is-held");
  expect((await page.screenshot(picture)).equals(still)).toBe(false);
  for (const n of [2, 4]) {
    await page.locator(`#path li:nth-child(${n})`).evaluate((el) => el.scrollIntoView({ block: "center" }));
    await expect(page.locator("#phone")).toHaveAttribute("data-step", String(n - 1));
    await expect(page.locator("#phone img.is-now")).toHaveCount(1);
  }
});
