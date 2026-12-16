// Relayer kind "safe": design B, the owner's Polymarket-style Safe
// (dec-02-smart-wallets-spec.md §2.4, §2.6, §3 Wave 3 WP12).
//
//   POST /relayer/safe/create {owner, signature}
//     The owner signed CreateProxy(0, 0, 0) for VerexSafeFactory F (domain
//     "Polymarket Contract Proxy Factory", no version). Checks: F is set and
//     is the active exchange's Safe factory; the signature recovers to
//     `owner`; no code yet at F.computeProxyAddress(owner). Then the relayer
//     sends F.createProxy(0, 0, 0, sig), which deploys the Safe and approves
//     A and B through SafeApprovals. Answers {jobId, safe}.
//
//   POST /relayer/safe/exec {safe, tx: SafeTx, signature, purpose, slug?}
//     The owner signed a Safe 1.3.0 SafeTx. Checks:
//       - safeTxGas = baseGas = gasPrice = 0, gasToken = refundReceiver = 0,
//         value = 0 (the relayer pays; nothing is refunded);
//       - operation 0, or 1 only to MultiSendCallOnly 1.3.0 (full address,
//         and getCode's keccak is the canonical runtime code), whose inner
//         calls must all be operation 0;
//       - every inner call passes policy.allowCall, plus the active
//         exchange's cancelOrder (order.maker = the Safe) and
//         incrementNonce, plus — for purpose 'approve' only — jUSD
//         approve(X, …) and CTF setApprovalForAll(X, true) for X = A or B
//         (WP8's --redeploy-b re-approval);
//       - every inner call fits the purpose: redeem → redeemPositions of the
//         slug's RESOLVED market; withdraw → jUSD transfer(owner, x > 0);
//         cancel → cancelOrder / incrementNonce; approve → the approvals;
//       - the 65-byte signature (v 27/28, low s) recovers, over the SafeTx
//         typed data, to the owner; the Safe has code, getOwners() is
//         exactly [owner], getThreshold() is 1, F.computeProxyAddress(owner)
//         is the Safe (a Verex Safe), and tx.nonce is its current nonce()
//         (so a used SafeTx signature can never be relayed twice);
//       - a redeem only when the Safe holds some of the market's outcome
//         tokens (CTF balanceOfBatch over its two position ids; Wave 3F): a
//         redeem of nothing would only burn relayer gas.
//     Then the relayer sends Safe.execTransaction. A redeem is recorded with
//     address = the Safe (recordExternalRedeem). Answers {jobId}.
//
// Both routes re-run their checks inside the RELAY job (a queued job can go
// stale), except on a resumed job whose tx already went out (relaySend then
// only waits on it, §8 item 5). Every refusal is a RelayError: 400 from the
// route, an immediate FAILED from the job.
//
// The chain, the DB and the relayer are reached through `SafeDeps`, so
// test/relayer-safe.test.ts runs the routes and the job handler offline.
// relayer/routes.ts uses the module-level register/handleRelayJob below,
// which bind the live deps.

import type { FastifyInstance } from "fastify";
import {
  CTFExchangeAbi,
  MULTISEND_CALL_ONLY_130,
  MultiSendAbi,
  SafeAbi,
  VerexSafeFactoryAbi,
  createProxyTypedData,
  encodeExecTransaction,
  encodeMultiSend,
  safeTxTypedData,
  signatureToVrs,
  type SafeTx,
} from "@verex/sdk";
import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddress,
  keccak256,
  parseAbi,
  recoverTypedDataAddress,
  zeroAddress,
  type Address,
  type Hex,
} from "viem";
import { loadChain } from "../chain";
import { prisma } from "../db";
import { recordExternalRedeem } from "../resolve";
import {
  MAX_GAS_SETUP,
  RelayError,
  allowCall,
  decodeErc20Approve,
  decodeSetApprovalForAll,
  type AllowedCall,
  type PolicyCtx,
  type RelayCall,
} from "./policy";
import {
  enqueueRelay,
  relayPrecheck,
  relaySend,
  replyRelayError,
  type RelayJobCtx,
  type RelayPayload,
  type RelaySendArgs,
  type RelaySendResult,
} from "./send";

// ── Constants ───────────────────────────────────────────────────────────────

/// keccak256 of MultiSendCallOnly 1.3.0's runtime code (410 bytes), as read
/// from 0x40A2aCCbd92BCA938b02010E17A5b8929b49130D on :8545 (2026-12-02) —
/// the canonical safe-deployments codeHash. A delegatecall goes nowhere else.
export const MULTISEND_CALL_ONLY_130_CODEHASH: Hex =
  "0xa9865ac2d9c7a1591619b188c4d88167b50df6cc0c5327fcbd1c8c75f7c066ad";

