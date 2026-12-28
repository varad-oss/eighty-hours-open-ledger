// The private facts the chat hands the runtime with each turn (`sly_data`): the review month, and nothing else.
// sly_data is never put in a model's prompt. The wallet's network says which of it a partner network may receive
// (`allow.to_downstream.sly_data` in hours_wallet.hocon), and the proof page shows both from this same function.

/** The fields the chat puts in `sly_data`. */
export const CHAT_SLY_FIELDS = Object.freeze(/** @type {string[]} */ (["review_month"]));

/**
 * @param {unknown} notice - What the wallet read from the notice (`period.start` is the first day of the review month).
 * @returns {Record<string, string>} `{ review_month: "YYYY-MM" }`, or nothing when no notice was read.
 */
export function chatSlyData(notice) {
  const start = /** @type {any} */ (notice)?.period?.start;
  return typeof start === "string" && /^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(start) ? { review_month: start.slice(0, 7) } : {};
}
