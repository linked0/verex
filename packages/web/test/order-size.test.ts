// limitOrderJusdE6 (lib/order-size.ts): the external-wallet trade panel works
// out the order's jUSD while rendering, so it must return null, never throw,
// for any size the Shares box can hold. `Number#toFixed` switches to exponent
// notation from 1e21, and viem's parseUnits throws on that; a throw during
// render took the whole market page down.
//
// The web has no test runner of its own; borrow the API's tsx:
//   cd packages/web && ../api/node_modules/.bin/tsx --test test/order-size.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUnits } from "viem";
import { limitAmountsE6 } from "@verex/sdk";

import { MAX_ORDER_SHARES, limitOrderJusdE6 } from "../src/lib/order-size";

const j = (s: string) => parseUnits(s, 6);

test("the cause: from 1e21 toFixed gives exponent notation, and parseUnits throws on it", () => {
  assert.equal((1e21).toFixed(6), "1e+21");
  assert.throws(() => parseUnits((1e21).toFixed(6), 6));
});

test("sizes the Shares box can hold but the API refuses give null, never a throw", () => {
  // The panel reads the box with Number(amount) || 0.
  for (const typed of ["1e21", "1000000000000000000000", "1e300", "1e400", "1000000.000001", "2000000"]) {
    const amt = Number(typed) || 0;
    assert.doesNotThrow(() => limitOrderJusdE6("BUY", amt, 0.5), typed);
    assert.equal(limitOrderJusdE6("BUY", amt, 0.5), null, typed);
    assert.equal(limitOrderJusdE6("SELL", amt, 0.5), null, typed);
  }
  assert.equal(limitOrderJusdE6("BUY", Infinity, 0.5), null);
  assert.equal(limitOrderJusdE6("BUY", NaN, 0.5), null);
});

test("no size yet or a bad price gives null", () => {
  for (const amt of [0, -1]) assert.equal(limitOrderJusdE6("BUY", amt, 0.5), null, String(amt));
  for (const price of [0, 1, -0.5, 1.5, NaN]) assert.equal(limitOrderJusdE6("BUY", 10, price), null, String(price));
});

test("the cap is the API's: exactly MAX_ORDER_SHARES still prices", () => {
  assert.equal(MAX_ORDER_SHARES, 1_000_000); // book.ts placeOrder: req.amount > 1_000_000 → 400
  assert.equal(limitOrderJusdE6("BUY", MAX_ORDER_SHARES, 0.99), j("990000"));
  assert.equal(limitOrderJusdE6("SELL", MAX_ORDER_SHARES, 0.99), j("990000"));
});

test("a valid order gives the sdk's limitAmountsE6 jUSD, the figure the API checks", () => {
  for (const [side, a, p] of [
    ["BUY", 10, 0.5],
    ["BUY", 0.333333, 0.33],
    ["SELL", 0.333333, 0.33],
    ["BUY", 5, 0.61],
  ] as const) {
    assert.equal(
      limitOrderJusdE6(side, a, p),
      limitAmountsE6(side, parseUnits(a.toFixed(6), 6), p).jusdE6,
      `${side} ${a} @ ${p}`,
    );
  }
  assert.equal(limitOrderJusdE6("BUY", 10, 0.5), j("5"));
  // A BUY rounds up, a SELL down (book.ts budgetE6 and the proceeds).
  assert.equal(limitOrderJusdE6("BUY", 0.333333, 0.33), j("0.11"));
  assert.equal(limitOrderJusdE6("SELL", 0.333333, 0.33), j("0.109999"));
});
