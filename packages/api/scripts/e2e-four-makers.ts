// verex — the four-maker test on exchange B (dec-02-smart-wallets-spec.md §3 WP14 step 6, §5 "All
// three together", §8 item 9). Run by WP14 inside the erc1271 window, after
// `tsx scripts/set-active-exchange.ts erc1271`, with the bundler up (Alto on :4337,
// VEREX_AA_MODE=bundler) or the API in VEREX_AA_MODE=self-relay.
//
//   tsx scripts/e2e-four-makers.ts [--api http://127.0.0.1:4000] [--rpc http://127.0.0.1:8545]
//
// On ONE e2e-sw-four-* market (binary, registered on B), four makers with fresh keys:
//   E  a plain EOA, type 0. It holds ETH and sends its own approvals on B and its own redeem;
//   V  a 7702 Verex wallet, type 0, 0 ETH. A fresh sponsor key sends V's 7702 authorization
//      (V is then "already upgraded", like a wallet set up earlier for A), and the relayer runs
//      the setup for B WITHOUT an authorization — the §8 item 9 re-setup path, a plain
//      redeemDelegations, not a type-4 tx. A second POST answers 409 alreadySetUp;
//   S  a Safe, type 2 (maker = Safe, signer = its owner), created by the relayer;
//   X  a 4337 HybridDeleGator, type 3 (maker = signer = X, the owner signs B's raw digest),
//      deployed and approved by one sponsored UserOp.
// Inventory: the sponsor splits jUSD into Yes/No on the e2e condition and hands 5 Yes each to E
// and S; every maker gets 100 jUSD from jUSD's open mint. Then four crossing rounds at a price
// strictly inside the MM's spread, so the taker can only fill against the resting maker:
//   1. E rests SELL 5, V BUYs 5   (type 0 maker, type 0 taker via 7702)
//   2. S rests SELL 5, X BUYs 5   (type 2 maker, type 3 taker)
//   3. V rests SELL 3, S BUYs 3   (type 0 maker, type 2 taker)
//   4. X rests SELL 3, E BUYs 3   (type 3 maker, type 0 taker)
// Each round checks: the taker filled exactly the size at that price with one fill, the Trade
// rows pair the taker's and the maker's orders, SETTLE_MATCH confirmed with a tx to B, and the
// on-chain Yes balances moved. Then each maker rests a BUY at 0.02 and cancels it with its
// owner's signature; GET /wallet/:address shows each one's Yes position; the market resolves
// Yes; each maker redeems its own way (E itself, V through the relayer's redeem delegation, S by
// a SafeTx, X by a UserOp) with PayoutRedemption.redeemer == the trading address; and
// GET /wallet/:address/history shows each address's BUY, SELL and REDEEM rows.
//
// What it changes on :8545, all after the T16 fork guard: anvil_setBalance(1 ETH) on two fresh
// keys (the sponsor G and the plain EOA E); transactions from G (V's authorization, jUSD mints,
// the split, Yes transfers) and from E (approvals, redeem); the relayer's setup/create/redeem
// transactions (VEREX_RELAYER_KEY, inside the API); two UserOps from X (paid by VerexPaymaster
// P). Through the API, signed with the operator key (pre-existing, spec §8c item 4): CREATE_GROUP
// for the e2e-sw-four market (none when an OPEN one is reused), four SETTLE_MATCH matchOrders on
// B, and one RESOLVE. Keys are generated in memory and never printed; no key is read from any
// file. It imports nothing from src/ (spec §8 item 7). Owner: WP14.
import {
  createPublicClient,
  createWalletClient,
  encodeFunctionData,
  getAddress,
  hexToBigInt,
  http,
  maxUint256,
  parseAbi,
  parseEther,
  parseEventLogs,
  parseUnits,
  toHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type TransactionReceipt,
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
  DELEGATION_MANAGER,
  DELEGATOR_7702,
  ENTRY_POINT_07,
  HYBRID_IMPL,
  SIMPLE_FACTORY,
  SafeAbi,
  Side,
  SignatureType,
  buildSafeTx,
  buildTemplate,
  createProxyTypedData,
  delegationTypedData,
  designatorFor,
  limitAmountsE6,
  safeTxTypedData,
  signCancelOrder,
  signOrder,
  type DelegationTemplateKind,
  type DelegationTemplateParams,
  type Order,
  type SafeTx,
  type SignedDelegation,
} from "@verex/sdk";
import { DEFAULT_API, createE2eMarket, resolveE2eMarket, waitForJob, type E2eMarketMember } from "./lib/e2e-market";
import { DEFAULT_FORK_RPC, FORK_CHAIN_ID, assertLocalFork, forkRpc, isLoopbackForkUrl } from "./lib/fork-guard";

