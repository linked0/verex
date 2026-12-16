// ERC-4337 paymaster for design C (dec-02-smart-wallets-spec.md §2.5, §2.6,
// §3 WP13, §8 items 6 and 27): the ERC-7677 methods behind POST /aa/paymaster.
//
//   pm_getPaymasterStubData  the allowlist, then a well-formed DUMMY signature
//                            (§8 item 27). It never touches
//                            VEREX_PAYMASTER_SIGNER_KEY and charges nothing; on
//                            chain the dummy fails softly with AA34.
//   pm_getPaymasterData      the allowlist, the gas and fee bounds, the shared
//                            relayer rate limit and budget (charged at maxCost
//                            as a RelayerSpend row {kind:'4337', status:'SIGNED'}),
//                            then P.getHash by eth_call and an EIP-191 signature
//                            of that hash by VEREX_PAYMASTER_SIGNER_KEY.
//
// Gas and fee bounds (Wave 3F, the WP13 review's major defect): the request
// carries no owner signature, so without bounds one request with a 1000 gwei
// maxFeePerGas could charge the whole shared 24-hour budget at maxCost. Every
// gas limit has a fixed cap (MAX_OP_*), their sum stays under the handleOps cap,
// and both fee fields are capped at the node's own maxFeePerGas ×
// PM_FEE_CAP_MULTIPLIER + PM_FEE_CAP_HEADROOM_WEI (assertSponsoredGas). The
// bundler proxy (aa-bundler.ts checkSendable) runs the same bounds again before
// eth_sendUserOperation, in both modes, and so does every self-relay job.
//
// Outstanding charges (Wave 3F round 2): the caps still let one request charge
// up to 2.9M gas × ~6 gwei ≈ 0.0174 ETH, so about 58 requests (one made-up
// owner, ~10 minutes at 6 per minute) would have used up the 1 ETH budget for
// every relay kind. Now:
//   - SIGNED rows that are not settled yet may hold at most dailyGasWei /
//     PM_OUTSTANDING_DIV (10%) together, and at most PM_OUTSTANDING_MAX_ROWS
//     rows (WP14 final review: a 1-wei op made a row nearly free, so the wei
//     share alone let a flood of rows grow the table);
//   - one owner may have at most PM_OUTSTANDING_PER_OWNER SIGNED rows from
//     the last PM_OUTSTANDING_WINDOW_MS, so naming a victim as context.owner
//     can't fill the victim's shared per-minute rate limit;
//   - settleExpiredCharges (run before every charge) settles a SIGNED row once
//     the chain has passed its validUntil: EntryPoint enforces validUntil
//     against block.timestamp, so the op can no longer be included. A
//     UserOperationEvent since the signing block reconciles it (MINED, real
//     cost); without one the row is dropped, and stops counting.
// The outstanding share does NOT protect 7702 and Safe by itself: a reconciled
// (MINED) op leaves it and counts in full against the 24-hour budget, so
// fresh-key sybils can still spend the 4337 share through completed ops; an
// owner proof does not stop this. What does (WP14 final review):
//   - 4337 spends only its own share of the budget (relayer/policy.ts
//     KIND_BUDGET_PCT, 20%), so 7702 and Safe keep theirs whatever 4337 does;
//   - deploy ops (every fresh owner's first op) count against the hourly
//     onboarding cap, VEREX_RELAYER_ONBOARD_PER_HOUR;
//   - floors on the gas limits and the fee (assertSponsoredGas) keep a row
//     from costing next to nothing.
// The budget is read with two SQL aggregates and the rate with the owner's last
// minute (relayer/spend-store.ts); no request loads every row of the day.
//
// What may be sponsored (and nothing else):
//   - the sender is hybridAddressFor(context.owner) (aa-account.ts);
//   - a `factory`, when present, is SimpleFactory with exactly the owner's
//     Hybrid deploy data, and the account has no code yet; without a factory
//     the account must already have code;
//   - callData is one of Hybrid's three execute forms (single tuple,
//     execute(SingleDefault, packed), execute(BatchDefault, Execution[])),
//     canonically encoded, with 1..8 inner calls that send no ETH, each one of:
//       jUSD.approve(B, max)            CTF.setApprovalForAll(B, true)
//       B.cancelOrder(order of sender)  B.incrementNonce()
//       CTF.redeemPositions(jUSD, 0, <RESOLVED market's condition>, [1, 2])
//       jUSD.transfer(owner, x > 0)
//     where B is ChainConfig.exchange1271Addr (the account's exchange whether
//     or not it is the active one, so funds can still come out after a flip).
//
// paymasterAndData (WP2's handoff; VerifyingPaymaster v0.7.0):
//   P ‖ uint128 pmVerificationGas ‖ uint128 pmPostOpGas ‖ abi.encode(uint48 validUntil, uint48 validAfter) ‖ sig65
// and P.getHash hashes the op's gas fields and both paymaster gas limits, so
// the values signed here are the values the op must carry (any later change
// gives AA34). validUntil = now + 300 s, validAfter = 0.
//
// Everything that touches the database, the chain or the key goes through
// AaDeps, so test/aa-paymaster.test.ts runs offline with fakes. aa-bundler.ts
// and relayer/kind-aa.ts build on the same pieces.
//
// Never log, echo or return a key. Messages name variables only.

import {
  concat,
  decodeAbiParameters,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hexToBigInt,
  isAddress,
  keccak256,
  maxUint256,
  numberToHex,
  pad,
  parseAbi,
  parseAbiItem,
  parseAbiParameters,
  parseGwei,
  size,
  slice,
  zeroHash,
  type Address,
  type Hex,
} from "viem";
import { getUserOperationHash, toPackedUserOperation, type PackedUserOperation, type UserOperation } from "viem/account-abstraction";
import { privateKeyToAccount } from "viem/accounts";
import { getCounterfactualAccountData } from "@metamask/smart-accounts-kit/utils";
import type { Implementation } from "@metamask/smart-accounts-kit";
import { CTFExchangeAbi, ENTRY_POINT_07, HYBRID_IMPL, SIMPLE_FACTORY, checksumAddress, isSameAddress } from "@verex/sdk";
import { prisma } from "./db";
import { IS_LOCAL_NODE, loadChain } from "./chain";
import { hybridAddressFor } from "./aa-account";
import {
  BIGINT_MAX,
  MAX_GAS_HANDLE_OPS,
  RelayError,
  allowCall,
  assertBudget,
  assertSubjectDaily,
  checkRate,
  decodeRedeemPositions,
  relayerLimits,
  type RelayerLimits,
  type SpendLike,
  type SpendTotals,
} from "./relayer/policy";
import { spendTotalsSince, subjectSpendsSince } from "./relayer/spend-store";

// ── Constants ───────────────────────────────────────────────────────────────

/// How long a pm_getPaymasterData signature stays valid (spec §2.5).
export const PAYMASTER_VALIDITY_SEC = 300;
/// paymasterVerificationGasLimit signed into every op. WP2 measured 9,530 gas
/// for validatePaymasterUserOp; its end-to-end handleOps passed with 100,000.
export const PM_VERIFICATION_GAS = 100_000n;
/// paymasterPostOpGasLimit by default. VerifyingPaymaster returns an empty
/// context, so EntryPoint v0.7 never calls postOp. VEREX_PM_POSTOP_GAS (decimal,
/// ≤ 200000) overrides it in case the bundler refuses 0 (WP2 open issue).
export const DEFAULT_PM_POSTOP_GAS = 0n;
/// The largest paymasterPostOpGasLimit VEREX_PM_POSTOP_GAS may set.
export const MAX_PM_POSTOP_GAS = 200_000n;
/// Inner calls one UserOp may make.
export const MAX_CALLS_PER_OP = 8;

/// Fixed caps on a sponsored op's own gas limits (Wave 3F). Honest values are
/// far below: Alto 0.0.21 estimates with +30% on verification and +10% on
/// preVerificationGas; the self-relay estimates (aa-bundler.ts SELF_RELAY_GAS)
/// are 1M / 600k / 100k. preVerificationGas is paid in full whatever the op
/// uses, and EntryPoint v0.7 charges 10% of unused call gas, so these caps
/// bound what P really pays, not only the maxCost charged to the budget.
export const MAX_OP_CALL_GAS = 1_000_000n;
export const MAX_OP_VERIFICATION_GAS = 1_500_000n;
export const MAX_OP_PRE_VERIFICATION_GAS = 300_000n;

