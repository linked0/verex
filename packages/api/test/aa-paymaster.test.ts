// The 4337 paymaster and bundler proxy (src/aa-paymaster.ts, src/aa-bundler.ts,
// src/relayer/kind-aa.ts; spec dec-02 §2.5, §3 WP13, §8 items 6 and 27).
//
// Offline: every database, chain and key edge is a fake (AaDeps). Keys are
// fresh throwaway keys; VEREX_PAYMASTER_SIGNER_KEY is never read.
//
// The last test is an in-memory proof on the fork: a signature made by
// pmGetPaymasterData validates in the deployed VerexPaymaster P, through an
// EntryPoint.handleOps eth_call in which P's code is overridden so that its
// immutable verifyingSigner is a throwaway key. eth_call only: nothing is
// sent and no state changes. It runs only with AA_FORK_RPC set:
//   AA_FORK_RPC=http://127.0.0.1:8545 pnpm --filter @verex/api test
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import {
  concat,
  createPublicClient,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  getAddress,
  http,
  maxUint256,
  numberToHex,
  pad,
  parseAbi,
  parseGwei,
  recoverMessageAddress,
  size,
  slice,
  toFunctionSelector,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { entryPoint07Abi, toPackedUserOperation } from "viem/account-abstraction";
import { SIGNABLE_USER_OP_TYPED_DATA, encodeCallsForCaller } from "@metamask/smart-accounts-kit/utils";
import { CTFExchangeAbi, ENTRY_POINT_07, SIMPLE_FACTORY } from "@verex/sdk";

import { hybridAddressFor } from "../src/aa-account";
import {
  AaRpcError,
  DUMMY_PAYMASTER_SIGNATURE,
  MIN_OP_CALL_GAS,
  MIN_OP_VERIFICATION_GAS,
  PM_FEE_FLOOR_DIV,
  PM_ONBOARD_WINDOW_MS,
  PM_OUTSTANDING_MAX_ROWS,
  MAX_OP_CALL_GAS,
  MAX_OP_PRE_VERIFICATION_GAS,
  MAX_OP_VERIFICATION_GAS,
  MAX_PM_POSTOP_GAS,
  MODE_BATCH_DEFAULT,
  MODE_SINGLE_DEFAULT,
  PAYMASTER_ABI,
  PAYMASTER_VALIDITY_SEC,
  PM_FEE_CAP_HEADROOM_WEI,
  PM_FEE_CAP_MULTIPLIER,
  PM_OUTSTANDING_DIV,
  PM_OUTSTANDING_PER_OWNER,
  PM_OUTSTANDING_WINDOW_MS,
  PM_VERIFICATION_GAS,
  assertSponsoredGas,
  decodeHybridCalls,
  decodePaymasterData,
  handleJsonRpc,
  hybridFactoryData,
  paymasterAndDataPrefix,
  paymasterFeeCap,
  paymasterHashLocal,
  paymasterRpc,
  parseRpcUserOp,
  pmGetPaymasterData,
  pmGetPaymasterStubData,
  pmPostOpGas,
  rpcErrorOf,
  settleExpiredCharges,
  signerFromEnv,
  toViemUserOp,
  windowNowSec,
  userOpHashOf,
  type AaChain,
  type AaDeps,
  type NodeFees,
  type PaymasterSigner,
  type SponsorLedger,
} from "../src/aa-paymaster";
import {
  BUNDLER_METHODS,
  SELF_RELAY_GAS,
  aaMode,
  bundlerRpc,
  bundlerUrl,
  handleOpsCalldata,
  pickRelayJob,
  userOpOutcome,
  type BundlerDeps,
  type RelayJobRow,
} from "../src/aa-bundler";
import { handleRelayJob as handleAaRelayJob, registerAaRoutes, type AaJobIo } from "../src/relayer/kind-aa";
import {
  BIGINT_MAX,
  KIND_BUDGET_PCT,
  MAX_GAS_HANDLE_OPS,
  RelayError,
  assertBudget,
  budgetLeft,
  checkRate,
  kindBudgetCap,
  spendTotals,
} from "../src/relayer/policy";
import type { RelayPayload, RelaySendArgs } from "../src/relayer/send";

// ── Fixtures ────────────────────────────────────────────────────────────────

const CHAIN_ID = 11155111;
const JUSD: Address = "0x9aAE996165b442F77405381fD520F5f5875a79eC";
const CTF: Address = "0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc";
const A: Address = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6";
const B: Address = "0xADdFC5A8e081398bC233f26A6616fa98B21F3F38";
const P: Address = "0x5ad90F725C84915D1406a8fe2DDc91622D27f466";
const OPERATOR: Address = "0xABDB93C5642f3342D5195fcf8c1A735e32266d8B";
const STRANGER: Address = "0x000000000000000000000000000000000000dEaD";
const RESOLVED_CID: Hex = "0x1111111111111111111111111111111111111111111111111111111111111111";
const OPEN_CID: Hex = "0x2222222222222222222222222222222222222222222222222222222222222222";

const ownerAccount = privateKeyToAccount(generatePrivateKey());
const OWNER = ownerAccount.address;
const pmAccount = privateKeyToAccount(generatePrivateKey());

const CHAIN: AaChain = { chainId: CHAIN_ID, jusd: JUSD, ctf: CTF, exchange1271: B, paymaster: P, operator: OPERATOR };
const NOW = 1_800_000_000_000;
/// What viem's estimateFeesPerGas says on the fork: base fee 7 wei × 1.2 + a
/// 1 gwei tip. The paymaster's fee cap is then 5 × this + 1 gwei ≈ 6 gwei.
const NODE_FEES: NodeFees = { maxFeePerGas: parseGwei("1") + 8n, maxPriorityFeePerGas: parseGwei("1") };
const FEE_CAP = NODE_FEES.maxFeePerGas * 5n + parseGwei("1");

const erc20 = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);
const ctfAbi = parseAbi([
  "function setApprovalForAll(address operator, bool approved)",
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
]);
const hybridAbi = parseAbi([
  "function execute(bytes32 mode, bytes executionCalldata)",
  "function upgradeToAndCall(address newImplementation, bytes data)",
]);

type Call = { to: Address; data: Hex; value?: bigint };
const approveB: Call = { to: JUSD, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [B, maxUint256] }) };
const ctfApproveB: Call = { to: CTF, data: encodeFunctionData({ abi: ctfAbi, functionName: "setApprovalForAll", args: [B, true] }) };
const redeem = (cid: Hex): Call => ({
  to: CTF,
  data: encodeFunctionData({ abi: ctfAbi, functionName: "redeemPositions", args: [JUSD, zeroHash, cid, [1n, 2n]] }),
});
const transferTo = (to: Address, amount = 5_000_000n): Call => ({
  to: JUSD,
  data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [to, amount] }),
});

let SENDER: Address;
let FACTORY_DATA: Hex;
const ready = (async () => {
  SENDER = await hybridAddressFor(OWNER);
  FACTORY_DATA = await hybridFactoryData(OWNER);
})();

/// An RPC-form v0.7 UserOperation, as viem's paymaster client sends it.
async function rpcOp(opts: {
  calls?: Call[];
  callData?: Hex;
  deploy?: boolean;
  sender?: Address;
  factory?: Address;
  factoryData?: Hex;
  gas?: Partial<Record<"callGasLimit" | "verificationGasLimit" | "preVerificationGas" | "maxFeePerGas" | "maxPriorityFeePerGas", bigint>>;
  paymaster?: { paymasterData: Hex; paymasterVerificationGasLimit?: bigint; paymasterPostOpGasLimit?: bigint };
  signature?: Hex;
}): Promise<Record<string, string>> {
  await ready;
  const sender = opts.sender ?? SENDER;
  const callData = opts.callData ?? (await encodeCallsForCaller(sender, opts.calls ?? [approveB, ctfApproveB]));
  const g = {
    callGasLimit: 200_000n,
    verificationGasLimit: 600_000n,
    preVerificationGas: 60_000n,
    maxFeePerGas: parseGwei("2"),
    maxPriorityFeePerGas: parseGwei("1"),
    ...opts.gas,
  };
  const op: Record<string, string> = {
    sender,
    nonce: "0x0",
    callData,
    callGasLimit: numberToHex(g.callGasLimit),
    verificationGasLimit: numberToHex(g.verificationGasLimit),
    preVerificationGas: numberToHex(g.preVerificationGas),
    maxFeePerGas: numberToHex(g.maxFeePerGas),
    maxPriorityFeePerGas: numberToHex(g.maxPriorityFeePerGas),
    signature: opts.signature ?? "0x",
  };
  if (opts.deploy ?? true) {
    op.factory = opts.factory ?? SIMPLE_FACTORY;
    op.factoryData = opts.factoryData ?? FACTORY_DATA;
  }
  if (opts.paymaster) {
    op.paymaster = P;
    op.paymasterData = opts.paymaster.paymasterData;
    op.paymasterVerificationGasLimit = numberToHex(opts.paymaster.paymasterVerificationGasLimit ?? PM_VERIFICATION_GAS);
    op.paymasterPostOpGasLimit = numberToHex(opts.paymaster.paymasterPostOpGasLimit ?? 0n);
  }
  return op;
}

const pmParams = (op: unknown, context: unknown = { owner: OWNER }) => [op, ENTRY_POINT_07, numberToHex(CHAIN_ID), context];

type Row = {
  id: string;
  kind: string;
  subject: string;
  status: string;
  maxCostWei: bigint | null;
  gasCostWei: bigint | null;
  gasUsed: bigint | null;
  userOpHash: string | null;
  createdAt: Date;
  /// What this ledger "process" remembers about its own charges (the Prisma
  /// ledger keeps them in memory). Seeds have none, like rows from before a restart.
  validUntil?: number;
  signedAtBlock?: bigint | null;
  /// The charge was for a deploy op (the onboarding cap).
  deploys?: boolean;
};

const DAY = 24 * 3_600_000;

/// The Prisma ledger's semantics over an array (aa-paymaster.ts prismaLedger).
/// `clock` is the ledger's "now" (default NOW).
function memLedger(seed: Partial<Row>[] = [], clock: () => number = () => NOW) {
  let n = 0;
  const rows: Row[] = seed.map((r) => ({
    id: `seed${n++}`,
    kind: "4337",
    subject: OWNER,
    status: "SIGNED",
    maxCostWei: 0n,
    gasCostWei: null,
    gasUsed: null,
    userOpHash: null,
    createdAt: new Date(NOW - 1_000),
    ...r,
  }));
  const known = (r: Row) => r.signedAtBlock !== undefined && r.signedAtBlock !== null;
  const reads = { spentSince: 0, subjectSpendsMs: [] as number[] };
  const ledger: SponsorLedger = {
    async spentSince(ms) {
      reads.spentSince++;
      return spendTotals(rows.filter((r) => r.createdAt.getTime() > clock() - ms), clock());
    },
    async subjectSpends(subject, ms) {
      reads.subjectSpendsMs.push(ms);
      return rows.filter((r) => r.createdAt.getTime() > clock() - ms && r.subject.toLowerCase() === subject.toLowerCase());
    },
    async deploysSince(ms) {
      return rows.filter((r) => r.deploys && r.createdAt.getTime() > clock() - ms).length;
    },
    async queuedRelays() {
      return 0;
    },
    async outstanding(subject, windowMs) {
      const t = clock();
      const signed = rows.filter((r) => r.kind === "4337" && r.status === "SIGNED" && r.createdAt.getTime() > t - DAY);
      const inWindow = (r: Row) => r.createdAt.getTime() > t - windowMs;
      const counted = signed.filter((r) => inWindow(r) || known(r));
      return {
        wei: counted.reduce((s, r) => s + (r.maxCostWei ?? 0n), 0n),
        rows: counted.length,
        ofSubject: signed.filter((r) => inWindow(r) && r.subject.toLowerCase() === subject.toLowerCase()).length,
      };
    },
    async charge({ subject, maxCostWei, validUntil, signedAtBlock, deploys }) {
      const id = `r${n++}`;
      rows.push({ id, kind: "4337", subject, status: "SIGNED", maxCostWei, gasCostWei: null, gasUsed: null, userOpHash: null, createdAt: new Date(clock()), validUntil, signedAtBlock, deploys });
      return id;
    },
    async expiredSigned(chainNowSec, limit) {
      return rows
        .filter((r) => r.kind === "4337" && r.status === "SIGNED" && known(r) && r.validUntil! < chainNowSec && r.createdAt.getTime() > clock() - DAY)
        .sort((a, b) => ((a.maxCostWei ?? 0n) === (b.maxCostWei ?? 0n) ? 0 : (a.maxCostWei ?? 0n) > (b.maxCostWei ?? 0n) ? -1 : 1))
        .slice(0, limit)
        .map((r) => ({ id: r.id, userOpHash: r.userOpHash as Hex | null, signedAtBlock: r.signedAtBlock! }));
    },
    async attachUserOpHash(id, h) {
      if (rows.some((r) => r.userOpHash === h.toLowerCase())) return "duplicate";
      rows.find((r) => r.id === id)!.userOpHash = h.toLowerCase();
      return "ok";
    },
    async release(id) {
      const i = rows.findIndex((r) => r.id === id && r.status === "SIGNED");
      if (i >= 0) rows.splice(i, 1);
    },
    async findByUserOpHash(h) {
      const r = rows.find((x) => x.userOpHash === h.toLowerCase());
      return r ? { subject: r.subject, status: r.status } : null;
    },
    async reconcile(h, a) {
      for (const r of rows) {
        if (r.userOpHash === h.toLowerCase()) {
          r.status = "MINED";
          r.gasCostWei = a.gasCostWei;
          r.gasUsed = a.gasUsed;
        }
      }
    },
  };
  return { rows, ledger, reads };
}

