// Relayer policy (src/relayer/policy.ts): the per-subject rate limit and
// daily cap, the rolling 24-hour budget, the four inner-call decoders and the allowlist they
// feed. Pure — no database, no chain. Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData, parseAbi, zeroHash, type Address, type Hex } from "viem";

import {
  BIGINT_MAX,
  DEFAULT_DAILY_GAS_WEI,
  DEFAULT_ONBOARD_PER_HOUR,
  DEFAULT_RATE_PER_MIN,
  DEFAULT_SUBJECT_DAILY,
  KIND_BUDGET_PCT,
  RelayError,
  allowCall,
  assertAllowedCall,
  assertBudget,
  assertSubjectDaily,
  budgetLeft,
  budgetSpent,
  checkRate,
  checkSubjectDaily,
  decodeErc20Approve,
  decodeErc20Transfer,
  decodeRedeemPositions,
  decodeSetApprovalForAll,
  kindBudgetCap,
  relayerLimits,
  spendCost,
  spendTotals,
  toJsonSafe,
  type PolicyCtx,
  type SpendLike,
} from "../src/relayer/policy";

const JUSD: Address = "0x9aAE996165b442F77405381fD520F5f5875a79eC";
const CTF: Address = "0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc";
const EXCHANGE_A: Address = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6";
const EXCHANGE_B: Address = "0xADdFC5A8e081398bC233f26A6616fa98B21F3F38";
const OWNER: Address = "0x1111111111111111111111111111111111111111";
const STRANGER: Address = "0x2222222222222222222222222222222222222222";
const OTHER_TOKEN: Address = "0x3333333333333333333333333333333333333333";
const RESOLVED: Hex = `0x${"ab".repeat(32)}`;
const UNRESOLVED: Hex = `0x${"cd".repeat(32)}`;
const MAX = 2n ** 256n - 1n;

const erc20 = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function transferFrom(address from, address to, uint256 amount) returns (bool)",
]);
const ctf = parseAbi([
  "function setApprovalForAll(address operator, bool approved)",
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
  "function safeTransferFrom(address from, address to, uint256 id, uint256 value, bytes data)",
]);

const approve = (spender: Address, amount = MAX) =>
  encodeFunctionData({ abi: erc20, functionName: "approve", args: [spender, amount] });
const transfer = (to: Address, amount: bigint) =>
  encodeFunctionData({ abi: erc20, functionName: "transfer", args: [to, amount] });
const setApprovalForAll = (operator: Address, approved = true) =>
  encodeFunctionData({ abi: ctf, functionName: "setApprovalForAll", args: [operator, approved] });
const redeem = (collateral: Address, conditionId: Hex, indexSets = [1n, 2n], parent: Hex = zeroHash) =>
  encodeFunctionData({ abi: ctf, functionName: "redeemPositions", args: [collateral, parent, conditionId, indexSets] });

const ctx: PolicyCtx = {
  jusd: JUSD,
  ctf: CTF,
  activeExchange: EXCHANGE_A,
  owner: OWNER,
  resolvedConditionIds: [RESOLVED],
};

const NOW = Date.UTC(2026, 11, 2, 9, 0, 0);
const secAgo = (s: number) => new Date(NOW - s * 1000);

// ── rate limit ──────────────────────────────────────────────────────────────

test("checkRate: allows up to perMin spends per subject per rolling minute", () => {
  const five: SpendLike[] = [1, 10, 20, 30, 59].map((s) => ({ subject: OWNER, createdAt: secAgo(s) }));
  assert.deepEqual(checkRate(five, OWNER, NOW, 6), { ok: true, used: 5, limit: 6, retryAfterSec: 0 });

  const six = [...five, { subject: OWNER, createdAt: secAgo(40) }];
  const v = checkRate(six, OWNER, NOW, 6);
  assert.equal(v.ok, false);
  assert.equal(v.used, 6);
  // the oldest (59 s ago) ages out in 1 s
  assert.equal(v.retryAfterSec, 1);
});