/// Fee cap (Wave 3F): maxFeePerGas and maxPriorityFeePerGas may each be at
/// most the node's current maxFeePerGas (viem estimateFeesPerGas) ×
/// PM_FEE_CAP_MULTIPLIER + PM_FEE_CAP_HEADROOM_WEI. On the fork the node says
/// about 1 gwei, so the cap is about 6 gwei; Alto's pimlico_getUserOperationGasPrice
/// tiers default to 100% of the same estimate.
export const PM_FEE_CAP_MULTIPLIER = 5n;
export const PM_FEE_CAP_HEADROOM_WEI = parseGwei("1");

/// Floors (WP14 final review): without them an op with 1-wei fees and gas
/// limits of 1 was charged ~100k wei, so the outstanding share held about 1e12
/// rows. maxFeePerGas must be at least the node's maxFeePerGas /
/// PM_FEE_FLOOR_DIV (no bundler would include less). The gas floors sit well
/// below the smallest honest estimates, because PM_OUTSTANDING_MAX_ROWS is
/// what bounds the row flood and they are only a second guard. Alto's
/// estimates in 14C: the deploy op 0xeb6b call / 0x3f4b8 verification; ops on
/// an already-deployed Hybrid account 0x9d46 (40,262) verification and
/// 0x9597 (38,295) call at the lowest. A 50k verification floor refused every
/// op after the deploy (WP14 final verify). The self-relay answers are 600k / 1M.
export const PM_FEE_FLOOR_DIV = 2n;
export const MIN_OP_CALL_GAS = 10_000n;
export const MIN_OP_VERIFICATION_GAS = 30_000n;

/// Outstanding charges (file header): unsettled SIGNED rows may hold at most
/// dailyGasWei / PM_OUTSTANDING_DIV of the shared 24-hour budget at once.
export const PM_OUTSTANDING_DIV = 10n;
/// A SIGNED row whose window this process doesn't know (it was charged before
/// a restart) counts as outstanding only this long after it was created: its
/// validity window plus a minute. Rows charged by this process count until
/// settleExpiredCharges settles them.
export const PM_OUTSTANDING_WINDOW_MS = (PAYMASTER_VALIDITY_SEC + 60) * 1000;
/// SIGNED rows one owner may hold from the last PM_OUTSTANDING_WINDOW_MS. An
/// honest owner has one op in flight at a time; 3 leaves room for a retry or
/// two after a rejected signature prompt.
export const PM_OUTSTANDING_PER_OWNER = 3;
/// Expired SIGNED rows settled per pm_getPaymasterData call, costliest first.
export const PM_SETTLE_BATCH = 20;
/// Unsettled SIGNED rows (the same set as the wei share) the paymaster may have
/// at once, whatever their cost (WP14 final review).
export const PM_OUTSTANDING_MAX_ROWS = 25;
/// How far back deploy charges count against the onboarding cap.
export const PM_ONBOARD_WINDOW_MS = 60 * 60_000;

/// §8 item 27: the stub's constant signature, r ‖ s ‖ v with viem's dummy r
/// (0xff…f000…) and s (0x7aaa…a) and v = 0x1c. (The spec's copy has one 'a' too
/// many, 131 hex digits; this is the 65-byte value WP2's reviewer checked with
/// ecrecover.) Well-formed (s < n/2, recovers to a non-zero address), so a
/// bundler's estimate sees AA34 (soft), never the AA33 revert an all-zero
/// signature gives. It is never a real signature.
export const DUMMY_PAYMASTER_SIGNATURE: Hex =
  "0xfffffffffffffffffffffffffffffff0000000000000000000000000000000007aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1c";

/// ERC-7579 mode words Hybrid accepts here: call type single/batch, exec type
/// default (revert on failure), no selector, no payload.
export const MODE_SINGLE_DEFAULT: Hex = zeroHash;
export const MODE_BATCH_DEFAULT: Hex = "0x0100000000000000000000000000000000000000000000000000000000000000";

const HYBRID_EXECUTE_ABI = parseAbi([
  "function execute((address target, uint256 value, bytes callData) execution)",
  "function execute(bytes32 mode, bytes executionCalldata)",
]);
const EXECUTIONS_PARAMS = parseAbiParameters("(address target, uint256 value, bytes callData)[]");
const VALIDITY_PARAMS = parseAbiParameters("uint48 validUntil, uint48 validAfter");
const HASH_PARAMS = parseAbiParameters(
  "address, uint256, bytes32, bytes32, bytes32, uint256, uint256, bytes32, uint256, address, uint48, uint48",
);

/// VerexPaymaster (VerifyingPaymaster v0.7.0): the two views the API reads.
export const PAYMASTER_ABI = parseAbi([
  "function getHash((address sender, uint256 nonce, bytes initCode, bytes callData, bytes32 accountGasLimits, uint256 preVerificationGas, bytes32 gasFees, bytes paymasterAndData, bytes signature) userOp, uint48 validUntil, uint48 validAfter) view returns (bytes32)",
  "function verifyingSigner() view returns (address)",
]);

// ── JSON-RPC errors ─────────────────────────────────────────────────────────

/// An answer for the JSON-RPC `error` member. RelayErrors are mapped by
/// rpcErrorOf; anything else is an internal error.
export class AaRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AaRpcError";
  }
}

/// ERC-4337 bundler codes where one fits: -32501 rejected by the paymaster
/// (our allowlist), -32504 throttled (rate limit / budget). The relayer's own
/// code rides along in `data.code`, which the web maps to its relay.* texts.
const RPC_CODE: Record<RelayError["code"], number> = {
  rejected: -32501,
  rateLimited: -32504,
  budgetExhausted: -32504,
  disabled: -32000,
};

export function rpcErrorOf(e: unknown): { code: number; message: string; data?: unknown } {
  if (e instanceof AaRpcError) return { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) };
  if (e instanceof RelayError) return { code: RPC_CODE[e.code], message: e.message, data: { code: e.code, status: e.statusCode } };
  const err = e as { shortMessage?: unknown; message?: unknown } | null;
  const message = typeof err?.shortMessage === "string" ? err.shortMessage : typeof err?.message === "string" ? err.message : String(e);
  return { code: -32603, message: message.split("\n")[0]!.slice(0, 300) };
}

const invalidParams = (message: string) => new AaRpcError(-32602, message);
const reject = (message: string) => new RelayError("rejected", message);

// ── The UserOperation as it arrives (v0.7, unpacked, hex strings) ───────────

export interface ParsedUserOp {
  sender: Address;
  nonce: bigint;
  factory: Address | null;
  factoryData: Hex | null;
  callData: Hex;
  callGasLimit: bigint | null;
  verificationGasLimit: bigint | null;
  preVerificationGas: bigint | null;
  maxFeePerGas: bigint | null;
  maxPriorityFeePerGas: bigint | null;
  paymaster: Address | null;
  paymasterVerificationGasLimit: bigint | null;
  paymasterPostOpGasLimit: bigint | null;
  paymasterData: Hex | null;
  signature: Hex | null;
}

const HEX_RE = /^0x[0-9a-fA-F]*$/;
const QTY_RE = /^0x[0-9a-fA-F]{1,64}$/;

function hexField(o: Record<string, unknown>, k: string, required: boolean): Hex | null {
  const v = o[k];
  if (v === undefined || v === null) {
    if (required) throw invalidParams(`userOp.${k} is required`);
    return null;
  }
  if (typeof v !== "string" || !HEX_RE.test(v) || v.length % 2 !== 0) throw invalidParams(`userOp.${k} is not 0x-hex bytes`);
  return v.toLowerCase() as Hex;
}

function qtyField(o: Record<string, unknown>, k: string, required: boolean): bigint | null {
  const v = o[k];
  if (v === undefined || v === null) {
    if (required) throw invalidParams(`userOp.${k} is required`);
    return null;
  }
  if (typeof v !== "string" || !QTY_RE.test(v)) throw invalidParams(`userOp.${k} is not a hex quantity`);
  return BigInt(v);
}

function addrField(o: Record<string, unknown>, k: string, required: boolean): Address | null {
  const v = o[k];
  if (v === undefined || v === null) {
    if (required) throw invalidParams(`userOp.${k} is required`);
    return null;
  }
  if (typeof v !== "string" || !isAddress(v, { strict: false })) throw invalidParams(`userOp.${k} is not an address`);
  return getAddress(v);
}

