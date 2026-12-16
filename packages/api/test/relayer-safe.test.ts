// Relayer kind "safe" (src/relayer/kind-safe.ts, spec §2.4 / WP12): the
// SafeTx policy (no refunds, the delegatecall rule, the inner-call allowlist,
// purposes), the signature checks, the chain checks against injected reads,
// the two routes (Fastify inject) and the RELAY job handler. Offline: no
// database, no chain, no relayer key — every key here is a fresh throwaway.
// Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { decodeFunctionData, encodeFunctionData, getAddress, parseAbi, zeroAddress, zeroHash, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  CTFExchangeAbi,
  MULTISEND_CALL_ONLY_130,
  SafeAbi,
  VerexSafeFactoryAbi,
  buildSafeTx,
  createProxyTypedData,
  encodeExecTransaction,
  encodeMultiSend,
  safeTxTypedData,
  type SafeTx,
} from "@verex/sdk";

import { RelayError, toJsonSafe } from "../src/relayer/policy";
import type { RelayPayload, RelaySendArgs, RelaySendResult } from "../src/relayer/send";
import {
  MULTISEND_CALL_ONLY_130_CODEHASH,
  allowSafeCall,
  assertNoRefund,
  checkSafeTxPolicy,
  decodeMultiSendTransactions,
  innerCalls,
  makeSafeKind,
  parseExecBody,
  parseOwnerSignature,
  validateCreate,
  validateExec,
  type SafeCallCtx,
  type SafeDeps,
  type SafeEnv,
  type SafeExecRequest,
  type SafeMarketRow,
} from "../src/relayer/kind-safe";

const CHAIN_ID = 11155111;
const JUSD: Address = "0x9aAE996165b442F77405381fD520F5f5875a79eC";
const CTF: Address = "0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc";
const EXCHANGE_A: Address = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6";
const EXCHANGE_B: Address = "0xADdFC5A8e081398bC233f26A6616fa98B21F3F38";
const FACTORY: Address = "0xDeED1eee6f80176aBF5d9f2Ba95c613891Fe7877";
const SAFE: Address = getAddress("0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe");
const OTHER: Address = getAddress("0x3333333333333333333333333333333333333333");
const RESOLVED_CID: Hex = `0x${"ab".repeat(32)}`;
const OPEN_CID: Hex = `0x${"cd".repeat(32)}`;
const MAX = 2n ** 256n - 1n;
const SAFE_NONCE = 7n;

// MultiSendCallOnly 1.3.0's runtime code, as on :8545 (its keccak is the pinned codehash).
const MULTISEND_CODE: Hex = ("0x60806040526004361061001e5760003560e01c80638d80ff0a14610023575b600080fd5b6100dc6004803603602081101561003957600080fd5b81" +
  "0190808035906020019064010000000081111561005657600080fd5b82018360208201111561006857600080fd5b8035906020019184600183028401" +
  "116401000000008311171561008a57600080fd5b91908080601f01602080910402602001604051908101604052809392919081815260200183838082" +
  "8437600081840152601f19601f8201169050808301925050505050505091929192905050506100de565b005b805160205b8181101561015f57808301" +
  "5160f81c6001820184015160601c60158301850151603584018601516055850187016000856000811461012857600181146101385761013d565b6000" +
  "808585888a5af1915061013d565b600080fd5b50600081141561014c57600080fd5b82605501870196505050505050506100e3565b50505056fea264" +
  "697066735822122035246402746c96964495cae5b36461fd44dfb89f8e6cf6f6b8d60c0aa89f414864736f6c63430007060033") as Hex;

const ownerAcct = privateKeyToAccount(generatePrivateKey());
const strangerAcct = privateKeyToAccount(generatePrivateKey());
const OWNER = ownerAcct.address;
const STRANGER = strangerAcct.address;

const erc20 = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);
const ctfAbi = parseAbi([
  "function setApprovalForAll(address operator, bool approved)",
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
]);
const ownersAbi = parseAbi(["function addOwnerWithThreshold(address owner, uint256 _threshold)"]);

const transferData = (to: Address, amount: bigint) => encodeFunctionData({ abi: erc20, functionName: "transfer", args: [to, amount] });
const approveData = (spender: Address, amount = MAX) => encodeFunctionData({ abi: erc20, functionName: "approve", args: [spender, amount] });
const setApprovalData = (op: Address, ok = true) => encodeFunctionData({ abi: ctfAbi, functionName: "setApprovalForAll", args: [op, ok] });
const redeemData = (cid: Hex) =>
  encodeFunctionData({ abi: ctfAbi, functionName: "redeemPositions", args: [JUSD, zeroHash, cid, [1n, 2n]] });
const incrementNonceData = () => encodeFunctionData({ abi: CTFExchangeAbi, functionName: "incrementNonce" });
const cancelOrderData = (maker: Address) =>
  encodeFunctionData({
    abi: CTFExchangeAbi,
    functionName: "cancelOrder",
    args: [
      {
        salt: 42n,
        maker,
        signer: OWNER,
        taker: zeroAddress,
        tokenId: 1n,
        makerAmount: 1n,
        takerAmount: 1n,
        expiration: 0n,
        nonce: 0n,
        feeRateBps: 0n,
        side: 0,
        signatureType: 2,
        signature: "0x",
      },
    ],
  });

