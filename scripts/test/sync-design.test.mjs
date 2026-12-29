import assert from "node:assert/strict";
import test from "node:test";

import { designDrift } from "../sync-design.mjs";

test("every site's copy of the shared look equals packages/design", async () => {
  assert.deepEqual(await designDrift(), []);
});
