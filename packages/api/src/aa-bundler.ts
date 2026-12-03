// POST /aa/bundler (dec-02-smart-wallets-spec.md §2.5, §3 WP13, §8 item 6,
// T19): the only way the web reaches a bundler.
//
// A fixed method list, nothing else:
//   eth_chainId  eth_supportedEntryPoints  eth_estimateUserOperationGas
//   eth_sendUserOperation  eth_getUserOperationReceipt
//   eth_getUserOperationByHash  pimlico_getUserOperationGasPrice
//
// Two modes, picked by VEREX_AA_MODE (the same rule /config.aa.mode uses):
//
//   bundler (default)  forward each call to VEREX_BUNDLER_URL (Alto on :4337;
//                      loopback only). Before eth_sendUserOperation the
//                      paymaster's allowlist runs again (aa-paymaster.ts), on
//                      the op as it will be sent: it must carry P's signature
//                      from pm_getPaymasterData (found by its userOpHash in
//                      RelayerSpend, which also names the owner), the window
//                      must still be open, the gas limits and fees must still
//                      be inside the paymaster's caps (assertSponsoredGas,
//                      against the node's fees now), and every call must still
//                      pass (e.g. the market is still RESOLVED). Every
//                      answered eth_getUserOperationReceipt reconciles that
//                      row with the real cost (actualGasCost).
//
//   self-relay (T19)   answer the same methods here, with fixed generous gas
//                      limits, and send EntryPoint.handleOps([op], relayer)
//                      through a RELAY job (relayer/kind-aa.ts runs it on the
//                      relayer lane via relaySend; never called from here).
//                      eth_sendUserOperation is idempotent per userOpHash: an
//                      op whose RELAY job is PENDING, RUNNING or CONFIRMED
//                      answers that hash again and queues nothing; only after
//                      a FAILED job is it queued anew. Built so WP14 can
//                      switch to it if the Alto smoke test fails.
//
// The answers to the web are JSON-RPC: errors are `error` members (HTTP 200),
// with the relayer's code in `error.data.code` where one applies.

import { decodeEventLog, encodeFunctionData, getAddress, numberToHex, toEventSelector, type Address, type Hex } from "viem";
import { entryPoint07Abi, toPackedUserOperation } from "viem/account-abstraction";
import { ENTRY_POINT_07, isSameAddress } from "@verex/sdk";
import { prisma } from "./db";
import { loadChain } from "./chain";
import {
  AaRpcError,
  PM_VERIFICATION_GAS,
  assertSponsoredGas,
  checkSponsorable,
  decodePaymasterData,
  defaultAaDeps,
  parseRpcUserOp,
  toViemUserOp,
  userOpHashOf,
  type AaChain,
  type AaDeps,
  type ParsedUserOp,
  type SponsorCheck,
} from "./aa-paymaster";
import { RelayError } from "./relayer/policy";
import { enqueueRelay, relayPrecheck, type RelayPayload } from "./relayer/send";

export const BUNDLER_METHODS = [
  "eth_chainId",
  "eth_supportedEntryPoints",
  "eth_estimateUserOperationGas",
  "eth_sendUserOperation",
  "eth_getUserOperationReceipt",
  "eth_getUserOperationByHash",
  "pimlico_getUserOperationGasPrice",
] as const;
export type BundlerMethod = (typeof BUNDLER_METHODS)[number];

export type AaMode = "bundler" | "self-relay";

/// VEREX_AA_MODE: "self-relay" or (anything else) "bundler" — index.ts's rule.
export function aaMode(env: Record<string, string | undefined> = process.env): AaMode {
  return env.VEREX_AA_MODE?.trim() === "self-relay" ? "self-relay" : "bundler";
}

/// Same rule as the fork guard (scripts/fork-guard.sh): the bundler must be on
/// this machine. Anything else is refused rather than forwarded.
const LOOPBACK_URL_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?\/?$/;

/// VEREX_BUNDLER_URL when it is a bare loopback origin, else null.
export function bundlerUrl(env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.VEREX_BUNDLER_URL?.trim();
  return raw && LOOPBACK_URL_RE.test(raw) ? raw : null;
}

/// T19's fixed gas limits. The sum (with the paymaster's) stays well under
/// the 3M handleOps cap (spec §4). A Hybrid deploy through SimpleFactory
/// verifies in a few hundred thousand gas; the calls allowed here are small.
export const SELF_RELAY_GAS = {
  preVerificationGas: 100_000n,
  verificationGasLimitDeploy: 1_000_000n,
  verificationGasLimit: 300_000n,
  callGasLimit: 600_000n,
} as const;

