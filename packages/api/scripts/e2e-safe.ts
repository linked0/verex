// verex — design B (the owner's Polymarket-style Safe, signature type 2) end to end on the
// local fork (dec-02-smart-wallets-spec.md §2.4, §3 WP12 "Test", run by WP14 step 3 with
// activeExchange = legacy; it also works on B, since it reads the active exchange from /config).
//
//   tsx scripts/e2e-safe.ts [--api http://127.0.0.1:4000] [--rpc http://127.0.0.1:8545]
//
// The nine steps:
//   1. a fresh owner key with 0 ETH;
//   2. the owner signs CreateProxy and POST /relayer/safe/create creates the Safe;
//   3. the Safe's address equals A.getSafeAddress(owner) = B.getSafeAddress(owner) =
//      F.computeProxyAddress(owner); it is owned by [owner] at threshold 1 and is approved
//      (jUSD max, CTF operator) on A and B;
//   4. jUSD for the Safe, minted by a fresh funder key (jUSD's mint is open on the fork);
//   5. a type-2 BUY (maker = Safe, signer = owner) at min(0.99, best ask + 0.05) fills (the
//      margin covers a ladder that moves between the book read and the order), settles, and
//      the Safe holds the outcome tokens;
//   6. a resting type-2 BUY is cancelled by the owner's signature (DELETE /orders/:id);
//   7. the e2e market resolves Yes, and a SafeTx redeem through POST /relayer/safe/exec pays
//      the Safe (PayoutRedemption.redeemer = Safe) and writes a REDEEM history row for it;
//      the relayer's refusals (non-zero gas field, wrong nonce, transfer to a stranger,
//      delegatecall elsewhere, wrong signer) are checked on the way, sending nothing;
//   8. a SafeTx withdraw sends the Safe's jUSD to the owner;
//   9. the owner's ETH is 0, and its nonce 0, after every step.
//
// What it changes on :8545, all after the T16 fork guard:
//   - anvil_setBalance(funder, 1 ETH) on a fresh in-memory key, which then sends jUSD.mint(Safe);
//   - through the API: one e2e-sw-safe market (CREATE_GROUP; none when an OPEN one from an
//     earlier, unfinished run can be reused — createE2eMarket's `reuse`), its resolution
//     (RESOLVE), one settlement (SETTLE_MATCH) — these three are signed by the API's operator key, the
//     pre-existing behaviour reported in spec §8b item 27 / §8c item 4 — and three relayer
//     transactions (createProxy, the redeem and the withdraw SafeTxs) from the relayer key.
// It reads no key from any .env file. The owner, stranger and funder keys are generated in
// memory and never printed. It imports nothing from src/ (spec §8 item 7).
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  http,
  parseAbi,
  parseEventLogs,
  parseUnits,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import {
  CTFExchangeAbi,
  SafeAbi,
  Side,
  SignatureType,
  VerexSafeFactoryAbi,
  buildSafeTx,
  createProxyTypedData,
  limitAmountsE6,
  safeTxTypedData,
  signCancelOrder,
  signOrder,
  type Order,
  type SafeTx,
} from "@verex/sdk";
import { DEFAULT_API, createE2eMarket, resolveE2eMarket, waitForJob, type E2eMarket } from "./lib/e2e-market";
import { DEFAULT_FORK_RPC, FORK_CHAIN_ID, assertLocalFork, forkRpc, isLoopbackForkUrl } from "./lib/fork-guard";

const MAX_UINT256 = 2n ** 256n - 1n;
const ONE_ETH_HEX = "0xde0b6b3a7640000";
const SAFE_JUSD_E6 = 100_000_000n; // 100 jUSD
const BUY_SHARES = 5;
const RESTING_PRICE = 0.02;

const tokenAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);
const ctfAbi = parseAbi([
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function balanceOf(address owner, uint256 id) view returns (uint256)",
  "function payoutDenominator(bytes32 conditionId) view returns (uint256)",
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
  "event PayoutRedemption(address indexed redeemer, address indexed collateralToken, bytes32 indexed parentCollectionId, bytes32 conditionId, uint256[] indexSets, uint256 payout)",
]);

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Wire forms ──────────────────────────────────────────────────────────────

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

const safeTxWire = (tx: SafeTx) => JSON.parse(JSON.stringify(tx, jsonBig)) as Record<string, unknown>;

