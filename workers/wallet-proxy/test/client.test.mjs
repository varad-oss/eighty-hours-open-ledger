import { test } from "node:test";
import assert from "node:assert/strict";
import { clientKey } from "../src/client.js";

test("IPv4 is keyed as the dotted address", () => {
  assert.equal(clientKey("203.0.113.7"), "203.0.113.7");
  assert.equal(clientKey(" 203.0.113.7 "), "203.0.113.7");
  assert.equal(clientKey("010.0.0.1"), "10.0.0.1");
});

test("an IPv6 address is keyed on its /64 prefix, compressed or expanded", () => {
  const prefix = "20010db885a30000";
  assert.equal(clientKey("2001:db8:85a3::8a2e:370:7334"), prefix);
  assert.equal(clientKey("2001:0db8:85a3:0000:0000:8a2e:0370:7334"), prefix);
  assert.equal(clientKey("2001:DB8:85A3:0:1:2:3:4"), prefix);
  assert.equal(clientKey("2001:db8:85a3::1"), prefix);
  assert.equal(clientKey("2001:db8:85a3:0:ffff:ffff:ffff:ffff"), prefix, "every address of the /64 shares one key");
  assert.notEqual(clientKey("2001:db8:85a4::1"), prefix);
  assert.notEqual(clientKey("2001:db8:85a3:1::1"), prefix);
  assert.equal(clientKey("::1"), "0000000000000000");
  assert.equal(clientKey("::"), "0000000000000000");
  assert.equal(clientKey("fe80::1%eth0"), "fe80000000000000");
  assert.equal(clientKey("64:ff9b::1.2.3.4"), "0064ff9b00000000");
});

test("an IPv4-mapped IPv6 address is its IPv4 address", () => {
  assert.equal(clientKey("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(clientKey("::FFFF:cb00:7107"), "203.0.113.7");
  assert.equal(clientKey("0:0:0:0:0:ffff:cb00:7107"), "203.0.113.7");
});

test("a missing, empty or malformed address is the shared 'unknown' key", () => {
  for (const bad of [null, undefined, "", "   ", "not-an-ip", "1.2.3", "1.2.3.4.5", "256.1.1.1", "1.2.3.-4", "1:2:3", "1:2:3:4:5:6:7:8:9", "2001::db8::1", "::g", "12345::1", "1.2.3.4:80", "::ffff:300.1.1.1", ":::"]) {
    assert.equal(clientKey(bad), "unknown", String(bad));
  }
});

test("keys never collide across forms and never equal the overflow bucket", () => {
  const keys = new Set(["1.2.3.4", "0102030400000000", "unknown", clientKey("::ffff:1.2.3.4")]);
  assert.equal(keys.size, 3, "IPv4 and its mapped form share a key");
  assert.notEqual(clientKey("__overflow__"), "__overflow__");
});
