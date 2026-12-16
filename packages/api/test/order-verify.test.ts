// Client-order signer checks (order-verify.ts): signature types 0, 2, 3 and 4,
// the 7702 delegate allowlist, the nonce and validateOrder mapping. Offline —
// viem local accounts and a stubbed chain reader; no database, no RPC.
// Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getAddress, recoverAddress, zeroAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  DELEGATOR_7702,
  ExchangeRevertError,
  Side,
  SignatureType,
  designatorFor,
  limitAmountsE6,
  signOrder,
  type Address,
  type AgentLimit,
  type Hex,
  type Order,
} from "@verex/sdk";

import { ERC1271_MAGIC, verifyOrderSignature, type OrderVerifyReader } from "../src/order-verify";
import { hybridAddressFor } from "../src/aa-account";

const CHAIN_ID = 11155111;
const EXCHANGE_A: Address = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6";
const EXCHANGE_B: Address = getAddress("0x00000000000000000000000000000000000000b2");
const FACTORY: Address = getAddress("0x00000000000000000000000000000000000000f1");
const TOKEN_ID = 123456789n;
// Fresh throwaway keys (spec T17); nothing here touches a chain.
const alice = privateKeyToAccount(generatePrivateKey());
const bob = privateKeyToAccount(generatePrivateKey());
const SAFE_OF_ALICE: Address = getAddress("0x5afe00000000000000000000000000000000a11c");
const FOREIGN_DELEGATE: Address = getAddress("0xff0bdcd0000000000000000000000000000000ff");
const CONTRACT_CODE: Hex = "0x6080604052";

interface StubOptions {
  codes?: Record<string, Hex>;
  nonce?: bigint;
  safeFactory?: Address;
  safeOf?: (owner: Address) => Address;
  receiver?: boolean;
  /// What the maker allows the agent; null = an exchange without agent orders.
  agentLimit?: AgentLimit | null;
  validate?: (order: Order) => void;
}

/// A reader that answers from the options. isValidSignature emulates a
/// HybridDeleGator: the digest must be signed by the account's owner (any
/// account in `owners`).
function stubReader(o: StubOptions = {}, owners: Record<string, Address> = {}): OrderVerifyReader {
  return {
    getCode: async (a) => o.codes?.[a.toLowerCase()],
    nonces: async () => o.nonce ?? 0n,
    validateOrder: async (_ex, order) => o.validate?.(order),
    getSafeFactory: async () => o.safeFactory ?? zeroAddress,
    getSafeAddress: async (_ex, owner) => {
      if (!o.safeOf) throw new Error("getSafeAddress reverts: no factory");
      return o.safeOf(owner);
    },
    isValidSignature: async (account, digest, signature) => {
      const owner = owners[account.toLowerCase()];
      if (!owner) return null;
      try {
        const signer = await recoverAddress({ hash: digest, signature });
        return signer.toLowerCase() === owner.toLowerCase() ? ERC1271_MAGIC : "0xffffffff";
      } catch {
        return null;
      }
    },
    probeErc1155Receiver: async () => o.receiver ?? true,
    hybridAddressFor: (owner) => hybridAddressFor(owner),
    agentLimit: async () => (o.agentLimit === undefined ? { remaining: 0n, expiry: 0n } : o.agentLimit),
  };
}

async function order(opts: {
  maker: Address;
  signer: Address;
  signWith?: typeof alice;
  type?: SignatureType;
  side?: "BUY" | "SELL";
  nonce?: bigint;
  exchange?: Address;
}): Promise<Order> {
  const side = opts.side ?? "BUY";
  const amounts = limitAmountsE6(side, 10_000_000n, 0.4);
  const unsigned: Order = {
    salt: 42n,
    maker: opts.maker,
    signer: opts.signer,
    taker: zeroAddress,
    tokenId: TOKEN_ID,
    makerAmount: amounts.makerAmount,
    takerAmount: amounts.takerAmount,
    expiration: 0n,
    nonce: opts.nonce ?? 0n,
    feeRateBps: 0n,
    side: side === "BUY" ? Side.BUY : Side.SELL,
    signatureType: opts.type ?? SignatureType.EOA,
    signature: "0x",
  };
  return signOrder(unsigned, { chainId: CHAIN_ID, verifyingContract: opts.exchange ?? EXCHANGE_A }, opts.signWith ?? alice);
}

function ctx(reader: OrderVerifyReader, extra: { owner?: unknown; kind?: "legacy" | "erc1271"; exchange?: Address } = {}) {
  return {
    exchange: extra.exchange ?? EXCHANGE_A,
    chainId: CHAIN_ID,
    activeExchangeKind: extra.kind ?? ("legacy" as const),
    owner: extra.owner,
    reader,
  };
}

