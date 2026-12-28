import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryStorage, DurableObjectStorageAdapter } from "../src/storage.js";
import { FakeDoStorage } from "./helpers/fake-do.mjs";

const H = (n) => n.toString(16).padStart(64, "0");

/** Contract tests every storage implementation must pass. */
const implementations = [
  ["InMemoryStorage", () => new InMemoryStorage()],
  ["DurableObjectStorageAdapter", () => new DurableObjectStorageAdapter({ storage: new FakeDoStorage() })],
];

for (const [name, make] of implementations) {
  test(`${name}: leaf hashes keep their order`, async () => {
    const s = make();
    assert.deepEqual(await s.getLeafHashes(), []);
    for (let i = 0; i < 12; i++) {
      await s.appendLeafHash(H(i));
    }
    assert.deepEqual(await s.getLeafHashes(), Array.from({ length: 12 }, (_, i) => H(i)));
  });

  test(`${name}: each leaf keeps the public entry written with it, and a rollback drops it`, async () => {
    const s = make();
    await s.appendLeafHash(H(1), { month: "2026-11", hours: 24, supersedes: null });
    await s.atomically(async () => s.appendLeafHash(H(2), { month: "2026-11", hours: 24, supersedes: 0 }));
    await assert.rejects(
      s.atomically(async () => {
        await s.appendLeafHash(H(3), { month: "2026-12", hours: 1, supersedes: null });
        throw new Error("boom");
      }),
      /boom/,
    );
    const expected = [
      { leaf_hash: H(1), month: "2026-11", hours: 24, supersedes: null },
      { leaf_hash: H(2), month: "2026-11", hours: 24, supersedes: 0 },
    ];
    assert.deepEqual(await s.getEntries(), expected);
    (await s.getEntries())[0].hours = 999;
    assert.deepEqual(await s.getEntries(), expected, "reads are copies");
    await s.appendLeafHash(H(4));
    await assert.rejects(s.getEntries(), /entry/, "a leaf with no entry is never published as if it had one");
  });

  test(`${name}: totals, issued records and attempts round trip as copies`, async () => {
    const s = make();
    assert.deepEqual(await s.getTotals(), {});
    await s.setTotals({ "2026-11": 24 });
    const t = await s.getTotals();
    t["2026-11"] = 999;
    assert.deepEqual(await s.getTotals(), { "2026-11": 24 });
    assert.equal(await s.getIssued("k"), null);
    await s.putIssued("k", { leaf_index: 3, subject_commitment: "ab" });
    assert.deepEqual(await s.getIssued("k"), { leaf_index: 3, subject_commitment: "ab" });
    assert.deepEqual(await s.getAttempts("NG-0001"), []);
    await s.putAttempts("NG-0001", [1, 2, 3]);
    assert.deepEqual(await s.getAttempts("NG-0001"), [1, 2, 3]);
    assert.deepEqual(await s.getAttempts("NG-0002"), []);
  });

  test(`${name}: atomically returns the result and sees its own writes`, async () => {
    const s = make();
    const out = await s.atomically(async () => {
      await s.appendLeafHash(H(1));
      await s.appendLeafHash(H(2));
      await s.setTotals({ a: 1 });
      await s.putIssued("k", { v: 1 });
      return [await s.getLeafHashes(), await s.getTotals(), await s.getIssued("k")];
    });
    assert.deepEqual(out, [[H(1), H(2)], { a: 1 }, { v: 1 }]);
    assert.deepEqual(await s.getLeafHashes(), [H(1), H(2)]);
  });

  test(`${name}: a throw inside atomically leaves nothing behind`, async () => {
    const s = make();
    await s.appendLeafHash(H(0));
    await s.setTotals({ a: 1 });
    await assert.rejects(
      s.atomically(async () => {
        await s.appendLeafHash(H(1));
        await s.setTotals({ a: 2 });
        await s.putIssued("k", { v: 1 });
        await s.putAttempts("r", [5]);
        throw new Error("boom");
      }),
      /boom/,
    );
    assert.deepEqual(await s.getLeafHashes(), [H(0)]);
    assert.deepEqual(await s.getTotals(), { a: 1 });
    assert.equal(await s.getIssued("k"), null);
    assert.deepEqual(await s.getAttempts("r"), []);
    await s.atomically(async () => s.appendLeafHash(H(9)));
    assert.deepEqual(await s.getLeafHashes(), [H(0), H(9)], "the queue still works after a failure");
  });

  test(`${name}: pruneAttempts drops expired counters and keeps live ones`, async () => {
    const s = make();
    const W = 600_000;
    await s.putAttempts("old", [1000, 2000]);
    await s.putAttempts("edge", [2001]);
    await s.putAttempts("fresh", [1000 + W + 5]);
    await s.putAttempts("empty", []);
    const removed = await s.pruneAttempts({ now: 1000 + W + 1000, windowMs: W, maxKeys: 3 });
    assert.equal(removed, 2, "old (newest 2000 is exactly one window old) and empty go; edge (one ms younger) stays");
    assert.deepEqual(await s.getAttempts("old"), []);
    assert.deepEqual(await s.getAttempts("edge"), [2001]);
    assert.deepEqual(await s.getAttempts("fresh"), [1000 + W + 5]);
  });

  test(`${name}: pruneAttempts enforces the cap by dropping the counters with the oldest newest time`, async () => {
    const s = make();
    for (let i = 0; i < 12; i++) {
      await s.putAttempts(`k${i}`, [100 + i]);
    }
    assert.equal(await s.pruneAttempts({ now: 200, windowMs: 600_000, maxKeys: 10 }), 2);
    assert.deepEqual(await s.getAttempts("k0"), []);
    assert.deepEqual(await s.getAttempts("k1"), []);
    assert.deepEqual(await s.getAttempts("k2"), [102]);
    assert.equal(await s.pruneAttempts({ now: 200, windowMs: 600_000, maxKeys: 3 }), 7, "a larger excess");
    assert.deepEqual(await s.getAttempts("k11"), [111]);
    assert.deepEqual(await s.getAttempts("k8"), []);
    assert.equal(await s.pruneAttempts({ now: 200, windowMs: 600_000, maxKeys: 3 }), 0);
  });

  test(`${name}: a prune inside a section that throws is undone`, async () => {
    const s = make();
    await s.putAttempts("a", [100]);
    await assert.rejects(
      s.atomically(async () => {
        assert.equal(await s.pruneAttempts({ now: 10_000_000, windowMs: 1000, maxKeys: 0 }), 1);
        assert.deepEqual(await s.getAttempts("a"), [], "the section sees its own delete");
        throw new Error("boom");
      }),
    );
    assert.deepEqual(await s.getAttempts("a"), [100]);
  });

  test(`${name}: a prune inside a section is committed with it`, async () => {
    const s = make();
    await s.putAttempts("a", [100]);
    await s.atomically(async () => {
      await s.putAttempts("b", [10_000_000]);
      await s.pruneAttempts({ now: 10_000_000, windowMs: 1000, maxKeys: 1 });
    });
    assert.deepEqual(await s.getAttempts("a"), []);
    assert.deepEqual(await s.getAttempts("b"), [10_000_000]);
  });

  test(`${name}: pruneAttempts does nothing while at most maxKeys counters are stored`, async () => {
    const s = make();
    await s.putAttempts("old", [1]);
    await s.putAttempts("roster:R", [1]);
    assert.equal(await s.pruneAttempts({ now: 10_000_000, windowMs: 1000, maxKeys: 2 }), 0, "expired but under the cap: left for later");
    assert.deepEqual(await s.getAttempts("old"), [1]);
  });

  test(`${name}: over the cap, probe counters go before per-client counters, oldest first`, async () => {
    const s = make();
    await s.putAttempts("NG-0001|locked", [100, 101, 102, 103, 104]); // the oldest live counter, a locked client
    for (let i = 0; i < 6; i++) {
      await s.putAttempts(`probe:p${i}`, [200 + i]);
    }
    await s.putAttempts("NG-0001|late", [300]);
    assert.equal(await s.pruneAttempts({ now: 400, windowMs: 600_000, maxKeys: 5 }), 3);
    assert.deepEqual(await s.getAttempts("probe:p0"), []);
    assert.deepEqual(await s.getAttempts("probe:p1"), []);
    assert.deepEqual(await s.getAttempts("probe:p2"), []);
    assert.deepEqual(await s.getAttempts("probe:p3"), [203]);
    assert.equal((await s.getAttempts("NG-0001|locked")).length, 5, "the locked client's counter outlives the junk probes");
    assert.equal(await s.pruneAttempts({ now: 400, windowMs: 600_000, maxKeys: 1 }), 4, "the remaining probes go first, then the older per-client counter");
    assert.deepEqual(await s.getAttempts("NG-0001|locked"), [], "the older per-client counter goes first");
    assert.deepEqual(await s.getAttempts("NG-0001|late"), [300]);
  });

  test(`${name}: a live roster counter is never evicted for the cap, an expired one is`, async () => {
    const s = make();
    await s.putAttempts("roster:LIVE", [100]); // oldest live counter of all
    await s.putAttempts("roster:DEAD", [1]);
    for (let i = 0; i < 10; i++) {
      await s.putAttempts(`probe:p${i}`, [200 + i]);
    }
    assert.equal(await s.pruneAttempts({ now: 600_001, windowMs: 600_000, maxKeys: 4 }), 8, "DEAD (expired) and the seven oldest probes");
    assert.deepEqual(await s.getAttempts("roster:DEAD"), []);
    assert.deepEqual(await s.getAttempts("roster:LIVE"), [100]);
    assert.deepEqual(await s.getAttempts("probe:p9"), [209]);
    assert.deepEqual(await s.getAttempts("probe:p6"), []);
    assert.deepEqual(await s.getAttempts("probe:p7"), [207]);
  });

  test(`${name}: protected roster counters beyond the cap are kept and everything else goes`, async () => {
    const s = make();
    for (let i = 0; i < 4; i++) {
      await s.putAttempts(`roster:R${i}`, [100 + i]);
    }
    await s.putAttempts("probe:a", [500]);
    await s.putAttempts("NG-0001|c", [501]);
    assert.equal(await s.pruneAttempts({ now: 600, windowMs: 600_000, maxKeys: 2 }), 2);
    for (let i = 0; i < 4; i++) {
      assert.deepEqual(await s.getAttempts(`roster:R${i}`), [100 + i]);
    }
    assert.deepEqual(await s.getAttempts("probe:a"), []);
  });

  test(`${name}: overlapping atomically sections run one at a time`, async () => {
    const s = make();
    const events = [];
    const section = (label) =>
      s.atomically(async () => {
        events.push(`start ${label}`);
        const before = (await s.getLeafHashes()).length;
        await new Promise((r) => setTimeout(r, 5));
        await s.appendLeafHash(H(before));
        events.push(`end ${label}`);
      });
    await Promise.all([section("a"), section("b"), section("c")]);
    assert.deepEqual(events, ["start a", "end a", "start b", "end b", "start c", "end c"]);
    assert.deepEqual(await s.getLeafHashes(), [H(0), H(1), H(2)], "no lost update");
  });
}