/// Gas cap for both Safe actions: a createProxy (proxy + setup + the two
/// approvals on A and B) or one execTransaction (spec §4: 1.5M for setup).
export const MAX_GAS_SAFE = MAX_GAS_SETUP;

/// More inner calls than any Verex Safe action needs (approve uses 2–4).
export const MAX_INNER_CALLS = 16;

const CTF_BALANCE_BATCH_ABI = parseAbi(["function balanceOfBatch(address[] accounts, uint256[] ids) view returns (uint256[])"]);

export const SAFE_PURPOSES = ["redeem", "withdraw", "cancel", "approve"] as const;
export type SafePurpose = (typeof SAFE_PURPOSES)[number];

const UINT256_MAX = 2n ** 256n - 1n;
/// secp256k1 n / 2: a signature with s above it is the malleable twin.
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

const rejected = (message: string) => new RelayError("rejected", message);

function same(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && a.toLowerCase() === b.toLowerCase();
}

function isEmptyCode(code: Hex | string | null | undefined): boolean {
  return code === undefined || code === null || code === "" || code === "0x";
}

// ── Body parsing (route and job share it) ───────────────────────────────────

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseAddress(v: unknown, name: string): Address {
  if (typeof v !== "string" || !isAddress(v, { strict: false })) throw rejected(`${name} must be a 0x address`);
  return getAddress(v);
}

/// A uint256 as JSON sends it: a decimal string (§2.6), or a safe integer.
function parseUint(v: unknown, name: string): bigint {
  let n: bigint | null = null;
  if (typeof v === "bigint") n = v;
  else if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) n = BigInt(v);
  else if (typeof v === "string" && /^\d{1,78}$/.test(v)) n = BigInt(v);
  if (n === null || n < 0n || n > UINT256_MAX) throw rejected(`${name} must be a uint256 (a decimal string)`);
  return n;
}

function parseHexData(v: unknown, name: string): Hex {
  if (typeof v !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(v)) throw rejected(`${name} must be 0x-prefixed hex bytes`);
  return v.toLowerCase() as Hex;
}

/// A 65-byte ECDSA signature `r‖s‖v` with v 27/28 and a low s. For a SafeTx
/// this matters: Safe 1.3.0 reads v = 0 as a contract signature, v = 1 as an
/// approved hash and v > 30 as eth_sign — none of which Verex relays.
export function parseOwnerSignature(v: unknown, name = "signature"): Hex {
  if (typeof v !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(v)) {
    throw rejected(`${name} must be a 65-byte 0x signature (r‖s‖v)`);
  }
  const r = BigInt(`0x${v.slice(2, 66)}`);
  const s = BigInt(`0x${v.slice(66, 130)}`);
  const vByte = parseInt(v.slice(130, 132), 16);
  if (vByte !== 27 && vByte !== 28) throw rejected(`${name}: v must be 27 or 28 (an ECDSA signature), not ${vByte}`);
  if (r === 0n || s === 0n || s > SECP256K1_HALF_N) throw rejected(`${name}: r/s out of range (s must be in the lower half)`);
  return v.toLowerCase() as Hex;
}

/// A SafeTx from JSON. Bigints arrive as decimal strings.
export function parseSafeTx(raw: unknown): SafeTx {
  if (!isRecord(raw)) throw rejected("tx must be a SafeTx object");
  const op = raw.operation;
  const operation = op === 0 || op === "0" ? 0 : op === 1 || op === "1" ? 1 : null;
  if (operation === null) throw rejected("tx.operation must be 0 (call) or 1 (delegatecall)");
  return {
    to: parseAddress(raw.to, "tx.to"),
    value: parseUint(raw.value, "tx.value"),
    data: parseHexData(raw.data, "tx.data"),
    operation,
    safeTxGas: parseUint(raw.safeTxGas, "tx.safeTxGas"),
    baseGas: parseUint(raw.baseGas, "tx.baseGas"),
    gasPrice: parseUint(raw.gasPrice, "tx.gasPrice"),
    gasToken: parseAddress(raw.gasToken, "tx.gasToken"),
    refundReceiver: parseAddress(raw.refundReceiver, "tx.refundReceiver"),
    nonce: parseUint(raw.nonce, "tx.nonce"),
  };
}

