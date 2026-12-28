// Counters for the wallet proxy: what must survive between requests, behind one small interface.
//
// The proxy keeps four kinds of state: a request count per client per window (the rate limit), what
// each client used per day (the daily budget of one connection, in neurons or tokens), the tokens
// reserved per month (the spend cap) and everybody's neurons per day (a `neurons:` key beside the months). `InMemoryStore` serves tests and local runs;
// `DurableObjectStore` wraps a Cloudflare Durable Object's `state.storage`; `RemoteStore` lets a
// Worker use a Durable Object that holds the counters, over its `fetch`. Nothing here imports
// anything platform specific.
//
// The one hard rule is `reserveSpend`, and `reserveClient` with it: check-then-add is a single step.
// Two requests that arrive together cannot both pass a cap that has room for only one.

/**
 * What the proxy handler needs from storage.
 *
 * @typedef {object} ProxyStore
 * @property {(client: string, windowSeconds: number) => Promise<number>} incrRate - Count one request from `client` in the current fixed window (the store's clock divided into `windowSeconds` windows). Returns the new count. At most 5,000 distinct clients are tracked per window; past that every new client shares one overflow bucket, which limits itself.
 * @property {(monthKey: string) => Promise<number>} getSpend - Tokens reserved so far in the month (`YYYY-MM`), or neurons under a `neurons:YYYY-MM-DD` key. Read only.
 * @property {(monthKey: string, tokens: number, cap: number) => Promise<boolean>} reserveSpend - Add `tokens` to the month only if the total stays at or under `cap`. Returns whether it did. Atomic.
 * @property {(monthKey: string, tokens: number) => Promise<void>} addSpend - Add `tokens` to the month with no cap check (used to record real usage above a reservation). Never refunds.
 * @property {(dayKey: string, client: string, tokens: number, cap: number) => Promise<boolean>} reserveClient - Add `tokens` to the client's day (`YYYY-MM-DD`) only if its total stays at or under `cap`. Returns whether it did. Atomic. At most 5,000 distinct clients are tracked per day; past that every new client shares one overflow bucket.
 * @property {(dayKey: string, client: string, tokens: number) => Promise<void>} releaseClient - Give back what was reserved and not used (a later refusal, or a cheaper answer). Never below zero.
 * @property {(dayKey: string, client: string, tokens: number) => Promise<void>} addClient - Add `tokens` to the client's day with no cap check.
 */

/** Distinct clients tracked per rate window; more share the overflow bucket. */
export const MAX_RATE_CLIENTS = 5000;

/** The shared bucket for clients past `MAX_RATE_CLIENTS`. Not a value `clientKey` can produce. */
export const OVERFLOW_CLIENT = "__overflow__";

/**
 * @param {unknown} key - The value to test.
 * @param {string} label - The argument name, for the error.
 * @returns {string} The key. Throws TypeError when it is not a non-empty string.
 */
function checkKey(key, label) {
  if (typeof key !== "string" || key === "" || key === "__proto__") {
    throw new TypeError(`${label}: expected a non-empty string`);
  }
  return key;
}

/**
 * @param {unknown} value - The value to test.
 * @param {string} label - The argument name, for the error.
 * @returns {number} The value. Throws TypeError when it is not a positive safe integer.
 */