const E6 = 1_000_000n;
const JUSD_EACH = 100n * E6;
const SPLIT_E6 = 10n * E6;
const ROUND_BIG = 5;
const ROUND_SMALL = 3;
const REST_PRICE = 0.02;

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
  "function splitPosition(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] partition, uint256 amount)",
  "function safeTransferFrom(address from, address to, uint256 id, uint256 value, bytes data)",
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
  "event PayoutRedemption(address indexed redeemer, address indexed collateralToken, bytes32 indexed parentCollectionId, bytes32 conditionId, uint256[] indexSets, uint256 payout)",
]);
const entryPointReadAbi = parseAbi(["function getNonce(address sender, uint192 key) view returns (uint256)"]);

/// The kit's SIGNABLE_USER_OP_TYPED_DATA and stub signature (as e2e-4337.ts and the web use).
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

// ── Output ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;
const jsonBig = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
function check(ok: unknown, label: string, detail?: unknown): boolean {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "  ✓" : "  ✗"} ${label}${!ok && detail !== undefined ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail, jsonBig)}` : ""}`);
  return !!ok;
}
/// A check the later steps depend on: stop the run when it fails.
function must(ok: unknown, label: string, detail?: unknown): void {
  if (!check(ok, label, detail)) throw new Error(`stopping: ${label}`);
}
const step = (n: string, title: string) => console.log(`\n${n}. ${title}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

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

const orderWire = (o: Order) => ({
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

function randomSalt(): bigint {
  return BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex")}`);
}

// ── The 4337 account (built the way packages/web/src/lib/smart-account-4337.ts builds it) ──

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

// ── Makers ──────────────────────────────────────────────────────────────────

interface Maker {
  name: string;
  /// The trading address: the order's maker, the position holder, the history key.
  address: Address;
  /// The EOA that signs orders and cancels (and owns the account).
  owner: PrivateKeyAccount;
  /// The order's `signer` field.
  signer: Address;
  signatureType: SignatureType;
  /// Sent as `owner` in POST /orders (type 3 needs it).
  bodyOwner: boolean;
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const API = argValue("--api", DEFAULT_API);
  const RPC = argValue("--rpc", DEFAULT_FORK_RPC);

  step("0", "fork guard, /config (erc1271 active, aa and relayer served), the e2e-sw-four market");
  const fork = await assertLocalFork(RPC);
  must(true, `fork guard: ${fork.rpcUrl} is ${fork.clientVersion} on ${fork.chainIdHex}`);
  const pc = createPublicClient({ chain: sepolia, transport: http(RPC) }) as PublicClient;
  const conf = await api(API, "/config");
  must(conf.status === 200, "GET /config answers 200", conf.status);
  const c = conf.body;
  must(c.chainId === FORK_CHAIN_ID && typeof c.rpcUrl === "string" && isLoopbackForkUrl(c.rpcUrl), "the API is on the loopback fork");
  must(c.activeExchange === "erc1271", "activeExchange is erc1271 (run set-active-exchange.ts erc1271 first)", c.activeExchange);
  const B = getAddress(c.exchanges?.erc1271 ?? zeroAddress);
  must(B !== zeroAddress && same(c.exchange, B), "/config.exchange is exchange B", c.exchanges);
  must(c.aa?.paymaster, "/config.aa is served", c.aa);
  must(c.relayer?.enabled === true, "the relayer is enabled", c.relayer);
  must(c.safeFactory, "/config.safeFactory is set", c.safeFactory);
  const P = getAddress(c.aa.paymaster);
  const JUSD = getAddress(c.jusd);
  const CTF = getAddress(c.ctf);
  const F = getAddress(c.safeFactory);
  const relayer = getAddress(c.relayer.address);
  const domainB = { chainId: FORK_CHAIN_ID, verifyingContract: B };

