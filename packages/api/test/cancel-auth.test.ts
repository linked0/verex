// Signed cancel: the checks behind `DELETE /orders/:id {address, signature,
// deadline}`. Pure — no database, no chain. Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import { signCancelOrder, CANCEL_DEADLINE_MAX_SEC, type OrderDomain } from "@verex/sdk";

import { parseSignedCancel, verifySignedCancel, type SignedCancelBody } from "../src/cancel-auth";

const DOMAIN: OrderDomain = {
  chainId: 11155111,
  verifyingContract: "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6",
};
const NOW = 1_900_000_000;
const ORDER_ID = "cmorder0000maker";

// anvil's public keys #5 and #6 — signing only; nothing here touches a chain.
const maker = privateKeyToAccount("0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba");
const stranger = privateKeyToAccount("0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e");

async function body(opts: {
  signer?: typeof maker;
  address?: string;
  orderId?: string;
  deadline?: number;
}): Promise<SignedCancelBody> {
  const deadline = opts.deadline ?? NOW + 300;
  const signature = await signCancelOrder(
    { orderId: opts.orderId ?? ORDER_ID, deadline: BigInt(deadline) },
    DOMAIN,
    opts.signer ?? maker,
  );
  return { address: opts.address ?? maker.address, signature, deadline: String(deadline) };
}

/// The route's order of operations, minus the DB: parse, then verify against
/// the stored maker of the order being cancelled.
async function authorize(b: SignedCancelBody, orderId = ORDER_ID, orderMaker: string = maker.address) {
  const cancel = parseSignedCancel(b, NOW);
  await verifySignedCancel({ orderId, maker: orderMaker, cancel, domain: DOMAIN });
}

async function rejectsWith(p: Promise<unknown>, statusCode: number, message: RegExp) {
  await assert.rejects(p, (e: any) => {
    assert.equal(e.statusCode, statusCode, `status (message: ${e.message})`);
    assert.match(e.message, message);
    return true;
  });
}

test("valid: the maker's signature cancels its own order", async () => {
  await authorize(await body({}));
});

test("valid: a lowercase address and a numeric deadline are accepted", async () => {
  const b = await body({});
  await authorize({ ...b, address: maker.address.toLowerCase(), deadline: NOW + 300 });
});

test("valid: a deadline exactly at the max window is accepted", async () => {
  await authorize(await body({ deadline: NOW + CANCEL_DEADLINE_MAX_SEC }));
});

test("missing signature → 401", async () => {
  const { signature: _drop, ...rest } = await body({});
  await rejectsWith(authorize(rest), 401, /signature required/);
});

test("missing deadline → 401", async () => {
  const { deadline: _drop, ...rest } = await body({});
  await rejectsWith(authorize(rest), 401, /deadline required/);
});

test("malformed signature → 401", async () => {
  await rejectsWith(authorize({ ...(await body({})), signature: "0x1234" }), 401, /malformed/);
  await rejectsWith(authorize({ ...(await body({})), signature: "not-hex" }), 401, /hex/);
});

test("invalid address → 400", async () => {
  await rejectsWith(authorize({ ...(await body({})), address: "0x123" }), 400, /address/);
});

test("forged signer: a stranger signs while claiming the maker's address → 401", async () => {
  await rejectsWith(authorize(await body({ signer: stranger, address: maker.address })), 401, /recovers to/);
});

test("forged signer: a stranger signs as itself for the maker's order → 403", async () => {
  await rejectsWith(authorize(await body({ signer: stranger, address: stranger.address })), 403, /not your order/);
});

test("expired deadline → 401", async () => {
  await rejectsWith(authorize(await body({ deadline: NOW - 1 })), 401, /expired/);
  await rejectsWith(authorize(await body({ deadline: NOW })), 401, /expired/);
});

test("deadline too far ahead → 401", async () => {
  await rejectsWith(authorize(await body({ deadline: NOW + CANCEL_DEADLINE_MAX_SEC + 1 })), 401, /ahead/);
  await rejectsWith(authorize(await body({ deadline: NOW + 86_400 })), 401, /ahead/);
});

test("deadline tampered after signing → 401", async () => {
  const b = await body({ deadline: NOW + 300 });
  await rejectsWith(authorize({ ...b, deadline: String(NOW + 301) }), 401, /recovers to/);
});

test("wrong order: a signature for one order does not cancel another → 401", async () => {
  // The maker's own valid signature for order X, presented to cancel order Y
  // (also the maker's): the order id is in the signed message, so it fails.
  const forX = await body({ orderId: "cmorder0000xxxxx" });
  await rejectsWith(authorize(forX, "cmorder0000yyyyy"), 401, /recovers to/);
});

test("wrong order: the maker's signature for someone else's order → 403", async () => {
  await rejectsWith(authorize(await body({}), ORDER_ID, stranger.address), 403, /not your order/);
});

test("wrong chain: a signature for another chainId → 401", async () => {
  const signature = await signCancelOrder(
    { orderId: ORDER_ID, deadline: BigInt(NOW + 300) },
    { ...DOMAIN, chainId: 31337 },
    maker,
  );
  await rejectsWith(
    authorize({ address: maker.address, signature, deadline: String(NOW + 300) }),
    401,
    /recovers to/,
  );
});
