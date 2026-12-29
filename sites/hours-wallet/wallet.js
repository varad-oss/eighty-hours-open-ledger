// The wallet's logic. No page, no model: code decides.
//
// Everything a member does here is a method on `Wallet`: read the notice, ask the state, ask an
// organization for a signed statement, check every statement, run the state's published rules and fill in
// the state's form. The page's buttons and the assistant's site actions call these same methods.
//
// What this class guarantees (each has a test):
//  * Statements are checked with `verifyBundle`, through a context built only by `createVerifyContext`
//    from Juniper's pinned trust anchors. Vouchers come from those anchors, never from an issuer or from a
//    pasted bundle. Missing or malformed anchors fail closed: nothing is counted.
//  * Verified statements are de-duplicated by nonce before the rules run.
//  * The rules hash is pinned on first load (pinnedHash undefined), and a changed bundle asks the member again.
//  * Only origins in `allowedPeers` are ever contacted, and only after a clear request from the member.
//  * An organization is sent the member's roster ID, their code, a commitment and a period. The state is sent the
//    case reference. Neither is sent the name.
//  * A verdict's own text is never shown: the view comes from the ledger's fixed copy.

import { anchorsMatchPin, createVerifyContext, fetchPublicJson, findIssuer, validateAnchors, vouchersFor } from "./ledger/anchors.js";
import { memberSalt, subjectCommitment } from "./ledger/attest.js";
import { canonicalize } from "./ledger/canonical.js";
import { b64u, sha256Bytes, sha256Hex, verifyDetached } from "./ledger/crypto.js";
import { renderAttestationRows, renderForm } from "./ledger/form.js";
import { parseNotice } from "./ledger/notice.js";
import { buildQrFragment } from "./ledger/qr.js";
import { evaluate, loadBundle } from "./ledger/rules.js";
import { cleanText, describeVerdict, heldByNetwork } from "./ledger/verdict-view.js";
import { verifyBundle } from "./ledger/verify.js";
import { MAX_PASTE_CHARS, MAX_STATEMENTS } from "./config.js";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_TEXT_BYTES = 1_000_000;
const MAX_NONCE_CHARS = 100;
/** The refusals an organization names that the page has words for, and what else a status means. */
const ISSUE_REASONS = Object.freeze(["bad_code", "rebind_limit_reached", "commitment_not_registered", "rebind_rate_limited", "too_many_attempts"]);
const ISSUE_STATUS = Object.freeze({ 403: "bad_code", 429: "too_many_attempts" });

/**
 * @param {unknown} value - Any value.
 * @returns {value is Record<string, any>} True for a plain object.
 */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {Uint8Array} bytes - Bytes.
 * @returns {string} Standard base64.
 */
function base64(bytes) {
  let text = "";
  for (const byte of bytes) {
    text += String.fromCharCode(byte);
  }
  return btoa(text);
}

/**
 * Turn a verdict's `reason` into plain tokens a table can look up. Anything that is not a short lowercase
 * token becomes "?", so no text a hostile sender influenced is ever kept.
 *
 * @param {unknown} reason - A check's `reason`.
 * @returns {string[]} At most five tokens.
 */
function safeTokens(reason) {
  if (typeof reason !== "string") {
    return [];
  }
  return reason.slice(0, 300).split(",").slice(0, 5).map((token) => (/^(skipped:[a-z_]{1,24}|[a-z][a-z_0-9/]{0,40})$/.test(token) ? token : "?"));
}

/**
 * Why an organization refused, from fixed names only, and how long it asked to be left alone.
 *
 * @param {{ status: number, json: any, retryAfter: string | null }} answer - What it answered.
 * @returns {{ ok: false, reason: string, retryAfter?: number }} The refusal; `retryAfter` is in seconds.
 */
function issueRefusal({ status, json, retryAfter }) {
  const named = ISSUE_REASONS.includes(json?.error) ? json.error : undefined;
  const reason = named ?? (Object.hasOwn(ISSUE_STATUS, status) ? ISSUE_STATUS[/** @type {403} */ (status)] : "issuer_error");
  const seconds = /^\d{1,9}$/.test(retryAfter ?? "") ? Number(retryAfter) : 0;
  return { ok: false, reason, ...(status === 429 && seconds > 0 ? { retryAfter: seconds } : {}) };
}

/**
 * Whether a check passed, failed or was not checked. A check that did not run (it was skipped because an earlier one failed),
 * or whose key could not be fetched because the issuer is not one the state recognizes, was not checked: that is not a failure of
 * the check itself. Anything else that did not pass failed. Nothing here makes a statement count: the verdict still decides.
 *
 * @param {{ ok: boolean, reason?: unknown }} check - One check of the verdict.
 * @param {boolean} unrecognized - True when the issuer is not pinned in Juniper's anchors.
 * @returns {"passed" | "failed" | "not_checked"} The status.
 */
function checkStatus(check, unrecognized) {
  if (check.ok === true) {
    return "passed";
  }
  const tokens = safeTokens(check.reason);
  if (tokens.length > 0 && tokens.every((t) => t.startsWith("skipped:") || (unrecognized && t === "key_unavailable"))) {
    return "not_checked";
  }
  return "failed";
}

/**
 * Whether the verifier says a newer statement for the same month replaced this one: a `superseded` check that ran and did
 * not pass, or a `superseded` reason on any check. A statement whose signature did not pass is never called replaced.
 *
 * @param {{ checks?: Array<{ id?: unknown, ok?: unknown, reason?: unknown }> }} verdict - A failed verdict.
 * @returns {boolean} True when it was replaced.
 */
