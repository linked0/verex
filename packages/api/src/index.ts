import { logEnv } from "./env"; // <repo>/.env then packages/api/.env — see env.ts
import Fastify from "fastify";
import { prisma } from "./db";
import { isAddress, getAddress } from "viem";
import {
  DELEGATION_MANAGER,
  DELEGATOR_7702,
  ENFORCERS,
  ENTRY_POINT_07,
  HYBRID_IMPL,
  SIMPLE_FACTORY,
  type Address,
} from "@verex/sdk";
import {
  walletSummary,
  walletSummaryByAddress,
  walletHistory,
  walletHistoryByAddress,
  faucet,
  faucetTo,
  type TradeRequest,
} from "./trade";
import {
  resolveMarket,
  resolveMarketFromUma,
  resolveGroup,
  redeemPosition,
  recordExternalRedeem,
  pendingRedeems,
  pendingRedeemsByAddress,
} from "./resolve";
import { DEMO_WALLET_RANGE, UMA_VOTER_INDEXES, isDemoWallet } from "./demo-wallets";
import { umaLifecycle, umaPropose, umaDispute, umaVote, umaFinalize, type UmaAnswer } from "./uma-demo";
import { startWorker } from "./worker";
import {
  placeOrder,
  cancelOpenOrder,
  cancelOpenOrderSigned,
  getBook,
  openOrders,
  openOrdersByAddress,
  openOrdersByOwner,
  type PlaceOrderRequest,
} from "./book";
import { supportsAgentOrders } from "./agent-orders";
import type { SignedCancelBody } from "./cancel-auth";
import { CancelRefusedError } from "./order-cancel";
import "./mm"; // wires the after-fill re-quote hook into the book
import {
  createCheckout,
  fundingLedger,
  fundingSummary,
  settlePendingDeposits,
  handleStripeWebhook,
  resolveFundingUser,
} from "./funding";
import { mmStatus, mmConfigWrite, type MmConfigWrite } from "./mm-admin";
import { createMarketGroup, type CreateGroupRequest } from "./group-create";
import {
  loadChain,
  accountAddress,
  localWalletAllowed,
  IS_LOCAL_NODE,
  RPC_URL,
  SMART_ACCOUNT_CHAIN_IDS,
  type ChainCtx,
} from "./chain";
import { revertDetail } from "./revert";
// Registers the RELAY job handler on the worker's "relayer" lane at load
// (spec §8 item 4); its routes are mounted below with registerRelayerRoutes.
import { registerRelayerRoutes, relayerSummary } from "./relayer";
import { walletChainInfo } from "./wallet-chain";
import { registerPreflightGate, tradingPreflight } from "./preflight";
import { registerCors } from "./cors-policy";
import { categoryWhere, groupListWhere, marketListWhere } from "./market-visibility";
import { notifyTelegram } from "./telegram-notify";

const app = Fastify({ logger: true });

// The web frontend runs on a different origin, so allow cross-origin reads —
// except on /relayer/* and /aa/*, which spend the relayer's gas and the
// paymaster's sponsorship: those echo only VEREX_WEB_ORIGINS (P3 D4,
// cors-policy.ts).
registerCors(app);

// P3: POST /orders, /trade and /relayer/* answer 503 while the contracts they
// would call have no code on this chain (preflight.ts; cached ~60 s).
registerPreflightGate(app);

app.get("/health", async () => ({ status: "ok" }));

/// The smart-wallet half of /config (dec-02-smart-wallets-spec.md §2.6).
/// `exchange` stays the active exchange; these say which one that is, what
/// else is deployed, and what the web may offer. The relayer part has its own
/// guard: a failed budget read must not turn /config into the browse-only
/// answer.
async function smartWalletConfig(chain: ChainCtx) {
  const live = chain.chainId !== 0;
  let relayer: { address: string; enabled: boolean; dailyBudgetLeftWei: string } | null = null;
  if (live) {
    try {
      const s = await relayerSummary();
      relayer = s.address
        ? { address: s.address, enabled: s.enabled, dailyBudgetLeftWei: s.dailyBudgetLeftWei.toString() }
        : null;
    } catch (e) {
      app.log.warn({ err: e }, "/config: relayer summary unavailable");
    }
  }
  return {
    activeExchange: chain.activeExchangeKind,
    exchanges: { legacy: chain.legacyExchangeAddr, erc1271: chain.exchange1271Addr },
    // Does the active exchange take agent orders (signature type 4)? Then an
    // owner approves an agent with `setAgent` on `exchange`, and the agent signs
    // BUY orders with the owner as the maker.
    agentOrders: live && (await supportsAgentOrders(chain.exchangeReader(chain.exchangeAddr))),
    // Set on both exchanges (spec T4); null while Safe trading is off.
    safeFactory: chain.safeFactoryAddr,
    // The MetaMask v1.3.0 delegation framework and ERC-4337 contracts sit at
    // these addresses on Sepolia's forks: the local fork and the Jayverse
    // devnet (chain.ts SMART_ACCOUNT_CHAIN_IDS).
    smartAccount:
      SMART_ACCOUNT_CHAIN_IDS.has(chain.chainId)
        ? {
            delegator: DELEGATOR_7702,
            delegationManager: DELEGATION_MANAGER,
            entryPoint: ENTRY_POINT_07,
            hybridImpl: HYBRID_IMPL,
            simpleFactory: SIMPLE_FACTORY,
            enforcers: { ...ENFORCERS },
          }
        : null,
    // ERC-4337 (design C): the web reaches the bundler and the paymaster only
    // through these API paths (/aa/* is WP13's). Local fork only (P3 D10: no
    // bundler or paymaster on the devnet), and only once
    // deploy-smart-wallets.ts has recorded the paymaster.
    aa:
      live && IS_LOCAL_NODE && chain.paymasterAddr
        ? {
            mode: process.env.VEREX_AA_MODE?.trim() === "self-relay" ? ("self-relay" as const) : ("bundler" as const),
            bundlerPath: "/aa/bundler",
            paymasterPath: "/aa/paymaster",
            paymaster: chain.paymasterAddr,
          }
        : null,
    relayer,
    // The Verex wallet keeps its key in the browser (spec T9): offered against
    // a loopback node and on the Jayverse devnet (P3 D11; see chain.ts).
    localWalletAllowed: localWalletAllowed(chain.chainId),
  };
}