export interface SafeCreateRequest {
  owner: Address;
  signature: Hex;
}

export function parseCreateBody(raw: unknown): SafeCreateRequest {
  if (!isRecord(raw)) throw rejected("body must be {owner, signature}");
  return { owner: parseAddress(raw.owner, "owner"), signature: parseOwnerSignature(raw.signature) };
}

export interface SafeExecRequest {
  safe: Address;
  tx: SafeTx;
  signature: Hex;
  purpose: SafePurpose;
  /// The market, for a redeem (required there, ignored otherwise).
  slug?: string;
}

export function parseExecBody(raw: unknown): SafeExecRequest {
  if (!isRecord(raw)) throw rejected("body must be {safe, tx, signature, purpose, slug?}");
  const purpose = raw.purpose;
  if (typeof purpose !== "string" || !(SAFE_PURPOSES as readonly string[]).includes(purpose)) {
    throw rejected(`purpose must be one of ${SAFE_PURPOSES.join(", ")}`);
  }
  let slug: string | undefined;
  if (purpose === "redeem") {
    if (typeof raw.slug !== "string" || !/^[a-z0-9-]{1,200}$/.test(raw.slug)) throw rejected("a redeem needs the market's slug");
    slug = raw.slug;
  }
  return {
    safe: parseAddress(raw.safe, "safe"),
    tx: parseSafeTx(raw.tx),
    signature: parseOwnerSignature(raw.signature),
    purpose: purpose as SafePurpose,
    ...(slug ? { slug } : {}),
  };
}

// ── The SafeTx policy (pure) ────────────────────────────────────────────────

/// safeTxGas = baseGas = gasPrice = 0, gasToken = refundReceiver = 0 and no
/// ETH: the relayer pays, the Safe refunds nothing, and a failing inner call
/// reverts the whole execTransaction (GS013) instead of being swallowed.
export function assertNoRefund(tx: SafeTx): void {
  if (tx.safeTxGas !== 0n) throw rejected(`tx.safeTxGas must be 0, not ${tx.safeTxGas}`);
  if (tx.baseGas !== 0n) throw rejected(`tx.baseGas must be 0, not ${tx.baseGas}`);
  if (tx.gasPrice !== 0n) throw rejected(`tx.gasPrice must be 0, not ${tx.gasPrice}`);
  if (!same(tx.gasToken, zeroAddress)) throw rejected(`tx.gasToken must be the zero address, not ${tx.gasToken}`);
  if (!same(tx.refundReceiver, zeroAddress)) throw rejected(`tx.refundReceiver must be the zero address, not ${tx.refundReceiver}`);
  if (tx.value !== 0n) throw rejected("tx.value must be 0: a relayed Safe transaction sends no ETH");
}

export interface MultiSendInner {
  operation: number;
  to: Address;
  value: bigint;
  data: Hex;
}

/// The packed `transactions` of multiSend: per call `uint8 operation ‖
/// address to ‖ uint256 value ‖ uint256 dataLength ‖ bytes data`, consumed
/// exactly to the end.
export function decodeMultiSendTransactions(packed: Hex): MultiSendInner[] {
  const hex = packed.slice(2);
  const out: MultiSendInner[] = [];
  let i = 0; // in hex characters
  const take = (bytes: number, what: string): string => {
    if (i + bytes * 2 > hex.length) throw rejected(`MultiSend: transaction ${out.length} is cut short (${what})`);
    const s = hex.slice(i, i + bytes * 2);
    i += bytes * 2;
    return s;
  };
  while (i < hex.length) {
    if (out.length >= MAX_INNER_CALLS) throw rejected(`MultiSend: more than ${MAX_INNER_CALLS} inner calls`);
    const operation = parseInt(take(1, "operation"), 16);
    const to = getAddress(`0x${take(20, "to")}`);
    const value = BigInt(`0x${take(32, "value")}`);
    const len = BigInt(`0x${take(32, "data length")}`);
    if (len > BigInt(hex.length)) throw rejected(`MultiSend: transaction ${out.length} claims ${len} data bytes`);
    const data = `0x${take(Number(len), "data")}` as Hex;
    out.push({ operation, to, value, data });
  }
  if (out.length === 0) throw rejected("MultiSend: no inner calls");
  return out;
}

