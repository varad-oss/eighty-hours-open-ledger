// The home page's moving parts: the ribbon of eighty threads and the number you can try to change, the hundred sheets, and the phone that follows
// the steps. Everything it shows is on the page without it. With reduced motion asked for, each part goes straight to its end.

import { hangThreads } from "./threads.js";

/** An example, signed once with a key that was then thrown away. Nobody can sign another number with it. */
const SIGNED = Object.freeze({ activity: "community_service", contact: "Dana Whitcomb", hours: 52, organization: "Northgate Community Pantry", period: { end: "2026-10-31", start: "2026-10-01" } });
const KEY = Object.freeze({ kty: "OKP", crv: "Ed25519", x: "X34k1EU0knQDokz0VkyDeDzmf1_af4shdcbe6_9X5pY" });
const SIGNATURE = "fFpmlwONlvrjgMYfzhY_vRO6qt5aLCNzykPOMOr6DRNFAAjYHeCmsOaG8VkFSgIKo_DFSQ9_pjuTXVhnIMZRCw";

/** The people out of a hundred who lost coverage for another reason. Their sheets stay up. */
const STAND = new Set([7, 18, 34, 41, 53, 66, 79, 92]);

const calm = matchMedia("(prefers-reduced-motion: reduce)");
const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

/** Run something once, the first time an element is well inside the window. @param {Element} el @param {() => void} then @param {number} [share] */
function whenSeen(el, then, share = 0.35) {
  const watch = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) {
      watch.disconnect();
      then();
    }
  }, { threshold: share });
  watch.observe(el);
}

/**
 * Check the example's signature against the hours on the card, the same way the wallet checks a real one.
 *
 * @param {number} hours - The hours to try.
 * @returns {Promise<boolean | null>} Whether it matches, or null when this browser cannot check.
 */
async function matches(hours) {
  try {
    const [{ canonicalize }, { verifyDetached }] = await Promise.all([import("../ledger/canonical.js"), import("../ledger/crypto.js")]);
    return await verifyDetached(KEY, new TextEncoder().encode(canonicalize({ ...SIGNED, hours })), SIGNATURE);
  } catch {
    return null;
  }
}

/** The ribbon and the number. @param {import("../i18n.js").I18n} i18n @returns {() => void} Say its words again, in the current language. */
function ribbon(i18n) {
  const threads = hangThreads(/** @type {HTMLCanvasElement} */ ($("threads")), $("stage"));
  const pause = $("pause");
  let hours = SIGNED.hours;
  let paused = false;
  /** @type {boolean | null | undefined} */
  let result;
  let ask = 0;

  function say() {
    pause.setAttribute("aria-label", i18n.t(paused ? "pub.play" : "pub.pause"));
    if (result !== undefined) $("try-result").textContent = i18n.t(result === null ? "pub.try.cannot" : result ? "pub.try.yes" : "pub.try.no", { hours });
  }
  async function check() {
    const mine = ++ask;
    const answer = await matches(hours);
    if (mine !== ask) return;
    result = answer;
    $("try").dataset.result = answer === null ? "cannot" : answer ? "yes" : "no";
    threads?.apart(answer === false);
    say();
  }
  /** @param {number} next */
  function set(next) {
    hours = Math.max(0, Math.min(80, next));
    $("try-hours").textContent = String(hours);
    $("try-reset").hidden = hours === SIGNED.hours;
    threads?.split(hours);
    void check();
  }
  $("try-less").addEventListener("click", () => set(hours - 1));
  $("try-more").addEventListener("click", () => set(hours + 1));
  $("try-reset").addEventListener("click", () => {
    set(SIGNED.hours);
    $("try-more").focus();
  });
  for (const id of ["try-less", "try-more"]) /** @type {HTMLButtonElement} */ ($(id)).disabled = false;
  // The ribbon drifts on its own, so there is a way to stop it. With reduced motion it never starts.
  pause.hidden = threads === null || calm.matches;
  calm.addEventListener("change", () => {
    pause.hidden = threads === null || calm.matches;
  });
  pause.addEventListener("click", () => {
    paused = !paused;
    threads?.pause(paused);
    pause.querySelector("use")?.setAttribute("href", `design/icons.svg#${paused ? "play" : "pause"}`);
    say();
  });
  say();
  whenSeen($("try"), () => void check(), 0.2);
  return say;
}

/** A hundred sheets: those lost over paperwork fall, in a wave from the front. */
function sheets() {
  const field = $("hundred");
  for (let n = 0; n < 100; n += 1) {
    const sheet = document.createElement("i");
    const [column, row] = [n % 20, Math.floor(n / 20)];
    sheet.style.setProperty("--wait", `${column * 62 + row * 34}ms`);
    sheet.style.gridColumn = String(column + 1);
    sheet.style.setProperty("--z", `${(row - 4) * 150 - 110}px`);
    if (!STAND.has(n)) sheet.className = "falls";
    field.append(sheet);
  }
  whenSeen(field, () => field.classList.add("has-fallen"), 0.6);
}

/** The phone turns to the screen of the step being read. */
function steps() {
  const phone = $("phone");
  const list = $("path");
  const items = [...list.querySelectorAll("li")];
  const screens = [...phone.querySelectorAll("img")];
  /** @param {number} n */
  function show(n) {
    phone.dataset.step = String(n);
    items.forEach((item, i) => item.classList.toggle("is-now", i === n));
    screens.forEach((screen, i) => {
      screen.classList.toggle("is-now", i === n);
      // Only the screen that is shown is described.
      screen.setAttribute("aria-hidden", String(i !== n));
    });
  }
  /** @type {IntersectionObserver | undefined} */
  let watch;
  const narrow = matchMedia("(max-width: 52rem)");
  function follow() {
    watch?.disconnect();
    // On a wide screen the page scrolls past the phone; on a narrow one the steps slide sideways under it.
    const how = narrow.matches ? { root: list, threshold: 0.6 } : { rootMargin: "-46% 0px -46% 0px" };
    if (narrow.matches) list.tabIndex = 0;
    else list.removeAttribute("tabindex");
    watch = new IntersectionObserver((entries) => {
      const seen = entries.find((e) => e.isIntersecting);
      if (seen) show(items.indexOf(/** @type {HTMLLIElement} */ (seen.target)));
    }, how);
    for (const item of items) watch.observe(item);
  }
  show(0);
  follow();
  narrow.addEventListener("change", follow);
}

/** @param {import("../i18n.js").I18n} i18n - The page's words. @returns {() => void} Call it after the language changes. */
export function startHome(i18n) {
  sheets();
  steps();
  return ribbon(i18n);
}
