// Signed cancel — the checks (2026-12-01, phase 1 of the MetaMask wallet;
// smart wallets 2026-12-02, spec WP9a and §8 item 18).
//
// `DELETE /orders/:id {address, signature, deadline}` is how a trader verex
// holds no key for cancels: it signs `CancelOrder{orderId, deadline}` (typed
// data in @verex/sdk's cancel.ts) and these checks decide whether that proves
// it owns the order. Kept free of prisma and chain imports so the rules can be
// tested without a database (test/cancel-auth.test.ts).
//
// Who owns an order: `Order.owner`, the EOA that controls it (spec T6) — the
// maker for a plain or 7702 order, the Safe's owner for type 2, the account's
// owner for type 3. The owner is always an EOA, so the check stays offline:
// the signature must recover to `address`, and `address` must be the owner
// (§8 item 18). The domain is the order's own exchange, which the caller
// passes in. The verifier is injectable for tests; it defaults to that
// offline recover.
//
// An agent order (type 4) has a second key that may cancel it: the agent that
// signed it. Its owner is the maker. Cancelling can only take an order off the
// book, so this holds whatever became of the agent's approval since.
//
// Status codes, so a client can tell them apart:
//   400  the request is malformed (address)
//   401  the signature does not authenticate `address` — missing, unparsable,
//        expired, deadline too far ahead, or recovering to someone else
//   403  it does authenticate `address`, but `address` is not the order's owner
//        (nor, for an agent order, the agent that signed it)
// (A cancel that passes these checks can still get 409 from order-cancel.ts:
// nothing left to cancel, because the order filled or was already closed.)

import { getAddress, isAddress, isHex, recoverTypedDataAddress } from "viem";
import {
  CANCEL_DEADLINE_MAX_SEC,
  SignatureType,
  cancelOrderTypedData,
  isSameAddress,
  type Address,
  type Hex,
  type OrderDomain,
} from "@verex/sdk";

/// The request body as it arrives over JSON — nothing trusted yet.
export interface SignedCancelBody {
  address?: unknown;
  signature?: unknown;
  /// Unix seconds; a decimal string (uint256 over JSON) or a safe integer.
  deadline?: unknown;
}

export interface SignedCancel {
  address: Address;
  signature: Hex;
  deadline: bigint;
}

/// The typed data a cancel signs (the SDK's one definition).
export type CancelTypedData = ReturnType<typeof cancelOrderTypedData>;

/// Does `signature` over `typed` authenticate `address`? Resolves false for a
/// signature that verifies to someone else; throws for one that can't be
/// parsed at all.
export type CancelVerifier = (typed: CancelTypedData, address: Address, signature: Hex) => Promise<boolean>;

/// The default: offline ECDSA recover (§8 item 18 — the owner is an EOA).
/// Plain ecrecover, no code check at the signer, so an EOA carrying an
/// EIP-7702 delegation still verifies.
export const recoverVerifier: CancelVerifier = async (typed, address, signature) =>
  isSameAddress(await recoverTypedDataAddress({ ...typed, signature }), address);

function statusError(message: string, statusCode: 400 | 401 | 403): Error {
  return Object.assign(new Error(message), { statusCode });
}

function parseDeadline(raw: unknown): bigint | null {
  if (typeof raw === "string" && /^\d{1,20}$/.test(raw)) return BigInt(raw);
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return BigInt(raw);
  return null;
}

/// Shape and freshness. Cheap, so it runs before the order is read.
///
/// The deadline window is the replay bound: a signature is good only until its
/// deadline, and the deadline may not be set further out than
/// CANCEL_DEADLINE_MAX_SEC — so a leaked cancel signature dies within minutes.
/// (Replaying one inside the window gets 409: the order is already CANCELLED.)
export function parseSignedCancel(body: SignedCancelBody, nowSec = Math.floor(Date.now() / 1000)): SignedCancel {
  if (typeof body.address !== "string" || !isAddress(body.address, { strict: false })) {
    throw statusError("address is not a valid 0x address", 400);
  }
  if (body.signature === undefined || body.signature === null || body.signature === "") {
    throw statusError("signature required — sign CancelOrder{orderId, deadline}", 401);
  }
  if (typeof body.signature !== "string" || !isHex(body.signature)) {
    throw statusError("signature is not a 0x hex string", 401);
  }
  const deadline = parseDeadline(body.deadline);
  if (deadline === null) {
    throw statusError("deadline required (unix seconds, as a decimal string)", 401);
  }
  const now = BigInt(nowSec);
  if (deadline <= now) throw statusError("cancel signature expired (deadline has passed)", 401);
  if (deadline > now + BigInt(CANCEL_DEADLINE_MAX_SEC)) {
    throw statusError(`deadline is more than ${CANCEL_DEADLINE_MAX_SEC}s ahead`, 401);
  }
  return { address: getAddress(body.address), signature: body.signature, deadline };
}

/// Who signed, and may they cancel this order? The signature covers the order
/// id, so one signed for another order fails to verify here.
export async function verifySignedCancel(args: {
  orderId: string;
  /// The stored order's owner (`order.owner ?? order.maker` for rows written
  /// before the column existed). Any letter case.
  owner: string;
  /// The stored order's signature type and signer. They matter for an agent
  /// order only, whose signer may cancel it too.
  signatureType?: number;
  signer?: string | null;
  cancel: SignedCancel;
  /// The order's own exchange: `{chainId, verifyingContract: order.exchange}`.
  domain: OrderDomain;
  verify?: CancelVerifier;
}): Promise<void> {
  const { cancel } = args;
  const typed = cancelOrderTypedData({ orderId: args.orderId, deadline: cancel.deadline }, args.domain);
  let ok: boolean;
  try {
    ok = await (args.verify ?? recoverVerifier)(typed, cancel.address, cancel.signature);
  } catch {
    throw statusError("cancel signature is malformed", 401);
  }
  if (!ok) {
    throw statusError(`cancel signature does not recover to ${cancel.address}`, 401);
  }
  const isAgent = args.signatureType === SignatureType.AGENT && isSameAddress(args.signer, cancel.address);
  if (!isSameAddress(args.owner, cancel.address) && !isAgent) {
    throw statusError("not your order", 403);
  }
}
