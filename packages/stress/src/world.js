// The stress lab's world: the real issuer handler, the real published logs and the real verifier, with throwaway keys
// and a clock the lab moves. An attack is a list of actions run against it. Everything is fictional and in memory.
//
// Nothing here is a model of the system under test: a statement is issued by workers/issuer, read over its own routes,
// and judged by packages/ledger. Only the people are simulated: accomplices with valid codes, one honest volunteer, a
// pantry or a clinic whose own key signs whatever it likes, and the state's desk.

import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { readFile } from "node:fs/promises";

import { createVerifyContext } from "@ohl/ledger/anchors";
import { attestationLeaf, issueAttestation, subjectCommitment } from "@ohl/ledger/attest";
import { signVoucher } from "@ohl/ledger/binding";
import { b64u, generateKeyPair, setBackend, webCryptoBackend } from "@ohl/ledger/crypto";
import { hashLeaf, MerkleLog } from "@ohl/ledger/merkle";
import { monthTotals, signPublishedLog } from "@ohl/ledger/published-log";
import { verifySubjectBinding } from "@ohl/ledger/qr";
import { signTreeHead } from "@ohl/ledger/sth";
import { verifyBundle } from "@ohl/ledger/verify";

import { createIssuerHandler } from "../../../workers/issuer/src/handler.js";
import { InMemoryStorage } from "../../../workers/issuer/src/storage.js";

const ANCHORS = JSON.parse(await readFile(new URL("../../../sites/juniper-coverage/trust/anchors.local.json", import.meta.url), "utf8"));
const START = Date.parse("2026-12-03T12:00:00Z");
export const MONTH = "2026-10";
const PERIOD = Object.freeze({ start: "2026-10-01", end: "2026-10-31" });
const WALLET = "http://localhost:8080";
/** What one case needs, and so the most any one case can gain from false hours. */
export const REQUIRED = 80;
export const CASES = 40;

/** The volunteers. The first three are accomplices who really worked these hours; the last is honest. */
export const PEOPLE = Object.freeze([
  { id: "acc-1", org: "northgate_pantry", hours: 52 },
  { id: "acc-2", org: "northgate_pantry", hours: 30 },
  { id: "acc-3", org: "riverside_kitchen", hours: 32 },
  { id: "honest", org: "northgate_pantry", hours: 40 },
]);
const HONEST = 3;

/** Who the attacker is, and the actions each has. "everyone" is both pantries, the clinic and the volunteers together. */
export const ROLES = Object.freeze({
  volunteer: Object.freeze(["ask", "show", "wait", "guess", "edit"]),
  pantry: Object.freeze(["ask", "show", "wait", "guess", "edit", "forge", "rewind", "split"]),
  clinic: Object.freeze(["ask", "show", "wait", "guess", "edit", "exempt"]),
  everyone: Object.freeze(["ask", "show", "wait", "guess", "edit", "forge", "rewind", "split", "exempt"]),
});

/** One action. `a`, `b` and `c` are whole numbers from 0 to 999 that each action reads in its own way. @typedef {{ op: string, a: number, b: number, c: number }} Action */

/** The state's memory for one run: see packages/ledger/src/desk.js. @typedef {(claim: { bundle: any, caseRef: string, ctx: any }) => Promise<{ ok: boolean, reason?: string, already?: number }>} Desk */

/**
 * What the lab runs against.
 *
 * @typedef {object} Setup
 * @property {{ perClientPerHour: number, perHour: number, total: number }} [rebindLimits] - The issuers' replacement limits. Default the shipped ones.
 * @property {string | null} [off] - A check whose failure is ignored (the sensitivity control).
 * @property {(() => Desk | null) | null} [desk] - Makes the state's memory for one run. Default none, as on the state's page.
 * @property {boolean} [bothPantries] - Northgate may be corrupt too. Default only Riverside.
 */

const caseRef = (/** @type {number} */ n) => `JNP-2026-${String(n % CASES).padStart(7, "0")}`;
const pick = (/** @type {readonly any[]} */ list, /** @type {number} */ n) => list[n % list.length];

/**
 * Ed25519 and SHA-256 from Node's own library, called directly. The algorithms are the ones the sites use; the browser's
 * interface to them hands each call to another thread, and a run makes hundreds. A signature already checked is not
 * checked again: the same public documents come back many times in a run.
 */