function randomSalt(): bigint {
  return BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex")}`);
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const API = argValue("--api", DEFAULT_API);
  const RPC = argValue("--rpc", DEFAULT_FORK_RPC);

  step(0, "fork guard, /config, e2e market");
  const fork = await assertLocalFork(RPC);
  must(true, `fork guard: ${fork.rpcUrl} is ${fork.clientVersion} on ${fork.chainIdHex}`);
  const pc = createPublicClient({ transport: http(RPC) }) as PublicClient;

  const conf = await api(API, "/config");
  must(conf.status === 200, "GET /config answers 200", conf.status);
  const c = conf.body;
  must(c.chainId === FORK_CHAIN_ID, `the API is on chain ${FORK_CHAIN_ID}`, c.chainId);
  must(typeof c.rpcUrl === "string" && isLoopbackForkUrl(c.rpcUrl), "the API's own RPC is the loopback fork");
  const A = getAddress(c.exchanges?.legacy);
  const B = c.exchanges?.erc1271 ? getAddress(c.exchanges.erc1271) : null;
  const ACTIVE = getAddress(c.exchange);
  const F = c.safeFactory ? getAddress(c.safeFactory) : null;
  const JUSD = getAddress(c.jusd);
  const CTF = getAddress(c.ctf);
  must(F !== null, "/config.safeFactory is set", c.safeFactory);
  must(B !== null, "/config.exchanges.erc1271 (B) is set", c.exchanges);
  must(c.relayer?.enabled === true, "the relayer is enabled", c.relayer);
  const factory = F!;
  const exB = B!;
  const domain = { chainId: FORK_CHAIN_ID, verifyingContract: ACTIVE };

  const market: E2eMarket = await createE2eMarket({ tag: "safe", api: API, rpc: RPC, reuse: true });
  const member = market.members[0]!;
  must(
    market.kind === "binary" && market.slug.startsWith("e2e-sw-safe-"),
    `e2e market ${market.slug} ${market.reused ? "reused (OPEN, from an earlier run)" : "created"}`,
    market.kind,
  );

  // ── 1 ──
  step(1, "a fresh owner with 0 ETH");
  const owner: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
  const stranger: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
  console.log(`  owner ${owner.address} (key in memory only)`);
  const ownerIsUntouched = async (when: string) => {
    must((await pc.getBalance({ address: owner.address })) === 0n, `owner ETH is 0 ${when}`);
    must((await pc.getTransactionCount({ address: owner.address })) === 0, `owner nonce is 0 ${when}`);
  };
  must(!(await pc.getCode({ address: owner.address })), "the owner has no code");
  await ownerIsUntouched("at the start");

  // ── 2 ──
  step(2, "create the Safe (owner signs CreateProxy, the relayer sends it)");
  const expectedSafe = getAddress(
    await pc.readContract({ address: factory, abi: VerexSafeFactoryAbi, functionName: "computeProxyAddress", args: [owner.address] }),
  );
  must(!(await pc.getCode({ address: expectedSafe })), "no code at F.computeProxyAddress(owner) before creation");
  const createSig = await owner.signTypedData(createProxyTypedData({ factory, chainId: FORK_CHAIN_ID }));
  const strangerCreate = await api(API, "/relayer/safe/create", {
    method: "POST",
    body: { owner: owner.address, signature: await stranger.signTypedData(createProxyTypedData({ factory, chainId: FORK_CHAIN_ID })) },
  });
  must(strangerCreate.status === 400, "a CreateProxy signed by someone else is refused (400)", strangerCreate.body);
  const created = await api(API, "/relayer/safe/create", { method: "POST", body: { owner: owner.address, signature: createSig } });
  must(created.status === 200 && typeof created.body?.jobId === "string", "POST /relayer/safe/create answers {jobId}", created.body);
  must(created.body.safe && getAddress(created.body.safe) === expectedSafe, "…and the Safe address", created.body.safe);
  const createJob = await waitForJob(created.body.jobId, { api: API });
  const SAFE = expectedSafe;
  must(typeof createJob.result?.txHash === "string", `createProxy mined (${createJob.result?.txHash})`);
  console.log(`  Safe ${SAFE}`);
  await ownerIsUntouched("after the Safe was created");

  // ── 3 ──
  step(3, "the Safe's address, owner and approvals on A and B");
  must(((await pc.getCode({ address: SAFE }))?.length ?? 0) > 2, "the Safe has code");
  for (const [name, ex] of [["A", A], ["B", exB]] as const) {
    const onEx = getAddress(await pc.readContract({ address: ex, abi: CTFExchangeAbi, functionName: "getSafeAddress", args: [owner.address] }));
    must(onEx === SAFE, `${name}.getSafeAddress(owner) is the Safe`, onEx);
    const fOnEx = await pc.readContract({ address: ex, abi: CTFExchangeAbi, functionName: "getSafeFactory" });
    must(getAddress(fOnEx) === factory, `${name}.getSafeFactory() is F`, fOnEx);
    const allowance = await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "allowance", args: [SAFE, ex] });
    must(allowance === MAX_UINT256, `jUSD allowance(Safe → ${name}) is max`, allowance);
    must(await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "isApprovedForAll", args: [SAFE, ex] }), `CTF isApprovedForAll(Safe, ${name})`);
  }
  const owners = await pc.readContract({ address: SAFE, abi: SafeAbi, functionName: "getOwners" });
  must(owners.length === 1 && getAddress(owners[0]!) === owner.address, "getOwners() is [owner]", owners);
  must((await pc.readContract({ address: SAFE, abi: SafeAbi, functionName: "getThreshold" })) === 1n, "getThreshold() is 1");
  const again = await api(API, "/relayer/safe/create", { method: "POST", body: { owner: owner.address, signature: createSig } });
  must(again.status === 400 && /already exists/.test(String(again.body?.error)), "a second create is refused (already exists)", again.body);

  // ── 4 ──
  step(4, "jUSD for the Safe, minted by a fresh funder");
  await assertLocalFork(RPC);
  const funder = privateKeyToAccount(generatePrivateKey());
  await forkRpc(RPC, "anvil_setBalance", [funder.address, ONE_ETH_HEX]);
  const funderWallet = createWalletClient({ account: funder, chain: sepolia, transport: http(RPC) });
  const mintHash = await funderWallet.writeContract({ address: JUSD, abi: tokenAbi, functionName: "mint", args: [SAFE, SAFE_JUSD_E6] });
  const mintRcpt = await pc.waitForTransactionReceipt({ hash: mintHash });
  must(mintRcpt.status === "success", `funder ${funder.address} minted 100 jUSD to the Safe`);
  must((await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "balanceOf", args: [SAFE] })) === SAFE_JUSD_E6, "the Safe holds 100 jUSD");
  await ownerIsUntouched("after funding");

  // ── 5 ──
  step(5, "a type-2 BUY fills, and the Safe holds the outcome tokens");
  const book = await api(API, `/markets/${market.slug}/book?outcome=Yes`);
  const bestAsk: number | undefined = book.body?.asks?.[0]?.price;
  must(book.status === 200 && typeof bestAsk === "number", `the book has a Yes ask (${bestAsk})`, book.body);
  const exchangeNonce = await pc.readContract({ address: ACTIVE, abi: CTFExchangeAbi, functionName: "nonces", args: [SAFE] });
  const buildOrder = (price: number, shares: number): Order => {
    const sizeE6 = parseUnits(shares.toFixed(6), 6);
    const { makerAmount, takerAmount } = limitAmountsE6("BUY", sizeE6, price);
    return {
      salt: randomSalt(),
      maker: SAFE,
      signer: owner.address,
      taker: zeroAddress,
      tokenId: member.yesTokenId,
      makerAmount,
      takerAmount,
      expiration: 0n,
      nonce: exchangeNonce,
      feeRateBps: 0n,
      side: Side.BUY,
      signatureType: SignatureType.POLY_GNOSIS_SAFE,
      signature: "0x",
    };
  };
  // A margin over the ask just read, as e2e-7702 does: the ladder may move before the order
  // lands, and a BUY exactly at a stale ask would rest unfilled.
  const buyPrice = Math.min(0.99, Number((bestAsk! + 0.05).toFixed(2)));
  const buy = await signOrder(buildOrder(buyPrice, BUY_SHARES), domain, owner);
  const placed = await api(API, "/orders", {
    method: "POST",
    body: { slug: market.slug, outcome: "Yes", side: "BUY", amount: BUY_SHARES, price: buyPrice, signedOrder: orderWire(buy), type: "limit" },
  });
  must(placed.status === 200, "POST /orders accepts the type-2 BUY", placed.body);
  must(placed.body.totalTokens > 0 && typeof placed.body.jobId === "string", `it filled ${placed.body.totalTokens} shares`, placed.body);
  await waitForJob(placed.body.jobId, { api: API });
  const held = await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "balanceOf", args: [SAFE, member.yesTokenId] });
  must(held > 0n, `the Safe holds ${held} Yes tokens (E6) after settlement`);
  await ownerIsUntouched("after the fill");

  // ── 6 ──
  step(6, "a resting type-2 BUY, cancelled by the owner's signature");
  const resting = await signOrder(buildOrder(RESTING_PRICE, BUY_SHARES), domain, owner);
  const rest = await api(API, "/orders", {
    method: "POST",
    body: { slug: market.slug, outcome: "Yes", side: "BUY", amount: BUY_SHARES, price: RESTING_PRICE, signedOrder: orderWire(resting), type: "limit" },
  });
  must(rest.status === 200 && rest.body.restingSize > 0, `a BUY at ${RESTING_PRICE} rests (${rest.body?.restingSize} shares)`, rest.body);
  const orderId: string = rest.body.orderId;
  const open = await api(API, `/orders?address=${SAFE}`);
  const row = (open.body?.orders ?? []).find((o: any) => o.id === orderId);
  must(row && row.signatureType === 2, "GET /orders?address=Safe lists it as type 2", row);
  must(row && getAddress(row.owner) === owner.address, "…with owner = the owner EOA", row?.owner);
  const byOwner = await api(API, `/orders?owner=${owner.address}`);
  must((byOwner.body?.orders ?? []).some((o: any) => o.id === orderId), "GET /orders?owner= lists it too");
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
  const cancelDomain = { chainId: FORK_CHAIN_ID, verifyingContract: getAddress(row.exchange ?? ACTIVE) };
  const strangerCancel = await api(API, `/orders/${orderId}`, {
    method: "DELETE",
    body: {
      address: stranger.address,
      signature: await signCancelOrder({ orderId, deadline }, cancelDomain, stranger),
      deadline: deadline.toString(),
    },
  });
  must(strangerCancel.status === 403, "a cancel signed by someone else is refused (403)", strangerCancel.body);
  const cancelled = await api(API, `/orders/${orderId}`, {
    method: "DELETE",
    body: { address: owner.address, signature: await signCancelOrder({ orderId, deadline }, cancelDomain, owner), deadline: deadline.toString() },
  });
  must(cancelled.status === 200 && cancelled.body.status === "CANCELLED", "the owner's signed cancel answers CANCELLED", cancelled.body);
  await ownerIsUntouched("after the cancel");

  // ── 7 ──
  step(7, "resolve Yes, then redeem through a SafeTx");
  await resolveE2eMarket({ slug: market.slug, outcome: "Yes", api: API, rpc: RPC });
  let denominator = 0n;
  for (let i = 0; i < 60 && denominator === 0n; i++) {
    denominator = await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "payoutDenominator", args: [member.conditionId] });
    if (denominator === 0n) await sleep(1_000);
  }
  must(denominator > 0n, "the payout is on-chain (payoutDenominator > 0)");

  const signFor = (tx: SafeTx, who: PrivateKeyAccount = owner) => who.signTypedData(safeTxTypedData({ safe: SAFE, chainId: FORK_CHAIN_ID, tx }));
  const exec = (tx: SafeTx, signature: Hex, purpose: string, slug?: string) =>
    api(API, "/relayer/safe/exec", { method: "POST", body: { safe: SAFE, tx: safeTxWire(tx), signature, purpose, ...(slug ? { slug } : {}) } });
  let safeNonce = await pc.readContract({ address: SAFE, abi: SafeAbi, functionName: "nonce" });
  const redeemData = encodeFunctionData({
    abi: ctfAbi,
    functionName: "redeemPositions",
    args: [JUSD, zeroHash, member.conditionId, [1n, 2n]],
  });
  const redeemTx = buildSafeTx({ to: CTF, data: redeemData, nonce: safeNonce });

  // Refusals first: each is a 400 before anything is queued or sent.
  const refusals: [string, SafeTx, PrivateKeyAccount, string, RegExp][] = [
    ["a non-zero safeTxGas", { ...redeemTx, safeTxGas: 100_000n }, owner, "redeem", /safeTxGas must be 0/],
    ["a wrong nonce", { ...redeemTx, nonce: safeNonce + 1n }, owner, "redeem", /nonce must be/],
    [
      "a transfer to a stranger",
      buildSafeTx({ to: JUSD, data: encodeFunctionData({ abi: tokenAbi, functionName: "transfer", args: [stranger.address, 1n] }), nonce: safeNonce }),
      owner,
      "withdraw",
      /only back to the owner/,
    ],
    ["a delegatecall to a non-MultiSend", buildSafeTx({ to: JUSD, data: redeemData, operation: 1, nonce: safeNonce }), owner, "approve", /MultiSendCallOnly/],
    ["a stranger's signature", redeemTx, stranger, "redeem", /owners are/],
  ];
  for (const [what, tx, who, purpose, re] of refusals) {
    const r = await exec(tx, await signFor(tx, who), purpose, purpose === "redeem" ? market.slug : undefined);
    must(r.status === 400 && r.body?.code === "rejected" && re.test(String(r.body?.error)), `the relayer refuses ${what} (400)`, r.body);
  }

  const redeemReq = await exec(redeemTx, await signFor(redeemTx), "redeem", market.slug);
  must(redeemReq.status === 200 && typeof redeemReq.body?.jobId === "string", "POST /relayer/safe/exec (redeem) answers {jobId}", redeemReq.body);
  const pending = await api(API, `/redeems/pending?address=${SAFE}`);
  must(pending.status === 200, "GET /redeems/pending?address=Safe answers", pending.body);
  const redeemJob = await waitForJob(redeemReq.body.jobId, { api: API });
  const redeemHash = redeemJob.result?.txHash as Hex;
  must(typeof redeemHash === "string", `the redeem SafeTx mined (${redeemHash})`);
  const redeemRcpt = await pc.getTransactionReceipt({ hash: redeemHash });
  const payouts = parseEventLogs({ abi: ctfAbi, eventName: "PayoutRedemption", logs: redeemRcpt.logs.filter((l) => getAddress(l.address) === CTF) });
  const mine = payouts.find((e) => getAddress(e.args.redeemer) === SAFE && e.args.conditionId.toLowerCase() === member.conditionId.toLowerCase());
  must(mine !== undefined && mine.args.payout > 0n, `PayoutRedemption.redeemer is the Safe, payout ${mine?.args.payout}`);
  must(redeemJob.result?.recorded === true || Number(redeemJob.result?.jusdReceived) > 0, "the relayer recorded the redeem", redeemJob.result);
  const history = await api(API, `/wallet/${SAFE}/history`);
  const redeemRow = (history.body?.history ?? []).find((h: any) => h.side === "REDEEM" && h.marketSlug === market.slug);
  must(redeemRow && redeemRow.txHash?.toLowerCase() === redeemHash.toLowerCase(), "the Safe's history has the REDEEM row", redeemRow);
  must((await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "balanceOf", args: [SAFE, member.yesTokenId] })) === 0n, "the Safe's Yes tokens are burned");
  await ownerIsUntouched("after the redeem");

  // ── 8 ──
  step(8, "withdraw the Safe's jUSD to the owner");
  const safeJusd = await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "balanceOf", args: [SAFE] });
  must(safeJusd > 0n, `the Safe holds ${safeJusd} jUSD (E6)`);
  safeNonce = await pc.readContract({ address: SAFE, abi: SafeAbi, functionName: "nonce" });
  const withdrawTx = buildSafeTx({
    to: JUSD,
    data: encodeFunctionData({ abi: tokenAbi, functionName: "transfer", args: [owner.address, safeJusd] }),
    nonce: safeNonce,
  });
  const withdrawReq = await exec(withdrawTx, await signFor(withdrawTx), "withdraw");
  must(withdrawReq.status === 200, "POST /relayer/safe/exec (withdraw) answers {jobId}", withdrawReq.body);
  const withdrawJob = await waitForJob(withdrawReq.body.jobId, { api: API });
  must(typeof withdrawJob.result?.txHash === "string", `the withdraw SafeTx mined (${withdrawJob.result?.txHash})`);
  must((await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "balanceOf", args: [owner.address] })) === safeJusd, "the owner received all of it");
  must((await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "balanceOf", args: [SAFE] })) === 0n, "the Safe's jUSD is 0");

  // ── 9 ──
  step(9, "the owner never held or spent ETH");
  await ownerIsUntouched("at the end");

  console.log(`\n${passed.length}/${passed.length} checks passed. Safe ${SAFE}, owner ${owner.address}, market ${market.slug}.`);
}

main().catch((e) => {
  console.error(`\nFAILED after ${passed.length} passing checks: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
});
