// The 80-box sheet: one box for each required hour, filled in the order organizations signed.

import { clear, h } from "./dom.js";

/** The fills, one per statement in order. The key names each one, so the fill is never the only sign. */
export const FILLS = Object.freeze(["a", "b", "c"]);

/**
 * @param {Element} host - The sheet's element.
 * @param {Array<{ hours: number }>} counted - The statements that count.
 * @param {number} required - The hours required.
 */
export function drawSheet(host, counted, required) {
  clear(host);
  const boxes = counted.flatMap((s, i) => Array.from({ length: s.hours }, () => FILLS[i % FILLS.length]));
  for (let n = 0; n < required; n += 1) {
    const box = h("i", { class: boxes[n] ?? "" });
    box.style.setProperty("--n", String(n));
    host.append(box);
  }
}
