import assert from "node:assert/strict";
import { test } from "node:test";
import { add } from "../src/calc.mjs";

test("add adds numbers", () => {
  assert.equal(add(1, 2), 3);
});