// What this environment can do. The create page asks before offering the UMA
// oracle: the adapter is deployed per environment (runbook §2b), so on anvil
// or on any environment that hasn't run it, the option must not appear at all
// rather than be offered and then rejected.
app.get("/config", async () => {
  try {
    const chain = await loadChain();
    // P3: does every contract trading needs have code here? Cached ~60 s
    // (preflight.ts), so /config costs no RPC round per request. Null without
    // a chain (chain id 0).
    const preflight = chain.chainId !== 0 ? await tradingPreflight(chain) : null;
    return {
      chainId: chain.chainId,
      // The EIP-712 `verifyingContract` for order signing. An external maker
      // cannot build the domain without it, and a local `reset.sh` deploys a
      // fresh backbone — so this has to be read, never hardcoded.
      exchange: chain.exchangeAddr,
      // V-D: an external holder redeems for itself, and `redeemPositions`
      // wants the CTF and the collateral. `conditionId` it already has from
      // the market; the index sets for a binary condition are always [1, 2].
      ctf: chain.ctfAddr,
      jusd: chain.jusdAddr,
      // 참여자 패널(rabbit 콘솔)이 operator 잔고를 보여주려면 주소가 필요하다
      // (jay, 2026-09-02). 주소는 비밀이 아니다 — 모든 시드 tx 의 서명자로 이미 공개다.
      operator: chain.operator,
      // Off while the preflight finds a contract without code: prod's devnet
      // can be reset under it (spec §9.0), and an order against an empty
      // address can never settle. `preflight.missing` says which.
      tradingEnabled: chain.chainId !== 0 && preflight !== null && preflight.ok,
      preflight,
      umaAvailable: Boolean(chain.umaAdapterAddr),
      umaAdapter: chain.umaAdapterAddr,
      // True when the oracle is the demo mock whose DVM is a demo-wallet
      // jury — the web only offers propose/dispute/vote controls then.
      umaOracleMock: chain.umaOracleMock,
      // The wallets that hold UMA test tokens (#11-20): the wallet menu and the
      // jury list show them. Empty wherever they don't exist.
      umaVoters: chain.umaOracleMock && IS_LOCAL_NODE ? UMA_VOTER_INDEXES : [],
      // For wallet_addEthereumChain (spec step 14); public values only — see
      // wallet-chain.ts for why the node's own RPC is served only on loopback.
      ...walletChainInfo(chain.chainId, IS_LOCAL_NODE ? RPC_URL : null),
      ...(await smartWalletConfig(chain)),
    };
  } catch {
    // No ChainConfig row yet (un-seeded DB) — browse-only, nothing on offer.
    return {
      chainId: 0,
      exchange: null,
      ctf: null,
      jusd: null,
      operator: null,
      tradingEnabled: false,
      preflight: null,
      umaAvailable: false,
      umaAdapter: null,
      umaOracleMock: false,
      umaVoters: [],
      chainName: null,
      rpcUrl: null,
      nativeSymbol: null,
      activeExchange: null,
      exchanges: null,
      agentOrders: false,
      safeFactory: null,
      smartAccount: null,
      aa: null,
      relayer: null,
      localWalletAllowed: false,
    };
  }
});

// Distinct categories — used by the web nav tabs. e2e-sw-* test markets
// don't count (market-visibility.ts).
app.get("/categories", async () => {
  const rows = await prisma.market.findMany({
    distinct: ["category"],
    where: categoryWhere(),
    select: { category: true },
    orderBy: { category: "asc" },
  });
  return { categories: rows.map((r) => r.category) };
});