/// An ERC-4337 v0.7 RPC UserOperation → typed fields. v0.6 fields (initCode,
/// paymasterAndData) and a 7702 authorization are refused: Hybrid accounts on
/// EntryPoint v0.7 never carry them.
export function parseRpcUserOp(raw: unknown): ParsedUserOp {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalidParams("userOp must be an object");
  const o = raw as Record<string, unknown>;
  for (const k of ["initCode", "paymasterAndData", "eip7702Auth"]) {
    if (o[k] !== undefined && o[k] !== null && o[k] !== "0x") throw invalidParams(`userOp.${k} is not accepted (EntryPoint v0.7 Hybrid accounts only)`);
  }
  const factory = addrField(o, "factory", false);
  const factoryData = hexField(o, "factoryData", false);
  if ((factory === null) !== (factoryData === null || factoryData === "0x")) {
    throw invalidParams("userOp.factory and userOp.factoryData go together");
  }
  return {
    sender: addrField(o, "sender", true)!,
    nonce: qtyField(o, "nonce", true)!,
    factory,
    factoryData: factory ? factoryData : null,
    callData: hexField(o, "callData", true)!,
    callGasLimit: qtyField(o, "callGasLimit", false),
    verificationGasLimit: qtyField(o, "verificationGasLimit", false),
    preVerificationGas: qtyField(o, "preVerificationGas", false),
    maxFeePerGas: qtyField(o, "maxFeePerGas", false),
    maxPriorityFeePerGas: qtyField(o, "maxPriorityFeePerGas", false),
    paymaster: addrField(o, "paymaster", false),
    paymasterVerificationGasLimit: qtyField(o, "paymasterVerificationGasLimit", false),
    paymasterPostOpGasLimit: qtyField(o, "paymasterPostOpGasLimit", false),
    paymasterData: hexField(o, "paymasterData", false),
    signature: hexField(o, "signature", false),
  };
}

/// The op as viem's UserOperation (v0.7), missing gas fields as 0.
export function toViemUserOp(op: ParsedUserOp): UserOperation<"0.7"> {
  return {
    sender: op.sender,
    nonce: op.nonce,
    ...(op.factory && op.factoryData ? { factory: op.factory, factoryData: op.factoryData } : {}),
    callData: op.callData,
    callGasLimit: op.callGasLimit ?? 0n,
    verificationGasLimit: op.verificationGasLimit ?? 0n,
    preVerificationGas: op.preVerificationGas ?? 0n,
    maxFeePerGas: op.maxFeePerGas ?? 0n,
    maxPriorityFeePerGas: op.maxPriorityFeePerGas ?? 0n,
    ...(op.paymaster
      ? {
          paymaster: op.paymaster,
          paymasterVerificationGasLimit: op.paymasterVerificationGasLimit ?? 0n,
          paymasterPostOpGasLimit: op.paymasterPostOpGasLimit ?? 0n,
          paymasterData: op.paymasterData ?? "0x",
        }
      : {}),
    signature: op.signature ?? "0x",
  };
}

/// The EntryPoint v0.7 userOpHash (covers paymasterAndData, not the account's
/// signature). Lowercase.
export function userOpHashOf(op: ParsedUserOp, chainId: number): Hex {
  return getUserOperationHash({
    chainId,
    entryPointAddress: ENTRY_POINT_07,
    entryPointVersion: "0.7",
    userOperation: toViemUserOp(op),
  }).toLowerCase() as Hex;
}

// ── Hybrid callData → inner calls ───────────────────────────────────────────

export interface InnerCall {
  to: Address;
  value: bigint;
  data: Hex;
}

export type DecodedCalls = { ok: true; calls: InnerCall[] } | { ok: false; reason: string };

/// The inner calls of a Hybrid `execute`. Only the three forms the MetaMask
/// kit emits are accepted, and only when re-encoding gives back the exact
/// bytes: a non-canonical encoding could decode to one thing here and to
/// another in the account's assembly decoder.
export function decodeHybridCalls(callData: Hex): DecodedCalls {
  let decoded: { functionName: string; args: readonly unknown[] };
  try {
    decoded = decodeFunctionData({ abi: HYBRID_EXECUTE_ABI, data: callData }) as typeof decoded;
  } catch {
    return { ok: false, reason: "callData is not a Hybrid execute(...) call" };
  }
  const lower = callData.toLowerCase();
  const fail = (reason: string): DecodedCalls => ({ ok: false, reason });

  if (decoded.args.length === 1) {
    // execute((target, value, callData)) — the kit's form for one call.
    const ex = decoded.args[0] as { target: Address; value: bigint; callData: Hex };
    const again = encodeFunctionData({ abi: HYBRID_EXECUTE_ABI, functionName: "execute", args: [ex] });
    if (again.toLowerCase() !== lower) return fail("callData is not canonically encoded");
    return { ok: true, calls: [{ to: getAddress(ex.target), value: ex.value, data: ex.callData }] };
  }

  const [mode, executionCalldata] = decoded.args as [Hex, Hex];
  const again = encodeFunctionData({ abi: HYBRID_EXECUTE_ABI, functionName: "execute", args: [mode, executionCalldata] });
  if (again.toLowerCase() !== lower) return fail("callData is not canonically encoded");

  if (mode.toLowerCase() === MODE_SINGLE_DEFAULT) {
    // ERC-7579 single: target (20) ‖ value (32) ‖ callData.
    if (size(executionCalldata) < 52) return fail("single execution is shorter than target ‖ value");
    return {
      ok: true,
      calls: [
        {
          to: getAddress(slice(executionCalldata, 0, 20)),
          value: hexToBigInt(slice(executionCalldata, 20, 52)),
          data: size(executionCalldata) > 52 ? slice(executionCalldata, 52) : "0x",
        },
      ],
    };
  }
  if (mode.toLowerCase() === MODE_BATCH_DEFAULT) {
    let executions: readonly { target: Address; value: bigint; callData: Hex }[];
    try {
      [executions] = decodeAbiParameters(EXECUTIONS_PARAMS, executionCalldata);
    } catch {
      return fail("batch executions do not decode");
    }
    if (encodeAbiParameters(EXECUTIONS_PARAMS, [executions]).toLowerCase() !== executionCalldata.toLowerCase()) {
      return fail("batch executions are not canonically encoded");
    }
    return { ok: true, calls: executions.map((e) => ({ to: getAddress(e.target), value: e.value, data: e.callData })) };
  }
  return fail(`execute mode ${mode} is not single/batch default`);
}

// ── The allowlist ───────────────────────────────────────────────────────────

/// The chain facts the allowlist and the signer need.
export interface AaChain {
  chainId: number;
  jusd: Address;
  ctf: Address;
  /// Exchange B, the only approve / operator / cancel target for an account.
  exchange1271: Address;
  /// VerexPaymaster P.
  paymaster: Address;
  /// ChainConfig.operator (never a sponsor signer).
  operator: Address;
}

export interface CallCtx {
  jusd: Address;
  ctf: Address;
  exchange1271: Address;
  owner: Address;
  sender: Address;
  resolvedConditionIds: Iterable<string>;
}

/// Why `call` may not be sponsored, or null when it may.
export function callRefusal(call: InnerCall, ctx: CallCtx): string | null {
  if (call.value !== 0n) return "a sponsored call may not send ETH";
  if (isSameAddress(call.to, ctx.exchange1271)) {
    let d: { functionName: string; args?: readonly unknown[] };
    try {
      d = decodeFunctionData({ abi: CTFExchangeAbi, data: call.data }) as typeof d;
    } catch {
      return `only cancelOrder and incrementNonce are allowed on exchange B ${ctx.exchange1271}`;
    }
    if (d.functionName === "incrementNonce") return null;
    if (d.functionName === "cancelOrder") {
      const order = d.args?.[0] as { maker?: string } | undefined;
      if (!order?.maker || !isSameAddress(order.maker, ctx.sender)) return "cancelOrder is allowed only for the account's own order";
      return null;
    }
    return `only cancelOrder and incrementNonce are allowed on exchange B, not ${d.functionName}`;
  }
  const v = allowCall(call, {
    jusd: ctx.jusd,
    ctf: ctx.ctf,
    activeExchange: ctx.exchange1271,
    owner: ctx.owner,
    resolvedConditionIds: ctx.resolvedConditionIds,
  });
  if (!v.ok) return v.reason;
  if (v.call.kind === "approve" && v.call.amount !== maxUint256) return "jUSD approve to exchange B must be for the max amount";
  return null;
}

