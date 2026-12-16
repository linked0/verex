// Cancel vs fill: the decision `cancelIfOpen` makes once it holds the order's
// row lock. Pure — no database. The lock itself is tested against a scratch
// database in order-cancel.db.test.ts. Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";

import { CancelRefusedError, decideCancel } from "../src/order-cancel";

const row = (status: string, size: unknown, sizeFilled: unknown) => ({ id: "cmorder0000race", status, size, sizeFilled });

test("OPEN, nothing filled: cancels the whole size", () => {
  assert.deepEqual(decideCancel(row("OPEN", 10, 0)), {
    cancel: true,
    outcome: { orderId: "cmorder0000race", status: "CANCELLED", size: 10, sizeFilled: 0, cancelledSize: 10 },
  });
});

test("PARTIALLY_FILLED 4 of 10: cancels the remaining 6 and reports the 4 filled", () => {
  assert.deepEqual(decideCancel(row("PARTIALLY_FILLED", 10, 4)), {
    cancel: true,
    outcome: { orderId: "cmorder0000race", status: "CANCELLED", size: 10, sizeFilled: 4, cancelledSize: 6 },
  });
});

test("FILLED (the fill won the race): refused with status FILLED, nothing cancelled", () => {
  assert.deepEqual(decideCancel(row("FILLED", 10, 10)), {
    cancel: false,
    outcome: { orderId: "cmorder0000race", status: "FILLED", size: 10, sizeFilled: 10, cancelledSize: 0 },
  });
});

test("already CANCELLED (a replay): refused with status CANCELLED", () => {
  const d = decideCancel(row("CANCELLED", 10, 3));
  assert.equal(d.cancel, false);
  assert.equal(d.outcome.status, "CANCELLED");
  assert.equal(d.outcome.sizeFilled, 3);
  assert.equal(d.outcome.cancelledSize, 0);
});

test("EXPIRED: refused with status EXPIRED", () => {
  const d = decideCancel(row("EXPIRED", 10, 0));
  assert.equal(d.cancel, false);
  assert.equal(d.outcome.status, "EXPIRED");
  assert.equal(d.outcome.cancelledSize, 0);
});

test("Decimal(20,6) strings: the remainder is rounded to 6 places, never float noise", () => {
  // 10 - 9.999999 is 0.0000009999999996 in floats.
  const d = decideCancel(row("PARTIALLY_FILLED", "10.000000", "9.999999"));
  assert.equal(d.cancel, true);
  assert.equal(d.outcome.size, 10);
  assert.equal(d.outcome.sizeFilled, 9.999999);
  assert.equal(d.outcome.cancelledSize, 0.000001);
});

test("a remainder below zero (over-filled dust) is reported as 0, not negative", () => {
  const d = decideCancel(row("PARTIALLY_FILLED", "10.000000", "10.000001"));
  assert.equal(d.cancel, true);
  assert.equal(d.outcome.cancelledSize, 0);
});

test("a Prisma Decimal-like object (valueOf → string) is read as a number", () => {
  const dec = (s: string) => ({ valueOf: () => s, toString: () => s });
  const d = decideCancel(row("PARTIALLY_FILLED", dec("12.500000"), dec("2.250000")));
  assert.equal(d.outcome.size, 12.5);
  assert.equal(d.outcome.sizeFilled, 2.25);
  assert.equal(d.outcome.cancelledSize, 10.25);
});

test("a refusal is a 409 that carries the outcome", () => {
  const { outcome } = decideCancel(row("FILLED", 10, 10));
  const e = new CancelRefusedError(outcome);
  assert.ok(e instanceof Error);
  assert.equal(e.statusCode, 409);
  assert.equal(e.outcome.status, "FILLED");
  assert.match(e.message, /FILLED/);
});
