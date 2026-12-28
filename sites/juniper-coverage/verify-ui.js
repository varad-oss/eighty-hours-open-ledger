// The verify page's DOM code. Every word on the page is set with `textContent` or created from a
// fixed tag with `createElement`; nothing is ever parsed as HTML (there is no innerHTML, outerHTML,
// insertAdjacentHTML or document.write anywhere in this site), so a hostile reason, claim or case
// reference cannot add markup. Reasons are already fixed sentences (ledger/verdict-view.js) and claim
// values are cleaned and shortened there; this file only places them.
//
// Browser-safe: it uses only the `document` it is given.

/**
 * @typedef {import("./ledger/verdict-view.js").VerdictView} VerdictView
 * @typedef {import("./ledger/verdict-view.js").ClaimRow} ClaimRow
 */

/**
 * The page elements this code fills in.
 *
 * @typedef {object} Slots
 * @property {Element} summary - The summary box; gets `data-state`.
 * @property {Element} headline - The one-sentence result.
 * @property {Element} [note] - One more line under it (what a passing statement replaced); hidden when there is none.
 * @property {Element} checks - The ordered list of checks.
 * @property {Element} claimBox - The box around the claimed details; gets `data-trust`.
 * @property {Element} claimList - The description list of claimed details.
 */

const MESSAGE_STATES = new Set(["working", "pending", "error", "empty"]);
const MARKS = Object.freeze({
  true: ["✓", "passed"],
  false: ["✗", "failed"],
  pending: ["…", "waiting"],
  not_checked: ["–", "not checked here"],
  // A genuine statement that a newer one replaced: not a failure, and it still does not count.
  replaced: ["!", "replaced"],
  not_run: ["–", "not run"],
});

/**
 * @param {Document} doc - The document.
 * @param {string} tag - A fixed tag name.
 * @param {string} [className] - A fixed class name.
 * @param {string} [text] - Text content.
 * @returns {HTMLElement} The new element.
 */
function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) {
    node.setAttribute("class", className);
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

/**
 * @param {Slots} slots - The page's elements.
 * @param {string} [text] - The line under the headline, when there is one.
 * @returns {void}
 */
function showNote(slots, text) {
  if (slots.note === undefined || slots.note === null) {
    return;
  }
  slots.note.textContent = text ?? "";
  if (text) {
    slots.note.removeAttribute("hidden");
  } else {
    slots.note.setAttribute("hidden", "");
  }
}

/**
 * Show a fixed message in place of any result: working, waiting for a statement, or an error.
 *
 * @param {Document} doc - The document.
 * @param {Slots} slots - The page's elements.
 * @param {"working" | "pending" | "error" | "empty"} state - What kind of message it is.
 * @param {string} text - The message (a fixed sentence from the page's own code).
 * @returns {void}
 */
export function renderMessage(doc, slots, state, text) {
  if (!MESSAGE_STATES.has(state)) {
    throw new TypeError("renderMessage: unknown state");
  }
  slots.summary.setAttribute("data-state", state);
  slots.headline.textContent = text;
  showNote(slots);
  slots.checks.replaceChildren();
  slots.claimList.replaceChildren();
  slots.claimBox.setAttribute("data-trust", "none");
}

/**
 * Show a verdict: the summary, one line per check with its fixed reasons, and the claimed details.
 *
 * @param {Document} doc - The document.
 * @param {Slots} slots - The page's elements.
 * @param {VerdictView} view - From `describeVerdict`.
 * @param {ClaimRow[]} claim - From `describeClaim`.
 * @returns {void}
 */
export function renderChecked(doc, slots, view, claim) {
  slots.summary.setAttribute("data-state", view.state);
  slots.headline.textContent = view.headline;
  showNote(slots, view.note);
  slots.checks.replaceChildren(
    ...view.rows.map((row) => {
      const key = row.notChecked ? "not_checked" : row.replaced ? "replaced" : row.notRun ? "not_run" : row.ok === null ? "pending" : row.ok ? "true" : "false";
      const [mark, word] = MARKS[/** @type {keyof typeof MARKS} */ (key)];
      const item = el(doc, "li");
      item.setAttribute("data-check", row.id);
      item.setAttribute("data-ok", key);
      const markEl = el(doc, "span", "mark", mark);
      markEl.setAttribute("aria-hidden", "true");
      item.append(markEl, el(doc, "code", "check-id", row.id), el(doc, "span", "check-label", ` ${row.label} `), el(doc, "strong", "check-state", word));
      if (row.notes.length > 0) {
        const notes = el(doc, "ul", "notes");
        notes.append(...row.notes.map((note) => el(doc, "li", undefined, note)));
        item.append(notes);
      }
      return item;
    }),
  );
  slots.claimList.replaceChildren(
    ...claim.flatMap((row) => [el(doc, "dt", undefined, row.label), el(doc, "dd", undefined, row.value)]),
  );
  slots.claimBox.setAttribute("data-trust", view.state === "pass" ? "confirmed" : "unconfirmed");
}
