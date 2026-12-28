// A fake Durable Object `state.storage`: the same method names and copy semantics as the real one
// (values are structured-cloned in and out, list is in key order), plus a call log for assertions.

export class FakeDoStorage {
  map = new Map();
  /** @type {any[]} */
  putCalls = [];
  /** @type {string[][]} */
  deleteCalls = [];
  /** @type {string[]} */
  listCalls = [];

  async get(key) {
    return structuredClone(this.map.get(key));
  }

  async put(keyOrEntries, value) {
    this.putCalls.push(keyOrEntries);
    if (typeof keyOrEntries === "string") {
      this.map.set(keyOrEntries, structuredClone(value));
    } else {
      for (const [k, v] of Object.entries(keyOrEntries)) {
        this.map.set(k, structuredClone(v));
      }
    }
  }

  async delete(keys) {
    this.deleteCalls.push([...keys]);
    let n = 0;
    for (const k of keys) {
      n += this.map.delete(k) ? 1 : 0;
    }
    return n;
  }

  async list({ prefix = "" } = {}) {
    this.listCalls.push(prefix);
    return new Map([...this.map].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  /** @returns {number} How many attempt counters are stored. */
  attemptCounterCount() {
    return [...this.map.keys()].filter((k) => k.startsWith("attempts:")).length;
  }
}
