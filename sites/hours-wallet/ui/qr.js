// Draw a code a caseworker can scan, as an SVG built from the QR matrix (no innerHTML).

import qrcode from "../third_party/qrcode-generator.js";
import { svg } from "./dom.js";

const QUIET = 4;

/**
 * @param {string} text - What the code carries (a link of at most about 2,900 characters).
 * @param {string} label - The accessible name.
 * @returns {SVGElement} The code, black on white, with its quiet zone.
 */
export function qrSvg(text, label) {
  const code = qrcode(0, "L");
  code.addData(text, "Byte");
  code.make();
  const n = code.getModuleCount();
  const size = n + QUIET * 2;
  const root = svg("svg", { viewBox: `0 0 ${size} ${size}`, role: "img", "aria-label": label, class: "qr", "shape-rendering": "crispEdges", focusable: "false" });
  root.append(svg("rect", { width: size, height: size, fill: "#fff" }));
  /** @type {string[]} */
  const path = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (code.isDark(y, x)) {
        path.push(`M${x + QUIET} ${y + QUIET}h1v1h-1z`);
      }
    }
  }
  root.append(svg("path", { d: path.join(""), fill: "#000" }));
  return root;
}