function checkPositiveInt(value, label) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label}: expected a positive integer`);
  }
  return value;
}

/**
 * The bucket a client is counted in: its own while there is room to track it, else the shared one.
 *
 * @param {boolean} known - Whether the client is already tracked.
 * @param {number} size - How many clients are tracked.
 * @param {number} max - The most that are tracked.
 * @param {string} client - The client key.
 * @returns {string} The bucket.
 */
function bucket(known, size, max, client) {
  return known || size < max ? client : OVERFLOW_CLIENT;
}

/** @param {string} dayKey @param {string} client @param {number} tokens - Checks the arguments of a client-day operation. */
function checkClientDay(dayKey, client, tokens) {
  checkKey(dayKey, "dayKey");
  checkKey(client, "client");
  checkPositiveInt(tokens, "tokens");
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
 * Storage in process memory. It forgets everything on restart.
 *
 * @implements {ProxyStore}
 */
export class InMemoryStore {
  #now;
  #maxClients;

  /** @type {number | null} The id of the one window held (older windows are dropped). */
  #windowId = null;

  /** @type {Map<string, number>} */
  #counts = new Map();

  /** @type {Map<string, number>} */
  #spend = new Map();

  /** @type {Map<string, Map<string, number>>} Tokens per client, per day. Older days are dropped. */
  #days = new Map();

  /**
   * @param {{ now?: () => number, maxClients?: number }} [options] - `now` returns epoch milliseconds (default `Date.now`); `maxClients` is the distinct clients per window (default 5,000).
   */
  constructor({ now = Date.now, maxClients = MAX_RATE_CLIENTS } = {}) {
    this.#now = now;
    this.#maxClients = maxClients;
  }

  /**
   * @param {string} client - The client key.
   * @param {number} windowSeconds - The window length.
   * @returns {Promise<number>} The new count.
   */
  async incrRate(client, windowSeconds) {
    checkKey(client, "incrRate client");
    checkPositiveInt(windowSeconds, "incrRate windowSeconds");
    const id = Math.floor(this.#now() / (windowSeconds * 1000));
    if (this.#windowId !== id) {
      this.#windowId = id;
      this.#counts = new Map();
    }
    const key = this.#counts.has(client) || this.#counts.size < this.#maxClients ? client : OVERFLOW_CLIENT;
    const count = (this.#counts.get(key) ?? 0) + 1;
    this.#counts.set(key, count);
    return count;
  }

  /**
   * Diagnostics: how much rate state is held.
   *
   * @returns {Promise<{ windows: number, clients: number }>} Windows held and the most clients in one window.
   */
  async inspectRate() {
    return { windows: this.#windowId === null ? 0 : 1, clients: this.#counts.size };
  }

  /**
   * @param {string} monthKey - `YYYY-MM`.
   * @returns {Promise<number>} Tokens reserved so far.
   */
  async getSpend(monthKey) {
    return this.#spend.get(checkKey(monthKey, "getSpend monthKey")) ?? 0;
  }

  /**
   * @param {string} monthKey - `YYYY-MM`.
   * @param {number} tokens - Tokens to reserve.
   * @param {number} cap - The month's ceiling.
   * @returns {Promise<boolean>} Whether the tokens fit (and were added).
   */
  async reserveSpend(monthKey, tokens, cap) {
    checkKey(monthKey, "reserveSpend monthKey");
    checkPositiveInt(tokens, "reserveSpend tokens");
    checkPositiveInt(cap, "reserveSpend cap");
    // No await between the read and the write: in one JavaScript turn nothing else can run.
    const spent = this.#spend.get(monthKey) ?? 0;
    if (spent + tokens > cap) {
      return false;
    }
    this.#spend.set(monthKey, spent + tokens);
    return true;
  }

  /**
   * @param {string} monthKey - `YYYY-MM`.
   * @param {number} tokens - Tokens to add.
   * @returns {Promise<void>}
   */
  async addSpend(monthKey, tokens) {
    checkKey(monthKey, "addSpend monthKey");
    checkPositiveInt(tokens, "addSpend tokens");
    this.#spend.set(monthKey, (this.#spend.get(monthKey) ?? 0) + tokens);
  }

  /** @param {string} dayKey @returns {Map<string, number>} The day's counts, made when first needed. */
  #day(dayKey) {
    let counts = this.#days.get(dayKey);
    if (counts === undefined) {
      for (const day of this.#days.keys()) {
        if (day < dayKey) {
          this.#days.delete(day);
        }
      }
      counts = new Map();
      this.#days.set(dayKey, counts);
    }
    return counts;
  }

  /**
   * @param {string} dayKey - `YYYY-MM-DD`.
   * @param {string} client - The client key.
   * @param {number} tokens - Tokens to reserve.
   * @param {number} cap - The client's ceiling for the day.
   * @returns {Promise<boolean>} Whether the tokens fit (and were added).
   */
  async reserveClient(dayKey, client, tokens, cap) {
    checkClientDay(dayKey, client, tokens);
    checkPositiveInt(cap, "reserveClient cap");
    const counts = this.#day(dayKey);
    const key = bucket(counts.has(client), counts.size, this.#maxClients, client);
    const used = counts.get(key) ?? 0;
    if (used + tokens > cap) {
      return false;
    }
    counts.set(key, used + tokens);
    return true;
  }

  /**
   * @param {string} dayKey - `YYYY-MM-DD`.
   * @param {string} client - The client key.
   * @param {number} tokens - Tokens to give back.
   * @returns {Promise<void>}
   */
  async releaseClient(dayKey, client, tokens) {
    checkClientDay(dayKey, client, tokens);
    const counts = this.#days.get(dayKey);
    if (counts === undefined) {
      return;
    }
    const key = counts.has(client) ? client : OVERFLOW_CLIENT;
    if (counts.has(key)) {
      counts.set(key, Math.max(0, /** @type {number} */ (counts.get(key)) - tokens));
    }
  }

  /**
   * @param {string} dayKey - `YYYY-MM-DD`.
   * @param {string} client - The client key.
   * @param {number} tokens - Tokens to add.
   * @returns {Promise<void>}
   */
  async addClient(dayKey, client, tokens) {
    checkClientDay(dayKey, client, tokens);
    const counts = this.#day(dayKey);
    const key = bucket(counts.has(client), counts.size, this.#maxClients, client);
    counts.set(key, (counts.get(key) ?? 0) + tokens);
  }
}

/**
 * The part of a Durable Object's `storage` this adapter uses (the real object has more).
 *
 * @typedef {object} DurableObjectStorageLike
 * @property {(key: string) => Promise<any>} get - Read one key (undefined when absent).
 * @property {(keyOrEntries: string | Record<string, any>, value?: any) => Promise<void>} put - Write one key, or an object of keys in one atomic write.
 * @property {(keys: string | string[]) => Promise<any>} delete - Delete one key, or several.
 * @property {(options: { prefix: string }) => Promise<Map<string, any>>} list - Entries whose key starts with the prefix.
 */

const RATE_PREFIX = "rate:";
const SPEND_PREFIX = "spend:";
const CLIENT_PREFIX = "client:";

/**
 * Storage over a Cloudflare Durable Object's `state.storage`.
 *
 * Every operation runs through one promise chain, so a read-then-write (the spend check, a rate
 * increment) is one step even though storage calls are asynchronous and a Durable Object lets other
 * events run while one waits. The rate limit keeps ONE entry per window (`rate:<windowId>` holding
 * `{ counts }`, at most 5,001 small keys, well under the 128 KiB value limit); when a new window is
 * first written, every older window entry is deleted, so the work and the storage stay bounded.
 *
 * @implements {ProxyStore}
 */
export class DurableObjectStore {
  #storage;
  #now;
  #maxClients;
  #queue = new SerialQueue();

  /**
   * @param {{ storage: DurableObjectStorageLike }} state - A Durable Object `state` (only `state.storage` is used). Throws TypeError without it.
   * @param {{ now?: () => number, maxClients?: number }} [options] - `now` returns epoch milliseconds (default `Date.now`); `maxClients` is the distinct clients per window (default 5,000).
   */
  constructor(state, { now = Date.now, maxClients = MAX_RATE_CLIENTS } = {}) {
    if (!state || typeof state !== "object" || !state.storage || typeof state.storage.get !== "function") {
      throw new TypeError("DurableObjectStore: expected a Durable Object state with storage");
    }
    this.#storage = state.storage;
    this.#now = now;
    this.#maxClients = maxClients;
  }

  /**
   * @param {string} client - The client key.
   * @param {number} windowSeconds - The window length.
   * @returns {Promise<number>} The new count.
   */
  async incrRate(client, windowSeconds) {
    checkKey(client, "incrRate client");
    checkPositiveInt(windowSeconds, "incrRate windowSeconds");
    return this.#queue.run(async () => {
      const storageKey = `${RATE_PREFIX}${Math.floor(this.#now() / (windowSeconds * 1000))}`;
      /** @type {{ counts: Record<string, number> } | undefined} */
      let entry = await this.#storage.get(storageKey);
      if (entry === undefined) {
        const older = [...(await this.#storage.list({ prefix: RATE_PREFIX })).keys()].filter((k) => k !== storageKey);
        if (older.length > 0) {
          await this.#storage.delete(older);
        }
        entry = { counts: {} };
      }
      const { counts } = entry;
      const key = Object.hasOwn(counts, client) || Object.keys(counts).length < this.#maxClients ? client : OVERFLOW_CLIENT;
      counts[key] = (counts[key] ?? 0) + 1;
      await this.#storage.put(storageKey, entry);
      return counts[key];
    });
  }

  /**
   * Diagnostics: how much rate state is held.
   *
   * @returns {Promise<{ windows: number, clients: number }>} Window entries held and the most clients in one.
   */
  async inspectRate() {
    return this.#queue.run(async () => {
      const entries = await this.#storage.list({ prefix: RATE_PREFIX });
      let clients = 0;
      for (const entry of entries.values()) {
        clients = Math.max(clients, Object.keys(entry.counts).length);
      }
      return { windows: entries.size, clients };
    });
  }

  /**
   * @param {string} monthKey - `YYYY-MM`.
   * @returns {Promise<number>} Tokens reserved so far.
   */
  async getSpend(monthKey) {
    checkKey(monthKey, "getSpend monthKey");
    return this.#queue.run(async () => (await this.#storage.get(`${SPEND_PREFIX}${monthKey}`)) ?? 0);
  }

  /**
   * @param {string} monthKey - `YYYY-MM`.
   * @param {number} tokens - Tokens to reserve.
   * @param {number} cap - The month's ceiling.
   * @returns {Promise<boolean>} Whether the tokens fit (and were added).
   */
  async reserveSpend(monthKey, tokens, cap) {
    checkKey(monthKey, "reserveSpend monthKey");
    checkPositiveInt(tokens, "reserveSpend tokens");
    checkPositiveInt(cap, "reserveSpend cap");
    return this.#queue.run(async () => {
      const storageKey = `${SPEND_PREFIX}${monthKey}`;
      const spent = (await this.#storage.get(storageKey)) ?? 0;
      if (spent + tokens > cap) {
        return false;
      }
      await this.#storage.put(storageKey, spent + tokens);
      return true;
    });
  }

  /**
   * @param {string} monthKey - `YYYY-MM`.
   * @param {number} tokens - Tokens to add.
   * @returns {Promise<void>}
   */
  async addSpend(monthKey, tokens) {
    checkKey(monthKey, "addSpend monthKey");
    checkPositiveInt(tokens, "addSpend tokens");
    await this.#queue.run(async () => {
      const storageKey = `${SPEND_PREFIX}${monthKey}`;
      await this.#storage.put(storageKey, ((await this.#storage.get(storageKey)) ?? 0) + tokens);
    });
  }

  /**
   * One entry holds the day's clients (`client:<day>`, at most 5,001 small keys). When a new day is first written,
   * older days are deleted. Call only inside the queue.
   *
   * @param {string} dayKey - `YYYY-MM-DD`.
   * @returns {Promise<{ storageKey: string, entry: { counts: Record<string, number> } }>} The day's entry.
   */
  async #day(dayKey) {
    const storageKey = `${CLIENT_PREFIX}${dayKey}`;
    /** @type {{ counts: Record<string, number> } | undefined} */
    let entry = await this.#storage.get(storageKey);
    if (entry === undefined) {
      const older = [...(await this.#storage.list({ prefix: CLIENT_PREFIX })).keys()].filter((k) => k < storageKey);
      if (older.length > 0) {
        await this.#storage.delete(older);
      }
      entry = { counts: {} };
    }
    return { storageKey, entry };
  }

  /**
   * @param {string} dayKey - `YYYY-MM-DD`.
   * @param {string} client - The client key.
   * @param {(used: number) => number | null} change - The new total from the old one, or null to write nothing.
   * @returns {Promise<boolean>} Whether something was written.
   */
  #changeClient(dayKey, client, change) {
    return this.#queue.run(async () => {
      const { storageKey, entry } = await this.#day(dayKey);
      const { counts } = entry;
      const key = bucket(Object.hasOwn(counts, client), Object.keys(counts).length, this.#maxClients, client);
      const next = change(counts[key] ?? 0);
      if (next === null) {
        return false;
      }
      counts[key] = next;
      await this.#storage.put(storageKey, entry);
      return true;
    });
  }

  /**
   * @param {string} dayKey - `YYYY-MM-DD`.
   * @param {string} client - The client key.
   * @param {number} tokens - Tokens to reserve.
   * @param {number} cap - The client's ceiling for the day.
   * @returns {Promise<boolean>} Whether the tokens fit (and were added).
   */
  async reserveClient(dayKey, client, tokens, cap) {
    checkClientDay(dayKey, client, tokens);
    checkPositiveInt(cap, "reserveClient cap");
    return this.#changeClient(dayKey, client, (used) => (used + tokens > cap ? null : used + tokens));
  }

  /**
   * @param {string} dayKey - `YYYY-MM-DD`.
   * @param {string} client - The client key.
   * @param {number} tokens - Tokens to give back.
   * @returns {Promise<void>}
   */
  async releaseClient(dayKey, client, tokens) {
    checkClientDay(dayKey, client, tokens);
    await this.#changeClient(dayKey, client, (used) => (used === 0 ? null : Math.max(0, used - tokens)));
  }

  /**
   * @param {string} dayKey - `YYYY-MM-DD`.
   * @param {string} client - The client key.
   * @param {number} tokens - Tokens to add.
   * @returns {Promise<void>}
   */
  async addClient(dayKey, client, tokens) {
    checkClientDay(dayKey, client, tokens);
    await this.#changeClient(dayKey, client, (used) => used + tokens);
  }
}