function fakeSigner(account = pmAccount) {
  const calls: Hex[] = [];
  const signer: PaymasterSigner = {
    address: account.address,
    signHash: async (hash) => {
      calls.push(hash);
      return account.signMessage({ message: { raw: hash } });
    },
  };
  return { signer, calls };
}

function fakeDeps(over: Partial<AaDeps> & { code?: Record<string, Hex>; resolved?: string[]; seed?: Partial<Row>[]; clock?: () => number } = {}) {
  const { rows, ledger, reads } = memLedger(over.seed, over.clock);
  const { signer, calls: signCalls } = fakeSigner();
  const hashCalls: unknown[] = [];
  let loads = 0;
  const deps: AaDeps = {
    now: () => NOW,
    chain: async () => CHAIN,
    getCode: async (a) => over.code?.[a.toLowerCase()] ?? "0x",
    resolvedConditionIds: async (ids) => ids.filter((id) => (over.resolved ?? [RESOLVED_CID]).some((r) => r.toLowerCase() === id.toLowerCase())),
    getHash: async (pm, op, vu, va) => {
      hashCalls.push({ pm, op, vu, va });
      return paymasterHashLocal(op, CHAIN_ID, pm, vu, va);
    },
    verifyingSigner: async () => pmAccount.address,
    feesPerGas: async () => NODE_FEES,
    loadSigner: () => {
      loads++;
      return signer;
    },
    limits: () => ({ ratePerMin: 6, subjectDaily: 30, dailyGasWei: 10n ** 18n, onboardPerHour: 20, pmPostOpGas: 0n }),
    ledger,
    ...over,
  };
  return { deps, rows, reads, signCalls, hashCalls, loads: () => loads };
}

async function rejectsWith(p: Promise<unknown>, code: RelayError["code"], re: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof RelayError, `expected RelayError, got ${String(e)}`);
    assert.equal(e.code, code);
    assert.match(e.message, re);
    return true;
  });
}

// ── Constants and layout ────────────────────────────────────────────────────

test("the stub's dummy signature is a well-formed 65-byte signature that recovers to a non-zero address", async () => {
  assert.equal(size(DUMMY_PAYMASTER_SIGNATURE), 65);
  const s = BigInt(slice(DUMMY_PAYMASTER_SIGNATURE, 32, 64));
  const halfN = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
  assert.ok(s <= halfN, "s is in the lower half (OZ5 ECDSA would revert otherwise: AA33)");
  const who = await recoverMessageAddress({ message: { raw: zeroHash }, signature: DUMMY_PAYMASTER_SIGNATURE });
  assert.notEqual(who, zeroAddress);
});

test("P.getHash selector and paymasterAndData layout match WP2's handoff", () => {
  const getHash = PAYMASTER_ABI.find((f) => f.type === "function" && f.name === "getHash")!;
  assert.equal(toFunctionSelector(getHash), "0x5829c5f5");
  const prefix = paymasterAndDataPrefix(P, 100_000n, 7n);
  assert.equal(size(prefix), 52);
  assert.equal(BigInt(slice(prefix, 20, 36)), 100_000n);
  assert.equal(BigInt(slice(prefix, 36, 52)), 7n);
});

test("VEREX_PM_POSTOP_GAS: default 0, digits up to 200000, anything else falls back", () => {
  assert.equal(pmPostOpGas({}), 0n);
  assert.equal(pmPostOpGas({ VEREX_PM_POSTOP_GAS: "1" }), 1n);
  assert.equal(pmPostOpGas({ VEREX_PM_POSTOP_GAS: "999999" }), 0n);
  assert.equal(pmPostOpGas({ VEREX_PM_POSTOP_GAS: "-1" }), 0n);
});

test("signerFromEnv refuses a missing or malformed key without echoing it", () => {
  assert.throws(() => signerFromEnv({}), (e: unknown) => e instanceof RelayError && e.code === "disabled" && /unset/.test(e.message));
  const bad = "0x" + "ab".repeat(31);
  assert.throws(
    () => signerFromEnv({ VEREX_PAYMASTER_SIGNER_KEY: bad }),
    (e: unknown) => e instanceof RelayError && !e.message.includes(bad.slice(2)),
  );
  const throwaway = generatePrivateKey();
  assert.equal(signerFromEnv({ VEREX_PAYMASTER_SIGNER_KEY: throwaway }).address, privateKeyToAccount(throwaway).address);
});

test("decodeHybridCalls: the kit's single and batch forms, ERC-7579 single, and nothing else", async () => {
  await ready;
  const single = await encodeCallsForCaller(SENDER, [approveB]);
  const d1 = decodeHybridCalls(single);
  assert.ok(d1.ok && d1.calls.length === 1 && d1.calls[0]!.to === JUSD && d1.calls[0]!.data === approveB.data);

  const batch = await encodeCallsForCaller(SENDER, [approveB, ctfApproveB]);
  assert.equal(batch.slice(0, 10), "0xe9ae5c53");
  const d2 = decodeHybridCalls(batch);
  assert.ok(d2.ok && d2.calls.length === 2 && d2.calls[1]!.to === CTF);

  const packed = encodeFunctionData({
    abi: hybridAbi,
    functionName: "execute",
    args: [MODE_SINGLE_DEFAULT, concat([JUSD, pad(numberToHex(0n), { size: 32 }), approveB.data])],
  });
  const d3 = decodeHybridCalls(packed);
  assert.ok(d3.ok && d3.calls[0]!.data === approveB.data);

  const tryMode = encodeFunctionData({ abi: hybridAbi, functionName: "execute", args: [("0x0101" + "00".repeat(30)) as Hex, "0x"] });
  assert.match((decodeHybridCalls(tryMode) as { reason: string }).reason, /mode/);
  assert.match((decodeHybridCalls(concat([batch, "0x00"])) as { reason: string }).reason, /canonical/);
  const upgrade = encodeFunctionData({ abi: hybridAbi, functionName: "upgradeToAndCall", args: [STRANGER, "0x"] });
  assert.match((decodeHybridCalls(upgrade) as { reason: string }).reason, /not a Hybrid execute/);
  assert.equal(MODE_BATCH_DEFAULT.slice(0, 4), "0x01");
});

// ── pm_getPaymasterStubData ─────────────────────────────────────────────────

test("stub: dummy signature, P and fixed gas, never loads the signing key, charges nothing", async () => {
  const f = fakeDeps();
  const r = await pmGetPaymasterStubData(pmParams(await rpcOp({})), f.deps);
  assert.equal(r.paymaster, P);
  assert.equal(BigInt(r.paymasterVerificationGasLimit), PM_VERIFICATION_GAS);
  assert.equal(BigInt(r.paymasterPostOpGasLimit), 0n);
  assert.equal(r.isFinal, false);
  const pd = decodePaymasterData(r.paymasterData)!;
  assert.equal(pd.signature, DUMMY_PAYMASTER_SIGNATURE, "the stub carries the constant dummy, not a signature");
  assert.equal(pd.validUntil, NOW / 1000 + PAYMASTER_VALIDITY_SEC);
  assert.equal(pd.validAfter, 0);
  assert.equal(f.loads(), 0, "VEREX_PAYMASTER_SIGNER_KEY was never loaded");
  assert.equal(f.signCalls.length, 0);
  assert.equal(f.rows.length, 0, "nothing charged");
  // The dummy is not the signer's signature over this op's hash.
  const op = parseRpcUserOp(await rpcOp({}));
  const packed = toPackedUserOperation(toViemUserOp({ ...op, paymaster: P, paymasterVerificationGasLimit: PM_VERIFICATION_GAS, paymasterPostOpGasLimit: 0n, paymasterData: "0x" }));
  const h = paymasterHashLocal(packed, CHAIN_ID, P, pd.validUntil, 0);
  assert.notEqual(await recoverMessageAddress({ message: { raw: h }, signature: pd.signature }), pmAccount.address);
});

test("stub: the stub path cannot reach the key even when loading it would throw", async () => {
  const f = fakeDeps({
    loadSigner: () => {
      throw new Error("the stub must never load VEREX_PAYMASTER_SIGNER_KEY");
    },
  });
  const r = await pmGetPaymasterStubData(pmParams(await rpcOp({})), f.deps);
  assert.ok(r.paymasterData.endsWith(DUMMY_PAYMASTER_SIGNATURE.slice(2)));
});

test("stub: the allowlist runs too (a wrong sender is refused before the owner signs anything)", async () => {
  const f = fakeDeps();
  const other = await hybridAddressFor(privateKeyToAccount(generatePrivateKey()).address);
  await rejectsWith(pmGetPaymasterStubData(pmParams(await rpcOp({ sender: other, deploy: false })), f.deps), "rejected", /is not .*Hybrid account/);
});

// ── pm_getPaymasterData: the happy path ─────────────────────────────────────

test("data: signs the setup op; the signature is P's EIP-191 check over P.getHash; charged once at maxCost", async () => {
  const f = fakeDeps();
  const op = await rpcOp({});
  const r = await pmGetPaymasterData(pmParams(op), f.deps);
  assert.equal(r.paymaster, P);
  assert.equal(size(r.paymasterData), 64 + 65);
  const pd = decodePaymasterData(r.paymasterData)!;
  assert.equal(pd.validUntil, NOW / 1000 + 300);
  assert.equal(pd.validAfter, 0);

  // The hash it asked P for is the hash of the op with these gas fields.
  assert.equal(f.hashCalls.length, 1);
  const parsed = parseRpcUserOp(op);
  const packed = toPackedUserOperation(
    toViemUserOp({ ...parsed, paymaster: P, paymasterVerificationGasLimit: PM_VERIFICATION_GAS, paymasterPostOpGasLimit: 0n, paymasterData: "0x" }),
  );
  const h = paymasterHashLocal(packed, CHAIN_ID, P, pd.validUntil, 0);
  assert.equal(await recoverMessageAddress({ message: { raw: h }, signature: pd.signature }), pmAccount.address);

  // One SIGNED row: subject = owner, maxCost = total gas × maxFeePerGas, the final userOpHash.
  assert.equal(f.rows.length, 1);
  const row = f.rows[0]!;
  assert.equal(row.status, "SIGNED");
  assert.equal(row.subject, OWNER);
  const total = 200_000n + 600_000n + 60_000n + PM_VERIFICATION_GAS + 0n;
  assert.equal(row.maxCostWei, total * parseGwei("2"));
  const full = parseRpcUserOp({ ...op, paymaster: P, paymasterData: r.paymasterData, paymasterVerificationGasLimit: r.paymasterVerificationGasLimit, paymasterPostOpGasLimit: r.paymasterPostOpGasLimit });
  assert.equal(row.userOpHash, userOpHashOf(full, CHAIN_ID));
  assert.equal(r.userOpHash, row.userOpHash);
});

test("data: withdraw to the owner, B.cancelOrder/incrementNonce and a resolved redeem are sponsored on a deployed account", async () => {
  await ready;
  const deployed = { [SENDER.toLowerCase()]: "0x60806040" as Hex };
  const order = {
    salt: 1n,
    maker: SENDER,
    signer: SENDER,
    taker: zeroAddress,
    tokenId: 5n,
    makerAmount: 1n,
    takerAmount: 1n,
    expiration: 0n,
    nonce: 0n,
    feeRateBps: 0n,
    side: 0,
    signatureType: 3,
    signature: "0x" as Hex,
  };
  const cancel: Call = { to: B, data: encodeFunctionData({ abi: CTFExchangeAbi, functionName: "cancelOrder", args: [order] }) };
  const bump: Call = { to: B, data: encodeFunctionData({ abi: CTFExchangeAbi, functionName: "incrementNonce" }) };
  for (const calls of [[transferTo(OWNER)], [cancel], [bump], [redeem(RESOLVED_CID)], [redeem(RESOLVED_CID), transferTo(OWNER)]]) {
    const f = fakeDeps({ code: deployed });
    const r = await pmGetPaymasterData(pmParams(await rpcOp({ calls, deploy: false })), f.deps);
    assert.equal(size(r.paymasterData), 129);
    assert.equal(f.rows.length, 1);
  }
});

