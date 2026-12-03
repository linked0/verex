// verex — design A end to end: a Verex wallet (a fresh browser-style key with 0 ETH) set up as
// an EIP-7702 account through the relayer, trading, cancelling and redeeming on the local
// Sepolia fork (dec-02-smart-wallets-spec.md §3 WP11 "e2e-7702.ts"; run by WP14, step 3, with
// activeExchange = legacy, and again for B in the four-maker test).
//
//   tsx scripts/e2e-7702.ts [--api http://127.0.0.1:4000] [--rpc http://127.0.0.1:8545] [--market e2e-sw-…]
//
// The spec's eight steps:
//   1. a fresh key U with 0 ETH gets jUSD;
//   2. relayer setup: POST /relayer/7702/setup with U's 7702 authorization and the two pinned
//      delegations (jusdApprove, ctfApprove) for the ACTIVE exchange read from /config;
//   3. U's code is 0xef0100‖0x63c0…, and both approvals for the active exchange are set
//      (the setup tx is type 4, sent by the relayer);
//   4. a type-0 limit BUY signed by U fills against the MM and settles on-chain;
//   5. a resting order is cancelled with U's signature;
//   6. the e2e market is resolved through the local operator route, then redeemed through the
//      relayer: PayoutRedemption.redeemer == U, and the REDEEM history row is U's;
//   7. U's ETH balance is 0 at every checkpoint;
//   8. a non-template delegation (a tampered spender) is refused with 400, and a raw
//      redeemDelegations eth_call with a non-template execution reverts with
//      ExactCalldataEnforcer:invalid-calldata.
// Plus §5 P2 "the rate limit returns 429" (step 9, added by WP14; `--rate-only` runs just it,
// with no market): a fresh owner W's one signed CreateProxy is POSTed RATE_BURST times at once.
// relayPrecheck counts W's queued, unsent RELAY jobs as spends, so W's per-owner window fills
// and the relay routes answer 429 — probed through /relayer/7702/setup, whose precheck runs
// before any body check. Only ONE relayer transaction results (the first createProxy); the
// duplicate jobs fail at run time ("already exists") before sending, so the burst does not
// burn the relayer's budget.
//
// What it sends, and what it makes the API send:
//   - the T16 fork guard runs first (loopback URL, chain 0xaa36a7, anvil/*), and /config must
//     say the API is on the same loopback fork;
//   - anvil_setBalance(F, 1 ETH) on a fresh funder key F, then F sends jUSD.mint(U, 100e6)
//     (jUSD's mint is open on the fork). This replaces POST /faucet, which would make the API
//     sign a mint with VEREX_OPERATOR_KEY. U itself never sends anything;
//   - through the API: CREATE_GROUP for one `e2e-sw-7702-…` market (none when an OPEN one
//     from an earlier, unfinished run can be reused — createE2eMarket's `reuse` — or when
//     --market names an OPEN e2e one), the fill's matchOrders, and the market's resolution.
//     Those three are signed by the API with its operator key on the fork (pre-existing, spec
//     §8b item 27 / §8c item 4): WP14 runs this deliberately. The relayer's two transactions (setup, redeem)
//     are signed with VEREX_RELAYER_KEY inside the API. This script reads no key from any file.
//
// It imports nothing from src/ (spec §8 item 7). Only `e2e-sw-` markets are created, traded,
// resolved or redeemed (§8 item 8).
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  maxUint256,
  parseAbi,
  parseEther,
  parseEventLogs,
  parseUnits,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type PrivateKeyAccount,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  DELEGATION_MANAGER,
  DELEGATOR_7702,
  Side,
  SignatureType,
  buildTemplate,
  createProxyTypedData,
  delegationTypedData,
  designatorFor,
  encodeRedeemDelegations,
  exactCalldataCaveat,
  exchange as exchangeReads,
  limitAmountsE6,
  signCancelOrder,
  signOrder,
  type Delegation,
  type DelegationTemplateKind,
  type DelegationTemplateParams,
  type Order,
  type SignedDelegation,
} from "@verex/sdk";
import { assertLocalFork, DEFAULT_FORK_RPC, FORK_CHAIN_ID, forkRpc, isLoopbackForkUrl } from "./lib/fork-guard";
import { assertE2eSlug, createE2eMarket, DEFAULT_API, resolveE2eMarket, waitForJob, type E2eMarketMember } from "./lib/e2e-market";

