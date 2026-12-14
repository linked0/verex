// Relayer policy: the pure half of the relayer (dec-02-smart-wallets-spec.md
// T10, §2.6, §4 "Relayer abuse").
//
//   - checkRate / checkSubjectDaily / budgetLeft: the per-subject rate limit,
//     the per-subject rolling 24-hour cap on sponsored actions and the rolling
//     24-hour gas budget, computed from RelayerSpend rows the caller loaded;
//   - the shared decoders for the inner calls a relayed action may make
//     (jUSD approve/transfer, CTF setApprovalForAll/redeemPositions);
//   - allowCall: the allowlist those decoders feed, shared by the 7702, Safe
//     and 4337 kinds;
//   - RelayError: a refusal the routes answer as 400 / 429 / 503 and the
//     worker fails at once (retryable === false, §8 item 5).
//
// No database, no chain, no env reads except through relayerLimits(env), so
// test/relayer-policy.test.ts runs offline.

import { decodeFunctionData, isAddress, parseAbi, zeroHash, type Address, type Hex } from "viem";

export type RelayKind = "7702" | "safe" | "4337";
export const RELAY_KINDS: readonly RelayKind[] = ["7702", "safe", "4337"];

/// Per-kind gas caps from spec §4 (a relayed request is refused when its
/// simulation needs more than this).
export const MAX_GAS_SETUP = 1_500_000n;
export const MAX_GAS_HANDLE_OPS = 3_000_000n;

/// RelayerSpend's wei columns are Postgres BIGINT (signed 64-bit, about
/// 9.22 ETH). A cost above this cannot be written, so it is refused before
/// anything is sent or signed (WP4 handoff).
export const BIGINT_MAX = 9_223_372_036_854_775_807n;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

// ── Refusals ────────────────────────────────────────────────────────────────

/// `code` is what the web keys its message on (lib/api.ts relayErrorKind).
export type RelayErrorCode = "rejected" | "rateLimited" | "budgetExhausted" | "disabled";

const STATUS: Record<RelayErrorCode, 400 | 429 | 503> = {
  rejected: 400,
  rateLimited: 429,
  budgetExhausted: 503,
  disabled: 503,
};

/// A relay request the policy refuses. Routes answer `{error, code}` with
/// `statusCode`; inside a RELAY job it fails the job at once, because a retry
/// cannot change the answer.
export class RelayError extends Error {
  readonly statusCode: 400 | 429 | 503;
  readonly retryable = false as const;
  constructor(
    readonly code: RelayErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RelayError";
    this.statusCode = STATUS[code];
  }
}

// ── Limits (env) ────────────────────────────────────────────────────────────

export interface RelayerLimits {
  /// Relayed actions per subject (owner EOA) per rolling minute.
  ratePerMin: number;
  /// Sponsored actions (relayed transactions and paymaster sponsorships) per
  /// subject per rolling 24 hours (P3, D4). The per-minute rate alone lets one
  /// owner take 8,640 a day; this keeps any single owner to a small slice of
  /// the shared budget before the relayer goes public on the devnet.
  subjectDaily: number;
  /// Rolling 24-hour gas budget across every subject, in wei.
  dailyGasWei: bigint;
  /// New accounts the relayer and the paymaster may onboard per rolling hour,
  /// across every subject: a 7702 setup that carries an authorization, a Safe
  /// createProxy, a 4337 deploy op (WP14 final review). Every sybil is a new
  /// account, so this bounds what made-up owners can start.
  onboardPerHour: number;
}

export const DEFAULT_RATE_PER_MIN = 6;
export const DEFAULT_SUBJECT_DAILY = 30;
export const DEFAULT_DAILY_GAS_WEI = 10n ** 18n;
export const DEFAULT_ONBOARD_PER_HOUR = 20;

