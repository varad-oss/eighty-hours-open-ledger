// Storage for the issuer Worker: what must survive between requests, behind one small interface.
//
// An issuer keeps four kinds of state: the Merkle log's leaf hashes (each with the public entry it is
// published with), the signed totals per month, the attestations already issued (the idempotency record), and the failed-code timestamps per
// counter key (a roster id and client, a roster id alone, or a client's unknown-member probes).
// `InMemoryStorage` serves tests and local runs; `DurableObjectStorageAdapter` wraps a
// Cloudflare Durable Object's `state.storage`. Neither imports anything platform specific.
//
// The one hard rule is `atomically`: every state change of one issuance (append the leaf, bump
// the totals, record the attestation) happens inside a single `atomically` section. Sections run
// one at a time (a single writer), and a section that throws leaves nothing behind.

/**
 * What the issuer handler needs from storage. All values are plain JSON data; reads return
 * copies, so a caller can never change stored state without a write.
 *
 * @typedef {{ month: string, hours: number, supersedes: number | null }} LeafEntry What is published about one leaf besides its hash.
 *
 * @typedef {object} IssuerStorage
 * @property {() => Promise<string[]>} getLeafHashes - The log's leaf hashes (lowercase hex), oldest first.
 * @property {(hex: string, entry?: LeafEntry) => Promise<void>} appendLeafHash - Append one leaf hash (64 lowercase hex characters, else TypeError) and the public entry that goes with it.
 * @property {() => Promise<Array<{ leaf_hash: string } & LeafEntry>>} getEntries - Every leaf's public entry, oldest first. Rejects with Error if any leaf was stored without one: a log is never published with a gap filled in.
 * @property {() => Promise<Record<string, number>>} getTotals - Hours issued per `YYYY-MM` month.
 * @property {(totals: Record<string, number>) => Promise<void>} setTotals - Replace the totals.
 * @property {(key: string) => Promise<Record<string, any> | null>} getIssued - The record stored for an idempotency key, or null.
 * @property {(key: string, value: Record<string, any>) => Promise<void>} putIssued - Store the record for an idempotency key.
 * @property {(rosterId: string) => Promise<number[]>} getAttempts - Failed-code times (epoch ms) for a roster id.
 * @property {(rosterId: string, timestamps: number[]) => Promise<void>} putAttempts - Replace the failed-code times for a roster id.
 * @property {(options: { now: number, windowMs: number, maxKeys: number }) => Promise<number>} pruneAttempts - Does nothing (and scans nothing) while at most `maxKeys` counters are stored. Over the cap it deletes, in this order: (1) every expired counter (newest failure at least `windowMs` old) of any family; (2) while still over the cap, live `probe:` counters, oldest first; (3) then live counters of other keys (`<rosterId>|<client>`), oldest first. Live `roster:<id>` counters are never evicted for the cap (they are bounded by the roster's size); if they alone exceed the cap they are kept and everything else goes. Returns how many were deleted.
 * @property {<T>(fn: () => Promise<T>) => Promise<T>} atomically - Run `fn` as the only writer; if it throws, every write it made is discarded. Sections must not nest.
 */

const HASH = /^[0-9a-f]{64}$/;

/**
 * @param {unknown} hex - The value to test.
 * @returns {string} The value, when it is a leaf hash. Throws TypeError otherwise.
 */
function checkHash(hex) {
  if (typeof hex !== "string" || !HASH.test(hex)) {
    throw new TypeError("appendLeafHash: expected 64 lowercase hex characters");
  }
  return hex;
}

/**
 * @param {string[]} hashes - The leaf hashes, oldest first.
 * @param {(index: number) => LeafEntry | undefined} entryAt - The stored entry of a leaf.
 * @returns {Array<{ leaf_hash: string } & LeafEntry>} The public entries. Throws Error when a leaf has none.
 */
function joinEntries(hashes, entryAt) {
  return hashes.map((leaf_hash, index) => {
    const entry = entryAt(index);
    if (entry === undefined || entry === null) {
      throw new Error(`leaf ${index} has no entry`);
    }
    return { leaf_hash, month: entry.month, hours: entry.hours, supersedes: entry.supersedes };
  });
}

