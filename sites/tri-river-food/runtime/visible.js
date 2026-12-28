// Changed by Open Ledger (patches/wallet/0006): a new file.
// Characters that reorder or hide text (U+202E and the like) are shown as [U+202E], so a card, a dialog or a list says
// what is really there. Joiners that some scripts and emoji need are left alone.
const HIDDEN = /[\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/**
 * @param {unknown} text - Text from a partner, a model or a file.
 * @returns {string} The text with every hidden or direction-changing character named in place.
 */
export function visible(text) {
  return String(text ?? "").replace(HIDDEN, (c) => `[U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}]`);
}
