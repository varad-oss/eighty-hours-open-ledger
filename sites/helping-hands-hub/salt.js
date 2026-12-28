// The counterfeit page's commitment salt, on its own so that the script which registers the demo's commitment
// (scripts/demo-identity.mjs) computes exactly what the page sends.

import { b64u, sha256Bytes } from "./ledger/crypto.js";

/**
 * The salt for one member and month, the same every time. The issuer keeps one statement per member and month and
 * one commitment for it, so a new random salt on each click would replace the statement every time.
 *
 * @param {string} rosterId - The member ID.
 * @param {string} month - `YYYY-MM`.
 * @returns {Promise<string>} 16 bytes as unpadded base64url.
 */
export async function certificateSalt(rosterId, month) {
  const digest = await sha256Bytes(`helping-hands-hub salt v1|${rosterId}|${month}`);
  return b64u.encode(digest.slice(0, 16));
}
