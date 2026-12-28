import { test } from "node:test";
import assert from "node:assert/strict";

test("the ledger package exposes its modules as subpaths", async () => {
  for (const name of ["crypto", "canonical", "merkle", "sth", "attest", "binding", "verify"]) {
    const mod = await import(`@ohl/ledger/${name}`);
    assert.ok(Object.keys(mod).length > 0, name);
  }
});

test("a path outside the exports map fails to import", async () => {
  await assert.rejects(() => import("@ohl/ledger/src/crypto.js"), (error) => error.code === "ERR_MODULE_NOT_FOUND");
  await assert.rejects(() => import("@ohl/ledger/does-not-exist"), (error) => error.code === "ERR_MODULE_NOT_FOUND");
  await assert.rejects(() => import("@ohl/ledger/test/helpers/world.mjs"), (error) => error.code === "ERR_MODULE_NOT_FOUND");
});
