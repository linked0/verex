// The jUSD a limit order commits to, worked out while the user types in the
// external-wallet trade panel (ExternalTradePanel). Runs during render, so it
// must never throw: a throw there takes the whole market page down (the web
// has no error boundary). Kept apart from wallet-signing.ts so
// test/order-size.test.ts runs it under tsx without the wallet code.

import { parseUnits } from "viem";
import { limitAmountsE6 } from "@verex/sdk";

/// The API's cap on one order's size, in shares (book.ts placeOrder:
/// "amount must be > 0 and sane"). Above it the API refuses the order anyway.
export const MAX_ORDER_SHARES = 1_000_000;

/// The order's jUSD, from the formula the API checks (`limitAmountsE6`): what
/// a BUY pays (its makerAmount, which the jUSD allowance must cover) or what
/// a SELL receives. `null` while the order can't be placed: no size yet, a
/// size above MAX_ORDER_SHARES, or a price outside (0, 1).
///
/// The bounds also keep `toFixed(6)` in plain decimals: from 1e21 (and for
/// Infinity) it gives exponent notation, which `parseUnits` rejects.
export function limitOrderJusdE6(side: "BUY" | "SELL", amount: number, price: number): bigint | null {
  if (!(amount > 0 && amount <= MAX_ORDER_SHARES)) return null;
  if (!(price > 0 && price < 1)) return null;
  return limitAmountsE6(side, parseUnits(amount.toFixed(6), 6), price).jusdE6;
}
