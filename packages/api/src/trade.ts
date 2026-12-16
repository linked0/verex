// Wallet reads (portfolio, history) + the demo faucet. Trade execution
// itself lives in book.ts — the CLOB matching engine — since design rev 2
// (jul-28); the old direct-fillOrder flow is gone.

import { parseUnits, formatUnits } from "viem";
import type { Address } from "@verex/sdk";
import { prisma } from "./db";
import { loadChain, account, accountAddress, sameAddress } from "./chain";

/// Demo faucet: top up a user below this balance during a trade.
const AUTO_FAUCET_JUSD = 1_000;

/// Legacy request shape still accepted by POST /trade — adapted to a
/// market (IOC) order against the book.
export interface TradeRequest {
  slug: string;
  outcome: "Yes" | "No";
  side: "BUY" | "SELL";
  /// BUY: jUSD to spend. SELL: outcome tokens to sell. Human units.
  amount: number;
  /// Demo wallet index 1..9 (0 is the operator).
  accountIndex: number;
}

export interface WalletSummary {
  /// null for an address verex holds no key for (V-C).
  accountIndex: number | null;
  address: string;
  jusd: number;
  positions: {
    slug: string;
    title: string;
    outcome: string;
    tokens: number;
    price: number;
    value: number;
    /// Net jUSD spent on this outcome (Σ BUY − Σ SELL) — cost basis for P&L.
    costBasis: number;
    /// value − costBasis. For resolved markets value uses the payout price
    /// (1, 0, or 0.5 when nobody won), so this is the final profit/loss
    /// before redemption.
    pnl: number;
    marketStatus: string;
    /// RESOLVED markets only: did this outcome win? Null while OPEN, and when
    /// nobody won (UMA "Unresolvable": both sides pay 50¢).
    won: boolean | null;
  }[];
}

/// Balance + per-market outcome-token positions, read straight from chain.
/// Index 0 (the operator) gets address + balance only — its token holdings
/// are MM inventory across every market, not a portfolio.
export async function walletSummary(accountIndex: number): Promise<WalletSummary> {
  return walletSummaryByAddress(account(accountIndex).address as Address, accountIndex);
}

/// V-C: the same read for an address verex holds no key for. `accountIndex` is
/// carried only so the response keeps its shape for demo wallets; it is null
/// for an external maker, which is exactly the point.
export async function walletSummaryByAddress(
  user: Address,
  accountIndex: number | null = null,
): Promise<WalletSummary> {
  const chain = await loadChain();
  if (chain.chainId === 0) {
    return { accountIndex, address: user, jusd: 0, positions: [] };
  }
  const userCt = chain.ctAs(0); // reads only — any wallet binding works
  const jusdBal = await chain.jusdAs(0).balanceOf(user);
  if (accountIndex === 0) {
    return { accountIndex, address: user, jusd: Number(formatUnits(jusdBal, 6)), positions: [] };
  }

  const markets = await prisma.market.findMany({ include: { outcomes: true } });

  // Cost basis per outcome: net jUSD the user has put in (Σ BUY − Σ SELL).
  // REDEEM rows are excluded — they close a position, not change its cost.
  // FAILED rows too: a reverted settlement moved nothing on either side.
  const userTrades = await prisma.trade.findMany({
    where: { user, side: { in: ["BUY", "SELL"] }, settlement: { not: "FAILED" } },
    select: { outcomeId: true, side: true, jusdAmount: true, tokenAmount: true, settlement: true },
  });
  const netCost = new Map<string, number>();
  // PENDING fills, netted into what the chain reports. The book fills a trade
  // instantly but SETTLE_MATCH mines a block later; in that window the chain
  // still shows pre-trade balances while cost basis (DB) already moved — the
  // portfolio showed "bought $100, worth $7" right after a fair fill. Same
  // read-your-own-writes race as the MM ladder (mm.unsettledOperatorSold), and
  // the same fix: count what is in flight. CONFIRMED is already in balanceOf.
  const pendingTokens = new Map<string, number>();
  let pendingJusd = 0;
  for (const t of userTrades) {
    const sign = t.side === "BUY" ? 1 : -1;
    netCost.set(t.outcomeId, (netCost.get(t.outcomeId) ?? 0) + sign * Number(t.jusdAmount));
    if (t.settlement === "PENDING") {
      pendingTokens.set(t.outcomeId, (pendingTokens.get(t.outcomeId) ?? 0) + sign * Number(t.tokenAmount));
      pendingJusd -= sign * Number(t.jusdAmount);
    }
  }

  // Every outcome of every market in ONE call. One-at-a-time cost a network
  // round-trip each — ~5s for a seeded environment against a remote node, and
  // the whole portfolio waits on it.
  const slots = markets.flatMap((m) => m.outcomes.map((o) => ({ m, o })));
  const balances = await userCt.balanceOfBatch(
    user,
    slots.map((s) => BigInt(s.o.tokenId)),
  );

  const positions: WalletSummary["positions"] = [];
  for (const [i, { m, o }] of slots.entries()) {
    const bal = balances[i] ?? 0n;
    // Chain balance ± in-flight fills. Clamped at zero: a pending SELL of the
    // whole position must show 0, never a negative holding. Note the include
    // test runs on the ADJUSTED number — a brand-new position that exists only
    // as a pending buy must appear, even though the chain still says 0.
    const tokens = Math.max(0, Number(formatUnits(bal, 6)) + (pendingTokens.get(o.id) ?? 0));
    if (tokens < 0.000001) continue;
    const price = Number(o.price);
    const value = Number((tokens * price).toFixed(2));
    const costBasis = Number((netCost.get(o.id) ?? 0).toFixed(2));
    positions.push({
      slug: m.slug,
      title: m.title,
      outcome: o.label,
      tokens,
      price,
      value,
      costBasis,
      pnl: Number((value - costBasis).toFixed(2)),
      marketStatus: m.status,
      won: m.status === "RESOLVED" && m.resolvedOutcomeId ? m.resolvedOutcomeId === o.id : null,
    });
  }
  return {
    accountIndex,
    address: user,
    // Same adjustment for cash: a pending BUY's jUSD has left the wallet as
    // far as the user is concerned, even though the transfer settles later.
    jusd: Math.max(0, Number(formatUnits(jusdBal, 6)) + pendingJusd),
    positions,
  };
}