const redeemTx = (over: Partial<SafeTx> = {}): SafeTx => ({ ...buildSafeTx({ to: CTF, data: redeemData(RESOLVED_CID), nonce: SAFE_NONCE }), ...over });
const withdrawTx = (to: Address = OWNER, amount = 5_000_000n, over: Partial<SafeTx> = {}): SafeTx => ({
  ...buildSafeTx({ to: JUSD, data: transferData(to, amount), nonce: SAFE_NONCE }),
  ...over,
});
const approveMultiSendTx = (x: Address = EXCHANGE_B): SafeTx =>
  buildSafeTx({
    to: MULTISEND_CALL_ONLY_130,
    data: encodeMultiSend([
      { to: JUSD, data: approveData(x) },
      { to: CTF, data: setApprovalData(x) },
    ]),
    operation: 1,
    nonce: SAFE_NONCE,
  });

const signSafeTx = (tx: SafeTx, acct = ownerAcct, safe: Address = SAFE) => acct.signTypedData(safeTxTypedData({ safe, chainId: CHAIN_ID, tx }));
const signCreate = (acct = ownerAcct) => acct.signTypedData(createProxyTypedData({ factory: FACTORY, chainId: CHAIN_ID }));

type EnvState = {
  code: Map<string, Hex>;
  nonce: bigint;
  owners: Address[];
  threshold: bigint;
  proxyFor: (owner: Address) => Address;
  exchangeFactory: Address;
  markets: Record<string, SafeMarketRow>;
  activeExchange: Address;
  /// CTF balances by position id (as a decimal string), for any holder.
  positions: Record<string, bigint>;
  balanceCalls: [Address, readonly bigint[]][];
};

function fakeEnv(over: Partial<EnvState> = {}): SafeEnv & { state: EnvState } {
  const state: EnvState = {
    code: new Map<string, Hex>([
      [SAFE.toLowerCase(), "0x6080"],
      [MULTISEND_CALL_ONLY_130.toLowerCase(), MULTISEND_CODE],
    ]),
    nonce: SAFE_NONCE,
    owners: [OWNER],
    threshold: 1n,
    proxyFor: (o) => (o.toLowerCase() === OWNER.toLowerCase() ? SAFE : OTHER),
    exchangeFactory: FACTORY,
    markets: {
      "won-market": { status: "RESOLVED", conditionId: RESOLVED_CID, yesTokenId: "11", noTokenId: "12" },
      "open-market": { status: "OPEN", conditionId: OPEN_CID, yesTokenId: "21", noTokenId: "22" },
    },
    activeExchange: EXCHANGE_A,
    positions: { "11": 5_000_000n },
    balanceCalls: [],
    ...over,
  };
  return {
    state,
    chainId: CHAIN_ID,
    jusd: JUSD,
    ctf: CTF,
    activeExchange: state.activeExchange,
    legacyExchange: EXCHANGE_A,
    erc1271Exchange: EXCHANGE_B,
    safeFactory: FACTORY,
    reads: {
      getCode: async (a) => state.code.get(a.toLowerCase()),
      safeNonce: async () => state.nonce,
      safeOwners: async () => state.owners,
      safeThreshold: async () => state.threshold,
      computeProxyAddress: async (_f, o) => state.proxyFor(o),
      exchangeSafeFactory: async () => state.exchangeFactory,
      positionBalances: async (holder, ids) => {
        state.balanceCalls.push([holder, ids]);
        return ids.map((id) => state.positions[id.toString()] ?? 0n);
      },
    },
    market: async (slug) => state.markets[slug] ?? null,
  };
}

async function execReq(tx: SafeTx, opts: { purpose?: SafeExecRequest["purpose"]; slug?: string; signer?: typeof ownerAcct } = {}) {
  return {
    safe: SAFE,
    tx,
    signature: await signSafeTx(tx, opts.signer ?? ownerAcct),
    purpose: opts.purpose ?? "redeem",
    ...(opts.slug !== undefined || (opts.purpose ?? "redeem") === "redeem" ? { slug: opts.slug ?? "won-market" } : {}),
  } satisfies SafeExecRequest;
}

async function rejects(p: Promise<unknown> | (() => unknown), re: RegExp, code = "rejected") {
  await assert.rejects(
    async () => (typeof p === "function" ? p() : p),
    (e: unknown) => {
      assert.ok(e instanceof RelayError, `expected a RelayError, got ${String(e)}`);
      assert.equal(e.code, code);
      assert.match(e.message, re);
      return true;
    },
  );
}

const callCtx: SafeCallCtx = {
  jusd: JUSD,
  ctf: CTF,
  activeExchange: EXCHANGE_A,
  owner: OWNER,
  resolvedConditionIds: [RESOLVED_CID],
  safe: SAFE,
  knownExchanges: [EXCHANGE_A, EXCHANGE_B],
};

// ── Pure policy ─────────────────────────────────────────────────────────────

test("MultiSendCallOnly codehash pin matches the embedded runtime code", async () => {
  const { keccak256 } = await import("viem");
  assert.equal(keccak256(MULTISEND_CODE), MULTISEND_CALL_ONLY_130_CODEHASH);
});