/// What the allowlist needs from the outside world.
export interface AllowlistDeps {
  getCode(address: Address): Promise<Hex | undefined>;
  /// The subset of `ids` that are RESOLVED markets' conditions.
  resolvedConditionIds(ids: readonly Hex[]): Promise<string[]>;
}

export interface SponsorCheck {
  owner: Address;
  sender: Address;
  deploys: boolean;
  calls: InnerCall[];
}

const factoryDataCache = new Map<string, Hex>();

/// SimpleFactory's deploy data for the owner's Hybrid account (deployParams
/// [owner, [], [], []], salt "0x"; spec T12). Offline.
export async function hybridFactoryData(owner: Address): Promise<Hex> {
  const key = owner.toLowerCase();
  const hit = factoryDataCache.get(key);
  if (hit) return hit;
  const { factoryData } = await getCounterfactualAccountData({
    factory: SIMPLE_FACTORY,
    implementations: { HybridDeleGatorImpl: HYBRID_IMPL } as Parameters<typeof getCounterfactualAccountData>[0]["implementations"],
    implementation: "Hybrid" as Implementation.Hybrid,
    deployParams: [checksumAddress(owner), [], [], []],
    deploySalt: "0x",
  });
  const data = factoryData.toLowerCase() as Hex;
  factoryDataCache.set(key, data);
  return data;
}

const isEmptyCode = (code: Hex | undefined | null) => !code || code === "0x";

/// The allowlist (file header). Throws RelayError("rejected") with the reason.
export async function checkSponsorable(
  op: ParsedUserOp,
  ownerRaw: unknown,
  chain: AaChain,
  deps: AllowlistDeps,
): Promise<SponsorCheck> {
  if (typeof ownerRaw !== "string" || !isAddress(ownerRaw, { strict: false })) {
    throw reject("context.owner (the EOA that controls the account) is required");
  }
  const owner = getAddress(ownerRaw);
  if (isSameAddress(owner, chain.operator)) throw reject("the operator is never a smart-account owner");
  const expected = await hybridAddressFor(owner);
  if (!isSameAddress(op.sender, expected)) {
    throw reject(`sender ${op.sender} is not ${owner}'s Hybrid account ${expected}`);
  }

  const code = await deps.getCode(op.sender);
  let deploys = false;
  if (op.factory) {
    if (!isSameAddress(op.factory, SIMPLE_FACTORY)) throw reject(`factory must be SimpleFactory ${SIMPLE_FACTORY}`);
    if ((op.factoryData ?? "0x").toLowerCase() !== (await hybridFactoryData(owner))) {
      throw reject("factoryData is not the owner's Hybrid deploy (deployParams [owner,[],[],[]], salt 0x)");
    }
    if (!isEmptyCode(code)) throw reject(`account ${op.sender} is already deployed; drop factory/factoryData`);
    deploys = true;
  } else if (isEmptyCode(code)) {
    throw reject(`account ${op.sender} is not deployed; the first UserOp must deploy it (factory)`);
  }

  const decoded = decodeHybridCalls(op.callData);
  if (!decoded.ok) throw reject(decoded.reason);
  const { calls } = decoded;
  if (calls.length === 0) throw reject("no calls to sponsor");
  if (calls.length > MAX_CALLS_PER_OP) throw reject(`at most ${MAX_CALLS_PER_OP} calls per UserOp`);

  const redeemIds: Hex[] = [];
  for (const c of calls) {
    if (!isSameAddress(c.to, chain.ctf)) continue;
    const r = decodeRedeemPositions(c.data);
    if (r) redeemIds.push(r.conditionId);
  }
  const resolved = redeemIds.length > 0 ? await deps.resolvedConditionIds(redeemIds) : [];

  const ctx: CallCtx = {
    jusd: chain.jusd,
    ctf: chain.ctf,
    exchange1271: chain.exchange1271,
    owner,
    sender: op.sender,
    resolvedConditionIds: resolved,
  };
  calls.forEach((c, i) => {
    const why = callRefusal(c, ctx);
    if (why) throw reject(calls.length > 1 ? `call ${i}: ${why}` : why);
  });
  return { owner, sender: op.sender, deploys, calls };
}

// ── Hash and paymasterData ──────────────────────────────────────────────────

/// P.getHash computed locally (VerifyingPaymaster v0.7.0, WP2's handoff). The
/// API signs the eth_call answer and refuses when the two differ.
export function paymasterHashLocal(
  op: PackedUserOperation,
  chainId: number,
  paymaster: Address,
  validUntil: number,
  validAfter: number,
): Hex {
  if (size(op.paymasterAndData) < 52) throw new Error("paymasterAndData needs at least P ‖ uint128 ‖ uint128");
  return keccak256(
    encodeAbiParameters(HASH_PARAMS, [
      op.sender,
      op.nonce,
      keccak256(op.initCode),
      keccak256(op.callData),
      op.accountGasLimits,
      hexToBigInt(slice(op.paymasterAndData, 20, 52)),
      op.preVerificationGas,
      op.gasFees,
      BigInt(chainId),
      paymaster,
      validUntil,
      validAfter,
    ]),
  );
}

/// paymasterData (after the 52-byte P ‖ gas prefix): the window, then the signature.
export function encodePaymasterData(validUntil: number, validAfter: number, signature: Hex): Hex {
  return concat([encodeAbiParameters(VALIDITY_PARAMS, [validUntil, validAfter]), signature]);
}

export function decodePaymasterData(data: Hex): { validUntil: number; validAfter: number; signature: Hex } | null {
  if (size(data) !== 64 + 65 && size(data) !== 64 + 64) return null;
  const [validUntil, validAfter] = decodeAbiParameters(VALIDITY_PARAMS, slice(data, 0, 64));
  return { validUntil, validAfter, signature: slice(data, 64) };
}

/// VEREX_PM_POSTOP_GAS, else 0.
export function pmPostOpGas(env: Record<string, string | undefined> = process.env): bigint {
  const raw = env.VEREX_PM_POSTOP_GAS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_PM_POSTOP_GAS;
  const v = BigInt(raw);
  return v <= MAX_PM_POSTOP_GAS ? v : DEFAULT_PM_POSTOP_GAS;
}

// ── Gas and fee bounds (pm_getPaymasterData, eth_sendUserOperation) ─────────