function positiveInt(raw: string | undefined, fallback: number): number {
  const s = raw?.trim();
  const n = s && /^\d+$/.test(s) ? Number(s) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/// VEREX_RELAYER_RATE_PER_MIN (default 6), VEREX_RELAYER_SUBJECT_DAILY
/// (default 30), VEREX_RELAYER_DAILY_GAS_WEI (default 1 ETH) and
/// VEREX_RELAYER_ONBOARD_PER_HOUR (default 20). A missing or malformed value
/// falls back to the default.
export function relayerLimits(env: Record<string, string | undefined> = process.env): RelayerLimits {
  const dailyRaw = env.VEREX_RELAYER_DAILY_GAS_WEI?.trim();
  const daily = dailyRaw && /^\d+$/.test(dailyRaw) ? BigInt(dailyRaw) : null;
  return {
    ratePerMin: positiveInt(env.VEREX_RELAYER_RATE_PER_MIN, DEFAULT_RATE_PER_MIN),
    subjectDaily: positiveInt(env.VEREX_RELAYER_SUBJECT_DAILY, DEFAULT_SUBJECT_DAILY),
    dailyGasWei: daily !== null && daily > 0n ? daily : DEFAULT_DAILY_GAS_WEI,
    onboardPerHour: positiveInt(env.VEREX_RELAYER_ONBOARD_PER_HOUR, DEFAULT_ONBOARD_PER_HOUR),
  };
}

/// Each kind's share of the rolling 24-hour budget, in percent (WP14 final
/// review). Subjects cost nothing to make, so a per-subject limit can't stop a
/// flood of fresh keys; the shares make sure a flood through one kind leaves
/// the other kinds their own budget.
export const KIND_BUDGET_PCT: Record<RelayKind, bigint> = { "7702": 40n, safe: 40n, "4337": 20n };

/// The wei `kind` may spend in the rolling 24 hours.
export function kindBudgetCap(dailyWei: bigint, kind: RelayKind): bigint {
  return (dailyWei * KIND_BUDGET_PCT[kind]) / 100n;
}

// ── Rate limit and budget ───────────────────────────────────────────────────

/// The RelayerSpend fields the two checks read (a Prisma row fits).
export interface SpendLike {
  subject: string;
  createdAt: Date | string | number;
  /// "7702" | "safe" | "4337" (RelayerSpend.kind), for the per-kind shares.
  kind?: string;
  /// SIGNED | SENT | MINED. Informational: the cost below already says what
  /// is charged.
  status?: string;
  /// Charged at signing / broadcast: gas limit × max fee.
  maxCostWei?: bigint | null;
  /// The real cost once the receipt is in.
  gasCostWei?: bigint | null;
}

function millis(t: Date | string | number): number {
  return t instanceof Date ? t.getTime() : typeof t === "number" ? t : new Date(t).getTime();
}

function sameSubject(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export interface RateVerdict {
  ok: boolean;
  /// Spends by this subject in the window.
  used: number;
  limit: number;
  /// Seconds until the oldest spend in the window ages out (0 when ok).
  retryAfterSec: number;
}

/// ok while fewer than `limit` spends by `subject` fall in (now − windowMs, now].
function checkWindow(
  spends: readonly SpendLike[],
  subject: string,
  now: Date | number,
  limit: number,
  windowMs: number,
): RateVerdict {
  const t = millis(now);
  const inWindow = spends
    .filter((s) => sameSubject(s.subject, subject))
    .map((s) => millis(s.createdAt))
    .filter((c) => c > t - windowMs && c <= t)
    .sort((a, b) => a - b);
  const used = inWindow.length;
  if (used < limit) return { ok: true, used, limit, retryAfterSec: 0 };
  // The window frees a slot when the (used − limit + 1)-th oldest ages out.
  const freesAt = inWindow[used - limit]! + windowMs;
  return { ok: false, used, limit, retryAfterSec: Math.max(1, Math.ceil((freesAt - t) / 1000)) };
}

/// Per-subject rate limit over a rolling minute: ok while fewer than
/// `perMin` spends by `subject` fall in (now − 60 s, now]. Subjects compare
/// case-insensitively.
export function checkRate(
  spends: readonly SpendLike[],
  subject: string,
  now: Date | number,
  perMin: number,
): RateVerdict {
  return checkWindow(spends, subject, now, perMin, MINUTE_MS);
}

/// Per-subject cap over a rolling 24 hours (VEREX_RELAYER_SUBJECT_DAILY): ok
/// while fewer than `perDay` spends by `subject` fall in (now − 24 h, now].
/// Same rows and same subject rule as checkRate, so a caller that loaded the
/// subject's last 24 hours can run both.
export function checkSubjectDaily(
  spends: readonly SpendLike[],
  subject: string,
  now: Date | number,
  perDay: number,
): RateVerdict {
  return checkWindow(spends, subject, now, perDay, DAY_MS);
}

/// "45s", "12 min", "3 h 5 min".
function waitText(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const min = Math.ceil(sec / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}

/// Throw rateLimited (429) once `subject` has `perDay` sponsored actions in the
/// rolling 24 hours (checkSubjectDaily). Runs wherever checkRate does: the
/// routes' precheck, relaySend before a broadcast, and pm_getPaymasterData.
export function assertSubjectDaily(
  spends: readonly SpendLike[],
  subject: string,
  now: Date | number,
  perDay: number,
): void {
  const v = checkSubjectDaily(spends, subject, now, perDay);
  if (!v.ok) {
    throw new RelayError(
      "rateLimited",
      `daily cap: ${v.limit} sponsored actions per owner in 24 hours — try again in ${waitText(v.retryAfterSec)}`,
    );
  }
}

/// What one spend counts against the budget: the real cost once known,
/// otherwise the upper bound it was charged at.
export function spendCost(s: SpendLike): bigint {
  return s.gasCostWei ?? s.maxCostWei ?? 0n;
}

/// Wei charged in the rolling 24 hours (now − 24 h, now], across every subject.
export function budgetSpent(spends: readonly SpendLike[], now: Date | number): bigint {
  const t = millis(now);
  let spent = 0n;
  for (const s of spends) {
    const c = millis(s.createdAt);
    if (c > t - DAY_MS && c <= t) spent += spendCost(s);
  }
  return spent;
}

/// Wei left in the rolling 24-hour budget. Never negative.
export function budgetLeft(spends: readonly SpendLike[], now: Date | number, dailyWei: bigint): bigint {
  const spent = budgetSpent(spends, now);
  return spent >= dailyWei ? 0n : dailyWei - spent;
}

/// What the rolling 24 hours spent, in total and per kind. The live paths get
/// it from two SQL aggregates (relayer/spend-store.ts), never by loading rows.
export interface SpendTotals {
  total: bigint;
  byKind: Partial<Record<string, bigint>>;
}

/// SpendTotals from rows (tests, and the in-memory ledgers), over the same
/// window as budgetSpent.
export function spendTotals(spends: readonly SpendLike[], now: Date | number): SpendTotals {
  const t = millis(now);
  const byKind: Record<string, bigint> = {};
  let total = 0n;
  for (const s of spends) {
    const c = millis(s.createdAt);
    if (!(c > t - DAY_MS && c <= t)) continue;
    const cost = spendCost(s);
    total += cost;
    const k = s.kind ?? "";
    byKind[k] = (byKind[k] ?? 0n) + cost;
  }
  return { total, byKind };
}

/// `max - spent`, never negative.
export function leftOf(max: bigint, spent: bigint): bigint {
  return spent >= max ? 0n : max - spent;
}

/// Throw budgetExhausted unless `costWei` fits both the whole budget and
/// `kind`'s share of it (KIND_BUDGET_PCT). `costWei` 0 asks only whether
/// anything is left (the routes' precheck).
export function assertBudget(totals: SpendTotals, kind: RelayKind, costWei: bigint, dailyWei: bigint): void {
  const left = leftOf(dailyWei, totals.total);
  if (costWei === 0n ? left === 0n : costWei > left) {
    throw new RelayError(
      "budgetExhausted",
      costWei === 0n
        ? "the relayer's 24-hour gas budget is used up — try again later"
        : `the relayer's 24-hour gas budget has ${left} wei left; this needs up to ${costWei}`,
    );
  }
  const cap = kindBudgetCap(dailyWei, kind);
  const kindLeft = leftOf(cap, totals.byKind[kind] ?? 0n);
  if (costWei === 0n ? kindLeft === 0n : costWei > kindLeft) {
    throw new RelayError(
      "budgetExhausted",
      `the ${kind} share of the 24-hour budget (${KIND_BUDGET_PCT[kind]}%, ${cap} wei) has ${kindLeft} wei left` +
        (costWei === 0n ? " — try again later" : `; this needs up to ${costWei}`),
    );
  }
}

// ── Decoders ────────────────────────────────────────────────────────────────

const erc20ApproveAbi = parseAbi(["function approve(address spender, uint256 amount) returns (bool)"]);
const erc20TransferAbi = parseAbi(["function transfer(address to, uint256 amount) returns (bool)"]);
const setApprovalForAllAbi = parseAbi(["function setApprovalForAll(address operator, bool approved)"]);
const redeemPositionsAbi = parseAbi([
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
]);

function decodeOne<const abi extends readonly unknown[]>(abi: abi, data: Hex | string): readonly unknown[] | null {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]*$/.test(data) || data.length < 10) return null;
  try {
    const { args } = decodeFunctionData({ abi: abi as any, data: data as Hex });
    return (args ?? []) as readonly unknown[];
  } catch {
    return null; // another selector, or arguments that don't decode
  }
}

/// `approve(spender, amount)` on an ERC-20, or null.
export function decodeErc20Approve(data: Hex | string): { spender: Address; amount: bigint } | null {
  const a = decodeOne(erc20ApproveAbi, data);
  return a ? { spender: a[0] as Address, amount: a[1] as bigint } : null;
}

/// `transfer(to, amount)` on an ERC-20, or null.
export function decodeErc20Transfer(data: Hex | string): { to: Address; amount: bigint } | null {
  const a = decodeOne(erc20TransferAbi, data);
  return a ? { to: a[0] as Address, amount: a[1] as bigint } : null;
}

/// `setApprovalForAll(operator, approved)` on the CTF (ERC-1155), or null.
export function decodeSetApprovalForAll(data: Hex | string): { operator: Address; approved: boolean } | null {
  const a = decodeOne(setApprovalForAllAbi, data);
  return a ? { operator: a[0] as Address, approved: a[1] as boolean } : null;
}

/// `redeemPositions(collateral, parentCollectionId, conditionId, indexSets)`
/// on the CTF, or null.
export function decodeRedeemPositions(data: Hex | string): {
  collateralToken: Address;
  parentCollectionId: Hex;
  conditionId: Hex;
  indexSets: readonly bigint[];
} | null {
  const a = decodeOne(redeemPositionsAbi, data);
  return a
    ? {
        collateralToken: a[0] as Address,
        parentCollectionId: a[1] as Hex,
        conditionId: a[2] as Hex,
        indexSets: a[3] as readonly bigint[],
      }
    : null;
}

// ── The allowlist ───────────────────────────────────────────────────────────

/// One inner call a relayed action makes from the user's account (a 7702
/// execution, a SafeTx with operation 0, a UserOp `execute`).
export interface RelayCall {
  to: string;
  data: Hex | string;
  value?: bigint | null;
}

export interface PolicyCtx {
  jusd: string;
  ctf: string;
  /// The active exchange (`/config.exchange`): the only approve / operator target.
  activeExchange: string;
  /// The EOA that controls the account: the only transfer recipient.
  owner: string;
  /// conditionIds of RESOLVED markets (any case).
  resolvedConditionIds: Iterable<string>;
}

export type AllowedCall =
  | { kind: "approve"; spender: Address; amount: bigint }
  | { kind: "setApprovalForAll"; operator: Address }
  | { kind: "redeem"; conditionId: Hex }
  | { kind: "transfer"; to: Address; amount: bigint };

export type CallVerdict = { ok: true; call: AllowedCall } | { ok: false; reason: string };

function same(a: string, b: string): boolean {
  return isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && a.toLowerCase() === b.toLowerCase();
}

const deny = (reason: string): CallVerdict => ({ ok: false, reason });

/// Whether a relayed account may make `call`. Allowed, and nothing else:
///   - jUSD `approve(activeExchange, any amount)`;
///   - jUSD `transfer(owner, amount > 0)` (withdrawals go back to the owner only);
///   - CTF `setApprovalForAll(activeExchange, true)`;
///   - CTF `redeemPositions(jUSD, 0x0, <a RESOLVED market's conditionId>, [1, 2])`.
/// No call may carry ETH.
export function allowCall(call: RelayCall, ctx: PolicyCtx): CallVerdict {
  if (call.value !== undefined && call.value !== null && call.value !== 0n) {
    return deny("a relayed call may not send ETH");
  }
  if (typeof call.to !== "string" || !isAddress(call.to, { strict: false })) {
    return deny("call target is not an address");
  }

  if (same(call.to, ctx.jusd)) {
    const approve = decodeErc20Approve(call.data);
    if (approve) {
      return same(approve.spender, ctx.activeExchange)
        ? { ok: true, call: { kind: "approve", spender: approve.spender, amount: approve.amount } }
        : deny(`jUSD approve is allowed only to the active exchange ${ctx.activeExchange}, not ${approve.spender}`);
    }
    const transfer = decodeErc20Transfer(call.data);
    if (transfer) {
      if (!same(transfer.to, ctx.owner)) {
        return deny(`jUSD transfer is allowed only back to the owner ${ctx.owner}, not ${transfer.to}`);
      }
      if (transfer.amount <= 0n) return deny("jUSD transfer amount must be positive");
      return { ok: true, call: { kind: "transfer", to: transfer.to, amount: transfer.amount } };
    }
    return deny("only approve and transfer are allowed on jUSD");
  }

  if (same(call.to, ctx.ctf)) {
    const sa = decodeSetApprovalForAll(call.data);
    if (sa) {
      if (!same(sa.operator, ctx.activeExchange)) {
        return deny(`CTF setApprovalForAll is allowed only for the active exchange ${ctx.activeExchange}, not ${sa.operator}`);
      }
      if (!sa.approved) return deny("CTF setApprovalForAll must approve (true)");
      return { ok: true, call: { kind: "setApprovalForAll", operator: sa.operator } };
    }
    const r = decodeRedeemPositions(call.data);
    if (r) {
      if (!same(r.collateralToken, ctx.jusd)) {
        return deny(`redeemPositions collateral must be jUSD ${ctx.jusd}, not ${r.collateralToken}`);
      }
      if (r.parentCollectionId.toLowerCase() !== zeroHash) {
        return deny("redeemPositions parentCollectionId must be 0x0");
      }
      if (r.indexSets.length !== 2 || r.indexSets[0] !== 1n || r.indexSets[1] !== 2n) {
        return deny("redeemPositions indexSets must be [1, 2]");
      }
      const resolved = new Set([...ctx.resolvedConditionIds].map((c) => c.toLowerCase()));
      if (!resolved.has(r.conditionId.toLowerCase())) {
        return deny(`conditionId ${r.conditionId} is not a resolved market's condition`);
      }
      return { ok: true, call: { kind: "redeem", conditionId: r.conditionId } };
    }
    return deny("only setApprovalForAll and redeemPositions are allowed on the CTF");
  }

  return deny(`call target ${call.to} is neither jUSD nor the CTF`);
}

/// `allowCall` that throws a RelayError("rejected") with the reason.
export function assertAllowedCall(call: RelayCall, ctx: PolicyCtx): AllowedCall {
  const v = allowCall(call, ctx);
  if (!v.ok) throw new RelayError("rejected", v.reason);
  return v.call;
}

// ── JSON ────────────────────────────────────────────────────────────────────

/// `value` as plain JSON: bigints become decimal strings (§2.6 "Bigints
/// travel as decimal strings"), undefined fields are dropped. For job payloads
/// and results, which Prisma stores as JSON.
export function toJsonSafe<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) ?? "null");
}