/// The calls a SafeTx makes from the Safe. Operation 0: the tx itself.
/// Operation 1: only a `multiSend(bytes)` on MultiSendCallOnly 1.3.0, whose
/// calldata must be the canonical encoding of what was decoded and whose
/// inner calls are all operation 0.
export function innerCalls(tx: SafeTx): RelayCall[] {
  if (tx.operation === 0) return [{ to: tx.to, data: tx.data, value: tx.value }];
  if (!same(tx.to, MULTISEND_CALL_ONLY_130)) {
    throw rejected(`a delegatecall (operation 1) may only go to MultiSendCallOnly ${MULTISEND_CALL_ONLY_130}, not ${tx.to}`);
  }
  let packed: Hex;
  try {
    const d = decodeFunctionData({ abi: MultiSendAbi, data: tx.data });
    if (d.functionName !== "multiSend") throw new Error("not multiSend");
    packed = d.args[0] as Hex;
  } catch {
    throw rejected("a delegatecall to MultiSendCallOnly must call multiSend(bytes)");
  }
  const inner = decodeMultiSendTransactions(packed);
  for (const [n, c] of inner.entries()) {
    if (c.operation !== 0) throw rejected(`MultiSend inner call ${n} must be operation 0 (call), not ${c.operation}`);
  }
  const canonical = encodeMultiSend(inner.map((c) => ({ to: c.to, data: c.data, value: c.value, operation: 0 })));
  if (canonical.toLowerCase() !== tx.data.toLowerCase()) {
    throw rejected("multiSend calldata is not in canonical form (trailing or padded bytes)");
  }
  return inner.map((c) => ({ to: c.to, data: c.data, value: c.value }));
}

export interface SafeCallCtx extends PolicyCtx {
  /// The Safe making the calls (cancelOrder's order.maker must be it).
  safe: string;
  /// Exchange A and, once deployed, B: the only approval targets of a
  /// purpose 'approve' tx.
  knownExchanges: readonly string[];
}

export type SafeAllowedCall =
  | AllowedCall
  | { kind: "cancelOrder"; exchange: Address; salt: bigint }
  | { kind: "incrementNonce"; exchange: Address };

export type SafeCallVerdict = { ok: true; call: SafeAllowedCall } | { ok: false; reason: string };

/// One inner call of a SafeTx: the shared allowlist (policy.allowCall), plus
/// the active exchange's cancelOrder / incrementNonce, plus approvals for
/// the other known exchange (allowed only under purpose 'approve', which
/// `checkSafeTxPolicy` enforces).
export function allowSafeCall(call: RelayCall, ctx: SafeCallCtx): SafeCallVerdict {
  if (call.value !== undefined && call.value !== null && call.value !== 0n) {
    return { ok: false, reason: "a relayed call may not send ETH" };
  }
  if (same(call.to, ctx.activeExchange)) {
    let d: { functionName: string; args?: readonly unknown[] };
    try {
      d = decodeFunctionData({ abi: CTFExchangeAbi, data: call.data as Hex }) as typeof d;
    } catch {
      return { ok: false, reason: "only cancelOrder and incrementNonce are allowed on the exchange" };
    }
    const exchange = getAddress(call.to);
    if (d.functionName === "incrementNonce") return { ok: true, call: { kind: "incrementNonce", exchange } };
    if (d.functionName === "cancelOrder") {
      const order = d.args?.[0] as { maker?: string; salt?: bigint } | undefined;
      if (!order || !same(order.maker, ctx.safe)) {
        return { ok: false, reason: `cancelOrder is allowed only for the Safe's own orders (maker ${ctx.safe})` };
      }
      return { ok: true, call: { kind: "cancelOrder", exchange, salt: order.salt ?? 0n } };
    }
    return { ok: false, reason: `only cancelOrder and incrementNonce are allowed on the exchange, not ${d.functionName}` };
  }

  const base = allowCall(call, ctx);
  if (base.ok) return base;

  // The other known exchange's approvals (re-approving after a redeploy of B).
  if (same(call.to, ctx.jusd)) {
    const a = decodeErc20Approve(call.data);
    if (a && ctx.knownExchanges.some((x) => same(x, a.spender))) {
      return { ok: true, call: { kind: "approve", spender: getAddress(a.spender), amount: a.amount } };
    }
  }
  if (same(call.to, ctx.ctf)) {
    const sa = decodeSetApprovalForAll(call.data);
    if (sa && sa.approved && ctx.knownExchanges.some((x) => same(x, sa.operator))) {
      return { ok: true, call: { kind: "setApprovalForAll", operator: getAddress(sa.operator) } };
    }
  }
  return base;
}