export interface HistoryRow {
  id: string;
  side: "BUY" | "SELL" | "REDEEM";
  marketSlug: string;
  marketTitle: string;
  outcome: string;
  jusdAmount: number;
  tokenAmount: number;
  price: number;
  txHash: string | null; // null while on-chain settlement is pending
  settlement: "PENDING" | "CONFIRMED" | "FAILED";
  createdAt: string;
  /// REDEEM rows only: jusdAmount − net cost of the outcome (Σ BUY − Σ SELL)
  /// at redemption — the realized win/loss of the closed position.
  realizedPnl?: number;
}

/// The wallet's full activity feed (buys, sells, redemptions), newest first.
export async function walletHistory(accountIndex: number): Promise<HistoryRow[]> {
  return walletHistoryByAddress(account(accountIndex).address as Address);
}

/// V-C: the same feed for an arbitrary address.
export async function walletHistoryByAddress(user: Address): Promise<HistoryRow[]> {
  const trades = await prisma.trade.findMany({
    where: { user },
    orderBy: { createdAt: "desc" },
    include: { market: { select: { slug: true, title: true } }, outcome: { select: { id: true, label: true } } },
  });

  // Net cost per outcome from BUY/SELL rows, for realized P&L on REDEEM rows.
  const netCost = new Map<string, number>();
  for (const t of trades) {
    if (t.side === "REDEEM") continue;
    const signed = (t.side === "BUY" ? 1 : -1) * Number(t.jusdAmount);
    netCost.set(t.outcome.id, (netCost.get(t.outcome.id) ?? 0) + signed);
  }

  return trades.map((t) => ({
    id: t.id,
    side: t.side,
    marketSlug: t.market.slug,
    marketTitle: t.market.title,
    outcome: t.outcome.label,
    jusdAmount: Number(t.jusdAmount),
    tokenAmount: Number(t.tokenAmount),
    price: Number(t.price),
    txHash: t.txHash,
    settlement: t.settlement,
    createdAt: t.createdAt.toISOString(),
    ...(t.side === "REDEEM"
      ? { realizedPnl: Number((Number(t.jusdAmount) - (netCost.get(t.outcome.id) ?? 0)).toFixed(2)) }
      : {}),
  }));
}

/// Explicit faucet (demo): mint jUSD to a demo wallet.
export async function faucet(accountIndex: number, amount = AUTO_FAUCET_JUSD): Promise<{ address: string; jusd: number }> {
  return faucetTo(account(accountIndex).address as Address, amount);
}

/// V-B: mint test jUSD to an arbitrary address. Testnet convenience only —
/// an external maker has to arrive funded, and `checkExternalFunds` rejects it
/// otherwise; this is how it gets funded in the first place without verex
/// holding its key.
///
/// JUSD's `mint` is deliberately **unpermissioned** (see JUSD.sol) —
/// the server does not need to be anyone special to call it, it only needs an
/// account with gas. That is the whole reason this is testnet-only: on a real
/// chain there is no such token.
export async function faucetTo(
  user: Address,
  amount = AUTO_FAUCET_JUSD,
): Promise<{ address: string; jusd: number }> {
  const chain = await loadChain();
  if (chain.chainId === 0) return { address: user, jusd: 0 };
  await assertSignerCanPayGas(chain);
  await chain.jusdAs(0).mint(user, parseUnits(String(amount), 6));
  const bal = await chain.jusdAs(0).balanceOf(user);
  return { address: user, jusd: Number(formatUnits(bal, 6)) };
}

/// The faucet signs as account 0. If that account holds no native token the
/// send fails inside the RPC layer as `Insufficient funds for gas * price +
/// value` over a raw tx blob — an error that names neither the sender nor the
/// reason, and sent jay on a long hunt (2026-08-27). Checking first costs one
/// `eth_getBalance` and lets the message say which address is empty and why it
/// is probably the wrong address in the first place.
async function assertSignerCanPayGas(chain: Awaited<ReturnType<typeof loadChain>>): Promise<void> {
  const signer = accountAddress(0);
  const balance = await chain.publicClient.getBalance({ address: signer });
  if (balance > 0n) return;
  const wrongKey = !sameAddress(signer, chain.operator);
  throw new Error(
    `faucet signer ${signer} holds no native token on chain ${chain.chainId}, ` +
      "so it cannot pay gas to mint. " +
      (wrongKey
        ? `This chain was seeded by ${chain.operator} instead — VEREX_OPERATOR_KEY ` +
          "in packages/api/.env points at an account that never touched it. On " +
          "anvil, unset it: the default mnemonic derives the seeded operator."
        : "Fund it, or restart anvil and re-run the seed."),
  );
}