async function rejects400(p: Promise<unknown>, message: RegExp) {
  await assert.rejects(p, (e: any) => {
    assert.equal(e.statusCode, 400, `status (message: ${e.message})`);
    assert.match(e.message, message);
    return true;
  });
}

// ── type 0 ──────────────────────────────────────────────────────────────────

test("type 0: a plain EOA (no code) passes, owner = signer = maker", async () => {
  const o = await order({ maker: alice.address, signer: alice.address });
  const r = await verifyOrderSignature(o, ctx(stubReader()));
  assert.deepEqual(r, { signer: alice.address, owner: alice.address, signatureType: SignatureType.EOA });
});

test("type 0: an EOA 7702-delegated to the 0x63c0 DeleGator passes", async () => {
  const o = await order({ maker: alice.address, signer: alice.address });
  const reader = stubReader({ codes: { [alice.address.toLowerCase()]: designatorFor(DELEGATOR_7702) } });
  const r = await verifyOrderSignature(o, ctx(reader));
  assert.equal(r.owner, alice.address);
});

test("type 0 BUY: any other 7702 delegate → 400 unknown smart-account delegate", async () => {
  const o = await order({ maker: alice.address, signer: alice.address, side: "BUY" });
  const reader = stubReader({ codes: { [alice.address.toLowerCase()]: designatorFor(FOREIGN_DELEGATE) } });
  await rejects400(verifyOrderSignature(o, ctx(reader)), /unknown smart-account delegate/);
});

test("type 0 BUY: plain contract code → 400", async () => {
  const o = await order({ maker: alice.address, signer: alice.address, side: "BUY" });
  const reader = stubReader({ codes: { [alice.address.toLowerCase()]: CONTRACT_CODE } });
  await rejects400(verifyOrderSignature(o, ctx(reader)), /contract code/);
});

test("type 0 SELL: a foreign 7702 delegate still passes (§8 item 14: BUY only)", async () => {
  const o = await order({ maker: alice.address, signer: alice.address, side: "SELL" });
  const reader = stubReader({ codes: { [alice.address.toLowerCase()]: designatorFor(FOREIGN_DELEGATE) } });
  const r = await verifyOrderSignature(o, ctx(reader));
  assert.equal(r.signatureType, SignatureType.EOA);
});

test("type 0 BUY: the 0x63c0 designator whose receive hook fails → 400", async () => {
  const o = await order({ maker: alice.address, signer: alice.address });
  const reader = stubReader({
    codes: { [alice.address.toLowerCase()]: designatorFor(DELEGATOR_7702) },
    receiver: false,
  });
  await rejects400(verifyOrderSignature(o, ctx(reader)), /does not accept outcome tokens/);
});

test("type 0: maker and signer differ → 400", async () => {
  const o = await order({ maker: bob.address, signer: alice.address });
  await rejects400(verifyOrderSignature(o, ctx(stubReader())), /maker and signer must match/);
});

test("type 0: signed by someone else → 400 recovers to", async () => {
  const o = await order({ maker: alice.address, signer: alice.address, signWith: bob });
  await rejects400(verifyOrderSignature(o, ctx(stubReader())), /recovers to/);
});

test("type 0: signed for the other exchange → 400 recovers to", async () => {
  const o = await order({ maker: alice.address, signer: alice.address, exchange: EXCHANGE_B });
  await rejects400(verifyOrderSignature(o, ctx(stubReader())), /recovers to/);
});

test("type 0: mixed-case addresses verify, and come back checksummed (§8 item 19)", async () => {
  // The signature covers the address value, not its spelling.
  const signed = await order({ maker: alice.address, signer: alice.address });
  const o = { ...signed, maker: alice.address.toLowerCase() as Address, signer: alice.address.toUpperCase().replace("0X", "0x") as Address };
  const r = await verifyOrderSignature(o, ctx(stubReader(), { owner: alice.address.toLowerCase() }));
  assert.equal(r.owner, getAddress(alice.address));
  assert.equal(r.signer, getAddress(alice.address));
});

test("type 0: an `owner` in the body that is not the maker → 400", async () => {
  const o = await order({ maker: alice.address, signer: alice.address });
  await rejects400(verifyOrderSignature(o, ctx(stubReader(), { owner: bob.address })), /does not match/);
});

test("type 1 is always rejected", async () => {
  const o = await order({ maker: alice.address, signer: alice.address, type: SignatureType.POLY_PROXY });
  await rejects400(verifyOrderSignature(o, ctx(stubReader())), /signatureType 1/);
});