test("a non-zero gas or refund field is refused", () => {
  assert.doesNotThrow(() => assertNoRefund(redeemTx()));
  const cases: [Partial<SafeTx>, RegExp][] = [
    [{ safeTxGas: 1n }, /safeTxGas must be 0/],
    [{ baseGas: 21000n }, /baseGas must be 0/],
    [{ gasPrice: 1n }, /gasPrice must be 0/],
    [{ gasToken: JUSD }, /gasToken must be the zero address/],
    [{ refundReceiver: STRANGER }, /refundReceiver must be the zero address/],
    [{ value: 1n }, /value must be 0/],
  ];
  for (const [over, re] of cases) {
    assert.throws(() => assertNoRefund(redeemTx(over)), (e: unknown) => e instanceof RelayError && e.statusCode === 400 && re.test(e.message));
  }
});

test("a delegatecall goes only to MultiSendCallOnly, with call-only inner calls in canonical form", () => {
  // operation 1 to anything else — even jUSD itself or another MultiSend-looking address
  for (const to of [JUSD, CTF, OTHER, getAddress("0x998739BFdAAdde7C933B942a68053933098f9EDa")]) {
    assert.throws(
      () => innerCalls(buildSafeTx({ to, data: approveData(EXCHANGE_A), operation: 1, nonce: 0n })),
      /delegatecall \(operation 1\) may only go to MultiSendCallOnly/,
    );
  }
  // the right address, but not multiSend(bytes)
  assert.throws(() => innerCalls(buildSafeTx({ to: MULTISEND_CALL_ONLY_130, data: approveData(EXCHANGE_A), operation: 1, nonce: 0n })), /must call multiSend/);
  // an inner delegatecall
  const innerDelegate = buildSafeTx({
    to: MULTISEND_CALL_ONLY_130,
    data: encodeMultiSend([{ to: JUSD, data: approveData(EXCHANGE_B), operation: 1 }]),
    operation: 1,
    nonce: 0n,
  });
  assert.throws(() => innerCalls(innerDelegate), /inner call 0 must be operation 0/);
  // trailing bytes after the ABI-encoded argument
  const good = approveMultiSendTx();
  assert.throws(() => innerCalls({ ...good, data: `${good.data}00000000` as Hex }), /canonical/);
  // a well-formed one decodes to its two calls
  const calls = innerCalls(good);
  assert.equal(calls.length, 2);
  assert.equal(getAddress(calls[0]!.to), JUSD);
  assert.equal(getAddress(calls[1]!.to), CTF);
});

test("decodeMultiSendTransactions refuses truncated or empty input", () => {
  assert.throws(() => decodeMultiSendTransactions("0x"), /no inner calls/);
  assert.throws(() => decodeMultiSendTransactions("0x00aabb"), /cut short/);
});

test("allowSafeCall: transfers only to the owner; exchange calls only cancelOrder(own)/incrementNonce on the active exchange", () => {
  assert.equal(allowSafeCall({ to: JUSD, data: transferData(OWNER, 1n) }, callCtx).ok, true);
  const toStranger = allowSafeCall({ to: JUSD, data: transferData(STRANGER, 1n) }, callCtx);
  assert.equal(toStranger.ok, false);
  assert.match((toStranger as { reason: string }).reason, /only back to the owner/);

  assert.deepEqual(allowSafeCall({ to: EXCHANGE_A, data: incrementNonceData() }, callCtx), {
    ok: true,
    call: { kind: "incrementNonce", exchange: EXCHANGE_A },
  });
  const own = allowSafeCall({ to: EXCHANGE_A, data: cancelOrderData(SAFE) }, callCtx);
  assert.equal(own.ok && own.call.kind, "cancelOrder");
  assert.equal(allowSafeCall({ to: EXCHANGE_A, data: cancelOrderData(STRANGER) }, callCtx).ok, false);
  // B is not active: its exchange calls are refused
  assert.equal(allowSafeCall({ to: EXCHANGE_B, data: incrementNonceData() }, callCtx).ok, false);
  // another exchange function
  const setFactory = encodeFunctionData({ abi: CTFExchangeAbi, functionName: "setSafeFactory", args: [OTHER] });
  assert.equal(allowSafeCall({ to: EXCHANGE_A, data: setFactory }, callCtx).ok, false);
  // approvals: active exchange via allowCall, the other known exchange via the Safe rule, anything else refused
  assert.equal(allowSafeCall({ to: JUSD, data: approveData(EXCHANGE_A) }, callCtx).ok, true);
  assert.equal(allowSafeCall({ to: JUSD, data: approveData(EXCHANGE_B) }, callCtx).ok, true);
  assert.equal(allowSafeCall({ to: CTF, data: setApprovalData(EXCHANGE_B) }, callCtx).ok, true);
  assert.equal(allowSafeCall({ to: JUSD, data: approveData(STRANGER) }, callCtx).ok, false);
  assert.equal(allowSafeCall({ to: CTF, data: setApprovalData(STRANGER) }, callCtx).ok, false);
  assert.equal(allowSafeCall({ to: CTF, data: setApprovalData(EXCHANGE_B, false) }, callCtx).ok, false);
  // the Safe calling itself (owner management) or carrying ETH
  assert.equal(allowSafeCall({ to: SAFE, data: encodeFunctionData({ abi: ownersAbi, functionName: "addOwnerWithThreshold", args: [STRANGER, 1n] }) }, callCtx).ok, false);
  assert.equal(allowSafeCall({ to: JUSD, data: transferData(OWNER, 1n), value: 1n }, callCtx).ok, false);
});