test("checkRate: other subjects and spends older than a minute don't count; subjects ignore case", () => {
  const spends: SpendLike[] = [
    ...Array.from({ length: 6 }, () => ({ subject: STRANGER, createdAt: secAgo(5) })),
    ...Array.from({ length: 6 }, () => ({ subject: OWNER, createdAt: secAgo(61) })),
    { subject: OWNER.toLowerCase(), createdAt: secAgo(3) },
    { subject: OWNER.toUpperCase().replace("0X", "0x"), createdAt: secAgo(4).toISOString() },
  ];
  const v = checkRate(spends, OWNER, NOW, 6);
  assert.equal(v.ok, true);
  assert.equal(v.used, 2);
  assert.equal(checkRate(spends, STRANGER, NOW, 6).ok, false);
});

test("checkRate: retryAfter waits for enough spends to age out", () => {
  const spends: SpendLike[] = [50, 40, 5, 4].map((s) => ({ subject: OWNER, createdAt: secAgo(s) }));
  // limit 2, used 4: three must age out before one more fits, and the third
  // oldest (5 s ago) does so in 55 s
  const v = checkRate(spends, OWNER, NOW, 2);
  assert.equal(v.ok, false);
  assert.equal(v.retryAfterSec, 55);
});

// ── budget ──────────────────────────────────────────────────────────────────

test("budgetLeft: real cost when mined, the charged upper bound until then", () => {
  const spends: SpendLike[] = [
    { subject: OWNER, createdAt: secAgo(10), status: "MINED", maxCostWei: 900n, gasCostWei: 100n },
    { subject: STRANGER, createdAt: secAgo(20), status: "SENT", maxCostWei: 300n, gasCostWei: null },
    { subject: OWNER, createdAt: secAgo(30), status: "SIGNED", maxCostWei: 50n },
    // a paymaster signature reconciled later counts its real cost
    { subject: OWNER, createdAt: secAgo(40), status: "SIGNED", maxCostWei: 500n, gasCostWei: 7n },
  ];
  assert.equal(spendCost(spends[0]!), 100n);
  assert.equal(spendCost(spends[1]!), 300n);
  assert.equal(budgetLeft(spends, NOW, 1_000n), 1_000n - 100n - 300n - 50n - 7n);
});

// ── P3 (D4): the per-subject daily cap ──────────────────────────────────────

test("checkSubjectDaily: up to perDay spends per subject in a rolling 24 hours; older, other subjects and case don't matter", () => {
  const day = 24 * 3600;
  // 29 spends spread over the last day (none in the last minute), plus noise.
  const spends: SpendLike[] = Array.from({ length: 29 }, (_, i) => ({ subject: OWNER, createdAt: secAgo(120 + i * 2_900) }));
  spends.push({ subject: OWNER, createdAt: secAgo(day + 1) }); // aged out
  spends.push({ subject: STRANGER, createdAt: secAgo(10) }); // someone else
  assert.deepEqual(checkSubjectDaily(spends, OWNER, NOW, 30), { ok: true, used: 29, limit: 30, retryAfterSec: 0 });
  // The 30th (upper-case subject) fills it: the next is refused, though the per-minute rate is far from full.
  spends.push({ subject: OWNER.toUpperCase().replace("0X", "0x"), createdAt: secAgo(5) });
  const v = checkSubjectDaily(spends, OWNER.toLowerCase(), NOW, 30);
  assert.equal(v.ok, false);
  assert.equal(v.used, 30);
  assert.equal(checkRate(spends, OWNER, NOW, 6).ok, true, "the minute rate alone would let it through");
  // A slot frees when the oldest in-window spend (120 + 28 × 2900 s ago) turns 24 h old.
  assert.equal(v.retryAfterSec, day - (120 + 28 * 2_900));
  assert.deepEqual(checkSubjectDaily([], OWNER, NOW, DEFAULT_SUBJECT_DAILY), { ok: true, used: 0, limit: 30, retryAfterSec: 0 });
});

test("assertSubjectDaily: a 429 rateLimited RelayError naming the cap and the wait; nothing below the cap", () => {
  const spends: SpendLike[] = [
    { subject: OWNER, createdAt: secAgo(23 * 3600 + 59 * 60) }, // ages out in 60 s
    { subject: OWNER, createdAt: secAgo(3600) },
  ];
  assert.doesNotThrow(() => assertSubjectDaily(spends, OWNER, NOW, 3));
  assert.doesNotThrow(() => assertSubjectDaily(spends, STRANGER, NOW, 1));
  const refused = (perDay: number, list: SpendLike[], wait: RegExp) =>
    assert.throws(
      () => assertSubjectDaily(list, OWNER, NOW, perDay),
      (e: unknown) =>
        e instanceof RelayError &&
        e.code === "rateLimited" &&
        e.statusCode === 429 &&
        new RegExp(`daily cap: ${perDay} sponsored actions per owner in 24 hours — try again in ${wait.source}$`).test(e.message),
    );
  refused(2, spends, /1 min/);
  refused(1, [{ subject: OWNER, createdAt: secAgo(23 * 3600 + 59 * 60 + 15) }], /45s/);
  refused(1, [{ subject: OWNER, createdAt: secAgo(3600) }], /23 h 0 min/);
});

