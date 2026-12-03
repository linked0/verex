// verex — design C (an ERC-4337 HybridDeleGator account at a new address, signature type 3,
// exchange B) end to end on the local fork (dec-02-smart-wallets-spec.md §2.5, §3 WP13 "Test").
// Run by WP14 step 5, after `tsx scripts/set-active-exchange.ts erc1271`, with the bundler up
// (Alto on :4337 and VEREX_AA_MODE=bundler) or the API in VEREX_AA_MODE=self-relay. It refuses
// to start unless /config says activeExchange = erc1271 and serves an `aa` block.
//
//   tsx scripts/e2e-4337.ts [--api http://127.0.0.1:4000] [--rpc http://127.0.0.1:8545]
//
// The eight steps (plus the refusals checked on the way, which send and charge nothing):
//   1. a fresh owner key with 0 ETH, and its counterfactual account X (no code, 0 ETH);
//   2. the enable-trading UserOp (SimpleFactory deploy + jUSD.approve(B, max) +
//      CTF.setApprovalForAll(B, true)), sponsored by POST /aa/paymaster and sent through
//      POST /aa/bundler, leaves code at X (a Hybrid owned by the owner) and both approvals on B;
//      before it: the paymaster refuses a transfer to a stranger and a wrong owner, and the
//      bundler proxy refuses an op the paymaster never signed;
//   3. the owner's and X's ETH stay 0 (checked after every step);
//   4. jUSD for X, minted by a fresh funder key (jUSD's mint is open on the fork) — instead of
//      POST /faucet, which would make the API sign with the operator key;
//   5. a type-3 BUY (maker = signer = X, signed by the owner over B's domain, `owner` in the
//      body) passes intake and fills on B, and X holds the outcome tokens; the same order
//      without `owner` is refused;
//   6. a resting type-3 BUY is cancelled by the owner's signature (a stranger's gets 403);
//   7. the paymaster refuses a redeem of the unresolved market; after it resolves Yes, a redeem
//      UserOp pays X (PayoutRedemption.redeemer = X) and POST /redeem {slug, address: X,
//      txHash: the bundle tx} writes X's REDEEM history row;
//   8. a withdraw UserOp sends all of X's jUSD to the owner.
//
// What it changes on :8545, all after the T16 fork guard:
//   - anvil_setBalance(funder, 1 ETH) on a fresh in-memory key, which then sends jUSD.mint(X);
//   - three UserOps from X (deploy+approve, redeem, withdraw), paid by VerexPaymaster P's
//     EntryPoint deposit and sent by the bundler's executor (or, in self-relay mode, by the
//     API's relayer key in a RELAY job);
//   - through the API: one e2e-sw-4337 market (CREATE_GROUP), its resolution (RESOLVE) and one
//     settlement (SETTLE_MATCH), signed by the API's operator key — the pre-existing
//     behaviour reported in spec §8b item 27 / §8c item 4.
// The paymaster signatures come from the API (VEREX_PAYMASTER_SIGNER_KEY stays there). This
// script reads no key from any .env file; the owner, stranger and funder keys are generated in
// memory and never printed. It imports nothing from src/ (spec §8 item 7), so the account below
// is built the way packages/web/src/lib/smart-account-4337.ts builds it (viem's toSmartAccount
// plus the kit's pure /utils entry, never toMetaMaskSmartAccount, which posts analytics).
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  hexToBigInt,
  http,
  numberToHex,
  parseAbi,
  parseEventLogs,
  parseUnits,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  createBundlerClient,
  createPaymasterClient,
  entryPoint07Abi,
  toPackedUserOperation,
  toSmartAccount,
  type SmartAccount,
  type UserOperation,
} from "viem/account-abstraction";
import { encodeCallsForCaller, getCounterfactualAccountData } from "@metamask/smart-accounts-kit/utils";
import type { Implementation } from "@metamask/smart-accounts-kit";
import {
  CTFExchangeAbi,
  ENTRY_POINT_07,
  HYBRID_IMPL,
  SIMPLE_FACTORY,
  Side,
  SignatureType,
  limitAmountsE6,
  signCancelOrder,
  signOrder,
  type Order,
} from "@verex/sdk";
import { DEFAULT_API, createE2eMarket, resolveE2eMarket, waitForJob, type E2eMarket } from "./lib/e2e-market";
import { DEFAULT_FORK_RPC, FORK_CHAIN_ID, assertLocalFork, forkRpc, isLoopbackForkUrl } from "./lib/fork-guard";