/**
 * The operations a `RemoteStore` may call on a `ProxyStore`, and nothing else.
 */
export const STORE_OPS = /** @type {const} */ (["incrRate", "getSpend", "reserveSpend", "addSpend", "reserveClient", "releaseClient", "addClient"]);

/**
 * A `ProxyStore` that talks to a Durable Object over its `fetch`: each call is one small JSON POST
 * to `/store`. The Worker keeps the response streaming; only the counters cross to the object.
 *
 * @implements {ProxyStore}
 */
export class RemoteStore {
  #stub;

  /**
   * @param {{ fetch: (request: Request) => Promise<Response> }} stub - A Durable Object stub.
   */
  constructor(stub) {
    this.#stub = stub;
  }

  /**
   * @param {string} op - One of `STORE_OPS`.
   * @param {unknown[]} args - The operation's arguments.
   * @returns {Promise<any>} The operation's result. Throws when the object answers with an error.
   */
  async #call(op, args) {
    const response = await this.#stub.fetch(
      new Request("https://proxy-state.internal/store", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op, args }),
      }),
    );
    if (!response.ok) {
      throw new Error(`store ${op} failed with status ${response.status}`);
    }
    return (await response.json()).result;
  }

  /**
   * @param {string} client - The client key.
   * @param {number} windowSeconds - The window length.
   * @returns {Promise<number>} The new count.
   */
  incrRate(client, windowSeconds) {
    return this.#call("incrRate", [client, windowSeconds]);
  }

  /**
   * @param {string} monthKey - `YYYY-MM`.
   * @returns {Promise<number>} Tokens reserved so far.
   */
  getSpend(monthKey) {
    return this.#call("getSpend", [monthKey]);
  }

  /**
   * @param {string} monthKey - `YYYY-MM`.
   * @param {number} tokens - Tokens to reserve.
   * @param {number} cap - The month's ceiling.
   * @returns {Promise<boolean>} Whether the tokens fit.
   */
  reserveSpend(monthKey, tokens, cap) {
    return this.#call("reserveSpend", [monthKey, tokens, cap]);
  }

  /**
   * @param {string} monthKey - `YYYY-MM`.
   * @param {number} tokens - Tokens to add.
   * @returns {Promise<void>}
   */
  async addSpend(monthKey, tokens) {
    await this.#call("addSpend", [monthKey, tokens]);
  }

  /**
   * @param {string} dayKey - `YYYY-MM-DD`.
   * @param {string} client - The client key.
   * @param {number} tokens - Tokens to reserve.
   * @param {number} cap - The client's ceiling for the day.
   * @returns {Promise<boolean>} Whether the tokens fit.
   */
  reserveClient(dayKey, client, tokens, cap) {
    return this.#call("reserveClient", [dayKey, client, tokens, cap]);
  }

  /**
   * @param {string} dayKey - `YYYY-MM-DD`.
   * @param {string} client - The client key.
   * @param {number} tokens - Tokens to give back.
   * @returns {Promise<void>}
   */
  async releaseClient(dayKey, client, tokens) {
    await this.#call("releaseClient", [dayKey, client, tokens]);
  }

  /**
   * @param {string} dayKey - `YYYY-MM-DD`.
   * @param {string} client - The client key.
   * @param {number} tokens - Tokens to add.
   * @returns {Promise<void>}
   */
  async addClient(dayKey, client, tokens) {
    await this.#call("addClient", [dayKey, client, tokens]);
  }
}