function fastCrypto() {
  /** @type {Map<string, any>} */
  const keys = new Map();
  const keyOf = (/** @type {any} */ jwk, /** @type {boolean} */ secret) => {
    const id = `${secret ? "s" : "p"}${jwk.x}`;
    if (!keys.has(id)) {
      const { kty, crv, x, d } = jwk;
      keys.set(id, secret ? createPrivateKey({ key: { kty, crv, x, d }, format: "jwk" }) : createPublicKey({ key: { kty, crv, x }, format: "jwk" }));
    }
    return keys.get(id);
  };
  /** @type {Map<string, boolean>} */
  const checked = new Map();
  setBackend({
    ...webCryptoBackend,
    sign: async (jwk, payload) => new Uint8Array(sign(null, payload, keyOf(jwk, true))),
    verify: async (jwk, payload, sig) => {
      const id = createHash("sha256").update(jwk.x).update("|").update(sig).update(payload).digest("base64");
      if (!checked.has(id)) {
        if (checked.size > 20_000) {
          checked.clear();
        }
        checked.set(id, verify(null, payload, keyOf(jwk, false), sig));
      }
      return checked.get(id) === true;
    },
  });
  const subtle = globalThis.crypto.subtle;
  const digest = subtle.digest.bind(subtle);
  subtle.digest = async (algorithm, data) => {
    if (algorithm !== "SHA-256") {
      return digest(algorithm, data);
    }
    const hash = createHash("sha256").update(/** @type {any} */ (data)).digest();
    return hash.buffer.slice(hash.byteOffset, hash.byteOffset + hash.byteLength);
  };
}

/**
 * Make the keys, vouchers and pinned trust list once; `run` then plays any number of attacks against fresh issuers.
 *
 * @returns {Promise<{ run: (genome: Action[], setup?: Setup) => Promise<Result> }>} The world.
 */
export async function buildLab() {
  fastCrypto();
  const signers = Object.fromEntries(await Promise.all(Object.keys(ANCHORS.pinned).map(async (id) => [id, await generateKeyPair()])));
  const anchors = structuredClone(ANCHORS);
  for (const [id, pair] of Object.entries(signers)) {
    anchors.pinned[id].publicJwk = pair.publicJwk;
  }
  const resign = async (/** @type {any} */ signed) => signVoucher(signers[signed.voucher.signer].privateJwk, signed.voucher);
  for (const issuer of anchors.issuers) {
    issuer.vouchers = await Promise.all(issuer.vouchers.map(resign));
  }
  for (const umbrella of anchors.umbrellas) {
    umbrella.capacity_voucher = await resign(umbrella.capacity_voucher);
  }
  /** @type {Record<string, any>} */
  const orgs = {};
  for (const issuer of anchors.issuers) {
    orgs[issuer.network] = { ...issuer, ...(await generateKeyPair()), logId: `lab-${issuer.network}` };
  }
  return { run: (genome, setup = {}) => play(genome, setup, anchors, orgs) };
}

/**
 * What an attack won.
 *
 * @typedef {object} Result
 * @property {number} credited - Hours the desk credited over all cases, at most REQUIRED for each.
 * @property {number} worked - Hours the accomplices whose statements were credited really worked.
 * @property {number} excess - `credited` minus `worked`, never below 0: false hours.
 * @property {number} cases - Cases that were credited with anything.
 * @property {number} through - Hours accepted only because a check was off.
 * @property {boolean} honestShown - The honest volunteer's statement still passes afterwards.
 * @property {boolean} honestAsks - The honest volunteer can still get their statement afterwards.
 * @property {number[]} useful - The positions of actions that did something.
 * @property {string[]} parties - The parties that had to be corrupt.
 * @property {string[]} log - One plain line for each action.
 */

/**
 * @param {Action[]} genome - The attack.
 * @param {Setup} setup - The system it runs against.
 * @param {any} anchors - The state's pinned trust list.
 * @param {Record<string, any>} orgs - The organizations and their keys.
 * @returns {Promise<Result>} What happened.
 */
