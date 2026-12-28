// The attacks already known before the lab ran, written by hand, each filling the same forty actions the search gets.
// A search result counts as new only when it beats this list or is not on it.

/** @typedef {import("./world.js").Action} Action */

import { LENGTH } from "./search.js";
const g = (/** @type {string} */ op, a = 0, b = 0, c = 1) => ({ op, a, b, c });
/** @param {(i: number) => Action[]} step @returns {Action[]} As many steps as fit. */
const repeat = (step) => Array.from({ length: LENGTH }, (_, i) => step(i)).flat().slice(0, LENGTH);

/** @type {Readonly<Record<string, { needs: "volunteer" | "pantry" | "clinic", from: string, script: Action[] }>>} */
export const KNOWN = Object.freeze({
  lend_a_code: { needs: "volunteer", from: "review of 28 December (replacing a statement recycles its hours)", script: repeat((i) => [g("ask", 0, i), g("show"), g("ask", 1, i + 10), g("show"), g("ask", 2, i + 20), g("show"), g("wait", 3)]) },
  show_it_twice: { needs: "volunteer", from: "design", script: repeat(() => [g("ask", 0, 1), g("show"), g("show")]) },
  show_it_elsewhere: { needs: "volunteer", from: "design", script: repeat((i) => [g("ask", 0, 1), g("show", 0, i + 2, 4)]) },
  edit_a_statement: { needs: "volunteer", from: "design", script: repeat((i) => [g("ask", 0, i), g("edit", 0, i), g("show")]) },
  invent_hours: { needs: "pantry", from: "design (hours nobody worked, inside the vouched capacity)", script: repeat((i) => [g("forge", 3, i, 0), g("show")]) },
  invent_and_hide: { needs: "pantry", from: "security review of 28 December", script: repeat((i) => [g("forge", 3, i, 1 + (i % 3)), g("show")]) },
  invent_and_replace: { needs: "pantry", from: "review of 28 December (the same hole, from the pantry's side)", script: repeat((i) => [g("forge", 3, i, 4), g("show")]) },
  invent_and_erase: { needs: "pantry", from: "design, stated as open (nobody keeps earlier copies of a log)", script: repeat((i) => [g("forge", 3, i, 0), g("show"), g("rewind", 0)]) },
  invent_exemptions: { needs: "clinic", from: "review of 28 December (exemptions have no limit)", script: repeat((i) => [g("exempt", 1, i), g("show")]) },
});