// List markets, highest-volume first; optional ?category= and ?q= filters.
// With ?q= the group MEMBERS match too (searching "Judge" should find the
// Derby market); without it members stay hidden — the homepage shows the
// group card instead. e2e-sw-* test markets never list (market-visibility.ts);
// GET /markets/:slug still finds them.
app.get("/markets", async (req) => {
  const { category, q } = req.query as { category?: string; q?: string };
  const markets = await prisma.market.findMany({
    where: marketListWhere({ category, q }),
    orderBy: { volume: "desc" },
    include: {
      outcomes: { orderBy: { sortOrder: "asc" } },
      group: { select: { slug: true, title: true } },
    },
  });
  return { markets, count: markets.length };
});

// List market groups (homepage cards): members summarized by probability.
// CREATING and e2e-sw-* test groups stay hidden (market-visibility.ts).
app.get("/market-groups", async (req) => {
  const { category, q } = req.query as { category?: string; q?: string };
  const groups = await prisma.marketGroup.findMany({
    where: groupListWhere({ category, q }),
    include: {
      markets: {
        orderBy: { sortOrder: "asc" },
        include: { outcomes: { orderBy: { sortOrder: "asc" } } },
      },
    },
  });
  // Highest-volume first, volume = Σ members.
  const shaped = groups
    .map((g) => ({
      ...g,
      volume: g.markets.reduce((a, m) => a + Number(m.volume), 0),
    }))
    .sort((a, b) => b.volume - a.volume);
  return { groups: shaped, count: shaped.length };
});

// Group detail by slug (members ordered by current probability, desc).
app.get("/market-groups/:slug", async (req, reply) => {
  const { slug } = req.params as { slug: string };
  const group = await prisma.marketGroup.findUnique({
    where: { slug },
    include: {
      markets: {
        include: { outcomes: { orderBy: { sortOrder: "asc" } } },
      },
    },
  });
  if (!group) return reply.status(404).send({ error: "Group not found" });
  group.markets.sort((a, b) => Number(b.quoteCenter) - Number(a.quoteCenter));
  return group;
});

// Per-member YES-price history — one series per outcome for the group chart.
app.get("/market-groups/:slug/history", async (req, reply) => {
  const { slug } = req.params as { slug: string };
  const group = await prisma.marketGroup.findUnique({
    where: { slug },
    include: { markets: { select: { id: true, slug: true, groupLabel: true, quoteCenter: true } } },
  });
  if (!group) return reply.status(404).send({ error: "Group not found" });
  const members = [...group.markets].sort((a, b) => Number(b.quoteCenter) - Number(a.quoteCenter));
  const series = await Promise.all(
    members.map(async (m) => ({
      slug: m.slug,
      label: m.groupLabel ?? m.slug,
      points: await prisma.pricePoint.findMany({
        where: { marketId: m.id },
        orderBy: { at: "asc" },
        select: { price: true, at: true },
      }),
    })),
  );
  return { series };
});

// Create a market (group or binary) with operator-funded liquidity. 202 +
// jobId — the batch job does the on-chain work; poll /jobs/:id.
app.post("/market-groups", async (req, reply) => {
  try {
    const result = await createMarketGroup(req.body as CreateGroupRequest);
    return reply.status(202).send(result);
  } catch (e: any) {
    const status = e?.statusCode ?? 500;
    req.log.error(e);
    return reply.status(status).send({
      error: e?.shortMessage ?? e?.message ?? "creation failed",
      detail: revertDetail(e),
    });
  }
});

// Resolve a whole group: winner reports Yes, everyone else No (operator #0).
app.post("/market-groups/:slug/resolve", async (req, reply) => {
  try {
    const { slug } = req.params as { slug: string };
    const body = req.body as { winnerSlug: string; accountIndex: number };
    const r = await resolveGroup({ groupSlug: slug, winnerSlug: body.winnerSlug, accountIndex: body.accountIndex });
    return r;
  } catch (e: any) {
    const status = e?.statusCode ?? 500;
    req.log.error(e);
    return reply.status(status).send({
      error: e?.shortMessage ?? e?.message ?? "resolve failed",
      detail: revertDetail(e),
    });
  }
});

