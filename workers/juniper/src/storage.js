// Storage for the Juniper worker: one counter, and nothing else.
//
// The worker is a simulated state agency's front desk. It must never hold what a caller sends it,
// so the only thing it persists is how many receipts it has issued (`incrReceipts`). A per-client
// call counter (`incrRate`) supports the rate limit; it lives in process memory and is never
// written to durable storage, so a restart gives clients a fresh minute and costs nothing else.
//
// `InMemoryStorage` serves tests and local runs and keeps a log of method names (never arguments)
// so a test can assert exactly what the handler touched. `DurableObjectStorageAdapter` wraps a
// Cloudflare Durable Object's `state.storage`; the single key it ever writes is `receipts`.
// Neither imports anything platform specific.

/**
 * What the Juniper handler needs from storage.
 *
 * @typedef {object} JuniperStorage
 * @property {() => Promise<number>} incrReceipts - Add one to the receipt counter and return the new total.
 * @property {(key: string, windowSeconds: number) => Promise<number>} incrRate - Count one call for `key` in its current fixed window (the window opens at the key's first call) and return how many calls the window holds, this one included.
 */

const RECEIPTS_KEY = "receipts";
/** The rate table never holds more keys than this; the oldest are dropped first. */
const MAX_RATE_KEYS = 10_000;
/** Expired windows are swept once the table passes this size. */
const SWEEP_ABOVE = 1_000;
/** ...and at most this often, so a flood of new keys cannot make every call scan the table. */
const SWEEP_EVERY_MS = 10_000;

/**
 * An in-memory fixed-window counter table with a size cap.
 */
class RateTable {
  /** @type {Map<string, { count: number, expires: number }>} */
  #windows = new Map();

  #now;

  /** @type {number} Earliest time of the next sweep of expired windows. */
  #nextSweep = 0;

  /**
   * @param {() => number} now - The clock, in epoch milliseconds.
   */
  constructor(now) {
    this.#now = now;
  }

  /** @returns {number} How many keys the table holds. */
  get size() {
    return this.#windows.size;
  }

  /**
   * @param {string} key - The counter key.
   * @param {number} windowSeconds - The window length.
   * @returns {number} Calls in the key's current window, this one included.
   */
  incr(key, windowSeconds) {
    const now = this.#now();
    const found = this.#windows.get(key);
    if (found !== undefined && found.expires > now) {
      found.count += 1;
      return found.count;
    }
    this.#windows.delete(key);
    this.#windows.set(key, { count: 1, expires: now + windowSeconds * 1000 });
    if (this.#windows.size > SWEEP_ABOVE && now >= this.#nextSweep) {
      this.#nextSweep = now + SWEEP_EVERY_MS;
      for (const [k, w] of this.#windows) {
        if (w.expires <= now) {
          this.#windows.delete(k);
        }
      }
    }
    while (this.#windows.size > MAX_RATE_KEYS) {
      const oldest = /** @type {string} */ (this.#windows.keys().next().value);
      this.#windows.delete(oldest);
    }
    return 1;
  }
}

/**
 * Storage in process memory. It forgets everything on restart.
 *
 * @implements {JuniperStorage}
 */
export class InMemoryStorage {
  #receipts = 0;

  #rate;

  /** @type {string[]} */
  #calls = [];

  /**
   * @param {{ now?: () => number }} [options] - A clock in epoch milliseconds (default `Date.now`).
   */
  constructor({ now = Date.now } = {}) {
    this.#rate = new RateTable(now);
  }

  /** @returns {number} The receipt counter. */
  get receipts() {
    return this.#receipts;
  }

  /** @returns {string[]} The names of the storage methods called so far, in order. Never arguments. */
  get calls() {
    return [...this.#calls];
  }

  /** @returns {number} How many keys the rate table holds. */
  rateKeyCount() {
    return this.#rate.size;
  }

  /** @returns {Promise<number>} The new receipt total. */
  async incrReceipts() {
    this.#calls.push("incrReceipts");
    this.#receipts += 1;
    return this.#receipts;
  }

  /**
   * @param {string} key - The counter key.
   * @param {number} windowSeconds - The window length.
   * @returns {Promise<number>} Calls in the window, this one included.
   */
  async incrRate(key, windowSeconds) {
    this.#calls.push("incrRate");
    return this.#rate.incr(key, windowSeconds);
  }
}

/**
 * The part of a Durable Object's `storage` this adapter uses (the real object has more).
 *
 * @typedef {object} DurableObjectStorageLike
 * @property {(key: string) => Promise<any>} get - Read one key (undefined when absent).
 * @property {(key: string, value: any) => Promise<void>} put - Write one key.
 */

/**
 * Storage over a Cloudflare Durable Object's `state.storage`. The receipt counter is the only
 * durable key (`receipts`); increments run one at a time so none is lost. Rate counters stay in
 * this object's memory.
 *
 * @implements {JuniperStorage}
 */
export class DurableObjectStorageAdapter {
  #storage;

  #rate;

  /** @type {Promise<unknown>} */
  #tail = Promise.resolve();

  /**
   * @param {{ storage: DurableObjectStorageLike }} state - A Durable Object `state` (only `state.storage` is used). Throws TypeError without it.
   * @param {{ now?: () => number }} [options] - A clock in epoch milliseconds (default `Date.now`).
   */
  constructor(state, { now = Date.now } = {}) {
    if (!state || typeof state !== "object" || !state.storage || typeof state.storage.get !== "function" || typeof state.storage.put !== "function") {
      throw new TypeError("DurableObjectStorageAdapter: expected a Durable Object state with storage");
    }
    this.#storage = state.storage;
    this.#rate = new RateTable(now);
  }

  /** @returns {number} How many keys the rate table holds. */
  rateKeyCount() {
    return this.#rate.size;
  }

  /** @returns {Promise<number>} The new receipt total. */
  incrReceipts() {
    const result = this.#tail.then(async () => {
      const next = ((await this.#storage.get(RECEIPTS_KEY)) ?? 0) + 1;
      await this.#storage.put(RECEIPTS_KEY, next);
      return next;
    });
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /**
   * @param {string} key - The counter key.
   * @param {number} windowSeconds - The window length.
   * @returns {Promise<number>} Calls in the window, this one included.
   */
  async incrRate(key, windowSeconds) {
    return this.#rate.incr(key, windowSeconds);
  }
}