function replaced(verdict) {
  const checks = Array.isArray(verdict.checks) ? verdict.checks : [];
  if (checks.some((c) => c.id === "signature" && c.ok !== true)) {
    return false;
  }
  return checks.some((c) => {
    const tokens = safeTokens(c.reason);
    return c.ok !== true && (tokens.includes("superseded") || (c.id === "superseded" && !tokens.some((t) => t.startsWith("skipped:"))));
  });
}

/**
 * The card a statement gets. Only "counted" adds hours.
 *
 * @param {any} verdict - The verifier's verdict, or null when nothing could be checked.
 * @param {{ subject: "match" | "mismatch", inMonth: boolean, pinned: boolean }} facts - Whether it is this member's, in the notice's month, and from an issuer the state trusts.
 * @returns {"counted" | "unchecked" | "failed" | "not_recognized" | "superseded" | "held" | "unmatched" | "wrong_month"} The state.
 */
export function statementState(verdict, { subject, inMonth, pinned }) {
  if (verdict === null) {
    return "unchecked";
  }
  if (verdict.ok !== true) {
    // Nobody the state trusts vouches for this website: say that, rather than "failed".
    return !pinned ? "not_recognized" : replaced(verdict) ? "superseded" : heldByNetwork(verdict.checks) ? "held" : "failed";
  }
  return subject !== "match" ? "unmatched" : !inMonth ? "wrong_month" : "counted";
}

/**
 * Keep the first statement for each nonce.
 *
 * @param {any[]} statements - Stored statements.
 * @returns {any[]} The statements with a usable nonce, once each, in order.
 */
function uniqueByNonce(statements) {
  const seen = new Set();
  /** @type {any[]} */
  const kept = [];
  for (const statement of statements) {
    const nonce = statement?.bundle?.attestation?.nonce;
    if (typeof nonce !== "string" || nonce === "" || seen.has(nonce)) {
      continue;
    }
    seen.add(nonce);
    kept.push(statement);
  }
  return kept;
}

/**
 * What the wallet needs from its surroundings.
 *
 * @typedef {object} WalletOptions
 * @property {{ profile: string, juniperOrigin: string, stateEndpoint: string, allowedPeers: readonly string[], stateCopy?: string }} config - Where the neighbours are, and where this wallet keeps its own copy of the state's public files.
 * @property {import("./vault.js").Vault} vault - The member's saved facts.
 * @property {typeof fetch} [fetchImpl] - Used for every request. Default the global `fetch`.
 * @property {() => Date} [now] - The clock. Default the real time.
 */

/** The member's wallet. */
export class Wallet {
  #config;

  #fetch;

  #now;

  /** @type {any} */
  #anchors = null;

  /** @type {string} */
  #trustReason = "not_loaded";

  /** @type {any} */
  #manifest = null;

  /** Where the state's public files are read from: the state's site, or this wallet's own copy of them. */
  #stateBase = "";

  /** Whether the files in use are this wallet's own copy, so that nobody was contacted yet. */
  #ownCopy = false;

  /** @type {{ program: string, bundle: any, hash: string, changed: boolean, firstLoad: boolean } | null} */
  #rules = null;

  /** @type {string | null} */
  #formTemplate = null;

  /** @type {any[]} */
  #results = [];

  /** @type {{ html: string, hash: string, attestation_hashes: string[], gen: number } | null} */
  #form = null;

  /** Bumped by every change to the notice, the statements, the state's records, the trust or the rules. Work that started under an older number is discarded. */
  #gen = 0;

  /** The generation `#results` were computed for. */
  #resultsGen = -1;

  /** @type {Promise<unknown>} The queue that keeps `verifyAll` runs one at a time. */
  #verifyQueue = Promise.resolve();

  /** Aborts every request still waiting, when the member deletes their data. */
  #abort = new AbortController();

  /** @param {WalletOptions} options - The inputs. */
  constructor({ config, vault, fetchImpl = globalThis.fetch.bind(globalThis), now = () => new Date() }) {
    this.#config = config;
    this.vault = vault;
    this.#fetch = fetchImpl;
    this.#now = now;
  }

  /** The member's vault. */
  vault;

  /** Load the vault. */
  async init() {
    await this.vault.load();
  }

  /** @returns {number} The current generation (see `#gen`). */
  generation() {
    return this.#gen;
  }