// ── type 4 (agent) ──────────────────────────────────────────────────────────
// alice is the owner and the maker, bob's key is the agent.

const NOW = 1_900_000_000;
const LIVE: AgentLimit = { remaining: 50_000_000n, expiry: BigInt(NOW + 3600) };

const agentOrder = (over: Partial<Parameters<typeof order>[0]> = {}) =>
  order({
    maker: alice.address,
    signer: bob.address,
    signWith: bob,
    type: SignatureType.AGENT,
    exchange: EXCHANGE_B,
    ...over,
  });

const agentCtx = (o: StubOptions = {}, extra: Parameters<typeof ctx>[1] = {}) => ({
  ...ctx(stubReader({ agentLimit: LIVE, ...o }), { kind: "erc1271", exchange: EXCHANGE_B, ...extra }),
  nowSec: NOW,
});

test("type 4: a BUY signed by an approved agent passes, and the owner is the maker", async () => {
  const r = await verifyOrderSignature(await agentOrder(), agentCtx());
  assert.deepEqual(r, { signer: bob.address, owner: alice.address, signatureType: SignatureType.AGENT });
});

test("type 4: the limit is read for this exchange, maker and agent", async () => {
  const asked: Address[][] = [];
  const c = agentCtx();
  c.reader.agentLimit = async (...args) => {
    asked.push(args);
    return LIVE;
  };
  await verifyOrderSignature(await agentOrder(), c);
  assert.deepEqual(asked, [[EXCHANGE_B, alice.address, bob.address]]);
});

test("type 4: an active exchange without agent orders → 400", async () => {
  const onA = await agentOrder({ exchange: EXCHANGE_A });
  await rejects400(
    verifyOrderSignature(onA, agentCtx({}, { kind: "legacy", exchange: EXCHANGE_A })),
    /needs an exchange with agent orders/,
  );
  // The ERC-1271 exchange from before agent orders: `agentLimits` reverts.
  await rejects400(verifyOrderSignature(await agentOrder(), agentCtx({ agentLimit: null })), /needs an exchange with agent orders/);
});

test("type 4 SELL → 400, with a live approval", async () => {
  await rejects400(verifyOrderSignature(await agentOrder({ side: "SELL" }), agentCtx()), /side must be BUY/);
});

test("type 4: maker = signer → 400", async () => {
  const o = await agentOrder({ signer: alice.address, signWith: alice });
  await rejects400(verifyOrderSignature(o, agentCtx()), /maker and signer must differ/);
});

test("type 4: not signed by the agent it names → 400 recovers to", async () => {
  await rejects400(verifyOrderSignature(await agentOrder({ signWith: alice }), agentCtx()), /recovers to/);
});

test("type 4: the maker's code follows the type-0 BUY rule", async () => {
  const codes = (code: Hex) => ({ codes: { [alice.address.toLowerCase()]: code } });
  const o = await agentOrder();
  await verifyOrderSignature(o, agentCtx(codes(designatorFor(DELEGATOR_7702))));
  await rejects400(verifyOrderSignature(o, agentCtx(codes(designatorFor(FOREIGN_DELEGATE)))), /unknown smart-account delegate/);
  await rejects400(verifyOrderSignature(o, agentCtx(codes(CONTRACT_CODE))), /contract code; signatureType 4/);
  await rejects400(
    verifyOrderSignature(o, agentCtx({ ...codes(designatorFor(DELEGATOR_7702)), receiver: false })),
    /does not accept outcome tokens/,
  );
});

test("type 4: an agent the maker never approved, or removed → 400", async () => {
  const c = agentCtx({ agentLimit: { remaining: 0n, expiry: 0n } });
  await rejects400(verifyOrderSignature(await agentOrder(), c), /has not approved agent/);
});

test("type 4: a cap that is used up → 400", async () => {
  const c = agentCtx({ agentLimit: { remaining: 0n, expiry: LIVE.expiry } });
  await rejects400(verifyOrderSignature(await agentOrder(), c), /is used up/);
});

test("type 4: the expiry is held against the real clock, even when validateOrder passes", async () => {
  const o = await agentOrder();
  const at = (expiry: number) => agentCtx({ agentLimit: { remaining: 1n, expiry: BigInt(expiry) } });
  await verifyOrderSignature(o, at(NOW)); // its own second still counts, as on the exchange
  await rejects400(verifyOrderSignature(o, at(NOW - 1)), /expired at/);
  // Without `nowSec`, this server's clock.
  const live = Math.floor(Date.now() / 1000);
  await verifyOrderSignature(o, { ...at(live + 60), nowSec: undefined });
  await rejects400(verifyOrderSignature(o, { ...at(live - 60), nowSec: undefined }), /expired at/);
});

