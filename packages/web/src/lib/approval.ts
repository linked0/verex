// Whether an external wallet's approvals cover the order being typed in the
// trade panel (ExternalTradePanel's ApproveTrading). Pure bigint logic with no
// imports, so test/approval.test.ts runs it under tsx.
//
// The web targets ES2017: no bigint literals (`0n`), use BigInt(0).

/// What ApproveTrading read through the wallet's provider.
export type ApprovalRead = {
  /// jUSD allowance(user, exchange), E6.
  allowance: bigint;
  /// CTF isApprovedForAll(user, exchange).
  ctfApproved: boolean;
};

export type ApprovalShortfall = {
  /// The jUSD approve step is needed.
  jusd: boolean;
  /// The CTF setApprovalForAll step is needed.
  ctf: boolean;
  /// `jusd`, although an allowance exists: it is below what this order needs.
  allowanceLow: boolean;
  /// The side being traded cannot be signed yet, by the API's own rule: a BUY
  /// whose allowance is below its need (or zero), a SELL without the CTF
  /// approval. Only this disables Sign. `jusd` / `ctf` are the full set of
  /// missing approvals, so when the panel shows, one click grants both.
  blocking: boolean;
};

/// The same rule as the API's checkExternalFunds (book.ts):
/// - a BUY needs a jUSD allowance of at least its makerAmount
///   (`limitAmountsE6("BUY", …).jusdE6`, the API's `budgetE6`), because the
///   exchange pulls that jUSD from the maker when the order fills;
/// - a SELL needs only the CTF operator approval: ERC-1155 has no per-amount
///   allowance.
/// A zero allowance counts as missing on either tab, so a fresh address still
/// gets both approvals from one click (spec §3 step 9). But only the traded
/// side's need *blocks* (`blocking`): a SELL with a used-up (0) jUSD allowance,
/// or a BUY before the CTF approval, is valid at the API and stays signable
/// (review, 2026-12-01: the earlier gate stopped a gasless SELL once fills had
/// pulled the allowance to exactly 0).
///
/// `requiredJusdE6` is the order's need: its makerAmount for a valid BUY, and
/// 0 for a SELL or an order not typed in full yet.
export function approvalShortfall(
  read: ApprovalRead,
  side: "BUY" | "SELL",
  requiredJusdE6: bigint,
): ApprovalShortfall {
  const zero = BigInt(0);
  const jusd = read.allowance === zero || (side === "BUY" && read.allowance < requiredJusdE6);
  const ctf = !read.ctfApproved;
  const blocking = side === "BUY" ? read.allowance === zero || read.allowance < requiredJusdE6 : ctf;
  return { jusd, ctf, allowanceLow: jusd && read.allowance > zero, blocking };
}

/// What the jUSD approve step grants: the standard amount, or the order's
/// need when that is larger, so one approval always covers the order in hand.
export function approveAmountE6(requiredJusdE6: bigint, standardE6: bigint): bigint {
  return requiredJusdE6 > standardE6 ? requiredJusdE6 : standardE6;
}