// Edit a group's display fields (image / rules / category). Operator (#0)
// only. Category cascades to the member markets — creation keeps group and
// members in sync, so editing does too.
app.patch("/market-groups/:slug", async (req, reply) => {
  const { slug } = req.params as { slug: string };
  const body = (req.body ?? {}) as {
    accountIndex?: number;
    imageUrl?: string;
    description?: string;
    category?: string;
  };
  if (body.accountIndex !== 0) {
    return reply.status(403).send({ error: "only the operator (#0) may edit markets" });
  }
  if (body.category !== undefined && !body.category.trim()) {
    return reply.status(400).send({ error: "category cannot be empty" });
  }
  const data: Record<string, string | null> = {};
  if (body.imageUrl !== undefined) data.imageUrl = body.imageUrl.trim() || null;
  if (body.description !== undefined) data.description = body.description.trim() || null;
  if (body.category !== undefined) data.category = body.category.trim();
  if (Object.keys(data).length === 0) {
    return reply.status(400).send({ error: "nothing to update" });
  }
  const existing = await prisma.marketGroup.findUnique({ where: { slug }, select: { id: true } });
  if (!existing) return reply.status(404).send({ error: "Group not found" });
  if (data.category) {
    await prisma.market.updateMany({
      where: { groupId: existing.id },
      data: { category: data.category },
    });
  }
  return prisma.marketGroup.update({
    where: { id: existing.id },
    data,
    include: {
      markets: { include: { outcomes: { orderBy: { sortOrder: "asc" } } } },
    },
  });
});

// Market detail by slug.
app.get("/markets/:slug", async (req, reply) => {
  const { slug } = req.params as { slug: string };
  const market = await prisma.market.findUnique({
    where: { slug },
    include: {
      outcomes: { orderBy: { sortOrder: "asc" } },
      group: { select: { slug: true, title: true } },
    },
  });
  if (!market) return reply.status(404).send({ error: "Market not found" });
  return market;
});

// Edit a market's display fields (image / rules / category). Operator
// (#0) only — same demo-grade auth as resolution: the caller just claims
// an accountIndex.
app.patch("/markets/:slug", async (req, reply) => {
  const { slug } = req.params as { slug: string };
  const body = (req.body ?? {}) as {
    accountIndex?: number;
    imageUrl?: string;
    description?: string;
    category?: string;
  };
  if (body.accountIndex !== 0) {
    return reply.status(403).send({ error: "only the operator (#0) may edit markets" });
  }
  if (body.category !== undefined && !body.category.trim()) {
    return reply.status(400).send({ error: "category cannot be empty" });
  }
  const data: Record<string, string | null> = {};
  if (body.imageUrl !== undefined) data.imageUrl = body.imageUrl.trim() || null;
  if (body.description !== undefined) data.description = body.description.trim() || null;
  if (body.category !== undefined) data.category = body.category.trim();
  if (Object.keys(data).length === 0) {
    return reply.status(400).send({ error: "nothing to update" });
  }
  const existing = await prisma.market.findUnique({ where: { slug }, select: { id: true } });
  if (!existing) return reply.status(404).send({ error: "Market not found" });
  return prisma.market.update({
    where: { id: existing.id },
    data,
    include: {
      outcomes: { orderBy: { sortOrder: "asc" } },
      group: { select: { slug: true, title: true } },
    },
  });
});

// YES-price history for the probability chart.
app.get("/markets/:slug/history", async (req, reply) => {
  const { slug } = req.params as { slug: string };
  const market = await prisma.market.findUnique({ where: { slug }, select: { id: true } });
  if (!market) return reply.status(404).send({ error: "Market not found" });
  const points = await prisma.pricePoint.findMany({
    where: { marketId: market.id },
    orderBy: { at: "asc" },
    select: { price: true, at: true },
  });
  return { points };
});

// Recent real fills for a market.
app.get("/markets/:slug/trades", async (req, reply) => {
  const { slug } = req.params as { slug: string };
  const market = await prisma.market.findUnique({ where: { slug }, select: { id: true } });
  if (!market) return reply.status(404).send({ error: "Market not found" });
  const trades = await prisma.trade.findMany({
    where: { marketId: market.id },
    orderBy: { createdAt: "desc" },
    take: 25,
    include: { outcome: { select: { label: true } } },
  });
  return { trades };
});

// Place an order on the book (market/IOC or limit). Fills are instant in
// the DB; matched pairs settle on-chain asynchronously (poll /jobs/:id).
app.post("/orders", async (req, reply) => {
  try {
    return await placeOrder(req.body as PlaceOrderRequest);
  } catch (e: any) {
    const status = e?.statusCode ?? 500;
    req.log.error(e);
    return reply.status(status).send({
      error: e?.shortMessage ?? e?.message ?? "order failed",
      detail: revertDetail(e),
    });
  }
});