/// The call kinds each purpose may contain.
export const PURPOSE_KINDS: Record<SafePurpose, readonly SafeAllowedCall["kind"][]> = {
  redeem: ["redeem"],
  withdraw: ["transfer"],
  cancel: ["cancelOrder", "incrementNonce"],
  approve: ["approve", "setApprovalForAll"],
};

/// Every inner call allowed and of the purpose's kind; throws RelayError.
export function checkSafeTxPolicy(tx: SafeTx, purpose: SafePurpose, ctx: SafeCallCtx): SafeAllowedCall[] {
  assertNoRefund(tx);
  const calls = innerCalls(tx);
  return calls.map((c, n) => {
    const v = allowSafeCall(c, ctx);
    const where = calls.length > 1 ? `inner call ${n}: ` : "";
    if (!v.ok) throw rejected(`${where}${v.reason}`);
    if (!PURPOSE_KINDS[purpose].includes(v.call.kind)) {
      throw rejected(`${where}a ${v.call.kind} call doesn't belong in a '${purpose}' Safe transaction`);
    }
    return v.call;
  });
}

/// Who signed `tx` for `safe` (Safe 1.3.0 EIP-712: domain {chainId,
/// verifyingContract: safe}).
export async function recoverSafeTxSigner(args: { safe: Address; chainId: number; tx: SafeTx; signature: Hex }): Promise<Address> {
  try {
    return getAddress(await recoverTypedDataAddress({ ...safeTxTypedData(args), signature: args.signature }));
  } catch {
    throw rejected("the SafeTx signature does not recover to an address");
  }
}

/// Who signed CreateProxy(0, 0, 0) for factory F.
export async function recoverCreateSigner(args: { factory: Address; chainId: number; signature: Hex }): Promise<Address> {
  try {
    const typed = createProxyTypedData({ factory: args.factory, chainId: args.chainId });
    return getAddress(await recoverTypedDataAddress({ ...typed, signature: args.signature }));
  } catch {
    throw rejected("the CreateProxy signature does not recover to an address");
  }
}

// ── Chain-facing checks (reads injected) ────────────────────────────────────

export interface SafeReads {
  getCode(address: Address): Promise<Hex | undefined>;
  safeNonce(safe: Address): Promise<bigint>;
  safeOwners(safe: Address): Promise<readonly Address[]>;
  safeThreshold(safe: Address): Promise<bigint>;
  computeProxyAddress(factory: Address, owner: Address): Promise<Address>;
  exchangeSafeFactory(exchange: Address): Promise<Address>;
  /// CTF ERC-1155 balanceOfBatch([holder, …], tokenIds), in tokenIds' order.
  positionBalances(holder: Address, tokenIds: readonly bigint[]): Promise<readonly bigint[]>;
}

/// The market row a Safe redeem needs.
export interface SafeMarketRow {
  status: string;
  conditionId: string;
  yesTokenId: string;
  noTokenId: string;
}

export interface SafeEnv {
  chainId: number;
  jusd: Address;
  ctf: Address;
  activeExchange: Address;
  legacyExchange: Address;
  erc1271Exchange: Address | null;
  safeFactory: Address | null;
  reads: SafeReads;
  /// The market behind `slug` (status, conditionId, position ids), or null.
  market(slug: string): Promise<SafeMarketRow | null>;
}

/// F, checked to be what the active exchange derives Safes from.
async function requireFactory(env: SafeEnv): Promise<Address> {
  if (env.chainId === 0) throw new RelayError("disabled", "trading is disabled in this environment");
  if (!env.safeFactory) throw rejected("Safe trading is not enabled here (no Safe factory in ChainConfig)");
  const onExchange = await env.reads.exchangeSafeFactory(env.activeExchange);
  if (!same(onExchange, env.safeFactory)) {
    throw rejected(`the active exchange's Safe factory is ${onExchange}, not ${env.safeFactory}`);
  }
  return env.safeFactory;
}

export interface ValidatedCreate extends SafeCreateRequest {
  factory: Address;
  safe: Address;
}

export async function validateCreate(req: SafeCreateRequest, env: SafeEnv): Promise<ValidatedCreate> {
  const factory = await requireFactory(env);
  const signer = await recoverCreateSigner({ factory, chainId: env.chainId, signature: req.signature });
  if (!same(signer, req.owner)) {
    throw rejected(`the CreateProxy signature recovers to ${signer}, not the owner ${req.owner}`);
  }
  const safe = getAddress(await env.reads.computeProxyAddress(factory, req.owner));
  if (!isEmptyCode(await env.reads.getCode(safe))) throw rejected(`${req.owner}'s Safe ${safe} already exists`);
  return { ...req, factory, safe };
}

