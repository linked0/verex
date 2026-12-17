// Which wallet indexes may act: the ten UMA voters (#11-20) exist on a local
// node only. Pure — no database, no chain.
import { test } from "node:test";
import assert from "node:assert/strict";

import { UMA_VOTER_INDEXES, isDemoWallet, isUmaVoter } from "../src/demo-wallets";

test("#1-9 are demo wallets everywhere; the operator never is", () => {
  for (const local of [true, false]) {
    for (let i = 1; i <= 9; i++) assert.equal(isDemoWallet(i, local), true);
    assert.equal(isDemoWallet(0, local), false);
  }
});

test("#11-20 are the ten voters, on a local node only", () => {
  assert.deepEqual([...UMA_VOTER_INDEXES], [11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
  for (const i of UMA_VOTER_INDEXES) {
    assert.equal(isUmaVoter(i, true), true);
    assert.equal(isDemoWallet(i, true), true);
    assert.equal(isDemoWallet(i, false), false);
  }
});

test("nothing else passes: #10, #21, -1, fractions, missing", () => {
  for (const i of [10, 21, -1, 1.5, NaN, undefined as unknown as number]) {
    assert.equal(isDemoWallet(i, true), false);
  }
});
