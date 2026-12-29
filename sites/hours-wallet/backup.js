// An encrypted copy of everything the wallet keeps, for a lost or new phone. Made and opened on the device: AES-256-GCM,
// with a key from the member's passphrase (PBKDF2, SHA-256). The passphrase is never stored, so nobody can recover it.

import { VAULT_FIELDS } from "./vault.js";

const FORMAT = "hours-wallet-backup.v1";
const ROUNDS = 600_000;
const MAX_FILE_CHARS = 4_000_000;

/** The shortest passphrase accepted. */
export const MIN_PASSPHRASE = 12;

/** @param {Uint8Array} bytes @returns {string} Base64. */
function encode(bytes) {
  let text = "";
  for (const b of bytes) {
    text += String.fromCharCode(b);
  }
  return btoa(text);
}

/** @param {string} text @returns {Uint8Array<ArrayBuffer>} The bytes. */
const decode = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/**
 * @param {string} passphrase - What the member typed.
 * @param {Uint8Array<ArrayBuffer>} salt - The file's salt.
 * @returns {Promise<CryptoKey>} The key.
 */
async function keyFor(passphrase, salt) {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: ROUNDS }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/**
 * @param {Record<string, unknown>} record - Everything in the vault.
 * @param {string} passphrase - At least MIN_PASSPHRASE characters.
 * @returns {Promise<string>} The backup file.
 */
export async function makeBackup(record, passphrase) {
  if (passphrase.length < MIN_PASSPHRASE) {
    throw new RangeError("passphrase_short");
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyFor(passphrase, salt);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(FORMAT) }, key, new TextEncoder().encode(JSON.stringify(record)));
  return JSON.stringify({ v: FORMAT, salt: encode(salt), iv: encode(iv), data: encode(new Uint8Array(sealed)) });
}

/**
 * Open a backup. Nothing is saved here: the caller asks the member first.
 *
 * @param {string} text - The file.
 * @param {string} passphrase - The member's passphrase.
 * @returns {Promise<{ ok: true, record: Record<string, any> } | { ok: false, reason: "not_a_backup" | "wrong_passphrase" }>} What it holds, or why not.
 */
export async function openBackup(text, passphrase) {
  /** @type {any} */
  let file;
  try {
    file = text.length > MAX_FILE_CHARS ? null : JSON.parse(text);
    if (file?.v !== FORMAT || [file.salt, file.iv, file.data].some((part) => typeof part !== "string")) {
      return { ok: false, reason: "not_a_backup" };
    }
    file = { salt: decode(file.salt), iv: decode(file.iv), data: decode(file.data) };
  } catch {
    return { ok: false, reason: "not_a_backup" };
  }
  try {
    const key = await keyFor(passphrase, file.salt);
    const open = await crypto.subtle.decrypt({ name: "AES-GCM", iv: file.iv, additionalData: new TextEncoder().encode(FORMAT) }, key, file.data);
    const record = JSON.parse(new TextDecoder().decode(open));
    if (typeof record !== "object" || record === null || Array.isArray(record) || Object.keys(record).some((k) => !VAULT_FIELDS.includes(k))) {
      return { ok: false, reason: "not_a_backup" };
    }
    return { ok: true, record };
  } catch {
    // A changed file and a wrong passphrase look the same: the seal does not open.
    return { ok: false, reason: "wrong_passphrase" };
  }
}