/// The node's fee estimate (viem estimateFeesPerGas).
export interface NodeFees {
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/// The highest maxFeePerGas / maxPriorityFeePerGas Verex sponsors right now.
export function paymasterFeeCap(node: NodeFees): bigint {
  return node.maxFeePerGas * PM_FEE_CAP_MULTIPLIER + PM_FEE_CAP_HEADROOM_WEI;
}

/// Every gas and fee field of an op as it will be sent (paymaster gas included).
export interface SponsoredGas {
  callGasLimit: bigint;
  verificationGasLimit: bigint;
  preVerificationGas: bigint;
  paymasterVerificationGasLimit: bigint;
  paymasterPostOpGasLimit: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

/// The bounds on what one sponsored op may cost (file header): each gas limit
/// under its fixed cap, the sum under the handleOps cap, then both fee fields
/// under the node-relative fee cap and priority ≤ maxFee. The gas checks are
/// offline, and so are the floors on callGasLimit and verificationGasLimit;
/// the node is read through `nodeFees` only when they pass, for the fee cap
/// and the fee floor (node's maxFeePerGas / PM_FEE_FLOOR_DIV). Returns
/// the total gas and the maxCost (total × maxFeePerGas) the budget is charged.
/// Throws RelayError("rejected").
export async function assertSponsoredGas(
  g: SponsoredGas,
  nodeFees: () => Promise<NodeFees>,
): Promise<{ totalGas: bigint; maxCostWei: bigint }> {
  const caps: [keyof SponsoredGas, bigint][] = [
    ["callGasLimit", MAX_OP_CALL_GAS],
    ["verificationGasLimit", MAX_OP_VERIFICATION_GAS],
    ["preVerificationGas", MAX_OP_PRE_VERIFICATION_GAS],
    ["paymasterVerificationGasLimit", PM_VERIFICATION_GAS],
    ["paymasterPostOpGasLimit", MAX_PM_POSTOP_GAS],
  ];
  for (const [k, cap] of caps) {
    if (g[k] > cap) throw reject(`userOp.${k} ${g[k]} is above the cap for a sponsored op (${cap})`);
  }
  if (g.callGasLimit < MIN_OP_CALL_GAS) {
    throw reject(`userOp.callGasLimit ${g.callGasLimit} is below the floor for a sponsored op (${MIN_OP_CALL_GAS})`);
  }
  if (g.verificationGasLimit < MIN_OP_VERIFICATION_GAS) {
    throw reject(`userOp.verificationGasLimit ${g.verificationGasLimit} is below the floor for a sponsored op (${MIN_OP_VERIFICATION_GAS})`);
  }
  const totalGas = g.callGasLimit + g.verificationGasLimit + g.preVerificationGas + g.paymasterVerificationGasLimit + g.paymasterPostOpGasLimit;
  if (totalGas > MAX_GAS_HANDLE_OPS) {
    throw reject(`the op's gas limits add up to ${totalGas}; the cap for a sponsored op is ${MAX_GAS_HANDLE_OPS}`);
  }

  const node = await nodeFees();
  const cap = paymasterFeeCap(node);
  const why = `the paymaster's cap ${cap} wei (the node's maxFeePerGas ${node.maxFeePerGas} × ${PM_FEE_CAP_MULTIPLIER} + ${PM_FEE_CAP_HEADROOM_WEI})`;
  if (g.maxFeePerGas > cap) throw reject(`maxFeePerGas ${g.maxFeePerGas} wei is above ${why}`);
  if (g.maxPriorityFeePerGas > cap) throw reject(`maxPriorityFeePerGas ${g.maxPriorityFeePerGas} wei is above ${why}`);
  if (g.maxPriorityFeePerGas > g.maxFeePerGas) throw reject("maxPriorityFeePerGas exceeds maxFeePerGas");
  const floor = node.maxFeePerGas / PM_FEE_FLOOR_DIV;
  if (g.maxFeePerGas < floor) {
    throw reject(
      `maxFeePerGas ${g.maxFeePerGas} wei is below half the node's maxFeePerGas ${node.maxFeePerGas} (${floor} wei); no bundler would include it`,
    );
  }

  const maxCostWei = totalGas * g.maxFeePerGas;
  if (maxCostWei > BIGINT_MAX) throw reject(`max cost ${maxCostWei} wei is beyond what the relayer records`);
  return { totalGas, maxCostWei };
}

// ── Dependencies ────────────────────────────────────────────────────────────

/// Signs P's hash. Built from VEREX_PAYMASTER_SIGNER_KEY only when
/// pm_getPaymasterData has passed every check (never for the stub).
export interface PaymasterSigner {
  address: Address;
  /// EIP-191 personal_sign of the raw 32-byte hash (signMessage({raw})).
  signHash(hash: Hex): Promise<Hex>;
}

/// What pm_getPaymasterData charges: the row, plus the window it signed and
/// the latest block when it signed (null when the node didn't say), which
/// settleExpiredCharges needs to settle it early.
export interface ChargeRequest {
  subject: Address;
  maxCostWei: bigint;
  validUntil: number;
  signedAtBlock: bigint | null;
  /// The op deploys the account (a new owner): it counts against the hourly
  /// onboarding cap (SponsorLedger.deploysSince) until it is released.
  deploys: boolean;
}

/// A SIGNED row whose window has closed on chain (SponsorLedger.expiredSigned).
export interface ExpiredCharge {
  id: string;
  /// Null only when attaching the hash failed after signing.
  userOpHash: Hex | null;
  /// The latest block when it was signed: the op can't be in an earlier one.
  signedAtBlock: bigint;
}

/// Unsettled sponsorship (pm_getPaymasterData's outstanding checks).
export interface OutstandingCharges {
  /// maxCostWei summed over 4337 SIGNED rows that still count (see
  /// PM_OUTSTANDING_WINDOW_MS).
  wei: bigint;
  /// How many rows `wei` sums (PM_OUTSTANDING_MAX_ROWS).
  rows: number;
  /// The subject's 4337 SIGNED rows created in the window.
  ofSubject: number;
}

/// The sponsorship ledger: RelayerSpend rows (§8 item 6) and the queued RELAY
/// jobs the shared rate limit also counts.
export interface SponsorLedger {
  /// What the last `ms` milliseconds spent, in total and per kind (SQL
  /// aggregates; no row is loaded).
  spentSince(ms: number): Promise<SpendTotals>;
  /// `subject`'s RelayerSpend rows from the last `ms` milliseconds (every
  /// kind), for the shared per-minute rate limit and the per-owner daily cap
  /// (called with the last 24 hours).
  subjectSpends(subject: Address, ms: number): Promise<SpendLike[]>;
  /// Deploy charges (ChargeRequest.deploys) from the last `ms` milliseconds
  /// that were not released.
  deploysSince(ms: number): Promise<number>;
  /// RELAY jobs for `subject` that are queued and not broadcast yet.
  queuedRelays(subject: Address): Promise<number>;
  /// Unsettled 4337 SIGNED charges: every row this ledger charged and hasn't
  /// settled (within 24 h), plus rows of unknown window from the last
  /// `windowMs`; and how many of the latter belong to `subject`.
  outstanding(subject: Address, windowMs: number): Promise<OutstandingCharges>;
  /// Write {kind:'4337', subject, status:'SIGNED', maxCostWei}; returns its id.
  /// Remembers validUntil and signedAtBlock (when known) for expiredSigned.
  charge(row: ChargeRequest): Promise<string>;
  /// SIGNED rows this ledger charged whose validUntil < `chainNowSec` (the
  /// latest block's timestamp), costliest first, at most `limit`.
  expiredSigned(chainNowSec: number, limit: number): Promise<ExpiredCharge[]>;
  /// Set the row's userOpHash. "duplicate": another row already holds this
  /// hash (the identical op was signed before), so this charge is redundant.
  attachUserOpHash(id: string, userOpHash: Hex): Promise<"ok" | "duplicate">;
  /// Drop a SIGNED charge whose signature was never produced, or can no
  /// longer be used (settleExpiredCharges). A row reconciled meanwhile stays.
  release(id: string): Promise<void>;
  findByUserOpHash(userOpHash: Hex): Promise<{ subject: string; status: string } | null>;
  /// The op mined: record the real cost (EntryPoint's actualGasCost).
  reconcile(userOpHash: Hex, actual: { gasCostWei: bigint; gasUsed: bigint }): Promise<void>;
}

export interface AaDeps extends AllowlistDeps {
  now(): number;
  /// The latest block's timestamp (seconds). The window starts at the later of
  /// this and now(), so a fork whose clock runs ahead never sees an op as
  /// already expired (AA32). Optional: tests leave it out.
  blockTimestamp?(): Promise<number>;
  /// Throws RelayError("disabled") when 4337 is off here.
  chain(): Promise<AaChain>;
  /// eth_call P.getHash(op, validUntil, validAfter).
  getHash(paymaster: Address, op: PackedUserOperation, validUntil: number, validAfter: number): Promise<Hex>;
  /// eth_call P.verifyingSigner().
  verifyingSigner(paymaster: Address): Promise<Address>;
  /// The node's current fees (estimateFeesPerGas): the base of the fee cap,
  /// and the self-relay answer to pimlico_getUserOperationGasPrice.
  feesPerGas(): Promise<NodeFees>;
  /// The latest block's number and timestamp. Optional (tests may leave it
  /// out): without it no charge records a signing block, and none is settled
  /// before it ages out of the 24-hour budget.
  latestBlock?(): Promise<{ number: bigint; timestamp: number }>;
  /// EntryPoint v0.7's UserOperationEvent for `userOpHash` in blocks
  /// [fromBlock, toBlock], or null. Optional, like latestBlock.
  userOpEvent?(userOpHash: Hex, fromBlock: bigint, toBlock: bigint): Promise<{ actualGasCost: bigint; actualGasUsed: bigint } | null>;
  /// The signing key. Only pm_getPaymasterData calls this.
  loadSigner(): PaymasterSigner;
  limits(): RelayerLimits & { pmPostOpGas: bigint };
  ledger: SponsorLedger;
}

// ── The two ERC-7677 methods ────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60_000;

/// "Now" for a paymaster window: the later of the wall clock and the chain's.
export async function windowNowSec(deps: Pick<AaDeps, "now" | "blockTimestamp">): Promise<number> {
  const wall = Math.floor(deps.now() / 1000);
  if (!deps.blockTimestamp) return wall;
  const chain = await deps.blockTimestamp().catch(() => 0);
  return Math.max(wall, chain);
}

export interface PaymasterRequest {
  op: ParsedUserOp;
  context: Record<string, unknown>;
  chain: AaChain;
}

/// [userOp, entryPoint, chainId, context] → checked pieces.
async function readPaymasterParams(params: unknown, deps: AaDeps): Promise<PaymasterRequest> {
  if (!Array.isArray(params) || params.length < 3) {
    throw invalidParams("expected params [userOp, entryPoint, chainId, context]");
  }
  const [rawOp, entryPoint, chainIdHex, context] = params;
  const chain = await deps.chain();
  if (typeof entryPoint !== "string" || !isSameAddress(entryPoint, ENTRY_POINT_07)) {
    throw invalidParams(`entryPoint must be EntryPoint v0.7 ${ENTRY_POINT_07}`);
  }
  if (typeof chainIdHex !== "string" || !QTY_RE.test(chainIdHex) || Number(BigInt(chainIdHex)) !== chain.chainId) {
    throw invalidParams(`chainId must be ${numberToHex(chain.chainId)}`);
  }
  const ctx = context && typeof context === "object" && !Array.isArray(context) ? (context as Record<string, unknown>) : {};
  return { op: parseRpcUserOp(rawOp), context: ctx, chain };
}

export interface StubDataResult {
  sponsor: { name: string };
  paymaster: Address;
  paymasterData: Hex;
  paymasterVerificationGasLimit: Hex;
  paymasterPostOpGasLimit: Hex;
  isFinal: false;
}

/// pm_getPaymasterStubData: the allowlist (so a refused op fails before the
/// owner signs anything), then the constant dummy signature. No charge, and
/// the signing key is never loaded (§8 item 27).
export async function pmGetPaymasterStubData(params: unknown, deps: AaDeps): Promise<StubDataResult> {
  const { op, context, chain } = await readPaymasterParams(params, deps);
  await checkSponsorable(op, context.owner, chain, deps);
  const validUntil = (await windowNowSec(deps)) + PAYMASTER_VALIDITY_SEC;
  return {
    sponsor: { name: "Verex" },
    paymaster: chain.paymaster,
    paymasterData: encodePaymasterData(validUntil, 0, DUMMY_PAYMASTER_SIGNATURE),
    paymasterVerificationGasLimit: numberToHex(PM_VERIFICATION_GAS),
    paymasterPostOpGasLimit: numberToHex(deps.limits().pmPostOpGas),
    isFinal: false,
  };
}

export interface PaymasterDataResult {
  paymaster: Address;
  paymasterData: Hex;
  paymasterVerificationGasLimit: Hex;
  paymasterPostOpGasLimit: Hex;
  /// Not part of ERC-7677; for logs and the e2e.
  userOpHash: Hex;
  validUntil: number;
}

export interface SettleOutcome {
  /// Reconciled from their UserOperationEvent (MINED, real cost).
  mined: number;
  /// Dropped: the window closed on chain and the op was never included.
  dropped: number;
  /// Left as they were because the node didn't answer (tried again next time).
  kept: number;
}

/// Settle the SIGNED charges whose window has closed on chain (file header):
/// `head` is the latest block, so no block from now on can include an op with
/// validUntil < head.timestamp (EntryPoint v0.7 refuses only block.timestamp >
/// validUntil with AA32; at validUntil == head.timestamp a later block with the
/// same timestamp, common on the fork, can still include it), and blocks
/// [signedAtBlock, head.number] are searched
/// for its UserOperationEvent. Found: reconciled. Not found: dropped. A node
/// error keeps the row for the next call.
export async function settleExpiredCharges(
  deps: Pick<AaDeps, "userOpEvent" | "ledger">,
  head: { number: bigint; timestamp: number },
): Promise<SettleOutcome> {
  const out: SettleOutcome = { mined: 0, dropped: 0, kept: 0 };
  if (!deps.userOpEvent) return out;
  for (const c of await deps.ledger.expiredSigned(head.timestamp, PM_SETTLE_BATCH)) {
    if (!c.userOpHash) {
      // Signed, but the hash never reached the row, so the signature never
      // reached the caller either: nothing can use it.
      await deps.ledger.release(c.id);
      out.dropped++;
      continue;
    }
    let event: { actualGasCost: bigint; actualGasUsed: bigint } | null;
    try {
      event = await deps.userOpEvent(c.userOpHash, c.signedAtBlock, head.number);
    } catch {
      out.kept++;
      continue;
    }
    if (event) {
      await deps.ledger.reconcile(c.userOpHash, { gasCostWei: event.actualGasCost, gasUsed: event.actualGasUsed });
      out.mined++;
    } else {
      await deps.ledger.release(c.id);
      out.dropped++;
    }
  }
  return out;
}

/// Serializes the rate/budget check with the charge, so two parallel requests
/// can't both pass on the same headroom (one API process).
let chargeQueue: Promise<unknown> = Promise.resolve();
function serially<T>(fn: () => Promise<T>): Promise<T> {
  const run = chargeQueue.then(fn, fn);
  chargeQueue = run.catch(() => undefined);
  return run;
}

/// pm_getPaymasterData: the allowlist, gas bounds, rate limit and budget
/// (charged at maxCost), then P's hash by eth_call and the signature.
export async function pmGetPaymasterData(params: unknown, deps: AaDeps): Promise<PaymasterDataResult> {
  const { op, context, chain } = await readPaymasterParams(params, deps);
  const check = await checkSponsorable(op, context.owner, chain, deps);
  const owner = check.owner;

  // Gas and fees: every field present, each under its cap, the total under the
  // handleOps cap, fees under the node-relative cap, the cost representable in
  // RelayerSpend (assertSponsoredGas). Nothing is charged or signed before.
  const need = (v: bigint | null, k: string, min: bigint) => {
    if (v === null || v < min) throw reject(`userOp.${k} must be set${min > 0n ? " and positive" : ""} before pm_getPaymasterData`);
    return v;
  };
  const callGasLimit = need(op.callGasLimit, "callGasLimit", 1n);
  const verificationGasLimit = need(op.verificationGasLimit, "verificationGasLimit", 1n);
  const preVerificationGas = need(op.preVerificationGas, "preVerificationGas", 0n);
  const maxFeePerGas = need(op.maxFeePerGas, "maxFeePerGas", 1n);
  const maxPriorityFeePerGas = need(op.maxPriorityFeePerGas, "maxPriorityFeePerGas", 0n);
  const limits = deps.limits();
  const pmVer = PM_VERIFICATION_GAS;
  const pmPost = limits.pmPostOpGas;
  const { maxCostWei } = await assertSponsoredGas(
    {
      callGasLimit,
      verificationGasLimit,
      preVerificationGas,
      paymasterVerificationGasLimit: pmVer,
      paymasterPostOpGasLimit: pmPost,
      maxFeePerGas,
      maxPriorityFeePerGas,
    },
    () => deps.feesPerGas(),
  );

  // The op exactly as it will be sent, with the paymaster's gas fields.
  const signed: ParsedUserOp = {
    ...op,
    callGasLimit,
    verificationGasLimit,
    preVerificationGas,
    maxFeePerGas,
    maxPriorityFeePerGas,
    paymaster: chain.paymaster,
    paymasterVerificationGasLimit: pmVer,
    paymasterPostOpGasLimit: pmPost,
    paymasterData: "0x",
    signature: "0x",
  };
  const validUntil = (await windowNowSec(deps)) + PAYMASTER_VALIDITY_SEC;
  const validAfter = 0;
  const packed = toPackedUserOperation(toViemUserOp(signed));
  const hash = await deps.getHash(chain.paymaster, packed, validUntil, validAfter);
  const local = paymasterHashLocal(packed, chain.chainId, chain.paymaster, validUntil, validAfter);
  if (hash.toLowerCase() !== local.toLowerCase()) {
    throw new Error("P.getHash disagrees with the local hash layout (WP2's handoff) — refusing to sign");
  }

  // The key, and that it is P's signer, before anything is charged.
  const signer = deps.loadSigner();
  const verifying = await deps.verifyingSigner(chain.paymaster);
  if (!isSameAddress(signer.address, verifying)) {
    throw new RelayError("disabled", "paymaster disabled: VEREX_PAYMASTER_SIGNER_KEY is not P.verifyingSigner()");
  }
  if (isSameAddress(signer.address, chain.operator)) {
    throw new RelayError("disabled", "paymaster disabled: VEREX_PAYMASTER_SIGNER_KEY is the operator's key (spec T17)");
  }

  // Settle what has expired, then the rate limit, the budget (shared with the
  // relayer) and the outstanding share, then the charge.
  const chargeId = await serially(async () => {
    const head = deps.latestBlock ? await deps.latestBlock().catch(() => null) : null;
    if (head) {
      await settleExpiredCharges(deps, head).catch((e) =>
        console.warn("aa-paymaster: could not settle expired charges:", e instanceof Error ? e.message : e),
      );
    }
    const now = deps.now();
    const [recent, queued, totals, open] = await Promise.all([
      // The owner's last 24 hours: checkRate keeps only the last minute of it.
      deps.ledger.subjectSpends(owner, DAY_MS),
      deps.ledger.queuedRelays(owner),
      deps.ledger.spentSince(DAY_MS),
      deps.ledger.outstanding(owner, PM_OUTSTANDING_WINDOW_MS),
    ]);
    const counted = [...recent, ...Array.from({ length: queued }, () => ({ subject: owner, createdAt: now }))];
    const rate = checkRate(counted, owner, now, limits.ratePerMin);
    if (!rate.ok) {
      throw new RelayError("rateLimited", `rate limit: ${rate.limit} sponsored actions per minute per owner — try again in ${rate.retryAfterSec}s`);
    }
    assertSubjectDaily(counted, owner, now, limits.subjectDaily);
    // The whole budget, then 4337's own share of it (KIND_BUDGET_PCT): what
    // 4337 spends, completed ops included, never reaches 7702's or Safe's.
    assertBudget(totals, "4337", maxCostWei, limits.dailyGasWei);
    if (open.ofSubject >= PM_OUTSTANDING_PER_OWNER) {
      throw new RelayError(
        "rateLimited",
        `${owner} already has ${open.ofSubject} sponsored UserOperations waiting to be sent (at most ${PM_OUTSTANDING_PER_OWNER}); ` +
          `send them, or try again in ${Math.ceil(PM_OUTSTANDING_WINDOW_MS / 60_000)} minutes`,
      );
    }
    if (check.deploys && (await deps.ledger.deploysSince(PM_ONBOARD_WINDOW_MS)) >= limits.onboardPerHour) {
      throw new RelayError(
        "rateLimited",
        `the paymaster deploys at most ${limits.onboardPerHour} new smart accounts per hour, for all owners together — try again later`,
      );
    }
    if (open.rows >= PM_OUTSTANDING_MAX_ROWS) {
      throw new RelayError(
        "budgetExhausted",
        `${open.rows} sponsored UserOperations are already waiting to be sent (at most ${PM_OUTSTANDING_MAX_ROWS}) — try again in a few minutes`,
      );
    }
    const share = limits.dailyGasWei / PM_OUTSTANDING_DIV;
    if (open.wei + maxCostWei > share) {
      throw new RelayError(
        "budgetExhausted",
        `sponsored UserOperations waiting to be sent already hold ${open.wei} wei of the ${share} wei ` +
          `(1/${PM_OUTSTANDING_DIV} of the 24-hour budget) the paymaster may have outstanding; this op needs up to ${maxCostWei} — try again in a few minutes`,
      );
    }
    return deps.ledger.charge({ subject: owner, maxCostWei, validUntil, signedAtBlock: head?.number ?? null, deploys: check.deploys });
  });

  let signature: Hex;
  try {
    signature = await signer.signHash(hash);
  } catch (e) {
    await deps.ledger.release(chargeId).catch(() => undefined);
    throw e;
  }
  const paymasterData = encodePaymasterData(validUntil, validAfter, signature);
  const userOpHash = userOpHashOf({ ...signed, paymasterData }, chain.chainId);
  const attached = await deps.ledger.attachUserOpHash(chargeId, userOpHash);
  // The identical op (same window, deterministic signature) was charged before.
  if (attached === "duplicate") await deps.ledger.release(chargeId).catch(() => undefined);

  return {
    paymaster: chain.paymaster,
    paymasterData,
    paymasterVerificationGasLimit: numberToHex(pmVer),
    paymasterPostOpGasLimit: numberToHex(pmPost),
    userOpHash,
    validUntil,
  };
}

/// POST /aa/paymaster's method table.
export async function paymasterRpc(method: string, params: unknown, deps: AaDeps): Promise<unknown> {
  switch (method) {
    case "pm_getPaymasterStubData":
      return pmGetPaymasterStubData(params, deps);
    case "pm_getPaymasterData": {
      // ERC-7677 fields only: viem merges every returned field into the op.
      const { userOpHash: _h, validUntil: _v, ...result } = await pmGetPaymasterData(params, deps);
      return result;
    }
    default:
      throw new AaRpcError(-32601, `method ${method} is not served by /aa/paymaster`);
  }
}

// ── JSON-RPC envelope ───────────────────────────────────────────────────────

type RpcId = string | number | null;

function rpcId(v: unknown): RpcId {
  return typeof v === "string" || typeof v === "number" ? v : null;
}

/// One JSON-RPC request (or a batch) → its response object(s). Errors become
/// `error` members; the HTTP status stays 200, as JSON-RPC clients expect.
export async function handleJsonRpc(
  body: unknown,
  dispatch: (method: string, params: unknown[]) => Promise<unknown>,
  onError?: (method: string, e: unknown) => void,
): Promise<unknown> {
  const one = async (req: unknown) => {
    const r = (req && typeof req === "object" ? req : {}) as { id?: unknown; method?: unknown; params?: unknown };
    const id = rpcId(r.id);
    if (typeof r.method !== "string") {
      return { jsonrpc: "2.0", id, error: { code: -32600, message: "invalid request: method is required" } };
    }
    const params = r.params === undefined ? [] : r.params;
    if (!Array.isArray(params)) return { jsonrpc: "2.0", id, error: { code: -32602, message: "params must be an array" } };
    try {
      const result = await dispatch(r.method, params);
      return { jsonrpc: "2.0", id, result: result === undefined ? null : result };
    } catch (e) {
      onError?.(r.method, e);
      return { jsonrpc: "2.0", id, error: rpcErrorOf(e) };
    }
  };
  if (Array.isArray(body)) {
    if (body.length === 0 || body.length > 20) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "a batch must hold 1..20 requests" } };
    }
    const out: unknown[] = [];
    for (const req of body) out.push(await one(req));
    return out;
  }
  return one(body);
}