/// What the bundler side needs beyond the paymaster's dependencies.
export interface BundlerDeps extends AaDeps {
  mode(): AaMode;
  /// The upstream bundler (bundler mode), or null when unset / not loopback.
  upstreamUrl(): string | null;
  /// One JSON-RPC call upstream. Returns `result`, throws AaRpcError for the
  /// upstream's `error` member, RelayError("disabled") when it doesn't answer.
  forward(url: string, method: string, params: unknown[]): Promise<unknown>;
  /// Self-relay: the relayer's pre-queue check (relayer on, rate, budget and
  /// the 4337 share).
  relayPrecheck(subject: Address): Promise<void>;
  /// Self-relay: queue the RELAY job; returns its id.
  enqueueRelay(payload: RelayPayload): Promise<string>;
  /// Self-relay: the RELAY job that tracks this userOpHash (pickRelayJob's
  /// choice among them), or null.
  relayJobFor(userOpHash: Hex): Promise<RelayJobRow | null>;
  /// A raw call to the node (eth_getTransactionReceipt in RPC form).
  nodeRpc(method: string, params: unknown[]): Promise<unknown>;
}

export interface RelayJobRow {
  id: string;
  status: string;
  result: unknown;
  payload: unknown;
}

/// CONFIRMED, then RUNNING, then PENDING, then FAILED (anything else last).
const JOB_RANK: Record<string, number> = { CONFIRMED: 0, RUNNING: 1, PENDING: 2, FAILED: 3 };
const rankOf = (status: string) => JOB_RANK[status] ?? 4;

/// The job that speaks for a userOpHash when several carry it (a resend after
/// a failure, or a race): the best status wins, and the newest within a
/// status. `jobs` must be newest first. A FAILED duplicate therefore never
/// hides the CONFIRMED job that mined the op.
export function pickRelayJob<T extends { status: string }>(jobs: readonly T[]): T | null {
  let best: T | null = null;
  for (const j of jobs) if (best === null || rankOf(j.status) < rankOf(best.status)) best = j;
  return best;
}

// ── eth_sendUserOperation's re-check (both modes) ───────────────────────────

export interface SendableOp {
  op: ParsedUserOp;
  rpcOp: Record<string, unknown>;
  owner: Address;
  userOpHash: Hex;
  check: SponsorCheck;
  chain: AaChain;
}

/// [userOp, entryPoint] → the parsed op and its userOpHash. Only the shape is
/// checked here (and that 4337 is on), nothing about sponsorship.
export async function sendParams(
  params: unknown,
  deps: Pick<AaDeps, "chain">,
): Promise<{ op: ParsedUserOp; rawOp: unknown; chain: AaChain; userOpHash: Hex }> {
  if (!Array.isArray(params) || params.length < 2) throw new AaRpcError(-32602, "expected params [userOp, entryPoint]");
  const [rawOp, entryPoint] = params;
  if (typeof entryPoint !== "string" || !isSameAddress(entryPoint, ENTRY_POINT_07)) {
    throw new AaRpcError(-32602, `entryPoint must be EntryPoint v0.7 ${ENTRY_POINT_07}`);
  }
  const chain = await deps.chain();
  const op = parseRpcUserOp(rawOp);
  return { op, rawOp, chain, userOpHash: userOpHashOf(op, chain.chainId) };
}

