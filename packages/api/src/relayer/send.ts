// Relayer send path (dec-02-smart-wallets-spec.md T10, §2.6, §8 items 5–6).
//
// relaySend is the only place the relayer key sends a transaction. It
//   1. resumes, when this RELAY job already broadcast a tx (job.result.txHash):
//      it waits on that receipt instead of sending again (§8 item 5);
//   2. simulates the call (estimateGas) — a revert is a refusal, never a send;
//   3. checks the per-subject rate limit and daily cap, the rolling 24-hour
//      budget and the kind's share of it (policy.KIND_BUDGET_PCT), charging the
//      upper bound (gas limit × max fee), stored in RelayerSpend;
//   4. sends from the relayer key;
//   5. writes {txHash} to job.result and a RelayerSpend row (SENT) in one DB
//      transaction straight after broadcast;
//   6. waits for the receipt and marks the row MINED with the real cost;
//   7. returns {txHash, status, gasUsed}.
//
// The routes' side: relayPrecheck (relayer on, rate, daily cap, budget, the
// kind's share, the onboarding cap) before a job is queued, so a refusal is a synchronous
// 429/503 instead of a FAILED job, and enqueueRelay to queue it. One RELAY job
// sends at most one transaction.
//
// WP14 final review: subjects cost nothing to make, so per-subject limits
// can't stop a flood of fresh keys. Three bounds do: each kind spends only its
// share of the 24-hour budget (a 7702 flood leaves Safe and 4337 theirs); at
// most VEREX_RELAYER_ONBOARD_PER_HOUR new accounts per hour, across every
// owner (RELAY jobs whose payload says `onboard: true`: a 7702 setup with an
// authorization, a Safe createProxy); and the budget is read with SQL
// aggregates (spend-store.ts), so no request loads every row of the day.
//
// Call relaySend only from a RELAY job's handler: the relayer lane is serial,
// and that is the relayer key's nonce management (worker.ts).
//
// relaySend takes optional deps (store, public client, wallet client) so
// test/relayer-send.test.ts can drive it with fakes; without them it uses
// prisma, makePublicClient() and relayerWalletClient(), at the same points as
// before.
//
// Never log or return the relayer key; chain.ts holds it.

import type { FastifyReply } from "fastify";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { Address, Hex, PublicClient, SignedAuthorizationList } from "viem";
import { checksumAddress } from "@verex/sdk";
import { prisma } from "../db";
import { IS_LOCAL_NODE, makePublicClient, relayerAddress, relayerWalletClient, type RelayerWalletClient } from "../chain";
import { revertDetail } from "../revert";
import { enqueueJob } from "../worker";
import {
  BIGINT_MAX,
  RELAY_KINDS,
  RelayError,
  assertBudget,
  assertSubjectDaily,
  checkRate,
  kindBudgetCap,
  leftOf,
  relayerLimits,
  toJsonSafe,
  type RelayKind,
  type RelayerLimits,
} from "./policy";
import { spendTotalsSince, subjectSpendsSince, type SpendDb } from "./spend-store";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/// Gas limit = simulated gas × 13/10, capped at the request's maxGas: a 7702
/// type-4 send or a handleOps can need a little more than its estimate.
const GAS_BUFFER_NUM = 13n;
const GAS_BUFFER_DEN = 10n;
const RECEIPT_TIMEOUT_MS = 120_000;

// ── Payload envelope ────────────────────────────────────────────────────────

/// What a RELAY ChainJob carries. The kind modules (kind-7702.ts, kind-safe.ts,
/// kind-aa.ts) build it in their routes and read it back in handleRelayJob.
export interface RelayPayload {
  kind: RelayKind;
  /// Kind-specific step, e.g. "setup", "redeem", "create", "exec", "handleOps".
  action: string;
  /// The owner EOA the spend is charged to (rate limit, budget). Checksummed.
  subject: Address;
  /// The trading account the action is for (7702: U, Safe: the Safe, 4337:
  /// the account). Checksummed. GET /redeems/pending?address= matches on it.
  address: Address;
  /// "redeem" marks an in-flight redeem for GET /redeems/pending; the Safe's
  /// exec purposes ("withdraw", "cancel", "approve") and "setup"/"create" go
  /// here too.
  purpose?: string;
  /// The market, for a redeem.
  slug?: string;
  /// The request body as the kind needs it later (bigints as decimal strings).
  body: unknown;
  /// This job creates a new account (a 7702 setup carrying an authorization,
  /// a Safe createProxy): it counts against VEREX_RELAYER_ONBOARD_PER_HOUR.
  onboard?: boolean;
}