// ── Production dependencies (Postgres, the node, the env key) ───────────────

let signerCache: { key: string; signer: PaymasterSigner } | null = null;

/// VEREX_PAYMASTER_SIGNER_KEY → signer. Read lazily, validated, cached; the
/// value is never logged or returned.
export function signerFromEnv(env: Record<string, string | undefined> = process.env): PaymasterSigner {
  const key = env.VEREX_PAYMASTER_SIGNER_KEY?.trim();
  if (!key) throw new RelayError("disabled", "paymaster disabled: VEREX_PAYMASTER_SIGNER_KEY is unset");
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    throw new RelayError("disabled", "paymaster disabled: VEREX_PAYMASTER_SIGNER_KEY is not 0x followed by 64 hex characters");
  }
  if (signerCache && signerCache.key === key) return signerCache.signer;
  const account = privateKeyToAccount(key as Hex);
  const signer: PaymasterSigner = {
    address: account.address,
    signHash: (hash) => account.signMessage({ message: { raw: hash } }),
  };
  signerCache = { key, signer };
  return signer;
}

const verifyingSignerCache = new Map<string, Address>();

/// The window and signing block of each SIGNED row this process charged (by
/// row id), for expiredSigned. RelayerSpend has no columns for them, so they
/// live here: rows charged before a restart are never settled early (they
/// age out of the budget after 24 h) and count as outstanding only for
/// PM_OUTSTANDING_WINDOW_MS. Entries go when their row is settled, released,
/// found reconciled, or 24 h old.
const chargeWindows = new Map<string, { validUntil: number; signedAtBlock: bigint; maxCostWei: bigint; createdAtMs: number }>();