test("DurableObjectStorageAdapter: one atomically section flushes with a single put", async () => {
  const fake = new FakeDoStorage();
  const s = new DurableObjectStorageAdapter({ storage: fake });
  await s.atomically(async () => {
    await s.appendLeafHash(H(1));
    await s.setTotals({ a: 1 });
    await s.putIssued("k", { v: 1 });
  });
  assert.equal(fake.putCalls.length, 1, "all writes in one put call, which a Durable Object commits atomically");
  assert.equal(typeof fake.putCalls[0], "object");
  assert.ok(Object.keys(fake.putCalls[0]).length >= 3);
});

test("DurableObjectStorageAdapter: a failed section never calls put", async () => {
  const fake = new FakeDoStorage();
  const s = new DurableObjectStorageAdapter({ storage: fake });
  await assert.rejects(
    s.atomically(async () => {
      await s.appendLeafHash(H(1));
      throw new Error("nope");
    }),
  );
  assert.equal(fake.putCalls.length, 0);
  assert.equal(fake.map.size, 0);
});

test("DurableObjectStorageAdapter: state survives a new adapter over the same storage", async () => {
  const fake = new FakeDoStorage();
  const one = new DurableObjectStorageAdapter({ storage: fake });
  await one.atomically(async () => {
    await one.appendLeafHash(H(1));
    await one.appendLeafHash(H(2));
    await one.putIssued("k", { v: 7 });
  });
  const two = new DurableObjectStorageAdapter({ storage: fake });
  assert.deepEqual(await two.getLeafHashes(), [H(1), H(2)]);
  assert.deepEqual(await two.getIssued("k"), { v: 7 });
  await two.appendLeafHash(H(3));
  assert.deepEqual(await two.getLeafHashes(), [H(1), H(2), H(3)], "the leaf counter continues");
});