test("type 4: the nonce must be the maker's, not the agent's", async () => {
  const c = agentCtx();
  c.reader.nonces = async (_ex, account) => (account === alice.address ? 2n : 0n);
  await verifyOrderSignature(await agentOrder({ nonce: 2n }), c);
  await rejects400(verifyOrderSignature(await agentOrder({ nonce: 0n }), c), /nonce must be 2/);
});

test("type 4: the exchange's own validation still decides", async () => {
  const c = agentCtx({
    validate: () => {
      throw new ExchangeRevertError("validateOrder", "InvalidSignature", [], null);
    },
  });
  await rejects400(verifyOrderSignature(await agentOrder(), c), /InvalidSignature/);
});

test("type 4: an `owner` in the body that is not the maker → 400", async () => {
  await verifyOrderSignature(await agentOrder(), agentCtx({}, { owner: alice.address }));
  await rejects400(verifyOrderSignature(await agentOrder(), agentCtx({}, { owner: bob.address })), /does not match/);
});

test("type 4: an RPC failure while reading the limit is not a 400", async () => {
  const c = agentCtx();
  c.reader.agentLimit = async () => {
    throw new Error("HTTP request failed");
  };
  await assert.rejects(verifyOrderSignature(await agentOrder(), c), (e: any) => {
    assert.equal(e.statusCode, undefined);
    return true;
  });
});

// ── type 2 (Safe) ───────────────────────────────────────────────────────────

const safeReader = (over: StubOptions = {}) =>
  stubReader({
    safeFactory: FACTORY,
    safeOf: (owner) => (owner.toLowerCase() === alice.address.toLowerCase() ? SAFE_OF_ALICE : getAddress("0x000000000000000000000000000000000000dead")),
    codes: { [SAFE_OF_ALICE.toLowerCase()]: CONTRACT_CODE },
    ...over,
  });

test("type 2: the owner's deployed Safe passes, owner = signer", async () => {
  const o = await order({ maker: SAFE_OF_ALICE, signer: alice.address, type: SignatureType.POLY_GNOSIS_SAFE });
  const r = await verifyOrderSignature(o, ctx(safeReader()));
  assert.deepEqual(r, { signer: alice.address, owner: alice.address, signatureType: SignatureType.POLY_GNOSIS_SAFE });
});

test("type 2: no Safe factory on the exchange → 400 Safe trading not enabled", async () => {
  const o = await order({ maker: SAFE_OF_ALICE, signer: alice.address, type: SignatureType.POLY_GNOSIS_SAFE });
  await rejects400(verifyOrderSignature(o, ctx(safeReader({ safeFactory: zeroAddress }))), /Safe trading not enabled/);
});