/**
 * A single-writer queue: sections run one after another, and a failure does not stop the queue.
 */
class SerialQueue {
  /** @type {Promise<unknown>} */
  #tail = Promise.resolve();

  /**
   * @template T
   * @param {() => Promise<T>} fn - The section.
   * @returns {Promise<T>} What the section returns (or its rejection).
   */
  run(fn) {
    const result = this.#tail.then(() => fn());
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/**
 * @param {number[]} times - A counter's failure times, oldest first.
 * @returns {number} The newest time, or -Infinity for none.
 */
function newest(times) {
  let last = -Infinity;
  for (const t of times) {
    if (t > last) {
      last = t;
    }
  }
  return last;
}

/**
 * The `count` entries with the smallest newest time, oldest first.
 *
 * @param {[string, number][]} entries - Counter keys with their newest failure time.
 * @param {number} count - How many to take.
 * @returns {string[]} The keys.
 */
function takeOldest(entries, count) {
  if (count <= 0) {
    return [];
  }
  if (count > 8) {
    return [...entries].sort((x, y) => x[1] - y[1]).slice(0, count).map(([key]) => key);
  }
  const pool = [...entries];
  /** @type {string[]} */
  const taken = [];
  for (let round = 0; round < count && pool.length > 0; round++) {
    let at = 0;
    for (let i = 1; i < pool.length; i++) {
      if (pool[i][1] < pool[at][1]) {
        at = i;
      }
    }
    taken.push(pool[at][0]);
    pool.splice(at, 1);
  }
  return taken;
}

/**
 * Choose the counters to delete (see `IssuerStorage.pruneAttempts` for the order): expired ones of
 * every family, then live `probe:` counters oldest first, then live per-client counters oldest
 * first, never a live `roster:` counter.
 *
 * @param {() => Iterable<[string, number[]]>} counters - Each counter key with its failure times; callable more than once.
 * @param {{ now: number, windowMs: number, maxKeys: number }} limits - The window and the cap.
 * @returns {string[]} The keys to delete.
 */
function selectDoomed(counters, { now, windowMs, maxKeys }) {
  /** @type {string[]} */
  const doomed = [];
  /** @type {[string, number][]} */
  const probes = [];
  /** @type {[string, number][]} */
  const clients = [];
  let protectedCount = 0;
  for (const [key, times] of counters()) {
    const last = newest(times);
    if (now - last >= windowMs) {
      doomed.push(key);
    } else if (key.startsWith("roster:")) {
      protectedCount += 1;
    } else {
      (key.startsWith("probe:") ? probes : clients).push([key, last]);
    }
  }
  const excess = protectedCount + probes.length + clients.length - maxKeys;
  const fromProbes = takeOldest(probes, Math.min(excess, probes.length));
  doomed.push(...fromProbes);
  doomed.push(...takeOldest(clients, Math.min(excess - fromProbes.length, clients.length)));
  return doomed;
}

/**
 * Storage in process memory. Suited to tests and local runs: it forgets everything on restart.
 * `atomically` is a promise-chain mutex plus an undo log, replayed backwards when the section throws.
 *
 * @implements {IssuerStorage}
 */
export class InMemoryStorage {
  #queue = new SerialQueue();

  /** @type {string[]} */
  #leaves = [];

  /** @type {(LeafEntry | undefined)[]} The entry of each leaf. */
  #entries = [];

  /** @type {Record<string, number>} */
  #totals = {};

  /** @type {Map<string, Record<string, any>>} */
  #issued = new Map();

  /** @type {Map<string, number[]>} */
  #attempts = new Map();

  /** @type {(() => void)[] | null} Inverse operations of the running section, or null outside one. */
  #undo = null;

  /** @returns {number} How many attempt counters are stored (for tests and diagnostics). */
  attemptCounterCount() {
    return this.#attempts.size;
  }

  /** @returns {Promise<string[]>} A copy of the leaf hashes. */
  async getLeafHashes() {
    return [...this.#leaves];
  }

  /**
   * @param {string} hex - The leaf hash.
   * @param {LeafEntry} [entry] - Its public entry.
   * @returns {Promise<void>}
   */
  async appendLeafHash(hex, entry) {
    this.#leaves.push(checkHash(hex));
    this.#entries.push(entry === undefined ? undefined : structuredClone(entry));
    this.#undo?.push(() => {
      this.#leaves.pop();
      this.#entries.pop();
    });
  }

  /** @returns {Promise<Array<{ leaf_hash: string } & LeafEntry>>} Copies of the public entries. */
  async getEntries() {
    return joinEntries(this.#leaves, (index) => this.#entries[index]);
  }

  /** @returns {Promise<Record<string, number>>} A copy of the totals. */
  async getTotals() {
    return { ...this.#totals };
  }

  /**
   * @param {Record<string, number>} totals - The new totals.
   * @returns {Promise<void>}
   */
  async setTotals(totals) {
    const previous = this.#totals;
    this.#totals = { ...totals };
    this.#undo?.push(() => {
      this.#totals = previous;
    });
  }

  /**
   * @param {string} key - The idempotency key.
   * @returns {Promise<Record<string, any> | null>} A copy of the record, or null.
   */
  async getIssued(key) {
    const value = this.#issued.get(key);
    return value === undefined ? null : structuredClone(value);
  }

  /**
   * @param {string} key - The idempotency key.
   * @param {Record<string, any>} value - The record.
   * @returns {Promise<void>}
   */
  async putIssued(key, value) {
    const previous = this.#issued.get(key);
    this.#issued.set(key, structuredClone(value));
    this.#undo?.push(() => (previous === undefined ? this.#issued.delete(key) : this.#issued.set(key, previous)));
  }

  /**
   * @param {string} rosterId - The counter key.
   * @returns {Promise<number[]>} A copy of the failed-code times.
   */
  async getAttempts(rosterId) {
    return [...(this.#attempts.get(rosterId) ?? [])];
  }

  /**
   * @param {string} rosterId - The counter key.
   * @param {number[]} timestamps - The failed-code times.
   * @returns {Promise<void>}
   */
  async putAttempts(rosterId, timestamps) {
    const previous = this.#attempts.get(rosterId);
    this.#attempts.set(rosterId, [...timestamps]);
    this.#undo?.push(() => (previous === undefined ? this.#attempts.delete(rosterId) : this.#attempts.set(rosterId, previous)));
  }

  /**
   * @param {{ now: number, windowMs: number, maxKeys: number }} options - The window and the cap.
   * @returns {Promise<number>} How many counters were deleted.
   */
  async pruneAttempts({ now, windowMs, maxKeys }) {
    if (this.#attempts.size <= maxKeys) {
      return 0;
    }
    const doomed = selectDoomed(() => this.#attempts, { now, windowMs, maxKeys });
    for (const key of doomed) {
      const previous = /** @type {number[]} */ (this.#attempts.get(key));
      this.#attempts.delete(key);
      this.#undo?.push(() => this.#attempts.set(key, previous));
    }
    return doomed.length;
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn - The section.
   * @returns {Promise<T>} What the section returns. A throw rolls every write back.
   */
  atomically(fn) {
    return this.#queue.run(async () => {
      /** @type {(() => void)[]} */
      const undo = [];
      this.#undo = undo;
      try {
        return await fn();
      } catch (error) {
        for (const step of undo.reverse()) {
          step();
        }
        throw error;
      } finally {
        this.#undo = null;
      }
    });
  }
}

/**
 * The part of a Durable Object's `storage` this adapter uses (the real object has more).
 *
 * @typedef {object} DurableObjectStorageLike
 * @property {(key: string) => Promise<any>} get - Read one key (undefined when absent).
 * @property {(keyOrEntries: string | Record<string, any>, value?: any) => Promise<void>} put - Write one key, or an object of keys in one atomic write.
 * @property {(options: { prefix: string }) => Promise<Map<string, any>>} list - Entries whose key starts with the prefix, in key order.
 * @property {(keys: string[]) => Promise<number>} delete - Delete up to 128 keys at once; resolves with how many existed.
 */

/** A pending delete inside a section. */
const TOMBSTONE = Symbol("deleted");
/** A Durable Object accepts at most 128 keys per multi-key put or delete. */
const MAX_KEYS_PER_CALL = 128;
const ATTEMPTS_PREFIX = "attempts:";
const ATTEMPT_COUNT = "meta:attempt_count";

const LEAF_PREFIX = "leaf:";
const ENTRY_PREFIX = "entry:";
const LEAF_COUNT = "meta:leaf_count";
const TOTALS = "meta:totals";

/**
 * Storage over a Cloudflare Durable Object's `state.storage`.
 *
 * Inside `atomically`, writes are held in memory (reads see them) and flushed with one
 * `storage.put({...})`, which a Durable Object commits atomically; a throw discards them. Deleted
 * counters (pruning only) follow in `delete` calls of at most 128 keys; losing one of those to a crash
 * only delays a prune. Sections
 * run one at a time through a promise chain, the same single-writer guarantee a
 * `blockConcurrencyWhile` section gives, without holding up unrelated events. Leaf hashes live in
 * one key each (`leaf:0000000007`) so no value approaches the 128 KiB per-key limit.
 *
 * @implements {IssuerStorage}
 */
export class DurableObjectStorageAdapter {
  #storage;

  #queue = new SerialQueue();

  /** @type {Map<string, any> | null} Writes (or TOMBSTONE for deletes) of the running section, or null outside one. */
  #pending = null;

  /**
   * @param {{ storage: DurableObjectStorageLike }} state - A Durable Object `state` (only `state.storage` is used). Throws TypeError without it.
   */
  constructor(state) {
    if (!state || typeof state !== "object" || !state.storage || typeof state.storage.get !== "function") {
      throw new TypeError("DurableObjectStorageAdapter: expected a Durable Object state with storage");
    }
    this.#storage = state.storage;
  }

  /**
   * @param {string} key - The storage key.
   * @returns {Promise<any>} The value (a copy), or undefined.
   */
  async #read(key) {
    if (this.#pending?.has(key)) {
      const value = this.#pending.get(key);
      return value === TOMBSTONE ? undefined : structuredClone(value);
    }
    return this.#storage.get(key);
  }

  /**
   * @param {string} key - The storage key.
   * @param {any} value - The value.
   * @returns {Promise<void>}
   */
  async #write(key, value) {
    if (this.#pending) {
      this.#pending.set(key, structuredClone(value));
    } else {
      await this.#storage.put(key, value);
    }
  }

  /**
   * @param {string} prefix - A key prefix.
   * @returns {Promise<Map<string, any>>} The stored entries under the prefix, with the running section's writes on top.
   */
  async #listed(prefix) {
    const entries = new Map(await this.#storage.list({ prefix }));
    for (const [key, value] of this.#pending ?? []) {
      if (key.startsWith(prefix)) {
        entries.set(key, value);
      }
    }
    return entries;
  }

  /** @returns {Promise<string[]>} The leaf hashes, oldest first. */
  async getLeafHashes() {
    const entries = await this.#listed(LEAF_PREFIX);
    return [...entries.keys()].sort().map((key) => /** @type {string} */ (entries.get(key)));
  }

  /**
   * @param {string} hex - The leaf hash.
   * @param {LeafEntry} [entry] - Its public entry.
   * @returns {Promise<void>}
   */
  async appendLeafHash(hex, entry) {
    checkHash(hex);
    const count = (await this.#read(LEAF_COUNT)) ?? 0;
    const index = String(count).padStart(10, "0");
    await this.#write(`${LEAF_PREFIX}${index}`, hex);
    if (entry !== undefined) {
      await this.#write(`${ENTRY_PREFIX}${index}`, entry);
    }
    await this.#write(LEAF_COUNT, count + 1);
  }

  /** @returns {Promise<Array<{ leaf_hash: string } & LeafEntry>>} The public entries, oldest first. */
  async getEntries() {
    const entries = await this.#listed(ENTRY_PREFIX);
    return joinEntries(await this.getLeafHashes(), (index) => structuredClone(entries.get(`${ENTRY_PREFIX}${String(index).padStart(10, "0")}`)));
  }

  /** @returns {Promise<Record<string, number>>} The totals. */
  async getTotals() {
    return (await this.#read(TOTALS)) ?? {};
  }

  /**
   * @param {Record<string, number>} totals - The new totals.
   * @returns {Promise<void>}
   */
  async setTotals(totals) {
    await this.#write(TOTALS, totals);
  }

  /**
   * @param {string} key - The idempotency key.
   * @returns {Promise<Record<string, any> | null>} The record, or null.
   */
  async getIssued(key) {
    return (await this.#read(`issued:${key}`)) ?? null;
  }

  /**
   * @param {string} key - The idempotency key.
   * @param {Record<string, any>} value - The record.
   * @returns {Promise<void>}
   */
  async putIssued(key, value) {
    await this.#write(`issued:${key}`, value);
  }

  /**
   * @param {string} rosterId - The roster id.
   * @returns {Promise<number[]>} The failed-code times.
   */
  async getAttempts(rosterId) {
    return (await this.#read(`${ATTEMPTS_PREFIX}${rosterId}`)) ?? [];
  }

  /**
   * @param {string} rosterId - The roster id.
   * @param {number[]} timestamps - The failed-code times.
   * @returns {Promise<void>}
   */
  async putAttempts(rosterId, timestamps) {
    const key = `${ATTEMPTS_PREFIX}${rosterId}`;
    const existed = (await this.#read(key)) !== undefined;
    await this.#write(key, timestamps);
    if (!existed) {
      await this.#write(ATTEMPT_COUNT, ((await this.#read(ATTEMPT_COUNT)) ?? 0) + 1);
    }
  }

  /**
   * @param {{ now: number, windowMs: number, maxKeys: number }} options - The window and the cap.
   * @returns {Promise<number>} How many counters were deleted.
   */
  async pruneAttempts({ now, windowMs, maxKeys }) {
    // The stored counter of attempt keys keeps this cheap: nothing is listed while under the cap.
    if (((await this.#read(ATTEMPT_COUNT)) ?? 0) <= maxKeys) {
      return 0;
    }
    const entries = new Map(await this.#storage.list({ prefix: ATTEMPTS_PREFIX }));
    for (const [key, value] of this.#pending ?? []) {
      if (key.startsWith(ATTEMPTS_PREFIX)) {
        if (value === TOMBSTONE) {
          entries.delete(key);
        } else {
          entries.set(key, value);
        }
      }
    }
    // The family of a counter is read from its logical key, without the storage prefix.
    const doomed = selectDoomed(
      () => [...entries].map(([key, times]) => [key.slice(ATTEMPTS_PREFIX.length), times]),
      { now, windowMs, maxKeys },
    ).map((key) => `${ATTEMPTS_PREFIX}${key}`);
    // Re-count from the listing so any drift in the stored counter heals here.
    await this.#write(ATTEMPT_COUNT, entries.size - doomed.length);
    for (const key of doomed) {
      if (this.#pending) {
        this.#pending.set(key, TOMBSTONE);
      } else {
        await this.#storage.delete([key]);
      }
    }
    return doomed.length;
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn - The section.
   * @returns {Promise<T>} What the section returns. A throw writes nothing.
   */
  atomically(fn) {
    return this.#queue.run(async () => {
      this.#pending = new Map();
      try {
        const result = await fn();
        const writes = this.#pending;
        this.#pending = null;
        /** @type {[string, any][]} */
        const puts = [];
        /** @type {string[]} */
        const deletes = [];
        for (const [key, value] of writes) {
          (value === TOMBSTONE ? deletes : puts).push(/** @type {any} */ (value === TOMBSTONE ? key : [key, value]));
        }
        for (let i = 0; i < puts.length; i += MAX_KEYS_PER_CALL) {
          await this.#storage.put(Object.fromEntries(puts.slice(i, i + MAX_KEYS_PER_CALL)));
        }
        for (let i = 0; i < deletes.length; i += MAX_KEYS_PER_CALL) {
          await this.#storage.delete(deletes.slice(i, i + MAX_KEYS_PER_CALL));
        }
        return result;
      } finally {
        this.#pending = null;
      }
    });
  }
}