const JUSD_FUNDING = 100_000_000n; // 100 jUSD (6 decimals)
const BUY_SHARES = 5;
const REST_PRICE = 0.02; // far below the MM's bids: rests, then gets cancelled
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

const ERC = parseAbi([
  "function mint(address to, uint256 amount)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const CTF_ABI = parseAbi([
  "function isApprovedForAll(address account, address operator) view returns (bool)",
  "function balanceOf(address account, uint256 id) view returns (uint256)",
  "function payoutDenominator(bytes32 conditionId) view returns (uint256)",
  "event PayoutRedemption(address indexed redeemer, address indexed collateralToken, bytes32 indexed parentCollectionId, bytes32 conditionId, uint256[] indexSets, uint256 payout)",
]);

// ── Output ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
function check(ok: boolean, label: string, detail?: unknown) {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "  ✓" : "  ✗"} ${label}${!ok && detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  return ok;
}
/// A check the later steps depend on: stop the run when it fails.
function must(ok: boolean, label: string, detail?: unknown) {
  if (!check(ok, label, detail)) throw new Error(`stopping: ${label}`);
}
const step = (n: string, title: string) => console.log(`\n${n}. ${title}`);

// ── HTTP ────────────────────────────────────────────────────────────────────

async function api(base: string, path: string, init?: { method: string; body?: unknown }): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method: init?.method ?? "GET",
    headers: init?.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : undefined,
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 300) };
  }
  return { status: res.status, body };
}

function parseArgs(argv: string[]): { api: string; rpc: string; market?: string; rateOnly: boolean } {
  const out: { api: string; rpc: string; market?: string; rateOnly: boolean } = { api: DEFAULT_API, rpc: DEFAULT_FORK_RPC, rateOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === "--rate-only") {
      out.rateOnly = true;
      continue;
    }
    if (flag === "--api" && value) out.api = value;
    else if (flag === "--rpc" && value) out.rpc = value;
    else if (flag === "--market" && value) out.market = value;
    else throw new Error(`unknown argument ${flag} (usage: --api URL --rpc URL --market e2e-sw-… --rate-only)`);
    i++;
  }
  return out;
}

const same = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && isAddress(a, { strict: false }) && isAddress(b, { strict: false }) && a.toLowerCase() === b.toLowerCase();

// ── Signing helpers (U's key, in memory only) ───────────────────────────────

async function signTemplate(u: PrivateKeyAccount, kind: DelegationTemplateKind, params: DelegationTemplateParams): Promise<SignedDelegation> {
  const d = buildTemplate(kind, params);
  return { ...d, signature: await u.signTypedData(delegationTypedData(d, FORK_CHAIN_ID)) };
}

function randomSalt(): bigint {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
}

/// A type-0 limit order (maker = signer = U), the way the web builds it (lib/wallet-signing.ts).
async function signedLimitOrder(args: {
  u: PrivateKeyAccount;
  exchange: Address;
  tokenId: bigint;
  side: "BUY" | "SELL";
  shares: number;
  price: number;
  nonce: bigint;
}): Promise<Order> {
  const sizeE6 = parseUnits(args.shares.toFixed(6), 6);
  const { makerAmount, takerAmount } = limitAmountsE6(args.side, sizeE6, args.price);
  const unsigned: Order = {
    salt: randomSalt(),
    maker: args.u.address,
    signer: args.u.address,
    taker: zeroAddress,
    tokenId: args.tokenId,
    makerAmount,
    takerAmount,
    expiration: 0n,
    nonce: args.nonce,
    feeRateBps: 0n,
    side: args.side === "BUY" ? Side.BUY : Side.SELL,
    signatureType: SignatureType.EOA,
    signature: "0x",
  };
  return signOrder(unsigned, { chainId: FORK_CHAIN_ID, verifyingContract: args.exchange }, args.u);
}

const orderToWire = (o: Order) => ({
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
});

// ── Step 9: the per-owner rate limit (§5 P2) ────────────────────────────────

const RATE_BURST = 10;