test("budgetLeft: the window is a rolling 24 hours, and it never goes negative", () => {
  const day = 24 * 3600;
  const spends: SpendLike[] = [
    { subject: OWNER, createdAt: secAgo(day + 1), maxCostWei: 10_000n, gasCostWei: 10_000n },
    { subject: OWNER, createdAt: secAgo(day - 1), maxCostWei: 400n, gasCostWei: 400n },
  ];
  assert.equal(budgetSpent(spends, NOW), 400n);
  assert.equal(budgetLeft(spends, NOW, 1_000n), 600n);
  assert.equal(budgetLeft(spends, NOW, 300n), 0n);
  assert.equal(budgetLeft([], NOW, 1_000n), 1_000n);
});

test("relayerLimits: env values, else the defaults", () => {
  const defaults = {
    ratePerMin: DEFAULT_RATE_PER_MIN,
    subjectDaily: DEFAULT_SUBJECT_DAILY,
    dailyGasWei: DEFAULT_DAILY_GAS_WEI,
    onboardPerHour: DEFAULT_ONBOARD_PER_HOUR,
  };
  assert.deepEqual(relayerLimits({}), defaults);
  assert.deepEqual(
    relayerLimits({
      VEREX_RELAYER_RATE_PER_MIN: "3",
      VEREX_RELAYER_SUBJECT_DAILY: " 12\n",
      VEREX_RELAYER_DAILY_GAS_WEI: "5000000000000000",
      VEREX_RELAYER_ONBOARD_PER_HOUR: "5",
    }),
    { ratePerMin: 3, subjectDaily: 12, dailyGasWei: 5_000_000_000_000_000n, onboardPerHour: 5 },
  );
  assert.deepEqual(
    relayerLimits({
      VEREX_RELAYER_RATE_PER_MIN: "0",
      VEREX_RELAYER_SUBJECT_DAILY: "ten",
      VEREX_RELAYER_DAILY_GAS_WEI: "1e18",
      VEREX_RELAYER_ONBOARD_PER_HOUR: "-1",
    }),
    defaults,
  );
  assert.equal(DEFAULT_SUBJECT_DAILY, 30);
  assert.equal(DEFAULT_DAILY_GAS_WEI, 10n ** 18n);
  assert.equal(DEFAULT_ONBOARD_PER_HOUR, 20);
  assert.equal(BIGINT_MAX, 2n ** 63n - 1n);
});

test("kind shares: 40/40/20 of the daily budget; assertBudget checks the whole budget, then the kind's share", () => {
  assert.deepEqual(KIND_BUDGET_PCT, { "7702": 40n, safe: 40n, "4337": 20n });
  assert.equal(Object.values(KIND_BUDGET_PCT).reduce((a, b) => a + b, 0n), 100n);
  assert.equal(kindBudgetCap(1_000n, "7702"), 400n);
  assert.equal(kindBudgetCap(1_000n, "4337"), 200n);
  const spends: SpendLike[] = [
    { subject: OWNER, kind: "4337", createdAt: secAgo(10), maxCostWei: 150n },
    { subject: STRANGER, kind: "4337", createdAt: secAgo(20), maxCostWei: 900n, gasCostWei: 50n },
    { subject: OWNER, kind: "7702", createdAt: secAgo(30), gasCostWei: 390n },
    { subject: OWNER, kind: "safe", createdAt: secAgo(24 * 3600 + 1), gasCostWei: 999n }, // a day old
  ];
  const totals = spendTotals(spends, NOW);
  assert.deepEqual(totals, { total: 590n, byKind: { "4337": 200n, "7702": 390n } });
  assert.equal(totals.total, budgetSpent(spends, NOW));
  // 4337 is at its 20%: refused, though 410 wei of the budget is left.
  assert.throws(
    () => assertBudget(totals, "4337", 1n, 1_000n),
    (e: unknown) => e instanceof RelayError && e.code === "budgetExhausted" && /the 4337 share .*\(20%, 200 wei\) has 0 wei left; this needs up to 1/.test(e.message),
  );
  // ... while 7702 and Safe keep theirs.
  assert.doesNotThrow(() => assertBudget(totals, "7702", 10n, 1_000n));
  assert.throws(() => assertBudget(totals, "7702", 11n, 1_000n), /the 7702 share/);
  assert.doesNotThrow(() => assertBudget(totals, "safe", 400n, 1_000n));
  // The whole budget comes first.
  assert.throws(() => assertBudget(totals, "safe", 411n, 1_000n), /24-hour gas budget has 410 wei left; this needs up to 411/);
  // Cost 0 (the routes' precheck) asks only whether anything is left.
  assert.throws(() => assertBudget(totals, "4337", 0n, 1_000n), /the 4337 share .* has 0 wei left — try again later/);
  assert.doesNotThrow(() => assertBudget(totals, "7702", 0n, 1_000n));
  assert.throws(() => assertBudget({ total: 1_000n, byKind: {} }, "7702", 0n, 1_000n), /used up/);
});

