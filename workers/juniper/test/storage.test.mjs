import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryStorage, DurableObjectStorageAdapter } from "../src/storage.js";

class FakeDoStorage {
  map = new Map();
  ops = [];
  async get(key) {
    this.ops.push(["get", key]);
    return structuredClone(this.map.get(key));
  }
  async put(keyOrEntries, value) {
    this.ops.push(["put", keyOrEntries, value]);
    if (typeof keyOrEntries === "string") {
      this.map.set(keyOrEntries, structuredClone(value));
    } else {
      for (const [k, v] of Object.entries(keyOrEntries)) {
        this.map.set(k, structuredClone(v));
      }
    }
  }
}

/** Both implementations must pass the same behavioural tests. */
const makers = {
  InMemoryStorage: (now) => {
    const s = new InMemoryStorage({ now });
    return { s, receipts: async () => s.receipts };
  },
  DurableObjectStorageAdapter: (now) => {
    const raw = new FakeDoStorage();
    const s = new DurableObjectStorageAdapter({ storage: raw }, { now });
    return { s, raw, receipts: async () => (await raw.get("receipts")) ?? 0 };
  },
};

for (const [name, make] of Object.entries(makers)) {
  test(`${name}: incrReceipts counts one by one and returns the new total`, async () => {
    const { s, receipts } = make(() => 0);
    assert.equal(await s.incrReceipts(), 1);
    assert.equal(await s.incrReceipts(), 2);
    assert.equal(await receipts(), 2);
  });

  test(`${name}: concurrent incrReceipts calls do not lose a count`, async () => {
    const { s, receipts } = make(() => 0);
    const totals = await Promise.all(Array.from({ length: 10 }, () => s.incrReceipts()));
    assert.deepEqual([...totals].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(await receipts(), 10);
  });

  test(`${name}: incrRate counts per key inside a window and starts over after it`, async () => {
    let t = 1_000_000;
    const { s } = make(() => t);
    assert.equal(await s.incrRate("a", 60), 1);
    assert.equal(await s.incrRate("a", 60), 2);
    assert.equal(await s.incrRate("b", 60), 1);
    t += 59_000;
    assert.equal(await s.incrRate("a", 60), 3);
    t += 1_000;
    assert.equal(await s.incrRate("a", 60), 1, "the window has ended");
    assert.equal(await s.incrRate("b", 60), 1);
  });

  test(`${name}: the rate table is bounded`, async () => {
    const { s } = make(() => 5);
    for (let i = 0; i < 12_000; i++) {
      await s.incrRate(`client-${i}`, 60);
    }
    assert.ok(s.rateKeyCount() <= 10_000);
    assert.equal(await s.incrRate("client-11999", 60), 2, "the newest keys are kept");
  });
}

test("DurableObjectStorageAdapter: the only key ever written is the receipt counter", async () => {
  const raw = new FakeDoStorage();
  const s = new DurableObjectStorageAdapter({ storage: raw });
  await s.incrRate("a", 60);
  await s.incrReceipts();
  await s.incrReceipts();
  assert.deepEqual([...raw.map.keys()], ["receipts"]);
  assert.equal(raw.map.get("receipts"), 2);
  assert.ok(raw.ops.filter(([op]) => op === "put").every(([, key]) => key === "receipts" || (typeof key === "object" && Object.keys(key).join() === "receipts")));
});

test("DurableObjectStorageAdapter: the counter survives a new adapter over the same storage", async () => {
  const raw = new FakeDoStorage();
  await new DurableObjectStorageAdapter({ storage: raw }).incrReceipts();
  assert.equal(await new DurableObjectStorageAdapter({ storage: raw }).incrReceipts(), 2);
});

test("DurableObjectStorageAdapter: a state without storage is a TypeError", () => {
  assert.throws(() => new DurableObjectStorageAdapter(/** @type {any} */ ({})), TypeError);
  assert.throws(() => new DurableObjectStorageAdapter(/** @type {any} */ (null)), TypeError);
});

test("InMemoryStorage: the call log names each method once per call, and holds no payload", async () => {
  const s = new InMemoryStorage();
  await s.incrRate("k", 60);
  await s.incrReceipts();
  assert.deepEqual(s.calls, ["incrRate", "incrReceipts"]);
});