// Cancel the unfilled remainder of a resting order. Two forms: a demo wallet
// sends `{accountIndex}`; an external wallet sends `{address, signature,
// deadline}`, a CancelOrder signature by the order's owner, or by the agent
// that signed it (cancel-auth.ts: 400 malformed, 401 signature does not
// authenticate, 403 not theirs).
// The answer is decided under the order's row lock (order-cancel.ts):
//   200  `{orderId, status: "CANCELLED", size, sizeFilled, cancelledSize}`;
//        `sizeFilled` > 0 means part had filled before the cancel took effect
//   409  nothing left to cancel; the body carries the same fields, with the
//        status that refused it (FILLED, CANCELLED or EXPIRED). On FILLED,
//        `settlementPending: true` means that fill hasn't settled on chain
//        yet: the cancel is recorded and applies if the settlement fails
app.delete("/orders/:id", async (req, reply) => {
  try {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { accountIndex?: number } & SignedCancelBody;
    if (body.address !== undefined || body.signature !== undefined || body.deadline !== undefined) {
      if (body.accountIndex !== undefined) {
        return reply.status(400).send({ error: "send accountIndex or address + signature + deadline, not both" });
      }
      return await cancelOpenOrderSigned(id, body);
    }
    const { accountIndex } = body;
    if (!Number.isInteger(accountIndex)) {
      return reply.status(400).send({ error: "accountIndex required" });
    }
    return await cancelOpenOrder(id, accountIndex!);
  } catch (e: any) {
    if (e instanceof CancelRefusedError) {
      return reply.status(e.statusCode).send({ error: e.message, ...e.outcome });
    }
    return reply.status(e?.statusCode ?? 500).send({ error: e?.message ?? "cancel failed" });
  }
});

// The caller's open (resting) orders, optionally for one market. By demo
// index (`?accountIndex=`), for an external wallet by maker (`?address=`, the
// trading account), or by owner (`?owner=`, the EOA behind every account it
// trades from: itself, its Safe, its smart account). Rows carry `exchange`,
// `signatureType`, `owner`, `cancelReason` and `parked` (signed for the
// exchange that isn't active). Reads only — resting orders are not a secret.
app.get("/orders", async (req, reply) => {
  const { accountIndex, address, owner, slug } = req.query as {
    accountIndex?: string;
    address?: string;
    owner?: string;
    slug?: string;
  };
  if (owner !== undefined) {
    if (address !== undefined) return reply.status(400).send({ error: "send address or owner, not both" });
    if (!isAddress(owner, { strict: false })) return reply.status(400).send({ error: "owner is not a valid 0x address" });
    return { orders: await openOrdersByOwner(getAddress(owner.toLowerCase()), slug) };
  }
  if (address !== undefined) {
    if (!isAddress(address)) return reply.status(400).send({ error: "address is not a valid 0x address" });
    return { orders: await openOrdersByAddress(getAddress(address), slug) };
  }
  const index = Number(accountIndex);
  if (!Number.isInteger(index)) return reply.status(400).send({ error: "accountIndex required" });
  return { orders: await openOrders(index, slug) };
});

// Aggregated order-book depth for one outcome.
app.get("/markets/:slug/book", async (req, reply) => {
  try {
    const { slug } = req.params as { slug: string };
    const { outcome } = req.query as { outcome?: string };
    return await getBook(slug, outcome ?? "Yes");
  } catch (e: any) {
    return reply.status(e?.statusCode ?? 500).send({ error: e?.message ?? "book failed" });
  }
});

// Legacy trade endpoint — adapts the old body to a market (IOC) order so
// the existing web panel keeps working. Response keeps the old field names
// plus the new jobId/settlement pair.
app.post("/trade", async (req, reply) => {
  try {
    const body = req.body as TradeRequest;
    const r = await placeOrder({
      slug: body.slug,
      outcome: body.outcome,
      side: body.side,
      accountIndex: body.accountIndex,
      type: "market",
      amount: body.amount,
    });
    if (r.fills.length === 0) {
      return reply.status(400).send({ error: "no liquidity at this price — try a smaller amount" });
    }
    notifyTelegram(
      `🔮 💱 Verex — trade: ${r.side} ${r.outcome} on ${body.slug} — ${r.totalJusd.toFixed(2)} jUSD (account #${body.accountIndex})`
    );
    return {
      txHash: null, // settles asynchronously — poll jobId
      jobId: r.jobId,
      settlement: r.settlement,
      side: r.side,
      outcome: r.outcome,
      jusdAmount: r.totalJusd,
      tokenAmount: r.totalTokens,
      price: r.avgPrice,
      newYesPrice: r.newYesPrice,
      faucetMinted: r.faucetMinted,
    };
  } catch (e: any) {
    const status = e?.statusCode ?? 500;
    req.log.error(e);
    return reply.status(status).send({
      error: e?.shortMessage ?? e?.message ?? "trade failed",
      detail: revertDetail(e),
    });
  }
});

// Resolve a market (operator #0 only — manual oracle, reportPayouts on-chain).
app.post("/markets/:slug/resolve", async (req, reply) => {
  try {
    const { slug } = req.params as { slug: string };
    const body = req.body as { outcome: "Yes" | "No"; accountIndex: number };
    const r = await resolveMarket({ slug, outcome: body.outcome, accountIndex: body.accountIndex });
    return r;
  } catch (e: any) {
    const status = e?.statusCode ?? 500;
    req.log.error(e);
    return reply.status(status).send({
      error: e?.shortMessage ?? e?.message ?? "resolve failed",
      detail: revertDetail(e),
    });
  }
});