// ── decoders ────────────────────────────────────────────────────────────────

test("decoders read their own selector and nothing else", () => {
  assert.deepEqual(decodeErc20Approve(approve(EXCHANGE_A, 5n)), { spender: EXCHANGE_A, amount: 5n });
  assert.deepEqual(decodeErc20Transfer(transfer(OWNER, 7n)), { to: OWNER, amount: 7n });
  assert.deepEqual(decodeSetApprovalForAll(setApprovalForAll(EXCHANGE_B, false)), {
    operator: EXCHANGE_B,
    approved: false,
  });
  assert.deepEqual(decodeRedeemPositions(redeem(JUSD, RESOLVED)), {
    collateralToken: JUSD,
    parentCollectionId: zeroHash,
    conditionId: RESOLVED,
    indexSets: [1n, 2n],
  });

  assert.equal(decodeErc20Approve(transfer(OWNER, 1n)), null);
  assert.equal(decodeErc20Transfer(approve(OWNER)), null);
  assert.equal(decodeSetApprovalForAll(redeem(JUSD, RESOLVED)), null);
  assert.equal(decodeRedeemPositions(setApprovalForAll(EXCHANGE_A)), null);
  for (const junk of ["0x", "0x095ea7b3", "0x095ea7b3deadbeef", "not hex", ""]) {
    assert.equal(decodeErc20Approve(junk), null, junk);
  }
});

// ── allowCall ───────────────────────────────────────────────────────────────

const ok = (to: Address, data: Hex, c: PolicyCtx = ctx) => {
  const v = allowCall({ to, data }, c);
  assert.equal(v.ok, true, v.ok ? "" : v.reason);
  return v.ok ? v.call : null;
};
const denied = (to: Address, data: Hex, pattern: RegExp, extra: { value?: bigint } = {}, c: PolicyCtx = ctx) => {
  const v = allowCall({ to, data, ...extra }, c);
  assert.equal(v.ok, false, `expected a refusal matching ${pattern}`);
  if (!v.ok) assert.match(v.reason, pattern);
};

test("allowCall: jUSD approve only to the active exchange", () => {
  assert.deepEqual(ok(JUSD, approve(EXCHANGE_A)), { kind: "approve", spender: EXCHANGE_A, amount: MAX });
  denied(JUSD, approve(STRANGER), /only to the active exchange/);
  // B while A is active, and A while B is active
  denied(JUSD, approve(EXCHANGE_B), /only to the active exchange/);
  ok(JUSD, approve(EXCHANGE_B), { ...ctx, activeExchange: EXCHANGE_B });
  denied(JUSD, approve(EXCHANGE_A), /only to the active exchange/, {}, { ...ctx, activeExchange: EXCHANGE_B });
});

test("allowCall: jUSD transfer only back to the owner", () => {
  assert.deepEqual(ok(JUSD, transfer(OWNER, 10n)), { kind: "transfer", to: OWNER, amount: 10n });
  denied(JUSD, transfer(STRANGER, 10n), /only back to the owner/);
  denied(JUSD, transfer(OWNER, 0n), /must be positive/);
  const transferFrom = encodeFunctionData({ abi: erc20, functionName: "transferFrom", args: [OWNER, STRANGER, 1n] });
  denied(JUSD, transferFrom, /only approve and transfer/);
});