export interface ValidatedExec extends SafeExecRequest {
  owner: Address;
  factory: Address;
  calls: SafeAllowedCall[];
}

export async function validateExec(req: SafeExecRequest, env: SafeEnv): Promise<ValidatedExec> {
  const factory = await requireFactory(env);
  // Cheap, offline refusals first.
  assertNoRefund(req.tx);
  innerCalls(req.tx);
  const owner = await recoverSafeTxSigner({ safe: req.safe, chainId: env.chainId, tx: req.tx, signature: req.signature });

  let resolvedConditionIds: string[] = [];
  let redeemMarket: SafeMarketRow | null = null;
  if (req.purpose === "redeem") {
    const market = req.slug ? await env.market(req.slug) : null;
    if (!market) throw rejected(`market ${req.slug ?? "(no slug)"} not found`);
    if (market.status !== "RESOLVED") throw rejected(`market ${req.slug} is not resolved yet`);
    resolvedConditionIds = [market.conditionId];
    redeemMarket = market;
  }
  const calls = checkSafeTxPolicy(req.tx, req.purpose, {
    jusd: env.jusd,
    ctf: env.ctf,
    activeExchange: env.activeExchange,
    owner,
    resolvedConditionIds,
    safe: req.safe,
    knownExchanges: [env.legacyExchange, ...(env.erc1271Exchange ? [env.erc1271Exchange] : [])],
  });

  if (req.tx.operation === 1) {
    const code = await env.reads.getCode(MULTISEND_CALL_ONLY_130);
    if (isEmptyCode(code) || keccak256(code!).toLowerCase() !== MULTISEND_CALL_ONLY_130_CODEHASH) {
      throw rejected(`no MultiSendCallOnly 1.3.0 code at ${MULTISEND_CALL_ONLY_130} on this chain`);
    }
  }
  if (isEmptyCode(await env.reads.getCode(req.safe))) throw rejected(`no Safe deployed at ${req.safe}: create it first`);
  const owners = await env.reads.safeOwners(req.safe);
  if (owners.length !== 1 || !same(owners[0], owner)) {
    throw rejected(`the signature recovers to ${owner}, but the Safe's owners are [${owners.join(", ")}]`);
  }
  const threshold = await env.reads.safeThreshold(req.safe);
  if (threshold !== 1n) throw rejected(`the Safe's threshold is ${threshold}, not 1`);
  const expected = getAddress(await env.reads.computeProxyAddress(factory, owner));
  if (!same(expected, req.safe)) throw rejected(`${req.safe} is not ${owner}'s Verex Safe (expected ${expected})`);
  const nonce = await env.reads.safeNonce(req.safe);
  if (req.tx.nonce !== nonce) throw rejected(`nonce must be ${nonce} (the Safe's current nonce), not ${req.tx.nonce}`);
  if (redeemMarket) await assertSafeHoldsPosition(req.safe, req.slug!, redeemMarket, env.reads);
  return { ...req, owner, factory, calls };
}

/// A redeem burns relayer gas even when there is nothing to redeem: refuse
/// unless the Safe holds some of the market's YES or NO tokens.
export async function assertSafeHoldsPosition(
  safe: Address,
  slug: string,
  market: SafeMarketRow,
  reads: Pick<SafeReads, "positionBalances">,
): Promise<void> {
  if (!/^\d{1,78}$/.test(market.yesTokenId) || !/^\d{1,78}$/.test(market.noTokenId)) {
    throw rejected(`market ${slug} has no valid position ids`);
  }
  const balances = await reads.positionBalances(safe, [BigInt(market.yesTokenId), BigInt(market.noTokenId)]);
  if (balances.length !== 2) throw new Error(`balanceOfBatch answered ${balances.length} balances for 2 ids`);
  if (balances.every((b) => b === 0n)) throw rejected(`the Safe ${safe} holds no ${slug} outcome tokens — nothing to redeem`);
}

// ── Deps (live by default) ──────────────────────────────────────────────────

export interface SafeDeps {
  env(): Promise<SafeEnv>;
  /// relayPrecheck: relayer on, rate limit, budget and the Safe share, and
  /// with `onboard` the hourly onboarding cap (429 / 503).
  precheck(subject: Address, opts?: { onboard?: boolean }): Promise<void>;
  /// enqueueRelay: refuses (429) an `onboard` job past the onboarding cap.
  enqueue(p: RelayPayload): Promise<string>;
  send(args: RelaySendArgs): Promise<RelaySendResult>;
  /// The tx an earlier attempt of this job already broadcast, if any.
  priorTxHash(jobId: string): Promise<Hex | null>;
  recordRedeem(req: { slug: string; address: Address; txHash: Hex }): Promise<{ jusdReceived: number; recorded: boolean }>;
}