/// Deploy charges this process made (row id → when), for the onboarding cap.
/// Process-local like chargeWindows; pruned to PM_ONBOARD_WINDOW_MS, and an
/// entry goes when its row is released.
const deployCharges = new Map<string, number>();

const USER_OPERATION_EVENT = parseAbiItem(
  "event UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
);

function prismaLedger(): SponsorLedger {
  return {
    async spentSince(ms) {
      return spendTotalsSince(prisma, new Date(Date.now() - ms));
    },
    async subjectSpends(subject, ms) {
      return subjectSpendsSince(prisma, subject, new Date(Date.now() - ms));
    },
    async deploysSince(ms) {
      const since = Date.now() - ms;
      for (const [id, t] of deployCharges) if (t <= since) deployCharges.delete(id);
      return deployCharges.size;
    },
    async outstanding(subject, windowMs) {
      const now = Date.now();
      const since = new Date(now - windowMs);
      // chargeWindows holds only unsettled rows this process charged (reconcile,
      // release and expiredSigned remove theirs), and the row cap keeps those
      // few, so this IN list stays short.
      const known = [...chargeWindows.keys()];
      const signed = { kind: "4337", status: "SIGNED" as const, createdAt: { gt: new Date(now - DAY_MS) } };
      const [sum, ofSubject] = await Promise.all([
        prisma.relayerSpend.aggregate({
          where: { ...signed, OR: [{ createdAt: { gt: since } }, ...(known.length > 0 ? [{ id: { in: known } }] : [])] },
          _sum: { maxCostWei: true },
          _count: { _all: true },
        }),
        prisma.relayerSpend.count({ where: { ...signed, subject: checksumAddress(subject), createdAt: { gt: since } } }),
      ]);
      return { wei: sum._sum.maxCostWei ?? 0n, rows: sum._count._all, ofSubject };
    },
    async expiredSigned(chainNowSec, limit) {
      const now = Date.now();
      const due: [string, bigint][] = [];
      for (const [id, w] of chargeWindows) {
        if (now - w.createdAtMs > DAY_MS) chargeWindows.delete(id);
        else if (w.validUntil < chainNowSec) due.push([id, w.maxCostWei]);
      }
      if (due.length === 0) return [];
      due.sort((a, b) => (a[1] === b[1] ? 0 : a[1] > b[1] ? -1 : 1));
      const ids = due.slice(0, limit).map(([id]) => id);
      const rows = await prisma.relayerSpend.findMany({
        where: { id: { in: ids }, kind: "4337", status: "SIGNED" },
        select: { id: true, userOpHash: true },
      });
      const signed = new Map(rows.map((r) => [r.id, r.userOpHash]));
      const out: ExpiredCharge[] = [];
      for (const id of ids) {
        const w = chargeWindows.get(id);
        if (!signed.has(id) || !w) {
          chargeWindows.delete(id); // reconciled (MINED) or released meanwhile
          continue;
        }
        out.push({ id, userOpHash: (signed.get(id) ?? null) as Hex | null, signedAtBlock: w.signedAtBlock });
      }
      return out;
    },
    async queuedRelays(subject) {
      const jobs = await prisma.chainJob.findMany({
        where: { type: "RELAY", status: { in: ["PENDING", "RUNNING"] }, payload: { path: ["subject"], equals: checksumAddress(subject) } },
        select: { result: true },
      });
      return jobs.filter((j) => typeof (j.result as { txHash?: unknown } | null)?.txHash !== "string").length;
    },
    async charge({ subject, maxCostWei, validUntil, signedAtBlock, deploys }) {
      const row = await prisma.relayerSpend.create({
        data: { kind: "4337", subject: checksumAddress(subject), status: "SIGNED", maxCostWei },
        select: { id: true },
      });
      if (signedAtBlock !== null) chargeWindows.set(row.id, { validUntil, signedAtBlock, maxCostWei, createdAtMs: Date.now() });
      if (deploys) deployCharges.set(row.id, Date.now());
      return row.id;
    },
    async attachUserOpHash(id, userOpHash) {
      try {
        await prisma.relayerSpend.update({ where: { id }, data: { userOpHash: userOpHash.toLowerCase() } });
        return "ok";
      } catch (e) {
        if ((e as { code?: unknown })?.code === "P2002") return "duplicate";
        throw e;
      }
    },
    async release(id) {
      const gone = await prisma.relayerSpend.deleteMany({ where: { id, status: "SIGNED" } });
      chargeWindows.delete(id);
      // A deploy whose signature can't be used frees its onboarding slot; a
      // reconciled (MINED) one keeps it.
      if (gone.count > 0) deployCharges.delete(id);
    },
    async findByUserOpHash(userOpHash) {
      return prisma.relayerSpend.findUnique({
        where: { userOpHash: userOpHash.toLowerCase() },
        select: { subject: true, status: true },
      });
    },
    async reconcile(userOpHash, actual) {
      const rows = await prisma.relayerSpend.findMany({
        where: { userOpHash: userOpHash.toLowerCase(), kind: "4337" },
        select: { id: true },
      });
      await prisma.relayerSpend.updateMany({
        where: { userOpHash: userOpHash.toLowerCase(), kind: "4337" },
        data: { status: "MINED", gasCostWei: actual.gasCostWei, gasUsed: actual.gasUsed },
      });
      // Settled: no longer outstanding, so its id leaves outstanding()'s IN list.
      for (const r of rows) chargeWindows.delete(r.id);
    },
  };
}