test("type 2: maker is not the signer's Safe → 400", async () => {
  const o = await order({ maker: SAFE_OF_ALICE, signer: bob.address, signWith: bob, type: SignatureType.POLY_GNOSIS_SAFE });
  await rejects400(verifyOrderSignature(o, ctx(safeReader())), /not the signer's Safe/);
});

test("type 2: Safe not deployed → 400", async () => {
  const o = await order({ maker: SAFE_OF_ALICE, signer: alice.address, type: SignatureType.POLY_GNOSIS_SAFE });
  await rejects400(verifyOrderSignature(o, ctx(safeReader({ codes: {} }))), /not deployed/);
});

test("type 2: signature not by the owner → 400 recovers to", async () => {
  const o = await order({ maker: SAFE_OF_ALICE, signer: alice.address, signWith: bob, type: SignatureType.POLY_GNOSIS_SAFE });
  await rejects400(verifyOrderSignature(o, ctx(safeReader())), /recovers to/);
});

// ── type 3 (ERC-4337 HybridDeleGator) ───────────────────────────────────────

test("aa-account: kit 1.7.0 derives the known Hybrid for owner anvil #1, offline", async () => {
  // spec §8: owner anvil #1 → the account deployed on the fork.
  assert.equal(
    await hybridAddressFor("0x70997970c51812dc3a010c7d01b50e0d17dc79c8"),
    "0x4663f3D1EB3d820dAE3335eB792ABE4E45e38c1b",
  );
});

async function type3(signWith = alice, ownerOfAccount = alice.address) {
  const account = await hybridAddressFor(ownerOfAccount);
  const o = await order({
    maker: account,
    signer: account,
    signWith,
    type: SignatureType.POLY_1271,
    exchange: EXCHANGE_B,
  });
  const reader = stubReader(
    { codes: { [account.toLowerCase()]: CONTRACT_CODE } },
    { [account.toLowerCase()]: ownerOfAccount },
  );
  return { account, o, reader };
}

test("type 3: the owner's deployed Hybrid on the ERC-1271 exchange passes", async () => {
  const { account, o, reader } = await type3();
  const r = await verifyOrderSignature(o, ctx(reader, { owner: alice.address, kind: "erc1271", exchange: EXCHANGE_B }));
  assert.deepEqual(r, { signer: account, owner: alice.address, signatureType: SignatureType.POLY_1271 });
});

test("type 3: the legacy exchange is active → 400 needs the ERC-1271 exchange", async () => {
  const { o, reader } = await type3();
  await rejects400(
    verifyOrderSignature(o, ctx(reader, { owner: alice.address, kind: "legacy", exchange: EXCHANGE_B })),
    /needs the ERC-1271 exchange/,
  );
});

test("type 3: no owner in the body → 400", async () => {
  const { o, reader } = await type3();
  await rejects400(verifyOrderSignature(o, ctx(reader, { kind: "erc1271", exchange: EXCHANGE_B })), /needs `owner`/);
});

test("type 3: account not deployed → 400", async () => {
  const { o } = await type3();
  await rejects400(
    verifyOrderSignature(o, ctx(stubReader(), { owner: alice.address, kind: "erc1271", exchange: EXCHANGE_B })),
    /not deployed/,
  );
});

test("type 3: a 7702 designator is not a smart account → 400", async () => {
  const { account, o } = await type3();
  const reader = stubReader({ codes: { [account.toLowerCase()]: designatorFor(DELEGATOR_7702) } });
  await rejects400(
    verifyOrderSignature(o, ctx(reader, { owner: alice.address, kind: "erc1271", exchange: EXCHANGE_B })),
    /7702-delegated EOA/,
  );
});

test("type 3: the claimed owner did not derive this account → 400", async () => {
  const { o, reader } = await type3();
  await rejects400(
    verifyOrderSignature(o, ctx(reader, { owner: bob.address, kind: "erc1271", exchange: EXCHANGE_B })),
    /is not .*smart account/,
  );
});

test("type 3: isValidSignature does not return the magic value → 400", async () => {
  // Alice's account, but bob signed the order.
  const { o, reader } = await type3(bob, alice.address);
  await rejects400(
    verifyOrderSignature(o, ctx(reader, { owner: alice.address, kind: "erc1271", exchange: EXCHANGE_B })),
    /ERC-1271 signature check failed/,
  );
});

// ── every type: nonce, validateOrder ────────────────────────────────────────

test("nonce mismatch → 400 nonce must be N", async () => {
  const o = await order({ maker: alice.address, signer: alice.address, nonce: 0n });
  await rejects400(verifyOrderSignature(o, ctx(stubReader({ nonce: 3n }))), /nonce must be 3/);
});

test("nonce mismatch on a Safe order → 400 nonce must be N", async () => {
  const o = await order({ maker: SAFE_OF_ALICE, signer: alice.address, type: SignatureType.POLY_GNOSIS_SAFE, nonce: 1n });
  await rejects400(verifyOrderSignature(o, ctx(safeReader({ nonce: 2n }))), /nonce must be 2/);
});

test("validateOrder reverts map to 400 messages", async () => {
  for (const [name, re] of [
    ["InvalidSignature", /InvalidSignature/],
    ["InvalidNonce", /InvalidNonce/],
    ["OrderExpired", /OrderExpired/],
    ["OrderFilledOrCancelled", /OrderFilledOrCancelled/],
    ["InvalidTokenId", /InvalidTokenId/],
  ] as const) {
    const o = await order({ maker: alice.address, signer: alice.address });
    const reader = stubReader({
      validate: () => {
        throw new ExchangeRevertError("validateOrder", name, [], null);
      },
    });
    await rejects400(verifyOrderSignature(o, ctx(reader)), re);
  }
});

test("a transport error from validateOrder is not a 400", async () => {
  const o = await order({ maker: alice.address, signer: alice.address });
  const reader = stubReader({
    validate: () => {
      throw new Error("HTTP request failed");
    },
  });
  await assert.rejects(verifyOrderSignature(o, ctx(reader)), (e: any) => {
    assert.equal(e.statusCode, undefined);
    assert.match(e.message, /HTTP request failed/);
    return true;
  });
});