test("allowCall: CTF setApprovalForAll(active exchange, true) only", () => {
  assert.deepEqual(ok(CTF, setApprovalForAll(EXCHANGE_A)), { kind: "setApprovalForAll", operator: EXCHANGE_A });
  denied(CTF, setApprovalForAll(STRANGER), /only for the active exchange/);
  denied(CTF, setApprovalForAll(EXCHANGE_A, false), /must approve/);
  const move = encodeFunctionData({
    abi: ctf,
    functionName: "safeTransferFrom",
    args: [OWNER, STRANGER, 1n, 1n, "0x"],
  });
  denied(CTF, move, /only setApprovalForAll and redeemPositions/);
});

test("allowCall: redeemPositions only for jUSD, the root collection, [1,2] and a resolved condition", () => {
  assert.deepEqual(ok(CTF, redeem(JUSD, RESOLVED)), { kind: "redeem", conditionId: RESOLVED });
  denied(CTF, redeem(OTHER_TOKEN, RESOLVED), /collateral must be jUSD/);
  denied(CTF, redeem(JUSD, UNRESOLVED), /not a resolved market/);
  denied(CTF, redeem(JUSD, RESOLVED, [1n]), /indexSets must be \[1, 2\]/);
  denied(CTF, redeem(JUSD, RESOLVED, [2n, 1n]), /indexSets must be \[1, 2\]/);
  denied(CTF, redeem(JUSD, RESOLVED, [1n, 2n], `0x${"01".repeat(32)}`), /parentCollectionId/);
  // a Set and an upper-case conditionId work too
  ok(CTF, redeem(JUSD, RESOLVED), { ...ctx, resolvedConditionIds: new Set([RESOLVED.toUpperCase().replace("0X", "0x")]) });
  denied(CTF, redeem(JUSD, RESOLVED), /not a resolved market/, {}, { ...ctx, resolvedConditionIds: [] });
});

test("allowCall: no ETH, no other targets; addresses compare case-insensitively", () => {
  denied(JUSD, approve(EXCHANGE_A), /may not send ETH/, { value: 1n });
  ok(JUSD, approve(EXCHANGE_A)); // value omitted
  assert.equal(allowCall({ to: JUSD, data: approve(EXCHANGE_A), value: 0n }, ctx).ok, true);
  denied(EXCHANGE_A, approve(EXCHANGE_A), /neither jUSD nor the CTF/);
  denied(STRANGER, transfer(OWNER, 1n), /neither jUSD nor the CTF/);
  assert.equal(allowCall({ to: "nope", data: "0x" }, ctx).ok, false);

  const lower: PolicyCtx = {
    ...ctx,
    jusd: JUSD.toLowerCase(),
    ctf: CTF.toLowerCase(),
    activeExchange: EXCHANGE_A.toLowerCase(),
    owner: OWNER.toLowerCase(),
  };
  ok(JUSD, approve(EXCHANGE_A), lower);
  ok(CTF, setApprovalForAll(EXCHANGE_A), lower);
  ok(JUSD, transfer(OWNER, 1n), lower);
  ok(CTF, redeem(JUSD, RESOLVED), lower);
});

test("assertAllowedCall throws a non-retryable 400 RelayError", () => {
  assert.equal(assertAllowedCall({ to: JUSD, data: approve(EXCHANGE_A) }, ctx).kind, "approve");
  assert.throws(
    () => assertAllowedCall({ to: JUSD, data: approve(STRANGER) }, ctx),
    (e: unknown) =>
      e instanceof RelayError && e.code === "rejected" && e.statusCode === 400 && e.retryable === false,
  );
});

test("RelayError maps codes to HTTP statuses", () => {
  assert.equal(new RelayError("rejected", "x").statusCode, 400);
  assert.equal(new RelayError("rateLimited", "x").statusCode, 429);
  assert.equal(new RelayError("budgetExhausted", "x").statusCode, 503);
  assert.equal(new RelayError("disabled", "x").statusCode, 503);
});

test("toJsonSafe: bigints become decimal strings, undefined fields drop", () => {
  assert.deepEqual(toJsonSafe({ a: 1n, b: [2n, { c: MAX }], d: undefined, e: "x" }), {
    a: "1",
    b: ["2", { c: MAX.toString() }],
    e: "x",
  });
});
