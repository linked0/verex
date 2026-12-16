// Signed cancel — the checks (2026-12-01, phase 1 of the MetaMask wallet).
//
// `DELETE /orders/:id {address, signature, deadline}` is how a maker verex
// holds no key for cancels: it signs `CancelOrder{orderId, deadline}` (typed
// data in @verex/sdk's cancel.ts) and these checks decide whether that proves
// it owns the order. Kept free of prisma and chain imports so the rules can be
// tested without a database (test/cancel-auth.test.ts).
//
// Status codes, so a client can tell them apart:
//   400  the request is malformed (address)
//   401  the signature does not authenticate `address` — missing, unparsable,
//        expired, deadline too far ahead, or recovering to someone else
//   403  it does authenticate `address`, but `address` is not the order's maker
// (A cancel that passes these checks can still get 409 from order-cancel.ts:
// nothing left to cancel, because the order filled or was already closed.)

import { getAddress, isAddress, isHex } from "viem";
import {
  CANCEL_DEADLINE_MAX_SEC,
  recoverCancelSigner,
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
  if (typeof body.address !== "string" || !isAddress(body.address)) {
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
/// id, so one signed for another order recovers to a stranger and fails here.
/// Plain ecrecover only — no code check at the signer, so an EOA carrying an
/// EIP-7702 delegation still verifies (Verex orders are EOA-signed anyway).
export async function verifySignedCancel(args: {
  orderId: string;
  /// The stored order's maker.
  maker: string;
  cancel: SignedCancel;
  domain: OrderDomain;
}): Promise<void> {
  const { cancel } = args;
  let recovered: Address;
  try {
    recovered = await recoverCancelSigner(
      { orderId: args.orderId, deadline: cancel.deadline },
      args.domain,
      cancel.signature,
    );
  } catch {
    throw statusError("cancel signature is malformed", 401);
  }
  if (recovered.toLowerCase() !== cancel.address.toLowerCase()) {
    throw statusError(`cancel signature recovers to ${recovered}, not ${cancel.address}`, 401);
  }
  if (args.maker.toLowerCase() !== cancel.address.toLowerCase()) {
    throw statusError("not your order", 403);
  }
}
