// Market resolution (operator #0 = manual oracle) and winner redemption —
// async since rev 2: the DB flips immediately (status, prices, cancelled
// books) and the on-chain reportPayouts / redeemPositions run behind a
// ChainJob. The worker is strictly FIFO, so a redeem queued after a
// resolve can never hit the chain before the payouts are reported.

import { formatUnits, getAddress, parseEventLogs, type Hex } from "viem";
import type { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { account, loadChain } from "./chain";
import { DEMO_WALLET_RANGE, isDemoWallet } from "./demo-wallets";
import { redemptionOf, splitSides } from "./redeem-burns";
import { enqueueJob, registerHandler } from "./worker";
import { checksumAddress, type Address } from "@verex/sdk";

function httpError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

export interface ResolveRequest {
  slug: string;
  outcome: "Yes" | "No";
  /// Must be 0 — resolution is operator-only (convention auth, like the rest
  /// of the demo API).
  accountIndex: number;
}

export interface ResolveResult {
  jobId: string;
  slug: string;
  resolvedOutcome: "Yes" | "No";
  settlement: "PENDING";
}

interface ResolveEntry {
  marketId: string;
  questionId: string;
  payouts: [number, number]; // [Yes, No]
}

interface ResolvePayload {
  entries: ResolveEntry[];
  groupId?: string;
}

/// DB-side resolution of one market: freeze prices at 1/0, cancel the whole
/// book, chart the final point. Runs inside the caller's transaction.
async function resolveMarketRows(
  tx: Prisma.TransactionClient,
  market: { id: string; outcomes: { id: string; label: string }[] },
  winnerLabel: "Yes" | "No",
) {
  const winner = market.outcomes.find((o) => o.label === winnerLabel)!;
  const loser = market.outcomes.find((o) => o.label !== winnerLabel)!;
  await tx.market.update({
    where: { id: market.id },
    data: { status: "RESOLVED", resolvedOutcomeId: winner.id, quoteCenter: winnerLabel === "Yes" ? 1 : 0 },
  });
  await tx.outcome.update({ where: { id: winner.id }, data: { price: 1 } });
  await tx.outcome.update({ where: { id: loser.id }, data: { price: 0 } });
  await tx.order.updateMany({
    where: { marketId: market.id, status: { in: ["OPEN", "PARTIALLY_FILLED"] } },
    data: { status: "CANCELLED" },
  });
  await tx.pricePoint.create({ data: { marketId: market.id, price: winnerLabel === "Yes" ? 1 : 0 } });
}

/// Resolve a standalone binary market. Group members can't be resolved
/// individually — outcomes there are mutually exclusive, so the whole
/// group resolves at once (resolveGroup).
export async function resolveMarket(req: ResolveRequest): Promise<ResolveResult> {
  if (req.accountIndex !== 0) throw httpError("only the operator (#0) can resolve", 403);
  if (req.outcome !== "Yes" && req.outcome !== "No") throw httpError("outcome must be Yes or No", 400);
  const chain = await loadChain();
  if (chain.chainId === 0) throw httpError("resolution is disabled in this environment", 400);

  const market = await prisma.market.findUnique({
    where: { slug: req.slug },
    include: { outcomes: true },
  });
  if (!market) throw httpError("market not found", 404);
  if (market.status !== "OPEN") throw httpError("market is already resolved", 400);
  if (market.groupId) {
    throw httpError("this market belongs to a group — resolve the group with its winner instead", 400);
  }
  // A UMA market's condition is owned by the adapter, not the operator. A
  // reportPayouts from the operator here would NOT fail loudly — the CTF
  // derives the condition from msg.sender, so it would silently report on a
  // different condition that holds none of this market's positions, leaving
  // the real one unresolved forever. Refuse instead.
  if (market.oracleType === "UMA") {
    throw httpError(
      "this market resolves through UMA — its result can't be chosen. Use " +
        "POST /markets/:slug/uma-resolve once UMA has settled the question",
      400,
    );
  }

  await prisma.$transaction(async (tx) => {
    await resolveMarketRows(tx, market, req.outcome);
  });

  const payload: ResolvePayload = {
    entries: [
      {
        marketId: market.id,
        questionId: market.questionId,
        payouts: req.outcome === "Yes" ? [1, 0] : [0, 1],
      },
    ],
  };
  const jobId = await enqueueJob("RESOLVE", payload);
  return { jobId, slug: market.slug, resolvedOutcome: req.outcome, settlement: "PENDING" };
}

export interface UmaResolveResult {
  slug: string;
  /// null when UMA settled "unresolvable" — both sides redeem half, so there
  /// is no winning outcome to record.
  resolvedOutcome: "Yes" | "No" | null;
  payouts: [number, number];
  txHash: string | null; // null when the condition was already reported
}

/// Resolve a UMA market by copying whatever UMA settled.
///
/// The control flow is deliberately the OPPOSITE of the operator path. There,
/// the DB flips first and the chain follows behind a job, because the operator
/// already knows the answer it is about to report. Here nobody knows it until
/// UMA settles — so the chain leads, and the DB copies the result back. Doing
/// it the other way round would mean guessing a verdict and correcting the UI
/// afterwards if the guess was wrong.
///
/// Unlike operator resolution this is NOT restricted to account 0: the adapter
/// makes `resolve` permissionless on purpose, since it has no discretion. An
/// absent operator must not be able to strand payouts — that is the failure
/// mode UMA is here to remove.
export async function resolveMarketFromUma(slug: string): Promise<UmaResolveResult> {
  const chain = await loadChain();
  if (chain.chainId === 0) throw httpError("resolution is disabled in this environment", 400);

  const market = await prisma.market.findUnique({
    where: { slug },
    include: { outcomes: true },
  });
  if (!market) throw httpError("market not found", 404);
  if (market.oracleType !== "UMA") {
    throw httpError("this market is operator-resolved — use POST /markets/:slug/resolve", 400);
  }
  if (market.status !== "OPEN") throw httpError("market is already resolved", 400);
  if (!market.umaAdapter) throw httpError("market has no adapter recorded", 500);

  // Bound to the adapter the market was CREATED against, not the environment's
  // current one — a replaced adapter still owns its old markets' conditions.
  const adapter = chain.umaAs(0, market.umaAdapter as Address);
  const ct = chain.ctAs(0);
  const questionId = market.questionId as Hex;

  let txHash: string | null = null;
  const alreadyReported = (await ct.getPayoutDenominator(market.conditionId as Hex)) > 0n;
  if (!alreadyReported) {
    if (!(await adapter.isSettleable(questionId))) {
      throw httpError(
        "UMA hasn't settled this question yet — an answer must be proposed and " +
          "its challenge window must expire before the result can be copied on-chain",
        409,
      );
    }
    txHash = await adapter.resolve(questionId);
  }

  // Read the verdict off the chain rather than trusting what we expected it to
  // be. This is the whole point of the UMA path.
  const [yesNum, noNum] = await Promise.all([
    ct.getPayoutNumerator(market.conditionId as Hex, 0n),
    ct.getPayoutNumerator(market.conditionId as Hex, 1n),
  ]);
  const payouts: [number, number] = [Number(yesNum), Number(noNum)];

  // [1,1] is UMA's "unresolvable" — both sides redeem half. There is no
  // winner, so prices settle at 0.5 rather than 1/0 and no resolvedOutcomeId
  // is written.
  const isSplit = payouts[0] === payouts[1];
  const winnerLabel: "Yes" | "No" | null = isSplit ? null : payouts[0] > payouts[1] ? "Yes" : "No";

  await prisma.$transaction(async (tx) => {
    if (winnerLabel) {
      await resolveMarketRows(tx, market, winnerLabel);
    } else {
      await tx.market.update({
        where: { id: market.id },
        data: { status: "RESOLVED", resolvedOutcomeId: null, quoteCenter: 0.5 },
      });
      for (const o of market.outcomes) {
        await tx.outcome.update({ where: { id: o.id }, data: { price: 0.5 } });
      }
      await tx.order.updateMany({
        where: { marketId: market.id, status: { in: ["OPEN", "PARTIALLY_FILLED"] } },
        data: { status: "CANCELLED" },
      });
      await tx.pricePoint.create({ data: { marketId: market.id, price: 0.5 } });
    }
  });

  return { slug: market.slug, resolvedOutcome: winnerLabel, payouts, txHash };
}

export interface ResolveGroupRequest {
  groupSlug: string;
  winnerSlug: string; // the winning member market's slug
  accountIndex: number;
}

export interface ResolveGroupResult {
  jobId: string;
  groupSlug: string;
  winnerSlug: string;
  winnerLabel: string | null;
  settlement: "PENDING";
}

/// Resolve a whole group: the winner's market reports Yes, every other
/// member reports No — N reportPayouts in one RESOLVE job.
export async function resolveGroup(req: ResolveGroupRequest): Promise<ResolveGroupResult> {
  if (req.accountIndex !== 0) throw httpError("only the operator (#0) can resolve", 403);
  const chain = await loadChain();
  if (chain.chainId === 0) throw httpError("resolution is disabled in this environment", 400);

  const group = await prisma.marketGroup.findUnique({
    where: { slug: req.groupSlug },
    include: { markets: { include: { outcomes: true } } },
  });
  if (!group) throw httpError("group not found", 404);
  if (group.status !== "OPEN") throw httpError("group is already resolved", 400);
  const winner = group.markets.find((m) => m.slug === req.winnerSlug);
  if (!winner) throw httpError("winnerSlug is not a member of this group", 400);

  await prisma.$transaction(async (tx) => {
    for (const member of group.markets) {
      if (member.status !== "OPEN") continue;
      await resolveMarketRows(tx, member, member.id === winner.id ? "Yes" : "No");
    }
    await tx.marketGroup.update({
      where: { id: group.id },
      data: { status: "RESOLVED", resolvedMarketId: winner.id },
    });
  });

  const payload: ResolvePayload = {
    groupId: group.id,
    entries: group.markets.map((m) => ({
      marketId: m.id,
      questionId: m.questionId,
      payouts: m.id === winner.id ? [1, 0] : [0, 1],
    })),
  };
  const jobId = await enqueueJob("RESOLVE", payload);
  return {
    jobId,
    groupSlug: group.slug,
    winnerSlug: winner.slug,
    winnerLabel: winner.groupLabel,
    settlement: "PENDING",
  };
}

registerHandler("RESOLVE", {
  async run(job) {
    const p = job.payload as unknown as ResolvePayload;
    const chain = await loadChain();
    const ct = chain.ctAs(0);
    const txHashes: string[] = [];
    for (const entry of p.entries) {
      // Idempotent across retries: a reported condition has a non-zero
      // payout denominator — skip it.
      const market = await prisma.market.findUniqueOrThrow({
        where: { id: entry.marketId },
        select: { conditionId: true },
      });
      const denominator = await ct.getPayoutDenominator(market.conditionId as Hex);
      if (denominator > 0n) continue;
      const txHash = await ct.reportPayouts(
        entry.questionId as Hex,
        entry.payouts.map((n) => BigInt(n)),
      );
      txHashes.push(txHash);
    }
    return { txHashes };
  },

  /// Terminal failure → the chain never learned the result: re-open the
  /// DB side so the UI matches reality (prices back to the quote centers).
  async onFailed(job) {
    const p = job.payload as unknown as ResolvePayload;
    for (const entry of p.entries) {
      const market = await prisma.market.findUnique({
        where: { id: entry.marketId },
        include: { outcomes: true },
      });
      if (!market) continue;
      const center = Number(market.quoteCenter) === 1 || Number(market.quoteCenter) === 0 ? 0.5 : Number(market.quoteCenter);
      await prisma.$transaction([
        prisma.market.update({
          where: { id: market.id },
          data: { status: "OPEN", resolvedOutcomeId: null, quoteCenter: center },
        }),
        ...market.outcomes.map((o) =>
          prisma.outcome.update({
            where: { id: o.id },
            data: { price: o.label === "Yes" ? center : Number((1 - center).toFixed(4)) },
          }),
        ),
      ]);
    }
    if (p.groupId) {
      await prisma.marketGroup.update({
        where: { id: p.groupId },
        data: { status: "OPEN", resolvedMarketId: null },
      });
    }
  },
});

export interface RedeemRequest {
  slug: string;
  accountIndex: number;
}

/// V-D: an external holder redeems for itself. `redeemPositions` must come
/// from the position holder, so verex — which holds no key for `address` —
/// cannot send it. The endpoint therefore records rather than executes: the
/// holder reports the transaction it already sent, and verex verifies the
/// receipt before writing anything.
export interface ExternalRedeemRequest {
  slug: string;
  address: string;
  txHash: string;
}

/// The `PayoutRedemption` event is the whole verification. It is emitted by
/// the CTF itself, so the reporter cannot forge it, and it carries the three
/// things that matter: who redeemed, which condition, and how much came out.
/// The SDK's `IConditionalTokensAbi` is function-only, hence the fragment.
const payoutRedemptionAbi = [
  {
    type: "event",
    name: "PayoutRedemption",
    inputs: [
      { name: "redeemer", type: "address", indexed: true },
      { name: "collateralToken", type: "address", indexed: true },
      { name: "parentCollectionId", type: "bytes32", indexed: true },
      { name: "conditionId", type: "bytes32", indexed: false },
      { name: "indexSets", type: "uint256[]", indexed: false },
      { name: "payout", type: "uint256", indexed: false },
    ],
  },
] as const;

/// Record a redemption an external holder already performed. Verifies, in
/// order: the market resolved, the receipt succeeded, the CTF emitted a
/// `PayoutRedemption` in it, and that event names this redeemer and this
/// market's condition. Only then does a REDEEM row appear.
///
/// Also the record step for redeems the relayer sends on a smart account's
/// behalf (7702 `redeemDelegations`, Safe `execTransaction`): the CTF's
/// `redeemer` is the account itself there too, so the same check applies and
/// the relayer calls this with the account's address and the mined tx hash.
///
/// Idempotent on `txHash` — reporting the same transaction twice records once.
export async function recordExternalRedeem(
  req: ExternalRedeemRequest,
): Promise<{ slug: string; jusdReceived: number; txHash: string; recorded: boolean }> {
  const chain = await loadChain();
  if (chain.chainId === 0) throw httpError("redeem is disabled in this environment", 400);
  const holder = getAddress(req.address);
  const txHash = req.txHash as Hex;

  const market = await prisma.market.findUnique({ where: { slug: req.slug }, include: { outcomes: true } });
  if (!market) throw httpError("market not found", 404);
  if (market.status !== "RESOLVED") throw httpError("market is not resolved yet", 400);

  // Summed: a split redeem is one row per side.
  const already = await prisma.trade.aggregate({
    where: { marketId: market.id, user: holder, side: "REDEEM", txHash },
    _sum: { jusdAmount: true },
  });
  if (already._sum.jusdAmount !== null) {
    return { slug: market.slug, jusdReceived: Number(already._sum.jusdAmount), txHash, recorded: false };
  }

  const receipt = await chain.publicClient.getTransactionReceipt({ hash: txHash });
  if (receipt.status !== "success") throw httpError("that transaction reverted", 400);

  const events = parseEventLogs({
    abi: payoutRedemptionAbi,
    logs: receipt.logs.filter((l) => getAddress(l.address) === getAddress(chain.ctfAddr)),
  });
  const redemption = events.find(
    (e) =>
      getAddress(e.args.redeemer) === holder &&
      e.args.conditionId.toLowerCase() === market.conditionId.toLowerCase(),
  );
  if (!redemption) {
    throw httpError(`no PayoutRedemption by ${holder} for this market's condition in ${txHash}`, 400);
  }

  const payout = Number(formatUnits(redemption.args.payout, 6));
  // A redeem that paid nothing (only losing tokens, or a second redeem after the first) is real on-chain but is not
  // a trade: recording it would add a $0 REDEEM that reads as a full loss in realized P&L (review, 2026-12-02).
  if (payout === 0) return { slug: market.slug, jusdReceived: 0, txHash, recorded: false };

  const row = { marketId: market.id, user: holder, side: "REDEEM", txHash, settlement: "CONFIRMED" } as const;

  // An UMA "Unresolvable" split: no resolvedOutcomeId (resolveMarketFromUma) and every token pays 50¢. One row per
  // side held, so each is measured against what that side cost; the sides come from the burns in this receipt
  // (redeem-burns.ts). createMany is one statement, so a report never leaves half of them.
  if (!market.resolvedOutcomeId) {
    const sides = splitSides({
      logs: receipt.logs,
      ctf: chain.ctfAddr,
      holder,
      redemptionLogIndex: redemption.logIndex,
      payout: redemption.args.payout,
      outcomes: market.outcomes,
    });
    if (!sides) throw httpError(`the tokens burned in ${txHash} don't add up to its payout for this market`, 400);
    await prisma.trade.createMany({
      data: sides.map((s) => ({
        ...row,
        outcomeId: s.outcomeId,
        jusdAmount: formatUnits(s.paid, 6),
        tokenAmount: formatUnits(s.burned, 6),
        price: 0.5,
      })),
    });
    return { slug: market.slug, jusdReceived: payout, txHash, recorded: true };
  }

  // A winner: one row, on the winning outcome at $1 a token. The demo-wallet path also records a losing side it
  // burned, at payout 0; this one doesn't, so the history shows the two kinds of wallet differently.
  const winning = market.outcomes.find((o) => o.id === market.resolvedOutcomeId);
  if (!winning) throw httpError("market has no resolved outcome", 400);
  await prisma.trade.create({
    data: { ...row, outcomeId: winning.id, jusdAmount: payout, tokenAmount: payout, price: 1 },
  });

  return { slug: market.slug, jusdReceived: payout, txHash, recorded: true };
}

export interface RedeemResult {
  jobId: string;
  slug: string;
  /// What the tokens should pay out (winning balance × $1, or 50¢ a token on
  /// both sides when nobody won) — the job writes the exact number once the
  /// chain confirms.
  expectedJusd: number;
  settlement: "PENDING";
}

interface RedeemPayload {
  marketId: string;
  accountIndex: number;
}

/// A wallet's in-flight redemptions — pending/running REDEEM jobs, keyed
/// by market slug. The portfolio uses this to re-attach its status chips
/// after a page revisit (a redeem takes real time on Sepolia).
export async function pendingRedeems(accountIndex: number): Promise<{ jobId: string; slug: string }[]> {
  const jobs = await prisma.chainJob.findMany({
    where: {
      type: "REDEEM",
      status: { in: ["PENDING", "RUNNING"] },
      payload: { path: ["accountIndex"], equals: accountIndex },
    },
    select: { id: true, payload: true },
    orderBy: { createdAt: "asc" },
  });
  if (jobs.length === 0) return [];
  const marketIds = jobs.map((j) => (j.payload as unknown as RedeemPayload).marketId);
  const markets = await prisma.market.findMany({
    where: { id: { in: marketIds } },
    select: { id: true, slug: true },
  });
  const slugById = new Map(markets.map((m) => [m.id, m.slug]));
  return jobs.flatMap((j) => {
    const slug = slugById.get((j.payload as unknown as RedeemPayload).marketId);
    return slug ? [{ jobId: j.id, slug }] : [];
  });
}

/// A trading account's in-flight relayed redeems (`GET /redeems/pending?address=`),
/// the by-address form of `pendingRedeems`: RELAY jobs still PENDING or
/// RUNNING whose payload is a redeem for `address` (relayer/send.ts stores
/// the address checksummed). A provider wallet or a 4337 account sends its own
/// redeem and reports it afterwards, so it has none.
export async function pendingRedeemsByAddress(address: string): Promise<{ jobId: string; slug: string }[]> {
  const jobs = await prisma.chainJob.findMany({
    where: {
      type: "RELAY",
      status: { in: ["PENDING", "RUNNING"] },
      AND: [
        { payload: { path: ["address"], equals: checksumAddress(address) } },
        { payload: { path: ["purpose"], equals: "redeem" } },
      ],
    },
    select: { id: true, payload: true },
    orderBy: { createdAt: "asc" },
  });
  return jobs.flatMap((j) => {
    const slug = (j.payload as { slug?: unknown } | null)?.slug;
    return typeof slug === "string" && slug ? [{ jobId: j.id, slug }] : [];
  });
}

/// Redeem the caller's position in a resolved market — queued behind any
/// pending resolution (FIFO worker), so the payout report always lands
/// first. Idempotent per (market, wallet): while a redeem is in flight,
/// asking again returns the same job instead of queueing a duplicate burn.
export async function redeemPosition(req: RedeemRequest): Promise<RedeemResult> {
  if (!isDemoWallet(req.accountIndex)) throw httpError(`accountIndex must be ${DEMO_WALLET_RANGE}`, 400);
  const chain = await loadChain();
  if (chain.chainId === 0) throw httpError("redeem is disabled in this environment", 400);

  const market = await prisma.market.findUnique({
    where: { slug: req.slug },
    include: { outcomes: true },
  });
  if (!market) throw httpError("market not found", 404);
  if (market.status !== "RESOLVED") throw httpError("market is not resolved yet", 400);

  // Expected payout (read-only, fast).
  const user = account(req.accountIndex).address as Address;
  const balances = await chain.ctAs(0).balanceOfBatch(user, market.outcomes.map((o) => BigInt(o.tokenId)));
  const expected = market.outcomes.reduce(
    (sum, o, i) => sum + redemptionOf(market.resolvedOutcomeId, o.id, balances[i] ?? 0n).paid,
    0n,
  );
  const expectedJusd = Number(formatUnits(expected, 6));

  const existing = await prisma.chainJob.findFirst({
    where: {
      type: "REDEEM",
      status: { in: ["PENDING", "RUNNING"] },
      AND: [
        { payload: { path: ["marketId"], equals: market.id } },
        { payload: { path: ["accountIndex"], equals: req.accountIndex } },
      ],
    },
    select: { id: true },
  });
  if (existing) {
    return { jobId: existing.id, slug: market.slug, expectedJusd, settlement: "PENDING" };
  }

  const jobId = await enqueueJob("REDEEM", { marketId: market.id, accountIndex: req.accountIndex } satisfies RedeemPayload);
  return { jobId, slug: market.slug, expectedJusd, settlement: "PENDING" };
}

registerHandler("REDEEM", {
  async run(job) {
    const p = job.payload as unknown as RedeemPayload;
    const chain = await loadChain();
    const market = await prisma.market.findUniqueOrThrow({
      where: { id: p.marketId },
      include: { outcomes: true },
    });
    const user = account(p.accountIndex).address as Address;
    const jusd = chain.jusdAs(0);
    const userCt = chain.ctAs(p.accountIndex);

    // Snapshot per-outcome holdings before the burn — becomes the REDEEM
    // trade rows (portfolio history / realized P&L).
    const held = [] as { outcomeId: string; tokens: bigint; price: number; paid: bigint }[];
    for (const o of market.outcomes) {
      const bal = await userCt.balanceOf(user, BigInt(o.tokenId));
      if (bal > 0n) {
        held.push({ outcomeId: o.id, tokens: bal, ...redemptionOf(market.resolvedOutcomeId, o.id, bal) });
      }
    }
    if (held.length === 0) return { txHashes: [], jusdReceived: 0 };

    const before = await jusd.balanceOf(user);
    const txHash = await userCt.redeem(chain.jusdAddr, market.conditionId as Hex, [1n, 2n]);
    const after = await jusd.balanceOf(user);

    await prisma.trade.createMany({
      data: held.map((h) => ({
        marketId: market.id,
        outcomeId: h.outcomeId,
        user,
        side: "REDEEM" as const,
        jusdAmount: formatUnits(h.paid, 6),
        tokenAmount: formatUnits(h.tokens, 6),
        price: h.price,
        txHash,
        settlement: "CONFIRMED" as const,
      })),
    });

    // No funding-ledger payout row here any more. Redemption pays the winner
    // in jUSD on-chain, and that IS the balance — there is no second ledger
    // left to mirror it into (jay, 2026-09-15).

    return { txHashes: [txHash], jusdReceived: Number(formatUnits(after - before, 6)) };
  },
  // No compensation needed: a failed redeem moved nothing on-chain and
  // wrote nothing to the DB — the position simply remains redeemable.
});
