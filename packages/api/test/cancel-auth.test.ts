// Signed cancel: the checks behind `DELETE /orders/:id {address, signature,
// deadline}`. Pure — no database, no chain. Run: `pnpm --filter @verex/api test`.
//
// The rule (smart wallets, spec WP9a and §8 item 18): the signature must
// recover to `address`, and `address` must be the order's owner — the EOA
// behind it (the maker for a plain/7702 order, the Safe's owner for type 2,
// the account's owner for type 3). An agent order (type 4) can be cancelled by
// the agent that signed it as well. Checked offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { signCancelOrder, CANCEL_DEADLINE_MAX_SEC, SignatureType, type OrderDomain } from "@verex/sdk";

import {
  parseSignedCancel,
  verifySignedCancel,
  type CancelVerifier,
  type SignedCancelBody,
} from "../src/cancel-auth";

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
/// the stored owner of the order being cancelled.
async function authorize(
  b: SignedCancelBody,
  orderId = ORDER_ID,
  orderOwner: string = maker.address,
  opts: { domain?: OrderDomain; verify?: CancelVerifier; signatureType?: number; signer?: string | null } = {},
) {
  const cancel = parseSignedCancel(b, NOW);
  await verifySignedCancel({
    orderId,
    owner: orderOwner,
    signatureType: opts.signatureType,
    signer: opts.signer,
    cancel,
    domain: opts.domain ?? DOMAIN,
    verify: opts.verify,
  });
}

/// viem's offline verifyTypedData (ECDSA; no client, so no ERC-1271).
const viemVerify: CancelVerifier = (typed, address, signature) => verifyTypedData({ address, ...typed, signature });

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
  await rejectsWith(authorize(await body({ signer: stranger, address: maker.address })), 401, /does not recover to/);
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
  await rejectsWith(authorize({ ...b, deadline: String(NOW + 301) }), 401, /does not recover to/);
});

test("wrong order: a signature for one order does not cancel another → 401", async () => {
  // The maker's own valid signature for order X, presented to cancel order Y
  // (also the maker's): the order id is in the signed message, so it fails.
  const forX = await body({ orderId: "cmorder0000xxxxx" });
  await rejectsWith(authorize(forX, "cmorder0000yyyyy"), 401, /does not recover to/);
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
    /does not recover to/,
  );
});

// ── Owner rule (smart wallets) ──────────────────────────────────────────────

const SAFE = "0x5afe00000000000000000000000000000000a11c";

test("owner rule: a Safe order (maker = Safe) is cancelled by its owner's signature", async () => {
  // The row's maker is the Safe; its owner is the EOA that signed the order.
  await authorize(await body({}), ORDER_ID, maker.address);
});

test("owner rule: claiming the Safe (maker) address instead of the owner fails → 401", async () => {
  // Nobody holds a key for the Safe, so a signature can't recover to it.
  await rejectsWith(authorize(await body({ address: SAFE }), ORDER_ID, maker.address), 401, /does not recover to/);
});

test("owner rule: someone else's valid signature → 403, even for the same maker", async () => {
  await rejectsWith(authorize(await body({ signer: stranger, address: stranger.address })), 403, /not your order/);
});

// `maker` owns the order; `agent` signed it.
const agent = privateKeyToAccount("0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356"); // anvil #7
const AGENT_ORDER = { signatureType: SignatureType.AGENT, signer: agent.address };

test("agent order: the agent that signed it can cancel it, and so can the owner", async () => {
  await authorize(await body({ signer: agent, address: agent.address }), ORDER_ID, maker.address, AGENT_ORDER);
  await authorize(await body({}), ORDER_ID, maker.address, AGENT_ORDER);
  // Addresses compare without regard to case.
  const lower = { ...AGENT_ORDER, signer: agent.address.toLowerCase() };
  await authorize(await body({ signer: agent, address: agent.address }), ORDER_ID, maker.address, lower);
});

test("agent order: anyone else → 403, and a forged claim to be the agent → 401", async () => {
  await rejectsWith(
    authorize(await body({ signer: stranger, address: stranger.address }), ORDER_ID, maker.address, AGENT_ORDER),
    403,
    /not your order/,
  );
  await rejectsWith(
    authorize(await body({ signer: stranger, address: agent.address }), ORDER_ID, maker.address, AGENT_ORDER),
    401,
    /does not recover to/,
  );
});

test("the signer rule is for type 4 only: on any other order the signer alone is not enough → 403", async () => {
  const b = await body({ signer: agent, address: agent.address });
  for (const signatureType of [SignatureType.EOA, SignatureType.POLY_GNOSIS_SAFE, SignatureType.POLY_1271, undefined]) {
    await rejectsWith(authorize(b, ORDER_ID, maker.address, { signatureType, signer: agent.address }), 403, /not your order/);
  }
  // The owner's other orders are not the agent's either: a row without a signer.
  await rejectsWith(authorize(b, ORDER_ID, maker.address, { signatureType: SignatureType.AGENT, signer: null }), 403, /not your order/);
});

test("mixed case (§8 item 19): a lowercase stored owner and a checksummed address match", async () => {
  await authorize(await body({}), ORDER_ID, maker.address.toLowerCase());
  await authorize({ ...(await body({})), address: maker.address.toLowerCase() }, ORDER_ID, maker.address);
});

test("the domain is the order's own exchange: a signature for exchange A doesn't cancel a B order → 401", async () => {
  const onB: OrderDomain = { ...DOMAIN, verifyingContract: "0x00000000000000000000000000000000000000b2" };
  await rejectsWith(authorize(await body({}), ORDER_ID, maker.address, { domain: onB }), 401, /does not recover to/);
});

test("injected verifier: viem's offline verifyTypedData gives the same answers", async () => {
  await authorize(await body({}), ORDER_ID, maker.address, { verify: viemVerify });
  await authorize(await body({}), ORDER_ID, maker.address.toLowerCase(), { verify: viemVerify });
  await rejectsWith(
    authorize(await body({ signer: stranger, address: maker.address }), ORDER_ID, maker.address, { verify: viemVerify }),
    401,
    /does not recover to/,
  );
  await rejectsWith(
    authorize(await body({ signer: stranger, address: stranger.address }), ORDER_ID, maker.address, { verify: viemVerify }),
    403,
    /not your order/,
  );
});

test("injected verifier: one that throws reads as a malformed signature → 401", async () => {
  const throwing: CancelVerifier = async () => {
    throw new Error("bad signature bytes");
  };
  await rejectsWith(authorize(await body({}), ORDER_ID, maker.address, { verify: throwing }), 401, /malformed/);
});