// ── pm_getPaymasterData: refusals (nothing charged, nothing signed) ─────────

async function refused(f: ReturnType<typeof fakeDeps>, op: unknown, code: RelayError["code"], re: RegExp, context?: unknown) {
  await rejectsWith(pmGetPaymasterData(pmParams(op, context), f.deps), code, re);
  assert.equal(f.signCalls.length, 0, "nothing signed");
  assert.equal(f.rows.filter((r) => r.id.startsWith("r")).length, 0, "nothing charged");
}

test("refused: a wrong sender (another owner's account, or no owner in the context)", async () => {
  const other = privateKeyToAccount(generatePrivateKey()).address;
  const f = fakeDeps();
  await refused(f, await rpcOp({}), "rejected", /is not .*Hybrid account/, { owner: other });
  await refused(f, await rpcOp({}), "rejected", /context\.owner/, {});
  await refused(f, await rpcOp({}), "rejected", /context\.owner/, null);
  await refused(f, await rpcOp({}), "rejected", /operator/, { owner: OPERATOR });
});

test("refused: a disallowed call", async () => {
  await ready;
  const deployed = { [SENDER.toLowerCase()]: "0x60806040" as Hex };
  const cases: [string, Call[], RegExp][] = [
    ["approve to a stranger", [{ to: JUSD, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [STRANGER, maxUint256] }) }], /only to the active exchange/],
    ["approve to exchange A", [{ to: JUSD, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [A, maxUint256] }) }], /only to the active exchange/],
    ["approve not max", [{ to: JUSD, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [B, 10n] }) }], /max amount/],
    ["setApprovalForAll false", [{ to: CTF, data: encodeFunctionData({ abi: ctfAbi, functionName: "setApprovalForAll", args: [B, false] }) }], /must approve/],
    ["setApprovalForAll for a stranger", [{ to: CTF, data: encodeFunctionData({ abi: ctfAbi, functionName: "setApprovalForAll", args: [STRANGER, true] }) }], /only for the active exchange/],
    ["an unknown target", [{ to: STRANGER, data: "0x12345678" }], /neither jUSD nor the CTF/],
    ["ETH value", [{ ...approveB, value: 1n }], /ETH/],
    ["an unknown selector on B", [{ to: B, data: "0xffffffff" }], /cancelOrder and incrementNonce/],
    ["registerToken on B", [{ to: B, data: encodeFunctionData({ abi: CTFExchangeAbi, functionName: "registerToken", args: [1n, 2n, zeroHash] }) }], /not registerToken/],
    ["one bad call in a batch", [approveB, { to: STRANGER, data: "0x" }], /call 1:/],
  ];
  for (const [label, calls, re] of cases) {
    const f = fakeDeps({ code: deployed });
    await refused(f, await rpcOp({ calls, deploy: false }), "rejected", re).catch((e) => {
      throw new Error(`${label}: ${(e as Error).message}`);
    });
  }
  // A call straight into the account (upgradeToAndCall) and a Try-mode execute.
  const f = fakeDeps({ code: deployed });
  await refused(f, await rpcOp({ callData: encodeFunctionData({ abi: hybridAbi, functionName: "upgradeToAndCall", args: [STRANGER, "0x"] }), deploy: false }), "rejected", /not a Hybrid execute/);
  await refused(f, await rpcOp({ callData: encodeFunctionData({ abi: hybridAbi, functionName: "execute", args: [("0x0001" + "00".repeat(30)) as Hex, "0x"] }), deploy: false }), "rejected", /mode/);
  // cancelOrder of someone else's order.
  const theirs = encodeFunctionData({
    abi: CTFExchangeAbi,
    functionName: "cancelOrder",
    args: [{ salt: 1n, maker: STRANGER, signer: STRANGER, taker: zeroAddress, tokenId: 1n, makerAmount: 1n, takerAmount: 1n, expiration: 0n, nonce: 0n, feeRateBps: 0n, side: 0, signatureType: 0, signature: "0x" }],
  });
  await refused(f, await rpcOp({ calls: [{ to: B, data: theirs }], deploy: false }), "rejected", /own order/);
});

test("refused: a jUSD transfer to anyone but the owner", async () => {
  await ready;
  const f = fakeDeps({ code: { [SENDER.toLowerCase()]: "0x6080" } });
  await refused(f, await rpcOp({ calls: [transferTo(STRANGER)], deploy: false }), "rejected", /only back to the owner/);
  await refused(f, await rpcOp({ calls: [transferTo(SENDER)], deploy: false }), "rejected", /only back to the owner/);
  await refused(f, await rpcOp({ calls: [transferTo(OWNER, 0n)], deploy: false }), "rejected", /positive/);
});