test("checkSafeTxPolicy: each purpose allows only its own call kinds", () => {
  assert.deepEqual(checkSafeTxPolicy(redeemTx(), "redeem", callCtx).map((c) => c.kind), ["redeem"]);
  assert.deepEqual(checkSafeTxPolicy(withdrawTx(), "withdraw", callCtx).map((c) => c.kind), ["transfer"]);
  assert.deepEqual(checkSafeTxPolicy(approveMultiSendTx(), "approve", callCtx).map((c) => c.kind), ["approve", "setApprovalForAll"]);
  assert.deepEqual(
    checkSafeTxPolicy(buildSafeTx({ to: EXCHANGE_A, data: incrementNonceData(), nonce: 0n }), "cancel", callCtx).map((c) => c.kind),
    ["incrementNonce"],
  );
  assert.throws(() => checkSafeTxPolicy(withdrawTx(), "redeem", callCtx), /transfer call doesn't belong in a 'redeem'/);
  assert.throws(() => checkSafeTxPolicy(approveMultiSendTx(), "withdraw", callCtx), /inner call 0: a approve call doesn't belong/);
  assert.throws(() => checkSafeTxPolicy(redeemTx({ data: redeemData(OPEN_CID) }), "redeem", callCtx), /not a resolved market/);
  assert.throws(() => checkSafeTxPolicy(withdrawTx(STRANGER), "withdraw", callCtx), /only back to the owner/);
});

test("parseOwnerSignature: 65 bytes, v 27/28, low s", async () => {
  const sig = await signSafeTx(redeemTx());
  assert.equal(parseOwnerSignature(sig), sig.toLowerCase());
  assert.throws(() => parseOwnerSignature(`${sig.slice(0, 130)}00`), /v must be 27 or 28/); // contract signature
  assert.throws(() => parseOwnerSignature(`${sig.slice(0, 130)}01`), /v must be 27 or 28/); // approved hash
  assert.throws(() => parseOwnerSignature(`${sig.slice(0, 130)}1f`), /v must be 27 or 28/); // eth_sign flavour
  const highS = `${sig.slice(0, 66)}${"f".repeat(64)}1b`;
  assert.throws(() => parseOwnerSignature(highS), /lower half/);
  assert.throws(() => parseOwnerSignature("0x1234"), /65-byte/);
});

test("parseExecBody takes the wire form (bigints as decimal strings) and needs a slug for a redeem", async () => {
  const tx = redeemTx();
  const wire = JSON.parse(JSON.stringify(toJsonSafe({ safe: SAFE.toLowerCase(), tx, signature: await signSafeTx(tx), purpose: "redeem", slug: "won-market" })));
  const parsed = parseExecBody(wire);
  assert.equal(parsed.safe, SAFE);
  assert.deepEqual(parsed.tx, tx);
  assert.throws(() => parseExecBody({ ...wire, slug: undefined }), /needs the market's slug/);
  assert.throws(() => parseExecBody({ ...wire, purpose: "drain" }), /purpose must be one of/);
  assert.throws(() => parseExecBody({ ...wire, tx: { ...wire.tx, operation: 2 } }), /operation must be 0/);
  assert.throws(() => parseExecBody({ ...wire, tx: { ...wire.tx, nonce: "-1" } }), /tx.nonce must be a uint256/);
});

// ── validateExec / validateCreate against injected reads ───────────────────

test("validateExec: a redeem of a resolved market by the owner at the current nonce passes", async () => {
  const v = await validateExec(await execReq(redeemTx()), fakeEnv());
  assert.equal(v.owner, OWNER);
  assert.deepEqual(v.calls.map((c) => c.kind), ["redeem"]);
  const w = await validateExec(await execReq(withdrawTx(), { purpose: "withdraw" }), fakeEnv());
  assert.deepEqual(w.calls.map((c) => c.kind), ["transfer"]);
  const a = await validateExec(await execReq(approveMultiSendTx(), { purpose: "approve" }), fakeEnv());
  assert.deepEqual(a.calls.map((c) => c.kind), ["approve", "setApprovalForAll"]);
});

test("validateExec: a non-zero gas field is refused even when the owner signed it", async () => {
  await rejects(validateExec(await execReq(redeemTx({ safeTxGas: 100_000n })), fakeEnv()), /safeTxGas must be 0/);
  await rejects(validateExec(await execReq(redeemTx({ gasPrice: 1n, gasToken: JUSD })), fakeEnv()), /gasPrice must be 0/);
});

test("validateExec: a wrong nonce is refused", async () => {
  await rejects(validateExec(await execReq(redeemTx({ nonce: SAFE_NONCE + 1n })), fakeEnv()), /nonce must be 7/);
  await rejects(validateExec(await execReq(redeemTx({ nonce: SAFE_NONCE - 1n })), fakeEnv()), /nonce must be 7/);
});

test("validateExec: a transfer to anyone but the owner is refused", async () => {
  await rejects(validateExec(await execReq(withdrawTx(STRANGER), { purpose: "withdraw" }), fakeEnv()), /only back to the owner/);
  // the same transfer hidden in a MultiSend
  const hidden = buildSafeTx({
    to: MULTISEND_CALL_ONLY_130,
    data: encodeMultiSend([{ to: JUSD, data: transferData(OWNER, 1n) }, { to: JUSD, data: transferData(STRANGER, 1n) }]),
    operation: 1,
    nonce: SAFE_NONCE,
  });
  await rejects(validateExec(await execReq(hidden, { purpose: "withdraw" }), fakeEnv()), /inner call 1: jUSD transfer is allowed only back to the owner/);
});

test("validateExec: a delegatecall to anything but MultiSendCallOnly is refused", async () => {
  const evil = buildSafeTx({ to: OTHER, data: "0x12345678", operation: 1, nonce: SAFE_NONCE });
  await rejects(validateExec(await execReq(evil, { purpose: "approve" }), fakeEnv()), /may only go to MultiSendCallOnly/);
  // and the real address without its code on this chain
  const env = fakeEnv();
  env.state.code.delete(MULTISEND_CALL_ONLY_130.toLowerCase());
  await rejects(validateExec(await execReq(approveMultiSendTx(), { purpose: "approve" }), env), /no MultiSendCallOnly 1.3.0 code/);
  const env2 = fakeEnv();
  env2.state.code.set(MULTISEND_CALL_ONLY_130.toLowerCase(), "0x6080604052");
  await rejects(validateExec(await execReq(approveMultiSendTx(), { purpose: "approve" }), env2), /no MultiSendCallOnly 1.3.0 code/);
});

test("validateExec: a signature by anyone but the owner is refused", async () => {
  await rejects(validateExec(await execReq(redeemTx(), { signer: strangerAcct }), fakeEnv()), /recovers to 0x[0-9a-fA-F]{40}, but the Safe's owners are/);
  // signed for another Safe (domain verifyingContract), replayed here
  const tx = redeemTx();
  const forOther = { ...(await execReq(tx)), signature: await signSafeTx(tx, ownerAcct, OTHER) };
  await rejects(validateExec(forOther, fakeEnv()), /Safe's owners are/);
});

test("validateExec: the Safe must be the owner's deployed, single-owner Verex Safe", async () => {
  const env = fakeEnv();
  env.state.code.delete(SAFE.toLowerCase());
  await rejects(validateExec(await execReq(redeemTx()), env), /no Safe deployed/);
  await rejects(validateExec(await execReq(redeemTx()), fakeEnv({ owners: [OWNER, STRANGER] })), /owners are/);
  await rejects(validateExec(await execReq(redeemTx()), fakeEnv({ threshold: 2n })), /threshold is 2/);
  await rejects(validateExec(await execReq(redeemTx()), fakeEnv({ proxyFor: () => OTHER })), /is not 0x[0-9a-fA-F]{40}'s Verex Safe/);
  await rejects(validateExec(await execReq(redeemTx()), fakeEnv({ exchangeFactory: OTHER })), /Safe factory is/);
});

test("validateExec: a redeem needs a resolved market, and only its own condition", async () => {
  await rejects(validateExec(await execReq(redeemTx(), { slug: "open-market" }), fakeEnv()), /not resolved yet/);
  await rejects(validateExec(await execReq(redeemTx(), { slug: "no-such-market" }), fakeEnv()), /not found/);
  // the won market's slug, but another condition
  await rejects(validateExec(await execReq(redeemTx({ data: redeemData(OPEN_CID) })), fakeEnv()), /not a resolved market's condition/);
});

test("validateExec: a redeem when the Safe holds none of the market's outcome tokens is refused (Wave 3F)", async () => {
  const empty = fakeEnv({ positions: {} });
  await rejects(validateExec(await execReq(redeemTx()), empty), /the Safe 0x[0-9a-fA-F]{40} holds no won-market outcome tokens — nothing to redeem/);
  // One balanceOfBatch for the Safe over the market's YES and NO position ids.
  assert.deepEqual(empty.state.balanceCalls, [[SAFE, [11n, 12n]]]);
  // YES only, or NO only, is enough.
  await validateExec(await execReq(redeemTx()), fakeEnv({ positions: { "11": 1n } }));
  await validateExec(await execReq(redeemTx()), fakeEnv({ positions: { "12": 1n } }));
  // A market row without usable position ids.
  const broken = fakeEnv({ markets: { "won-market": { status: "RESOLVED", conditionId: RESOLVED_CID, yesTokenId: "0xzz", noTokenId: "12" } } });
  await rejects(validateExec(await execReq(redeemTx()), broken), /no valid position ids/);
  // Other purposes never read positions.
  const w = fakeEnv({ positions: {} });
  await validateExec(await execReq(withdrawTx(), { purpose: "withdraw" }), w);
  assert.equal(w.state.balanceCalls.length, 0);
});

test("route and job: an empty-position redeem queues nothing and sends nothing", async () => {
  const { deps, enqueued, sent } = fakeDeps(fakeEnv({ positions: {} }));
  const kind = makeSafeKind(deps);
  const r = await postJson(kind, "/relayer/safe/exec", await execReq(redeemTx()));
  assert.equal(r.status, 400);
  assert.match(String(r.body.error), /nothing to redeem/);
  assert.equal(enqueued.length, 0);
  // Queued while the Safe still held tokens, run after they were redeemed elsewhere.
  await rejects(kind.handleRelayJob(await execPayload(await execReq(redeemTx())), jobCtx), /nothing to redeem/);
  assert.equal(sent.length, 0);
});

test("replay: a SafeTx signature that was already executed can't be relayed again (route 400, job fails, nothing sent)", async () => {
  const env = fakeEnv();
  const { deps, enqueued, sent } = fakeDeps(env, {
    send: async (args): Promise<RelaySendResult> => {
      sent.push(args);
      env.state.nonce += 1n; // execTransaction mined: the Safe's nonce moved on
      return { txHash: `0x${"55".repeat(32)}`, status: "success", gasUsed: 90_000n, resumed: false };
    },
  });
  const kind = makeSafeKind(deps);
  const body = await execReq(withdrawTx(), { purpose: "withdraw" });
  assert.equal((await postJson(kind, "/relayer/safe/exec", body)).status, 200);
  await kind.handleRelayJob(await execPayload(body), jobCtx);
  assert.equal(sent.length, 1);
  // The same body, replayed by anyone who saw it on chain.
  const again = await postJson(kind, "/relayer/safe/exec", body);
  assert.equal(again.status, 400);
  assert.match(String(again.body.error), /nonce must be 8/);
  assert.equal(enqueued.length, 1);
  await rejects(kind.handleRelayJob(await execPayload(body), { jobId: "job-replay", attempts: 0 }), /nonce must be 8/);
  assert.equal(sent.length, 1);
});

test("validateExec: cancelOrder only on the active exchange", async () => {
  const onA = buildSafeTx({ to: EXCHANGE_A, data: cancelOrderData(SAFE), nonce: SAFE_NONCE });
  assert.equal((await validateExec(await execReq(onA, { purpose: "cancel" }), fakeEnv())).calls[0]!.kind, "cancelOrder");
  const onB = buildSafeTx({ to: EXCHANGE_B, data: cancelOrderData(SAFE), nonce: SAFE_NONCE });
  await rejects(validateExec(await execReq(onB, { purpose: "cancel" }), fakeEnv()), /neither jUSD nor the CTF/);
  // after a flip to B, B's cancel is the allowed one
  assert.equal((await validateExec(await execReq(onB, { purpose: "cancel" }), fakeEnv({ activeExchange: EXCHANGE_B }))).calls[0]!.kind, "cancelOrder");
});

test("validateCreate: the owner's CreateProxy signature, and no Safe yet", async () => {
  const env = fakeEnv();
  env.state.code.delete(SAFE.toLowerCase());
  const v = await validateCreate({ owner: OWNER, signature: await signCreate() }, env);
  assert.equal(v.safe, SAFE);
  assert.equal(v.factory, FACTORY);
  await rejects(validateCreate({ owner: OWNER, signature: await signCreate(strangerAcct) }, env), /recovers to .*not the owner/);
  await rejects(validateCreate({ owner: OWNER, signature: await signCreate() }, fakeEnv()), /already exists/);
  const noFactory = { ...env, safeFactory: null };
  await rejects(validateCreate({ owner: OWNER, signature: await signCreate() }, noFactory), /Safe trading is not enabled/);
  await rejects(validateCreate({ owner: OWNER, signature: await signCreate() }, { ...env, chainId: 0 }), /disabled/, "disabled");
});

// ── Routes and the job handler, with fake deps ─────────────────────────────

function fakeDeps(env: SafeEnv, over: Partial<SafeDeps> = {}) {
  const enqueued: RelayPayload[] = [];
  const sent: RelaySendArgs[] = [];
  const recorded: { slug: string; address: Address; txHash: Hex }[] = [];
  const txHash = `0x${"11".repeat(32)}` as Hex;
  const deps: SafeDeps = {
    env: async () => env,
    precheck: async () => {},
    enqueue: async (p) => {
      enqueued.push(JSON.parse(JSON.stringify(toJsonSafe(p))));
      return `job-${enqueued.length}`;
    },
    send: async (args): Promise<RelaySendResult> => {
      sent.push(args);
      return { txHash, status: "success", gasUsed: 123_456n, resumed: false };
    },
    priorTxHash: async () => null,
    recordRedeem: async (r) => {
      recorded.push(r);
      return { jusdReceived: 5, recorded: true };
    },
    ...over,
  };
  return { deps, enqueued, sent, recorded, txHash };
}

async function postJson(kind: ReturnType<typeof makeSafeKind>, url: string, body: unknown) {
  const app = Fastify();
  kind.register(app);
  const res = await app.inject({ method: "POST", url, payload: JSON.parse(JSON.stringify(toJsonSafe(body))) });
  await app.close();
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

test("POST /relayer/safe/exec: refusals are 400 {code:'rejected'} and queue nothing", async () => {
  const { deps, enqueued } = fakeDeps(fakeEnv());
  const kind = makeSafeKind(deps);
  const bad: [SafeExecRequest, RegExp][] = [
    [await execReq(redeemTx({ baseGas: 1n })), /baseGas must be 0/],
    [await execReq(redeemTx({ nonce: 99n })), /nonce must be 7/],
    [await execReq(withdrawTx(STRANGER), { purpose: "withdraw" }), /only back to the owner/],
    [await execReq(buildSafeTx({ to: OTHER, data: "0x", operation: 1, nonce: SAFE_NONCE }), { purpose: "approve" }), /MultiSendCallOnly/],
    [await execReq(redeemTx(), { signer: strangerAcct }), /owners are/],
  ];
  for (const [body, re] of bad) {
    const r = await postJson(kind, "/relayer/safe/exec", body);
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, "rejected");
    assert.match(String(r.body.error), re);
  }
  assert.equal(enqueued.length, 0);
});

test("POST /relayer/safe/exec: an allowed redeem queues one RELAY job for the owner and the Safe", async () => {
  const { deps, enqueued } = fakeDeps(fakeEnv());
  const r = await postJson(makeSafeKind(deps), "/relayer/safe/exec", await execReq(redeemTx()));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.jobId, "job-1");
  assert.equal(enqueued.length, 1);
  const p = enqueued[0]!;
  assert.equal(p.kind, "safe");
  assert.equal(p.action, "exec");
  assert.equal(p.subject, OWNER);
  assert.equal(p.address, SAFE);
  assert.equal(p.purpose, "redeem");
  assert.equal(p.slug, "won-market");
  assert.equal((p.body as { tx: { nonce: string } }).tx.nonce, "7");
});

test("POST /relayer/safe/exec: the relayer's own limits answer 429 / 503", async () => {
  const limited = fakeDeps(fakeEnv(), { precheck: async () => { throw new RelayError("rateLimited", "rate limit: 6 relayed actions per minute per owner"); } });
  const r = await postJson(makeSafeKind(limited.deps), "/relayer/safe/exec", await execReq(redeemTx()));
  assert.equal(r.status, 429);
  assert.equal(r.body.code, "rateLimited");
  const off = fakeDeps(fakeEnv(), { precheck: async () => { throw new RelayError("disabled", "relayer disabled: VEREX_RELAYER_KEY is unset"); } });
  assert.equal((await postJson(makeSafeKind(off.deps), "/relayer/safe/exec", await execReq(redeemTx()))).status, 503);
});

test("POST /relayer/safe/create: answers {jobId, safe}; refuses a foreign signature and an existing Safe", async () => {
  const env = fakeEnv();
  env.state.code.delete(SAFE.toLowerCase());
  const { deps, enqueued } = fakeDeps(env);
  const kind = makeSafeKind(deps);
  const ok = await postJson(kind, "/relayer/safe/create", { owner: OWNER, signature: await signCreate() });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body, { jobId: "job-1", safe: SAFE });
  assert.equal(enqueued[0]!.action, "create");
  assert.equal(enqueued[0]!.subject, OWNER);
  assert.equal(enqueued[0]!.address, SAFE);
  // Every createProxy is a new account: the onboarding cap applies (WP14 final review).
  assert.equal(enqueued[0]!.onboard, true);
  const wrong = await postJson(kind, "/relayer/safe/create", { owner: OWNER, signature: await signCreate(strangerAcct) });
  assert.equal(wrong.status, 400);
  const exists = await postJson(makeSafeKind(fakeDeps(fakeEnv()).deps), "/relayer/safe/create", { owner: OWNER, signature: await signCreate() });
  assert.equal(exists.status, 400);
  assert.match(String(exists.body.error), /already exists/);
  const malformed = await postJson(kind, "/relayer/safe/create", { owner: "nope", signature: "0x" });
  assert.equal(malformed.status, 400);
  assert.equal(enqueued.length, 1);
});

const jobCtx = { jobId: "job-x", attempts: 0 };

async function execPayload(req: SafeExecRequest): Promise<RelayPayload> {
  return JSON.parse(
    JSON.stringify(
      toJsonSafe({ kind: "safe", action: "exec", subject: OWNER, address: SAFE, purpose: req.purpose, slug: req.slug, body: req }),
    ),
  );
}

test("job: an exec sends execTransaction to the Safe and records a redeem for the Safe", async () => {
  const { deps, sent, recorded, txHash } = fakeDeps(fakeEnv());
  const req = await execReq(redeemTx());
  const result = await makeSafeKind(deps).handleRelayJob(await execPayload(req), jobCtx);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.kind, "safe");
  assert.equal(sent[0]!.subject, OWNER);
  assert.equal(sent[0]!.request.to, SAFE);
  assert.equal(sent[0]!.request.data, encodeExecTransaction(req.tx, req.signature));
  assert.equal(sent[0]!.maxGas, 1_500_000n);
  assert.equal(sent[0]!.jobId, "job-x");
  const decoded = decodeFunctionData({ abi: SafeAbi, data: sent[0]!.request.data });
  assert.equal(decoded.functionName, "execTransaction");
  assert.deepEqual(recorded, [{ slug: "won-market", address: SAFE, txHash }]);
  assert.equal(result.txHash, txHash);
  assert.equal(result.recorded, true);
  assert.equal(result.safe, SAFE);
});

test("job: a stale exec (the nonce moved since the route) fails at once; a reverted one is a refusal", async () => {
  const stale = fakeDeps(fakeEnv({ nonce: SAFE_NONCE + 1n }));
  await rejects(makeSafeKind(stale.deps).handleRelayJob(await execPayload(await execReq(redeemTx())), jobCtx), /nonce must be 8/);
  assert.equal(stale.sent.length, 0);
  const reverted = fakeDeps(fakeEnv(), {
    send: async () => ({ txHash: `0x${"22".repeat(32)}`, status: "reverted", gasUsed: 1n, resumed: false }),
  });
  await rejects(makeSafeKind(reverted.deps).handleRelayJob(await execPayload(await execReq(withdrawTx(), { purpose: "withdraw" })), jobCtx), /reverted/);
});

test("job: a resumed exec (tx already broadcast) skips the stale nonce check and only waits", async () => {
  const prior = `0x${"33".repeat(32)}` as Hex;
  const resumed = fakeDeps(fakeEnv({ nonce: SAFE_NONCE + 1n }), {
    priorTxHash: async () => prior,
    send: async () => ({ txHash: prior, status: "success", gasUsed: 9n, resumed: true }),
  });
  const r = await makeSafeKind(resumed.deps).handleRelayJob(await execPayload(await execReq(withdrawTx(), { purpose: "withdraw" })), jobCtx);
  assert.equal(r.txHash, prior);
  assert.equal(r.resumed, true);
});

test("job: a payload whose subject isn't the signer is refused", async () => {
  const { deps, sent } = fakeDeps(fakeEnv());
  const p = { ...(await execPayload(await execReq(redeemTx()))), subject: STRANGER };
  await rejects(makeSafeKind(deps).handleRelayJob(p, jobCtx), /doesn't match/);
  assert.equal(sent.length, 0);
});

test("job: create sends F.createProxy(0, 0, 0, sig) and checks the Safe got code", async () => {
  const env = fakeEnv();
  env.state.code.delete(SAFE.toLowerCase());
  const { deps, sent } = fakeDeps(env, {
    send: async (args) => {
      sent.push(args);
      env.state.code.set(SAFE.toLowerCase(), "0x6080"); // the deploy landed
      return { txHash: `0x${"44".repeat(32)}`, status: "success", gasUsed: 300_000n, resumed: false };
    },
  });
  const signature = await signCreate();
  const payload = JSON.parse(
    JSON.stringify(toJsonSafe({ kind: "safe", action: "create", subject: OWNER, address: SAFE, purpose: "create", body: { owner: OWNER, signature } })),
  ) as RelayPayload;
  const r = await makeSafeKind(deps).handleRelayJob(payload, jobCtx);
  assert.equal(r.safe, SAFE);
  assert.equal(sent[0]!.request.to, FACTORY);
  const d = decodeFunctionData({ abi: VerexSafeFactoryAbi, data: sent[0]!.request.data });
  assert.equal(d.functionName, "createProxy");
  const [token, payment, receiver, vrs] = d.args as [Address, bigint, Address, { v: number; r: Hex; s: Hex }];
  assert.equal(token, zeroAddress);
  assert.equal(payment, 0n);
  assert.equal(receiver, zeroAddress);
  assert.equal(`${vrs.r}${vrs.s.slice(2)}${vrs.v.toString(16)}`, signature.toLowerCase());

  // a second create for the same owner, queued before the first ran, fails cleanly
  await rejects(makeSafeKind(deps).handleRelayJob(payload, jobCtx), /already exists/);
});

test("job: an unknown action is refused", async () => {
  const { deps } = fakeDeps(fakeEnv());
  await rejects(
    makeSafeKind(deps).handleRelayJob({ kind: "safe", action: "drain", subject: OWNER, address: SAFE, body: {} }, jobCtx),
    /no action "drain"/,
  );
});

test("POST /relayer/safe/create prechecks with onboard; /exec does not, and its job is no onboarding", async () => {
  const env = fakeEnv();
  env.state.code.delete(SAFE.toLowerCase());
  const seen: { subject: Address; opts?: { onboard?: boolean } }[] = [];
  const { deps, enqueued } = fakeDeps(env, {
    precheck: async (subject, opts) => {
      seen.push({ subject, opts });
    },
  });
  const kind = makeSafeKind(deps);
  assert.equal((await postJson(kind, "/relayer/safe/create", { owner: OWNER, signature: await signCreate() })).status, 200);
  assert.deepEqual([...seen], [{ subject: OWNER, opts: { onboard: true } }]);
  // The onboarding cap at the route: 429 and nothing queued.
  const capped = fakeDeps(env, {
    precheck: async (_s, opts) => {
      if (opts?.onboard) throw new RelayError("rateLimited", "the relayer sets up at most 20 new accounts per hour, for all owners together — try again later");
    },
  });
  const r = await postJson(makeSafeKind(capped.deps), "/relayer/safe/create", { owner: OWNER, signature: await signCreate() });
  assert.equal(r.status, 429);
  assert.equal(capped.enqueued.length, 0);
  // exec: no onboard, before or in the job.
  const execd = fakeDeps(fakeEnv(), {
    precheck: async (subject, opts) => {
      seen.push({ subject, opts });
    },
  });
  assert.equal((await postJson(makeSafeKind(execd.deps), "/relayer/safe/exec", await execReq(redeemTx()))).status, 200);
  assert.equal(seen[1]!.opts?.onboard, undefined);
  assert.equal(execd.enqueued[0]!.onboard, undefined);
  assert.equal(enqueued.length, 1);
});