async function liveEnv(): Promise<SafeEnv> {
  const chain = await loadChain();
  const pc = chain.publicClient;
  return {
    chainId: chain.chainId,
    jusd: chain.jusdAddr,
    ctf: chain.ctfAddr,
    activeExchange: chain.exchangeAddr,
    legacyExchange: chain.legacyExchangeAddr,
    erc1271Exchange: chain.exchange1271Addr,
    safeFactory: chain.safeFactoryAddr,
    reads: {
      getCode: (address) => pc.getCode({ address }),
      safeNonce: (safe) => pc.readContract({ address: safe, abi: SafeAbi, functionName: "nonce" }),
      safeOwners: (safe) => pc.readContract({ address: safe, abi: SafeAbi, functionName: "getOwners" }),
      safeThreshold: (safe) => pc.readContract({ address: safe, abi: SafeAbi, functionName: "getThreshold" }),
      computeProxyAddress: (factory, owner) =>
        pc.readContract({ address: factory, abi: VerexSafeFactoryAbi, functionName: "computeProxyAddress", args: [owner] }),
      exchangeSafeFactory: (exchange) => pc.readContract({ address: exchange, abi: CTFExchangeAbi, functionName: "getSafeFactory" }),
      positionBalances: (holder, tokenIds) =>
        pc.readContract({
          address: chain.ctfAddr,
          abi: CTF_BALANCE_BATCH_ABI,
          functionName: "balanceOfBatch",
          args: [tokenIds.map(() => holder), [...tokenIds]],
        }),
    },
    market: (slug) =>
      prisma.market.findUnique({
        where: { slug },
        select: { status: true, conditionId: true, yesTokenId: true, noTokenId: true },
      }),
  };
}

const liveDeps: SafeDeps = {
  env: liveEnv,
  precheck: (subject, opts) => relayPrecheck(subject, { kind: "safe", onboard: opts?.onboard }),
  enqueue: (p) => enqueueRelay(p),
  send: (args) => relaySend(args),
  async priorTxHash(jobId) {
    const row = await prisma.chainJob.findUnique({ where: { id: jobId }, select: { result: true } });
    const h = (row?.result as { txHash?: unknown } | null)?.txHash;
    return typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h) ? (h as Hex) : null;
  },
  recordRedeem: (req) => recordExternalRedeem(req),
};

// ── Routes and the RELAY job ────────────────────────────────────────────────

export interface SafeKind {
  register(app: FastifyInstance): void;
  handleRelayJob(payload: RelayPayload, ctx: RelayJobCtx): Promise<Record<string, unknown>>;
}