/// What the dispatcher hands a kind's handleRelayJob besides the payload.
export interface RelayJobCtx {
  jobId: string;
  /// Attempts before this run (0 on the first).
  attempts: number;
}

// ── Onboarding cap ──────────────────────────────────────────────────────────

/// The ChainJob reads the onboarding cap makes; `prisma` fits.
export type OnboardStore = Pick<PrismaClient, "chainJob">;

/// RELAY jobs queued in the last hour that onboard a new account, whatever
/// became of them (a failed one may still have cost gas).
async function onboardsSince(db: OnboardStore, now: number): Promise<number> {
  return db.chainJob.count({
    where: { type: "RELAY", createdAt: { gt: new Date(now - HOUR_MS) }, payload: { path: ["onboard"], equals: true } },
  });
}

function onboardRefusal(limit: number): RelayError {
  return new RelayError(
    "rateLimited",
    `the relayer sets up at most ${limit} new accounts per hour, for all owners together — try again later`,
  );
}

/// Count-then-queue for onboarding jobs runs one at a time (one API process),
/// so parallel requests from fresh keys can't all pass at the same count.
let onboardQueue: Promise<unknown> = Promise.resolve();
function onboardSerially<T>(fn: () => Promise<T>): Promise<T> {
  const run = onboardQueue.then(fn, fn);
  onboardQueue = run.catch(() => undefined);
  return run;
}

/// enqueueRelay's collaborators (tests); each one left out takes its default.
export interface EnqueueDeps {
  store?: OnboardStore;
  enqueue?: (type: "RELAY", payload: unknown) => Promise<string>;
  now?: () => number;
  limits?: () => RelayerLimits;
}

/// Queue a RELAY job (after relayPrecheck). Addresses are stored checksummed
/// and bigints as decimal strings. Returns the job id for `{jobId}`. A job
/// with `onboard` is counted and queued in one serialized step, and refused
/// (429 rateLimited) once VEREX_RELAYER_ONBOARD_PER_HOUR are queued this hour.
export async function enqueueRelay(p: RelayPayload, deps: EnqueueDeps = {}): Promise<string> {
  const payload = toJsonSafe({
    ...p,
    subject: checksumAddress(p.subject),
    address: checksumAddress(p.address),
    onboard: p.onboard ? true : undefined,
  });
  const enqueue = deps.enqueue ?? ((type: "RELAY", body: unknown) => enqueueJob(type, body));
  if (!p.onboard) return enqueue("RELAY", payload);
  return onboardSerially(async () => {
    const limit = (deps.limits ?? relayerLimits)().onboardPerHour;
    if ((await onboardsSince(deps.store ?? prisma, (deps.now ?? Date.now)())) >= limit) throw onboardRefusal(limit);
    return enqueue("RELAY", payload);
  });
}

// ── Relayer state ───────────────────────────────────────────────────────────

