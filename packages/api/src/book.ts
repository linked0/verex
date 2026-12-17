// The CLOB: an off-chain order book with on-chain settlement.
//
// Placement + matching happen in the DB (price-time priority, row-locked,
// instant). Every matched pair settles asynchronously on-chain via
// CTFExchange.matchOrders in a SETTLE_MATCH ChainJob — the taker sub-order
// is signed per fill at the maker's exact price ratio, so the contract's
// crossing checks pass and chain movements mirror the DB to within 1e-6
// dust. Resting limit orders are signed at placement (they act as makers
// later); IOC/market taker orders never rest and are signed at settlement.
//
// Smart wallets (dec-02-smart-wallets-spec.md, WP9a): client orders may be
// signature type 0 (plain or 7702 EOA), 2 (Safe) or 3 (ERC-4337 account, on
// the ERC-1271 exchange); order-verify.ts checks the signer. Type 4 is a BUY
// for the owner's own account signed by an agent key the owner approved on the
// exchange, within its cap (agent-orders.ts). Every row records
// its signer, owner (the controlling EOA), signature type and exchange.
// Matching and the book see only the active exchange's orders (spec T3: the
// other exchange's orders are "parked", never cancelled). Self-match
// exclusion keys on the owner. Settlement runs each fill on the exchange the
// pair was matched on, and a fill that reverts is pinned on the maker or the
// taker (settle-fault.ts) instead of failing the whole job.

import { randomBytes } from "node:crypto";
import { encodeFunctionData, parseUnits, formatUnits, getAddress, isAddress } from "viem";
import type { Prisma } from "@prisma/client";
import {
  ExchangeRevertError,
  VerexCTFExchangeAbi,
  addressKey,
  checksumAddress,
  hashOrder,
  isSameAddress,
  limitAmountsE6,
  signOrder,
  Side,
  SignatureType,
  type Address,
  type Hex,
  type Order as SignedOrder,
  type OrderDomain,
} from "@verex/sdk";
import { prisma } from "./db";
import { loadChain, account, makeWalletClient, type ChainCtx } from "./chain";
import { DEMO_WALLET_RANGE, isDemoWallet } from "./demo-wallets";
import { readAgentLimit, reserveAgentBudget } from "./agent-orders";
import { parseSignedCancel, verifySignedCancel, type SignedCancelBody } from "./cancel-auth";
import { cancelForFault, cancelIfOpen, reopenOrCancelMaker, type CancelOutcome } from "./order-cancel";
import { chainOrderReader, probeErc1155Receiver, verifyOrderSignature, type VerifiedSigner } from "./order-verify";
import {
  NonRetryableSettleError,
  classifyFillFailure,
  isOrderOwnRevert,
  onFailedFillAction,
  presignTransaction,
  readPriorFillTx,
  remainderCrossesBook,
  settleFillTx,
  takerStatusAfterGiveBack,
  type FillFailureFacts,
  type PreparedFillTx,
} from "./settle-fault";
import { revertDetail } from "./revert";
import { enqueueJob, registerHandler } from "./worker";

export const ORDER_PRICE_MIN = 0.01;
export const ORDER_PRICE_MAX = 0.99;
/// Market (IOC) orders walk the book at most this far past the best
/// opposite level — a thin-book guard, not a real risk limit.
const MARKET_SLIPPAGE_CAP = 0.1;
/// Demo faucet: top up a buyer below the order's notional (same UX as the
/// old /trade flow).
const AUTO_FAUCET_JUSD = 1_000;

const E6 = 1_000_000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export interface PlaceOrderRequest {
  slug: string;
  outcome: string; // outcome label ("Yes" | "No")
  side: "BUY" | "SELL";
  /// Demo-wallet path: verex holds the key and signs on the maker's behalf.
  /// Mutually exclusive with `signedOrder`.
  accountIndex?: number;
  /// External path (V-A): the client signed its own order and verex holds no
  /// key for `maker`. **Limit orders only** — a market order would need the
  /// client to sign worst-case terms, and choosing that bound is the client's
  /// slippage policy, not the server's.
  signedOrder?: SignedOrder;
  /// With a type-3 `signedOrder`: the EOA that controls the smart account
  /// (signer = maker = the account there). Optional for types 0, 2 and 4, where
  /// the order implies it; when sent it must match.
  owner?: string;
  type: "market" | "limit";
  /// market BUY: jUSD budget. market SELL: tokens. limit: tokens.
  amount: number;
  /// limit orders only: jUSD per share, 0.01..0.99
  price?: number;
}

export interface FillSummary {
  price: number;
  tokens: number;
  jusd: number;
}

export interface PlaceOrderResult {
  orderId: string;
  status: string;
  side: "BUY" | "SELL";
  outcome: string;
  fills: FillSummary[];
  totalTokens: number;
  totalJusd: number;
  avgPrice: number | null;
  restingSize: number; // limit remainder now resting in the book
  newYesPrice: number;
  jobId: string | null; // SETTLE_MATCH job when there were fills
  settlement: "PENDING" | "NONE";
  faucetMinted: boolean;
}

interface FillPlan {
  makerOrderId: string;
  makerIndex: number | null;
  maker: string;
  makerIsMM: boolean;
  price: number;
  tokensE6: bigint;
  jusdE6: bigint;
  /// Fill amount in the maker order's own makerAmount units (tokens for a
  /// SELL maker, jUSD for a BUY maker) — what matchOrders wants.
  makerFillE6: bigint;
}

/// Called after a user placement produced fills: (marketId, outcomeLabel,
/// lastFillPrice). Wired by mm.ts (re-quote + group renormalization) —
/// injected as a hook to avoid a book↔mm import cycle. Never fired for MM
/// placements, so the MM re-centering can't recurse.
type AfterFillHook = (marketId: string, outcomeLabel: string, lastPrice: number) => Promise<void>;
let afterFillHook: AfterFillHook | null = null;
export function setAfterFillHook(hook: AfterFillHook) {
  afterFillHook = hook;
}