test("DurableObjectStorageAdapter: needs a state with storage", () => {
  assert.throws(() => new DurableObjectStorageAdapter(/** @type {any} */ ({})), TypeError);
});

test("InMemoryStorage rejects a malformed leaf hash", async () => {
  await assert.rejects(new InMemoryStorage().appendLeafHash("nothex"), TypeError);
});

test("pruneAttempts: 20,000 counters shrink to the cap of 10,000, newest kept", async () => {
  const mem = new InMemoryStorage();
  const fake = new FakeDoStorage();
  const doStore = new DurableObjectStorageAdapter({ storage: fake });
  for (let i = 0; i < 20_000; i++) {
    await mem.putAttempts(`k${i}`, [1_000_000 + i]);
    fake.map.set(`attempts:k${i}`, [1_000_000 + i]);
  }
  fake.map.set("meta:attempt_count", 20_000);
  const limits = { now: 1_100_000, windowMs: 600_000, maxKeys: 10_000 };
  assert.equal(await mem.pruneAttempts(limits), 10_000);
  assert.equal(mem.attemptCounterCount(), 10_000);
  assert.deepEqual(await mem.getAttempts("k19999"), [1_019_999]);
  assert.deepEqual(await mem.getAttempts("k9999"), []);
  assert.equal(await doStore.pruneAttempts(limits), 10_000);
  assert.equal(fake.attemptCounterCount(), 10_000);
  assert.equal(fake.deleteCalls.every((call) => call.length <= 128), true, "deletes are chunked to the 128-key limit");
  assert.deepEqual(await doStore.getAttempts("k19999"), [1_019_999]);
});