/// The real dependencies: loadChain() (re-read per request, so a flip or a
/// redeploy is picked up), Postgres and the env key.
export function defaultAaDeps(): AaDeps {
  return {
    now: () => Date.now(),
    async blockTimestamp() {
      const c = await loadChain();
      const block = await c.publicClient.getBlock({ blockTag: "latest" });
      return Number(block.timestamp);
    },
    async chain() {
      const c = await loadChain();
      if (c.chainId === 0 || !IS_LOCAL_NODE) {
        throw new RelayError("disabled", "ERC-4337 is off here: it runs only against a loopback node (IS_LOCAL_NODE)");
      }
      if (!c.paymasterAddr) throw new RelayError("disabled", "ERC-4337 is off here: no paymaster is recorded (run deploy-smart-wallets.ts)");
      if (!c.exchange1271Addr) throw new RelayError("disabled", "ERC-4337 is off here: exchange B is not deployed");
      return {
        chainId: c.chainId,
        jusd: getAddress(c.jusdAddr),
        ctf: getAddress(c.ctfAddr),
        exchange1271: getAddress(c.exchange1271Addr),
        paymaster: getAddress(c.paymasterAddr),
        operator: getAddress(c.operator),
      };
    },
    async getCode(address) {
      const c = await loadChain();
      return c.publicClient.getCode({ address });
    },
    async resolvedConditionIds(ids) {
      if (ids.length === 0) return [];
      const rows = await prisma.market.findMany({
        where: { status: "RESOLVED", OR: ids.map((id) => ({ conditionId: { equals: id, mode: "insensitive" as const } })) },
        select: { conditionId: true },
      });
      return rows.map((r) => r.conditionId);
    },
    async getHash(paymaster, op, validUntil, validAfter) {
      const c = await loadChain();
      return c.publicClient.readContract({
        address: paymaster,
        abi: PAYMASTER_ABI,
        functionName: "getHash",
        args: [op, validUntil, validAfter],
      });
    },
    async verifyingSigner(paymaster) {
      const hit = verifyingSignerCache.get(paymaster.toLowerCase());
      if (hit) return hit;
      const c = await loadChain();
      const signer = await c.publicClient.readContract({ address: paymaster, abi: PAYMASTER_ABI, functionName: "verifyingSigner" });
      verifyingSignerCache.set(paymaster.toLowerCase(), getAddress(signer));
      return getAddress(signer);
    },
    async feesPerGas() {
      const c = await loadChain();
      const f = await c.publicClient.estimateFeesPerGas();
      return { maxFeePerGas: f.maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas };
    },
    async latestBlock() {
      const c = await loadChain();
      const block = await c.publicClient.getBlock({ blockTag: "latest" });
      return { number: block.number, timestamp: Number(block.timestamp) };
    },
    async userOpEvent(userOpHash, fromBlock, toBlock) {
      const c = await loadChain();
      const logs = await c.publicClient.getLogs({
        address: ENTRY_POINT_07,
        event: USER_OPERATION_EVENT,
        args: { userOpHash },
        fromBlock,
        toBlock,
      });
      const a = logs[0]?.args;
      if (!a || a.actualGasCost === undefined || a.actualGasUsed === undefined) return null;
      return { actualGasCost: a.actualGasCost, actualGasUsed: a.actualGasUsed };
    },
    loadSigner: () => signerFromEnv(),
    limits: () => ({ ...relayerLimits(), pmPostOpGas: pmPostOpGas() }),
    ledger: prismaLedger(),
  };
}

/// For aa-bundler.ts: paymasterAndData's 20-byte P plus both gas limits, as
/// the hash reads them (a unit test pins the layout).
export function paymasterAndDataPrefix(paymaster: Address, pmVer: bigint, pmPost: bigint): Hex {
  return concat([paymaster, pad(numberToHex(pmVer), { size: 16 }), pad(numberToHex(pmPost), { size: 16 })]);
}
