// The vault: everything Hours Wallet remembers, kept on this device only.
//
// It holds the notice facts, the member's name and case reference, the statements collected,
// the member secret (which the salts are made from) and the pinned rules hash. Coordinator codes are never
// kept here: the page holds what the member typed only in its inputs. The browser keeps it in IndexedDB
// under this site's origin. Nothing here is ever
// sent anywhere by this module, and `modelView()` is the only thing an AI model may be shown: short
// facts, never the member secret, a salt, a code, a signature or a full case reference.

/** The fields the vault accepts. Anything else is refused, so a typo cannot create a hidden store. */
export const VAULT_FIELDS = Object.freeze([
  "lang",
  "legal_name",
  "case_ref",
  "notice",
  "member_secret",
  "statements",
  "rules_pin",
  "state_records",
  "receipt",
  "consents",
  // The member's own notes and records. None of these is ever shown to a model (see modelView).
  "diary",
  "declaration",
  "sent",
  "history",
]);

/** An in-memory backend, for tests and for browsers that block IndexedDB. */
export class MemoryBackend {
  /** @type {Record<string, any> | null} */
  #data = null;

  /** @returns {Promise<Record<string, any> | null>} The saved record, or null. */
  async load() {
    return this.#data === null ? null : structuredClone(this.#data);
  }

  /** @param {Record<string, any>} data - The record to keep. */
  async save(data) {
    this.#data = structuredClone(data);
  }