const MAX_UINT256 = 2n ** 256n - 1n;
const ONE_ETH_HEX = "0xde0b6b3a7640000";
const X_JUSD_E6 = 100_000_000n; // 100 jUSD
const BUY_SHARES = 5;
const RESTING_PRICE = 0.02;

const tokenAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);
const ctfAbi = parseAbi([
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
  "function balanceOf(address owner, uint256 id) view returns (uint256)",
  "function payoutDenominator(bytes32 conditionId) view returns (uint256)",
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
  "event PayoutRedemption(address indexed redeemer, address indexed collateralToken, bytes32 indexed parentCollectionId, bytes32 conditionId, uint256[] indexSets, uint256 payout)",
]);
const entryPointReadAbi = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function getNonce(address sender, uint192 key) view returns (uint256)",
]);
const hybridReadAbi = parseAbi(["function owner() view returns (address)"]);

/// The kit's SIGNABLE_USER_OP_TYPED_DATA (pinned by WP13's golden check).
const HYBRID_USER_OP_TYPES = {
  PackedUserOperation: [
    { name: "sender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "initCode", type: "bytes" },
    { name: "callData", type: "bytes" },
    { name: "accountGasLimits", type: "bytes32" },
    { name: "preVerificationGas", type: "uint256" },
    { name: "gasFees", type: "bytes32" },
    { name: "paymasterAndData", type: "bytes" },
    { name: "entryPoint", type: "address" },
  ],
} as const;
const HYBRID_STUB_SIGNATURE: Hex =
  "0x000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000011b";

// ── Small harness ───────────────────────────────────────────────────────────

class E2eFail extends Error {}

const passed: string[] = [];
function must(cond: unknown, label: string, detail?: unknown): void {
  if (!cond) throw new E2eFail(`${label}${detail === undefined ? "" : ` — ${typeof detail === "string" ? detail : JSON.stringify(detail, jsonBig)}`}`);
  passed.push(label);
  console.log(`  ok   ${label}`);
}
const jsonBig = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
const step = (n: number | string, title: string) => console.log(`\n[${n}] ${title}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function argValue(name: string, fallback: string): string {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

async function api(base: string, path: string, init?: { method: string; body?: unknown }): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method: init?.method ?? "GET",
    headers: init?.body !== undefined ? { "content-type": "application/json" } : undefined,
    body: init?.body !== undefined ? JSON.stringify(init.body, jsonBig) : undefined,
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

/// One raw JSON-RPC call to an API proxy (/aa/paymaster, /aa/bundler).
async function rpc(url: string, method: string, params: unknown[]): Promise<{ result?: any; error?: { code: number; message: string; data?: any } }> {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }, jsonBig),
  });
  return (await r.json()) as { result?: any; error?: { code: number; message: string; data?: any } };
}

function orderWire(o: Order) {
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

function randomSalt(): bigint {
  return BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex")}`);
}

// ── The owner's Hybrid account (as the web builds it) ───────────────────────

async function counterfactual(owner: Address): Promise<{ address: Address; factoryData: Hex }> {
  const { address, factoryData } = await getCounterfactualAccountData({
    factory: SIMPLE_FACTORY,
    implementations: { HybridDeleGatorImpl: HYBRID_IMPL } as Parameters<typeof getCounterfactualAccountData>[0]["implementations"],
    implementation: "Hybrid" as Implementation.Hybrid,
    deployParams: [owner, [], [], []],
    deploySalt: "0x",
  });
  return { address: getAddress(address), factoryData };
}