const isApprovedForAllAbi = [
  {
    name: "isApprovedForAll",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "account", type: "address" },
      { name: "operator", type: "address" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

function httpError(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

function randomSalt(): bigint {
  return BigInt("0x" + randomBytes(8).toString("hex"));
}

/// The stored JSON shape of a signed order (bigints as strings).
type StoredOrder = Record<keyof SignedOrder, string> & { side: number; signatureType: number };

function serializeOrder(o: SignedOrder): Prisma.InputJsonObject {
  return {
    salt: o.salt.toString(),
    maker: o.maker,
    signer: o.signer,
    taker: o.taker,
    tokenId: o.tokenId.toString(),
    makerAmount: o.makerAmount.toString(),
    takerAmount: o.takerAmount.toString(),
    expiration: o.expiration.toString(),
    nonce: o.nonce.toString(),
    feeRateBps: o.feeRateBps.toString(),
    side: o.side,
    signatureType: o.signatureType,
    signature: o.signature,
  };
}

function deserializeOrder(json: unknown): SignedOrder {
  const s = json as StoredOrder;
  return {
    salt: BigInt(s.salt),
    maker: s.maker as Address,
    signer: s.signer as Address,
    taker: s.taker as Address,
    tokenId: BigInt(s.tokenId),
    makerAmount: BigInt(s.makerAmount),
    takerAmount: BigInt(s.takerAmount),
    expiration: BigInt(s.expiration),
    nonce: BigInt(s.nonce),
    feeRateBps: BigInt(s.feeRateBps),
    side: s.side as SignedOrder["side"],
    signatureType: s.signatureType as SignedOrder["signatureType"],
    signature: s.signature as SignedOrder["signature"],
  };
}

/// A client order with its addresses checksummed, so the stored JSON (and the
/// matchOrders calldata built from it) never carries a spelling viem refuses;
/// the signature covers the values, not the letter case (§8 item 19).
function checksumOrderAddresses(o: SignedOrder): SignedOrder {
  for (const field of ["maker", "signer", "taker"] as const) {
    const v: unknown = o[field];
    if (typeof v !== "string" || !isAddress(v, { strict: false })) {
      throw httpError(`signedOrder ${field} is not a valid address`, 400);
    }
  }
  return { ...o, maker: checksumAddress(o.maker), signer: checksumAddress(o.signer), taker: checksumAddress(o.taker) };
}

/// Build + sign an EIP-712 order for `index`'s wallet. `tokens`/`jusd` are
/// E6 fixed-point. Local crypto only — no RPC.
async function buildSignedOrder(args: {
  index: number;
  tokenId: bigint;
  side: "BUY" | "SELL";
  tokensE6: bigint;
  jusdE6: bigint;
  chainId: number;
  exchangeAddr: Address;
}): Promise<SignedOrder> {
  const user = account(args.index).address as Address;
  const order: SignedOrder = {
    salt: randomSalt(),
    maker: user,
    signer: user,
    taker: "0x0000000000000000000000000000000000000000",
    tokenId: args.tokenId,
    makerAmount: args.side === "BUY" ? args.jusdE6 : args.tokensE6,
    takerAmount: args.side === "BUY" ? args.tokensE6 : args.jusdE6,
    expiration: 0n,
    nonce: 0n,
    feeRateBps: 0n,
    side: args.side === "BUY" ? Side.BUY : Side.SELL,
    signatureType: SignatureType.EOA,
    signature: "0x",
  };
  const domain: OrderDomain = { chainId: args.chainId, verifyingContract: args.exchangeAddr };
  return signOrder(order, domain, makeWalletClient(args.index));
}

// `limitAmountsE6` — the maker/taker amounts a limit order must carry — lives
// in @verex/sdk, so the web builds the very amounts this file checks.

/// V-A: check a client-supplied order before it enters the book.
///
/// Two things are being established, and they are different. First that the
/// signature is real — recovered from the *same* `ORDER_TYPES` the SDK signs
/// with, never a second copy. Second that the signed terms are the terms the
/// request describes: the Exchange re-verifies the signature at match time, but
/// nothing on-chain would notice a book row that quietly disagreed with the
/// order backing it.
///
/// The signer checks (by signature type, then the exchange's own nonce and
/// `validateOrder`) are order-verify.ts's; this function adds the terms.
async function verifyExternalOrder(args: {
  order: SignedOrder;
  tokenId: bigint;
  side: "BUY" | "SELL";
  sizeE6: bigint;
  price: number;
  chain: ChainCtx;
  owner?: unknown;
}): Promise<VerifiedSigner> {
  const o = args.order;
  const bad = (why: string) => httpError(`signedOrder ${why}`, 400);

  if (o.taker !== "0x0000000000000000000000000000000000000000") throw bad("must not name a taker");
  if (o.tokenId !== args.tokenId) throw bad("tokenId does not match the requested outcome");
  if (o.side !== (args.side === "BUY" ? Side.BUY : Side.SELL)) throw bad("side does not match the request");
  if (o.feeRateBps !== 0n) throw bad("feeRateBps must be 0");
  if (o.expiration !== 0n && o.expiration <= BigInt(Math.floor(Date.now() / 1000))) {
    throw bad("has already expired");
  }

  const want = limitAmountsE6(args.side, args.sizeE6, args.price);
  if (o.makerAmount !== want.makerAmount || o.takerAmount !== want.takerAmount) {
    throw bad(
      `amounts do not match amount/price (signed ${o.makerAmount}/${o.takerAmount}, ` +
        `expected ${want.makerAmount}/${want.takerAmount})`,
    );
  }

  // Signed for the active exchange: a client builds the domain from
  // /config.exchange, which is always the active one.
  return verifyOrderSignature(o, {
    exchange: args.chain.exchangeAddr,
    chainId: args.chain.chainId,
    activeExchangeKind: args.chain.activeExchangeKind,
    owner: args.owner,
    reader: chainOrderReader(args.chain),
  });
}

/// V-B: the funds check for a maker verex holds no key for. `ensureFunds`
/// faucets and approves *on behalf of* the maker, which is only possible while
/// the server holds the key. Here the server can only look: an unfunded or
/// unapproved external maker is a 400, not something the server silently fixes
/// by minting into someone else's wallet.
async function checkExternalFunds(args: {
  user: Address;
  side: "BUY" | "SELL";
  jusdE6: bigint;
  tokensE6: bigint;
  tokenId: bigint;
  outcomeLabel: string;
}): Promise<void> {
  const chain = await loadChain();
  if (args.side === "BUY") {
    const jusd = chain.jusdAs(0);
    const balance = await jusd.balanceOf(args.user);
    if (balance < args.jusdE6) {
      throw httpError(
        `insufficient jUSD: have ${formatUnits(balance, 6)}, need ${formatUnits(args.jusdE6, 6)}. ` +
          `Fund ${args.user} first (POST /faucet on testnet).`,
        400,
      );
    }
    const allowance = await jusd.allowance(args.user, chain.exchangeAddr);
    if (allowance < args.jusdE6) {
      throw httpError(
        `insufficient jUSD allowance for the exchange: have ${formatUnits(allowance, 6)}, ` +
          `need ${formatUnits(args.jusdE6, 6)}. Approve ${chain.exchangeAddr} from ${args.user}.`,
        400,
      );
    }
  } else {
    const bal = await chain.ctAs(0).balanceOf(args.user, args.tokenId);
    if (bal < args.tokensE6) {
      throw httpError(`insufficient ${args.outcomeLabel} balance (${formatUnits(bal, 6)})`, 400);
    }
    const approved = await chain.publicClient.readContract({
      address: chain.ctfAddr,
      abi: isApprovedForAllAbi,
      functionName: "isApprovedForAll",
      args: [args.user, chain.exchangeAddr],
    });
    if (!approved) {
      throw httpError(
        `${args.user} has not approved the exchange for CTF transfers — ` +
          `call setApprovalForAll(${chain.exchangeAddr}, true) first.`,
        400,
      );
    }
  }
}

/// Ensure the wallet can actually settle this order later: faucet+approve
/// for BUY notional, token balance + operator approval for SELL. Chain ops
/// — happens BEFORE the matching transaction. Pre-warmed wallets (#1-5)
/// skip everything but two fast reads.
async function ensureFunds(args: {
  index: number;
  side: "BUY" | "SELL";
  jusdE6: bigint;
  tokensE6: bigint;
  tokenId: bigint;
  outcomeLabel: string;
}): Promise<boolean> {
  const chain = await loadChain();
  const user = account(args.index).address as Address;
  let faucetMinted = false;
  if (args.side === "BUY") {
    const jusd = chain.jusdAs(args.index);
    const balance = await jusd.balanceOf(user);
    if (balance < args.jusdE6) {
      await chain.jusdAs(0).mint(user, args.jusdE6 + parseUnits(String(AUTO_FAUCET_JUSD), 6));
      faucetMinted = true;
    }
    const allowance = await jusd.allowance(user, chain.exchangeAddr);
    if (allowance < args.jusdE6) {
      await jusd.approve(chain.exchangeAddr, parseUnits("1000000000", 6));
    }
  } else {
    const bal = await chain.ctAs(0).balanceOf(user, args.tokenId);
    if (bal < args.tokensE6) {
      throw httpError(
        `insufficient ${args.outcomeLabel} balance (${formatUnits(bal, 6)})`,
        400,
      );
    }
    const approved = await chain.publicClient.readContract({
      address: chain.ctfAddr,
      abi: isApprovedForAllAbi,
      functionName: "isApprovedForAll",
      args: [user, chain.exchangeAddr],
    });
    if (!approved) {
      await chain.ctAs(args.index).setApprovalForAll(chain.exchangeAddr, true);
    }
  }
  return faucetMinted;
}

export async function placeOrder(req: PlaceOrderRequest): Promise<PlaceOrderResult> {
  // Two ways in, mutually exclusive: a demo wallet verex signs for, or an
  // order the client already signed itself (V-A).
  const external = req.signedOrder !== undefined;
  if (external && req.accountIndex !== undefined) {
    throw httpError("send accountIndex or signedOrder, not both", 400);
  }
  if (!external && req.accountIndex === undefined) {
    throw httpError("accountIndex or signedOrder is required", 400);
  }
  if (external && req.type !== "limit") {
    throw httpError("external orders must be limit orders — a market order would need the client to sign worst-case terms", 400);
  }
  // Over HTTP the order arrives as JSON, so every uint256 is a string. Parse
  // it back through the same reader the stored form uses — one place that
  // knows the wire shape, not two.
  const clientOrder = external ? checksumOrderAddresses(deserializeOrder(req.signedOrder)) : null;
  const accountIndex = external ? null : req.accountIndex!;
  const isMM = accountIndex === 0;
  if (!external && !isMM && !isDemoWallet(accountIndex!)) {
    throw httpError(`accountIndex must be ${DEMO_WALLET_RANGE} (0 is the operator MM)`, 400);
  }
  if (!(req.amount > 0) || req.amount > 1_000_000) throw httpError("amount must be > 0 and sane", 400);
  if (req.type === "limit") {
    if (req.price === undefined || req.price < ORDER_PRICE_MIN || req.price > ORDER_PRICE_MAX) {
      throw httpError(`limit price must be ${ORDER_PRICE_MIN}..${ORDER_PRICE_MAX}`, 400);
    }
  }

  const chain = await loadChain();
  if (chain.chainId === 0) throw httpError("trading is disabled in this environment (no chain configured)", 400);

  const market = await prisma.market.findUnique({
    where: { slug: req.slug },
    include: { outcomes: true },
  });
  if (!market) throw httpError("market not found", 404);
  if (market.status !== "OPEN") throw httpError("market is not open", 400);
  // closesAt is the trading cutoff, not the settlement time: orders stop here,
  // while resolution (operator or oracle) proceeds on its own clock.
  if (market.closesAt && market.closesAt.getTime() <= Date.now()) {
    throw httpError(`market closed for trading at ${market.closesAt.toISOString()}`, 400);
  }
  const outcome = market.outcomes.find((o) => o.label === req.outcome);
  if (!outcome) throw httpError("outcome not found", 404);
  const tokenId = BigInt(outcome.tokenId);
  const user = external ? getAddress(clientOrder!.maker) : (account(accountIndex!).address as Address);

  // Worst-case notional for the funds check (market BUY: the budget itself).
  const limitPrice = req.type === "limit" ? req.price! : null;
  const budgetE6 =
    req.side === "BUY"
      ? req.type === "market"
        ? parseUnits(req.amount.toFixed(6), 6)
        : ceilDiv(parseUnits(req.amount.toFixed(6), 6) * parseUnits(limitPrice!.toFixed(6), 6), E6)
      : 0n;
  const sizeE6 = req.side === "SELL" || req.type === "limit" ? parseUnits(req.amount.toFixed(6), 6) : 0n;
  // The operator MM is pre-approved and solvent by construction (seed mints
  // its buffer + inventory) — skipping the per-order chain reads keeps a
  // 20-order re-quote cheap.
  let faucetMinted = false;
  let verified: VerifiedSigner | null = null;
  if (external) {
    verified = await verifyExternalOrder({
      order: clientOrder!,
      tokenId,
      side: req.side,
      sizeE6,
      price: limitPrice!,
      chain,
      owner: req.owner,
    });
    await checkExternalFunds({
      user,
      side: req.side,
      jusdE6: budgetE6,
      tokensE6: sizeE6,
      tokenId,
      outcomeLabel: outcome.label,
    });
  } else if (!isMM) {
    faucetMinted = await ensureFunds({
      index: accountIndex!,
      side: req.side,
      jusdE6: budgetE6,
      tokensE6: sizeE6,
      tokenId,
      outcomeLabel: outcome.label,
    });
  }
  // No second funding check here any more. A Stripe payment now mints jUSD,
  // so a funded wallet's money is on-chain and `checkExternalFunds` above
  // already saw it — there is one balance to run out of (jay, 2026-09-15).

  // Who controls this order (spec T6): the verified owner of a client order,
  // or the demo wallet itself. Self-match exclusion keys on it, so one
  // person's EOA, Safe and smart account never fill against each other.
  const takerOwner: Address = verified?.owner ?? user;
  // Every new order is signed for, and recorded against, the active exchange.
  const exchangeAddr = checksumAddress(chain.exchangeAddr);

  // ── Match + persist, all inside one row-locked transaction ─────────────
  const result = await prisma.$transaction(async (tx) => {
    // An agent's order must fit in what its owner still allows, next to the
    // agent's other orders in any market. Locks before the Market row.
    if (verified?.signatureType === SignatureType.AGENT) {
      const agent = verified.signer;
      await reserveAgentBudget(tx, { exchange: exchangeAddr, maker: user, agent }, clientOrder!.makerAmount, async () => {
        const limit = await readAgentLimit(chain.exchangeReader(exchangeAddr), user, agent);
        return limit?.remaining ?? 0n;
      });
    }
    // Serialize matching per market.
    await tx.$queryRaw`SELECT id FROM "Market" WHERE id = ${market.id} FOR UPDATE`;

    const opposite = req.side === "BUY" ? "SELL" : "BUY";
    // Price bound for crossing: limit price, or best-opposite ± slippage cap
    // for market orders (resolved after we see the book).
    // Only the active exchange's orders cross (the other's are parked; a
    // null exchange is a row from before the column, which is A's). Addresses
    // compare lowercased (§8 item 19).
    const lockedIds = (await tx.$queryRaw`
      SELECT id FROM "Order"
      WHERE "outcomeId" = ${outcome.id}
        AND side = ${opposite}::"OrderSide"
        AND status IN ('OPEN', 'PARTIALLY_FILLED')
        AND lower("maker") <> ${addressKey(user)}
        AND lower(COALESCE("owner", "maker")) <> ${addressKey(takerOwner)}
        AND lower(COALESCE("exchange", ${chain.legacyExchangeAddr})) = ${addressKey(exchangeAddr)}
      FOR UPDATE
    `) as { id: string }[];
    const makers = lockedIds.length
      ? await tx.order.findMany({
          where: { id: { in: lockedIds.map((r) => r.id) } },
          orderBy: [{ price: req.side === "BUY" ? "asc" : "desc" }, { createdAt: "asc" }],
        })
      : [];

    const bestOpposite = makers.length ? Number(makers[0]!.price) : null;
    const priceBound =
      limitPrice ??
      (bestOpposite === null
        ? null
        : req.side === "BUY"
          ? Math.min(ORDER_PRICE_MAX, bestOpposite + MARKET_SLIPPAGE_CAP)
          : Math.max(ORDER_PRICE_MIN, bestOpposite - MARKET_SLIPPAGE_CAP));

    // Walk the book.
    const fills: FillPlan[] = [];
    let tokensLeftE6 = req.side === "BUY" && req.type === "market" ? null : sizeE6; // null = budget-driven
    let budgetLeftE6 = budgetE6;
    for (const m of makers) {
      const mPrice = Number(m.price);
      if (priceBound !== null && (req.side === "BUY" ? mPrice > priceBound : mPrice < priceBound)) break;
      const availE6 = parseUnits(Number(m.size).toFixed(6), 6) - parseUnits(Number(m.sizeFilled).toFixed(6), 6);
      if (availE6 <= 0n) continue;
      const signed = deserializeOrder(m.signedOrder);
      // Maker's exact signed ratio — used so the contract's math agrees.
      const mMakerAmt = signed.makerAmount;
      const mTakerAmt = signed.takerAmount;

      let fillTokensE6: bigint;
      if (tokensLeftE6 === null) {
        // Budget-driven market BUY: how many tokens does the remaining
        // budget buy at this level (maker SELL: tokens = jusd * maker/taker)?
        const maxTokens = (budgetLeftE6 * mMakerAmt) / mTakerAmt;
        fillTokensE6 = maxTokens < availE6 ? maxTokens : availE6;
      } else {
        fillTokensE6 = tokensLeftE6 < availE6 ? tokensLeftE6 : availE6;
      }
      if (fillTokensE6 <= 0n) break;

      let jusdE6: bigint;
      let makerFillE6: bigint;
      if (req.side === "BUY") {
        // Maker is SELL (makerAmount = tokens): taker pays ceil at the
        // maker's ratio so the on-chain crossing check passes.
        jusdE6 = ceilDiv(fillTokensE6 * mTakerAmt, mMakerAmt);
        makerFillE6 = fillTokensE6;
      } else {
        // Maker is BUY (makerAmount = jUSD): taker receives floor at the
        // maker's ratio — never demand more than the maker signed for.
        jusdE6 = (fillTokensE6 * mMakerAmt) / mTakerAmt;
        makerFillE6 = jusdE6;
      }
      if (jusdE6 <= 0n) break;

      fills.push({
        makerOrderId: m.id,
        makerIndex: m.makerIndex,
        maker: m.maker,
        makerIsMM: m.isMM,
        price: mPrice,
        tokensE6: fillTokensE6,
        jusdE6,
        makerFillE6,
      });
      if (tokensLeftE6 === null) budgetLeftE6 -= jusdE6;
      else tokensLeftE6 -= fillTokensE6;
      if (tokensLeftE6 !== null && tokensLeftE6 <= 0n) break;
      if (tokensLeftE6 === null && budgetLeftE6 <= 0n) break;
    }

    const totalTokensE6 = fills.reduce((a, f) => a + f.tokensE6, 0n);
    const totalJusdE6 = fills.reduce((a, f) => a + f.jusdE6, 0n);
    const totalTokens = Number(formatUnits(totalTokensE6, 6));
    const totalJusd = Number(formatUnits(totalJusdE6, 6));

    // The taker's own order row.
    const restE6 = req.type === "limit" ? sizeE6 - totalTokensE6 : 0n;
    const takerSize = req.type === "limit" ? Number(formatUnits(sizeE6, 6)) : totalTokens;
    const takerStatus =
      req.type === "limit"
        ? restE6 <= 0n
          ? "FILLED"
          : totalTokensE6 > 0n
            ? "PARTIALLY_FILLED"
            : "OPEN"
        : totalTokensE6 > 0n
          ? "FILLED"
          : "CANCELLED"; // IOC with nothing to cross

    // Resting limit orders get signed now — they'll act as makers later.
    let signedJson: Prisma.InputJsonObject | undefined;
    let orderHash: string | undefined;
    if (req.type === "limit") {
      // External orders arrive already signed — verified above, so the stored
      // JSON is the client's own order, not a re-derivation of it.
      const signed = external
        ? clientOrder!
        : await buildSignedOrder({
            index: accountIndex!,
            tokenId,
            side: req.side,
            tokensE6: sizeE6,
            jusdE6: limitAmountsE6(req.side, sizeE6, limitPrice!).jusdE6,
            chainId: chain.chainId,
            exchangeAddr,
          });
      signedJson = serializeOrder(signed);
      orderHash = hashOrder(signed, { chainId: chain.chainId, verifyingContract: exchangeAddr });
    }

    const takerOrder = await tx.order.create({
      data: {
        marketId: market.id,
        outcomeId: outcome.id,
        maker: user,
        makerIndex: accountIndex,
        side: req.side,
        price: limitPrice ?? (fills.length ? fills[fills.length - 1]!.price : 0),
        size: takerSize || Number(formatUnits(sizeE6, 6)),
        sizeFilled: totalTokens,
        status: takerStatus,
        isMM,
        signedOrder: signedJson,
        orderHash,
        // Smart-wallet columns (checksummed, §8 item 19). A demo order is
        // type 0 with owner = signer = maker.
        signer: verified?.signer ?? user,
        owner: takerOwner,
        signatureType: verified?.signatureType ?? SignatureType.EOA,
        exchange: exchangeAddr,
      },
    });

    // Apply fills to makers + write the trade feed.
    const tradeIdsByFill: string[][] = [];
    for (const f of fills) {
      const m = await tx.order.findUniqueOrThrow({ where: { id: f.makerOrderId } });
      const newFilled = Number(m.sizeFilled) + Number(formatUnits(f.tokensE6, 6));
      const filledOut = newFilled >= Number(m.size) - 1e-6;
      await tx.order.update({
        where: { id: f.makerOrderId },
        data: { sizeFilled: newFilled, status: filledOut ? "FILLED" : "PARTIALLY_FILLED" },
      });

      const ids: string[] = [];
      const takerTrade = await tx.trade.create({
        data: {
          marketId: market.id,
          outcomeId: outcome.id,
          user,
          side: req.side,
          jusdAmount: Number(formatUnits(f.jusdE6, 6)),
          tokenAmount: Number(formatUnits(f.tokensE6, 6)),
          price: f.price,
          settlement: "PENDING",
          takerOrderId: takerOrder.id,
          makerOrderId: f.makerOrderId,
        },
      });
      ids.push(takerTrade.id);
      if (!f.makerIsMM) {
        // The maker is a demo user — mirror the fill so their cost basis works.
        const makerTrade = await tx.trade.create({
          data: {
            marketId: market.id,
            outcomeId: outcome.id,
            user: f.maker,
            side: req.side === "BUY" ? "SELL" : "BUY",
            jusdAmount: Number(formatUnits(f.jusdE6, 6)),
            tokenAmount: Number(formatUnits(f.tokensE6, 6)),
            price: f.price,
            settlement: "PENDING",
            takerOrderId: takerOrder.id,
            makerOrderId: f.makerOrderId,
          },
        });
        ids.push(makerTrade.id);
      }
      tradeIdsByFill.push(ids);
    }

    // Display price: last fill price on this outcome; complement mirrors.
    // (The MM re-quote refines this to the renormalized book mid.)
    let newYesPrice = Number(market.outcomes.find((o) => o.label === "Yes")?.price ?? 0.5);
    if (fills.length > 0) {
      const lastPrice = fills[fills.length - 1]!.price;
      const yesPrice = outcome.label === "Yes" ? lastPrice : Number((1 - lastPrice).toFixed(6));
      const other = market.outcomes.find((o) => o.id !== outcome.id);
      await tx.outcome.update({ where: { id: outcome.id }, data: { price: lastPrice } });
      if (other) {
        await tx.outcome.update({ where: { id: other.id }, data: { price: Number((1 - lastPrice).toFixed(6)) } });
      }
      await tx.market.update({ where: { id: market.id }, data: { volume: { increment: totalJusd } } });
      // Deliberately NO PricePoint here. The chart is a probability series, and
      // a fill price is not this market's probability — it is one rung on the
      // operator's ladder, which a large order walks well past. The re-quote
      // below writes the point instead, for this market and for every sibling
      // the trade moved (a group member's price can change with no fill of its
      // own, so fills cannot be the source of the series anyway).
      newYesPrice = yesPrice;
    }

    return { takerOrder, fills, tradeIdsByFill, totalTokens, totalJusd, newYesPrice };
  });

  // Re-quote the MM around the traded price (and renormalize the group's
  // centers) — user fills only, so the MM's own placements can't recurse.
  if (!isMM && result.fills.length > 0 && afterFillHook) {
    const lastPrice = result.fills[result.fills.length - 1]!.price;
    try {
      await afterFillHook(market.id, outcome.label, lastPrice);
      // The re-quote is what sets the new price, so report that rather than the
      // fill — otherwise this response disagrees with the page the moment it
      // refreshes. Falls back to the fill price if the hook failed below.
      const yes = await prisma.outcome.findFirst({
        where: { marketId: market.id, label: "Yes" },
        select: { price: true },
      });
      if (yes) result.newYesPrice = Number(yes.price);
    } catch (e) {
      console.error(`after-fill re-quote failed for ${market.slug}:`, e);
    }
  }

  // Queue on-chain settlement for the fills (outside the DB transaction —
  // the job row itself is the durable record).
  let jobId: string | null = null;
  if (result.fills.length > 0) {
    jobId = await enqueueJob("SETTLE_MATCH", {
      takerOrderId: result.takerOrder.id,
      takerIndex: accountIndex,
      takerSide: req.side,
      tokenId: outcome.tokenId,
      marketId: market.id,
      // The exchange this pair was matched on; settlement signs the demo
      // taker leg for it and calls its matchOrders (§8 item 3).
      exchange: exchangeAddr,
      fills: result.fills.map((f, i) => ({
        makerOrderId: f.makerOrderId,
        tokensE6: f.tokensE6.toString(),
        jusdE6: f.jusdE6.toString(),
        makerFillE6: f.makerFillE6.toString(),
        tradeIds: result.tradeIdsByFill[i]!,
      })),
    });
  }

  return {
    orderId: result.takerOrder.id,
    status: result.takerOrder.status,
    side: req.side,
    outcome: outcome.label,
    fills: result.fills.map((f) => ({
      price: f.price,
      tokens: Number(formatUnits(f.tokensE6, 6)),
      jusd: Number(formatUnits(f.jusdE6, 6)),
    })),
    totalTokens: result.totalTokens,
    totalJusd: result.totalJusd,
    avgPrice: result.totalTokens > 0 ? Number((result.totalJusd / result.totalTokens).toFixed(4)) : null,
    restingSize:
      result.takerOrder.status === "OPEN" || result.takerOrder.status === "PARTIALLY_FILLED"
        ? Number(result.takerOrder.size) - Number(result.takerOrder.sizeFilled)
        : 0,
    newYesPrice: result.newYesPrice,
    jobId,
    settlement: result.fills.length > 0 ? "PENDING" : "NONE",
    faucetMinted,
  };
}

/// Cancel the unfilled remainder of one of the caller's resting orders.
/// DB-only ("lazy" cancel): the operator is the only settler, so a
/// DB-cancelled order can never reach the chain.
///
/// The read here only finds the maker for the ownership check (it never
/// changes). Whether anything is left to cancel is decided later, under the
/// order's row lock (order-cancel.ts): a fill that wins the race gives 409
/// FILLED, a partial one a CANCELLED answer that reports what had filled.
export async function cancelOpenOrder(orderId: string, accountIndex: number): Promise<CancelOutcome> {
  const user = account(accountIndex).address as Address;
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw httpError("order not found", 404);
  if (!isSameAddress(order.maker, user)) throw httpError("not your order", 403);
  return cancelIfOpen(prisma, order.id);
}

/// The same lazy cancel for an order verex holds no key for: the caller proves
/// it is the order's owner with a CancelOrder signature instead of an index
/// (rules and status codes in cancel-auth.ts). The owner is the EOA behind the
/// order (a Safe's or a smart account's owner, or the maker itself), and the
/// signature's domain is the order's own exchange, so a parked order can be
/// cancelled too. An agent order can be cancelled by the agent that signed it
/// as well. Verified offline (§8 item 18).
export async function cancelOpenOrderSigned(
  orderId: string,
  body: SignedCancelBody,
): Promise<CancelOutcome> {
  const cancel = parseSignedCancel(body);
  const chain = await loadChain();
  if (chain.chainId === 0) throw httpError("trading is disabled in this environment (no chain configured)", 400);
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order) throw httpError("order not found", 404);
  await verifySignedCancel({
    orderId,
    // Rows from before the owner column carry the maker, which owned them.
    owner: order.owner ?? order.maker,
    signatureType: order.signatureType,
    signer: order.signer,
    cancel,
    domain: {
      chainId: chain.chainId,
      verifyingContract: checksumAddress(order.exchange ?? chain.legacyExchangeAddr),
    },
  });
  return cancelIfOpen(prisma, order.id);
}

export interface BookLevel {
  price: number;
  size: number;
  /// True when any of this level's size is the operator MM's ladder — the
  /// web tags it so users can see which liquidity is operator-provided.
  mm: boolean;
}

export interface BookSnapshot {
  outcome: string;
  bids: BookLevel[]; // descending price
  asks: BookLevel[]; // ascending price
  mid: number | null;
}

/// Prisma filter for "this order belongs to exchange `active`". A null
/// `exchange` is a row written before the column existed: exchange A's.
function exchangeWhere(active: Address, legacy: Address): Prisma.OrderWhereInput {
  const onActive: Prisma.OrderWhereInput = { exchange: { equals: active, mode: "insensitive" } };
  return isSameAddress(active, legacy) ? { OR: [{ exchange: null }, onActive] } : onActive;
}

/// The chain ctx for read paths, or null when there is none (an un-seeded,
/// browse-only DB): reads then skip the exchange filter rather than fail.
async function chainForReads(): Promise<ChainCtx | null> {
  try {
    return await loadChain();
  } catch {
    return null;
  }
}

/// Aggregated depth for one outcome (top `depth` levels per side). Only the
/// active exchange's orders: parked ones can't be matched, so they are not
/// liquidity.
export async function getBook(slug: string, outcomeLabel: string, depth = 10): Promise<BookSnapshot> {
  const market = await prisma.market.findUnique({
    where: { slug },
    include: { outcomes: true },
  });
  if (!market) throw httpError("market not found", 404);
  const outcome = market.outcomes.find((o) => o.label === outcomeLabel);
  if (!outcome) throw httpError("outcome not found", 404);

  const chain = await chainForReads();
  const open = await prisma.order.findMany({
    where: {
      outcomeId: outcome.id,
      status: { in: ["OPEN", "PARTIALLY_FILLED"] },
      ...(chain ? exchangeWhere(chain.exchangeAddr, chain.legacyExchangeAddr) : {}),
    },
    select: { side: true, price: true, size: true, sizeFilled: true, isMM: true },
  });
  const levels = (side: "BUY" | "SELL") => {
    const byPrice = new Map<number, { size: number; mm: boolean }>();
    for (const o of open) {
      if (o.side !== side) continue;
      const remaining = Number(o.size) - Number(o.sizeFilled);
      if (remaining <= 0) continue;
      const p = Number(o.price);
      const level = byPrice.get(p) ?? { size: 0, mm: false };
      level.size += remaining;
      level.mm ||= o.isMM;
      byPrice.set(p, level);
    }
    const sorted = [...byPrice.entries()]
      .map(([price, l]) => ({ price, size: Number(l.size.toFixed(2)), mm: l.mm }))
      .sort((a, b) => (side === "BUY" ? b.price - a.price : a.price - b.price));
    return sorted.slice(0, depth);
  };
  const bids = levels("BUY");
  const asks = levels("SELL");
  const mid =
    bids.length && asks.length ? Number(((bids[0]!.price + asks[0]!.price) / 2).toFixed(4)) : null;
  return { outcome: outcome.label, bids, asks, mid };
}

/// The caller's open (resting) orders, optionally scoped to one market.
export async function openOrders(accountIndex: number, slug?: string) {
  return openOrdersByAddress(account(accountIndex).address as Address, slug);
}

/// Open orders by maker address (the trading account: EOA, Safe or smart
/// account) — the form an external wallet uses. Compared case-insensitively.
/// Parked orders (signed for the exchange that is not active) are included
/// with `parked: true`: they are still the trader's, and come back when the
/// exchange flips back.
export async function openOrdersByAddress(user: Address, slug?: string) {
  return openOrdersWhere({ maker: { equals: checksumAddress(user), mode: "insensitive" } }, slug);
}

/// Open orders by owner, the EOA behind them (`GET /orders?owner=`): every
/// account one person trades from. Rows written before the owner column fall
/// back to their maker, which owned them.
export async function openOrdersByOwner(owner: Address, slug?: string) {
  const key = checksumAddress(owner);
  return openOrdersWhere(
    {
      OR: [
        { owner: { equals: key, mode: "insensitive" } },
        { owner: null, maker: { equals: key, mode: "insensitive" } },
      ],
    },
    slug,
  );
}

async function openOrdersWhere(who: Prisma.OrderWhereInput, slug?: string) {
  const [rows, chain] = await Promise.all([
    prisma.order.findMany({
      where: {
        ...who,
        status: { in: ["OPEN", "PARTIALLY_FILLED"] },
        ...(slug ? { market: { slug } } : {}),
      },
      orderBy: { createdAt: "desc" },
      include: { market: { select: { slug: true, title: true } }, outcome: { select: { label: true } } },
    }),
    chainForReads(),
  ]);
  return rows.map((r) => ({
    ...r,
    parked: chain ? !isSameAddress(r.exchange ?? chain.legacyExchangeAddr, chain.exchangeAddr) : false,
  }));
}

// ── SETTLE_MATCH: on-chain settlement of matched pairs ────────────────────

interface SettleFill {
  makerOrderId: string;
  tokensE6: string;
  jusdE6: string;
  makerFillE6: string;
  tradeIds: string[];
}

interface SettlePayload {
  takerOrderId: string;
  takerIndex: number | null; // null = external maker; use the stored signature
  takerSide: "BUY" | "SELL";
  tokenId: string;
  marketId: string;
  /// The exchange the pair was matched on (the active one at match time).
  /// Absent in jobs queued before smart wallets: those fall back to the maker
  /// row's exchange, then to A.
  exchange?: string;
  fills: SettleFill[];
}

/// Facts for settle-fault.ts after a fill reverted: is each order still valid
/// on its exchange, can its BUY side receive the tokens, and do balance,
/// approval and (for an agent order) the cap cover this fill? Reads only. An
/// RPC failure here propagates, so the job retries rather than blaming anyone.
async function gatherFillFacts(args: {
  chain: ChainCtx;
  exchange: Address;
  maker: SignedOrder;
  /// In the maker order's makerAmount units.
  makerFillE6: bigint;
  taker: SignedOrder;
  /// In the taker order's makerAmount units.
  takerFillE6: bigint;
}): Promise<FillFailureFacts> {
  const { chain, exchange } = args;
  const reader = chain.exchangeReader(exchange);

  const validity = async (o: SignedOrder): Promise<{ ok: boolean; error?: string }> => {
    try {
      await reader.validateOrder(o);
      return { ok: true };
    } catch (e) {
      if (!(e instanceof ExchangeRevertError)) throw e;
      // An unregistered token or a paused exchange fails both orders alike;
      // only the order's own signature/nonce/expiry/cancel count against it.
      return { ok: !isOrderOwnRevert(e.errorName), error: e.errorName };
    }
  };
  const receiveOk = async (o: SignedOrder): Promise<boolean> => {
    if (o.side !== Side.BUY) return true; // the SELL side receives jUSD
    const code = await chain.publicClient.getCode({ address: o.maker });
    if (!code || code === "0x") return true; // an EOA has no hook to fail
    return probeErc1155Receiver(chain.publicClient, o.maker, exchange, o.tokenId);
  };
  const fundsOk = async (o: SignedOrder, fillE6: bigint): Promise<boolean> => {
    if (o.side === Side.BUY) {
      const jusd = chain.jusdAs(0);
      const [balance, allowance] = await Promise.all([jusd.balanceOf(o.maker), jusd.allowance(o.maker, exchange)]);
      return balance >= fillE6 && allowance >= fillE6;
    }
    const [balance, approved] = await Promise.all([
      chain.ctAs(0).balanceOf(o.maker, o.tokenId),
      chain.publicClient.readContract({
        address: chain.ctfAddr,
        abi: isApprovedForAllAbi,
        functionName: "isApprovedForAll",
        args: [o.maker, exchange],
      }),
    ]);
    return balance >= fillE6 && approved;
  };

  const capOk = async (o: SignedOrder, fillE6: bigint): Promise<boolean | undefined> => {
    if (o.signatureType !== SignatureType.AGENT) return undefined;
    const limit = await readAgentLimit(reader, o.maker, o.signer);
    return limit !== null && limit.remaining >= fillE6;
  };

  const [makerV, takerV, makerReceiveOk, takerReceiveOk, makerFundsOk, takerFundsOk, makerCapOk, takerCapOk] = await Promise.all([
    validity(args.maker),
    validity(args.taker),
    receiveOk(args.maker),
    receiveOk(args.taker),
    fundsOk(args.maker, args.makerFillE6),
    fundsOk(args.taker, args.takerFillE6),
    capOk(args.maker, args.makerFillE6),
    capOk(args.taker, args.takerFillE6),
  ]);
  return {
    makerValid: makerV.ok,
    takerValid: takerV.ok,
    makerReceiveOk,
    takerReceiveOk,
    makerFundsOk,
    takerFundsOk,
    makerCapOk,
    takerCapOk,
    transient: false,
    makerError: makerV.error,
    takerError: takerV.error,
  };
}

/// `takerFinal: true` — onFailed closes the taker afterwards. `false` — the
/// taker is settled here, which needs exchange A's address for the crossing
/// check (a null Order.exchange is A's).
type GiveBackOpts =
  | { makerFaultReason?: string; takerFinal: true }
  | { makerFaultReason?: string; takerFinal: false; legacyExchange: string };

/// Give one unsettled fill back in the DB: its trades FAILED, the maker's and
/// the taker's `sizeFilled` reduced, the market volume rolled back. The maker
/// is cancelled with a reason when the fill failed because of it, otherwise
/// reopened (or cancelled, if its owner asked while the fill was pending). The
/// taker is reopened or closed here only when `takerFinal` is false; on a
/// terminal failure `onFailed` closes it afterwards. A taker whose remainder
/// would now cross the book is cancelled with a reason instead of resting
/// (settle-fault.ts takerStatusAfterGiveBack, remainderCrossesBook).
///
/// Atomic and idempotent: the PENDING → FAILED flip of the fill's trades is
/// the guard, so a retry or a second caller gives nothing back twice. Locks
/// the Market row first, then the two orders — placeOrder's order — so it
/// can't deadlock against a placement.
async function giveBackFill(p: SettlePayload, fill: SettleFill, opts: GiveBackOpts): Promise<boolean> {
  const tokens = Number(formatUnits(BigInt(fill.tokensE6), 6));
  const jusd = Number(formatUnits(BigInt(fill.jusdE6), 6));
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Market" WHERE id = ${p.marketId} FOR UPDATE`;
      const flipped = await tx.trade.updateMany({
        where: { id: { in: fill.tradeIds }, settlement: "PENDING" },
        data: { settlement: "FAILED" },
      });
      if (flipped.count === 0) return false; // settled, or already given back
      await tx.$queryRaw`
        SELECT id FROM "Order" WHERE id IN (${fill.makerOrderId}, ${p.takerOrderId}) FOR UPDATE
      `;

      await tx.order.update({
        where: { id: fill.makerOrderId },
        data: { sizeFilled: { decrement: tokens } },
      });
      if (opts.makerFaultReason) {
        await cancelForFault(tx, fill.makerOrderId, opts.makerFaultReason);
      } else {
        // Reopen the maker only if it is still live and its owner never asked
        // to cancel. A cancel (the owner's own signed one, or a resolve/MM
        // sweep) must stick, and so must one that arrived while this fill was
        // pending (order-cancel.ts): the stored signature has no expiry, so a
        // revived row would settle on-chain later.
        const [reopen, cancelRequested] = reopenOrCancelMaker(tx, fill.makerOrderId);
        await reopen;
        await cancelRequested;
      }

      const taker = await tx.order.findUnique({
        where: { id: p.takerOrderId },
        select: { status: true, size: true, sizeFilled: true, signedOrder: true, cancelRequestedAt: true },
      });
      if (taker) {
        const data: Prisma.OrderUpdateInput = { sizeFilled: { decrement: tokens } };
        if (!opts.takerFinal) {
          // Still under the Market lock taken above, so no placement can
          // change this market's book before the commit.
          const crossesBook = await remainderCrossesBook(tx, p.takerOrderId, opts.legacyExchange);
          const next = takerStatusAfterGiveBack({
            status: taker.status,
            size: taker.size,
            sizeFilled: Number((Number(taker.sizeFilled) - tokens).toFixed(6)),
            hasSignedOrder: taker.signedOrder !== null,
            cancelRequested: taker.cancelRequestedAt !== null,
            crossesBook,
          });
          if (next && next.status !== taker.status) data.status = next.status;
          if (next?.cancelReason) data.cancelReason = next.cancelReason;
        }
        await tx.order.update({ where: { id: p.takerOrderId }, data });
      }

      await tx.market.update({
        where: { id: p.marketId },
        data: { volume: { decrement: jusd } },
      });
      return true;
    },
    // Like cancelIfOpen: it may wait behind a placement holding the Market lock.
    { timeout: 10_000 },
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/// `job.result.sentFills`: makerOrderId → the matchOrders hash an attempt of
/// this SETTLE_MATCH job broadcast for that fill. The worker keeps a result
/// the handler wrote across retries and failures (worker.ts).
function sentFills(result: unknown): Record<string, unknown> {
  const s = isRecord(result) ? result.sentFills : undefined;
  return isRecord(s) ? s : {};
}

/// Store a fill's broadcast hash in the job's result (null forgets it),
/// keeping everything else there. Only this job's run writes its result while
/// it is RUNNING (one serial lane), so a read-then-write is enough.
async function storeSentFill(jobId: string, makerOrderId: string, txHash: Hex | null): Promise<void> {
  const row = await prisma.chainJob.findUnique({ where: { id: jobId }, select: { result: true } });
  const kept = isRecord(row?.result) ? row!.result : {};
  const fills = { ...sentFills(kept) };
  if (txHash === null) delete fills[makerOrderId];
  else fills[makerOrderId] = txHash;
  await prisma.chainJob.update({
    where: { id: jobId },
    data: { result: { ...kept, sentFills: fills } as Prisma.InputJsonValue },
  });
}

/// `matchOrders` on `exchange` (A or B, already resolved) from the operator,
/// the same wallet client and signer `exchangeFor` binds (and that
/// writeContract used here before Wave 3F): simulate, then sign locally,
/// *without* broadcasting. The hash, keccak256 of the signed bytes, is known
/// before anything is sent, so settleFillTx stores it first and only then
/// calls `broadcast()`; the SDK's matchOrders only returns the hash after its
/// receipt wait. A simulation revert throws viem's
/// ContractFunctionExecutionError (isRevertError reads it as a revert).
/// `matchOrders` is the same on A and B; B's ABI also names the errors of an
/// agent order, so the log can say which one it was.
async function prepareMatchOrders(
  chain: ChainCtx,
  exchange: Address,
  taker: SignedOrder,
  maker: SignedOrder,
  takerFillE6: bigint,
  makerFillE6: bigint,
): Promise<PreparedFillTx> {
  const operator = makeWalletClient(0);
  if (!operator.account) throw new Error("the operator wallet has no account");
  const args = [orderForCall(taker), [orderForCall(maker)], takerFillE6, [makerFillE6]] as const;
  await chain.publicClient.simulateContract({
    address: exchange,
    abi: VerexCTFExchangeAbi,
    functionName: "matchOrders",
    args,
    account: operator.account,
  });
  const data = encodeFunctionData({ abi: VerexCTFExchangeAbi, functionName: "matchOrders", args });
  return presignTransaction(operator, { to: exchange, data });
}

/// The Order struct as the ABI takes it (the SDK's internal orderForCall).
function orderForCall(o: SignedOrder) {
  return {
    salt: o.salt,
    maker: o.maker,
    signer: o.signer,
    taker: o.taker,
    tokenId: o.tokenId,
    makerAmount: o.makerAmount,
    takerAmount: o.takerAmount,
    expiration: o.expiration,
    nonce: o.nonce,
    feeRateBps: o.feeRateBps,
    side: o.side,
    signatureType: o.signatureType,
    signature: o.signature,
  };
}

registerHandler("SETTLE_MATCH", {
  async run(job) {
    const p = job.payload as unknown as SettlePayload;
    const chain = await loadChain();
    const txHashes: string[] = [];
    /// Fills given back because their maker was at fault; the job still
    /// settles the rest.
    const failedFills: { makerOrderId: string; reason: string }[] = [];

    for (const fill of p.fills) {
      // Idempotent across retries: skip fills whose trades already settled,
      // or were already given back by an earlier attempt.
      const done = await prisma.trade.findFirst({
        where: { id: { in: fill.tradeIds }, settlement: { in: ["CONFIRMED", "FAILED"] } },
        select: { txHash: true },
      });
      if (done) {
        if (done.txHash) txHashes.push(done.txHash);
        continue;
      }

      const makerRow = await prisma.order.findUniqueOrThrow({ where: { id: fill.makerOrderId } });
      const makerSigned = deserializeOrder(makerRow.signedOrder);
      // The exchange this pair was matched on (§8 item 3).
      const exchangeAddr = checksumAddress(p.exchange ?? makerRow.exchange ?? chain.legacyExchangeAddr);
      // A or B, or throw: the operator never signs for an unknown exchange.
      const exchange = chain.exchangeReader(exchangeAddr).address;

      // Two ways to produce the taker leg, and they differ in *why*.
      //
      // Demo wallet: verex holds the key, so it mints a sub-order at the
      // maker's exact price for this fill's amounts and fills it whole.
      //
      // External taker (V-A): verex holds no key. The client signed one order
      // for its full size at its own limit price, and `matchOrders` takes the
      // fill amount separately from the order — so the same signature settles
      // every fill it crosses, partially. `takerFillAmount` is in the taker
      // order's makerAmount units: jUSD for a BUY, tokens for a SELL.
      let takerSigned: SignedOrder;
      let takerFillE6: bigint;
      if (p.takerIndex === null) {
        const takerRow = await prisma.order.findUniqueOrThrow({ where: { id: p.takerOrderId } });
        takerSigned = deserializeOrder(takerRow.signedOrder);
        takerFillE6 = p.takerSide === "BUY" ? BigInt(fill.jusdE6) : BigInt(fill.tokensE6);
      } else {
        takerSigned = await buildSignedOrder({
          index: p.takerIndex,
          tokenId: BigInt(p.tokenId),
          side: p.takerSide,
          tokensE6: BigInt(fill.tokensE6),
          jusdE6: BigInt(fill.jusdE6),
          chainId: chain.chainId,
          exchangeAddr,
        });
        takerFillE6 = takerSigned.makerAmount;
      }
      const makerFillE6 = BigInt(fill.makerFillE6);

      // One fill, one try: a revert is pinned on the maker or the taker
      // (settle-fault.ts); anything else is transient and retries the job.
      // The signed tx's hash is stored in job.result *before* the broadcast,
      // and a retry reads that hash before simulating again (settleFillTx):
      // after an RPC drop, a crash or a failed send, a fill that did settle
      // is confirmed, never re-simulated into an OrderFilledOrCancelled that
      // would blame its maker, and never sent twice.
      const sent = await settleFillTx({
        client: chain.publicClient,
        storedHash: sentFills(job.result)[fill.makerOrderId],
        prepare: () => prepareMatchOrders(chain, exchange, takerSigned, makerSigned, takerFillE6, makerFillE6),
        record: (hash) =>
          storeSentFill(job.id, fill.makerOrderId, hash).catch((e) => {
            console.error(`SETTLE_MATCH ${job.id}: could not store ${hash} before its broadcast — nothing sent, the job retries:`, e);
            throw e;
          }),
      });
      if (sent.resumed) {
        console.warn(
          `SETTLE_MATCH ${job.id}: fill vs maker ${fill.makerOrderId} resumed on stored ${sent.txHash} → ${sent.outcome}`,
        );
      }

      if (sent.outcome === "reverted") {
        const failure = sent.failure;
        const facts = await gatherFillFacts({
          chain,
          exchange: exchangeAddr,
          maker: makerSigned,
          makerFillE6,
          taker: takerSigned,
          takerFillE6,
        });
        const verdict = classifyFillFailure(facts);
        console.warn(
          `SETTLE_MATCH ${job.id}: fill vs maker ${fill.makerOrderId} reverted ` +
            `(${revertDetail(failure) ?? (failure as any)?.shortMessage ?? "revert"}) → ${verdict.fault}: ${verdict.reason}`,
        );
        if (verdict.fault === "maker") {
          await giveBackFill(p, fill, {
            makerFaultReason: verdict.reason,
            takerFinal: false,
            legacyExchange: chain.legacyExchangeAddr,
          });
          failedFills.push({ makerOrderId: fill.makerOrderId, reason: verdict.reason });
          continue;
        }
        if (verdict.fault === "taker") {
          throw new NonRetryableSettleError("taker", verdict.reason, fill.makerOrderId);
        }
        // Neither side explains it: retry the job as before. A mined revert
        // moved nothing, so its stored hash is dropped and the retry simulates
        // afresh instead of re-reading the same reverted receipt.
        if (sent.txHash) await storeSentFill(job.id, fill.makerOrderId, null);
        throw failure;
      }

      const txHash = sent.txHash;
      txHashes.push(txHash);
      await prisma.trade.updateMany({
        where: { id: { in: fill.tradeIds } },
        data: { settlement: "CONFIRMED", txHash },
      });
    }
    return failedFills.length > 0 ? { txHashes, failedFills } : { txHashes };
  },

  /// Terminal failure (attempts exhausted, or a taker fault) → compensate
  /// every fill that didn't settle, so the book and feed match the chain.
  /// A fill whose stored hash (job.result.sentFills) mined successfully DID
  /// settle: its trades are CONFIRMED, nothing is given back. One whose
  /// hash can't be read (node down or slow) is held: its trades stay PENDING
  /// and it is logged for a manual check, since reopening a maker the chain
  /// may already have filled would get that maker cancelled for a fault on
  /// the next taker. Everything else (no hash, never landed, mined reverted)
  /// moved nothing on-chain and is given back: makers are reopened — these
  /// failures were not theirs; a maker fault was handled inside `run`. The
  /// taker is spent, unless every fill turned out settled and the taker is
  /// not at fault: then it is left as a successful run would leave it.
  async onFailed(job, _error, cause) {
    const p = job.payload as unknown as SettlePayload;
    const fault = cause instanceof NonRetryableSettleError ? cause : null;
    // `job` is the claim-time row: the hashes this run stored are only in
    // the database.
    const row = await prisma.chainJob.findUnique({ where: { id: job.id }, select: { result: true } });
    const stored = sentFills(row?.result);
    let reader: Promise<ChainCtx> | null = null;
    const client = () => (reader ??= loadChain()).then((c) => c.publicClient);
    let gaveBack = false;
    let held = false;
    for (const fill of p.fills) {
      // Settled by `run`, or given back already (a maker fault): nothing to do.
      const open = await prisma.trade.count({ where: { id: { in: fill.tradeIds }, settlement: "PENDING" } });
      if (open === 0) continue;
      const decision = onFailedFillAction(await readPriorFillTx(client, stored[fill.makerOrderId]));
      if (decision.action === "confirm") {
        await prisma.trade.updateMany({
          where: { id: { in: fill.tradeIds }, settlement: "PENDING" },
          data: { settlement: "CONFIRMED", txHash: decision.txHash },
        });
        console.warn(`SETTLE_MATCH ${job.id}: fill vs maker ${fill.makerOrderId} did settle (${decision.txHash}) — confirmed, not given back`);
        continue;
      }
      if (decision.action === "hold") {
        held = true;
        console.error(
          `SETTLE_MATCH ${job.id}: fill vs maker ${fill.makerOrderId} has a stored hash ${String(stored[fill.makerOrderId])} ` +
            "whose receipt could not be read — left PENDING, not given back; reconcile it by hand against that hash",
        );
        continue;
      }
      const makerAtFault = fault?.fault === "maker" && fault.makerOrderId === fill.makerOrderId;
      const gave = await giveBackFill(p, fill, {
        makerFaultReason: makerAtFault ? fault!.reason : undefined,
        takerFinal: true,
      });
      if (gave) gaveBack = true;
    }
    if (fault?.fault !== "taker" && !gaveBack && !held) {
      console.warn(`SETTLE_MATCH ${job.id}: every fill settled after all — taker ${p.takerOrderId} left as it is`);
      return;
    }
    // The taker order is spent — mark what didn't settle.
    await prisma.order
      .updateMany({
        where: { id: p.takerOrderId, status: { notIn: ["CANCELLED", "EXPIRED"] } },
        data: { status: "CANCELLED", ...(fault?.fault === "taker" ? { cancelReason: fault.reason } : {}) },
      })
      .catch(() => {});
  },
});