  /**
   * Read, change and write the record as one step, so two tabs cannot overwrite each other.
   *
   * @param {(record: Record<string, any>) => Record<string, any>} mutate - Returns the new record from the current one (or {}).
   * @returns {Promise<Record<string, any>>} The record that was saved.
   */
  async update(mutate) {
    const next = mutate(structuredClone(this.#data ?? {}));
    this.#data = structuredClone(next);
    return structuredClone(next);
  }

  /** Remove everything. */
  async clear() {
    this.#data = null;
  }
}

const DB_NAME = "hours-wallet";
const STORE = "vault";
const KEY = "record";

/** The browser's IndexedDB, one record under one key. */
export class IndexedDbBackend {
  /** @returns {Promise<IDBDatabase>} The open database. */
  #open() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  /**
   * @param {"readonly" | "readwrite"} mode - The transaction mode.
   * @param {(store: IDBObjectStore) => IDBRequest} run - What to do.
   * @returns {Promise<any>} The request's result.
   */
  async #do(mode, run) {
    const db = await this.#open();
    try {
      return await new Promise((resolve, reject) => {
        const request = run(db.transaction(STORE, mode).objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  }

  /** @returns {Promise<Record<string, any> | null>} The saved record, or null. */
  async load() {
    return (await this.#do("readonly", (s) => s.get(KEY))) ?? null;
  }

  /** @param {Record<string, any>} data - The record to keep. */
  async save(data) {
    await this.#do("readwrite", (s) => s.put(data, KEY));
  }

  /**
   * Read, change and write the record inside one IndexedDB transaction: another tab's write cannot land between.
   *
   * @param {(record: Record<string, any>) => Record<string, any>} mutate - Returns the new record from the current one (or {}).
   * @returns {Promise<Record<string, any>>} The record that was saved.
   */
  async update(mutate) {
    const db = await this.#open();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        /** @type {Record<string, any>} */
        let saved = {};
        const get = store.get(KEY);
        get.onsuccess = () => {
          try {
            saved = mutate(structuredClone(isPlainRecord(get.result) ? get.result : {}));
            store.put(saved, KEY);
          } catch (error) {
            tx.abort();
            reject(error);
          }
        };
        tx.oncomplete = () => resolve(saved);
        tx.onerror = () => reject(tx.error ?? new Error("vault: the save failed"));
        tx.onabort = () => reject(tx.error ?? new Error("vault: the save was cancelled"));
      });
    } finally {
      db.close();
    }
  }

  /**
   * Delete the whole database, so no record or key is left behind.
   *
   * @returns {Promise<void>} Resolves when it is gone. Rejects when another tab keeps it open (blocked) or the browser refuses.
   */
  async clear() {
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(DB_NAME);
      request.onsuccess = () => resolve(undefined);
      request.onerror = () => reject(request.error ?? new Error("vault: the database could not be deleted"));
      request.onblocked = () => reject(new Error("vault: another tab of this site keeps the database open (blocked)"));
    });
  }
}

/**
 * @param {unknown} value - Any value.
 * @returns {value is Record<string, any>} True for a plain object.
 */
function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Each field's shape. A field that does not match is dropped when the record is loaded, so a corrupt or hostile
 * record can never make the wallet throw.
 *
 * @type {Record<string, (value: any) => boolean>}
 */
const VALID = {
  lang: (v) => v === "en" || v === "es",
  legal_name: (v) => typeof v === "string" && v.length <= 200,
  case_ref: (v) => typeof v === "string" && v.length > 0 && v.length <= 64,
  notice: (v) => isPlainRecord(v) && typeof v.program === "string" && isPlainRecord(v.period) && typeof v.period.start === "string" && typeof v.period.end === "string" && typeof v.deadline === "string",
  member_secret: (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v),
  statements: (v) => Array.isArray(v) && v.length <= 100 && v.every((x) => isPlainRecord(x) && isPlainRecord(x.bundle) && isPlainRecord(x.bundle.attestation) && typeof x.bundle.attestation.nonce === "string" && typeof x.bundle.sig === "string" && isPlainRecord(x.bundle.log) && (x.salt === undefined || typeof x.salt === "string")),
  rules_pin: (v) => isPlainRecord(v) && Object.values(v).every((h) => typeof h === "string"),
  state_records: (v) => isPlainRecord(v) && (v.income_monthly === null || typeof v.income_monthly === "number") && (v.exemption_on_file === null || typeof v.exemption_on_file === "string"),
  receipt: (v) => isPlainRecord(v) && typeof v.receipt_id === "string",
  consents: (v) => isPlainRecord(v),
  diary: (v) => Array.isArray(v) && v.length <= 400 && v.every((n) => isPlainRecord(n) && typeof n.id === "string" && typeof n.day === "string" && typeof n.network === "string" && Number.isInteger(n.start) && Number.isInteger(n.end)),
  declaration: (v) => isPlainRecord(v) && Array.isArray(v.questions) && v.questions.every((/** @type {unknown} */ q) => typeof q === "string"),
  sent: (v) => isPlainRecord(v) && typeof v.how === "string" && typeof v.on === "string" && typeof v.reference === "string",
  history: (v) => Array.isArray(v) && v.length <= 200 && v.every((e) => isPlainRecord(e) && typeof e.at === "string" && typeof e.kind === "string"),
};

/**
 * @param {unknown} record - Whatever the backend returned.
 * @returns {Record<string, any>} A record holding only known fields of the right shape (empty when it is not an object).
 */
function sanitize(record) {
  /** @type {Record<string, any>} */
  const clean = {};
  if (!isPlainRecord(record)) {
    return clean;
  }
  for (const field of VAULT_FIELDS) {
    if (Object.hasOwn(record, field) && VALID[field](record[field])) {
      clean[field] = record[field];
    }
  }
  // A notice without its case reference (or the reverse) is half a notice: drop both.
  if (!("notice" in clean && "case_ref" in clean)) {
    delete clean.notice;
    delete clean.case_ref;
  }
  return clean;
}

/**
 * @param {string} caseRef - A case reference.
 * @returns {string} It with the middle hidden, such as "JNP-…873".
 */
function maskCase(caseRef) {
  return `${caseRef.slice(0, 3)}-…${caseRef.slice(-3)}`;
}

/** The member's saved facts. */
export class Vault {
  /** @type {Record<string, any>} */
  #data = {};

  #backend;

  #closed = false;

  /** @type {boolean} True when the record is kept in the browser's database, false when only in memory. */
  persistent;

  /**
   * @param {{ load(): Promise<any>, save(data: any): Promise<void>, clear(): Promise<void>, update?(mutate: (record: Record<string, any>) => Record<string, any>): Promise<Record<string, any>> }} backend - Where the record is kept.
   * @param {{ persistent?: boolean }} [options] - `persistent: false` says the record only lives in memory (shown to the member).
   */
  constructor(backend, { persistent = true } = {}) {
    this.#backend = backend;
    this.persistent = persistent;
  }

  /** Load the saved record. A record that is not an object, or a field of the wrong shape, is dropped. */
  async load() {
    this.#data = sanitize(await this.#backend.load());
  }

