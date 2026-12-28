// The hours ring: one arc per counted statement around a track, the total in the middle.

import { svg } from "./dom.js";

const RADIUS = 94;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const GAP = 3;

/** The arc colors, one per source in order. Each also has a different dash pattern end, and the legend names every source. */
export const ARC_CLASSES = Object.freeze(["arc-a", "arc-b", "arc-c", "arc-d"]);

/**
 * Draw the arcs. Each statement's hours take their share of the required hours. Over 100 percent the ring is full.
 *
 * @param {Element} group - The `<g>` that holds the arcs (already rotated to start at the top).
 * @param {Array<{ hours: number }>} segments - The counted statements.
 * @param {number} required - The hours required.
 */
export function drawArcs(group, segments, required) {
  group.replaceChildren();
  const total = segments.reduce((sum, s) => sum + s.hours, 0);
  const scale = Math.max(required, total, 1);
  let offset = 0;
  segments.forEach((segment, index) => {
    if (segment.hours <= 0) {
      return;
    }
    const length = (segment.hours / scale) * CIRCUMFERENCE;
    const drawn = Math.max(length - (segments.length > 1 ? GAP : 0), 1);
    const arc = svg("circle", {
      class: `ring-arc ${ARC_CLASSES[index % ARC_CLASSES.length]}`,
      cx: 110,
      cy: 110,
      r: RADIUS,
      "stroke-dasharray": `${drawn} ${CIRCUMFERENCE}`,
      "stroke-dashoffset": -offset,
    });
    group.append(arc);
    offset += length;
  });
}