  /** Something the results or the form depend on changed: forget both, and let older work know. */
  #bump() {
    this.#gen += 1;
    this.#results = [];
    this.#resultsGen = -1;
    this.#form = null;
  }

  /** Another tab changed the saved record: read it and forget what was derived from the old one. */
  async syncFromVault() {
    await this.vault.refresh();
    this.#bump();
    if (this.#ownCopy && this.noticeSummary() !== null) {
      await this.loadTrust(); // The member read a notice in the other tab.
    }
  }

  /** Stop every request that is waiting and forget what was derived (another tab deleted the data). */
  abortRequests() {
    this.#abort.abort();
    this.#bump();
  }

  /** @returns {AbortSignal} A signal that fires after the time limit or when the member deletes their data. */
  #signal() {
    return AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), this.#abort.signal]);
  }

  /** @returns {string} What a request about the notice depends on: the same for as long as the case, program and month are. */
  noticeKey() {
    return this.#noticeKey();
  }

  /** @returns {string} What a receipt request depends on: the notice, and the statements held. */
  formKey() {
    return `${this.#noticeKey()}|${(this.vault.get("statements") ?? []).map((/** @type {any} */ s) => s.bundle?.sig ?? "").join(",")}`;
  }

  /** @returns {string} A key for the notice's case, program and month (empty without a notice). */
  #noticeKey() {
    const n = this.noticeSummary();
    return n === null ? "" : `${n.case_ref}|${n.program}|${n.period.start}|${n.period.end}`;
  }

  // ---------------------------------------------------------------------------------- requests

  /**
   * @param {string} origin - A URL or origin.
   * @returns {boolean} True when it is one of the manifest's allowed peers.
   */
  isAllowedPeer(origin) {
    try {
      return this.#config.allowedPeers.includes(new URL(origin).origin);
    } catch {
      return false;
    }
  }

  /**
   * A plain GET: no cookies, no referrer, no redirects, no cache, a time limit and a size cap.
   *
   * @param {string} url - An http(s) URL on an allowed peer.
   * @returns {Promise<string>} The body text. Throws Error for a refused origin, a non-2xx answer or a body that is too large.
   */
  async #getText(url) {
    const own = typeof this.#config.stateCopy === "string" && url.startsWith(this.#config.stateCopy);
    if (!own && !this.isAllowedPeer(url)) {
      throw new Error("origin_not_allowed");
    }
    const response = await this.#fetch(url, { method: "GET", credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal: this.#signal() });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const text = await response.text();
    if (text.length > MAX_TEXT_BYTES) {
      throw new Error("response too large");
    }
    return text;
  }

  /**
   * @param {string} url - A public JSON document on an allowed peer.
   * @returns {Promise<any>} The parsed document.
   */
  async #getJson(url) {
    return JSON.parse(await this.#getText(url));
  }

  /**
   * @param {string} url - A POST target on an allowed peer.
   * @param {unknown} body - The JSON body.
   * @returns {Promise<{ status: number, json: any, retryAfter: string | null }>} The status, the parsed body (null when it is not JSON) and the Retry-After header.
   */
  async #postJson(url, body) {
    const response = await this.#fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal: this.#signal(),
    });
    const text = await response.text();
    /** @type {any} */
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, json, retryAfter: response.headers?.get("retry-after") ?? null };
  }

  // ---------------------------------------------------------------------------------- trust and rules

  /**
   * Load Juniper's manifest, trust anchors, rules and form. Anything missing or malformed leaves the
   * wallet unable to count a statement (it fails closed). Never throws.
   *
   * With `ownCopy` the files are the copy this wallet is published with (scripts/sync-state-copy.mjs), so no other site
   * is contacted. The same checks run on them. The page starts that way, and asks the state itself once the member
   * reads a notice (readNotice), which the page says next to the button.
   *
   * @param {{ ownCopy?: boolean }} [options] - Which files to use.
   * @returns {Promise<{ ok: boolean, reason?: string }>} The trust status.
   */
  async loadTrust({ ownCopy = false } = {}) {
    this.#bump();
    this.#anchors = null;
    this.#rules = null;
    this.#formTemplate = null;
    this.#ownCopy = ownCopy && typeof this.#config.stateCopy === "string";
    const base = this.#ownCopy ? this.#config.stateCopy : `${this.#config.juniperOrigin}/`;
    this.#stateBase = base;
    try {
      this.#manifest = await this.#getJson(`${base}${this.#ownCopy ? "manifest" : "agent-manifest"}.json`);
      const path = this.#manifest?.trust?.anchors?.[this.#config.profile];
      const anchors = await this.#getJson(new URL(path, base).href);
      const shape = validateAnchors(anchors);
      if (!shape.ok || anchors.juniper_origin !== this.#config.juniperOrigin) {
        this.#trustReason = "anchors_invalid";
        return this.trustStatus();
      }
      // The list must be the one this page was built with (security finding S5): a changed data file is not believed.
      if (!(await anchorsMatchPin(anchors, this.#config.profile))) {
        this.#trustReason = "anchors_changed";
        return this.trustStatus();
      }
      this.#anchors = anchors;
      this.#trustReason = "ok";
    } catch {
      this.#trustReason = "anchors_unavailable";
      return this.trustStatus();
    }
    await this.#loadRules(this.noticeSummary()?.program ?? "medicaid");
    await this.#loadForm();
    this.#bump();
    return this.trustStatus();
  }

  /** @returns {Array<{ origin: string, network: string, name: string, kind: string }>} The organizations Juniper recognizes (empty when the anchors are not loaded), with their pinned names. */
  issuers() {
    return this.#anchors === null ? [] : this.#anchors.issuers.map((/** @type {any} */ i) => ({ origin: i.origin, network: i.network, name: cleanText(i.name, 80), kind: i.kind }));
  }

  /** @returns {string} The origin of the state's records service (where the case reference and the receipt request go). */
  stateOrigin() {
    return new URL(this.#config.stateEndpoint).origin;
  }

  /** @returns {{ ok: boolean, reason?: string }} Whether the trust anchors are loaded and well formed. */
  trustStatus() {
    return this.#trustReason === "ok" ? { ok: true } : { ok: false, reason: this.#trustReason };
  }

  /**
   * @param {string} program - "medicaid" or "snap".
   * @returns {Promise<void>} Loads the published bundle, checks its published fingerprint and compares it with the pin.
   */
  async #loadRules(program) {
    this.#rules = null;
    const entry = this.#manifest?.rules?.[program];
    if (!isRecord(entry) || typeof entry.path !== "string") {
      return;
    }
    try {
      const text = await this.#getText(new URL(entry.path, this.#stateBase).href);
      const integrity = `sha256-${base64(await sha256Bytes(text))}`;
      if (integrity !== entry.integrity) {
        return;
      }
      const pins = this.vault.get("rules_pin") ?? {};
      const pinned = typeof pins[program] === "string" ? pins[program] : undefined;
      // On the first load there is no pin: pass undefined, not null.
      const loaded = await loadBundle(JSON.parse(text), pinned);
      if (loaded.hash !== entry.bundle_hash) {
        return;
      }
      this.#rules = { program, bundle: loaded.bundle, hash: loaded.hash, changed: loaded.changed, firstLoad: pinned === undefined };
      // Only rules the state itself gave are remembered as the ones the member saw.
      if (pinned === undefined && !this.#ownCopy) {
        await this.vault.set("rules_pin", { ...pins, [program]: loaded.hash });
      }
    } catch {
      this.#rules = null;
    }
  }

  /** @returns {Promise<void>} Fetches the state's form template and checks its published fingerprint. */
  async #loadForm() {
    const entry = this.#manifest?.form;
    try {
      const text = await this.#getText(new URL(entry.path, this.#stateBase).href);
      this.#formTemplate = `sha256-${base64(await sha256Bytes(text))}` === entry.integrity ? text : null;
    } catch {
      this.#formTemplate = null;
    }
  }

  /**
   * @returns {{ loaded: boolean, program?: string, name?: string, version?: string, hash?: string, changed: boolean, firstLoad: boolean, requirement?: number }} What the wallet knows about the published rules.
   */
  rulesStatus() {
    const r = this.#rules;
    if (r === null) {
      return { loaded: false, changed: false, firstLoad: false };
    }
    return { loaded: true, program: r.program, name: cleanText(r.bundle.name), version: cleanText(r.bundle.version, 12), hash: r.hash, changed: r.changed, firstLoad: r.firstLoad, requirement: r.bundle.requirement_hours_per_month };
  }

  /** The member agrees to the changed rules: pin the new hash. */
  async acceptRules() {
    if (this.#rules === null) {
      return;
    }
    const pins = this.vault.get("rules_pin") ?? {};
    await this.vault.set("rules_pin", { ...pins, [this.#rules.program]: this.#rules.hash });
    this.#rules = { ...this.#rules, changed: false };
    this.#bump();
  }

  // ---------------------------------------------------------------------------------- notice and state

  /**
   * Read a notice with the deterministic parser. Nothing is kept unless every fact was found.
   *
   * @param {string} text - The notice text the member pasted.
   * @returns {Promise<{ ok: boolean, missing: string[] }>} The result.
   */
  async readNotice(text) {
    const parsed = parseNotice(text);
    if (!parsed.ok) {
      return { ok: false, missing: parsed.missing };
    }
    const key = (/** @type {any} */ d) => (d.notice && d.case_ref ? `${d.case_ref}|${d.notice.program}|${d.notice.period.start}|${d.notice.period.end}` : "");
    // One save for everything: a notice for another case, program or month must not keep the old one's answers.
    await this.vault.transaction((d) => {
      const changed = key(d) !== `${parsed.case_ref}|${parsed.program}|${parsed.period?.start}|${parsed.period?.end}`;
      d.notice = { program: parsed.program, period: parsed.period, deadline: parsed.deadline };
      d.case_ref = parsed.case_ref;
      if (changed) {
        delete d.state_records;
        delete d.consents;
        delete d.receipt;
        delete d.declaration;
        delete d.sent;
      }
    });
    this.#bump();
    if (this.#ownCopy) {
      await this.loadTrust();
    } else if (parsed.program !== this.#rules?.program) {
      await this.#loadRules(/** @type {string} */ (parsed.program));
    }
    return { ok: true, missing: [] };
  }

  /** @returns {{ program: string, period: { start: string, end: string }, deadline: string, case_ref: string } | null} The notice's facts, or null before one was read. */
  noticeSummary() {
    const notice = this.vault.get("notice");
    const caseRef = this.vault.get("case_ref");
    return isRecord(notice) && typeof caseRef === "string" ? { ...notice, case_ref: caseRef } : null;
  }

  /**
   * Ask the state's records service what it already knows. Sends the case reference and nothing else.
   *
   * @returns {Promise<{ ok: boolean, reason?: string, income_monthly?: number | null, exemption_on_file?: string | null }>} The state's answer.
   */
  async fetchStateRecords() {
    const notice = this.noticeSummary();
    if (notice === null) {
      return { ok: false, reason: "needs_notice" };
    }
    if (!this.isAllowedPeer(this.#config.stateEndpoint)) {
      return { ok: false, reason: "origin_not_allowed" };
    }
    const key = this.#noticeKey();
    try {
      const { status, json } = await this.#postJson(this.#config.stateEndpoint, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "state_records_lookup", arguments: { case_ref: notice.case_ref } } });
      const text = json?.result?.content?.[0]?.text;
      if (status !== 200 || typeof text !== "string") {
        return { ok: false, reason: status === 429 || json?.error?.code === -32029 ? "too_many_attempts" : "state_unavailable" };
      }
      const record = JSON.parse(text);
      const income = typeof record.income_monthly === "number" ? record.income_monthly : null;
      const exemption = typeof record.exemption_on_file === "string" && record.exemption_on_file !== "" ? record.exemption_on_file : null;
      if (this.#noticeKey() !== key) {
        return { ok: false, reason: "notice_changed" };
      }
      await this.vault.set("state_records", { income_monthly: income, exemption_on_file: exemption });
      this.#bump();
      return { ok: true, income_monthly: income, exemption_on_file: exemption };
    } catch {
      return { ok: false, reason: "state_unavailable" };
    }
  }

  /** @returns {{ income_monthly: number | null, exemption_on_file: string | null } | null} What the state said, or null before it was asked. */
  stateRecords() {
    return this.vault.get("state_records") ?? null;
  }

  // ---------------------------------------------------------------------------------- statements

  /**
   * @returns {boolean} True when the notice is the demo's sample case, which every visitor shares (config.js).
   */
  isDemoNotice() {
    const caseRef = this.vault.get("case_ref");
    return typeof caseRef === "string" && caseRef === this.#config.demo?.caseRef;
  }

  /**
   * The salt for one issuer and month: made from the member secret, so a retry sends the same commitment
   * and each issuer gets a different one. For the demo's sample case the published demo secret stands in,
   * so every visitor sends the commitment the demo's organizations registered.
   *
   * @param {string} caseRef - The notice's case reference.
   * @param {string} origin - The issuer's origin.
   * @param {string} network - The issuer's network.
   * @param {string} periodStart - The period's first day.
   * @returns {Promise<string>} 16 bytes, unpadded base64url.
   */
  async #saltFor(caseRef, origin, network, periodStart) {
    // The private secret is made either way, so the vault is the same whichever case the notice is for.
    const own = await this.vault.memberSecret();
    const demo = this.#config.demo;
    return memberSalt(demo !== undefined && caseRef === demo.caseRef ? demo.secret : own, origin, network, periodStart);
  }

  /** @returns {any[]} The stored statements (copies). */
  statements() {
    return this.vault.get("statements") ?? [];
  }

  /**
   * @param {any} bundle - A statement bundle.
   * @param {"issuer" | "pasted"} source - Where it came from.
   * @param {string | undefined} salt - A salt, when known.
   * @returns {Promise<boolean>} True when it was added, false when its nonce is already there.
   */
  async #addStatement(bundle, source, salt) {
    const { vouchers: _ignored, ...rest } = bundle;
    const nonce = rest.attestation.nonce;
    let added = false;
    await this.vault.updateList("statements", (current) => {
      added = !current.some((x) => x?.bundle?.attestation?.nonce === nonce);
      return added ? [...current, { source, bundle: rest, ...(salt === undefined ? {} : { salt }) }] : current;
    });
    if (added) {
      this.#bump();
    }
    return added;
  }

  /**
   * Ask an organization for the member's signed statement for the notice's month.
   *
   * @param {{ origin: string, network: string, rosterId?: string, code?: string }} request - Who to ask. The id and code default to those the member typed (kept in the vault).
   * @returns {Promise<{ ok: boolean, reason?: string, retryAfter?: number, added?: boolean, kind?: string }>} Only short facts, never the statement.
   */
  async requestAttestation({ origin, network, rosterId, code }) {
    if (!this.isAllowedPeer(origin)) {
      return { ok: false, reason: "origin_not_allowed" };
    }
    if (this.#anchors === null) {
      return { ok: false, reason: "trust_unavailable" };
    }
    const issuer = findIssuer(this.#anchors, new URL(origin).origin, network);
    if (issuer === null) {
      return { ok: false, reason: "issuer_not_recognized" };
    }
    const notice = this.noticeSummary();
    if (notice === null) {
      return { ok: false, reason: "needs_notice" };
    }
    const id = rosterId;
    const secretCode = code;
    if (typeof id !== "string" || typeof secretCode !== "string" || id === "" || secretCode === "") {
      return { ok: false, reason: "needs_code" };
    }
    const key = this.#noticeKey();
    const salt = await this.#saltFor(notice.case_ref, issuer.origin, issuer.network, notice.period.start);
    const body = { roster_id: id, code: secretCode, period: notice.period, subject_commitment: await subjectCommitment(notice.case_ref, salt) };
    /** @type {{ status: number, json: any, retryAfter: string | null }} */
    let answer;
    try {
      answer = await this.#postJson(`${issuer.origin}${issuer.base_path}/issue`, body);
    } catch {
      // The request may have reached the issuer. Do not send it again by itself.
      return { ok: false, reason: "unknown_outcome" };
    }
    if (answer.status === 404) {
      return { ok: false, reason: answer.json?.error === "no_record_for_period" ? "no_record" : "unknown_member" };
    }
    if (answer.status !== 200) {
      return issueRefusal(answer);
    }
    const bundle = answer.json?.bundle;
    if (!Wallet.looksLikeStatement(bundle) || bundle.attestation.issuer_origin !== issuer.origin || bundle.attestation.issuer_network !== issuer.network) {
      return { ok: false, reason: "bad_statement" };
    }
    if (this.statements().length >= MAX_STATEMENTS) {
      return { ok: false, reason: "too_many_statements" };
    }
    if (this.#noticeKey() !== key) {
      return { ok: false, reason: "notice_changed" };
    }
    const added = await this.#addStatement(bundle, "issuer", salt);
    return { ok: true, added, kind: cleanText(bundle.attestation.kind, 12) };
  }

  /**
   * @param {unknown} value - Any value.
   * @returns {value is { attestation: Record<string, any>, sig: string, log: Record<string, any> }} True for the shape of a statement bundle (it is not checked here).
   */
  static looksLikeStatement(value) {
    return isRecord(value) && isRecord(value.attestation) && typeof value.sig === "string" && isRecord(value.log) && typeof value.attestation.nonce === "string" && value.attestation.nonce !== "" && value.attestation.nonce.length <= MAX_NONCE_CHARS;
  }

  /**
   * Add a statement the member pasted: the standard bundle JSON (`{attestation, sig, log}`, optionally
   * wrapped as `{bundle}` and with a `salt`). It is only stored. It counts only if every check passes.
   *
   * @param {string} text - What the member pasted.
   * @returns {Promise<{ ok: boolean, reason?: string, added?: boolean }>} The result.
   */
  async addPasted(text) {
    if (typeof text !== "string" || text.length > MAX_PASTE_CHARS) {
      return { ok: false, reason: "too_large" };
    }
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, reason: "not_json" };
    }
    const bundle = isRecord(parsed) && isRecord(parsed.bundle) ? parsed.bundle : parsed;
    if (!Wallet.looksLikeStatement(bundle)) {
      return { ok: false, reason: "not_a_statement" };
    }
    if (this.statements().length >= MAX_STATEMENTS) {
      return { ok: false, reason: "too_many_statements" };
    }
    let salt;
    try {
      salt = isRecord(parsed) && typeof parsed.salt === "string" ? parsed.salt : undefined;
      if (salt !== undefined) {
        b64u.decode(salt);
      }
    } catch {
      salt = undefined;
    }
    return { ok: true, added: await this.#addStatement(bundle, "pasted", salt) };
  }

  /**
   * Remove one statement from the wallet.
   *
   * @param {string} nonce - The statement's nonce.
   */
  async removeStatement(nonce) {
    await this.vault.updateList("statements", (current) => current.filter((s) => s?.bundle?.attestation?.nonce !== nonce));
    this.#bump();
  }

  // ---------------------------------------------------------------------------------- verification

  /**
   * Check every stored statement with the real verifier, against Juniper's pinned anchors. Duplicates
   * (same nonce) are dropped first. A statement counts only when all eight checks pass, it belongs to the
   * member's case reference, and it covers the notice's month.
   *
   * @returns {Promise<any[]>} One result per statement.
   */
  verifyAll() {
    const run = this.#verifyQueue.then(() => this.#verifyCurrent());
    this.#verifyQueue = run.catch(() => undefined);
    return run;
  }

  /** @returns {Promise<any[]>} The results for the current generation: a run that finds the wallet changed under it is thrown away and repeated. */
  async #verifyCurrent() {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const gen = this.#gen;
      const results = await this.#verifyOnce();
      if (gen === this.#gen) {
        this.#results = results;
        this.#resultsGen = gen;
        return structuredClone(results);
      }
    }
    return [];
  }

  /** @returns {Promise<any[]>} One result per stored statement, from one pass. */
  async #verifyOnce() {
    const notice = this.noticeSummary();
    const stored = uniqueByNonce(this.statements());
    /** @type {Map<string, Promise<any>>} */
    const memo = new Map();
    const fetchJson = (/** @type {string} */ url) => {
      if (!memo.has(url)) {
        memo.set(url, this.#fetchPeerJson(url));
      }
      return /** @type {Promise<any>} */ (memo.get(url));
    };
    const seenNonces = new Set();
    let priorHours = 0;
    /** @type {any[]} */
    const results = [];
    for (const statement of stored) {
      const result = await this.#verifyOne(statement, { notice, fetchJson, seenNonces, priorHours });
      if (result.counted) {
        seenNonces.add(result.nonce);
        priorHours += result.hours;
      }
      results.push(result);
    }
    return results;
  }

  /**
   * @param {string} url - A public JSON URL.
   * @returns {Promise<any>} The document, fetched only from an allowed peer.
   */
  #fetchPeerJson(url) {
    if (!this.isAllowedPeer(url)) {
      return Promise.reject(new Error("origin_not_allowed"));
    }
    return fetchPublicJson(url, { fetchImpl: this.#fetch });
  }

  /**
   * @param {any} statement - A stored statement.
   * @param {{ notice: ReturnType<Wallet["noticeSummary"]>, fetchJson: (url: string) => Promise<any>, seenNonces: Set<string>, priorHours: number }} run - This run's shared facts.
   * @returns {Promise<any>} The result for one statement.
   */
  async #verifyOne(statement, { notice, fetchJson, seenNonces, priorHours }) {
    const att = statement.bundle.attestation;
    const origin = typeof att.issuer_origin === "string" ? att.issuer_origin : "";
    const network = typeof att.issuer_network === "string" ? att.issuer_network : "";
    const pinnedIssuer = this.#anchors === null ? null : findIssuer(this.#anchors, origin, network);
    /** @type {any} */
    let verdict = null;
    if (this.#anchors !== null) {
      try {
        const ctx = createVerifyContext({ anchors: this.#anchors, fetchJson, now: this.#now(), seenNonces, priorHours });
        // Vouchers come from the relying party's anchors, never from the statement's sender.
        verdict = await verifyBundle({ ...statement.bundle, vouchers: vouchersFor(this.#anchors, origin, network) }, ctx);
      } catch {
        verdict = null;
      }
    }
    // The statement belongs to this member only if the commitment matches the case reference and a known salt.
    let subject = /** @type {"match" | "mismatch"} */ ("mismatch");
    let saltUsed;
    if (notice !== null && typeof att.subject_commitment === "string" && att.period?.start) {
      const candidates = [statement.salt, pinnedIssuer === null ? undefined : await this.#saltFor(notice.case_ref, origin, network, att.period.start)];
      for (const salt of candidates) {
        try {
          if (typeof salt === "string" && (await subjectCommitment(notice.case_ref, salt)) === att.subject_commitment) {
            subject = "match";
            saltUsed = salt;
            break;
          }
        } catch {
          // A malformed salt never matches.
        }
      }
    }
    const view = describeVerdict(verdict, subject);
    const start = typeof att.period?.start === "string" ? att.period.start : "";
    const end = typeof att.period?.end === "string" ? att.period.end : "";
    const inMonth = notice !== null && start >= notice.period.start && end <= notice.period.end && start !== "";
    const verified = verdict !== null && verdict.ok === true;
    const counted = verified && subject === "match" && inMonth;
    const state = statementState(verdict, { subject, inMonth, pinned: pinnedIssuer !== null });
    const kind = att.kind === "exemption" ? "exemption" : "hours";
    return {
      nonce: att.nonce,
      // For the seal on its card. Empty unless the signature passed, so a forged statement never gets one.
      seal: verdict !== null && verdict.checks.some((/** @type {any} */ c) => c.id === "signature" && c.ok === true) && typeof statement.bundle.sig === "string" ? statement.bundle.sig : "",
      source: statement.source,
      state,
      counted,
      kind,
      hours: kind === "hours" && typeof att.hours === "number" && Number.isSafeInteger(att.hours) && att.hours >= 0 ? att.hours : 0,
      category: kind === "exemption" ? cleanText(att.exemption_category, 40) : "",
      activity: kind === "hours" ? cleanText(att.activity_type, 40).replaceAll("_", " ") : "",
      name: pinnedIssuer === null ? null : cleanText(pinnedIssuer.name, 80),
      network: pinnedIssuer === null ? "" : pinnedIssuer.network,
      host: cleanText(origin.replace(/^https?:\/\//, ""), 60),
      period: { start: cleanText(start, 10), end: cleanText(end, 10) },
      contact: [cleanText(att.point_of_contact?.name, 40), cleanText(att.point_of_contact?.phone, 20)].filter((p) => p !== "").join(", "),
      salt: saltUsed ?? null,
      verdictChecks: verdict === null ? [] : verdict.checks.map((/** @type {any} */ c) => ({ id: c.id, ok: c.ok, tokens: safeTokens(c.reason), status: checkStatus(c, pinnedIssuer === null) })),
      view,
    };
  }

  /** @returns {any[]} The results of the latest `verifyAll` (copies). */
  results() {
    return this.#resultsGen === this.#gen ? structuredClone(this.#results) : [];
  }

  // ---------------------------------------------------------------------------------- rules

  /**
   * Run the state's published rules on the verified, de-duplicated facts.
   *
   * @returns {{ ok: boolean, reason?: string, evaluation?: any, rules?: any, counted?: any[] }} The evaluation, or why there is none.
   */
  evaluateRules() {
    const notice = this.noticeSummary();
    if (notice === null) {
      return { ok: false, reason: "needs_notice" };
    }
    if (this.#rules === null) {
      return { ok: false, reason: "rules_unavailable" };
    }
    if (this.#rules.changed) {
      return { ok: false, reason: "rules_changed" };
    }
    if (this.#rules.program !== "medicaid" || this.#manifest?.rules?.[this.#rules.program]?.status !== "published") {
      return { ok: false, reason: "rules_not_published" };
    }
    if (this.#resultsGen !== this.#gen) {
      return { ok: false, reason: "needs_check" };
    }
    // De-duplicate by nonce once more, so a repeated statement can never count twice.
    const counted = uniqueByNonce(this.#results.filter((r) => r.counted).map((r) => ({ bundle: { attestation: { nonce: r.nonce } }, r }))).map((x) => x.r);
    /** @type {any[]} */
    const verified = counted.map((r) => (r.kind === "exemption" ? { kind: "exemption", exemption_category: r.category } : { kind: "hours", hours: r.hours, activity_type: r.activity.replaceAll(" ", "_") }));
    const state = this.stateRecords();
    /** @type {Record<string, unknown>} */
    const stateRecords = {};
    if (state !== null && typeof state.income_monthly === "number") {
      stateRecords.income_monthly = state.income_monthly;
    }
    if (state !== null && typeof state.exemption_on_file === "string") {
      stateRecords.exemption_on_file = state.exemption_on_file;
    }
    const evaluation = evaluate(this.#rules.bundle, { period: notice.period, verified, stateRecords });
    return { ok: true, evaluation, rules: { name: cleanText(this.#rules.bundle.name), version: cleanText(this.#rules.bundle.version, 12), requirement: this.#rules.bundle.requirement_hours_per_month }, counted };
  }

  // ---------------------------------------------------------------------------------- form and receipt

  /**
   * Fill in the state's form with the counted statements, and make a link for the caseworker's check for each.
   *
   * @returns {Promise<{ ok: boolean, reason?: string, html?: string, hash?: string, total?: number, links?: Array<{ name: string, hours: number, url: string }> }>} The filled form.
   */
  async renderForm() {
    const notice = this.noticeSummary();
    const name = this.vault.get("legal_name");
    if (notice === null) {
      return { ok: false, reason: "needs_notice" };
    }
    if (typeof name !== "string" || name.trim() === "") {
      return { ok: false, reason: "needs_name" };
    }
    if (this.#formTemplate === null) {
      return { ok: false, reason: "form_unavailable" };
    }
    const gen = this.#gen;
    const evaluated = this.evaluateRules();
    if (!evaluated.ok) {
      return { ok: false, reason: evaluated.reason };
    }
    const counted = evaluated.counted ?? [];
    if (counted.length === 0) {
      return { ok: false, reason: "nothing_to_report" };
    }
    const hours = counted.filter((r) => r.kind === "hours");
    const rows = counted.map((r) => ({
      organization: r.name ?? r.host,
      activity: r.kind === "exemption" ? `Exemption: ${r.category}` : r.activity,
      dates: `${r.period.start} to ${r.period.end}`,
      hours: r.kind === "exemption" ? 0 : r.hours,
      contact: r.contact,
    }));
    const total = hours.reduce((sum, r) => sum + r.hours, 0);
    const html = renderForm(
      this.#formTemplate,
      {
        legal_name: cleanText(name, 80),
        case_ref: notice.case_ref,
        program: notice.program === "snap" ? "SNAP" : "Medicaid",
        period_start: notice.period.start,
        period_end: notice.period.end,
        attestation_rows: renderAttestationRows(rows),
        total_hours: total,
        qr_note: "Each organization's statement has a code on the page that comes with this form. A caseworker can scan it to check the statement.",
      },
      { rawFields: ["attestation_rows"] },
    );
    /** @type {Array<{ name: string, hours: number, url: string }>} */
    const links = [];
    /** @type {string[]} */
    const hashes = [];
    for (const r of counted) {
      const stored = this.statements().find((s) => s?.bundle?.attestation?.nonce === r.nonce);
      links.push({ name: r.name ?? r.host, hours: r.hours, url: `${this.#config.juniperOrigin}/verify.html#${await buildQrFragment(stored.bundle, r.salt)}` });
      hashes.push(await sha256Hex(canonicalize({ attestation: stored.bundle.attestation, sig: stored.bundle.sig })));
    }
    const hash = await sha256Hex(html);
    if (gen !== this.#gen) {
      // Something changed while the form was being made: it is not for what the wallet holds now.
      return { ok: false, reason: "changed" };
    }
    this.#form = { html, hash, attestation_hashes: hashes, gen };
    return { ok: true, html, hash, total, links };
  }

  /** @returns {boolean} True when a filled-in form exists for what the wallet holds now. */
  formCurrent() {
    return this.#form !== null && this.#form.gen === this.#gen;
  }

  /** @returns {number} How many statement fingerprints a receipt request would send now: one for each statement that counts, 0 when there is no current form. Not the number of statements held. */
  receiptCount() {
    return this.formCurrent() && this.#form !== null ? this.#form.attestation_hashes.length : 0;
  }

  /** @returns {{ receipt_id: string, received_at?: string, signature_verified?: boolean, attestation_count?: number, form_hash?: string } | null} The saved receipt, only when it is for the form that is current now. */
  receipt() {
    const saved = this.vault.get("receipt");
    return saved !== undefined && this.formCurrent() && this.#form?.hash === saved.form_hash ? saved : null;
  }

  /**
   * Send the state a receipt request: the form's hash and each statement's hash, nothing else. The
   * receipt only shows the state's server saw those fingerprints; it confirms nothing.
   *
   * @returns {Promise<{ ok: boolean, reason?: string, receipt_id?: string, received_at?: string, signature_verified?: boolean, attestation_count?: number }>} The receipt.
   */
  async submitVerification() {
    if (!this.formCurrent() || this.#form === null) {
      return { ok: false, reason: "needs_form" };
    }
    if (!this.isAllowedPeer(this.#config.stateEndpoint)) {
      return { ok: false, reason: "origin_not_allowed" };
    }
    const form = this.#form;
    try {
      const { json } = await this.#postJson(this.#config.stateEndpoint, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "submit_verification", arguments: { form_hash: form.hash, attestation_hashes: form.attestation_hashes } },
      });
      const text = json?.result?.content?.[0]?.text;
      if (typeof text !== "string") {
        return { ok: false, reason: "state_unavailable" };
      }
      const { receipt, sig } = JSON.parse(text);
      let verified = false;
      try {
        const keys = await this.#getJson(`${new URL(this.#config.stateEndpoint).origin}/.well-known/juniper-keys.json`);
        verified = await verifyDetached(keys.publicJwk, new TextEncoder().encode(canonicalize(receipt)), sig);
      } catch {
        verified = false;
      }
      const saved = { receipt_id: cleanText(receipt.receipt_id, 40), received_at: cleanText(receipt.received_at, 40), signature_verified: verified, attestation_count: Number(receipt.attestation_count) || 0, form_hash: form.hash };
      await this.vault.set("receipt", saved);
      return { ok: true, ...saved };
    } catch {
      // The request may have reached the state. Do not send it again by itself.
      return { ok: false, reason: "unknown_outcome" };
    }
  }

  /**
   * Delete everything this wallet keeps: stop every request that is waiting, refuse every later write (including
   * from work that started earlier), then delete the vault and its database. Throws when the database cannot be
   * deleted (for example another tab keeps it open): never report success then.
   */
  async deleteEverything() {
    this.abortRequests();
    // If this throws, nothing was deleted, and the vault keeps refusing writes (a deletion may still finish later,
    // when the other tab closes, so saving more now could be lost). The page says so and asks for a reload.
    await this.vault.wipe();
  }
}
