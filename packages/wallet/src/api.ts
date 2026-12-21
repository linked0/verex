// Fetch helpers for the Verex API (packages/api). Prices/volumes arrive as strings
// (Prisma Decimal serializes to string) — callers convert with Number().

export type Outcome = {
  id: string;
  label: string;
  price: string; // 0..1 implied probability
  tokenId: string;
  sortOrder: number;
};

export type Market = {
  id: string;
  slug: string;
  title: string;
  description?: string | null;
  category: string;
  imageUrl?: string | null;
  status: string;
  volume: string;
  closesAt?: string | null;
  conditionId: string;
  outcomes: Outcome[];
  // Group membership (rev 2): set when this market is one outcome of a
  // multi-outcome group.
  groupId?: string | null;
  groupLabel?: string | null;
  quoteCenter?: string;
  group?: { slug: string; title: string } | null;
  oracleType?: OracleType;
  resolutionCriteria?: string | null;
};

/// A multi-outcome market: N mutually exclusive member Markets under one
/// question ("Who wins the World Cup?"). Yes prices across members sum to 1.
export type MarketGroup = {
  id: string;
  slug: string;
  title: string;
  description?: string | null;
  category: string;
  imageUrl?: string | null;
  status: "CREATING" | "OPEN" | "RESOLVED" | "CANCELLED";
  closesAt?: string | null;
  resolvedMarketId?: string | null;
  creator?: string | null;
  volume: number;
  markets: Market[];
};

export type GroupSeries = {
  slug: string;
  label: string;
  points: PricePoint[];
};

export type BookLevel = { price: number; size: number; mm?: boolean };
export type BookSnapshot = {
  outcome: string;
  bids: BookLevel[];
  asks: BookLevel[];
  mid: number | null;
};

export type PricePoint = { price: string; at: string };

export type Trade = {
  id: string;
  user: string;
  side: "BUY" | "SELL" | "REDEEM";
  jusdAmount: string;
  tokenAmount: string;
  price: string;
  txHash: string | null;
  settlement?: "PENDING" | "CONFIRMED" | "FAILED";
  createdAt: string;
  outcome: { label: string };
};

export type HistoryRow = {
  id: string;
  side: "BUY" | "SELL" | "REDEEM";
  marketSlug: string;
  marketTitle: string;
  outcome: string;
  jusdAmount: number;
  tokenAmount: number;
  price: number;
  txHash: string | null;
  settlement?: "PENDING" | "CONFIRMED" | "FAILED";
  createdAt: string;
  realizedPnl?: number;
};

export type TradeResult = {
  /// Null on arrival — fills are instant in the DB book; the chain settles
  /// behind `jobId` (SettlementChip polls it).
  txHash: string | null;
  jobId: string | null;
  settlement: "PENDING" | "NONE";
  side: "BUY" | "SELL";
  outcome: "Yes" | "No";
  jusdAmount: number;
  tokenAmount: number;
  price: number;
  newYesPrice: number;
  faucetMinted: boolean;
};

export type Position = {
  slug: string;
  title: string;
  outcome: string;
  tokens: number;
  price: number;
  value: number;
  costBasis: number;
  pnl: number;
  marketStatus: string;
  won: boolean | null;
};

export type WalletSummary = {
  accountIndex: number;
  address: string;
  jusd: number;
  positions: Position[];
};

// Where the API is. Each app that uses this package has its own door to it:
//  · on the server, the API's own address (the Verex website: API_URL);
//  · in the browser, a path on the app's own site whose route forwards to the
//    API: `/backend` on the Verex website, `/api/verex` on the Jayverse site.
//    A browser never learns the API's address.
export const BROWSER_API = "/backend";
let browserApi: string = BROWSER_API;
let serverApi: string = process.env.API_URL ?? process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

/// Call once at load, before the first request.
export function configureApi(to: { browser?: string; server?: string }): void {
  if (to.browser !== undefined) browserApi = to.browser.replace(/\/+$/, "");
  if (to.server !== undefined) serverApi = to.server.replace(/\/+$/, "");
}

/// The browser-side base in use.
export const browserApiBase = (): string => browserApi;