  const market = await createE2eMarket({ tag: "four", api: API, rpc: RPC, reuse: true, requireErc1271: true });
  const member: E2eMarketMember = market.members[0]!;
  must(market.kind === "binary" && market.slug.startsWith("e2e-sw-four-"), `market ${market.slug} ${market.reused ? "reused" : "created"} (registered on B)`, market.kind);
  const slug = market.slug;
  const YES = member.yesTokenId;
  const yesOf = (a: Address) => pc.readContract({ address: CTF, abi: ctfAbi, functionName: "balanceOf", args: [a, YES] });
  const jusdOf = (a: Address) => pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "balanceOf", args: [a] });

  // ── 1 ──
  step("1", "fresh keys; the sponsor G and the plain EOA E get 1 ETH (after the fork guard)");
  const G = privateKeyToAccount(generatePrivateKey());
  const E = privateKeyToAccount(generatePrivateKey());
  const V = privateKeyToAccount(generatePrivateKey());
  const SO = privateKeyToAccount(generatePrivateKey());
  const XO = privateKeyToAccount(generatePrivateKey());
  for (const [who, a] of [["G", G.address], ["E", E.address], ["V", V.address], ["Safe owner", SO.address], ["4337 owner", XO.address]] as const) {
    const [code, eth, n] = await Promise.all([pc.getCode({ address: a }), pc.getBalance({ address: a }), pc.getTransactionCount({ address: a })]);
    must((!code || code === "0x") && eth === 0n && n === 0, `${who} ${a} is fresh (no code, 0 ETH, nonce 0)`);
  }
  await assertLocalFork(RPC);
  await forkRpc(RPC, "anvil_setBalance", [G.address, toHex(parseEther("1"))]);
  await forkRpc(RPC, "anvil_setBalance", [E.address, toHex(parseEther("1"))]);
  const gw = createWalletClient({ account: G, chain: sepolia, transport: http(RPC) });
  const ew = createWalletClient({ account: E, chain: sepolia, transport: http(RPC) });
  const mined = async (label: string, hash: Hex): Promise<TransactionReceipt> => {
    const r = await pc.waitForTransactionReceipt({ hash });
    must(r.status === "success", `${label} (${hash})`);
    return r;
  };
  const noEth = async (when: string) => {
    for (const [who, a] of [["V", V.address], ["Safe owner", SO.address], ["4337 owner", XO.address]] as const) {
      check((await pc.getBalance({ address: a })) === 0n, `${who} holds 0 ETH ${when}`);
    }
  };

  // ── 2 ──
  step("2", "E: a plain EOA approves B itself (type 0)");
  await mined("E: jUSD.approve(B, max)", await ew.writeContract({ address: JUSD, abi: tokenAbi, functionName: "approve", args: [B, maxUint256] }));
  await mined("E: CTF.setApprovalForAll(B, true)", await ew.writeContract({ address: CTF, abi: ctfAbi, functionName: "setApprovalForAll", args: [B, true] }));

  // ── 3 ──
  step("3", "V: a 7702 Verex wallet; upgraded by a sponsored authorization, then the relayer's setup for B WITHOUT an authorization (§8 item 9)");
  const authV = await V.signAuthorization({ contractAddress: DELEGATOR_7702, chainId: FORK_CHAIN_ID, nonce: 0 });
  await mined("G sends V's 7702 authorization (type 4, G pays)", await gw.sendTransaction({ to: G.address, authorizationList: [authV] }));
  must((await pc.getCode({ address: V.address }))?.toLowerCase() === designatorFor(DELEGATOR_7702), `V's code is 0xef0100‖${DELEGATOR_7702}`);
  check((await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "allowance", args: [V.address, B] })) === 0n, "V has no jUSD allowance on B yet");
  const vParams: DelegationTemplateParams = { delegator: V.address, delegate: relayer, jusd: JUSD, ctf: CTF, exchange: B };
  const signTemplate = async (kind: DelegationTemplateKind): Promise<SignedDelegation> => {
    const d = buildTemplate(kind, vParams);
    return { ...d, signature: await V.signTypedData(delegationTypedData(d, FORK_CHAIN_ID)) };
  };
  const delegations = [await signTemplate("jusdApprove"), await signTemplate("ctfApprove")];
  const vSetup = await api(API, "/relayer/7702/setup", { method: "POST", body: { user: V.address, delegations } });
  must(vSetup.status === 200 && typeof vSetup.body?.jobId === "string", "POST /relayer/7702/setup (no authorization) answers {jobId}", vSetup);
  const vSetupJob = await waitForJob(vSetup.body.jobId, { api: API });
  const vSetupTx = await pc.getTransaction({ hash: vSetupJob.result?.txHash as Hex });
  check(vSetupTx.type !== "eip7702" && same(vSetupTx.from, relayer) && same(vSetupTx.to, DELEGATION_MANAGER), `the setup is a plain ${vSetupTx.type} redeemDelegations from the relayer to the DM`, { type: vSetupTx.type, from: vSetupTx.from, to: vSetupTx.to });
  must((await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "allowance", args: [V.address, B] })) === maxUint256, "jUSD allowance(V → B) is max");
  must(await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "isApprovedForAll", args: [V.address, B] }), "CTF isApprovedForAll(V, B)");
  const vAgain = await api(API, "/relayer/7702/setup", { method: "POST", body: { user: V.address, delegations } });
  check(vAgain.status === 409 && vAgain.body?.conflict === "alreadySetUp", "a second setup POST for B answers 409 alreadySetUp (nothing queued)", vAgain);

  // ── 4 ──
  step("4", "S: a Safe created by the relayer (type 2)");
  const SAFE = getAddress(await pc.readContract({ address: F, abi: parseAbi(["function computeProxyAddress(address owner) view returns (address)"]), functionName: "computeProxyAddress", args: [SO.address] }));
  const created = await api(API, "/relayer/safe/create", {
    method: "POST",
    body: { owner: SO.address, signature: await SO.signTypedData(createProxyTypedData({ factory: F, chainId: FORK_CHAIN_ID })) },
  });
  must(created.status === 200 && same(created.body?.safe, SAFE), "POST /relayer/safe/create answers {jobId, safe}", created.body);
  await waitForJob(created.body.jobId, { api: API });
  must(((await pc.getCode({ address: SAFE })) ?? "0x").length > 2, `the Safe ${SAFE} has code`);
  must(same(await pc.readContract({ address: B, abi: CTFExchangeAbi, functionName: "getSafeAddress", args: [SO.address] }), SAFE), "B.getSafeAddress(owner) is the Safe");
  must((await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "allowance", args: [SAFE, B] })) === maxUint256, "jUSD allowance(Safe → B) is max");
  must(await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "isApprovedForAll", args: [SAFE, B] }), "CTF isApprovedForAll(Safe, B)");

  // ── 5 ──
  step("5", "X: a 4337 account, deployed and approved by one sponsored UserOp (type 3)");
  const xAccount = await hybridAccount(pc, XO);
  const X = xAccount.address;
  const bundler = createBundlerClient({
    account: xAccount,
    client: pc,
    pollingInterval: 1_000,
    transport: http(`${API}/aa/bundler`, { retryCount: 0 }),
    paymaster: createPaymasterClient({ transport: http(`${API}/aa/paymaster`, { retryCount: 0 }) }),
    paymasterContext: { owner: XO.address },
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
    must(same(receipt.paymaster, P), `${label}: paid by VerexPaymaster P`, receipt.paymaster);
    return receipt;
  };
  await sendOp("X enable trading", [
    { to: JUSD, data: encodeFunctionData({ abi: tokenAbi, functionName: "approve", args: [B, maxUint256] }) },
    { to: CTF, data: encodeFunctionData({ abi: ctfAbi, functionName: "setApprovalForAll", args: [B, true] }) },
  ]);
  must((await pc.readContract({ address: JUSD, abi: tokenAbi, functionName: "allowance", args: [X, B] })) === maxUint256, `X ${X}: jUSD allowance(X → B) is max`);
  must(await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "isApprovedForAll", args: [X, B] }), "CTF isApprovedForAll(X, B)");
  await noEth("after the four setups");

  // ── 6 ──
  step("6", "inventory: 100 jUSD each from the open mint; G splits jUSD and gives 5 Yes each to E and the Safe");
  for (const [who, a] of [["E", E.address], ["V", V.address], ["the Safe", SAFE], ["X", X]] as const) {
    await mined(`G minted 100 jUSD to ${who}`, await gw.writeContract({ address: JUSD, abi: tokenAbi, functionName: "mint", args: [a, JUSD_EACH] }));
  }
  await mined("G minted 10 jUSD to itself", await gw.writeContract({ address: JUSD, abi: tokenAbi, functionName: "mint", args: [G.address, SPLIT_E6] }));
  await mined("G: jUSD.approve(CTF)", await gw.writeContract({ address: JUSD, abi: tokenAbi, functionName: "approve", args: [CTF, SPLIT_E6] }));
  await mined(
    "G: CTF.splitPosition(10 jUSD → 10 Yes + 10 No)",
    await gw.writeContract({ address: CTF, abi: ctfAbi, functionName: "splitPosition", args: [JUSD, zeroHash, member.conditionId, [1n, 2n], SPLIT_E6] }),
  );
  for (const [who, a] of [["E", E.address], ["the Safe", SAFE]] as const) {
    await mined(`G sent 5 Yes to ${who}`, await gw.writeContract({ address: CTF, abi: ctfAbi, functionName: "safeTransferFrom", args: [G.address, a, YES, 5n * E6, "0x"] }));
  }
  must((await yesOf(E.address)) === 5n * E6 && (await yesOf(SAFE)) === 5n * E6, "E and the Safe each hold 5 Yes");

  const makers: Record<"E" | "V" | "S" | "X", Maker> = {
    E: { name: "E (EOA, type 0)", address: E.address, owner: E, signer: E.address, signatureType: SignatureType.EOA, bodyOwner: false },
    V: { name: "V (7702, type 0)", address: V.address, owner: V, signer: V.address, signatureType: SignatureType.EOA, bodyOwner: false },
    S: { name: "S (Safe, type 2)", address: SAFE, owner: SO, signer: SO.address, signatureType: SignatureType.POLY_GNOSIS_SAFE, bodyOwner: false },
    X: { name: "X (4337, type 3)", address: X, owner: XO, signer: X, signatureType: SignatureType.POLY_1271, bodyOwner: true },
  };
  const place = async (m: Maker, side: "BUY" | "SELL", shares: number, price: number) => {
    const sizeE6 = parseUnits(shares.toFixed(6), 6);
    const { makerAmount, takerAmount } = limitAmountsE6(side, sizeE6, price);
    const nonce = await pc.readContract({ address: B, abi: CTFExchangeAbi, functionName: "nonces", args: [m.address] });
    const unsigned: Order = {
      salt: randomSalt(),
      maker: m.address,
      signer: m.signer,
      taker: zeroAddress,
      tokenId: YES,
      makerAmount,
      takerAmount,
      expiration: 0n,
      nonce,
      feeRateBps: 0n,
      side: side === "BUY" ? Side.BUY : Side.SELL,
      signatureType: m.signatureType,
      signature: "0x",
    };
    const signed = await signOrder(unsigned, domainB, m.owner);
    return api(API, "/orders", {
      method: "POST",
      body: { slug, outcome: "Yes", side, type: "limit", amount: shares, price, signedOrder: orderWire(signed), ...(m.bodyOwner ? { owner: m.owner.address } : {}) },
    });
  };
  /// A price strictly inside the MM's Yes spread, so a crossing BUY can only meet our resting SELL.
  const insidePrice = async (): Promise<number> => {
    const book = await api(API, `/markets/${slug}/book?outcome=Yes`);
    const bid = Number(book.body?.bids?.[0]?.price ?? 0);
    const ask = Number(book.body?.asks?.[0]?.price ?? 1);
    const cents: number[] = [];
    for (let p = Math.round(bid * 100) + 1; p < Math.round(ask * 100); p++) cents.push(p);
    must(cents.length > 0, `the MM's Yes spread has an inside price (bid ${bid}, ask ${ask})`, book.body);
    return cents[Math.floor((cents.length - 1) / 2)]! / 100;
  };

  // ── 7 ──
  step("7", "four crossing rounds on B: every kind is the resting maker once and the taker once");
  const rounds: [keyof typeof makers, keyof typeof makers, number][] = [
    ["E", "V", ROUND_BIG],
    ["S", "X", ROUND_BIG],
    ["V", "S", ROUND_SMALL],
    ["X", "E", ROUND_SMALL],
  ];
  for (const [sellerKey, buyerKey, shares] of rounds) {
    const seller = makers[sellerKey];
    const buyer = makers[buyerKey];
    console.log(`  — ${seller.name} rests a SELL, ${buyer.name} crosses it`);
    const p = await insidePrice();
    const [sellerYes0, buyerYes0] = [await yesOf(seller.address), await yesOf(buyer.address)];
    const sell = await place(seller, "SELL", shares, p);
    must(sell.status === 200 && sell.body?.totalTokens === 0 && sell.body?.restingSize === shares, `${seller.name}: SELL ${shares} @ ${p} accepted and rests`, sell.body);
    const buy = await place(buyer, "BUY", shares, p);
    must(buy.status === 200 && buy.body?.totalTokens === shares && buy.body?.restingSize === 0, `${buyer.name}: BUY ${shares} @ ${p} accepted and filled`, buy.body);
    check(buy.body.fills?.length === 1 && Number(buy.body.fills[0].price) === p, "…in one fill at the inside price (the MM was never touched)", buy.body.fills);
    const trades = await api(API, `/markets/${slug}/trades`);
    const pair = (trades.body?.trades ?? []).filter((t: any) => t.takerOrderId === buy.body.orderId);
    check(
      pair.length === 2 && pair.every((t: any) => t.makerOrderId === sell.body.orderId) &&
        pair.some((t: any) => same(t.user, buyer.address) && t.side === "BUY") && pair.some((t: any) => same(t.user, seller.address) && t.side === "SELL"),
      "the Trade rows pair the buyer's order with the seller's (BUY for the buyer, SELL for the seller)",
      pair,
    );
    const job = await waitForJob(buy.body.jobId, { api: API });
    const settleTx = job.result?.txHashes?.[0] as Hex | undefined;
    must(typeof settleTx === "string", "SETTLE_MATCH confirmed", job.result);
    const tx = await pc.getTransaction({ hash: settleTx! });
    check(same(tx.to, B), `matchOrders went to B (${settleTx})`, tx.to);
    const [sellerYes1, buyerYes1] = [await yesOf(seller.address), await yesOf(buyer.address)];
    const moved = BigInt(shares) * E6;
    check(sellerYes0 - sellerYes1 === moved && buyerYes1 - buyerYes0 === moved, `${shares} Yes moved on-chain from ${seller.name} to ${buyer.name}`, { sellerYes0, sellerYes1, buyerYes0, buyerYes1 });
  }
  await noEth("after the rounds");

  // ── 8 ──
  step("8", "each maker rests a BUY at 0.02 and cancels it with its owner's signature");
  for (const m of Object.values(makers)) {
    const rest = await place(m, "BUY", ROUND_BIG, REST_PRICE);
    must(rest.status === 200 && rest.body?.restingSize > 0, `${m.name}: BUY ${ROUND_BIG} @ ${REST_PRICE} rests`, rest.body);
    const id: string = rest.body.orderId;
    const listed = await api(API, `/orders?address=${m.address}`);
    const row = (listed.body?.orders ?? []).find((o: any) => o.id === id);
    check(row && row.signatureType === m.signatureType && same(row.exchange, B) && same(row.owner, m.owner.address) && row.parked === false, "…listed by GET /orders?address= with its type, exchange B, owner, not parked", row);
    const byOwner = await api(API, `/orders?owner=${m.owner.address}`);
    check((byOwner.body?.orders ?? []).some((o: any) => o.id === id), "…and by GET /orders?owner=");
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
    const signature = await signCancelOrder({ orderId: id, deadline }, domainB, m.owner);
    const cancelled = await api(API, `/orders/${id}`, { method: "DELETE", body: { address: m.owner.address, signature, deadline: deadline.toString() } });
    check(cancelled.status === 200 && cancelled.body?.status === "CANCELLED", `${m.name}: the owner's signed cancel → CANCELLED`, cancelled.body);
  }

  // ── 9 ──
  step("9", "the portfolio (GET /wallet/:address) shows each trading address's Yes position");
  const expectYes: Record<string, number> = { E: ROUND_SMALL, V: ROUND_BIG - ROUND_SMALL, S: ROUND_SMALL, X: ROUND_BIG - ROUND_SMALL };
  for (const [k, m] of Object.entries(makers)) {
    const w = await api(API, `/wallet/${m.address}`);
    const pos = (w.body?.positions ?? []).find((x: any) => x.slug === slug && x.outcome === "Yes");
    check(w.status === 200 && same(w.body?.address, m.address) && pos && Math.abs(pos.tokens - expectYes[k]!) < 1e-6, `${m.name} ${m.address}: ${pos?.tokens} Yes on ${slug}`, w.body);
  }

  // ── 10 ──
  step("10", "resolve Yes (operator route), then each maker redeems its own way");
  await resolveE2eMarket({ slug, outcome: "Yes", api: API, rpc: RPC });
  let denominator = 0n;
  for (let i = 0; i < 60 && denominator === 0n; i++) {
    denominator = await pc.readContract({ address: CTF, abi: ctfAbi, functionName: "payoutDenominator", args: [member.conditionId] });
    if (denominator === 0n) await sleep(1_000);
  }
  must(denominator > 0n, "the payout is on-chain");
  const redeemData = encodeFunctionData({ abi: ctfAbi, functionName: "redeemPositions", args: [JUSD, zeroHash, member.conditionId, [1n, 2n]] });
  const payoutTo = (logs: TransactionReceipt["logs"], who: Address) =>
    parseEventLogs({ abi: ctfAbi, eventName: "PayoutRedemption", logs: logs.filter((l) => same(l.address, CTF)) }).find(
      (e) => same(e.args.redeemer, who) && e.args.conditionId.toLowerCase() === member.conditionId.toLowerCase() && e.args.payout > 0n,
    );
  const redeemTx: Record<string, Hex> = {};

  // E: its own transaction, then reported.
  const eR = await mined("E: CTF.redeemPositions (sent by E)", await ew.sendTransaction({ to: CTF, data: redeemData }));
  check(payoutTo(eR.logs, E.address), "PayoutRedemption.redeemer == E");
  const eRep = await api(API, "/redeem", { method: "POST", body: { slug, address: E.address, txHash: eR.transactionHash } });
  check(eRep.status === 200 && eRep.body?.jusdReceived > 0, `POST /redeem records E's (${eRep.body?.jusdReceived} jUSD)`, eRep.body);
  redeemTx.E = eR.transactionHash;

  // V: the relayer, with V's pinned redeem delegation.
  const vRed = await api(API, "/relayer/7702/redeem", { method: "POST", body: { user: V.address, delegation: await signTemplate("redeem"), slug } });
  must(vRed.status === 200 && typeof vRed.body?.jobId === "string", "POST /relayer/7702/redeem answers {jobId}", vRed);
  const vJob = await waitForJob(vRed.body.jobId, { api: API });
  const vR = await pc.getTransactionReceipt({ hash: vJob.result?.txHash as Hex });
  check(payoutTo(vR.logs, V.address) && vJob.result?.recorded === true, "PayoutRedemption.redeemer == V, recorded by the relayer job", vJob.result);
  redeemTx.V = vR.transactionHash;

  // S: a SafeTx through the relayer.
  const safeNonce = await pc.readContract({ address: SAFE, abi: SafeAbi, functionName: "nonce" });
  const sTx: SafeTx = buildSafeTx({ to: CTF, data: redeemData, nonce: safeNonce });
  const sRed = await api(API, "/relayer/safe/exec", {
    method: "POST",
    body: { safe: SAFE, tx: JSON.parse(JSON.stringify(sTx, jsonBig)), signature: await SO.signTypedData(safeTxTypedData({ safe: SAFE, chainId: FORK_CHAIN_ID, tx: sTx })), purpose: "redeem", slug },
  });
  must(sRed.status === 200 && typeof sRed.body?.jobId === "string", "POST /relayer/safe/exec (redeem) answers {jobId}", sRed.body);
  const sJob = await waitForJob(sRed.body.jobId, { api: API });
  const sR = await pc.getTransactionReceipt({ hash: sJob.result?.txHash as Hex });
  check(payoutTo(sR.logs, SAFE), "PayoutRedemption.redeemer == the Safe", sJob.result);
  redeemTx.S = sR.transactionHash;

  // X: a UserOp, then reported with the bundle tx.
  const xR = await sendOp("X redeem", [{ to: CTF, data: redeemData }]);
  check(payoutTo(xR.receipt.logs, X), "PayoutRedemption.redeemer == X");
  const xRep = await api(API, "/redeem", { method: "POST", body: { slug, address: X, txHash: xR.receipt.transactionHash } });
  check(xRep.status === 200 && xRep.body?.jusdReceived > 0, `POST /redeem records X's (${xRep.body?.jusdReceived} jUSD)`, xRep.body);
  redeemTx.X = xR.receipt.transactionHash;

  // ── 11 ──
  step("11", "history (GET /wallet/:address/history): each address has its BUY, SELL and REDEEM rows; no Yes left");
  for (const [k, m] of Object.entries(makers)) {
    const h = await api(API, `/wallet/${m.address}/history`);
    const rows = (h.body?.history ?? []).filter((r: any) => r.marketSlug === slug);
    const sides = rows.map((r: any) => r.side).sort();
    const redeemRow = rows.find((r: any) => r.side === "REDEEM");
    check(
      sides.join(",") === "BUY,REDEEM,SELL" && same(redeemRow?.txHash, redeemTx[k]),
      `${m.name}: history ${sides.join(",")}, REDEEM tx ${redeemRow?.txHash?.slice(0, 10)}…`,
      rows,
    );
    check((await yesOf(m.address)) === 0n, `${m.name}: Yes tokens burned`);
    console.log(`    ${m.name} ${m.address}: ${Number(await jusdOf(m.address)) / 1e6} jUSD`);
  }
  await noEth("at the end");
  check((await pc.getTransactionCount({ address: SO.address })) === 0 && (await pc.getTransactionCount({ address: XO.address })) === 0, "the Safe and 4337 owners never sent a transaction");

  const rs = await api(API, "/relayer/status");
  console.log(`\n  relayer/paymaster budget: spent24hWei ${rs.body?.spent24hWei}, left ${rs.body?.dailyBudgetLeftWei}`);
  console.log(`  E ${E.address} · V ${V.address} · Safe ${SAFE} (owner ${SO.address}) · X ${X} (owner ${XO.address}) · market ${slug}`);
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