async function jobOutcome(base: string, jobId: string): Promise<{ status: string; txHash: string | null; error: string }> {
  for (let i = 0; i < 120; i++) {
    const { status, body } = await api(base, `/jobs/${encodeURIComponent(jobId)}`);
    if (status === 200 && (body?.status === "CONFIRMED" || body?.status === "FAILED")) {
      const tx = body.result?.txHash;
      return { status: body.status, txHash: typeof tx === "string" ? tx : null, error: String(body.result?.error ?? "") };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return { status: "TIMEOUT", txHash: null, error: "" };
}

/// A fresh owner W signs one CreateProxy; the same request goes out RATE_BURST times at once,
/// and /relayer/7702/setup naming W is probed until it answers 429. See the file header.
async function rateLimitStep(base: string, pc: ReturnType<typeof createPublicClient>, config: any, relayer: Address) {
  step("9", "P2: the relayer's per-owner rate limit answers 429 (one relayer tx, no budget burn)");
  if (!config.safeFactory) return void check(false, "/config.safeFactory is set (the burst uses Safe creates)", config.safeFactory);
  const factory = getAddress(config.safeFactory);
  const W = privateKeyToAccount(generatePrivateKey());
  const [code, eth, n] = await Promise.all([pc.getCode({ address: W.address }), pc.getBalance({ address: W.address }), pc.getTransactionCount({ address: W.address })]);
  must((!code || code === "0x") && eth === 0n && n === 0, `W ${W.address} is fresh (no code, 0 ETH, nonce 0)`);
  const status0 = await api(base, "/relayer/status");
  const spentBefore = BigInt(status0.body?.spent24hWei ?? 0);
  const signature = await W.signTypedData(createProxyTypedData({ factory, chainId: FORK_CHAIN_ID }));
  const create = () => api(base, "/relayer/safe/create", { method: "POST", body: { owner: W.address, signature } });
  const burst = await Promise.all(Array.from({ length: RATE_BURST }, create));
  const probes: number[] = [];
  let probe429: { status: number; body: any } | null = null;
  for (let i = 0; i < 100 && !probe429; i++) {
    const r = await api(base, "/relayer/7702/setup", { method: "POST", body: { user: W.address } });
    probes.push(r.status);
    if (r.status === 429) probe429 = r;
    else if (r.status !== 400) break;
    else await new Promise((res) => setTimeout(res, 10));
  }
  const queued = burst.filter((r) => r.status === 200 && typeof r.body?.jobId === "string").map((r) => r.body.jobId as string);
  const burst429 = burst.filter((r) => r.status === 429);
  console.log(`  burst of ${RATE_BURST}: ${queued.length} queued, ${burst429.length}×429, ${burst.length - queued.length - burst429.length} other; 7702 probes: ${probes.join(",")}`);
  const any429 = probe429 ?? burst429[0] ?? null;
  check(
    !!any429 && any429.body?.code === "rateLimited" && /rate limit/.test(String(any429.body?.error)),
    "a relay route answers 429 {code:'rateLimited'} once W's minute is full",
    { burst: burst.map((r) => r.status), probes },
  );
  check(!!probe429, "POST /relayer/7702/setup naming W answers 429 (precheck before any body check)", probes);
  if (probe429) console.log(`    429: ${probe429.body?.error}`);
  const outcomes = await Promise.all(queued.map((id) => jobOutcome(base, id)));
  const sent = outcomes.filter((o) => o.txHash);
  check(
    sent.length === 1 && sent[0]!.status === "CONFIRMED",
    "exactly one createProxy was broadcast; the duplicate jobs failed before sending",
    outcomes.map((o) => `${o.status}${o.txHash ? ` ${o.txHash}` : ""}${o.error ? ` (${o.error.slice(0, 80)})` : ""}`),
  );
  if (sent[0]?.txHash) {
    const tx = await pc.getTransaction({ hash: sent[0].txHash as Hex });
    check(same(tx.from, relayer) && same(tx.to, factory), `that tx (${sent[0].txHash}) is the relayer's createProxy`, { from: tx.from, to: tx.to });
  }
  const status1 = await api(base, "/relayer/status");
  const spentAfter = BigInt(status1.body?.spent24hWei ?? 0);
  console.log(`  relayer spent24hWei ${spentBefore} → ${spentAfter} (+${spentAfter - spentBefore} wei)`);
  check((await pc.getBalance({ address: W.address })) === 0n, "W still holds 0 ETH");
}

// ── The run ─────────────────────────────────────────────────────────────────

async function existingMarket(base: string, slug: string): Promise<E2eMarketMember> {
  assertE2eSlug(slug, "--market");
  const { status, body } = await api(base, `/markets/${encodeURIComponent(slug)}`);
  if (status !== 200) throw new Error(`GET /markets/${slug} answered ${status}`);
  if (body.status !== "OPEN") throw new Error(`--market ${slug} is ${body.status}; step 6 resolves it, so it must be OPEN`);
  return {
    slug: body.slug,
    label: body.groupLabel ?? "Yes/No",
    questionId: body.questionId,
    conditionId: body.conditionId,
    yesTokenId: BigInt(body.yesTokenId),
    noTokenId: BigInt(body.noTokenId),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = args.api;

  // T16 before anything is sent, and the API must be on the same loopback fork.
  const fork = await assertLocalFork(args.rpc);
  console.log(`fork guard ok: ${fork.rpcUrl} ${fork.chainIdHex} ${fork.clientVersion}`);
  const { status: cfgStatus, body: config } = await api(base, "/config");
  if (cfgStatus !== 200 || !config) throw new Error(`GET /config answered ${cfgStatus}`);
  if (config.chainId !== FORK_CHAIN_ID || typeof config.rpcUrl !== "string" || !isLoopbackForkUrl(config.rpcUrl)) {
    throw new Error("the API is not on the local Sepolia fork (/config chainId or rpcUrl) — refusing");
  }
  if (!config.relayer?.address || config.relayer.enabled !== true) {
    throw new Error("the relayer is off (/config.relayer) — set VEREX_RELAYER_KEY and fund it (pnpm fund:local)");
  }
  if (config.smartAccount?.delegator && !same(config.smartAccount.delegator, DELEGATOR_7702)) {
    throw new Error(`/config.smartAccount.delegator ${config.smartAccount.delegator} is not ${DELEGATOR_7702}`);
  }
  const exchange = getAddress(config.exchange);
  const jusd = getAddress(config.jusd);
  const ctf = getAddress(config.ctf);
  const relayer = getAddress(config.relayer.address);
  console.log(`active exchange: ${config.activeExchange ?? "legacy"} ${exchange}; relayer ${relayer}`);

  const pc = createPublicClient({ chain: sepolia, transport: http(args.rpc) });
  if (args.rateOnly) return rateLimitStep(base, pc, config, relayer);
  const ethChecks: { at: string; wei: bigint }[] = [];
  const zeroEth = async (at: string) => {
    const wei = await pc.getBalance({ address: U.address });
    ethChecks.push({ at, wei });
    check(wei === 0n, `U holds 0 ETH ${at}`, `${wei} wei`);
  };

  // 1. ───────────────────────────────────────────────────────────────────────
  step("1", "a fresh key U with 0 ETH gets jUSD");
  const U = privateKeyToAccount(generatePrivateKey());
  const F = privateKeyToAccount(generatePrivateKey());
  for (const [who, a] of [["U", U.address], ["funder F", F.address]] as const) {
    const [code, eth, nonce] = await Promise.all([pc.getCode({ address: a }), pc.getBalance({ address: a }), pc.getTransactionCount({ address: a })]);
    must((!code || code === "0x") && eth === 0n && nonce === 0, `${who} ${a} is fresh (no code, 0 ETH, nonce 0)`);
  }
  await forkRpc(args.rpc, "anvil_setBalance", [F.address, toHex(parseEther("1"))]);
  const funder = createWalletClient({ account: F, chain: sepolia, transport: http(args.rpc) });
  const { request: mintReq } = await pc.simulateContract({ address: jusd, abi: ERC, functionName: "mint", args: [U.address, JUSD_FUNDING], account: F });
  const mintHash = await funder.writeContract(mintReq);
  must((await pc.waitForTransactionReceipt({ hash: mintHash })).status === "success", `F minted 100 jUSD to U (${mintHash})`);
  must((await pc.readContract({ address: jusd, abi: ERC, functionName: "balanceOf", args: [U.address] })) === JUSD_FUNDING, "U holds 100 jUSD");
  await zeroEth("after funding");

  const market: E2eMarketMember = args.market
    ? await existingMarket(base, args.market)
    : (await createE2eMarket({ tag: "7702", reuse: true, api: base, rpc: args.rpc })).members[0]!;
  assertE2eSlug(market.slug, "market");
  console.log(`  market ${market.slug} (condition ${market.conditionId})`);

  // 2. ───────────────────────────────────────────────────────────────────────
  step("2", "relayer setup (7702 authorization + the two pinned delegations)");
  const params: DelegationTemplateParams = { delegator: U.address, delegate: relayer, jusd, ctf, exchange };
  const nonce = await pc.getTransactionCount({ address: U.address, blockTag: "pending" });
  const auth = await U.signAuthorization({ contractAddress: DELEGATOR_7702, chainId: FORK_CHAIN_ID, nonce });
  const dJusd = await signTemplate(U, "jusdApprove", params);
  const dCtf = await signTemplate(U, "ctfApprove", params);
  const setup = await api(base, "/relayer/7702/setup", {
    method: "POST",
    body: {
      user: U.address,
      authorization: { address: auth.address, chainId: auth.chainId, nonce: auth.nonce, r: auth.r, s: auth.s, yParity: auth.yParity },
      delegations: [dJusd, dCtf],
    },
  });
  must(setup.status === 200 && typeof setup.body?.jobId === "string", "POST /relayer/7702/setup answers {jobId}", setup);
  const setupJob = await waitForJob(setup.body.jobId, { api: base });
  const setupHash = setupJob.result?.txHash as Hex;
  must(typeof setupHash === "string" && TX_HASH_RE.test(setupHash), `setup job CONFIRMED with a txHash (${setupHash})`, setupJob.result);
  const setupTx = await pc.getTransaction({ hash: setupHash });
  check(setupTx.type === "eip7702", "the setup transaction is type 4 (eip7702)", setupTx.type);
  check(same(setupTx.from, relayer), "the setup transaction is sent by the relayer", setupTx.from);
  check(same(setupTx.to, DELEGATION_MANAGER), "the setup transaction goes to the DelegationManager", setupTx.to);
  await zeroEth("after setup");

  // 3. ───────────────────────────────────────────────────────────────────────
  step("3", "U is Verex's 7702 account, approved for the active exchange");
  const code = await pc.getCode({ address: U.address });
  must(code?.toLowerCase() === designatorFor(DELEGATOR_7702), `U's code is 0xef0100‖${DELEGATOR_7702}`, code);
  check((await pc.readContract({ address: jusd, abi: ERC, functionName: "allowance", args: [U.address, exchange] })) === maxUint256, "jUSD allowance(U → exchange) is max");
  check(await pc.readContract({ address: ctf, abi: CTF_ABI, functionName: "isApprovedForAll", args: [U.address, exchange] }), "CTF isApprovedForAll(U, exchange)");

  // 4. ───────────────────────────────────────────────────────────────────────
  step("4", "a type-0 BUY fills against the MM");
  const book = await api(base, `/markets/${encodeURIComponent(market.slug)}/book?outcome=Yes`);
  const bestAsk = Number(book.body?.asks?.[0]?.price);
  must(book.status === 200 && Number.isFinite(bestAsk) && bestAsk > 0, "the e2e market has a Yes ask", book.body);
  const buyPrice = Math.min(0.99, Number((bestAsk + 0.05).toFixed(2)));
  const orderNonce = await exchangeReads.nonces(pc, exchange, U.address);
  const buy = await signedLimitOrder({ u: U, exchange, tokenId: market.yesTokenId, side: "BUY", shares: BUY_SHARES, price: buyPrice, nonce: orderNonce });
  const placed = await api(base, "/orders", {
    method: "POST",
    body: { slug: market.slug, outcome: "Yes", side: "BUY", type: "limit", amount: BUY_SHARES, price: buyPrice, signedOrder: orderToWire(buy) },
  });
  must(placed.status === 200 && placed.body?.totalTokens > 0, `POST /orders BUY ${BUY_SHARES} @ ${buyPrice} filled`, placed.body);
  must(typeof placed.body.jobId === "string", "the fill has a SETTLE_MATCH job", placed.body);
  await waitForJob(placed.body.jobId, { api: base });
  const yesAfterBuy = await pc.readContract({ address: ctf, abi: CTF_ABI, functionName: "balanceOf", args: [U.address, market.yesTokenId] });
  check(yesAfterBuy > 0n, `U holds Yes tokens after settlement (${yesAfterBuy})`);
  if (placed.body.restingSize > 0) {
    // Not enough depth at the limit: take the remainder off the book before the redeem.
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
    const signature = await signCancelOrder({ orderId: placed.body.orderId, deadline }, { chainId: FORK_CHAIN_ID, verifyingContract: exchange }, U);
    await api(base, `/orders/${encodeURIComponent(placed.body.orderId)}`, { method: "DELETE", body: { address: U.address, signature, deadline: deadline.toString() } });
  }
  await zeroEth("after the fill");

  // 5. ───────────────────────────────────────────────────────────────────────
  step("5", "a resting order is cancelled with U's signature");
  const rest = await signedLimitOrder({
    u: U,
    exchange,
    tokenId: market.yesTokenId,
    side: "BUY",
    shares: BUY_SHARES,
    price: REST_PRICE,
    nonce: await exchangeReads.nonces(pc, exchange, U.address),
  });
  const resting = await api(base, "/orders", {
    method: "POST",
    body: { slug: market.slug, outcome: "Yes", side: "BUY", type: "limit", amount: BUY_SHARES, price: REST_PRICE, signedOrder: orderToWire(rest) },
  });
  must(resting.status === 200 && resting.body?.restingSize > 0 && typeof resting.body.orderId === "string", `BUY ${BUY_SHARES} @ ${REST_PRICE} rests`, resting.body);
  const restingId: string = resting.body.orderId;
  const listed = await api(base, `/orders?address=${U.address}&slug=${encodeURIComponent(market.slug)}`);
  check((listed.body?.orders ?? []).some((o: any) => o.id === restingId), "GET /orders?address=U lists it", listed.body);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
  const cancelSig = await signCancelOrder({ orderId: restingId, deadline }, { chainId: FORK_CHAIN_ID, verifyingContract: exchange }, U);
  const cancelled = await api(base, `/orders/${encodeURIComponent(restingId)}`, {
    method: "DELETE",
    body: { address: U.address, signature: cancelSig, deadline: deadline.toString() },
  });
  check(cancelled.status === 200 && cancelled.body?.status === "CANCELLED", "DELETE /orders/:id with U's signed cancel → CANCELLED", cancelled);
  const after = await api(base, `/orders?address=${U.address}&slug=${encodeURIComponent(market.slug)}`);
  check(!(after.body?.orders ?? []).some((o: any) => o.id === restingId), "the order is off U's open orders");
  await zeroEth("after the cancel");

  // 6. ───────────────────────────────────────────────────────────────────────
  step("6", "resolve the e2e market (operator route), then redeem through the relayer");
  await resolveE2eMarket({ slug: market.slug, outcome: "Yes", api: base, rpc: args.rpc });
  let denominator = 0n;
  for (let i = 0; i < 30 && denominator === 0n; i++) {
    denominator = await pc.readContract({ address: ctf, abi: CTF_ABI, functionName: "payoutDenominator", args: [market.conditionId] });
    if (denominator === 0n) await new Promise((r) => setTimeout(r, 1_000));
  }
  must(denominator > 0n, "the condition's payout is reported on-chain");
  const dRedeem = await signTemplate(U, "redeem", params);
  const redeem = await api(base, "/relayer/7702/redeem", { method: "POST", body: { user: U.address, delegation: dRedeem, slug: market.slug } });
  must(redeem.status === 200 && typeof redeem.body?.jobId === "string", "POST /relayer/7702/redeem answers {jobId}", redeem);
  const redeemJob = await waitForJob(redeem.body.jobId, { api: base });
  const redeemHash = redeemJob.result?.txHash as Hex;
  must(typeof redeemHash === "string" && TX_HASH_RE.test(redeemHash), `redeem job CONFIRMED with a txHash (${redeemHash})`, redeemJob.result);
  const redeemTx = await pc.getTransaction({ hash: redeemHash });
  check(same(redeemTx.from, relayer), "the redeem transaction is sent by the relayer", redeemTx.from);
  const receipt = await pc.getTransactionReceipt({ hash: redeemHash });
  const payouts = parseEventLogs({ abi: CTF_ABI, eventName: "PayoutRedemption", logs: receipt.logs.filter((l) => same(l.address, ctf)) });
  const mine = payouts.find((e) => same(e.args.redeemer, U.address) && e.args.conditionId.toLowerCase() === market.conditionId.toLowerCase());
  check(!!mine && mine.args.payout > 0n, "PayoutRedemption.redeemer == U, with a payout", payouts.map((e) => e.args));
  check(redeemJob.result?.recorded === true && Number(redeemJob.result?.jusdReceived) > 0, "the relayer job recorded the redeem", redeemJob.result);
  const trades = await api(base, `/markets/${encodeURIComponent(market.slug)}/trades`);
  check(
    (trades.body?.trades ?? []).some((t: any) => t.side === "REDEEM" && same(t.user, U.address) && t.txHash === redeemHash),
    "a REDEEM history row for U with the relayed tx hash",
  );
  const yesLeft = await pc.readContract({ address: ctf, abi: CTF_ABI, functionName: "balanceOf", args: [U.address, market.yesTokenId] });
  check(yesLeft === 0n, "U's Yes tokens are burned");
  const pending = await api(base, `/redeems/pending?address=${U.address}`);
  check(pending.status === 200 && (pending.body?.redeems ?? []).length === 0, "GET /redeems/pending?address=U is empty afterwards", pending.body);
  await zeroEth("after the redeem");

  // 8. ───────────────────────────────────────────────────────────────────────
  step("8", "a non-template delegation is refused, and a non-template execution reverts on-chain");
  const attacker = privateKeyToAccount(generatePrivateKey()).address;
  const approveAttacker = encodeFunctionData({ abi: ERC, functionName: "approve", args: [attacker, maxUint256] });
  const template = buildTemplate("jusdApprove", params);
  const tampered: Delegation = { ...template, caveats: template.caveats.map((c, i) => (i === 3 ? exactCalldataCaveat(approveAttacker) : c)) };
  const tamperedSigned = { ...tampered, signature: await U.signTypedData(delegationTypedData(tampered, FORK_CHAIN_ID)) };
  const refused = await api(base, "/relayer/7702/setup", { method: "POST", body: { user: U.address, delegations: [tamperedSigned, dCtf] } });
  check(
    refused.status === 400 && refused.body?.code === "rejected" && /caveat 3: unexpected terms/.test(String(refused.body?.error)),
    "POST /relayer/7702/setup with a tampered spender → 400 rejected",
    refused,
  );
  const raw = encodeRedeemDelegations([{ delegations: [dJusd], execution: { target: jusd, value: 0n, callData: approveAttacker } }]);
  let reason = "";
  try {
    await pc.call({ account: relayer, to: DELEGATION_MANAGER, data: raw });
    reason = "(no revert)";
  } catch (e: any) {
    for (let c = e; c && !reason; c = c.cause) if (typeof c.details === "string" && /revert/i.test(c.details)) reason = c.details;
    reason ||= e?.shortMessage ?? String(e);
  }
  check(/ExactCalldataEnforcer:invalid-calldata/.test(reason), "raw redeemDelegations eth_call reverts with ExactCalldataEnforcer:invalid-calldata", reason);

  // 7. ───────────────────────────────────────────────────────────────────────
  step("7", "U's ETH stayed 0 throughout");
  await zeroEth("at the end");
  check(ethChecks.every((c) => c.wei === 0n), `U's eth_getBalance was 0 at all ${ethChecks.length} checkpoints`, ethChecks.map((c) => `${c.at}: ${c.wei}`));

  // 9. ───────────────────────────────────────────────────────────────────────
  await rateLimitStep(base, pc, config, relayer);
}

main()
  .catch((e) => {
    failed++;
    console.error(`\nFAILED: ${e?.shortMessage ?? e?.message ?? e}`);
  })
  .finally(() => {
    console.log(`\n${passed}/${passed + failed} checks passed`);
    process.exit(failed === 0 ? 0 : 1);
  });
