// approvalShortfall (lib/approval.ts): when the external-wallet trade panel
// shows "Approve for trading". A BUY needs a jUSD allowance of at least the
// order's makerAmount, the API's own rule (book.ts checkExternalFunds); a SELL
// needs only the CTF operator approval; a zero allowance is always missing, but
// only the traded side's need blocks Sign (`blocking`).
//
// The web has no test runner of its own; borrow the API's tsx:
//   cd packages/web && ../api/node_modules/.bin/tsx --test test/approval.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUnits } from "viem";
import { limitAmountsE6 } from "@verex/sdk";

import { approvalShortfall, approveAmountE6 } from "../src/lib/approval";

const j = (s: string) => parseUnits(s, 6);
const ZERO = BigInt(0);
/// The panel's need for a BUY of `amount` shares at `price`: the same
/// parsing and formula the API uses for its budget.
const buyNeed = (amount: number, price: number) =>
  limitAmountsE6("BUY", parseUnits(amount.toFixed(6), 6), price).jusdE6;
/// book.ts budgetE6 for a limit BUY, written out, so a drift in either is seen.
const apiBudget = (amount: number, price: number) => {
  const E6 = j("1");
  const p = parseUnits(amount.toFixed(6), 6) * parseUnits(price.toFixed(6), 6);
  return (p + E6 - BigInt(1)) / E6;
};

test("the BUY need equals the API's budget for the same order", () => {
  for (const [a, p] of [
    [10, 0.5],
    [5, 0.61],
    [1, 0.5],
    [0.333333, 0.33],
    [1_000_000, 0.99],
  ] as const) {
    assert.equal(buyNeed(a, p), apiBudget(a, p), `${a} @ ${p}`);
  }
  assert.equal(buyNeed(10, 0.5), j("5"));
  assert.equal(buyNeed(5, 0.61), j("3.05"));
});

test("BUY: an allowance below the order's need is short, and says so", () => {
  const r = approvalShortfall({ allowance: j("1"), ctfApproved: true }, "BUY", buyNeed(10, 0.5));
  assert.deepEqual(r, { jusd: true, ctf: false, allowanceLow: true, blocking: true });
});

test("BUY: one micro-jUSD below the need is still short", () => {
  const need = buyNeed(10, 0.5);
  const r = approvalShortfall({ allowance: need - BigInt(1), ctfApproved: true }, "BUY", need);
  assert.equal(r.jusd, true);
  assert.equal(r.blocking, true);
});

test("BUY: an allowance exactly at the need is enough (the API checks allowance < need)", () => {
  const need = buyNeed(5, 0.61);
  const r = approvalShortfall({ allowance: need, ctfApproved: true }, "BUY", need);
  assert.deepEqual(r, { jusd: false, ctf: false, allowanceLow: false, blocking: false });
});

test("BUY: a smaller order fits the same allowance", () => {
  const r = approvalShortfall({ allowance: j("1"), ctfApproved: true }, "BUY", buyNeed(1, 0.5));
  assert.equal(r.jusd, false);
  assert.equal(r.blocking, false);
});

test("SELL: a low but non-zero jUSD allowance is not asked about", () => {
  const r = approvalShortfall({ allowance: j("1"), ctfApproved: true }, "SELL", ZERO);
  assert.deepEqual(r, { jusd: false, ctf: false, allowanceLow: false, blocking: false });
});

test("SELL: missing CTF approval is short on its own", () => {
  const r = approvalShortfall({ allowance: j("1000"), ctfApproved: false }, "SELL", ZERO);
  assert.deepEqual(r, { jusd: false, ctf: true, allowanceLow: false, blocking: true });
});

test("a zero allowance is missing on either tab, so a fresh address approves both at once", () => {
  for (const side of ["BUY", "SELL"] as const) {
    const r = approvalShortfall({ allowance: ZERO, ctfApproved: false }, side, ZERO);
    assert.deepEqual(r, { jusd: true, ctf: true, allowanceLow: false, blocking: true }, side);
  }
});

test("SELL with a used-up (0) jUSD allowance and CTF approved: listed, but does not block Sign", () => {
  const r = approvalShortfall({ allowance: ZERO, ctfApproved: true }, "SELL", ZERO);
  assert.deepEqual(r, { jusd: true, ctf: false, allowanceLow: false, blocking: false });
});

test("BUY with enough allowance but no CTF approval: listed, but does not block Sign", () => {
  const r = approvalShortfall({ allowance: j("1000"), ctfApproved: false }, "BUY", buyNeed(10, 0.5));
  assert.deepEqual(r, { jusd: false, ctf: true, allowanceLow: false, blocking: false });
});

test("BUY with a zero allowance blocks even before the size is typed", () => {
  assert.equal(approvalShortfall({ allowance: ZERO, ctfApproved: true }, "BUY", ZERO).blocking, true);
});

test("BUY not typed in full yet (need 0): any non-zero allowance is fine", () => {
  const r = approvalShortfall({ allowance: BigInt(1), ctfApproved: true }, "BUY", ZERO);
  assert.equal(r.jusd, false);
  assert.equal(r.blocking, false);
});

test("allowanceLow and a missing CTF approval can both hold", () => {
  const r = approvalShortfall({ allowance: j("1"), ctfApproved: false }, "BUY", j("5"));
  assert.deepEqual(r, { jusd: true, ctf: true, allowanceLow: true, blocking: true });
});

test("the approve step grants the standard amount, or the need when larger", () => {
  const standard = j("1000000000");
  assert.equal(approveAmountE6(j("5"), standard), standard);
  assert.equal(approveAmountE6(ZERO, standard), standard);
  assert.equal(approveAmountE6(standard + BigInt(1), standard), standard + BigInt(1));
});