export async function getMarkets(category?: string, q?: string): Promise<Market[]> {
  const params = new URLSearchParams();
  if (category && category !== "All") params.set("category", category);
  if (q) params.set("q", q);
  const qs = params.toString();
  try {
    const res = await fetch(`${serverApi}/markets${qs ? `?${qs}` : ""}`, { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    return data.markets ?? [];
  } catch {
    return [];
  }
}

export async function getMarket(slug: string): Promise<Market | null> {
  try {
    const res = await fetch(`${serverApi}/markets/${slug}`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as Market;
  } catch {
    return null;
  }
}

export async function getGroups(category?: string, q?: string): Promise<MarketGroup[]> {
  const params = new URLSearchParams();
  if (category && category !== "All") params.set("category", category);
  if (q) params.set("q", q);
  const qs = params.toString();
  try {
    const res = await fetch(`${serverApi}/market-groups${qs ? `?${qs}` : ""}`, { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    return data.groups ?? [];
  } catch {
    return [];
  }
}

export async function getGroup(slug: string): Promise<MarketGroup | null> {
  try {
    const res = await fetch(`${serverApi}/market-groups/${slug}`, { cache: "no-store" });
    if (!res.ok) return null;
    const group = (await res.json()) as MarketGroup;
    group.volume = group.markets.reduce((a, m) => a + Number(m.volume), 0);
    return group;
  } catch {
    return null;
  }
}

export async function getGroupHistory(slug: string): Promise<GroupSeries[]> {
  try {
    const res = await fetch(`${serverApi}/market-groups/${slug}/history`, { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    return data.series ?? [];
  } catch {
    return [];
  }
}

export async function getCategories(): Promise<string[]> {
  try {
    const res = await fetch(`${serverApi}/categories`, { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    return data.categories ?? [];
  } catch {
    return [];
  }
}

export async function getHistory(slug: string): Promise<PricePoint[]> {
  try {
    const res = await fetch(`${serverApi}/markets/${slug}/history`, { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    return data.points ?? [];
  } catch {
    return [];
  }
}

export async function getTrades(slug: string): Promise<Trade[]> {
  try {
    const res = await fetch(`${serverApi}/markets/${slug}/trades`, { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    return data.trades ?? [];
  } catch {
    return [];
  }
}

// ── Browser-side calls (client components) ──────────────────────────

export async function postTrade(body: {
  slug: string;
  outcome: "Yes" | "No";
  side: "BUY" | "SELL";
  amount: number;
  accountIndex: number;
}): Promise<TradeResult> {
  const res = await fetch(`${browserApi}/trade`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "trade failed");
  return data as TradeResult;
}

/// Market detail from the browser (client components) — same shape as
/// getMarket, but through the /backend proxy.
export async function getMarketBrowser(slug: string): Promise<Market | null> {
  try {
    const res = await fetch(`${browserApi}/markets/${slug}`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as Market;
  } catch {
    return null;
  }
}

/// Edit a market's display fields. Operator (#0) only — the API rejects
/// every other accountIndex.
export async function patchMarket(body: {
  slug: string;
  accountIndex: number;
  imageUrl?: string;
  description?: string;
  category?: string;
}): Promise<Market> {
  const { slug, ...fields } = body;
  const res = await fetch(`${browserApi}/markets/${slug}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(fields),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "update failed");
  return data as Market;
}

/// Group detail from the browser — same shape as getGroup, through the proxy.
export async function getGroupBrowser(slug: string): Promise<MarketGroup | null> {
  try {
    const res = await fetch(`${browserApi}/market-groups/${slug}`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as MarketGroup;
  } catch {
    return null;
  }
}

/// Edit a group's display fields. Operator (#0) only, like patchMarket.
export async function patchGroup(body: {
  slug: string;
  accountIndex: number;
  imageUrl?: string;
  description?: string;
  category?: string;
}): Promise<MarketGroup> {
  const { slug, ...fields } = body;
  const res = await fetch(`${browserApi}/market-groups/${slug}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(fields),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "update failed");
  return data as MarketGroup;
}

/// A demo-wallet index, or — for an external wallet — its 0x address. The API
/// serves both forms on the same path.
export type WalletTarget = number | string;

export async function getWallet(target: WalletTarget): Promise<WalletSummary | null> {
  try {
    const res = await fetch(`${browserApi}/wallet/${target}`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as WalletSummary;
  } catch {
    return null;
  }
}

export async function getWalletHistory(target: WalletTarget): Promise<HistoryRow[]> {
  try {
    const res = await fetch(`${browserApi}/wallet/${target}/history`, { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    return data.history ?? [];
  } catch {
    return [];
  }
}

export async function postResolve(body: {
  slug: string;
  outcome: "Yes" | "No";
  accountIndex: number;
}): Promise<{ jobId: string; resolvedOutcome: "Yes" | "No" }> {
  const res = await fetch(`${browserApi}/markets/${body.slug}/resolve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ outcome: body.outcome, accountIndex: body.accountIndex }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "resolve failed");
  return data;
}

/// In-flight redemptions for a wallet — slug → jobId. Used to restore the
/// portfolio's "Redeeming…" chips after a page revisit.
export async function getPendingRedeems(index: number): Promise<{ jobId: string; slug: string }[]> {
  try {
    const res = await fetch(`${browserApi}/wallet/${index}/redeems`, { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    return data.redeems ?? [];
  } catch {
    return [];
  }
}

/// What an external wallet's redeem needs about a market, through the browser proxy (lib/external-redeem.ts): the CTF
/// condition and the two position ids, to check there is something to redeem before sending.
export async function getMarketRedeemInfo(
  slug: string,
): Promise<{ conditionId: `0x${string}`; yesTokenId: bigint; noTokenId: bigint } | null> {
  try {
    const res = await fetch(`${browserApi}/markets/${encodeURIComponent(slug)}`, { cache: "no-store" });
    if (!res.ok) return null;
    const m = (await res.json()) as { conditionId?: string; yesTokenId?: string; noTokenId?: string };
    if (!m.conditionId || !/^0x[0-9a-fA-F]{64}$/.test(m.conditionId)) return null;
    if (!m.yesTokenId || !m.noTokenId || !/^\d+$/.test(m.yesTokenId) || !/^\d+$/.test(m.noTokenId)) return null;
    return { conditionId: m.conditionId as `0x${string}`, yesTokenId: BigInt(m.yesTokenId), noTokenId: BigInt(m.noTokenId) };
  } catch {
    return null;
  }
}

/// Report a redeem an external wallet already sent; the API verifies the receipt before recording it.
export async function postExternalRedeem(body: {
  slug: string;
  address: string;
  txHash: string;
}): Promise<{ slug: string; jusdReceived: number; txHash: string; recorded: boolean }> {
  const res = await fetch(`${browserApi}/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error ?? "redeem report failed"), { status: res.status });
  return data;
}

export async function postRedeem(body: {
  slug: string;
  accountIndex: number;
}): Promise<{ jobId: string; expectedJusd: number }> {
  const res = await fetch(`${browserApi}/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "redeem failed");
  return data;
}

export async function postGroupResolve(body: {
  groupSlug: string;
  winnerSlug: string;
  accountIndex: number;
}): Promise<{ jobId: string; winnerSlug: string; winnerLabel: string | null }> {
  const res = await fetch(`${browserApi}/market-groups/${body.groupSlug}/resolve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ winnerSlug: body.winnerSlug, accountIndex: body.accountIndex }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "resolve failed");
  return data;
}

// ── Orders from an external wallet (MetaMask phase 1) ───────────────────────

/// POST /orders' answer. Fills are instant in the DB book; matched pairs
/// settle on-chain behind `jobId`.
export type PlaceOrderResult = {
  orderId: string;
  status: string;
  side: "BUY" | "SELL";
  outcome: string;
  totalTokens: number;
  totalJusd: number;
  avgPrice: number | null;
  restingSize: number;
  jobId: string | null;
  settlement: "PENDING" | "NONE";
};

/// A limit order the wallet already signed. Only limit orders: the API
/// refuses an external market order, whose worst-case terms the wallet would
/// have to sign.
export async function postSignedOrder(body: {
  slug: string;
  outcome: "Yes" | "No";
  side: "BUY" | "SELL";
  amount: number;
  price: number;
  signedOrder: Record<string, string | number>;
  /// The EOA that controls the order (spec §2.6): required for type 3, where
  /// maker = signer = the smart account; optional for types 0 and 2, whose
  /// owner the API reads off the order.
  owner?: string;
}): Promise<PlaceOrderResult> {
  const res = await fetch(`${browserApi}/orders`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...body, type: "limit" }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error ?? `order failed (HTTP ${res.status})`);
  return data as PlaceOrderResult;
}

/// A resting order. Prisma decimals arrive as strings.
export type OpenOrder = {
  id: string;
  side: "BUY" | "SELL";
  price: string;
  size: string;
  sizeFilled: string;
  status: string;
  createdAt: string;
  market: { slug: string; title: string };
  outcome: { label: string };
  // Smart wallets (spec §2.6). Optional: an API from before WP9b doesn't send them.
  maker?: string;
  /// The EOA that controls the order and signs its cancel.
  owner?: string | null;
  /// The exchange the order was signed for: its cancel uses this domain.
  exchange?: string | null;
  signatureType?: number;
  cancelReason?: string | null;
  /// Signed for the exchange that isn't active: out of the book until it is.
  parked?: boolean;
};

async function getOpenOrders(qs: URLSearchParams): Promise<OpenOrder[]> {
  try {
    const res = await fetch(`${browserApi}/orders?${qs}`, { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    return data.orders ?? [];
  } catch {
    return [];
  }
}

/// Orders whose maker is `address` (a trading account: the wallet, its Safe or its smart account).
export async function getOpenOrdersByAddress(address: string, slug?: string): Promise<OpenOrder[]> {
  const qs = new URLSearchParams({ address });
  if (slug) qs.set("slug", slug);
  return getOpenOrders(qs);
}

/// Orders controlled by the EOA `owner`, across every trading account it signs for (`GET /orders?owner=`).
export async function getOpenOrdersByOwner(owner: string, slug?: string): Promise<OpenOrder[]> {
  const qs = new URLSearchParams({ owner });
  if (slug) qs.set("slug", slug);
  return getOpenOrders(qs);
}

/// What a cancel did, decided under the order's row lock (API order-cancel.ts).
/// `status` is CANCELLED on success; `sizeFilled` > 0 means part had filled
/// before the cancel took effect (its settlement may still be pending), and
/// `cancelledSize` is the remainder this cancel took off the book.
export type CancelResult = {
  orderId: string;
  status: string;
  size: number;
  sizeFilled: number;
  cancelledSize: number;
  /// Only on a FILLED refusal (409): that fill hadn't settled on chain yet.
  /// The API recorded the cancel; it applies if the settlement fails.
  settlementPending?: boolean;
};

/// Cancel by signature: the order's **owner** signs CancelOrder{orderId,
/// deadline} over the domain of the order's own exchange, and the body's
/// `address` is that owner (spec §2.6: `address` must equal `order.owner`).
/// For a plain or 7702 wallet the owner is the maker; for a Safe or a 4337
/// account it is the EOA behind it, never the account. Pass `{owner}` to say
/// so explicitly; `{address}` is the same field under its wire name.
/// A refusal (409: nothing left to cancel) throws with `orderStatus` set to
/// the status that refused it, e.g. FILLED when a fill won the race, and
/// `settlementPending` when that fill is still settling.
export async function cancelOrderSigned(
  orderId: string,
  body:
    | { address: string; signature: string; deadline: string }
    | { owner: string; signature: string; deadline: string },
): Promise<CancelResult> {
  const address = "owner" in body ? body.owner : body.address;
  const res = await fetch(`${browserApi}/orders/${encodeURIComponent(orderId)}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ address, signature: body.signature, deadline: body.deadline }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw Object.assign(new Error(data?.error ?? `cancel failed (HTTP ${res.status})`), {
      orderStatus: typeof data?.status === "string" ? (data.status as string) : undefined,
      settlementPending: data?.settlementPending === true,
    });
  }
  return data as CancelResult;
}

/// Order-book depth for one outcome (browser-side, polled by BookPanel).
export async function getBookSnapshot(slug: string, outcome: string): Promise<BookSnapshot | null> {
  try {
    const res = await fetch(
      `${browserApi}/markets/${slug}/book?outcome=${encodeURIComponent(outcome)}`,
      { cache: "no-store" },
    );
    if (!res.ok) return null;
    return (await res.json()) as BookSnapshot;
  } catch {
    return null;
  }
}

export type OracleType = "OPERATOR" | "UMA";

export type CreateGroupBody = {
  title: string;
  category: string;
  description?: string;
  imageUrl?: string;
  outcomes: { label: string }[];
  liquidityPerOutcome: number;
  closesAt: string;
  creatorIndex: number;
  /// Permanent once created — the resolver's address is part of the market's
  /// on-chain identity, so there is no later setting to change.
  oracleType?: OracleType;
  /// Required when oracleType is "UMA".
  resolutionCriteria?: string;
};

export async function postCreateGroup(
  body: CreateGroupBody,
): Promise<{ jobId: string; kind: "group" | "binary"; slug: string }> {
  const res = await fetch(`${browserApi}/market-groups`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "creation failed");
  return data;
}

/// What this environment supports. The create page asks before offering the
/// UMA oracle — the adapter is deployed per environment (runbook 2b), so on
/// anvil the option must not appear at all rather than be offered and refused.
export type ApiConfig = {
  chainId: number;
  /// The CTFExchange — the EIP-712 `verifyingContract` an external wallet
  /// signs orders and cancels against, and the spender it approves.
  exchange?: string | null;
  /// The conditional-tokens contract an external wallet approves for transfers.
  ctf?: string | null;
  /// For `wallet_addEthereumChain` on a chain the wallet doesn't know. Served
  /// since spec step 14; public values only (the API's wallet-chain.ts).
  chainName?: string | null;
  rpcUrl?: string | null;
  nativeSymbol?: string | null;
  tradingEnabled: boolean;
  umaAvailable: boolean;
  umaAdapter: string | null;
  /// True when the oracle is the demo mock — dispute/vote controls exist only then.
  umaOracleMock?: boolean;
  /// Demo wallets that hold UMA test tokens (#11-20). Empty off the local chain.
  umaVoters?: number[];
  /// The JUSD the faucet mints. Re-deployed on every local reset, so it is
  /// read here rather than written down anywhere (2026-08-27, jay) — the faucet
  /// panel shows it so a wallet can be pointed at the right token.
  jusd?: string | null;

  // ── Smart wallets (spec dec-02 §2.6) ──
  // Every field is optional: an API from before WP9b sends none of them, and
  // the web must then behave exactly as it did (plain wallets only). Read them
  // through lib/trading-account.ts (`smartWalletConfig`), which treats a
  // missing field as null / false.
  /// Which exchange is active. `exchange` above is always the active one.
  activeExchange?: "legacy" | "erc1271" | null;
  exchanges?: { legacy: string; erc1271: string | null } | null;
  /// The Safe factory set on the exchanges; null while Safe trading is off.
  safeFactory?: string | null;
  smartAccount?: {
    delegator: string;
    delegationManager: string;
    entryPoint: string;
    hybridImpl: string;
    simpleFactory: string;
    enforcers: Record<string, string>;
  } | null;
  /// ERC-4337: the bundler and paymaster, reached only through the API proxy.
  aa?: {
    mode: "bundler" | "self-relay";
    bundlerPath: string;
    paymasterPath: string;
    paymaster: string | null;
  } | null;
  relayer?: { address: string; enabled: boolean; dailyBudgetLeftWei: string } | null;
  /// The Verex wallet (a browser-held key) is offered only when this is true.
  localWalletAllowed?: boolean;
  /// The API's check that this chain's contracts have code (spec dec-02 §9,
  /// P3-API). `ok: false` turns `tradingEnabled` off and names what is
  /// missing. Absent from an API from before P3 and null when the check
  /// didn't run: read it through lib/preflight.ts (`tradingPause`). `error` is
  /// set when the node didn't answer for some of `missing`: those couldn't be
  /// checked, which is not the same as gone.
  preflight?: { ok: boolean; missing: { name: string; address: string }[]; error?: string } | null;
};

export async function getConfig(): Promise<ApiConfig> {
  try {
    const res = await fetch(`${browserApi}/config`, { cache: "no-store" });
    if (!res.ok) throw new Error("config unavailable");
    return await res.json();
  } catch {
    // An unreachable API is not a reason to offer an oracle we can't verify.
    return {
      chainId: 0,
      exchange: null,
      ctf: null,
      tradingEnabled: false,
      umaAvailable: false,
      umaAdapter: null,
      umaOracleMock: false,
      umaVoters: [],
      jusd: null,
      activeExchange: null,
      exchanges: null,
      safeFactory: null,
      smartAccount: null,
      aa: null,
      relayer: null,
      localWalletAllowed: false,
      preflight: null,
    };
  }
}

// ── Relayer (smart wallets, spec §2.6) ──────────────────────────────────────
// Every relay route answers {jobId}; the caller polls GET /jobs/:id until the
// job is CONFIRMED ({result:{txHash}}) or FAILED. Bigints travel as decimal
// strings. Refusals: 400 rejected, 429 rate limit, 503 budget used up or
// relayer off.

export type RelayErrorKind = "rejected" | "rateLimited" | "budgetExhausted" | "disabled" | "failed" | "timeout";

/// A relay request that didn't go through. `kind` picks the message:
/// `relayErrorKey(kind)`; `relay.rejected` and `relay.failed` take `{reason}`
/// (= `message`).
export class RelayError extends Error {
  constructor(
    public readonly kind: RelayErrorKind,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "RelayError";
  }
}

export function relayErrorKey(
  kind: RelayErrorKind,
): "relay.rejected" | "relay.rateLimited" | "relay.budgetExhausted" | "relay.disabled" | "relay.failed" | "relay.timeout" {
  return `relay.${kind}` as const;
}

/// JSON with every bigint as a decimal string (SafeTx fields, wei amounts).
export function toWireJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v));
}

/// 400 / 429 / 503 → the RelayError kind. A 503 is "budget used up" or
/// "relayer off"; the API may say which in `code`, else the message decides.
/// Any other 5xx (a crashed relay route, the /backend proxy unable to reach
/// the API) is the server failing, not a refusal of the request: `failed`.
export function relayErrorKind(status: number, body: { error?: unknown; code?: unknown } | null): RelayErrorKind {
  if (status >= 500 && status !== 503) return "failed";
  const code = typeof body?.code === "string" ? body.code : "";
  if (code === "rejected" || code === "rateLimited" || code === "budgetExhausted" || code === "disabled") return code;
  if (status === 429) return "rateLimited";
  if (status === 503) return /budget/i.test(String(body?.error ?? "")) ? "budgetExhausted" : "disabled";
  return "rejected";
}

async function postRelay(path: string, body: unknown): Promise<{ jobId: string }> {
  const res = await fetch(`${browserApi}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: toWireJson(body),
  });
  const data = (await res.json().catch(() => null)) as { jobId?: unknown; error?: unknown; code?: unknown } | null;
  if (!res.ok) {
    const message = typeof data?.error === "string" ? data.error : `relay failed (HTTP ${res.status})`;
    throw new RelayError(relayErrorKind(res.status, data), message, res.status);
  }
  if (typeof data?.jobId !== "string") throw new RelayError("failed", "the relayer answered without a job id", res.status);
  return { jobId: data.jobId };
}

/// Design A, Verex wallet: the 7702 authorization (absent once U is already
/// delegated to the expected DeleGator) and the two signed approval
/// delegations (`jusdApprove`, `ctfApprove`). Delegation salts stay hex
/// strings ("0x00"), as the sdk builds them.
export const relay7702Setup = (body: { user: string; authorization?: unknown; delegations: unknown[] }) =>
  postRelay("/relayer/7702/setup", body);

/// Design A, Verex wallet: redeem `slug` through the stored, signed redeem delegation.
export const relay7702Redeem = (body: { user: string; delegation: unknown; slug: string }) =>
  postRelay("/relayer/7702/redeem", body);

/// Design B: create the owner's Safe from its CreateProxy signature.
export const relaySafeCreate = (body: { owner: string; signature: string }) => postRelay("/relayer/safe/create", body);

/// Design B: execute a SafeTx the owner signed. `tx` may carry bigints; they go as decimal strings.
export const relaySafeExec = (body: {
  safe: string;
  tx: unknown;
  signature: string;
  purpose: "redeem" | "withdraw" | "cancel" | "approve";
  slug?: string;
}) => postRelay("/relayer/safe/exec", body);

export type RelayerStatus = {
  enabled: boolean;
  address?: string | null;
  dailyBudgetLeftWei?: string | null;
} & Record<string, unknown>;

export async function getRelayerStatus(): Promise<RelayerStatus | null> {
  try {
    const res = await fetch(`${browserApi}/relayer/status`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as RelayerStatus;
  } catch {
    return null;
  }
}

/// Poll GET /jobs/:id until the job settles. Resolves with the job's txHash
/// (null if the job recorded none) and its full result; throws a RelayError
/// `failed` (FAILED, with the job's error) or `timeout`. A transient fetch
/// failure keeps polling.
export async function waitForJob(
  jobId: string,
  opts: { timeoutMs?: number; intervalMs?: number; onStatus?: (job: JobInfo) => void } = {},
): Promise<{ txHash: string | null; result: JobInfo["result"] }> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const intervalMs = opts.intervalMs ?? 1_000;
  const until = Date.now() + timeoutMs;
  for (;;) {
    const job = await getJob(jobId);
    if (job) {
      opts.onStatus?.(job);
      if (job.status === "CONFIRMED") {
        const txHash = typeof job.result?.txHash === "string" ? job.result.txHash : null;
        return { txHash, result: job.result };
      }
      if (job.status === "FAILED") {
        throw new RelayError("failed", typeof job.result?.error === "string" ? job.result.error : "the job failed");
      }
    }
    if (Date.now() >= until) throw new RelayError("timeout", `job ${jobId} not settled after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/// In-flight redeems for a trading account by address (`GET /redeems/pending`): slug → jobId, like the
/// demo-wallet form `getPendingRedeems(index)`.
export async function getPendingRedeemsByAddress(address: string): Promise<{ jobId: string; slug: string }[]> {
  try {
    const res = await fetch(`${browserApi}/redeems/pending?${new URLSearchParams({ address })}`, { cache: "no-store" });
    if (!res.ok) return [];
    const data = await res.json();
    return data.redeems ?? [];
  } catch {
    return [];
  }
}

// ── UMA oracle lifecycle (market page's oracle panel) ──────────────────────

export type UmaAnswer = "Yes" | "No" | "Unresolvable";
export type UmaRequestState =
  | "Invalid"
  | "Requested"
  | "Proposed"
  | "Expired"
  | "Disputed"
  | "Resolved"
  | "Settled";

export type UmaLifecycle = {
  slug: string;
  oracle: {
    address: string | null;
    mock: boolean;
    state: UmaRequestState;
    proposer: string | null;
    proposerIndex: number | null;
    disputer: string | null;
    disputerIndex: number | null;
    proposedAnswer: UmaAnswer | null;
    verdict: UmaAnswer | null;
    bond: number;
    bondCurrency: string;
    expirationTime: number; // unix seconds; 0 until proposed
    settled: boolean;
    ballots: { voter: string; voterIndex: number | null; answer: UmaAnswer | null }[];
    /// The UMA voters, listed only while a dispute is open. `uma` is null when the token isn't on this chain.
    voters?: { index: number; address: string; uma: number | null }[];
  };
};

export async function getUmaLifecycle(slug: string): Promise<UmaLifecycle> {
  const res = await fetch(`${browserApi}/markets/${slug}/uma`, { cache: "no-store" });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "uma state failed");
  return data;
}

async function postUma(slug: string, action: string, body?: object) {
  const res = await fetch(`${browserApi}/markets/${slug}/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? `${action} failed`);
  return data;
}

// Every oracle write names the wallet acting — propose, dispute and vote are
// separate parties in UMA's design, so the panel acts as the selected wallet.
export const postUmaPropose = (slug: string, answer: UmaAnswer, accountIndex: number) =>
  postUma(slug, "uma-propose", { answer, accountIndex });
export const postUmaDispute = (slug: string, accountIndex: number) => postUma(slug, "uma-dispute", { accountIndex });
export const postUmaVote = (slug: string, accountIndex: number, answer: UmaAnswer) =>
  postUma(slug, "uma-vote", { accountIndex, answer });
export const postUmaFinalize = (slug: string, accountIndex: number) =>
  postUma(slug, "uma-finalize", { accountIndex });
export const postUmaResolve = (slug: string) => postUma(slug, "uma-resolve");

export type JobInfo = {
  id: string;
  type: string;
  status: "PENDING" | "RUNNING" | "CONFIRMED" | "FAILED";
  result?: { progress?: { done: number; total: number; stage: string }; error?: string } & Record<string, unknown>;
};

export async function getJob(jobId: string): Promise<JobInfo | null> {
  try {
    const res = await fetch(`${browserApi}/jobs/${jobId}`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as JobInfo;
  } catch {
    return null;
  }
}

/// Faucet target: a demo wallet verex holds the key for, or any address at all
/// (the J2 agent EOA, an external maker) — the API takes both.
export type FaucetTarget = { accountIndex: number } | { address: string };

export type FaucetResult = { address: string; jusd: number } | { error: string };

/// Returns the server's message on failure instead of null. The faucet is the
/// one button whose failures are always environmental — wrong operator key, no
/// gas, no chain — and a silent no-op turns a one-line diagnosis into an
/// afternoon (2026-08-27).
export async function postFaucet(target: FaucetTarget): Promise<FaucetResult> {
  try {
    const res = await fetch(`${browserApi}/faucet`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(target),
    });
    const body = (await res.json().catch(() => null)) as
      | { address?: string; jusd?: number; error?: string }
      | null;
    if (!res.ok) return { error: body?.error ?? `faucet failed (HTTP ${res.status})` };
    return { address: body?.address ?? "", jusd: Number(body?.jusd ?? 0) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "faucet is unreachable" };
  }
}

// ── Funding (Stripe test mode → a jUSD mint) ───────────────────────────────
// A card payment mints jUSD to the payer's wallet — the UI
// says so on every surface that shows it.

export type FundingBalance = {
  userId: string;
  currency: string;
  /// The wallet's on-chain jUSD — the only balance there is.
  amount: number;
  /// Paid for but not yet minted. Non-zero means a mint is outstanding.
  pending: number;
  /// False = this wallet has never paid through Stripe.
  funded: boolean;
};

/// One Stripe payment and the mint that settled it. `txHash: null` with a
/// `settledAt` means the mint is in flight; both null means it is queued.
export type LedgerRow = {
  id: string;
  amount: number;
  sessionId: string;
  txHash: string | null;
  settledAt: string | null;
  createdAt: string;
};

export async function getFundingBalance(index: number): Promise<FundingBalance | null> {
  try {
    const res = await fetch(`${browserApi}/funding/balance/${index}`, { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as FundingBalance;
  } catch {
    return null;
  }
}

export async function getFundingLedger(index: number): Promise<LedgerRow[]> {
  try {
    const res = await fetch(`${browserApi}/funding/ledger/${index}`, { cache: "no-store" });
    if (!res.ok) return [];
    const data = (await res.json()) as { entries: LedgerRow[] };
    return data.entries ?? [];
  } catch {
    return [];
  }
}

/// Create a Stripe Checkout Session (test mode) — the caller redirects the
/// browser to the returned URL. The balance is credited by the webhook, not
/// by anything the browser does.
export async function postFundingCheckout(body: {
  accountIndex: number;
  amount: number;
}): Promise<{ url: string }> {
  const res = await fetch(`${browserApi}/funding/checkout`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "checkout failed");
  return data as { url: string };
}

// ── /admin/mm (operator-only) ──────────────────────────────────────────────

export type MmMarketStatus = {
  slug: string;
  title: string;
  groupSlug: string | null;
  groupLabel: string | null;
  b: number;
  mmPaused: boolean;
  quoting: boolean;
  centerYes: number;
  inventory: { yes: number; no: number };
  netSold: { yes: number; no: number };
  quotes: { bid: number | null; ask: number | null };
  maxLossCapUsd: number;
  worstLossUsd: number;
  headroomUsd: number;
  pnlUsd: number;
};

export type MmStatus = {
  config: { paused: boolean; spreadBps: number; maxSpreadBps: number };
  global: { operator: string; treasuryUsd: number; committedUsd: number; pnlUsd: number };
  markets: MmMarketStatus[];
};

export async function getMmStatus(accountIndex: number): Promise<MmStatus | null> {
  try {
    const res = await fetch(`${browserApi}/admin/mm?accountIndex=${accountIndex}`, {
      cache: "no-store",
    });
    if (!res.ok) return null;
    return (await res.json()) as MmStatus;
  } catch {
    return null;
  }
}

export type MmConfigAction =
  | { action: "pause" }
  | { action: "resume" }
  | { action: "market-pause"; slug: string }
  | { action: "market-resume"; slug: string }
  | { action: "spread"; spreadBps: number };

/// Apply one MM config write (operator #0 only). Returns the fresh status so
/// the page repaints from what the server actually did.
export async function postMmConfig(body: MmConfigAction & { accountIndex: number }): Promise<MmStatus> {
  const res = await fetch(`${browserApi}/admin/mm/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error ?? "config write failed");
  return data as MmStatus;
}

export const pct = (price: string | number) => Math.round(Number(price) * 100);
export const usd = (v: string | number) =>
  `$${Number(v).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
export const cents = (price: string | number) => `${Math.round(Number(price) * 100)}¢`;

// Free, seeded per market so the same market always gets the same photo — no API key,
// no storage/upload flow needed.
export const marketThumbnail = (slug: string) => `https://picsum.photos/seed/${slug}/96/96`;