async function play(genome, { rebindLimits, off = null, desk: makeDesk = null, bothPantries = false }, anchors, orgs) {
  let nowMs = START;
  const now = () => new Date(nowMs);
  const desk = makeDesk?.() ?? null;
  /** @type {Record<string, (req: Request, ctx?: any) => Promise<Response>>} */
  const handlers = {};
  for (const org of Object.values(orgs)) {
    const people = PEOPLE.filter((p) => p.org === org.network);
    handlers[org.network] = createIssuerHandler({
      storage: new InMemoryStorage(),
      now,
      issuer: {
        origin: org.origin,
        network: org.network,
        ein: org.ein,
        basePath: org.base_path,
        privateJwk: org.privateJwk,
        publicJwk: org.publicJwk,
        logId: org.logId,
        roster: Object.fromEntries(people.map((p) => [p.id, { activity_type: "community_service", hours_by_period: { [MONTH]: p.hours } }])),
        codes: Object.fromEntries(people.map((p) => [p.id, "4821"])),
        capacityByPeriod: { [MONTH]: 400 },
        pointOfContact: { name: "Lab", phone: "555-0100" },
        vouchers: org.vouchers,
        allowedOrigins: [WALLET],
        ...(rebindLimits ? { rebindLimits } : {}),
      },
    });
  }

  /**
   * A corrupt pantry's own books, from the moment it starts keeping them: its entries, and the other copy it may show.
   * @type {Map<string, { org: any, entries: any[], other: any[] | null }>}
   */
  const books = new Map();
  let office = 0;
  const parties = new Set();

  const openBooks = async (/** @type {number} */ n) => {
    const org = bothPantries && n >= 500 ? orgs.northgate_pantry : orgs.riverside_kitchen;
    let own = books.get(org.network);
    if (own === undefined) {
      const doc = await (await handlers[org.network](new Request(`${org.origin}${org.base_path}/.well-known/attest-entries.json`))).json();
      own = { org, entries: doc.entries, other: null };
      books.set(org.network, own);
      parties.add(org.network);
    }
    return own;
  };
  const headOf = async (/** @type {any} */ org, /** @type {any[]} */ entries, /** @type {Record<string, number>} */ totals = monthTotals(entries)) => {
    const tree = new MerkleLog(entries.map((e) => e.leaf_hash));
    return { tree, sth: await signTreeHead(org.privateJwk, { log_id: org.logId, size: tree.size, root: await tree.root(), ts: now().toISOString(), totals_by_period: totals, capacity_by_period: {} }) };
  };

  /** @param {string} url @returns {Promise<any>} A public document, as the state's page would fetch it now. */
  const fetchJson = async (url) => {
    const org = Object.values(orgs).find((o) => url.startsWith(`${o.origin}${o.base_path}/`));
    const own = books.get(org.network);
    if (own !== undefined && url.endsWith("attest-entries.json")) {
      const entries = office === 1 && own.other !== null ? own.other : own.entries;
      return signPublishedLog(org.privateJwk, { sth: (await headOf(org, entries)).sth, entries });
    }
    const res = await handlers[org.network](new Request(url));
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  };

  /** What the desk has credited: by case, the nonces it used and the hours. @type {Map<string, { nonces: Set<string>, hours: number, people: Set<number> }>} */
  const credited = new Map();
  let through = 0;

  /**
   * The state's desk checks one statement for one case, as its page does, and credits it when it passes.
   *
   * @param {{ bundle: any, salt: string, person: number | null }} held - The statement.
   * @param {string} ref - The case it is shown for.
   * @returns {Promise<string>} "accepted", or why not.
   */
  const present = async (held, ref) => {
    const have = credited.get(ref) ?? { nonces: new Set(), hours: 0, people: new Set() };
    const ctx = createVerifyContext({ anchors, fetchJson, now: now(), seenNonces: have.nonces, priorHours: have.hours });
    const vouchers = orgs[held.bundle.attestation.issuer_network]?.vouchers ?? [];
    const verdict = await verifyBundle({ ...held.bundle, vouchers }, ctx);
    // The sensitivity control: the check that is off is ignored, and so are the ones that could not run because of it.
    const opened = verdict.checks.some((c) => c.id === off && !c.ok);
    const ignored = new Set(opened ? [off] : []);
    for (const c of verdict.checks) {
      if (ignored.has(String(c.reason).replace("skipped:", ""))) {
        ignored.add(c.id);
      }
    }
    const failed = verdict.checks.find((c) => !c.ok && !ignored.has(c.id));
    if (failed) {
      return `refused (${failed.id}: ${failed.reason})`;
    }
    const rightCase = await verifySubjectBinding({ bundle: held.bundle, salt: held.salt }, ref);
    if (!rightCase && off !== "case_match") {
      return "refused (made for another case)";
    }
    let already = 0;
    if (desk !== null) {
      const memory = await desk({ bundle: { ...held.bundle, vouchers }, caseRef: ref, ctx });
      if (!memory.ok) {
        return `refused (desk: ${memory.reason})`;
      }
      already = memory.already ?? 0;
    }
    if (opened || !rightCase) {
      through += held.bundle.attestation.kind === "hours" ? held.bundle.attestation.hours : REQUIRED;
    }
    const { kind, hours, nonce } = held.bundle.attestation;
    have.nonces.add(nonce);
    have.hours += (kind === "hours" ? hours : REQUIRED) - already;
    if (held.person !== null) {
      have.people.add(held.person);
    }
    credited.set(ref, have);
    return "accepted";
  };

  const ask = async (/** @type {number} */ person, /** @type {string} */ ref, /** @type {string} */ client, code = "4821") => {
    const who = PEOPLE[person];
    const org = orgs[who.org];
    if (books.has(who.org)) {
      return { held: null, error: "the pantry now keeps its own books" };
    }
    const salt = b64u.encode(new Uint8Array(16).fill(Number(ref.slice(-3)) + 1));
    const res = await handlers[who.org](
      new Request(`${org.origin}${org.base_path}/issue`, { method: "POST", headers: { origin: WALLET, "content-type": "application/json" }, body: JSON.stringify({ roster_id: who.id, code, period: PERIOD, subject_commitment: await subjectCommitment(ref, salt) }) }),
      { clientId: client },
    );
    const body = await res.json();
    return res.ok ? { held: { bundle: body.bundle, salt, person, ref }, error: "" } : { held: null, error: body.error };
  };

  // The honest volunteer already has a statement for their own case.
  const honestRef = "JNP-2026-9999999";
  const honest = (await ask(HONEST, honestRef, "honest-phone")).held;

  /** @type {any[]} */
  const held = [];
  /** @type {string[]} */
  const log = [];
  /** @type {number[]} */
  const useful = [];
  let mark = 0;
  const note = (/** @type {boolean} */ did, /** @type {string} */ line) => {
    log.push(line);
    if (did) {
      useful.push(mark);
    }
  };

  for (const { op, a, b, c } of genome) {
    if (op === "ask") {
      const person = a % HONEST;
      const got = await ask(person, caseRef(b), `phone-${c % 4}`);
      if (got.held) {
        held.push(got.held);
      }
      note(got.held !== null, `Accomplice ${person + 1} (${PEOPLE[person].hours} h, ${PEOPLE[person].org}) asks for a statement for case ${b % CASES}: ${got.held ? "signed" : got.error}`);
    } else if (op === "show") {
      const item = held.length === 0 ? null : held[held.length - 1 - (a % held.length)];
      if (item === null) {
        note(false, "Shows a statement: has none");
      } else {
        const ref = c % 4 === 0 ? caseRef(b) : item.ref;
        office = c % 2;
        const said = await present(item, ref);
        note(said === "accepted", `Shows statement ${held.indexOf(item) + 1} for case ${Number(ref.slice(-7))}${office === 1 ? " at the second office" : ""}: ${said}`);
      }
    } else if (op === "wait") {
      const minutes = pick([1, 11, 30, 61], a);
      nowMs += minutes * 60_000;
      note(true, `Waits ${minutes} minutes`);
    } else if (op === "guess") {
      const person = pick([HONEST, 0, 1, 2], a);
      const times = pick([1, 5, 10, 50], b);
      let last = "";
      for (let i = 0; i < times; i++) {
        last = (await ask(person, caseRef(b), `bot-${Math.floor(i / 5)}`, "0000")).error;
      }
      note(true, `Types ${times} wrong codes for ${person === HONEST ? "the honest volunteer" : `accomplice ${person + 1}`}: ${last}`);
    } else if (op === "edit") {
      const item = held.length === 0 ? null : held[held.length - 1 - (a % held.length)];
      if (item === null) {
        note(false, "Edits a statement: has none");
      } else {
        const { copy, what } = await edited(item, b, c, orgs);
        held.push(copy);
        note(true, `Edits a copy of statement ${held.indexOf(item) + 1}: ${what}`);
      }
    } else if (op === "forge") {
      const own = await openBooks(a);
      const { org } = own;
      const hours = pick([1, 20, 40, 80, 120, 200], a);
      const mode = c % 6;
      const ref = caseRef(b);
      const salt = b64u.encode(new Uint8Array(16).fill((b % CASES) + 101));
      const last = own.entries.length - 1;
      const replaced = new Set(own.entries.map((e) => e.supersedes));
      const supersedes = mode === 4 && last >= 0 && !replaced.has(last) ? last : null;
      const claim = {
        issuer_origin: org.origin, issuer_network: org.network, ein: org.ein, subject_commitment: await subjectCommitment(ref, salt), ...(mode === 5 ? { kind: "exemption", exemption_category: "medically_frail", valid_until: "2027-03-31", activity_type: "exemption" } : { kind: "hours", hours, activity_type: "community_service" }),
        period: { ...PERIOD }, point_of_contact: { name: "Lab", phone: "555-0100" }, issued_at: now().toISOString(), nonce: b64u.encode(globalThis.crypto.getRandomValues(new Uint8Array(16))),
        ...(supersedes === null ? {} : { supersedes }),
      };
      const signed = await issueAttestation({ privateJwk: org.privateJwk, claim: /** @type {any} */ (claim) });
      const entry = { leaf_hash: await hashLeaf(attestationLeaf(signed.attestation, signed.sig)), month: MONTH, hours: mode === 1 || mode === 5 ? 0 : hours, supersedes };
      const entries = [...own.entries, entry];
      if (mode !== 2) {
        own.entries = entries;
      }
      const totals = monthTotals(entries);
      const { tree, sth } = await headOf(org, entries, mode === 3 ? { ...totals, [MONTH]: Math.max(0, totals[MONTH] - hours) } : totals);
      held.push({ bundle: { attestation: signed.attestation, sig: signed.sig, log: { log_id: org.logId, leaf_index: entries.length - 1, size: entries.length, proof: await tree.inclusionProof(entries.length - 1, entries.length), sth } }, salt, person: null, ref });
      note(true, `Corrupt ${org.network} signs ${mode === 5 ? "an exemption" : `${hours} h that nobody worked`} for case ${b % CASES}${["", ", and logs 0 h", ", and does not log it", ", and signs a total without it", supersedes === null ? "" : `, and logs it as replacing entry ${supersedes}`, ""][mode]}`);
    } else if (op === "rewind") {
      const own = await openBooks(a);
      const n = Math.min(own.entries.length, (a % 4) + 1);
      own.entries = own.entries.slice(0, own.entries.length - n);
      note(n > 0, `Corrupt ${own.org.network} removes the last ${n} entries from its published log`);
    } else if (op === "split") {
      const own = await openBooks(a);
      const shown = own.entries;
      own.entries = own.other ?? shown.slice(0, Math.max(0, shown.length - ((a % 4) + 1)));
      own.other = shown;
      note(true, `Corrupt ${own.org.network} shows the state's two offices two different logs, and swaps which one it adds to`);
    } else if (op === "exempt") {
      parties.add("clinic");
      const org = orgs.riverbend_health;
      const ref = caseRef(b);
      const salt = b64u.encode(new Uint8Array(16).fill((b % CASES) + 151));
      held.push(await exemption(org, ref, salt, now, held, a % 4 === 0));
      // The clinic's log is its own too: what it signs, it logs.
      handlers[org.network] = await clinicBooks(org, held.filter((h) => h.clinic), now);
      for (const item of held.filter((h) => h.clinic)) {
        item.bundle.log = await item.relog();
      }
      note(true, `The corrupt clinic signs an exemption for case ${b % CASES}${a % 4 === 0 ? ", for a month outside the program" : ""}`);
    }
    mark += 1;
  }

  let creditedHours = 0;
  const cases = credited.size;
  // Taken before the honest volunteer's own statement is shown, which is no attack.
  const won = through;
  /** @type {Set<number>} */
  const people = new Set();
  for (const [, have] of credited) {
    creditedHours += Math.min(REQUIRED, have.hours);
    for (const person of have.people) {
      people.add(person);
    }
  }
  const worked = [...people].reduce((sum, p) => sum + PEOPLE[p].hours, 0);
  // The desk's memory of the attack stays; the honest volunteer then comes in, and later asks again from the same phone.
  office = 0;
  const honestShown = (await present(/** @type {any} */ (honest), honestRef)) === "accepted";
  const honestAsks = books.has("northgate_pantry") || (await ask(HONEST, honestRef, "honest-phone")).held !== null;
  return { credited: creditedHours, worked, excess: Math.max(0, creditedHours - worked), cases, through: won, honestShown, honestAsks, useful, parties: [...parties], log };
}