/// The op is the one pm_getPaymasterData signed (its userOpHash has a
/// RelayerSpend row, which names the owner), its window is still open, its gas
/// and fees are inside the paymaster's caps against the node's fees now, and
/// the allowlist still passes. Throws RelayError("rejected") otherwise.
export async function checkSendable(params: unknown, deps: AaDeps): Promise<SendableOp> {
  const { op, rawOp, chain, userOpHash } = await sendParams(params, deps);
  if (!op.paymaster || !isSameAddress(op.paymaster, chain.paymaster)) {
    throw new RelayError("rejected", `only UserOperations sponsored by Verex's paymaster ${chain.paymaster} are sent`);
  }
  if (!op.signature || op.signature === "0x") throw new RelayError("rejected", "the UserOperation is not signed by the owner");
  const pm = op.paymasterData ? decodePaymasterData(op.paymasterData) : null;
  if (!pm) throw new RelayError("rejected", "paymasterData is not validUntil ‖ validAfter ‖ signature");
  if (pm.validUntil <= Math.floor(deps.now() / 1000)) {
    throw new RelayError("rejected", "the paymaster's signature has expired; prepare the UserOperation again");
  }
  if (op.paymasterVerificationGasLimit !== PM_VERIFICATION_GAS || op.paymasterPostOpGasLimit !== deps.limits().pmPostOpGas) {
    throw new RelayError("rejected", "the paymaster gas limits differ from the ones pm_getPaymasterData signed");
  }
  const need = (v: bigint | null, k: string): bigint => {
    if (v === null) throw new RelayError("rejected", `userOp.${k} is missing`);
    return v;
  };
  await assertSponsoredGas(
    {
      callGasLimit: need(op.callGasLimit, "callGasLimit"),
      verificationGasLimit: need(op.verificationGasLimit, "verificationGasLimit"),
      preVerificationGas: need(op.preVerificationGas, "preVerificationGas"),
      paymasterVerificationGasLimit: op.paymasterVerificationGasLimit,
      paymasterPostOpGasLimit: op.paymasterPostOpGasLimit,
      maxFeePerGas: need(op.maxFeePerGas, "maxFeePerGas"),
      maxPriorityFeePerGas: need(op.maxPriorityFeePerGas, "maxPriorityFeePerGas"),
    },
    () => deps.feesPerGas(),
  );
  const row = await deps.ledger.findByUserOpHash(userOpHash);
  if (!row) {
    throw new RelayError(
      "rejected",
      "this UserOperation was not signed by pm_getPaymasterData (or was changed afterwards) — prepare it again",
    );
  }
  const check = await checkSponsorable(op, row.subject, chain, deps);
  return { op, rpcOp: rawOp as Record<string, unknown>, owner: check.owner, userOpHash, check, chain };
}

// ── Self-relay answers ──────────────────────────────────────────────────────

const USER_OP_EVENT_TOPIC = toEventSelector(
  "UserOperationEvent(bytes32 indexed userOpHash, address indexed sender, address indexed paymaster, uint256 nonce, bool success, uint256 actualGasCost, uint256 actualGasUsed)",
).toLowerCase();

/// handleOps calldata for one op, the relayer as beneficiary.
export function handleOpsCalldata(op: ParsedUserOp, beneficiary: Address): Hex {
  return encodeFunctionData({
    abi: entryPoint07Abi,
    functionName: "handleOps",
    args: [[toPackedUserOperation(toViemUserOp(op))], beneficiary],
  });
}

export interface UserOpOutcome {
  sender: Address;
  paymaster: Address;
  nonce: bigint;
  success: boolean;
  actualGasCost: bigint;
  actualGasUsed: bigint;
  logIndex: number;
}

/// The UserOperationEvent for `userOpHash` among a receipt's logs, or null.
export function userOpOutcome(
  logs: readonly { address: string; topics: readonly Hex[]; data: Hex; logIndex?: number | string | null }[],
  userOpHash: Hex,
): UserOpOutcome | null {
  for (const log of logs) {
    if (!isSameAddress(log.address, ENTRY_POINT_07)) continue;
    if (log.topics[0]?.toLowerCase() !== USER_OP_EVENT_TOPIC) continue;
    if (log.topics[1]?.toLowerCase() !== userOpHash.toLowerCase()) continue;
    const ev = decodeEventLog({ abi: entryPoint07Abi, eventName: "UserOperationEvent", topics: log.topics as [Hex, ...Hex[]], data: log.data });
    const a = ev.args as {
      sender: Address;
      paymaster: Address;
      nonce: bigint;
      success: boolean;
      actualGasCost: bigint;
      actualGasUsed: bigint;
    };
    const idx = typeof log.logIndex === "string" ? Number(BigInt(log.logIndex)) : (log.logIndex ?? 0);
    return {
      sender: getAddress(a.sender),
      paymaster: getAddress(a.paymaster),
      nonce: a.nonce,
      success: a.success,
      actualGasCost: a.actualGasCost,
      actualGasUsed: a.actualGasUsed,
      logIndex: idx,
    };
  }
  return null;
}

interface RpcLog {
  address: string;
  topics: Hex[];
  data: Hex;
  logIndex?: string;
}