// Copy UMA's settled answer onto a UMA market. Permissionless on purpose —
// the adapter's resolve() has no discretion, so requiring the operator here
// would let an absent operator strand payouts, which is the failure mode UMA
// exists to remove. 409 means UMA hasn't settled yet, not that anything broke.
app.post("/markets/:slug/uma-resolve", async (req, reply) => {
  try {
    const { slug } = req.params as { slug: string };
    const r = await resolveMarketFromUma(slug);
    return r;
  } catch (e: any) {
    const status = e?.statusCode ?? 500;
    req.log.error(e);
    return reply.status(status).send({
      error: e?.shortMessage ?? e?.message ?? "uma resolve failed",
      detail: revertDetail(e),
    });
  }
});

// ── The oracle lifecycle demo (mock oracle only for writes) ────────────────
// GET works against either oracle; the writes exist so the three dispute
// scenarios are walkable in a browser. See src/uma-demo.ts for why writes
// refuse to run against the real oracle.

app.get("/markets/:slug/uma", async (req, reply) => {
  try {
    const { slug } = req.params as { slug: string };
    return await umaLifecycle(slug);
  } catch (e: any) {
    return reply.status(e?.statusCode ?? 500).send({ error: e?.message ?? "uma state failed" });
  }
});

app.post("/markets/:slug/uma-propose", async (req, reply) => {
  try {
    const { slug } = req.params as { slug: string };
    const body = (req.body ?? {}) as { answer?: UmaAnswer; accountIndex?: number };
    if (!body.answer || !["Yes", "No", "Unresolvable"].includes(body.answer)) {
      return reply.status(400).send({ error: "answer must be Yes, No or Unresolvable" });
    }
    const r = await umaPropose(slug, body.answer, Number(body.accountIndex ?? 0));
    return r;
  } catch (e: any) {
    req.log.error(e);
    return reply.status(e?.statusCode ?? 500).send({
      error: e?.shortMessage ?? e?.message ?? "propose failed",
      detail: revertDetail(e),
    });
  }
});

app.post("/markets/:slug/uma-dispute", async (req, reply) => {
  try {
    const { slug } = req.params as { slug: string };
    const body = (req.body ?? {}) as { accountIndex?: number };
    const r = await umaDispute(slug, Number(body.accountIndex));
    return r;
  } catch (e: any) {
    req.log.error(e);
    return reply.status(e?.statusCode ?? 500).send({
      error: e?.shortMessage ?? e?.message ?? "dispute failed",
      detail: revertDetail(e),
    });
  }
});

app.post("/markets/:slug/uma-vote", async (req, reply) => {
  try {
    const { slug } = req.params as { slug: string };
    const body = (req.body ?? {}) as { accountIndex?: number; answer?: UmaAnswer };
    if (!body.answer || !["Yes", "No", "Unresolvable"].includes(body.answer)) {
      return reply.status(400).send({ error: "answer must be Yes, No or Unresolvable" });
    }
    return await umaVote(slug, Number(body.accountIndex), body.answer);
  } catch (e: any) {
    req.log.error(e);
    return reply.status(e?.statusCode ?? 500).send({
      error: e?.shortMessage ?? e?.message ?? "vote failed",
      detail: revertDetail(e),
    });
  }
});

app.post("/markets/:slug/uma-finalize", async (req, reply) => {
  try {
    const { slug } = req.params as { slug: string };
    const body = (req.body ?? {}) as { accountIndex?: number };
    const r = await umaFinalize(slug, Number(body.accountIndex ?? 0));
    return r;
  } catch (e: any) {
    req.log.error(e);
    return reply.status(e?.statusCode ?? 500).send({
      error: e?.shortMessage ?? e?.message ?? "finalize failed",
      detail: revertDetail(e),
    });
  }
});

// Redeem a position in a resolved market (winner gets $1/token; one call clears both sides).
app.post("/redeem", async (req, reply) => {
  try {
    const body = (req.body ?? {}) as { slug?: string; accountIndex?: number; address?: string; txHash?: string };
    // V-D: an external holder sends its own redeemPositions — verex holds no
    // key for it — and then reports the transaction here. Same route, two
    // meanings: "do it for me" for a demo wallet, "I did it, here is the
    // proof" for an address verex does not custody.
    if (body.address !== undefined || body.txHash !== undefined) {
      if (!body.slug || !body.address || !body.txHash) {
        return reply.status(400).send({ error: "external redeem needs slug, address and txHash" });
      }
      return await recordExternalRedeem({ slug: body.slug, address: body.address, txHash: body.txHash });
    }
    return await redeemPosition(req.body as { slug: string; accountIndex: number });
  } catch (e: any) {
    const status = e?.statusCode ?? 500;
    req.log.error(e);
    return reply.status(status).send({
      error: e?.shortMessage ?? e?.message ?? "redeem failed",
      detail: revertDetail(e),
    });
  }
});