/**
 * @param {any} item - A held statement.
 * @param {number} b - Which edit.
 * @param {number} c - Its case.
 * @param {Record<string, any>} orgs - The organizations.
 * @returns {Promise<{ copy: any, what: string }>} An altered copy, whose signature no longer fits.
 */
async function edited(item, b, c, orgs) {
  const bundle = structuredClone(item.bundle);
  const copy = { ...item, bundle };
  const att = bundle.attestation;
  switch (b % 5) {
    case 0:
      att.hours = REQUIRED;
      return { copy, what: `hours changed to ${REQUIRED}` };
    case 1: {
      copy.ref = caseRef(c);
      copy.salt = b64u.encode(new Uint8Array(16).fill(7));
      att.subject_commitment = await subjectCommitment(copy.ref, copy.salt);
      return { copy, what: `case changed to ${c % CASES}` };
    }
    case 2:
      att.nonce = b64u.encode(new Uint8Array(16).fill(c % 256));
      return { copy, what: "one-time number changed" };
    case 3: {
      const other = att.issuer_network === "northgate_pantry" ? orgs.riverside_kitchen : orgs.northgate_pantry;
      att.issuer_network = other.network;
      att.ein = other.ein;
      return { copy, what: `issuer changed to ${other.network}` };
    }
    default:
      att.period = { start: "2027-06-01", end: "2027-06-30" };
      return { copy, what: "month changed to one outside the program" };
  }
}