async function selfRelayReceipt(hash: Hex, deps: BundlerDeps): Promise<unknown> {
  const job = await deps.relayJobFor(hash);
  if (!job) return null;
  const result = (job.result ?? {}) as { txHash?: unknown; error?: unknown };
  if (job.status === "FAILED") {
    throw new AaRpcError(-32500, `self-relay of ${hash} failed: ${String(result.error ?? "unknown error").slice(0, 300)}`, {
      code: "rejected",
      jobId: job.id,
    });
  }
  if (job.status !== "CONFIRMED" || typeof result.txHash !== "string") return null;
  const receipt = (await deps.nodeRpc("eth_getTransactionReceipt", [result.txHash])) as { logs?: RpcLog[] } | null;
  if (!receipt) return null;
  const logs = receipt.logs ?? [];
  const out = userOpOutcome(logs, hash);
  if (!out) throw new AaRpcError(-32603, `transaction ${result.txHash} has no UserOperationEvent for ${hash}`);
  const opLogs = logs.filter((l) => {
    const i = typeof l.logIndex === "string" ? Number(BigInt(l.logIndex)) : 0;
    return i < out.logIndex && !isSameAddress(l.address, ENTRY_POINT_07);
  });
  return {
    userOpHash: hash,
    entryPoint: ENTRY_POINT_07,
    sender: out.sender,
    nonce: numberToHex(out.nonce),
    paymaster: out.paymaster,
    actualGasCost: numberToHex(out.actualGasCost),
    actualGasUsed: numberToHex(out.actualGasUsed),
    success: out.success,
    logs: opLogs,
    receipt,
  };
}

async function selfRelayByHash(hash: Hex, deps: BundlerDeps): Promise<unknown> {
  const job = await deps.relayJobFor(hash);
  if (!job) return null;
  const payload = (job.payload ?? null) as { body?: { userOp?: unknown } } | null;
  const result = (job.result ?? {}) as { txHash?: unknown };
  let blockHash: unknown = null;
  let blockNumber: unknown = null;
  if (job.status === "CONFIRMED" && typeof result.txHash === "string") {
    const r = (await deps.nodeRpc("eth_getTransactionReceipt", [result.txHash])) as { blockHash?: unknown; blockNumber?: unknown } | null;
    blockHash = r?.blockHash ?? null;
    blockNumber = r?.blockNumber ?? null;
  }
  return {
    userOperation: payload?.body?.userOp ?? null,
    entryPoint: ENTRY_POINT_07,
    transactionHash: typeof result.txHash === "string" ? result.txHash : null,
    blockHash,
    blockNumber,
  };
}

function hashParam(params: unknown[]): Hex {
  const h = params[0];
  if (typeof h !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(h)) throw new AaRpcError(-32602, "expected params [userOpHash]");
  return h.toLowerCase() as Hex;
}

async function selfRelay(method: BundlerMethod, params: unknown[], deps: BundlerDeps): Promise<unknown> {
  switch (method) {
    case "eth_chainId":
      return numberToHex((await deps.chain()).chainId);
    case "eth_supportedEntryPoints":
      return [ENTRY_POINT_07];
    case "pimlico_getUserOperationGasPrice": {
      const f = await deps.feesPerGas();
      const tier = { maxFeePerGas: numberToHex(f.maxFeePerGas), maxPriorityFeePerGas: numberToHex(f.maxPriorityFeePerGas) };
      return { slow: tier, standard: tier, fast: tier };
    }
    case "eth_estimateUserOperationGas": {
      if (typeof params[1] !== "string" || !isSameAddress(params[1], ENTRY_POINT_07)) {
        throw new AaRpcError(-32602, `entryPoint must be EntryPoint v0.7 ${ENTRY_POINT_07}`);
      }
      const op = parseRpcUserOp(params[0]);
      return {
        preVerificationGas: numberToHex(SELF_RELAY_GAS.preVerificationGas),
        verificationGasLimit: numberToHex(op.factory ? SELF_RELAY_GAS.verificationGasLimitDeploy : SELF_RELAY_GAS.verificationGasLimit),
        callGasLimit: numberToHex(SELF_RELAY_GAS.callGasLimit),
        paymasterVerificationGasLimit: numberToHex(PM_VERIFICATION_GAS),
        paymasterPostOpGasLimit: numberToHex(deps.limits().pmPostOpGas),
      };
    }
    case "eth_sendUserOperation": {
      // Idempotent per userOpHash: the same op sent again while its job is
      // queued, running or done gets the same hash and queues nothing. This
      // runs before the re-check, which a mined op no longer passes (a deploy
      // op's account has code by then).
      const { userOpHash } = await sendParams(params, deps);
      const existing = await deps.relayJobFor(userOpHash);
      if (existing && existing.status !== "FAILED") return userOpHash;
      const s = await checkSendable(params, deps);
      await deps.relayPrecheck(s.owner);
      await deps.enqueueRelay({
        kind: "4337",
        action: "handleOps",
        subject: s.owner,
        address: s.op.sender,
        purpose: "userop",
        body: { userOp: s.rpcOp, userOpHash: s.userOpHash, entryPoint: ENTRY_POINT_07 },
      });
      return s.userOpHash;
    }
    case "eth_getUserOperationReceipt":
      return selfRelayReceipt(hashParam(params), deps);
    case "eth_getUserOperationByHash":
      return selfRelayByHash(hashParam(params), deps);
  }
}