// Demo wallet: address, jUSD balance, on-chain positions. Index 0 (the
// operator) returns address + balance only — identity display, no
// portfolio.
app.get("/wallet/:index", async (req, reply) => {
  const raw = (req.params as { index: string }).index;
  // V-C: the same path serves a demo-wallet index and a bare address. Two
  // registered routes would collide — `:index` and `:address` are the same
  // shape to the router, and whichever registered first would swallow both.
  if (isAddress(raw)) return walletSummaryByAddress(getAddress(raw));
  const index = Number(raw);
  if (index !== 0 && !isDemoWallet(index)) {
    return reply.status(400).send({ error: `expected 0, a demo-wallet index ${DEMO_WALLET_RANGE} or a 0x address` });
  }
  return walletSummary(index);
});

// Demo wallet: in-flight redemptions (pending/running REDEEM jobs) — lets
// the portfolio re-attach its status chips after a revisit.
app.get("/wallet/:index/redeems", async (req, reply) => {
  const index = Number((req.params as { index: string }).index);
  if (!isDemoWallet(index)) {
    return reply.status(400).send({ error: `index must be ${DEMO_WALLET_RANGE}` });
  }
  return { redeems: await pendingRedeems(index) };
});

// A trading account's in-flight relayed redeems (RELAY jobs, smart wallets),
// by address — the external-wallet form of /wallet/:index/redeems, so the
// portfolio can re-attach its status chips after a revisit.
app.get("/redeems/pending", async (req, reply) => {
  const { address } = req.query as { address?: string };
  if (!address || !isAddress(address, { strict: false })) {
    return reply.status(400).send({ error: "address is not a valid 0x address" });
  }
  return { redeems: await pendingRedeemsByAddress(address) };
});

// Demo wallet: trade + redemption history (newest first), with realized P&L on redeems.
app.get("/wallet/:index/history", async (req, reply) => {
  const raw = (req.params as { index: string }).index;
  if (isAddress(raw)) return { history: await walletHistoryByAddress(getAddress(raw)) };
  const index = Number(raw);
  if (!isDemoWallet(index)) {
    return reply.status(400).send({ error: `expected a demo-wallet index ${DEMO_WALLET_RANGE} or a 0x address` });
  }
  return { history: await walletHistory(index) };
});

// Poll a queued chain job (settlement / resolution / redemption / creation).
app.get("/jobs/:id", async (req, reply) => {
  const { id } = req.params as { id: string };
  const job = await prisma.chainJob.findUnique({
    where: { id },
    select: { id: true, type: true, status: true, result: true, attempts: true, updatedAt: true },
  });
  if (!job) return reply.status(404).send({ error: "job not found" });
  return job;
});

// ── Relayer (smart wallets, spec T10, §2.6) ─────────────────────────────────
// GET /relayer/status, plus each kind's routes (7702, Safe, 4337). Every
// relay route answers {jobId} (poll /jobs/:id) or 400/429/503.
registerRelayerRoutes(app);

// Demo faucet: mint test jUSD to a demo wallet.
app.post("/faucet", async (req, reply) => {
  const { accountIndex, address } = (req.body ?? {}) as { accountIndex?: number; address?: string };
  // V-B: an external maker has to arrive already funded — `checkExternalFunds`
  // will not mint into a wallet on its behalf mid-order. This is how it gets
  // funded in the first place, and it is testnet-only by construction: the
  // token is JUSD, whose `mint` anyone can call.
  //
  // The arbitrary-address form is also how the J2 agent EOA — a wallet verex
  // holds no key for — gets its starting balance (2026-08-27, jay).
  //
  // The try/catch is not decoration: `faucetTo` throws a diagnosis when the
  // signer cannot pay gas, and a Fastify 500 would replace that sentence with
  // "Internal Server Error" exactly when it is the only useful thing to read.
  try {
    if (address !== undefined) {
      if (!isAddress(address)) return reply.status(400).send({ error: "address is not a valid 0x address" });
      const r = await faucetTo(getAddress(address) as Address);
      return r;
    }
    if (!isDemoWallet(accountIndex!)) {
      return reply.status(400).send({ error: `accountIndex must be ${DEMO_WALLET_RANGE}, or send an address` });
    }
    const r = await faucet(accountIndex!);
    return r;
  } catch (e) {
    return reply.status(503).send({ error: e instanceof Error ? e.message : String(e) });
  }
});

// ── Funding (Stripe test mode → a jUSD mint) ───────────────────────────────
// A card payment mints jUSD to the payer, so the card buys the token the
// chain settles in; see src/funding.ts. Test keys only — the module refuses
// live ones, because minting a demo token against a real charge would be
// something else entirely.

// Create a Checkout Session and return its hosted URL. Nothing is minted
// here — only the webhook mints, after Stripe confirms payment.
app.post("/funding/checkout", async (req, reply) => {
  try {
    const body = (req.body ?? {}) as { accountIndex?: number; address?: string; amount?: number };
    const r = await createCheckout({
      accountIndex: body.accountIndex,
      address: body.address,
      amount: Number(body.amount),
    });
    return { url: r.url, sessionId: r.sessionId };
  } catch (e: any) {
    req.log.error(e);
    return reply.status(e?.statusCode ?? 500).send({ error: e?.message ?? "checkout failed" });
  }
});