test("refused: redeemPositions for a condition that is not RESOLVED", async () => {
  await ready;
  const f = fakeDeps({ code: { [SENDER.toLowerCase()]: "0x6080" }, resolved: [RESOLVED_CID] });
  await refused(f, await rpcOp({ calls: [redeem(OPEN_CID)], deploy: false }), "rejected", /not a resolved market's condition/);
  const bad = encodeFunctionData({ abi: ctfAbi, functionName: "redeemPositions", args: [JUSD, zeroHash, RESOLVED_CID, [1n]] });
  await refused(f, await rpcOp({ calls: [{ to: CTF, data: bad }], deploy: false }), "rejected", /indexSets/);
});

test("refused: maxCost over the remaining budget, or over BIGINT_MAX, or gas over the 3M cap", async () => {
  // 1 ETH daily, 0.9999… already charged in the last 24 h.
  const f = fakeDeps({ seed: [{ subject: STRANGER, maxCostWei: 10n ** 18n - 1_000n, createdAt: new Date(NOW - 3_600_000) }] });
  await refused(f, await rpcOp({}), "budgetExhausted", /budget has 1000 wei left/);

  const g = fakeDeps();
  // BIGINT_MAX is reachable only behind an absurd node fee (the fee cap stops it first otherwise).
  const absurdNode = fakeDeps({ feesPerGas: async () => ({ maxFeePerGas: BIGINT_MAX / 100n, maxPriorityFeePerGas: 1n }) });
  await refused(absurdNode, await rpcOp({ gas: { maxFeePerGas: BIGINT_MAX / 100n, maxPriorityFeePerGas: 1n } }), "rejected", /beyond what the relayer records/);
  await refused(g, await rpcOp({ gas: { maxFeePerGas: BIGINT_MAX, maxPriorityFeePerGas: 1n } }), "rejected", /maxFeePerGas \d+ wei is above the paymaster's cap/);
  await refused(g, await rpcOp({ gas: { callGasLimit: 3_000_000n } }), "rejected", /userOp\.callGasLimit 3000000 is above the cap for a sponsored op \(1000000\)/);
  // Every field at its own cap, plus the largest postOp gas: the sum is over 3M.
  const fat = fakeDeps({ limits: () => ({ ratePerMin: 6, subjectDaily: 30, dailyGasWei: 10n ** 18n, onboardPerHour: 20, pmPostOpGas: MAX_PM_POSTOP_GAS }) });
  await refused(
    fat,
    await rpcOp({ gas: { callGasLimit: MAX_OP_CALL_GAS, verificationGasLimit: MAX_OP_VERIFICATION_GAS, preVerificationGas: MAX_OP_PRE_VERIFICATION_GAS } }),
    "rejected",
    /gas limits add up to 3100000; the cap for a sponsored op is 3000000/,
  );
  await refused(g, await rpcOp({ gas: { maxPriorityFeePerGas: parseGwei("3") } }), "rejected", /exceeds maxFeePerGas/);
  const noGas = await rpcOp({});
  delete noGas.callGasLimit;
  await refused(g, noGas, "rejected", /callGasLimit must be set/);
});

test("fee cap: the node's maxFeePerGas × 5 + 1 gwei, exported as constants", () => {
  assert.equal(PM_FEE_CAP_MULTIPLIER, 5n);
  assert.equal(PM_FEE_CAP_HEADROOM_WEI, parseGwei("1"));
  assert.equal(paymasterFeeCap(NODE_FEES), FEE_CAP);
  assert.equal(paymasterFeeCap({ maxFeePerGas: 0n, maxPriorityFeePerGas: 0n }), parseGwei("1"));
});

test("refused: a 1000 gwei maxFeePerGas (or tip) is above the fee cap — nothing charged, signed or even hashed", async () => {
  const cases: [Partial<Record<"maxFeePerGas" | "maxPriorityFeePerGas", bigint>>, RegExp][] = [
    [{ maxFeePerGas: parseGwei("1000"), maxPriorityFeePerGas: parseGwei("1") }, /maxFeePerGas 1000000000000 wei is above the paymaster's cap \d+ wei/],
    [{ maxFeePerGas: parseGwei("1000"), maxPriorityFeePerGas: parseGwei("1000") }, /maxFeePerGas 1000000000000 wei is above the paymaster's cap/],
    [{ maxFeePerGas: parseGwei("2"), maxPriorityFeePerGas: parseGwei("1000") }, /maxPriorityFeePerGas 1000000000000 wei is above the paymaster's cap/],
    [{ maxFeePerGas: FEE_CAP + 1n, maxPriorityFeePerGas: parseGwei("1") }, /maxFeePerGas \d+ wei is above the paymaster's cap/],
  ];
  for (const [gas, re] of cases) {
    const f = fakeDeps();
    await refused(f, await rpcOp({ gas }), "rejected", re);
    assert.equal(f.loads(), 0, "the signing key was never loaded");
    assert.equal(f.hashCalls.length, 0, "P.getHash was never asked");
    assert.equal(f.rows.length, 0, "the budget was not touched");
  }
});

test("data: an honest op passes the fee cap (the node's own fee, 2 gwei, and exactly the cap)", async () => {
  for (const maxFeePerGas of [NODE_FEES.maxFeePerGas, parseGwei("2"), FEE_CAP]) {
    const f = fakeDeps();
    const r = await pmGetPaymasterData(pmParams(await rpcOp({ gas: { maxFeePerGas, maxPriorityFeePerGas: parseGwei("1") } })), f.deps);
    assert.equal(size(r.paymasterData), 129);
    assert.equal(f.rows.length, 1);
    assert.equal(f.rows[0]!.maxCostWei, (200_000n + 600_000n + 60_000n + PM_VERIFICATION_GAS) * maxFeePerGas);
  }
  // The 1000 gwei op the review found would have charged ~0.96 ETH of the 1 ETH budget.
  const total = 200_000n + 600_000n + 60_000n + PM_VERIFICATION_GAS;
  assert.ok(total * parseGwei("1000") > (10n ** 18n * 9n) / 10n);
  assert.ok(total * FEE_CAP < 10n ** 16n, "at the cap one op charges under 0.01 ETH");
});

test("refused: each gas limit above its fixed cap; every field at its cap passes", async () => {
  const cases: [Partial<Record<"callGasLimit" | "verificationGasLimit" | "preVerificationGas", bigint>>, RegExp][] = [
    [{ callGasLimit: MAX_OP_CALL_GAS + 1n }, /userOp\.callGasLimit \d+ is above the cap/],
    [{ verificationGasLimit: MAX_OP_VERIFICATION_GAS + 1n }, /userOp\.verificationGasLimit \d+ is above the cap/],
    [{ preVerificationGas: MAX_OP_PRE_VERIFICATION_GAS + 1n }, /userOp\.preVerificationGas \d+ is above the cap/],
  ];
  for (const [gas, re] of cases) {
    const f = fakeDeps();
    await refused(f, await rpcOp({ gas }), "rejected", re);
  }
  const f = fakeDeps();
  await pmGetPaymasterData(
    pmParams(await rpcOp({ gas: { callGasLimit: MAX_OP_CALL_GAS, verificationGasLimit: MAX_OP_VERIFICATION_GAS, preVerificationGas: MAX_OP_PRE_VERIFICATION_GAS } })),
    f.deps,
  );
  assert.equal(f.rows.length, 1);
  // The paymaster's own fields are bounded too.
  const base = { callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 0n, paymasterPostOpGasLimit: 0n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n };
  await rejectsWith(assertSponsoredGas({ ...base, paymasterVerificationGasLimit: PM_VERIFICATION_GAS + 1n }, async () => NODE_FEES), "rejected", /paymasterVerificationGasLimit/);
  await rejectsWith(
    assertSponsoredGas({ ...base, paymasterVerificationGasLimit: 0n, paymasterPostOpGasLimit: MAX_PM_POSTOP_GAS + 1n }, async () => NODE_FEES),
    "rejected",
    /paymasterPostOpGasLimit/,
  );
  // A refusal on gas never reads the node.
  let read = 0;
  await assert.rejects(assertSponsoredGas({ ...base, paymasterVerificationGasLimit: 0n, callGasLimit: MAX_OP_CALL_GAS + 1n }, async () => (read++, NODE_FEES)));
  assert.equal(read, 0);
});

test("self-relay's fixed gas answers sit inside the paymaster's caps", () => {
  assert.ok(SELF_RELAY_GAS.callGasLimit <= MAX_OP_CALL_GAS);
  assert.ok(SELF_RELAY_GAS.verificationGasLimitDeploy <= MAX_OP_VERIFICATION_GAS);
  assert.ok(SELF_RELAY_GAS.verificationGasLimit <= MAX_OP_VERIFICATION_GAS);
  assert.ok(SELF_RELAY_GAS.preVerificationGas <= MAX_OP_PRE_VERIFICATION_GAS);
  const total = SELF_RELAY_GAS.callGasLimit + SELF_RELAY_GAS.verificationGasLimitDeploy + SELF_RELAY_GAS.preVerificationGas + PM_VERIFICATION_GAS + MAX_PM_POSTOP_GAS;
  assert.ok(total <= MAX_GAS_HANDLE_OPS);
});

test("refused: the shared per-owner rate limit (6 per minute)", async () => {
  const seed = Array.from({ length: 6 }, (_, i) => ({ subject: OWNER, createdAt: new Date(NOW - 5_000 - i), maxCostWei: 1n }));
  const f = fakeDeps({ seed });
  await refused(f, await rpcOp({}), "rateLimited", /rate limit/);
  // Another owner's spends don't count against this one.
  const g = fakeDeps({ seed: seed.map((s) => ({ ...s, subject: STRANGER })) });
  await pmGetPaymasterData(pmParams(await rpcOp({})), g.deps);
});

test("refused: the per-owner daily cap (P3, D4): 30 sponsored actions in 24 hours, though the minute rate is free", async () => {
  // 30 rows spread over the last day, none in the last minute.
  const seed = Array.from({ length: 30 }, (_, i) => ({ subject: OWNER, createdAt: new Date(NOW - 120_000 - i * 2_800_000), maxCostWei: 1n }));
  const f = fakeDeps({ seed });
  await refused(f, await rpcOp({}), "rateLimited", /daily cap: 30 sponsored actions per owner in 24 hours/);
  // One fewer, or the oldest aged out of the day: sponsored.
  await pmGetPaymasterData(pmParams(await rpcOp({})), fakeDeps({ seed: seed.slice(1) }).deps);
  const aged = seed.map((r, i) => (i === 29 ? { ...r, createdAt: new Date(NOW - DAY - 1) } : r));
  await pmGetPaymasterData(pmParams(await rpcOp({})), fakeDeps({ seed: aged }).deps);
  // Another owner's day doesn't count against this one.
  await pmGetPaymasterData(pmParams(await rpcOp({})), fakeDeps({ seed: seed.map((r) => ({ ...r, subject: STRANGER })) }).deps);
});

test("refused: factory rules (SimpleFactory only, the owner's deploy data, not already deployed; no factory needs code)", async () => {
  await ready;
  const f = fakeDeps();
  await refused(f, await rpcOp({ factory: STRANGER }), "rejected", /SimpleFactory/);
  const otherData = await hybridFactoryData(privateKeyToAccount(generatePrivateKey()).address);
  await refused(f, await rpcOp({ factoryData: otherData }), "rejected", /factoryData/);
  await refused(f, await rpcOp({ deploy: false }), "rejected", /not deployed/);
  const g = fakeDeps({ code: { [SENDER.toLowerCase()]: "0x6080" } });
  await refused(g, await rpcOp({}), "rejected", /already deployed/);
});

test("refused: the wrong entryPoint or chainId (invalid params)", async () => {
  const f = fakeDeps();
  const op = await rpcOp({});
  await assert.rejects(pmGetPaymasterData([op, A, numberToHex(CHAIN_ID), { owner: OWNER }], f.deps), (e: unknown) => e instanceof AaRpcError && e.code === -32602);
  await assert.rejects(pmGetPaymasterData([op, ENTRY_POINT_07, "0x1", { owner: OWNER }], f.deps), /chainId/);
  await assert.rejects(pmGetPaymasterData([{ ...op, initCode: "0x1234" }, ENTRY_POINT_07, numberToHex(CHAIN_ID), { owner: OWNER }], f.deps), /initCode/);
});

test("refused: P.getHash disagreeing with the local layout, or a key that is not P's signer", async () => {
  const f = fakeDeps({ getHash: async () => zeroHash });
  await assert.rejects(pmGetPaymasterData(pmParams(await rpcOp({})), f.deps), /disagrees/);
  assert.equal(f.signCalls.length + f.rows.length, 0);
  const g = fakeDeps({ verifyingSigner: async () => STRANGER });
  await refused(g, await rpcOp({}), "disabled", /not P\.verifyingSigner/);
});

// ── Outstanding charges and settlement (Wave 3F round 2) ────────────────────

/// The largest op the caps allow: 1M + 1.5M + 300k + P's 100k = 2.9M gas at
/// the fee cap (~6 gwei), about 0.0174 ETH, for a made-up owner's fresh account.
async function atCapOp(owner: Address = privateKeyToAccount(generatePrivateKey()).address) {
  const sender = await hybridAddressFor(owner);
  const op = await rpcOp({
    sender,
    factoryData: await hybridFactoryData(owner),
    callData: await encodeCallsForCaller(sender, [approveB, ctfApproveB]),
    gas: {
      callGasLimit: MAX_OP_CALL_GAS,
      verificationGasLimit: MAX_OP_VERIFICATION_GAS,
      preVerificationGas: MAX_OP_PRE_VERIFICATION_GAS,
      maxFeePerGas: FEE_CAP,
      maxPriorityFeePerGas: parseGwei("1"),
    },
  });
  return { owner, op };
}
const AT_CAP_GAS = MAX_OP_CALL_GAS + MAX_OP_VERIFICATION_GAS + MAX_OP_PRE_VERIFICATION_GAS + PM_VERIFICATION_GAS;
const BUDGET = 10n ** 18n;

test("outstanding: the constants (1/10 of the budget, 3 per owner, the window plus a minute)", () => {
  assert.equal(PM_OUTSTANDING_DIV, 10n);
  assert.equal(PM_OUTSTANDING_PER_OWNER, 3);
  assert.equal(PM_OUTSTANDING_WINDOW_MS, (PAYMASTER_VALIDITY_SEC + 60) * 1000);
  // The review's figures: 2.9M gas × ~6 gwei ≈ 0.0174 ETH per request, so 58 used up 1 ETH before.
  assert.equal(AT_CAP_GAS, 2_900_000n);
  const perRequest = AT_CAP_GAS * FEE_CAP;
  assert.ok(perRequest > 17n * 10n ** 15n && perRequest < 18n * 10n ** 15n, `${perRequest}`);
  assert.equal(BUDGET / perRequest, 57n);
});

test("outstanding: 58 at-cap requests from made-up owners stop at the 10% share; the budget keeps ≥ 90% for 7702 and Safe", async () => {
  const f = fakeDeps();
  const perRequest = AT_CAP_GAS * FEE_CAP;
  const fits = BUDGET / PM_OUTSTANDING_DIV / perRequest; // 5
  let signed = 0;
  for (let i = 0; i < 58; i++) {
    const { op, owner } = await atCapOp();
    const p = pmGetPaymasterData(pmParams(op, { owner }), f.deps);
    if (i < fits) {
      await p;
      signed++;
    } else {
      await rejectsWith(p, "budgetExhausted", /waiting to be sent already hold \d+ wei of the 100000000000000000 wei \(1\/10 of the 24-hour budget\)/);
    }
  }
  assert.equal(signed, Number(fits));
  assert.equal(f.signCalls.length, signed, "nothing signed past the share");
  assert.equal(f.rows.length, signed, "nothing charged past the share");
  const left = budgetLeft(f.rows, NOW, BUDGET);
  assert.ok(left >= (BUDGET * 9n) / 10n, `budget left ${left}`);
});

test("outstanding: one owner (or a victim named in context.owner) holds at most 3 SIGNED rows, so the victim's shared rate keeps room", async () => {
  const victim = privateKeyToAccount(generatePrivateKey()).address;
  const f = fakeDeps();
  for (let i = 0; i < PM_OUTSTANDING_PER_OWNER; i++) {
    // Different ops (fees differ), all naming the victim.
    const { op } = await atCapOp(victim);
    op.maxFeePerGas = numberToHex(parseGwei("2") + BigInt(i));
    await pmGetPaymasterData(pmParams(op, { owner: victim }), f.deps);
  }
  const { op } = await atCapOp(victim);
  await rejectsWith(pmGetPaymasterData(pmParams(op, { owner: victim }), f.deps), "rateLimited", /already has 3 sponsored UserOperations waiting to be sent \(at most 3\)/);
  // What relayPrecheck / relaySend see for the victim's own 7702 or Safe relay: 3 of 6 slots.
  const rate = checkRate(f.rows, victim, NOW, 6);
  assert.equal(rate.used, 3);
  assert.equal(rate.ok, true);
  // A minute later the attacker still can't add more for the victim (the 6-minute window), so the victim's minute is free.
  const later = fakeDeps({ seed: f.rows, now: () => NOW + 61_000, clock: () => NOW + 61_000 });
  const again = await atCapOp(victim);
  await rejectsWith(pmGetPaymasterData(pmParams(again.op, { owner: victim }), later.deps), "rateLimited", /waiting to be sent/);
  assert.equal(checkRate(later.rows, victim, NOW + 61_000, 6).used, 0);
  // Other owners are unaffected.
  await pmGetPaymasterData(pmParams(await rpcOp({})), f.deps);
});

test("outstanding: rows of unknown window (charged before a restart) count only inside the window", async () => {
  const share = BUDGET / PM_OUTSTANDING_DIV;
  // Six minutes and a second old, no window known: no longer outstanding (still in the 24-hour budget).
  const old = fakeDeps({ seed: [{ subject: STRANGER, maxCostWei: share, createdAt: new Date(NOW - PM_OUTSTANDING_WINDOW_MS - 1_000) }] });
  await pmGetPaymasterData(pmParams(await rpcOp({})), old.deps);
  // A minute old: it still holds the whole share.
  const fresh = fakeDeps({ seed: [{ subject: STRANGER, maxCostWei: share, createdAt: new Date(NOW - 60_000) }] });
  await rejectsWith(pmGetPaymasterData(pmParams(await rpcOp({})), fresh.deps), "budgetExhausted", /waiting to be sent/);
});

// ── WP14 final review: kind shares, row cap, floors, onboarding ────────────

/// The cheapest op the floors allow: 10k call + 30k verification + 0 pre-
/// verification + P's 100k, at half the node's maxFeePerGas.
const FLOOR_GAS = {
  callGasLimit: MIN_OP_CALL_GAS,
  verificationGasLimit: MIN_OP_VERIFICATION_GAS,
  preVerificationGas: 0n,
  maxFeePerGas: NODE_FEES.maxFeePerGas / PM_FEE_FLOOR_DIV,
  maxPriorityFeePerGas: 0n,
};

/// A made-up owner's op at the floor; `deploy` false needs a deps whose getCode
/// says the account exists.
async function freshOp(gas: Parameters<typeof rpcOp>[0]["gas"], deploy = true) {
  const owner = privateKeyToAccount(generatePrivateKey()).address;
  const sender = await hybridAddressFor(owner);
  const op = await rpcOp({
    sender,
    deploy,
    factoryData: await hybridFactoryData(owner),
    callData: await encodeCallsForCaller(sender, [approveB, ctfApproveB]),
    gas,
  });
  return { owner, op };
}
const ALL_DEPLOYED = { getCode: async () => "0x6080" as Hex };

test("4337 share: completed ops from fresh owners (reconciled, so out of the outstanding share) stop at 4337's 20%; 7702 and Safe keep theirs", async () => {
  assert.deepEqual(KIND_BUDGET_PCT, { "7702": 40n, safe: 40n, "4337": 20n });
  const f = fakeDeps();
  const perOp = AT_CAP_GAS * FEE_CAP;
  const share4337 = kindBudgetCap(BUDGET, "4337");
  const fits = share4337 / perOp; // 11
  for (let i = 0n; i < fits; i++) {
    const { op, owner } = await atCapOp();
    const r = await pmGetPaymasterData(pmParams(op, { owner }), f.deps);
    // The op mined at its full maxCost and was reconciled (bundler receipt):
    // it no longer counts as outstanding, only against the 24-hour budget.
    await f.deps.ledger.reconcile(r.userOpHash, { gasCostWei: perOp, gasUsed: AT_CAP_GAS });
  }
  assert.ok(f.rows.every((r) => r.status === "MINED"));
  const next = await atCapOp();
  await rejectsWith(
    pmGetPaymasterData(pmParams(next.op, { owner: next.owner }), f.deps),
    "budgetExhausted",
    /the 4337 share of the 24-hour budget \(20%, 200000000000000000 wei\) has \d+ wei left; this needs up to \d+/,
  );
  assert.equal(f.rows.length, Number(fits), "nothing charged past the 4337 share");
  const left = budgetLeft(f.rows, NOW, BUDGET);
  assert.ok(left >= BUDGET / 2n, `budget left ${left}`);
  assert.ok(left >= BUDGET - share4337, `budget left ${left}`);
  // What relaySend sees for 7702 and Safe: each still has its whole share.
  const totals = spendTotals(f.rows, NOW);
  assert.doesNotThrow(() => assertBudget(totals, "7702", kindBudgetCap(BUDGET, "7702"), BUDGET));
  assert.doesNotThrow(() => assertBudget(totals, "safe", kindBudgetCap(BUDGET, "safe"), BUDGET));
});

test("outstanding: at most 25 SIGNED rows at once — 26 fresh owners at the floor, the 26th is refused (nothing signed or charged)", async () => {
  assert.equal(PM_OUTSTANDING_MAX_ROWS, 25);
  const f = fakeDeps(ALL_DEPLOYED);
  for (let i = 0; i < PM_OUTSTANDING_MAX_ROWS; i++) {
    const { op, owner } = await freshOp(FLOOR_GAS, false);
    await pmGetPaymasterData(pmParams(op, { owner }), f.deps);
  }
  // The 26th would still fit the wei share: the row cap is what stops it.
  const held = f.rows.reduce((a, r) => a + (r.maxCostWei ?? 0n), 0n);
  assert.ok(held + f.rows[0]!.maxCostWei! < BUDGET / PM_OUTSTANDING_DIV, `held ${held}`);
  const { op, owner } = await freshOp(FLOOR_GAS, false);
  await rejectsWith(
    pmGetPaymasterData(pmParams(op, { owner }), f.deps),
    "budgetExhausted",
    /25 sponsored UserOperations are already waiting to be sent \(at most 25\)/,
  );
  assert.equal(f.rows.length, PM_OUTSTANDING_MAX_ROWS);
  assert.equal(f.signCalls.length, PM_OUTSTANDING_MAX_ROWS);
});

test("floors: the review's 1-wei op (gas limits 1, fees 1/0) is refused; an op at the floors passes", async () => {
  const oneWei = { callGasLimit: 1n, verificationGasLimit: 1n, preVerificationGas: 0n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n };
  const f = fakeDeps(ALL_DEPLOYED);
  const tryOp = async (gas: Parameters<typeof rpcOp>[0]["gas"], re: RegExp) => {
    const { op, owner } = await freshOp(gas, false);
    await refused(f, op, "rejected", re, { owner });
  };
  await tryOp(oneWei, /callGasLimit 1 is below the floor for a sponsored op \(10000\)/);
  await tryOp({ ...FLOOR_GAS, verificationGasLimit: MIN_OP_VERIFICATION_GAS - 1n }, /verificationGasLimit 29999 is below the floor/);
  await tryOp(
    { ...FLOOR_GAS, maxFeePerGas: FLOOR_GAS.maxFeePerGas - 1n },
    /maxFeePerGas \d+ wei is below half the node's maxFeePerGas \d+ .*no bundler would include it/,
  );
  await tryOp({ ...FLOOR_GAS, maxFeePerGas: 1n }, /maxFeePerGas 1 wei is below half/);
  assert.equal(f.loads(), 0, "the signing key was never loaded");
  // Exactly at every floor: signed and charged at (10k + 30k + 0 + 100k) × node/2.
  const ok = await freshOp(FLOOR_GAS, false);
  await pmGetPaymasterData(pmParams(ok.op, { owner: ok.owner }), f.deps);
  assert.equal(f.rows.length, 1);
  assert.equal(f.rows[0]!.maxCostWei, (MIN_OP_CALL_GAS + MIN_OP_VERIFICATION_GAS + PM_VERIFICATION_GAS) * FLOOR_GAS.maxFeePerGas);
  // Honest values clear the floors by far: Alto's 14C estimates and the self-relay answers.
  await assertSponsoredGas(
    { callGasLimit: 0xeb6bn, verificationGasLimit: 0x3f4b8n, preVerificationGas: 50_000n, paymasterVerificationGasLimit: PM_VERIFICATION_GAS, paymasterPostOpGasLimit: 0n, maxFeePerGas: NODE_FEES.maxFeePerGas, maxPriorityFeePerGas: NODE_FEES.maxPriorityFeePerGas },
    async () => NODE_FEES,
  );
  assert.ok(SELF_RELAY_GAS.callGasLimit >= MIN_OP_CALL_GAS && SELF_RELAY_GAS.verificationGasLimit >= MIN_OP_VERIFICATION_GAS);
});

test("floors (regression, WP14 final verify): Alto's 14C estimates for ops on already-deployed accounts pass, at the bundler check and at pm_getPaymasterData", async () => {
  // From 14c-alto.log: call / verification / preVerification, all signed by P and mined in 14C.
  const ALTO_14C_FEES = { maxFeePerGas: 0x3b9aca08n, maxPriorityFeePerGas: 0x3b9aca00n };
  const node = async () => ({ maxFeePerGas: 1_000_000_008n, maxPriorityFeePerGas: 1_000_000_000n });
  const POST_DEPLOY: [string, bigint, bigint, bigint][] = [
    ["nonce 1 approve", 0x124a4n, 0x9d46n, 0xd063n],
    ["nonce 2 transfer", 0x9597n, 0x9d46n, 0xcbd8n],
    ["second account nonce 1", 0x10808n, 0x9d46n, 0xd063n],
  ];
  const f = fakeDeps({ ...ALL_DEPLOYED, feesPerGas: node });
  for (const [label, callGasLimit, verificationGasLimit, preVerificationGas] of POST_DEPLOY) {
    const gas = { callGasLimit, verificationGasLimit, preVerificationGas, ...ALTO_14C_FEES };
    // What checkSendable runs before eth_sendUserOperation.
    await assert.doesNotReject(
      assertSponsoredGas({ ...gas, paymasterVerificationGasLimit: PM_VERIFICATION_GAS, paymasterPostOpGasLimit: 0n }, node),
      label,
    );
    // And the paymaster signs it for a deployed account.
    const { op, owner } = await freshOp(gas, false);
    await pmGetPaymasterData(pmParams(op, { owner }), f.deps);
  }
  assert.equal(f.rows.length, POST_DEPLOY.length);
  assert.ok(MIN_OP_VERIFICATION_GAS < 0x9d46n && MIN_OP_CALL_GAS < 0x9597n, "floors stay below the smallest honest estimates");
});

test("onboarding: the 21st fresh-owner deploy op within an hour is refused; ops on deployed accounts don't count; the hour frees it", async () => {
  const f = fakeDeps();
  for (let i = 0; i < 20; i++) {
    const { op, owner } = await freshOp(FLOOR_GAS);
    await pmGetPaymasterData(pmParams(op, { owner }), f.deps);
  }
  assert.equal(await f.deps.ledger.deploysSince(PM_ONBOARD_WINDOW_MS), 20);
  const late = await freshOp(FLOOR_GAS);
  await rejectsWith(pmGetPaymasterData(pmParams(late.op, { owner: late.owner }), f.deps), "rateLimited", /at most 20 new smart accounts per hour/);
  assert.equal(f.rows.length, 20, "nothing charged");
  // An op on an account that already exists is no onboarding.
  const existing = await freshOp(FLOOR_GAS, false);
  f.deps.getCode = async () => "0x6080";
  await pmGetPaymasterData(pmParams(existing.op, { owner: existing.owner }), f.deps);
  // An hour later the deploy charges have aged out of the cap.
  const t = NOW + PM_ONBOARD_WINDOW_MS + 1;
  const later = fakeDeps({ seed: f.rows, now: () => t, clock: () => t });
  await pmGetPaymasterData(pmParams(late.op, { owner: late.owner }), later.deps);
});

test("pm_getPaymasterData reads the budget as aggregates, and the rate and daily cap from the owner's own last 24 hours", async () => {
  const f = fakeDeps();
  await pmGetPaymasterData(pmParams(await rpcOp({})), f.deps);
  assert.equal(f.reads.spentSince, 1);
  assert.deepEqual(f.reads.subjectSpendsMs, [DAY]);
});

/// A chain whose head the test moves, and a UserOperationEvent index.
function fakeChain(start = { number: 100n, timestamp: NOW / 1000 }) {
  const state = { head: { ...start }, events: new Map<string, { actualGasCost: bigint; actualGasUsed: bigint }>(), searched: [] as [Hex, bigint, bigint][], failing: false };
  const deps: Partial<AaDeps> = {
    latestBlock: async () => ({ ...state.head }),
    userOpEvent: async (h, from, to) => {
      if (state.failing) throw new Error("node down");
      state.searched.push([h, from, to]);
      return state.events.get(h.toLowerCase()) ?? null;
    },
  };
  return { state, deps };
}

test("settle: an expired, unmined SIGNED row stops counting; a mined one is reconciled; the share frees up", async () => {
  const chain = fakeChain();
  const f = fakeDeps(chain.deps);
  const fits = Number(BUDGET / PM_OUTSTANDING_DIV / (AT_CAP_GAS * FEE_CAP));
  const signed: Hex[] = [];
  for (let i = 0; i < fits; i++) {
    const { op, owner } = await atCapOp();
    signed.push((await pmGetPaymasterData(pmParams(op, { owner }), f.deps)).userOpHash);
  }
  assert.ok(f.rows.every((r) => r.signedAtBlock === 100n && r.validUntil === NOW / 1000 + PAYMASTER_VALIDITY_SEC));
  const blocked = await atCapOp();
  await rejectsWith(pmGetPaymasterData(pmParams(blocked.op, { owner: blocked.owner }), f.deps), "budgetExhausted", /waiting to be sent/);

  // The chain passes validUntil: no later block can include them. The first one did mine.
  chain.state.events.set(signed[0]!, { actualGasCost: 1_234_567n, actualGasUsed: 400_000n });
  chain.state.head = { number: 130n, timestamp: NOW / 1000 + PAYMASTER_VALIDITY_SEC + 1 };
  const next = await atCapOp();
  await pmGetPaymasterData(pmParams(next.op, { owner: next.owner }), f.deps);

  assert.equal(chain.state.searched.length, fits);
  assert.ok(chain.state.searched.every(([, from, to]) => from === 100n && to === 130n), "searched [signing block, head]");
  const minedRow = f.rows.find((r) => r.userOpHash === signed[0]);
  assert.equal(minedRow?.status, "MINED");
  assert.equal(minedRow?.gasCostWei, 1_234_567n);
  for (const h of signed.slice(1)) assert.equal(f.rows.find((r) => r.userOpHash === h), undefined, "dropped");
  // Left: the reconciled row at its real cost, and the new charge.
  assert.equal(f.rows.length, 2);
  assert.equal(budgetLeft(f.rows, NOW, BUDGET), BUDGET - 1_234_567n - AT_CAP_GAS * FEE_CAP);
});

test("settle: nothing is dropped while the chain is short of validUntil, or when the node doesn't answer", async () => {
  const chain = fakeChain();
  const f = fakeDeps(chain.deps);
  await sponsoredOp(f);
  // An idle fork: the head hasn't reached validUntil (one second short).
  chain.state.head = { number: 101n, timestamp: NOW / 1000 + PAYMASTER_VALIDITY_SEC - 1 };
  assert.deepEqual(await settleExpiredCharges(f.deps, chain.state.head), { mined: 0, dropped: 0, kept: 0 });
  assert.equal(f.rows.length, 1);
  // Exactly at validUntil: EntryPoint still accepts the op (it refuses only
  // block.timestamp > validUntil) in a later block with the same timestamp.
  chain.state.head = { number: 101n, timestamp: NOW / 1000 + PAYMASTER_VALIDITY_SEC };
  assert.deepEqual(await settleExpiredCharges(f.deps, chain.state.head), { mined: 0, dropped: 0, kept: 0 });
  assert.equal(f.rows.length, 1);
  // Past it, but getLogs fails: kept for the next call.
  chain.state.head = { number: 102n, timestamp: NOW / 1000 + PAYMASTER_VALIDITY_SEC + 1 };
  chain.state.failing = true;
  assert.deepEqual(await settleExpiredCharges(f.deps, chain.state.head), { mined: 0, dropped: 0, kept: 1 });
  assert.equal(f.rows.length, 1);
  chain.state.failing = false;
  assert.deepEqual(await settleExpiredCharges(f.deps, chain.state.head), { mined: 0, dropped: 1, kept: 0 });
  assert.equal(f.rows.length, 0);
  // Without the chain reads (tests, or a node without getLogs) nothing is settled.
  const bare = fakeDeps();
  await sponsoredOp(bare);
  assert.deepEqual(await settleExpiredCharges(bare.deps, { number: 10n ** 9n, timestamp: 2 ** 40 }), { mined: 0, dropped: 0, kept: 0 });
  assert.equal(bare.rows.length, 1);
});

test("settle: a row already reconciled through the bundler is never dropped", async () => {
  const chain = fakeChain();
  const f = fakeDeps(chain.deps);
  const { hash } = await sponsoredOp(f);
  await f.deps.ledger.reconcile(hash, { gasCostWei: 5n, gasUsed: 1n });
  chain.state.head = { number: 200n, timestamp: NOW / 1000 + 10_000 };
  assert.deepEqual(await settleExpiredCharges(f.deps, chain.state.head), { mined: 0, dropped: 0, kept: 0 });
  assert.equal(f.rows[0]!.status, "MINED");
  // release() never deletes a reconciled row either.
  await f.deps.ledger.release(f.rows[0]!.id);
  assert.equal(f.rows.length, 1);
});

test("data: re-signing the identical op in the same second charges once", async () => {
  const f = fakeDeps();
  const op = await rpcOp({});
  const r1 = await pmGetPaymasterData(pmParams(op), f.deps);
  const r2 = await pmGetPaymasterData(pmParams(op), f.deps);
  assert.equal(r1.paymasterData, r2.paymasterData);
  assert.equal(f.rows.length, 1);
});

test("window: validUntil starts from the later of the wall clock and the fork's latest block", async () => {
  assert.equal(await windowNowSec({ now: () => NOW }), NOW / 1000);
  assert.equal(await windowNowSec({ now: () => NOW, blockTimestamp: async () => NOW / 1000 + 3_600 }), NOW / 1000 + 3_600);
  assert.equal(await windowNowSec({ now: () => NOW, blockTimestamp: async () => NOW / 1000 - 60 }), NOW / 1000);
  const ahead = fakeDeps({ blockTimestamp: async () => NOW / 1000 + 3_600 });
  const r = await pmGetPaymasterData(pmParams(await rpcOp({})), ahead.deps);
  assert.equal(decodePaymasterData(r.paymasterData)!.validUntil, NOW / 1000 + 3_600 + PAYMASTER_VALIDITY_SEC);
});

test("pm_getPaymasterData over JSON-RPC answers ERC-7677 fields only (viem merges every field into the op)", async () => {
  const f = fakeDeps();
  const r = (await paymasterRpc("pm_getPaymasterData", pmParams(await rpcOp({})), f.deps)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(r).sort(), ["paymaster", "paymasterData", "paymasterPostOpGasLimit", "paymasterVerificationGasLimit"]);
});

// ── JSON-RPC envelope and routes ────────────────────────────────────────────

test("JSON-RPC: refusals map to error members with the relayer's code", async () => {
  assert.deepEqual(rpcErrorOf(new RelayError("rejected", "no")), { code: -32501, message: "no", data: { code: "rejected", status: 400 } });
  assert.equal(rpcErrorOf(new RelayError("rateLimited", "slow")).code, -32504);
  assert.equal(rpcErrorOf(new AaRpcError(-32601, "nope")).code, -32601);
  const f = fakeDeps();
  const out = (await handleJsonRpc({ jsonrpc: "2.0", id: 7, method: "eth_sendRawTransaction", params: [] }, (m, p) => paymasterRpc(m, p, f.deps))) as any;
  assert.equal(out.id, 7);
  assert.equal(out.error.code, -32601);
  const batch = (await handleJsonRpc(
    [
      { jsonrpc: "2.0", id: 1, method: "pm_getPaymasterStubData", params: pmParams(await rpcOp({})) },
      { jsonrpc: "2.0", id: 2, method: "pm_getPaymasterData", params: pmParams(await rpcOp({}), { owner: STRANGER }) },
    ],
    (m, p) => paymasterRpc(m, p, f.deps),
  )) as any[];
  assert.ok(batch[0].result.paymasterData);
  assert.equal(batch[1].error.code, -32501);
});

function bundlerDeps(over: Partial<BundlerDeps> = {}, base = fakeDeps()) {
  const forwarded: { method: string; params: unknown[] }[] = [];
  const queued: RelayPayload[] = [];
  const prechecked: string[] = [];
  const deps: BundlerDeps = {
    ...base.deps,
    mode: () => "bundler",
    upstreamUrl: () => "http://127.0.0.1:4337",
    forward: async (_url, method, params) => {
      forwarded.push({ method, params });
      if (method === "eth_sendUserOperation") return userOpHashOf(parseRpcUserOp(params[0]), CHAIN_ID);
      if (method === "eth_getUserOperationReceipt") return { actualGasCost: "0x64", actualGasUsed: "0x32", success: true };
      return "0xupstream";
    },
    relayPrecheck: async (s) => {
      prechecked.push(s);
    },
    enqueueRelay: async (p) => {
      queued.push(p);
      return "job1";
    },
    relayJobFor: async () => null,
    nodeRpc: async () => null,
    ...over,
  };
  return { deps, forwarded, queued, prechecked, base };
}

/// A sponsored, owner-signed op: pm_getPaymasterData, then a dummy account signature.
async function sponsoredOp(f: ReturnType<typeof fakeDeps>, opts: Parameters<typeof rpcOp>[0] = {}) {
  const op = await rpcOp(opts);
  const r = await pmGetPaymasterData(pmParams(op), f.deps);
  return {
    op: { ...op, paymaster: r.paymaster, paymasterData: r.paymasterData, paymasterVerificationGasLimit: r.paymasterVerificationGasLimit, paymasterPostOpGasLimit: r.paymasterPostOpGasLimit, signature: ("0x" + "11".repeat(65)) as Hex },
    hash: r.userOpHash,
  };
}

test("bundler proxy: only the fixed method list; mocked upstream sees exactly the allowed calls", async () => {
  assert.deepEqual([...BUNDLER_METHODS].sort(), [
    "eth_chainId",
    "eth_estimateUserOperationGas",
    "eth_getUserOperationByHash",
    "eth_getUserOperationReceipt",
    "eth_sendUserOperation",
    "eth_supportedEntryPoints",
    "pimlico_getUserOperationGasPrice",
  ]);
  const b = bundlerDeps();
  await assert.rejects(bundlerRpc("eth_sendRawTransaction", [], b.deps), (e: unknown) => e instanceof AaRpcError && e.code === -32601);
  await assert.rejects(bundlerRpc("debug_bundler_clearState", [], b.deps), (e: unknown) => e instanceof AaRpcError && e.code === -32601);
  assert.equal(await bundlerRpc("eth_supportedEntryPoints", [], b.deps), "0xupstream");
  assert.deepEqual(b.forwarded.map((x) => x.method), ["eth_supportedEntryPoints"]);
  await assert.rejects(bundlerRpc("eth_estimateUserOperationGas", [{}, A], b.deps), /EntryPoint v0.7/);
});

test("bundler proxy: eth_sendUserOperation re-runs the allowlist and needs pm_getPaymasterData's signature", async () => {
  const b = bundlerDeps();
  const { op, hash } = await sponsoredOp(b.base);
  assert.equal(await bundlerRpc("eth_sendUserOperation", [op, ENTRY_POINT_07], b.deps), hash);
  assert.equal(b.forwarded.length, 1);
  assert.deepEqual(b.forwarded[0]!.params, [op, ENTRY_POINT_07], "forwarded unchanged");

  // Changed after signing (another call slipped in) → its hash has no row: refused, not forwarded.
  const tampered = { ...op, callData: await encodeCallsForCaller(SENDER, [approveB, ctfApproveB, transferTo(STRANGER)]) };
  await rejectsWith(bundlerRpc("eth_sendUserOperation", [tampered, ENTRY_POINT_07], b.deps), "rejected", /not signed by pm_getPaymasterData/);
  // Not sponsored at all.
  const { paymaster: _p, paymasterData: _d, ...bare } = op;
  await rejectsWith(bundlerRpc("eth_sendUserOperation", [bare, ENTRY_POINT_07], b.deps), "rejected", /sponsored by Verex's paymaster/);
  // Unsigned by the owner.
  await rejectsWith(bundlerRpc("eth_sendUserOperation", [{ ...op, signature: "0x" }, ENTRY_POINT_07], b.deps), "rejected", /not signed by the owner/);
  assert.equal(b.forwarded.length, 1, "none of the refused ops reached the bundler");
});

test("bundler proxy: the re-run catches a condition that is no longer resolved, and an expired window", async () => {
  await ready;
  const code = { [SENDER.toLowerCase()]: "0x6080" as Hex };
  const signing = fakeDeps({ code, resolved: [RESOLVED_CID] });
  const { op } = await sponsoredOp(signing, { calls: [redeem(RESOLVED_CID)], deploy: false });
  // Same ledger, but the market is no longer RESOLVED in the DB.
  const later = bundlerDeps({ resolvedConditionIds: async () => [] }, signing);
  await rejectsWith(bundlerRpc("eth_sendUserOperation", [op, ENTRY_POINT_07], later.deps), "rejected", /not a resolved market's condition/);
  // Six minutes later the window has closed.
  const expired = bundlerDeps({ now: () => NOW + 360_000 }, signing);
  await rejectsWith(bundlerRpc("eth_sendUserOperation", [op, ENTRY_POINT_07], expired.deps), "rejected", /expired/);
  assert.equal(later.forwarded.length + expired.forwarded.length, 0);
});

test("bundler proxy: eth_getUserOperationReceipt reconciles the SIGNED row with actualGasCost", async () => {
  const b = bundlerDeps();
  const { hash } = await sponsoredOp(b.base);
  const receipt = (await bundlerRpc("eth_getUserOperationReceipt", [hash], b.deps)) as { success: boolean };
  assert.equal(receipt.success, true);
  const row = b.base.rows.find((r) => r.userOpHash === hash)!;
  assert.equal(row.status, "MINED");
  assert.equal(row.gasCostWei, 100n);
  assert.equal(row.gasUsed, 50n);
});

test("bundler proxy: no upstream configured, or a non-loopback URL, is 'disabled'", async () => {
  const b = bundlerDeps({ upstreamUrl: () => null });
  await rejectsWith(bundlerRpc("eth_chainId", [], b.deps), "disabled", /VEREX_BUNDLER_URL/);
  assert.equal(bundlerUrl({ VEREX_BUNDLER_URL: "http://127.0.0.1:4337" }), "http://127.0.0.1:4337");
  assert.equal(bundlerUrl({ VEREX_BUNDLER_URL: "https://api.pimlico.io/v2/sepolia/rpc?apikey=x" }), null);
  assert.equal(bundlerUrl({ VEREX_BUNDLER_URL: "http://evil.com#@127.0.0.1:4337" }), null);
  assert.equal(aaMode({ VEREX_AA_MODE: "self-relay" }), "self-relay");
  assert.equal(aaMode({}), "bundler");
});

// ── Self-relay (T19) ────────────────────────────────────────────────────────

test("self-relay: answers locally, and eth_sendUserOperation queues one RELAY job after the relayer's precheck", async () => {
  const b = bundlerDeps({ mode: () => "self-relay" });
  assert.equal(await bundlerRpc("eth_chainId", [], b.deps), numberToHex(CHAIN_ID));
  assert.deepEqual(await bundlerRpc("eth_supportedEntryPoints", [], b.deps), [ENTRY_POINT_07]);
  const est = (await bundlerRpc("eth_estimateUserOperationGas", [await rpcOp({}), ENTRY_POINT_07], b.deps)) as Record<string, Hex>;
  assert.equal(BigInt(est.verificationGasLimit!), SELF_RELAY_GAS.verificationGasLimitDeploy);
  assert.equal(BigInt(est.paymasterVerificationGasLimit!), PM_VERIFICATION_GAS);
  const fees = (await bundlerRpc("pimlico_getUserOperationGasPrice", [], b.deps)) as any;
  assert.equal(fees.fast.maxFeePerGas, numberToHex(NODE_FEES.maxFeePerGas));
  assert.ok(BigInt(fees.fast.maxFeePerGas) <= FEE_CAP, "self-relay's own fee answer is always under the cap");

  const { op, hash } = await sponsoredOp(b.base);
  assert.equal(await bundlerRpc("eth_sendUserOperation", [op, ENTRY_POINT_07], b.deps), hash);
  assert.deepEqual(b.prechecked, [OWNER]);
  assert.equal(b.queued.length, 1);
  const q = b.queued[0]!;
  assert.equal(q.kind, "4337");
  assert.equal(q.action, "handleOps");
  assert.equal(q.subject, OWNER);
  assert.equal(q.address, SENDER);
  assert.equal((q.body as { userOpHash: string }).userOpHash, hash);
  assert.equal(b.forwarded.length, 0, "self-relay never forwards");
  // Not mined yet → null (viem keeps polling).
  assert.equal(await bundlerRpc("eth_getUserOperationReceipt", [hash], b.deps), null);
});

test("self-relay: a FAILED job surfaces as an error; handleOps calldata carries the packed op and the beneficiary", async () => {
  const b = bundlerDeps({
    mode: () => "self-relay",
    relayJobFor: async () => ({ id: "j", status: "FAILED", result: { error: "simulation reverted: AA34" }, payload: {} }),
  });
  await assert.rejects(bundlerRpc("eth_getUserOperationReceipt", ["0x" + "ab".repeat(32)], b.deps), /AA34/);

  const op = parseRpcUserOp(await rpcOp({}));
  const data = handleOpsCalldata(op, STRANGER);
  const d = decodeFunctionData({ abi: entryPoint07Abi, data });
  assert.equal(d.functionName, "handleOps");
  const [ops, beneficiary] = d.args as unknown as [readonly { sender: Address; initCode: Hex }[], Address];
  assert.equal(getAddress(ops[0]!.sender), SENDER);
  assert.equal(ops[0]!.initCode.toLowerCase(), concat([SIMPLE_FACTORY, FACTORY_DATA]).toLowerCase());
  assert.equal(beneficiary, STRANGER);
  assert.equal(userOpOutcome([], zeroHash), null);
});

// ── Wave 3F: caps at send time, self-relay idempotency, the self-relay job ──

/// A UserOperationEvent log for `hash`, as eth_getTransactionReceipt returns it.
function userOpEventLog(hash: Hex, o: { success?: boolean; cost?: bigint; used?: bigint } = {}) {
  return {
    address: ENTRY_POINT_07 as string,
    topics: encodeEventTopics({ abi: entryPoint07Abi, eventName: "UserOperationEvent", args: { userOpHash: hash, sender: SENDER, paymaster: P } }) as Hex[],
    data: encodeAbiParameters(
      [{ type: "uint256" }, { type: "bool" }, { type: "uint256" }, { type: "uint256" }],
      [0n, o.success ?? true, o.cost ?? 100n, o.used ?? 50n],
    ),
    logIndex: "0x0",
  };
}

/// Signed while the node said 300 gwei (cap ~1501 gwei), so a 1000 gwei op
/// passed then; the review's attack needs exactly such an op to reach a send.
/// Its ~0.96 ETH maxCost needs a 10 ETH budget (the outstanding share is 1/10).
async function signedAtHighFees() {
  const signing = fakeDeps({
    feesPerGas: async () => ({ maxFeePerGas: parseGwei("300"), maxPriorityFeePerGas: parseGwei("1") }),
    limits: () => ({ ratePerMin: 6, subjectDaily: 30, dailyGasWei: 10n * 10n ** 18n, onboardPerHour: 20, pmPostOpGas: 0n }),
  });
  const s = await sponsoredOp(signing, { gas: { maxFeePerGas: parseGwei("1000"), maxPriorityFeePerGas: parseGwei("1") } });
  return { signing, ...s };
}

test("bundler proxy: eth_sendUserOperation re-checks the fee cap against the node now, in both modes", async () => {
  const { signing, op } = await signedAtHighFees();
  for (const mode of ["bundler", "self-relay"] as const) {
    const b = bundlerDeps({ mode: () => mode }, signing);
    b.deps.feesPerGas = async () => NODE_FEES; // the node is back at ~1 gwei
    await rejectsWith(bundlerRpc("eth_sendUserOperation", [op, ENTRY_POINT_07], b.deps), "rejected", /maxFeePerGas 1000000000000 wei is above the paymaster's cap/);
    assert.equal(b.forwarded.length + b.queued.length + b.prechecked.length, 0, `${mode}: not forwarded, not queued`);
  }
  // At the signing-time fees the same op would still be sent: the refusal is the fee cap, nothing else.
  const still = bundlerDeps({}, signing);
  assert.equal(await bundlerRpc("eth_sendUserOperation", [op, ENTRY_POINT_07], still.deps), userOpHashOf(parseRpcUserOp(op), CHAIN_ID));
});

test("bundler proxy: a gas limit above its cap is refused on the cap, before anything is forwarded", async () => {
  const b = bundlerDeps();
  const { op } = await sponsoredOp(b.base);
  const cases: [Record<string, string>, RegExp][] = [
    [{ callGasLimit: numberToHex(2_000_000n) }, /userOp\.callGasLimit 2000000 is above the cap/],
    [{ verificationGasLimit: numberToHex(MAX_OP_VERIFICATION_GAS + 1n) }, /userOp\.verificationGasLimit \d+ is above the cap/],
    [{ preVerificationGas: numberToHex(MAX_OP_PRE_VERIFICATION_GAS + 1n) }, /userOp\.preVerificationGas \d+ is above the cap/],
    [{ maxFeePerGas: numberToHex(parseGwei("1000")) }, /maxFeePerGas 1000000000000 wei is above the paymaster's cap/],
  ];
  for (const [over, re] of cases) {
    await rejectsWith(bundlerRpc("eth_sendUserOperation", [{ ...op, ...over }, ENTRY_POINT_07], b.deps), "rejected", re);
  }
  const noCallGas: Record<string, string> = { ...op };
  delete noCallGas.callGasLimit;
  await rejectsWith(bundlerRpc("eth_sendUserOperation", [noCallGas, ENTRY_POINT_07], b.deps), "rejected", /callGasLimit is missing/);
  assert.equal(b.forwarded.length, 0);
});

test("pickRelayJob: CONFIRMED, then RUNNING, then PENDING, then FAILED; newest within a status", () => {
  const j = (id: string, status: string) => ({ id, status });
  assert.equal(pickRelayJob([]), null);
  assert.equal(pickRelayJob([j("dup", "FAILED"), j("orig", "CONFIRMED")])!.id, "orig");
  assert.equal(pickRelayJob([j("new", "PENDING"), j("old", "CONFIRMED")])!.id, "old");
  assert.equal(pickRelayJob([j("new", "PENDING"), j("old", "RUNNING")])!.id, "old");
  assert.equal(pickRelayJob([j("new", "PENDING"), j("old", "FAILED")])!.id, "new");
  assert.equal(pickRelayJob([j("b", "FAILED"), j("a", "FAILED")])!.id, "b");
  assert.equal(pickRelayJob([j("b", "CONFIRMED"), j("a", "CONFIRMED")])!.id, "b");
});

test("self-relay: the same op sent again queues nothing while its job is PENDING, RUNNING or CONFIRMED; only a FAILED job is re-queued", async () => {
  const f = fakeDeps();
  const { op, hash } = await sponsoredOp(f);
  const store: RelayJobRow[] = []; // newest first
  let deployed = false;
  const b = bundlerDeps(
    {
      mode: () => "self-relay",
      getCode: async (a) => (deployed && a.toLowerCase() === SENDER.toLowerCase() ? "0x6080" : "0x"),
      enqueueRelay: async (p) => {
        const id = `job${store.length + 1}`;
        store.unshift({ id, status: "PENDING", result: null, payload: JSON.parse(JSON.stringify(p)) });
        return id;
      },
      relayJobFor: async (h) => pickRelayJob(store.filter((s) => (s.payload as { body: { userOpHash: string } }).body.userOpHash === h)),
    },
    f,
  );
  const send = () => bundlerRpc("eth_sendUserOperation", [op, ENTRY_POINT_07], b.deps);
  assert.equal(await send(), hash);
  assert.equal(store.length, 1);
  assert.equal(await send(), hash, "PENDING: same hash");
  store[0]!.status = "RUNNING";
  assert.equal(await send(), hash, "RUNNING: same hash");
  store[0]!.status = "CONFIRMED";
  deployed = true; // the deploy op mined: its own re-check would now refuse it
  assert.equal(await send(), hash, "CONFIRMED: same hash, even though the account now has code");
  assert.equal(store.length, 1, "nothing queued again");
  assert.equal(b.prechecked.length, 1, "the relayer's precheck ran once");

  // A FAILED job may be retried (here before the account exists).
  deployed = false;
  store[0]!.status = "FAILED";
  assert.equal(await send(), hash);
  assert.equal(store.length, 2, "a new job after a failure");
  assert.equal((await b.deps.relayJobFor(hash))!.id, "job2");
  // …and once that one is CONFIRMED, the older FAILED job no longer speaks for the hash.
  store[0]!.status = "CONFIRMED";
  store[1]!.status = "FAILED";
  assert.equal((await b.deps.relayJobFor(hash))!.id, "job2");
});

test("self-relay: a FAILED duplicate never hides the CONFIRMED job that mined the op (receipt and byHash)", async () => {
  const f = fakeDeps();
  const { op, hash } = await sponsoredOp(f);
  const TX = ("0x" + "77".repeat(32)) as Hex;
  // Newest first: a duplicate that failed with AA25 after the original mined.
  const store: RelayJobRow[] = [
    { id: "dup", status: "FAILED", result: { error: "simulation reverted: AA25 invalid account nonce" }, payload: { body: { userOp: op, userOpHash: hash } } },
    { id: "orig", status: "CONFIRMED", result: { txHash: TX }, payload: { body: { userOp: op, userOpHash: hash } } },
  ];
  const b = bundlerDeps(
    {
      mode: () => "self-relay",
      relayJobFor: async () => pickRelayJob(store),
      nodeRpc: async (m) => (m === "eth_getTransactionReceipt" ? { transactionHash: TX, blockHash: "0x" + "88".repeat(32), blockNumber: "0x10", logs: [userOpEventLog(hash)] } : null),
    },
    f,
  );
  const receipt = (await bundlerRpc("eth_getUserOperationReceipt", [hash], b.deps)) as { success: boolean; actualGasCost: Hex; sender: Address };
  assert.equal(receipt.success, true);
  assert.equal(BigInt(receipt.actualGasCost), 100n);
  assert.equal(receipt.sender, SENDER);
  const byHash = (await bundlerRpc("eth_getUserOperationByHash", [hash], b.deps)) as { transactionHash: Hex };
  assert.equal(byHash.transactionHash, TX);
});

// The self-relay RELAY job (relayer/kind-aa.ts handleRelayJob) with fake IO.
const BENEFICIARY: Address = privateKeyToAccount(generatePrivateKey()).address;
const RELAY_TX = ("0x" + "99".repeat(32)) as Hex;

function jobIo(deps: BundlerDeps, over: Partial<AaJobIo> = {}) {
  const sent: RelaySendArgs[] = [];
  const io: AaJobIo = {
    deps,
    priorTxHash: async () => null,
    beneficiary: () => BENEFICIARY,
    send: async (args) => {
      sent.push(args);
      return { txHash: RELAY_TX, status: "success", gasUsed: 400_000n, resumed: false };
    },
    receiptLogs: async () => [],
    ...over,
  };
  return { io, sent };
}

const handleOpsPayload = (op: Record<string, string>, hash: Hex, subject: Address = OWNER): RelayPayload => ({
  kind: "4337",
  action: "handleOps",
  subject,
  address: SENDER,
  purpose: "userop",
  body: { userOp: op, userOpHash: hash, entryPoint: ENTRY_POINT_07 },
});

test("self-relay job: re-checks, sends handleOps([op], relayer) once, and reconciles the SIGNED row from the receipt", async () => {
  const b = bundlerDeps({ mode: () => "self-relay" });
  const { op, hash } = await sponsoredOp(b.base);
  const { io, sent } = jobIo(b.deps, { receiptLogs: async () => [userOpEventLog(hash, { cost: 1234n, used: 77n })] });
  const r = await handleAaRelayJob(handleOpsPayload(op, hash), { jobId: "j1", attempts: 0 }, io);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.request.to, ENTRY_POINT_07);
  assert.equal(sent[0]!.request.data, handleOpsCalldata(parseRpcUserOp(op), BENEFICIARY));
  assert.equal(sent[0]!.maxGas, MAX_GAS_HANDLE_OPS);
  assert.equal(sent[0]!.jobId, "j1");
  assert.equal(r.txHash, RELAY_TX);
  assert.equal(r.success, true);
  const row = b.base.rows.find((x) => x.userOpHash === hash)!;
  assert.equal(row.status, "MINED");
  assert.equal(row.gasCostWei, 1234n);
});

test("self-relay job: over the fee cap at run time, or already CONFIRMED by another job, it fails at once and sends nothing", async () => {
  const { signing, op, hash } = await signedAtHighFees();
  const b = bundlerDeps({ mode: () => "self-relay" }, signing);
  b.deps.feesPerGas = async () => NODE_FEES;
  const over = jobIo(b.deps);
  await assert.rejects(handleAaRelayJob(handleOpsPayload(op, hash), { jobId: "j1", attempts: 0 }, over.io), (e: unknown) => {
    assert.ok(e instanceof RelayError && e.retryable === false);
    assert.match(e.message, /maxFeePerGas 1000000000000 wei is above the paymaster's cap/);
    return true;
  });
  assert.equal(over.sent.length, 0);

  const ok = bundlerDeps({ mode: () => "self-relay" });
  const s = await sponsoredOp(ok.base);
  ok.deps.relayJobFor = async () => ({ id: "orig", status: "CONFIRMED", result: { txHash: RELAY_TX }, payload: {} });
  const dup = jobIo(ok.deps);
  await assert.rejects(handleAaRelayJob(handleOpsPayload(s.op, s.hash), { jobId: "dup", attempts: 0 }, dup.io), /already relayed by job orig/);
  assert.equal(dup.sent.length, 0);
  // Its own CONFIRMED row (a retry of the same job) is not "another" job.
  ok.deps.relayJobFor = async () => ({ id: "dup", status: "CONFIRMED", result: {}, payload: {} });
  await handleAaRelayJob(handleOpsPayload(s.op, s.hash), { jobId: "dup", attempts: 0 }, dup.io);
  assert.equal(dup.sent.length, 1);
  // A payload whose subject is not the op's owner is refused.
  const other = jobIo(ok.deps);
  ok.deps.relayJobFor = async () => null;
  await assert.rejects(handleAaRelayJob(handleOpsPayload(s.op, s.hash, STRANGER), { jobId: "j9", attempts: 0 }, other.io), /owner is not the job's subject/);
  assert.equal(other.sent.length, 0);
});

test("self-relay job: a resumed job (tx already broadcast) skips the re-check and only waits on it", async () => {
  const { signing, op, hash } = await signedAtHighFees();
  const b = bundlerDeps({ mode: () => "self-relay" }, signing);
  b.deps.feesPerGas = async () => NODE_FEES; // would refuse if re-checked
  const { io, sent } = jobIo(b.deps, {
    priorTxHash: async () => RELAY_TX,
    send: async (args) => {
      sent.push(args);
      return { txHash: RELAY_TX, status: "success", gasUsed: 1n, resumed: true };
    },
  });
  const r = await handleAaRelayJob(handleOpsPayload(op, hash), { jobId: "j1", attempts: 1 }, io);
  assert.equal(r.resumed, true);
  assert.equal(sent.length, 1);
});

test("routes: /aa/paymaster and /aa/bundler answer JSON-RPC (HTTP 200) through the injected dependencies", async () => {
  const f = fakeDeps();
  const b = bundlerDeps({}, f);
  const app = Fastify();
  registerAaRoutes(app, () => b.deps);
  await app.ready();
  const stub = await app.inject({
    method: "POST",
    url: "/aa/paymaster",
    payload: { jsonrpc: "2.0", id: 1, method: "pm_getPaymasterStubData", params: pmParams(await rpcOp({})) },
  });
  assert.equal(stub.statusCode, 200);
  assert.ok(stub.json().result.paymasterData.endsWith(DUMMY_PAYMASTER_SIGNATURE.slice(2)));
  const nope = await app.inject({ method: "POST", url: "/aa/bundler", payload: { jsonrpc: "2.0", id: 2, method: "eth_sendRawTransaction", params: [] } });
  assert.equal(nope.statusCode, 200);
  assert.equal(nope.json().error.code, -32601);
  await app.close();
});

// ── In memory on the fork: the signature validates in P ─────────────────────

const FORK = process.env.AA_FORK_RPC;
const FORK_URL_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?\/?$/;

test(
  "fork, in memory: a pm_getPaymasterData signature validates in VerexPaymaster P (EntryPoint.handleOps eth_call)",
  { skip: FORK ? false : "set AA_FORK_RPC=http://127.0.0.1:8545 to run (eth_call only)" },
  async () => {
    // T16 fork guard before anything (read-only calls follow; nothing is sent).
    assert.match(FORK!, FORK_URL_RE, "AA_FORK_RPC must be a bare loopback origin");
    const pc = createPublicClient({ transport: http(FORK!) });
    assert.equal(await pc.getChainId(), CHAIN_ID);
    const version = (await pc.request({ method: "web3_clientVersion" as any })) as string;
    assert.ok(version.startsWith("anvil/"), "not anvil");

    // A fresh owner and a throwaway paymaster signer (never the real key).
    const owner = privateKeyToAccount(generatePrivateKey());
    const pmKey = privateKeyToAccount(generatePrivateKey());
    const sender = await hybridAddressFor(owner.address);
    assert.equal((await pc.getCode({ address: sender })) ?? "0x", "0x", "fresh account has no code");
    const realSigner = (await pc.readContract({ address: P, abi: PAYMASTER_ABI, functionName: "verifyingSigner" })) as Address;
    assert.notEqual(realSigner, pmKey.address);

    const nonce = await pc.readContract({
      address: ENTRY_POINT_07,
      abi: parseAbi(["function getNonce(address sender, uint192 key) view returns (uint256)"]),
      functionName: "getNonce",
      args: [sender, 0n],
    });
    const callData = await encodeCallsForCaller(sender, [approveB, ctfApproveB]);
    const op: Record<string, string> = {
      sender,
      nonce: numberToHex(nonce),
      factory: SIMPLE_FACTORY,
      factoryData: await hybridFactoryData(owner.address),
      callData,
      callGasLimit: numberToHex(300_000n),
      verificationGasLimit: numberToHex(1_000_000n),
      preVerificationGas: numberToHex(100_000n),
      maxFeePerGas: numberToHex(parseGwei("2")),
      maxPriorityFeePerGas: numberToHex(parseGwei("1")),
    };

    // The real signing path: P.getHash by eth_call on the deployed P, the
    // throwaway key standing in for VEREX_PAYMASTER_SIGNER_KEY.
    const { ledger } = memLedger();
    const deps: AaDeps = {
      now: () => Date.now(),
      chain: async () => ({ chainId: CHAIN_ID, jusd: JUSD, ctf: CTF, exchange1271: B, paymaster: P, operator: OPERATOR }),
      getCode: async (a) => pc.getCode({ address: a }),
      resolvedConditionIds: async () => [],
      getHash: async (pm, packed, vu, va) => pc.readContract({ address: pm, abi: PAYMASTER_ABI, functionName: "getHash", args: [packed, vu, va] }),
      verifyingSigner: async () => pmKey.address,
      // The node's real fee estimate: the 2 gwei op below must pass the cap.
      feesPerGas: async () => {
        const fees = await pc.estimateFeesPerGas();
        return { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
      },
      loadSigner: () => ({ address: pmKey.address, signHash: (h) => pmKey.signMessage({ message: { raw: h } }) }),
      limits: () => ({ ratePerMin: 6, subjectDaily: 30, dailyGasWei: 10n ** 18n, onboardPerHour: 20, pmPostOpGas: 0n }),
      ledger,
    };
    const r = await pmGetPaymasterData([op, ENTRY_POINT_07, numberToHex(CHAIN_ID), { owner: owner.address }], deps);

    // The owner signs the op (HybridDeleGator EIP-712), as the web does.
    const full = parseRpcUserOp({ ...op, paymaster: r.paymaster, paymasterData: r.paymasterData, paymasterVerificationGasLimit: r.paymasterVerificationGasLimit, paymasterPostOpGasLimit: r.paymasterPostOpGasLimit });
    // (Hybrid's typed data covers paymasterAndData, so every variant below is re-signed.)
    const ownerSigned = async (u: ReturnType<typeof parseRpcUserOp>) => {
      const p = toPackedUserOperation(toViemUserOp(u));
      const signature = await owner.signTypedData({
        domain: { name: "HybridDeleGator", version: "1", chainId: CHAIN_ID, verifyingContract: sender },
        types: SIGNABLE_USER_OP_TYPED_DATA as any,
        primaryType: "PackedUserOperation",
        message: { ...p, entryPoint: ENTRY_POINT_07 } as any,
      });
      return { ...p, signature };
    };
    const signedOp = await ownerSigned(full);

    // P's runtime code with its immutable verifyingSigner swapped for the throwaway key.
    const code = (await pc.getCode({ address: P }))!.toLowerCase();
    const needle = realSigner.slice(2).toLowerCase();
    assert.equal(code.split(needle).length - 1, 2, "verifyingSigner appears twice (immutable references)");
    const patched = code.split(needle).join(pmKey.address.slice(2).toLowerCase()) as Hex;

    const beneficiary = privateKeyToAccount(generatePrivateKey()).address;
    const handleOps = (ops: readonly (typeof signedOp)[]) =>
      encodeFunctionData({ abi: entryPoint07Abi, functionName: "handleOps", args: [ops, beneficiary] });
    const caller = privateKeyToAccount(generatePrivateKey()).address;

    // 1. P (signer = throwaway) accepts the signature: handleOps does not revert.
    await pc.call({ account: caller, to: ENTRY_POINT_07, data: handleOps([signedOp]), gas: 6_000_000n, stateOverride: [{ address: P, code: patched }] });

    //    And in a simulated block (eth_simulateV1, also in memory) the op runs:
    //    UserOperationEvent(success = true) with P as paymaster, the account
    //    deployed and both approvals made.
    const sim = (await pc.request({
      method: "eth_simulateV1" as any,
      params: [
        {
          blockStateCalls: [
            {
              stateOverrides: { [P]: { code: patched } },
              calls: [{ from: caller, to: ENTRY_POINT_07, data: handleOps([signedOp]), gas: numberToHex(6_000_000n) }],
            },
          ],
        },
        "latest",
      ] as any,
    })) as { calls: { status: Hex; logs: { address: Address; topics: Hex[]; data: Hex; logIndex: Hex }[] }[] }[];
    const simCall = sim[0]!.calls[0]!;
    assert.equal(simCall.status, "0x1");
    const outcome = userOpOutcome(simCall.logs, r.userOpHash);
    assert.ok(outcome, "UserOperationEvent for the sponsored op");
    assert.equal(outcome!.success, true, "the approvals executed");
    assert.equal(outcome!.paymaster, P);
    assert.equal(outcome!.sender, sender);
    assert.ok(outcome!.actualGasCost > 0n);

    // 2. Controls: the deployed P (real signer) refuses it — AA34; a flipped
    //    signature byte is refused by the patched P — AA34.
    await assert.rejects(pc.call({ account: caller, to: ENTRY_POINT_07, data: handleOps([signedOp]), gas: 6_000_000n }), /AA34/);
    const flipped = r.paymasterData.slice(0, -4) + (r.paymasterData.slice(-4, -2) === "00" ? "01" : "00") + r.paymasterData.slice(-2);
    const bad = await ownerSigned({ ...full, paymasterData: flipped as Hex });
    await assert.rejects(
      pc.call({ account: caller, to: ENTRY_POINT_07, data: handleOps([bad]), gas: 6_000_000n, stateOverride: [{ address: P, code: patched }] }),
      /AA34/,
    );
    //    And a gas field changed after signing (hash covers it): AA34 too.
    const regassed = await ownerSigned({ ...full, callGasLimit: full.callGasLimit! + 1n });
    await assert.rejects(
      pc.call({ account: caller, to: ENTRY_POINT_07, data: handleOps([regassed]), gas: 6_000_000n, stateOverride: [{ address: P, code: patched }] }),
      /AA34/,
    );
    // 3. Nothing changed on the fork.
    assert.equal((await pc.getCode({ address: sender })) ?? "0x", "0x");
  },
);