async function hybridAccount(client: PublicClient, owner: LocalAccount): Promise<SmartAccount> {
  const { address, factoryData } = await counterfactual(owner.address);
  return toSmartAccount({
    client,
    entryPoint: { abi: entryPoint07Abi, address: ENTRY_POINT_07, version: "0.7" },
    getAddress: async () => address,
    getFactoryArgs: async () => ({ factory: SIMPLE_FACTORY, factoryData }),
    encodeCalls: (calls) => encodeCallsForCaller(address, calls),
    getNonce: async () => client.readContract({ address: ENTRY_POINT_07, abi: entryPointReadAbi, functionName: "getNonce", args: [address, 0n] }),
    getStubSignature: async () => HYBRID_STUB_SIGNATURE,
    signMessage: async ({ message }) => owner.signMessage({ message }),
    signTypedData: async (td) => owner.signTypedData(td as Parameters<LocalAccount["signTypedData"]>[0]),
    signUserOperation: async (params) => {
      const { chainId, ...userOp } = params as typeof params & { chainId?: number };
      const packed = toPackedUserOperation({ ...(userOp as UserOperation<"0.7">), sender: address, signature: "0x" });
      return owner.signTypedData({
        domain: { name: "HybridDeleGator", version: "1", chainId: chainId ?? FORK_CHAIN_ID, verifyingContract: address },
        types: HYBRID_USER_OP_TYPES,
        primaryType: "PackedUserOperation",
        message: { ...packed, entryPoint: ENTRY_POINT_07 },
      });
    },
  });
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const API = argValue("--api", DEFAULT_API);
  const RPC = argValue("--rpc", DEFAULT_FORK_RPC);
  const PAYMASTER_URL = `${API}/aa/paymaster`;
  const BUNDLER_URL = `${API}/aa/bundler`;

  step(0, "fork guard, /config (erc1271 active, aa served), e2e market");
  const fork = await assertLocalFork(RPC);
  must(true, `fork guard: ${fork.rpcUrl} is ${fork.clientVersion} on ${fork.chainIdHex}`);
  const pc = createPublicClient({ chain: sepolia, transport: http(RPC) }) as PublicClient;

  const conf = await api(API, "/config");
  must(conf.status === 200, "GET /config answers 200", conf.status);
  const c = conf.body;
  must(c.chainId === FORK_CHAIN_ID, `the API is on chain ${FORK_CHAIN_ID}`, c.chainId);
  must(typeof c.rpcUrl === "string" && isLoopbackForkUrl(c.rpcUrl), "the API's own RPC is the loopback fork");
  must(c.activeExchange === "erc1271", "activeExchange is erc1271 (run set-active-exchange.ts erc1271 first)", c.activeExchange);
  const B = getAddress(c.exchanges?.erc1271 ?? zeroAddress);
  must(B !== zeroAddress && getAddress(c.exchange) === B, "/config.exchange is exchange B", c.exchanges);
  must(c.aa && typeof c.aa === "object" && c.aa.paymaster, "/config.aa is served", c.aa);
  const P = getAddress(c.aa.paymaster);
  const JUSD = getAddress(c.jusd);
  const CTF = getAddress(c.ctf);
  console.log(`  aa mode ${c.aa.mode}, paymaster ${P}, exchange B ${B}`);
  const deposit = await pc.readContract({ address: ENTRY_POINT_07, abi: entryPointReadAbi, functionName: "balanceOf", args: [P] });
  must(deposit > 0n, `P has an EntryPoint deposit (${deposit} wei)`);
  const eps = await rpc(BUNDLER_URL, "eth_supportedEntryPoints", []);
  must(
    Array.isArray(eps.result) && eps.result.some((e: string) => e.toLowerCase() === ENTRY_POINT_07.toLowerCase()),
    "POST /aa/bundler eth_supportedEntryPoints includes EntryPoint v0.7",
    eps,
  );
  const domainB = { chainId: FORK_CHAIN_ID, verifyingContract: B };

  // reuse: an OPEN e2e-sw-4337 market from an earlier, unfinished run is taken instead of a new
  // one, so a rerun makes the API sign no second CREATE_GROUP (§8c item 4).
  const market: E2eMarket = await createE2eMarket({ tag: "4337", api: API, rpc: RPC, requireErc1271: true, reuse: true });
  const member = market.members[0]!;
  must(
    market.kind === "binary" && market.slug.startsWith("e2e-sw-4337-"),
    `e2e market ${market.slug} ${market.reused ? "reused (OPEN, from an earlier run)" : "created"} (registered on B)`,
    market.kind,
  );

  // ── 1 ──
  step(1, "a fresh owner with 0 ETH, and its counterfactual account X");
  const owner: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
  const stranger: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
  const account = await hybridAccount(pc, owner);
  const X = account.address;
  const cf = await counterfactual(owner.address);
  must(X === cf.address, `X = ${X} (owner ${owner.address}; key in memory only)`);
  must(!(await pc.getCode({ address: X })), "X has no code yet");
  const noEth = async (when: string) => {
    must((await pc.getBalance({ address: owner.address })) === 0n, `owner ETH is 0 ${when}`);
    must((await pc.getTransactionCount({ address: owner.address })) === 0, `owner nonce is 0 ${when}`);
    must((await pc.getBalance({ address: X })) === 0n, `X's ETH is 0 ${when}`);
  };
  await noEth("at the start");

  const bundler = createBundlerClient({
    account,
    client: pc,
    pollingInterval: 1_000,
    transport: http(BUNDLER_URL, { retryCount: 0 }),
    paymaster: createPaymasterClient({ transport: http(PAYMASTER_URL, { retryCount: 0 }) }),
    paymasterContext: { owner: owner.address },
    userOperation: {
      estimateFeesPerGas: async ({ bundlerClient }) => {
        const r = (await bundlerClient.request({ method: "pimlico_getUserOperationGasPrice" as any, params: [] as any })) as unknown as {
          fast: { maxFeePerGas: Hex; maxPriorityFeePerGas: Hex };
        };
        return { maxFeePerGas: hexToBigInt(r.fast.maxFeePerGas), maxPriorityFeePerGas: hexToBigInt(r.fast.maxPriorityFeePerGas) };
      },
    },
  });
  const sendOp = async (label: string, calls: { to: Address; data: Hex }[]) => {
    const hash = await bundler.sendUserOperation({ calls: calls.map((x) => ({ ...x, value: 0n })) });
    const receipt = await bundler.waitForUserOperationReceipt({ hash, timeout: 180_000 });
    must(receipt.success, `${label}: UserOp ${hash} succeeded in tx ${receipt.receipt.transactionHash}`, receipt.reason);
    must(getAddress(receipt.paymaster ?? zeroAddress) === P, `${label}: paid by VerexPaymaster P`, receipt.paymaster);
    return receipt;
  };

  // ── 2 ──
  step(2, "refusals first (nothing signed or charged), then the enable-trading UserOp");
  const rawOp = async (callData: Hex, ctxOwner: Address = owner.address) => ({
    op: {
      sender: X,
      nonce: "0x0",
      factory: SIMPLE_FACTORY,
      factoryData: cf.factoryData,
      callData,
      callGasLimit: "0x0",
      verificationGasLimit: "0x0",
      preVerificationGas: "0x0",
      maxFeePerGas: "0x1",
      maxPriorityFeePerGas: "0x1",
      signature: HYBRID_STUB_SIGNATURE,
    },
    context: { owner: ctxOwner },
  });
  const toStranger = await encodeCallsForCaller(X, [
    { to: JUSD, data: encodeFunctionData({ abi: tokenAbi, functionName: "transfer", args: [stranger.address, 1n] }) },
  ]);
  const r1 = await rawOp(toStranger);
  const refusedTransfer = await rpc(PAYMASTER_URL, "pm_getPaymasterStubData", [r1.op, ENTRY_POINT_07, numberToHex(FORK_CHAIN_ID), r1.context]);
  must(refusedTransfer.error?.data?.code === "rejected" && /only back to the owner/.test(refusedTransfer.error.message), "the paymaster refuses a jUSD transfer to a stranger", refusedTransfer);
  const setupCalls = [
    { to: JUSD, data: encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [B, MAX_UINT256] }) },
    { to: CTF, data: encodeFunctionData({ abi: ctfAbi, functionName: "setApprovalForAll", args: [B, true] }) },
  ];
  const r2 = await rawOp(await encodeCallsForCaller(X, setupCalls), stranger.address);
  const refusedOwner = await rpc(PAYMASTER_URL, "pm_getPaymasterData", [r2.op, ENTRY_POINT_07, numberToHex(FORK_CHAIN_ID), r2.context]);
  must(refusedOwner.error?.data?.code === "rejected" && /Hybrid account/.test(refusedOwner.error.message), "the paymaster refuses an owner who doesn't control X", refusedOwner);
  const unsponsored = await rpc(BUNDLER_URL, "eth_sendUserOperation", [{ ...r2.op, signature: `0x${"11".repeat(65)}` }, ENTRY_POINT_07]);
  must(unsponsored.error?.data?.code === "rejected", "the bundler proxy refuses an op the paymaster never signed", unsponsored);

  await sendOp("enable trading", setupCalls);
  must(((await pc.getCode({ address: X })) ?? "0x").length > 2, "X has code");
  must(getAddress(await pc.readContract({ address: X, abi: hybridReadAbi, functionName: "owner" })) === owner.address, "X is a Hybrid owned by the owner");
  must((await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "allowance", args: [X, B] })) === MAX_UINT256, "jUSD allowance(X → B) is max");
  must(await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "isApprovedForAll", args: [X, B] }), "CTF isApprovedForAll(X, B)");

  // ── 3 ──
  step(3, "no ETH anywhere");
  await noEth("after the enable-trading UserOp");

  // ── 4 ──
  step(4, "jUSD for X, minted by a fresh funder");
  await assertLocalFork(RPC);
  const funder = privateKeyToAccount(generatePrivateKey());
  await forkRpc(RPC, "anvil_setBalance", [funder.address, ONE_ETH_HEX]);
  const funderWallet = createWalletClient({ account: funder, chain: sepolia, transport: http(RPC) });
  const mintHash = await funderWallet.writeContract({ address: JUSD, abi: tokenAbi, functionName: "mint", args: [X, X_JUSD_E6] });
  must((await pc.waitForTransactionReceipt({ hash: mintHash })).status === "success", `funder ${funder.address} minted 100 jUSD to X`);
  must((await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "balanceOf", args: [X] })) === X_JUSD_E6, "X holds 100 jUSD");
  await noEth("after funding");

  // ── 5 ──
  step(5, "a type-3 BUY passes intake and fills on B; X holds the outcome tokens");
  const book = await api(API, `/markets/${market.slug}/book?outcome=Yes`);
  const bestAsk: number | undefined = book.body?.asks?.[0]?.price;
  must(book.status === 200 && typeof bestAsk === "number", `the book has a Yes ask (${bestAsk})`, book.body);
  const exchangeNonce = await pc.readContract({ address: B, abi: CTFExchangeAbi, functionName: "nonces", args: [X] });
  const buildOrder = (price: number, shares: number): Order => {
    const sizeE6 = parseUnits(shares.toFixed(6), 6);
    const { makerAmount, takerAmount } = limitAmountsE6("BUY", sizeE6, price);
    return {
      salt: randomSalt(),
      maker: X,
      signer: X,
      taker: zeroAddress,
      tokenId: member.yesTokenId,
      makerAmount,
      takerAmount,
      expiration: 0n,
      nonce: exchangeNonce,
      feeRateBps: 0n,
      side: Side.BUY,
      signatureType: SignatureType.POLY_1271,
      signature: "0x",
    };
  };
  // The owner signs B's raw order digest; X vouches for it through ERC-1271.
  const buy = await signOrder(buildOrder(bestAsk!, BUY_SHARES), domainB, owner);
  const orderBody = { slug: market.slug, outcome: "Yes", side: "BUY", amount: BUY_SHARES, price: bestAsk, signedOrder: orderWire(buy), type: "limit" };
  const noOwner = await api(API, "/orders", { method: "POST", body: orderBody });
  must(noOwner.status === 400, "a type-3 order without `owner` is refused (400)", noOwner.body);
  const placed = await api(API, "/orders", { method: "POST", body: { ...orderBody, owner: owner.address } });
  must(placed.status === 200, "POST /orders accepts the type-3 BUY with owner", placed.body);
  must(placed.body.totalTokens > 0 && typeof placed.body.jobId === "string", `it filled ${placed.body.totalTokens} shares`, placed.body);
  const settle = await waitForJob(placed.body.jobId, { api: API });
  must(settle.status === "CONFIRMED", "B.matchOrders settled it (SETTLE_MATCH confirmed)", settle.result);
  const held = await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "balanceOf", args: [X, member.yesTokenId] });
  must(held > 0n, `X holds ${held} Yes tokens (E6) after settlement`);
  await noEth("after the fill");

  // ── 6 ──
  step(6, "a resting type-3 BUY, cancelled by the owner's signature");
  const resting = await signOrder(buildOrder(RESTING_PRICE, BUY_SHARES), domainB, owner);
  const rest = await api(API, "/orders", {
    method: "POST",
    body: { slug: market.slug, outcome: "Yes", side: "BUY", amount: BUY_SHARES, price: RESTING_PRICE, signedOrder: orderWire(resting), type: "limit", owner: owner.address },
  });
  must(rest.status === 200 && rest.body.restingSize > 0, `a BUY at ${RESTING_PRICE} rests (${rest.body?.restingSize} shares)`, rest.body);
  const orderId: string = rest.body.orderId;
  const open = await api(API, `/orders?address=${X}`);
  const row = (open.body?.orders ?? []).find((o: any) => o.id === orderId);
  must(row && row.signatureType === 3, "GET /orders?address=X lists it as type 3", row);
  must(row && getAddress(row.owner) === owner.address, "…with owner = the owner EOA", row?.owner);
  must(row && getAddress(row.exchange) === B, "…on exchange B", row?.exchange);
  const byOwner = await api(API, `/orders?owner=${owner.address}`);
  must((byOwner.body?.orders ?? []).some((o: any) => o.id === orderId), "GET /orders?owner= lists it too");
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
  const strangerCancel = await api(API, `/orders/${orderId}`, {
    method: "DELETE",
    body: { address: stranger.address, signature: await signCancelOrder({ orderId, deadline }, domainB, stranger), deadline: deadline.toString() },
  });
  must(strangerCancel.status === 403, "a cancel signed by someone else is refused (403)", strangerCancel.body);
  const cancelled = await api(API, `/orders/${orderId}`, {
    method: "DELETE",
    body: { address: owner.address, signature: await signCancelOrder({ orderId, deadline }, domainB, owner), deadline: deadline.toString() },
  });
  must(cancelled.status === 200 && cancelled.body.status === "CANCELLED", "the owner's signed cancel answers CANCELLED", cancelled.body);
  await noEth("after the cancel");

  // ── 7 ──
  step(7, "redeem through a UserOp (refused before resolution), then a history row for X");
  const redeemCall = {
    to: CTF,
    data: encodeFunctionData({ abi: ctfAbi, functionName: "redeemPositions", args: [JUSD, zeroHash, member.conditionId, [1n, 2n]] }),
  };
  const early = {
    sender: X,
    nonce: numberToHex(await pc.readContract({ address: ENTRY_POINT_07, abi: entryPointReadAbi, functionName: "getNonce", args: [X, 0n] })),
    callData: await encodeCallsForCaller(X, [redeemCall]),
    callGasLimit: "0x0",
    verificationGasLimit: "0x0",
    preVerificationGas: "0x0",
    maxFeePerGas: "0x1",
    maxPriorityFeePerGas: "0x1",
    signature: HYBRID_STUB_SIGNATURE,
  };
  const refusedEarly = await rpc(PAYMASTER_URL, "pm_getPaymasterStubData", [early, ENTRY_POINT_07, numberToHex(FORK_CHAIN_ID), { owner: owner.address }]);
  must(refusedEarly.error?.data?.code === "rejected" && /not a resolved market/.test(refusedEarly.error.message), "the paymaster refuses a redeem of an unresolved market", refusedEarly);

  await resolveE2eMarket({ slug: market.slug, outcome: "Yes", api: API });
  let denominator = 0n;
  for (let i = 0; i < 60 && denominator === 0n; i++) {
    denominator = await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "payoutDenominator", args: [member.conditionId] });
    if (denominator === 0n) await sleep(1_000);
  }
  must(denominator > 0n, "the payout is on-chain (payoutDenominator > 0)");
  const redeemed = await sendOp("redeem", [redeemCall]);
  const bundleTx = redeemed.receipt.transactionHash;
  const payouts = parseEventLogs({ abi: ctfAbi, eventName: "PayoutRedemption", logs: redeemed.receipt.logs.filter((l) => getAddress(l.address) === CTF) });
  const mine = payouts.find((e) => getAddress(e.args.redeemer) === X && e.args.conditionId.toLowerCase() === member.conditionId.toLowerCase());
  must(mine !== undefined && mine.args.payout > 0n, `PayoutRedemption.redeemer is X, payout ${mine?.args.payout}`);
  const report = await api(API, "/redeem", { method: "POST", body: { slug: market.slug, address: X, txHash: bundleTx } });
  must(report.status === 200 && report.body.jusdReceived > 0, `POST /redeem records it (${report.body?.jusdReceived} jUSD)`, report.body);
  const history = await api(API, `/wallet/${X}/history`);
  const redeemRow = (history.body?.history ?? []).find((h: any) => h.side === "REDEEM" && h.marketSlug === market.slug);
  must(redeemRow && redeemRow.txHash?.toLowerCase() === bundleTx.toLowerCase(), "X's history has the REDEEM row (the bundle tx)", redeemRow);
  must((await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "balanceOf", args: [X, member.yesTokenId] })) === 0n, "X's Yes tokens are burned");
  await noEth("after the redeem");

  // ── 8 ──
  step(8, "withdraw X's jUSD to the owner");
  const xJusd = await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "balanceOf", args: [X] });
  must(xJusd > 0n, `X holds ${xJusd} jUSD (E6)`);
  await sendOp("withdraw", [{ to: JUSD, data: encodeFunctionData({ abi: tokenAbi, functionName: "transfer", args: [owner.address, xJusd] }) }]);
  must((await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "balanceOf", args: [owner.address] })) === xJusd, "the owner received all of it");
  must((await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "balanceOf", args: [X] })) === 0n, "X's jUSD is 0");
  await noEth("at the end");

  const status = await api(API, "/relayer/status");
  console.log(`  relayer/paymaster budget: spent24hWei ${status.body?.spent24hWei}, left ${status.body?.dailyBudgetLeftWei}`);
  console.log(`\n${passed.length}/${passed.length} checks passed. X ${X}, owner ${owner.address}, market ${market.slug}.`);
}

main().catch((e) => {
  console.error(`\nFAILED after ${passed.length} passing checks: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