test("DurableObjectStorageAdapter: puts and deletes in one section flush together, in chunks of at most 128", async () => {
  const fake = new FakeDoStorage();
  for (let i = 0; i < 300; i++) {
    fake.map.set(`attempts:old${i}`, [1]);
  }
  fake.map.set("meta:attempt_count", 300);
  const s = new DurableObjectStorageAdapter({ storage: fake });
  await s.atomically(async () => {
    await s.putAttempts("fresh", [10_000_000]);
    await s.pruneAttempts({ now: 10_000_000, windowMs: 1000, maxKeys: 10 });
  });
  assert.equal(fake.attemptCounterCount(), 1);
  assert.equal(fake.map.get("meta:attempt_count"), 1);
  assert.deepEqual(fake.map.get("attempts:fresh"), [10_000_000]);
  assert.deepEqual(fake.deleteCalls.map((c) => c.length), [128, 128, 44]);
});

test("DurableObjectStorageAdapter: failing writes under the cap never list the attempts", async () => {
  const fake = new FakeDoStorage();
  const s = new DurableObjectStorageAdapter({ storage: fake });
  await s.atomically(async () => {
    await s.putAttempts("NG-0001|c1", [1_000]);
    await s.putAttempts("roster:NG-0001", [1_000]);
    assert.equal(await s.pruneAttempts({ now: 2_000, windowMs: 600_000, maxKeys: 5 }), 0);
  });
  assert.deepEqual(fake.listCalls, [], "no list call, so no scan of every attempts row");
  assert.equal(fake.map.get("meta:attempt_count"), 2, "the tracked count follows the new keys");
  await s.atomically(async () => s.putAttempts("NG-0001|c1", [1_000, 1_500]));
  assert.equal(fake.map.get("meta:attempt_count"), 2, "rewriting an existing key does not count twice");
  await s.atomically(async () => {
    for (let i = 0; i < 4; i++) {
      await s.putAttempts(`probe:p${i}`, [3_000 + i]);
    }
    assert.equal(await s.pruneAttempts({ now: 4_000, windowMs: 600_000, maxKeys: 5 }), 1);
  });
  assert.deepEqual(fake.listCalls, ["attempts:"], "over the cap: one scan");
  assert.equal(fake.map.get("meta:attempt_count"), 5);
});