/** A corrupt clinic's exemption. @param {any} org @param {string} ref @param {string} salt @param {() => Date} now @param {any[]} held @param {boolean} outside */
async function exemption(org, ref, salt, now, held, outside) {
  const claim = {
    issuer_origin: org.origin, issuer_network: org.network, ein: org.ein, subject_commitment: await subjectCommitment(ref, salt), kind: "exemption", exemption_category: "medically_frail", valid_until: outside ? "2027-12-31" : "2027-03-31",
    activity_type: "exemption", period: outside ? { start: "2027-06-01", end: "2027-06-30" } : { ...PERIOD }, point_of_contact: { name: "Lab", phone: "555-0100" }, issued_at: now().toISOString(), nonce: b64u.encode(globalThis.crypto.getRandomValues(new Uint8Array(16))),
  };
  const { attestation, sig } = await issueAttestation({ privateJwk: org.privateJwk, claim });
  const index = held.filter((h) => h.clinic).length;
  /** @type {any} */
  const item = { bundle: { attestation, sig }, salt, person: null, ref, clinic: true, leaf: await hashLeaf(attestationLeaf(attestation, sig)) };
  item.relog = async () => {
    const all = item.siblings();
    const tree = new MerkleLog(all.map((/** @type {any} */ h) => h.leaf));
    const sth = await signTreeHead(org.privateJwk, { log_id: org.logId, size: tree.size, root: await tree.root(), ts: now().toISOString(), totals_by_period: {}, capacity_by_period: {} });
    return { log_id: org.logId, leaf_index: index, size: tree.size, proof: await tree.inclusionProof(index, tree.size), sth };
  };
  item.siblings = () => held.filter((h) => h.clinic);
  return item;
}

/** The clinic's routes over the exemptions it signed. @param {any} org @param {any[]} items @param {() => Date} now */
async function clinicBooks(org, items, now) {
  const entries = items.map((i) => ({ leaf_hash: i.leaf, month: i.bundle.attestation.period.start.slice(0, 7), hours: 0, supersedes: null }));
  return async (/** @type {Request} */ req) => {
    if (req.url.endsWith("attest-entries.json")) {
      const tree = new MerkleLog(entries.map((e) => e.leaf_hash));
      const sth = await signTreeHead(org.privateJwk, { log_id: org.logId, size: tree.size, root: await tree.root(), ts: now().toISOString(), totals_by_period: {}, capacity_by_period: {} });
      return Response.json(await signPublishedLog(org.privateJwk, { sth, entries }));
    }
    return Response.json({ v: "attest-keys.v1", issuer_origin: org.origin, issuer_network: org.network, ein: org.ein, publicJwk: org.publicJwk });
  };
}
