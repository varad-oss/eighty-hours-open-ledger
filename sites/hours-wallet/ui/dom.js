// Small DOM helpers. Every piece of text goes in with `textContent` or a text node: this page never
// uses innerHTML, outerHTML or insertAdjacentHTML, so nothing a statement, an issuer or a pasted notice
// says can become markup.

// Hidden and direction-changing characters are named (U+202E and the like), so what is read is what is there.
import { visible } from "../runtime/visible.js";

const SVG_NS = "http://www.w3.org/2000/svg";

/**
 * Make an element.
 *
 * @param {string} tag - The tag name.
 * @param {Record<string, string | number | boolean | null | undefined> | null} [attrs] - Attributes. `class` sets the class; `text` sets the text; false, null and undefined are left out; true sets an empty attribute.
 * @param {...(Node | string | null | undefined | false)} children - Children. A string becomes a text node.
 * @returns {HTMLElement} The element.
 */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  fill(el, attrs, children);
  return el;
}

/**
 * Make an SVG element.
 *
 * @param {string} tag - The tag name.
 * @param {Record<string, string | number | null | undefined> | null} [attrs] - Attributes.
 * @param {...(Node | string | null | undefined | false)} children - Children.
 * @returns {SVGElement} The element.
 */
export function svg(tag, attrs, ...children) {
  const el = /** @type {SVGElement} */ (document.createElementNS(SVG_NS, tag));
  fill(el, attrs, children);
  return el;
}

/**
 * @param {Element} el - The element to fill.
 * @param {Record<string, any> | null | undefined} attrs - Attributes.
 * @param {Array<Node | string | null | undefined | false>} children - Children.
 */
function fill(el, attrs, children) {
  for (const [name, value] of Object.entries(attrs ?? {})) {
    if (value === false || value === null || value === undefined) {
      continue;
    }
    if (name === "text") {
      el.textContent = visible(value);
    } else if (name === "class") {
      el.setAttribute("class", String(value));
    } else {
      el.setAttribute(name, value === true ? "" : name === "aria-label" ? visible(value) : String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) {
      continue;
    }
    el.append(typeof child === "string" ? document.createTextNode(visible(child)) : child);
  }
}

/**
 * Remove every child of an element.
 *
 * @param {Element} el - The element.
 * @returns {Element} The same element.
 */
export function clear(el) {
  el.replaceChildren();
  return el;
}

/**
 * Move focus to an element that is not normally focusable (a heading or a card), without scrolling it under the top of the page.
 *
 * @param {HTMLElement | null} el - The element.
 */
export function focusTo(el) {
  if (el === null) {
    return;
  }
  if (!el.hasAttribute("tabindex")) {
    el.setAttribute("tabindex", "-1");
  }
  el.focus({ preventScroll: false });
}
