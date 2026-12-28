import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalize } from "../src/canonical.js";

test("sorts keys recursively, keeps array order, no whitespace", () => {
  assert.equal(canonicalize({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
  assert.equal(canonicalize([3, 1, 2]), "[3,1,2]");
});

test("sorts keys by UTF-16 code unit order", () => {
  // U+10000 (surrogates D800 DC00) sorts before U+FF5E; "a" before both; uppercase before lowercase.
  const obj = { "～": 1, "\u{10000}": 2, a: 3, B: 4 };
  assert.equal(canonicalize(obj), '{"B":4,"a":3,"\u{10000}":2,"～":1}');
});

test("serializes primitives like JSON", () => {
  assert.equal(canonicalize(null), "null");
  assert.equal(canonicalize(true), "true");
  assert.equal(canonicalize("a\"b\n "), JSON.stringify("a\"b\n "));
  assert.equal(canonicalize(1e21), "1e+21");
  assert.equal(canonicalize(0.1), "0.1");
  assert.equal(canonicalize(-0), "0");
  assert.equal(canonicalize({}), "{}");
  assert.equal(canonicalize([]), "[]");
});

test("does not depend on insertion order", () => {
  assert.equal(canonicalize({ x: 1, y: 2 }), canonicalize({ y: 2, x: 1 }));
});

test("rejects values that are not JSON", () => {
  const bad = [
    undefined,
    NaN,
    Infinity,
    -Infinity,
    () => 1,
    Symbol("s"),
    10n,
    { a: undefined },
    [undefined],
    [1, , 2], // eslint-disable-line no-sparse-arrays
    { a: () => 1 },
    new Date(0),
    new Map(),
  ];
  for (const value of bad) {
    assert.throws(() => canonicalize(value), TypeError, String(typeof value));
  }
});

test("rejects cycles without hanging, but allows shared references", () => {
  /** @type {any} */
  const a = { x: 1 };
  a.self = a;
  assert.throws(() => canonicalize(a), TypeError);
  /** @type {any[]} */
  const arr = [];
  arr.push(arr);
  assert.throws(() => canonicalize(arr), TypeError);
  const shared = { k: 1 };
  assert.equal(canonicalize({ p: shared, q: shared }), '{"p":{"k":1},"q":{"k":1}}');
});