/// The kind module bound to `deps` (tests pass fakes).
export function makeSafeKind(deps: SafeDeps): SafeKind {
  function register(app: FastifyInstance): void {
    app.post("/relayer/safe/create", async (req, reply) => {
      try {
        const v = await validateCreate(parseCreateBody(req.body), await deps.env());
        // Every createProxy is a new account: the onboarding cap applies.
        await deps.precheck(v.owner, { onboard: true });
        const jobId = await deps.enqueue({
          kind: "safe",
          action: "create",
          subject: v.owner,
          address: v.safe,
          purpose: "create",
          onboard: true,
          body: { owner: v.owner, signature: v.signature },
        });
        return { jobId, safe: v.safe };
      } catch (e) {
        if (!(e instanceof RelayError)) req.log.error(e);
        return replyRelayError(reply, e);
      }
    });

    app.post("/relayer/safe/exec", async (req, reply) => {
      try {
        const v = await validateExec(parseExecBody(req.body), await deps.env());
        await deps.precheck(v.owner);
        const jobId = await deps.enqueue({
          kind: "safe",
          action: "exec",
          subject: v.owner,
          address: v.safe,
          purpose: v.purpose,
          ...(v.slug ? { slug: v.slug } : {}),
          body: { safe: v.safe, tx: v.tx, signature: v.signature, purpose: v.purpose, ...(v.slug ? { slug: v.slug } : {}) },
        });
        return { jobId };
      } catch (e) {
        if (!(e instanceof RelayError)) req.log.error(e);
        return replyRelayError(reply, e);
      }
    });
  }

  async function runCreate(payload: RelayPayload, ctx: RelayJobCtx): Promise<Record<string, unknown>> {
    const body = parseCreateBody(payload.body);
    const env = await deps.env();
    const prior = await deps.priorTxHash(ctx.jobId);
    let factory: Address;
    let safe: Address;
    if (prior) {
      // Resume: the createProxy is out; the Safe may already have code.
      if (!env.safeFactory) throw rejected("Safe trading is not enabled here (no Safe factory in ChainConfig)");
      factory = env.safeFactory;
      safe = getAddress(await env.reads.computeProxyAddress(factory, body.owner));
    } else {
      ({ factory, safe } = await validateCreate(body, env));
    }
    if (!same(payload.subject, body.owner) || !same(payload.address, safe)) {
      throw rejected("RELAY payload doesn't match its body (subject/address)");
    }
    const data = encodeFunctionData({
      abi: VerexSafeFactoryAbi,
      functionName: "createProxy",
      args: [zeroAddress, 0n, zeroAddress, signatureToVrs(body.signature)],
    });
    const r = await deps.send({ kind: "safe", subject: body.owner, request: { to: factory, data }, maxGas: MAX_GAS_SAFE, jobId: ctx.jobId });
    if (r.status !== "success") throw rejected(`createProxy ${r.txHash} reverted`);
    if (isEmptyCode(await env.reads.getCode(safe))) {
      throw rejected(`createProxy ${r.txHash} mined, but ${safe} still has no code`);
    }
    return { txHash: r.txHash, safe, owner: body.owner, gasUsed: r.gasUsed.toString(), resumed: r.resumed };
  }

  async function runExec(payload: RelayPayload, ctx: RelayJobCtx): Promise<Record<string, unknown>> {
    const body = parseExecBody(payload.body);
    const env = await deps.env();
    const prior = await deps.priorTxHash(ctx.jobId);
    let owner: Address;
    if (prior) {
      // Resume: the execTransaction is out and the nonce has moved; only wait.
      if (env.chainId === 0) throw new RelayError("disabled", "trading is disabled in this environment");
      owner = await recoverSafeTxSigner({ safe: body.safe, chainId: env.chainId, tx: body.tx, signature: body.signature });
    } else {
      owner = (await validateExec(body, env)).owner;
    }
    if (!same(payload.subject, owner) || !same(payload.address, body.safe)) {
      throw rejected("RELAY payload doesn't match its body (subject/address)");
    }
    const r = await deps.send({
      kind: "safe",
      subject: owner,
      request: { to: body.safe, data: encodeExecTransaction(body.tx, body.signature) },
      maxGas: MAX_GAS_SAFE,
      jobId: ctx.jobId,
    });
    if (r.status !== "success") throw rejected(`execTransaction ${r.txHash} reverted`);
    const result: Record<string, unknown> = {
      txHash: r.txHash,
      safe: body.safe,
      owner,
      purpose: body.purpose,
      nonce: body.tx.nonce.toString(),
      gasUsed: r.gasUsed.toString(),
      resumed: r.resumed,
    };
    if (body.purpose === "redeem" && body.slug) {
      // The redeem itself is done; a failed record is reported, not retried
      // (the web reports it again: POST /redeem is idempotent on txHash).
      try {
        const rec = await deps.recordRedeem({ slug: body.slug, address: body.safe, txHash: r.txHash });
        result.slug = body.slug;
        result.recorded = rec.recorded;
        result.jusdReceived = rec.jusdReceived;
      } catch (e) {
        result.slug = body.slug;
        result.recorded = false;
        result.recordError = e instanceof Error ? e.message : String(e);
      }
    }
    return result;
  }

  async function handleRelayJob(payload: RelayPayload, ctx: RelayJobCtx): Promise<Record<string, unknown>> {
    switch (payload.action) {
      case "create":
        return runCreate(payload, ctx);
      case "exec":
        return runExec(payload, ctx);
      default:
        throw rejected(`relayer kind "safe" has no action ${JSON.stringify(payload.action)}`);
    }
  }

  return { register, handleRelayJob };
}

const live = makeSafeKind(liveDeps);

/// POST /relayer/safe/create and POST /relayer/safe/exec (relayer/routes.ts).
export function register(app: FastifyInstance): void {
  live.register(app);
}

/// One RELAY job of kind "safe" on the relayer lane (relayer/routes.ts).
export function handleRelayJob(payload: RelayPayload, ctx: RelayJobCtx): Promise<Record<string, unknown>> {
  return live.handleRelayJob(payload, ctx);
}
