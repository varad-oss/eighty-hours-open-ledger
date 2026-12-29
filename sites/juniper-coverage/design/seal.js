// The seal: a line pattern drawn from a statement's own signature. The same signature always draws the same seal, and
// another signature draws another. It helps a person tell statements apart; it proves nothing. The checks do that, and the
// page draws a seal only on a statement whose signature passed them.

const SVG = "http://www.w3.org/2000/svg";

/**
 * Turn any text into eight numbers from 0 to 255 (FNV-1a with a different start for each one).
 *
 * @param {string} text - The signature.
 * @returns {number[]} Eight numbers.
 */
function numbers(text) {
  return Array.from({ length: 8 }, (_, k) => {
    let n = (0x811c9dc5 ^ (k * 0x9e3779b1)) >>> 0;
    for (let i = 0; i < text.length; i += 1) {
      n = Math.imul(n ^ text.charCodeAt(i), 0x01000193) >>> 0;
    }
    return (n ^ (n >>> 15)) & 255;
  });
}

/**
 * What a signature's seal looks like, as a few numbers.
 *
 * @param {string} signature - The signature.
 * @returns {{ petals: number, ripple: number, depth: number, fine: number, turn: number, start: number }} The shape.
 */
export function sealShape(signature) {
  const b = numbers(signature);
  const petals = 5 + (b[0] % 7);
  return {
    petals,
    ripple: petals * 2 + 1 + (b[1] % 7),
    depth: 0.13 + (b[2] / 255) * 0.13,
    fine: 0.03 + (b[3] / 255) * 0.06,
    turn: 0.3 + (b[4] / 255) * 0.4,
    start: (b[5] / 255) * Math.PI,
  };
}

/**
 * The lines of a signature's seal, as SVG path data on a 500 by 500 board.
 *
 * @param {string} signature - The signature.
 * @param {number} [lines] - How many lines to draw: fewer for a small seal.
 * @returns {string[]} One closed path for each line.
 */
export function sealPaths(signature, lines = 34) {
  const { petals, ripple, depth, fine, turn, start } = sealShape(signature);
  return Array.from({ length: lines }, (_, k) => {
    const phase = (k / lines) * Math.PI * 2;
    const base = 1 + depth + fine;
    const radius = (52 + (k / lines) * 190) / base;
    const points = Array.from({ length: 300 }, (_unused, i) => {
      const a = (i / 300) * Math.PI * 2;
      const r = radius * (1 + depth * Math.sin(petals * a + start + phase * turn) * Math.cos(phase * 0.35) + fine * Math.sin(ripple * a - phase));
      return `${(250 + r * Math.cos(a)).toFixed(1)} ${(250 + r * Math.sin(a)).toFixed(1)}`;
    });
    return `M${points.join("L")}Z`;
  });
}

/**
 * @param {string} signature - The signature.
 * @param {{ small?: boolean }} [options] - `small` draws fewer, thicker lines.
 * @returns {SVGElement} The seal. It is decoration: the words beside it say everything.
 */
export function seal(signature, { small = false } = {}) {
  const el = document.createElementNS(SVG, "svg");
  el.setAttribute("class", "seal");
  el.setAttribute("viewBox", "0 0 500 500");
  el.setAttribute("aria-hidden", "true");
  el.setAttribute("stroke-width", small ? "1.6" : "0.95");
  for (const d of sealPaths(signature, small ? 20 : 34)) {
    const line = document.createElementNS(SVG, "path");
    line.setAttribute("d", d);
    el.append(line);
  }
  return el;
}