  /**
   * Change the record in one step: read the newest saved record, apply the change, save, and only then
   * take the result into memory. A failed save throws and leaves memory as it was. Another tab's changes
   * to other fields are kept.
   *
   * @param {(draft: Record<string, any>) => void} change - Changes the draft (a copy of the newest record) in place.
   * @returns {Promise<void>}
   */
  async transaction(change) {
    if (this.#closed) {
      throw new Error("vault: closed (the data was deleted)");
    }
    const mutate = (/** @type {Record<string, any>} */ record) => {
      const draft = sanitize(record);
      change(draft);
      return sanitize(draft);
    };
    const saved =
      typeof this.#backend.update === "function"
        ? await this.#backend.update(mutate)
        : await (async () => {
            const next = mutate(sanitize(await this.#backend.load()));
            await this.#backend.save(next);
            return next;
          })();
    if (this.#closed) {
      throw new Error("vault: closed (the data was deleted)");
    }
    this.#data = sanitize(saved);
  }

  /**
   * The member secret, made on first use (once, even when two tabs ask together). Salts are derived from it, so a retried request gets the same salt.
   *
   * @returns {Promise<string>} 64 hex characters.
   */
  async memberSecret() {
    if (typeof this.#data.member_secret !== "string") {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
      const fresh = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      await this.transaction((d) => {
        d.member_secret ??= fresh;
      });
    }
    return this.#data.member_secret;
  }

  /**
   * @param {string} field - A vault field.
   * @returns {any} A copy of its value, or undefined.
   */
  get(field) {
    return Object.hasOwn(this.#data, field) ? structuredClone(this.#data[field]) : undefined;
  }

  /**
   * @param {string} field - A vault field (see VAULT_FIELDS).
   * @param {any} value - A JSON value.
   */
  async set(field, value) {
    if (!VAULT_FIELDS.includes(field)) {
      throw new TypeError(`vault: unknown field "${field}"`);
    }
    await this.transaction((d) => {
      d[field] = structuredClone(value);
    });
  }

  /** @param {string} field - A vault field to remove. */
  async remove(field) {
    await this.transaction((d) => {
      delete d[field];
    });
  }

  /**
   * Change one list field from its newest saved value (so another tab's additions are kept).
   *
   * @param {string} field - A list field such as "statements".
   * @param {(current: any[]) => any[]} change - Returns the new list.
   */
  async updateList(field, change) {
    await this.transaction((d) => {
      d[field] = change(Array.isArray(d[field]) ? d[field] : []);
    });
  }

  /** @returns {Record<string, any>} A copy of everything kept, for the member's own encrypted backup. Never for a model. */
  exportAll() {
    return structuredClone(this.#data);
  }

  /**
   * Replace everything kept with an opened backup, in one save. Fields of the wrong shape are dropped, as on load.
   *
   * @param {Record<string, any>} record - The backup's record.
   */
  async replaceAll(record) {
    await this.transaction((d) => {
      for (const key of Object.keys(d)) {
        delete d[key];
      }
      Object.assign(d, structuredClone(record));
    });
  }

  /** Read the newest saved record into memory (after another tab changed it). */
  async refresh() {
    await this.load();
  }

  /**
   * Delete everything, including the member secret and the database itself. From the moment this starts, every
   * write (including one from work that began earlier) is refused. If deleting fails (for example another tab keeps the database open), it throws, nothing was deleted, and the vault keeps refusing writes: the delete may still finish later, so a write now could be lost.
   */
  async wipe() {
    this.#closed = true;
    await this.#backend.clear();
    this.#data = {};
  }

  /** Stop all writes without deleting (another tab deleted the data). */
  close() {
    this.#closed = true;
    this.#data = {};
  }

  /**
   * What an AI model may see: short facts only. No member secret, salt, code, signature, name or full case reference.
   *
   * @returns {Record<string, unknown>} Plain data.
   */
  modelView() {
    const d = this.#data;
    const notice = d.notice ?? null;
    return {
      notice_read: notice !== null,
      program: notice?.program ?? null,
      month: notice?.period?.start?.slice(0, 7) ?? null,
      respond_by: notice?.deadline ?? null,
      case_reference: typeof d.case_ref === "string" ? maskCase(d.case_ref) : null,
      name_saved: typeof d.legal_name === "string" && d.legal_name !== "",
      statements_collected: Array.isArray(d.statements) ? d.statements.length : 0,
      state_records_read: d.state_records !== undefined,
      receipt_saved: d.receipt !== undefined,
    };
  }
}
