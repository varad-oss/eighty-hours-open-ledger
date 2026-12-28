import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryStore, DurableObjectStore } from "../src/store.js";

/** A fake Durable Object `state.storage`: same method names as the real one. */
class FakeDoStorage {
  map = new Map();
  /** @param {{ clone?: boolean }} [opts] - `clone: false` skips the copy a real Durable Object makes (only for the 20,000-client volume test). */
  constructor({ clone = true } = {}) {
    this.copy = clone ? structuredClone : (v) => v;
  }
  async get(key) {
    await Promise.resolve();
    return this.copy(this.map.get(key));
  }
  async put(keyOrEntries, value) {
    await Promise.resolve();
    if (typeof keyOrEntries === "string") {
      this.map.set(keyOrEntries, this.copy(value));
    } else {
      for (const [k, v] of Object.entries(keyOrEntries)) {
        this.map.set(k, this.copy(v));
      }
    }
  }
  async delete(keys) {
    await Promise.resolve();
    const list = Array.isArray(keys) ? keys : [keys];
    let n = 0;
    for (const k of list) {
      n += this.map.delete(k) ? 1 : 0;
    }
    return Array.isArray(keys) ? n : n > 0;
  }
  async list({ prefix = "" } = {}) {
    await Promise.resolve();
    return new Map([...this.map].filter(([k]) => k.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }
}

const clk = { ms: 1_000_000 };
const now = () => clk.ms;

const implementations = [
  ["InMemoryStore", () => new InMemoryStore({ now })],
  ["DurableObjectStore", (fast) => new DurableObjectStore({ storage: new FakeDoStorage({ clone: !fast }) }, { now })],
];

for (const [name, make] of implementations) {
  test(`${name}: incrRate counts per client within a fixed window and starts again in the next`, async () => {
    clk.ms = 1_000_000; // 1_000_000 ms is 16 min 40 s: window 16 of 60 s ends at 1_020_000
    const s = make();
    assert.equal(await s.incrRate("a", 60), 1);
    assert.equal(await s.incrRate("a", 60), 2);
    assert.equal(await s.incrRate("b", 60), 1);
    clk.ms = 1_019_999;
    assert.equal(await s.incrRate("a", 60), 3);
    clk.ms = 1_020_000;
    assert.equal(await s.incrRate("a", 60), 1, "a new window");
    assert.equal(await s.incrRate("b", 60), 1);
  });

  test(`${name}: a stale window is removed when a new one is written`, async () => {
    clk.ms = 2_000_000;
    const s = make();
    await s.incrRate("a", 60);
    await s.incrRate("b", 60);
    assert.deepEqual(await s.inspectRate(), { windows: 1, clients: 2 });
    clk.ms += 60_000;
    await s.incrRate("c", 60);
    assert.deepEqual(await s.inspectRate(), { windows: 1, clients: 1 });
    clk.ms += 600_000;
    await s.incrRate("d", 60);
    assert.deepEqual(await s.inspectRate(), { windows: 1, clients: 1 });
  });

  test(`${name}: 20,000 distinct clients leave the state bounded (at most 5,001 keys) and the overflow bucket limits itself`, async () => {
    clk.ms = 3_000_000;
    const s = make(true);
    for (let i = 0; i < 20_000; i++) {
      await s.incrRate(`client-${i}`, 60);
    }
    const stats = await s.inspectRate();
    assert.ok(stats.windows <= 2, `windows ${stats.windows}`);
    assert.ok(stats.clients <= 5001, `clients ${stats.clients}`);
    assert.equal(stats.clients, 5001, "5,000 tracked clients plus the overflow bucket");
    // 15,000 clients landed in the overflow bucket, so it is far past any per-minute limit
    assert.equal(await s.incrRate("brand-new-client", 60), 15_001);
    // a tracked client keeps its own count
    assert.equal(await s.incrRate("client-0", 60), 2);
    assert.equal(await s.incrRate("client-4999", 60), 2);
    // the next window starts clean
    clk.ms += 60_000;
    assert.equal(await s.incrRate("brand-new-client", 60), 1);
  });

  test(`${name}: addSpend adds without a cap check and is visible to reserveSpend`, async () => {
    const s = make();
    await s.addSpend("2026-11", 700);
    await s.addSpend("2026-11", 500);
    assert.equal(await s.getSpend("2026-11"), 1200);
    assert.equal(await s.reserveSpend("2026-11", 1, 1000), false, "already over the cap");
    assert.equal(await s.getSpend("2026-12"), 0);
    await assert.rejects(s.addSpend("2026-11", 0), TypeError);
    await assert.rejects(s.addSpend("2026-11", -3), TypeError);
    await assert.rejects(s.addSpend("", 3), TypeError);
  });

  test(`${name}: getSpend starts at 0 and reserveSpend adds only while it stays within the cap`, async () => {
    const s = make();
    assert.equal(await s.getSpend("2026-11"), 0);
    assert.equal(await s.reserveSpend("2026-11", 600, 1000), true);
    assert.equal(await s.getSpend("2026-11"), 600);
    assert.equal(await s.reserveSpend("2026-11", 600, 1000), false);
    assert.equal(await s.getSpend("2026-11"), 600, "a refused reservation adds nothing");
    assert.equal(await s.reserveSpend("2026-11", 400, 1000), true, "exactly the cap is allowed");
    assert.equal(await s.getSpend("2026-11"), 1000);
    assert.equal(await s.reserveSpend("2026-11", 1, 1000), false);
  });

  test(`${name}: months are separate counters`, async () => {
    const s = make();
    assert.equal(await s.reserveSpend("2026-11", 900, 1000), true);
    assert.equal(await s.getSpend("2026-12"), 0);
    assert.equal(await s.reserveSpend("2026-12", 900, 1000), true);
  });

  test(`${name}: reserveSpend is atomic under Promise.all`, async () => {
    const s = make();
    const results = await Promise.all(Array.from({ length: 10 }, () => s.reserveSpend("2026-11", 300, 1000)));
    assert.equal(results.filter(Boolean).length, 3);
    assert.equal(await s.getSpend("2026-11"), 900);
  });

  test(`${name}: incrRate is atomic under Promise.all`, async () => {
    clk.ms = 5_000_000;
    const s = make();
    const counts = await Promise.all(Array.from({ length: 25 }, () => s.incrRate("k", 60)));
    assert.deepEqual([...counts].sort((a, b) => a - b), Array.from({ length: 25 }, (_, i) => i + 1));
  });

  test(`${name}: bad arguments throw TypeError`, async () => {
    const s = make();
    for (const tokens of [0, -1, 1.5, NaN, Infinity, "5"]) {
      await assert.rejects(s.reserveSpend("2026-11", tokens, 1000), TypeError, String(tokens));
    }
    await assert.rejects(s.reserveSpend("2026-11", 1, 0), TypeError);
    await assert.rejects(s.incrRate("k", 0), TypeError);
    await assert.rejects(s.incrRate(7, 60), TypeError);
    await assert.rejects(s.incrRate("__proto__", 60), TypeError);
  });
}

test("DurableObjectStore: state survives a new instance over the same storage; one entry per window", async () => {
  clk.ms = 9_000_000;
  const storage = new FakeDoStorage();
  const first = new DurableObjectStore({ storage }, { now });
  await first.reserveSpend("2026-11", 250, 1000);
  await first.addSpend("2026-11", 50);
  await first.incrRate("old", 60);
  const second = new DurableObjectStore({ storage }, { now });
  assert.equal(await second.getSpend("2026-11"), 300);
  assert.equal(await second.reserveSpend("2026-11", 800, 1000), false);
  assert.equal(await second.incrRate("old", 60), 2, "the count is in storage");
  clk.ms += 61_000;
  await second.incrRate("new", 60);
  const rateKeys = [...storage.map.keys()].filter((k) => k.startsWith("rate:"));
  assert.equal(rateKeys.length, 1, "the older window entry is gone");
  assert.deepEqual(storage.map.get(rateKeys[0]), { counts: { new: 1 } });
});

test("DurableObjectStore: a full window of worst-case client keys stays under the 128 KiB value limit", async () => {
  clk.ms = 11_000_000;
  const storage = new FakeDoStorage();
  const s = new DurableObjectStore({ storage }, { now });
  for (let i = 0; i < 5001; i++) {
    await s.incrRate(`ffff${i.toString(16).padStart(12, "0")}`, 60);
  }
  const [entry] = [...storage.map.entries()].filter(([k]) => k.startsWith("rate:")).map(([, v]) => v);
  assert.ok(Object.keys(entry.counts).length <= 5001);
  assert.ok(JSON.stringify(entry).length < 120 * 1024, `entry is ${JSON.stringify(entry).length} bytes`);
});

test("DurableObjectStore: a storage failure leaves the spend unchanged and does not wedge the queue", async () => {
  const storage = new FakeDoStorage();
  const s = new DurableObjectStore({ storage }, { now });
  const realPut = storage.put.bind(storage);
  storage.put = async () => {
    throw new Error("write failed");
  };
  await assert.rejects(s.reserveSpend("2026-11", 100, 1000), /write failed/);
  storage.put = realPut;
  assert.equal(await s.getSpend("2026-11"), 0);
  assert.equal(await s.reserveSpend("2026-11", 100, 1000), true);
});

test("DurableObjectStore: construction needs a state with storage", () => {
  assert.throws(() => new DurableObjectStore({}), TypeError);
  assert.throws(() => new DurableObjectStore(null), TypeError);
});

for (const [name, make] of implementations) {
  test(`${name}: reserveClient keeps each client within its day, and a new day starts again`, async () => {
    const s = make();
    assert.equal(await s.reserveClient("2026-11-19", "a", 600, 1000), true);
    assert.equal(await s.reserveClient("2026-11-19", "a", 500, 1000), false);
    assert.equal(await s.reserveClient("2026-11-19", "a", 400, 1000), true, "exactly the cap; the refusal added nothing");
    assert.equal(await s.reserveClient("2026-11-19", "b", 1000, 1000), true);
    assert.equal(await s.reserveClient("2026-11-20", "a", 1000, 1000), true);
    for (const bad of [["", "a", 1, 1], ["2026-11-19", "", 1, 1], ["2026-11-19", "a", 0, 1], ["2026-11-19", "a", 1, 1.5]]) {
      await assert.rejects(s.reserveClient(...bad), TypeError);
    }
  });

  test(`${name}: releaseClient gives tokens back and never goes below zero; addClient adds with no cap`, async () => {
    const s = make();
    await s.reserveClient("2026-11-19", "a", 600, 1000);
    await s.releaseClient("2026-11-19", "a", 600);
    await s.releaseClient("2026-11-19", "a", 600);
    assert.equal(await s.reserveClient("2026-11-19", "a", 1000, 1000), true);
    assert.equal(await s.reserveClient("2026-11-19", "a", 1, 1000), false);
    await s.addClient("2026-11-19", "c", 2000);
    assert.equal(await s.reserveClient("2026-11-19", "c", 1, 1000), false);
  });

  test(`${name}: reserveClient is atomic under Promise.all`, async () => {
    const s = make();
    const results = await Promise.all(Array.from({ length: 10 }, () => s.reserveClient("2026-11-19", "a", 300, 1000)));
    assert.equal(results.filter(Boolean).length, 3);
  });

  test(`${name}: past 5,000 clients in one day the rest share one budget`, async () => {
    const s = make(true);
    for (let i = 0; i < 5000; i++) {
      await s.reserveClient("2026-11-19", `client-${i}`, 1, 1000);
    }
    assert.equal(await s.reserveClient("2026-11-19", "new-1", 1000, 1000), true);
    assert.equal(await s.reserveClient("2026-11-19", "new-2", 1, 1000), false, "the shared bucket is full");
    assert.equal(await s.reserveClient("2026-11-19", "client-0", 1, 1000), true, "a tracked client keeps its own");
  });
}

test("DurableObjectStore keeps one entry for the current day's clients and drops older days", async () => {
  const storage = new FakeDoStorage();
  const s = new DurableObjectStore({ storage }, { now });
  await s.reserveClient("2026-11-19", "a", 5, 100);
  await s.reserveClient("2026-11-20", "a", 5, 100);
  assert.deepEqual([...storage.map.keys()].filter((k) => k.startsWith("client:")), ["client:2026-11-20"]);
});