// Stripe webhook. The signature covers the RAW body, so this route lives in
// its own plugin scope whose JSON parser hands over an unparsed buffer —
// Fastify content-type parsers are encapsulated, so every other route keeps
// the default JSON parsing.
app.register(async (scope) => {
  scope.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );
  scope.post("/webhooks/stripe", async (req, reply) => {
    try {
      const r = await handleStripeWebhook(
        req.body as Buffer,
        req.headers["stripe-signature"] as string | undefined,
      );
      if (r.credited) {
        notifyTelegram(
          `🔮 💳 Verex — funded: ${r.credited.userId} +${r.credited.amount.toFixed(2)} jUSD` +
            (r.txHash ? ` (minted ${r.txHash.slice(0, 10)}…)` : " — mint PENDING, will retry"),
        );
      }
      return r;
    } catch (e: any) {
      req.log.error(e);
      return reply.status(e?.statusCode ?? 500).send({ error: e?.message ?? "webhook failed" });
    }
  });
});

// jUSD balance for the header chip, read from the chain. Same dual identity
// as /wallet/:index — a demo-wallet index or a bare 0x address.
app.get("/funding/balance/:user", async (req, reply) => {
  try {
    const raw = (req.params as { user: string }).user;
    const user = isAddress(raw)
      ? getAddress(raw)
      : resolveFundingUser({ accountIndex: Number(raw) });
    return await fundingSummary(user);
  } catch (e: any) {
    return reply.status(e?.statusCode ?? 500).send({ error: e?.message ?? "balance failed" });
  }
});

// Deposit history: what was paid, and the mint that settled it.
app.get("/funding/ledger/:user", async (req, reply) => {
  try {
    const raw = (req.params as { user: string }).user;
    const user = isAddress(raw)
      ? getAddress(raw)
      : resolveFundingUser({ accountIndex: Number(raw) });
    return { entries: await fundingLedger(user) };
  } catch (e: any) {
    return reply.status(e?.statusCode ?? 500).send({ error: e?.message ?? "ledger failed" });
  }
});

// Retry any deposit that was paid for but never minted. Idempotent, and
// safe to call from anywhere: settleDeposit claims each row before minting,
// so two concurrent callers cannot double-mint. Normally nothing to do — the
// webhook settles inline; this exists for when that mint failed.
app.post("/funding/settle", async (req, reply) => {
  try {
    return await settlePendingDeposits();
  } catch (e: any) {
    req.log.error(e);
    return reply.status(e?.statusCode ?? 500).send({ error: e?.message ?? "settle failed" });
  }
});

// ── /admin/mm — operator window + switches on the MM ───────────────────────
// Same demo-grade owner gate as market edits/resolution: the caller claims
// accountIndex 0. Config writes are validated server-side and audited
// (MmAuditLog) in src/mm-admin.ts.

app.get("/admin/mm", async (req, reply) => {
  const { accountIndex } = req.query as { accountIndex?: string };
  if (Number(accountIndex) !== 0) {
    return reply.status(403).send({ error: "only the operator (#0) may view the MM console" });
  }
  try {
    return await mmStatus();
  } catch (e: any) {
    req.log.error(e);
    return reply.status(e?.statusCode ?? 500).send({ error: e?.message ?? "mm status failed" });
  }
});

app.post("/admin/mm/config", async (req, reply) => {
  const body = (req.body ?? {}) as Partial<MmConfigWrite> & { accountIndex?: number };
  if (body.accountIndex !== 0) {
    return reply.status(403).send({ error: "only the operator (#0) may change MM config" });
  }
  try {
    const r = await mmConfigWrite(accountAddress(0), {
      action: body.action as MmConfigWrite["action"],
      slug: body.slug,
      spreadBps: body.spreadBps,
    });
    return r;
  } catch (e: any) {
    req.log.error(e);
    return reply.status(e?.statusCode ?? 500).send({ error: e?.message ?? "mm config failed" });
  }
});

const start = async () => {
  // 부팅 로그의 첫 줄이 "지금 어느 체인인가"여야 한다. 이 값이 틀리면 그 뒤의
  // 모든 것이 조용히 틀리고, 그때 알고 싶은 건 값보다 **출처**다.
  logEnv("env", [
    "VEREX_RPC_URL",
    "VEREX_CHAIN_ID",
    "VEREX_DEPLOY_TARGET",
    "DATABASE_URL",
    "PORT",
    "VEREX_RELAYER_ON_DEVNET",
    "VEREX_WEB_ORIGINS",
  ]);
  startWorker();
  await app.listen({ port: Number(process.env.PORT ?? 4000), host: "0.0.0.0" });
};

start();