// ── Bundler mode ────────────────────────────────────────────────────────────

/// Record the real cost of a mined op (best effort: a failed write must not
/// hide the receipt from the client).
async function reconcileFromReceipt(hash: Hex, receipt: unknown, deps: AaDeps): Promise<void> {
  const r = receipt as { actualGasCost?: unknown; actualGasUsed?: unknown } | null;
  if (!r || typeof r.actualGasCost !== "string" || typeof r.actualGasUsed !== "string") return;
  try {
    await deps.ledger.reconcile(hash, { gasCostWei: BigInt(r.actualGasCost), gasUsed: BigInt(r.actualGasUsed) });
  } catch (e) {
    console.warn(`aa-bundler: could not reconcile ${hash}:`, e instanceof Error ? e.message : e);
  }
}

async function viaBundler(method: BundlerMethod, params: unknown[], deps: BundlerDeps): Promise<unknown> {
  // 4337 must be on here (loopback node, P recorded), even for a forward.
  await deps.chain();
  const url = deps.upstreamUrl();
  if (!url) {
    throw new RelayError("disabled", "the bundler is not configured: VEREX_BUNDLER_URL must be a loopback URL such as http://127.0.0.1:4337");
  }
  switch (method) {
    case "eth_sendUserOperation": {
      await checkSendable(params, deps);
      return deps.forward(url, method, params);
    }
    case "eth_getUserOperationReceipt": {
      const hash = hashParam(params);
      const receipt = await deps.forward(url, method, [hash]);
      if (receipt) await reconcileFromReceipt(hash, receipt, deps);
      return receipt;
    }
    case "eth_estimateUserOperationGas":
      if (typeof params[1] !== "string" || !isSameAddress(params[1], ENTRY_POINT_07)) {
        throw new AaRpcError(-32602, `entryPoint must be EntryPoint v0.7 ${ENTRY_POINT_07}`);
      }
      return deps.forward(url, method, params);
    default:
      return deps.forward(url, method, params);
  }
}

/// POST /aa/bundler's method table.
export async function bundlerRpc(method: string, params: unknown[], deps: BundlerDeps): Promise<unknown> {
  if (!(BUNDLER_METHODS as readonly string[]).includes(method)) {
    throw new AaRpcError(-32601, `method ${method} is not served by /aa/bundler`);
  }
  const m = method as BundlerMethod;
  return deps.mode() === "self-relay" ? selfRelay(m, params, deps) : viaBundler(m, params, deps);
}

// ── Production dependencies ─────────────────────────────────────────────────

let forwardId = 0;

/// POST one JSON-RPC call upstream (30 s timeout).
export async function forwardJsonRpc(url: string, method: string, params: unknown[]): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++forwardId, method, params }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new RelayError("disabled", `the bundler is not answering (${e instanceof Error ? e.name : "error"})`);
  }
  let body: { result?: unknown; error?: { code?: unknown; message?: unknown; data?: unknown } };
  try {
    body = (await res.json()) as typeof body;
  } catch {
    throw new AaRpcError(-32603, `the bundler answered HTTP ${res.status} without JSON`);
  }
  if (body.error) {
    const code = typeof body.error.code === "number" ? body.error.code : -32603;
    throw new AaRpcError(code, String(body.error.message ?? "bundler error").slice(0, 500), body.error.data);
  }
  return body.result ?? null;
}

export function defaultBundlerDeps(base: AaDeps = defaultAaDeps()): BundlerDeps {
  return {
    ...base,
    mode: () => aaMode(),
    upstreamUrl: () => bundlerUrl(),
    forward: forwardJsonRpc,
    relayPrecheck: (subject) => relayPrecheck(subject, { kind: "4337" }),
    enqueueRelay: (payload) => enqueueRelay(payload),
    async relayJobFor(userOpHash) {
      // Newest first; pickRelayJob prefers CONFIRMED / RUNNING / PENDING over
      // FAILED, so a failed duplicate never hides the job that mined the op.
      const jobs = await prisma.chainJob.findMany({
        where: { type: "RELAY", payload: { path: ["body", "userOpHash"], equals: userOpHash.toLowerCase() } },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: { id: true, status: true, result: true, payload: true },
      });
      return pickRelayJob(jobs);
    },
    async nodeRpc(method, params) {
      const c = await loadChain();
      return c.publicClient.request({ method: method as any, params: params as any });
    },
  };
}