/// Why the relayer is off, or null when it is on. The message names variables
/// only (chain.ts), never a key.
export function relayerDisabledReason(): string | null {
  try {
    relayerWalletClient();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/// The tables relaySend reads and writes; `prisma` fits.
export type RelayStore = Pick<PrismaClient, "chainJob" | "relayerSpend" | "$transaction">;
/// The node calls relaySend makes; a viem PublicClient fits.
export type RelayPublicClient = Pick<
  PublicClient,
  "getTransaction" | "waitForTransactionReceipt" | "estimateGas" | "estimateFeesPerGas"
>;
/// The relayer's signer; relayerWalletClient() fits.
export type RelayWallet = Pick<RelayerWalletClient, "account" | "sendTransaction">;

/// relaySend's collaborators. Each one left out takes its default.
export interface RelaySendDeps {
  store?: RelayStore;
  publicClient?: RelayPublicClient;
  /// Instead of relayerWalletClient(). The default is resolved after the
  /// resume check, as before, so a resume never needs the key.
  walletClient?: RelayWallet;
}

export interface RelayerSummary {
  /// Null while the relayer is off (no key, neither a loopback node nor the
  /// devnet with VEREX_RELAYER_ON_DEVNET=1, or the key is the operator's).
  address: Address | null;
  /// Configured, and budget left.
  enabled: boolean;
  /// Why it is not enabled, else null.
  reason: string | null;
  localNode: boolean;
  ratePerMin: number;
  /// Sponsored actions per owner per rolling 24 hours (VEREX_RELAYER_SUBJECT_DAILY).
  subjectDaily: number;
  dailyBudgetWei: bigint;
  dailyBudgetLeftWei: bigint;
  spent24hWei: bigint;
  /// What each kind has left of its share (policy.KIND_BUDGET_PCT).
  kindBudgetLeftWei: Record<RelayKind, bigint>;
}

/// The relayer's address, switch and budget, for /config and /relayer/status.
/// Two aggregates over the last 24 hours; no RelayerSpend row is loaded.
/// `db` replaces prisma (tests).
export async function relayerSummary(db: SpendDb = prisma): Promise<RelayerSummary> {
  const limits = relayerLimits();
  const address = relayerAddress();
  const reason = address ? null : relayerDisabledReason();
  const totals = await spendTotalsSince(db, new Date(Date.now() - DAY_MS));
  const left = leftOf(limits.dailyGasWei, totals.total);
  const kindBudgetLeftWei = Object.fromEntries(
    RELAY_KINDS.map((k) => [k, leftOf(kindBudgetCap(limits.dailyGasWei, k), totals.byKind[k] ?? 0n)]),
  ) as Record<RelayKind, bigint>;
  return {
    address,
    enabled: address !== null && left > 0n,
    reason: reason ?? (address && left === 0n ? "the relayer's 24-hour gas budget is used up" : null),
    localNode: IS_LOCAL_NODE,
    ratePerMin: limits.ratePerMin,
    subjectDaily: limits.subjectDaily,
    dailyBudgetWei: limits.dailyGasWei,
    dailyBudgetLeftWei: left,
    spent24hWei: totals.total,
    kindBudgetLeftWei,
  };
}

// ── Route-side checks ───────────────────────────────────────────────────────

export interface PrecheckOptions {
  /// The kind whose share of the budget this request would spend.
  kind: RelayKind;
  /// The request creates a new account (VEREX_RELAYER_ONBOARD_PER_HOUR).
  onboard?: boolean;
}

/// relayPrecheck's collaborators (tests); each one left out takes its default.
export interface PrecheckDeps {
  store?: Pick<PrismaClient, "chainJob" | "relayerSpend">;
  disabledReason?: () => string | null;
  now?: () => number;
  limits?: () => RelayerLimits;
}

/// Throw the RelayError a route should answer with, before queueing a job for
/// `subject`: 503 relayer off, 429 rate limit or daily cap, 503 budget or the
/// kind's share used up, 429 onboarding cap. Queued RELAY jobs for the subject
/// that haven't broadcast yet count against the rate and the daily cap as if
/// sent now, so a burst cannot queue past either. enqueueRelay checks the
/// onboarding cap again, atomically.
export async function relayPrecheck(subject: string, opts: PrecheckOptions, deps: PrecheckDeps = {}): Promise<void> {
  const reason = (deps.disabledReason ?? relayerDisabledReason)();
  if (reason) throw new RelayError("disabled", reason);
  const db = deps.store ?? prisma;
  const who = checksumAddress(subject);
  const limits = (deps.limits ?? relayerLimits)();
  const now = (deps.now ?? Date.now)();
  const [recent, queued, totals] = await Promise.all([
    // The subject's last 24 hours: checkRate keeps only the last minute of it.
    subjectSpendsSince(db, who, new Date(now - DAY_MS)),
    db.chainJob.findMany({
      where: { type: "RELAY", status: { in: ["PENDING", "RUNNING"] }, payload: { path: ["subject"], equals: who } },
      select: { result: true },
    }),
    spendTotalsSince(db, new Date(now - DAY_MS)),
  ]);
  const unsent = queued.filter((j) => typeof (j.result as { txHash?: unknown } | null)?.txHash !== "string");
  const counted = [...recent, ...unsent.map(() => ({ subject: who, createdAt: now }))];
  const rate = checkRate(counted, who, now, limits.ratePerMin);
  if (!rate.ok) {
    throw new RelayError(
      "rateLimited",
      `rate limit: ${rate.limit} relayed actions per minute per owner — try again in ${rate.retryAfterSec}s`,
    );
  }
  assertSubjectDaily(counted, who, now, limits.subjectDaily);
  assertBudget(totals, opts.kind, 0n, limits.dailyGasWei);
  if (opts.onboard && (await onboardsSince(db, now)) >= limits.onboardPerHour) {
    throw onboardRefusal(limits.onboardPerHour);
  }
}

/// Answer a refused relay request: RelayError → its status with
/// `{error, code}` (the web's relayErrorKind reads `code`); anything else →
/// 500 with the message.
export function replyRelayError(reply: FastifyReply, e: unknown) {
  if (e instanceof RelayError) return reply.status(e.statusCode).send({ error: e.message, code: e.code });
  const err = e as { statusCode?: unknown; shortMessage?: unknown; message?: unknown };
  const status = typeof err?.statusCode === "number" ? err.statusCode : 500;
  return reply.status(status).send({
    error: (err?.shortMessage as string) ?? (err?.message as string) ?? "relay failed",
    detail: revertDetail(e),
  });
}

// ── relaySend ───────────────────────────────────────────────────────────────

export interface RelayRequest {
  to: Address;
  data: Hex;
  /// Must be 0 / absent: the relayer never sends ETH.
  value?: bigint;
  /// EIP-7702 authorizations (7702 setup). Makes the send a type-4 tx.
  authorizationList?: SignedAuthorizationList;
}

export interface RelaySendArgs {
  kind: RelayKind;
  /// The owner EOA charged for this spend.
  subject: string;
  request: RelayRequest;
  /// Refuse when the simulation needs more gas than this (spec §4 caps).
  maxGas: bigint;
  /// The RELAY job sending it. With it the send is idempotent across retries;
  /// without it (a direct call) there is no resume.
  jobId?: string;
}

export interface RelaySendResult {
  txHash: Hex;
  status: "success" | "reverted";
  gasUsed: bigint;
  /// True when this run found a tx an earlier attempt broadcast, and only
  /// waited for it.
  resumed: boolean;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

async function jobResult(db: RelayStore, jobId: string): Promise<Record<string, unknown>> {
  const row = await db.chainJob.findUnique({ where: { id: jobId }, select: { result: true } });
  return isRecord(row?.result) ? row!.result : {};
}

/// A simulation that reverted (as opposed to a node that could not answer).
function isSimulationRevert(e: unknown): boolean {
  for (let c: any = e, depth = 0; c && depth < 10; c = c.cause, depth++) {
    if (c.name === "ExecutionRevertedError" || c.name === "ContractFunctionRevertedError") return true;
    if (typeof c.details === "string" && /revert/i.test(c.details)) return true;
  }
  return false;
}

/// A failure the worker must not retry, though it is no policy refusal (so
/// not a RelayError): retrying could send the same action twice.
function nonRetryable(message: string): Error {
  return Object.assign(new Error(message), { retryable: false });
}

async function recordMined(
  db: RelayStore,
  args: { kind: RelayKind; subject: Address },
  txHash: Hex,
  receipt: { gasUsed: bigint; effectiveGasPrice: bigint },
) {
  const gasCostWei = receipt.gasUsed * receipt.effectiveGasPrice;
  const updated = await db.relayerSpend.updateMany({
    where: { txHash },
    data: { status: "MINED", gasUsed: receipt.gasUsed, gasCostWei },
  });
  if (updated.count === 0) {
    // Only on a resume whose SENT row is missing (it is written with the hash).
    await db.relayerSpend.create({
      data: { kind: args.kind, subject: args.subject, status: "MINED", txHash, gasUsed: receipt.gasUsed, gasCostWei },
    });
  }
}

/// Simulate, check the limits, send from the relayer, record, and wait. See
/// the file comment for the order and the resume rule. Throws RelayError for
/// a refusal (not retryable), a retryable error for a transient failure.
/// `deps` replaces the store and the clients (tests); leave it out in code.
export async function relaySend(args: RelaySendArgs, deps: RelaySendDeps = {}): Promise<RelaySendResult> {
  const db = deps.store ?? prisma;
  const subject = checksumAddress(args.subject);
  const publicClient = deps.publicClient ?? makePublicClient();

  // 1. Resume: an earlier attempt of this job already broadcast.
  if (args.jobId) {
    const prev = (await jobResult(db, args.jobId)).txHash;
    if (typeof prev === "string" && /^0x[0-9a-fA-F]{64}$/.test(prev)) {
      const hash = prev as Hex;
      const known = await publicClient.getTransaction({ hash }).then(
        () => true,
        (e: any) => {
          if (e?.name === "TransactionNotFoundError") return false;
          throw e; // the node didn't answer: retry
        },
      );
      if (!known) {
        throw nonRetryable(`relayed tx ${hash} is no longer known to the node — not resending it`);
      }
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS });
      await recordMined(db, { kind: args.kind, subject }, hash, receipt);
      return { txHash: hash, status: receipt.status, gasUsed: receipt.gasUsed, resumed: true };
    }
  }

  const { to, data, authorizationList } = args.request;
  if (args.request.value !== undefined && args.request.value !== 0n) {
    throw new RelayError("rejected", "the relayer never sends ETH");
  }
  let wallet: RelayWallet;
  try {
    wallet = deps.walletClient ?? relayerWalletClient();
  } catch (e) {
    throw new RelayError("disabled", e instanceof Error ? e.message : String(e));
  }
  const auth = authorizationList && authorizationList.length > 0 ? { authorizationList } : {};

  // 2. Simulate.
  let estimate: bigint;
  try {
    estimate = await publicClient.estimateGas({ account: wallet.account, to, data, value: 0n, ...auth });
  } catch (e: any) {
    if (isSimulationRevert(e)) {
      throw new RelayError("rejected", `simulation reverted: ${revertDetail(e) ?? e?.shortMessage ?? e?.message}`);
    }
    throw e; // RPC trouble: retry
  }
  if (estimate > args.maxGas) {
    throw new RelayError("rejected", `the call needs ${estimate} gas; the cap for this action is ${args.maxGas}`);
  }
  const buffered = (estimate * GAS_BUFFER_NUM) / GAS_BUFFER_DEN;
  const gas = buffered > args.maxGas ? args.maxGas : buffered;
  const fees = await publicClient.estimateFeesPerGas();
  const maxCostWei = gas * fees.maxFeePerGas;
  if (maxCostWei > BIGINT_MAX) {
    throw new RelayError("rejected", `max cost ${maxCostWei} wei is beyond what the relayer records`);
  }

  // 3. Rate limit, daily cap, budget and the kind's share, from RelayerSpend:
  // the subject's last 24 hours and two aggregates (spend-store.ts).
  const limits = relayerLimits();
  const now = Date.now();
  const [recent, totals] = await Promise.all([
    subjectSpendsSince(db, subject, new Date(now - DAY_MS)),
    spendTotalsSince(db, new Date(now - DAY_MS)),
  ]);
  const rate = checkRate(recent, subject, now, limits.ratePerMin);
  if (!rate.ok) {
    throw new RelayError(
      "rateLimited",
      `rate limit: ${rate.limit} relayed actions per minute per owner — try again in ${rate.retryAfterSec}s`,
    );
  }
  assertSubjectDaily(recent, subject, now, limits.subjectDaily);
  assertBudget(totals, args.kind, maxCostWei, limits.dailyGasWei);

  // 4. Send.
  const txHash = await wallet.sendTransaction({
    to,
    data,
    value: 0n,
    gas,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    ...auth,
  } as Parameters<RelayerWalletClient["sendTransaction"]>[0]);

  // 5. Record straight after broadcast, so a re-run waits instead of resending.
  try {
    await db.$transaction(async (tx) => {
      await tx.relayerSpend.create({
        data: { kind: args.kind, subject, status: "SENT", txHash, maxCostWei },
      });
      if (args.jobId) {
        const row = await tx.chainJob.findUnique({ where: { id: args.jobId }, select: { result: true } });
        const kept = isRecord(row?.result) ? row!.result : {};
        await tx.chainJob.update({
          where: { id: args.jobId },
          data: { result: { ...kept, txHash, relayStatus: "SENT" } as Prisma.InputJsonValue },
        });
      }
    });
  } catch (e) {
    // The tx is out; retrying would send it again. Fail loudly instead.
    console.error(`relayer: broadcast ${txHash} but could not record it:`, e);
    throw nonRetryable(`broadcast ${txHash} but could not record it — not retrying, to avoid a second send`);
  }

  // 6. Wait. A timeout throws; the retry resumes on the stored hash.
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, timeout: RECEIPT_TIMEOUT_MS });
  await recordMined(db, { kind: args.kind, subject }, txHash, receipt);

  // 7.
  return { txHash, status: receipt.status, gasUsed: receipt.gasUsed, resumed: false };
}
