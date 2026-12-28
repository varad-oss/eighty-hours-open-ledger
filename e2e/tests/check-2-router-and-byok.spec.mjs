// §6 check 2: the default model router needs no key, and the member can bring their own. Real page, real runtime and
// real proxy handler; the model on both routes is a script (no real model, no real key).
import { expect, test } from "@playwright/test";

import { freeAssistant, ownProvider, PROXY_ORIGIN, UPSTREAM_CREDENTIAL } from "../support/assistant.mjs";
import { evidence, photo } from "../support/evidence.mjs";
import { openWallet, peerWorld, say, useOwnKey } from "../support/peers.mjs";

const KEY = "member-own-test-credential-not-real-1234";
peerWorld(test);

test("free route with no key, then the member's own key to their own provider", async ({ page }, info) => {
  const free = await freeAssistant(page, () => ({ content: "Answered by the free route." }));
  const own = await ownProvider(page, () => ({ content: "Answered by your own provider." }));
  await openWallet(page);

  await say(page, "What does my notice ask?");
  await expect(page.locator("#ns-msgs")).toContainText("Answered by the free route.");
  const posts = free.fromBrowser.filter((r) => r.method === "POST");
  expect(posts).toHaveLength(1);
  expect(posts[0].authorization).toBeUndefined();
  expect(free.upstream[0].authorization).toBe(`Bearer ${UPSTREAM_CREDENTIAL}`);
  expect(own).toEqual([]);
  await photo(page, info, "check-2-free-route");

  await useOwnKey(page, KEY);
  await say(page, "And now?");
  await expect(page.locator("#ns-msgs")).toContainText("Answered by your own provider.");
  const chats = own.filter((r) => r.method === "POST");
  expect(chats).toHaveLength(1);
  expect(chats[0].authorization).toBe(`Bearer ${KEY}`);
  expect(free.fromBrowser.filter((r) => r.method === "POST")).toHaveLength(1);
  await photo(page, info, "check-2-own-key");

  await evidence(
    info,
    "check-2-routes",
    {
      freeRoute: { url: `${PROXY_ORIGIN}/v1/chat/completions`, requestsFromBrowser: 1, browserSentAuthorization: false, proxyAddedItsOwnCredential: true, model: free.upstream[0].body.model },
      ownKeyRoute: chats.map((c) => ({ method: c.method, url: c.url, authorization: c.authorization, model: c.body.model })),
      freeRouteRequestsAfterTheKeyWasSaved: 0,
    },
    [KEY],
  );
});
