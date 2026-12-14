// Design A in the browser (lib/smart-account-7702.ts and the 7702 adapter,
// spec dec-02 WP11): the Verex wallet's key signs only Verex's pinned
// delegation templates — a tampered spender, target, delegate or collateral
// is refused before the key is touched — and only 7702 authorizations for the
// Sepolia fork or the Jayverse devnet (never chainId 0) to Verex's DeleGator.
// Also: the EIP-5792 probe, the provider's one-batch setup (P1) and its
// fallback, the relayed setup and redeem (P2), and the stored redeem
// delegation.
//
// The web has no test runner of its own; borrow the API's tsx:
//   cd packages/web && ../api/node_modules/.bin/tsx --test test/delegation-template.test.ts
//
// Offline: fresh throwaway keys, fake chain reads, a stubbed fetch and an
// in-memory localStorage. ES2017 target: no bigint literals.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createWalletClient,
  custom,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  http,
  maxUint256,
  pad,
  parseAbi,
  recoverTypedDataAddress,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type WalletClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { recoverAuthorizationAddress } from "viem/utils";
import {
  DELEGATOR_7702,
  JAYVERSE_DEVNET_ID,
  allowedCalldataCaveat,
  allowedTargetsCaveat,
  buildTemplate,
  delegationTypedData,
  designatorFor,
  exactCalldataCaveat,
  templateMismatch,
  type Caveat,
  type Delegation,
  type DelegationTemplateKind,
  type SignedDelegation,
} from "@verex/sdk";

import type { ApiConfig } from "../src/lib/api";
import {
  DelegationRefusedError,
  SEPOLIA_FORK_CHAIN_ID,
  SMART_ACCOUNT_CHAIN_IDS,
  approvalCalls,
  atomicCapability,
  ensureRedeemDelegation,
  isAtomicUnsupportedError,
  localDelegationKey,
  parseAtomicStatus,
  pinnedTemplateParams,
  readStoredRedeemDelegation,
  signPinnedDelegation,
  signUpgradeAuthorization,
} from "../src/lib/smart-account-7702";
import type { TradingAccount } from "../src/lib/trading-account";
import type { ReadySigner } from "../src/lib/wallet-signing";
import { WalletStepError } from "../src/lib/wallets";
import { adapterFor, eoaAdapter, kindConfig, type KindContext, type SetupProgress } from "../src/lib/wallet-kinds";

const CHAIN_ID = SEPOLIA_FORK_CHAIN_ID;
const EXCHANGE_A = getAddress("0x5CDb61BbEB1251637811776Dc336df5ae6893cE6");
const EXCHANGE_B = getAddress("0xADdFC5A8e081398bC233f26A6616fa98B21F3F38");
const CTF = getAddress("0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc");
const JUSD = getAddress("0x9aAE996165b442F77405381fD520F5f5875a79eC");
const DEAD = getAddress("0x000000000000000000000000000000000000dead");

// Fresh throwaway keys (spec T17). The relayer and the attacker are only addresses.
const U: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
const OTHER: PrivateKeyAccount = privateKeyToAccount(generatePrivateKey());
const RELAYER: Address = privateKeyToAccount(generatePrivateKey()).address;
const ATTACKER: Address = privateKeyToAccount(generatePrivateKey()).address;

const CONFIG: ApiConfig = {
  chainId: CHAIN_ID,
  exchange: EXCHANGE_A,
  ctf: CTF,
  jusd: JUSD,
  rpcUrl: "http://127.0.0.1:8545",
  tradingEnabled: true,
  umaAvailable: false,
  umaAdapter: null,
  activeExchange: "legacy",
  exchanges: { legacy: EXCHANGE_A, erc1271: EXCHANGE_B },
  relayer: { address: RELAYER, enabled: true, dailyBudgetLeftWei: "1000000000000000000" },
  localWalletAllowed: true,
};
const KIND_CONFIG = kindConfig(CONFIG)!;
const PARAMS = pinnedTemplateParams(CONFIG, U.address);

const erc = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
]);

/// A key whose typed-data signatures are counted, to prove a refusal never reached it.
function countingKey(acct: PrivateKeyAccount = U) {
  let signed = 0;
  const account = {
    address: acct.address,
    async signTypedData(typed: unknown) {
      signed++;
      return acct.signTypedData(typed as Parameters<PrivateKeyAccount["signTypedData"]>[0]);
    },
  } as Pick<LocalAccount, "address" | "signTypedData">;
  return { account, signed: () => signed };
}

const withCaveat = (d: Delegation, i: number, c: Caveat): Delegation => ({
  ...d,
  caveats: d.caveats.map((old, j) => (j === i ? c : old)),
});

class MemoryStorage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  key(i: number) {
    return Array.from(this.m.keys())[i] ?? null;
  }
  getItem(k: string) {
    return this.m.has(k) ? this.m.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, String(v));
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  clear() {
    this.m.clear();
  }
}
function freshStorage(): MemoryStorage {
  const s = new MemoryStorage();
  Object.defineProperty(globalThis, "localStorage", { value: s, configurable: true, writable: true });
  return s;
}

async function recoversTo(d: SignedDelegation): Promise<Address> {
  return recoverTypedDataAddress({ ...delegationTypedData(d, CHAIN_ID), signature: d.signature });
}

// ── The pinned templates ────────────────────────────────────────────────────

test("the web refuses to sign a tampered spender (and every other tampered template) before the key is touched", async () => {
  const jusd = buildTemplate("jusdApprove", PARAMS);
  const ctf = buildTemplate("ctfApprove", PARAMS);
  const redeem = buildTemplate("redeem", PARAMS);
  const approveAttacker = encodeFunctionData({ abi: erc, functionName: "approve", args: [ATTACKER, maxUint256] });
  const operatorAttacker = encodeFunctionData({ abi: erc, functionName: "setApprovalForAll", args: [ATTACKER, true] });
  const cases: [DelegationTemplateKind, Delegation, RegExp][] = [
    ["jusdApprove", withCaveat(jusd, 3, exactCalldataCaveat(approveAttacker)), /caveat 3: unexpected terms/],
    ["jusdApprove", withCaveat(jusd, 0, allowedTargetsCaveat([ATTACKER])), /caveat 0: unexpected terms/],
    ["jusdApprove", { ...jusd, delegate: ATTACKER }, /unexpected delegate/],
    ["jusdApprove", { ...jusd, salt: "0x01" }, /salt must be 0/],
    ["jusdApprove", ctf, /caveat 0: unexpected terms/],
    ["ctfApprove", withCaveat(ctf, 3, exactCalldataCaveat(operatorAttacker)), /caveat 3: unexpected terms/],
    ["redeem", withCaveat(redeem, 3, allowedCalldataCaveat(4, pad(ATTACKER, { size: 32 }))), /caveat 3: unexpected terms/],
    ["redeem", { ...redeem, caveats: redeem.caveats.slice(0, 4) }, /expected 5 caveats/],
  ];
  for (const [kind, delegation, re] of cases) {
    const key = countingKey();
    await assert.rejects(
      signPinnedDelegation({ account: key.account, delegation, kind, params: PARAMS, chainId: CHAIN_ID }),
      (e: unknown) => e instanceof DelegationRefusedError && re.test(e.message),
      `${kind}: ${re}`,
    );
    assert.equal(key.signed(), 0, `${kind} ${re}: the key must not sign`);
  }
  // Another chain, or a key that isn't the delegator.
  const key = countingKey();
  await assert.rejects(signPinnedDelegation({ account: key.account, delegation: jusd, kind: "jusdApprove", params: PARAMS, chainId: 1 }), DelegationRefusedError);
  await assert.rejects(
    signPinnedDelegation({ account: countingKey(OTHER).account, delegation: jusd, kind: "jusdApprove", params: PARAMS, chainId: CHAIN_ID }),
    /not this key's address/,
  );
  assert.equal(key.signed(), 0);
});

test("a /config whose exchange isn't the active one, or without a sound relayer, gives no template parameters", () => {
  assert.deepEqual(PARAMS, { delegator: U.address, delegate: RELAYER, jusd: JUSD, ctf: CTF, exchange: EXCHANGE_A });
  // The approvals' spender comes from /config.exchange: it must be the active one of /config.exchanges.
  assert.throws(() => pinnedTemplateParams({ ...CONFIG, exchange: ATTACKER }, U.address), /refusing to approve .* not the active exchange/);
  assert.throws(() => pinnedTemplateParams({ ...CONFIG, exchange: EXCHANGE_B }, U.address), /not the active exchange/);
  assert.equal(pinnedTemplateParams({ ...CONFIG, exchange: EXCHANGE_B, activeExchange: "erc1271" }, U.address).exchange, EXCHANGE_B);
  assert.throws(() => pinnedTemplateParams({ ...CONFIG, relayer: null }, U.address), /no relayer/);
  assert.throws(() => pinnedTemplateParams({ ...CONFIG, relayer: { address: U.address, enabled: true, dailyBudgetLeftWei: "1" } }, U.address), /relayer can't be the user/);
  assert.throws(() => pinnedTemplateParams({ ...CONFIG, relayer: { address: EXCHANGE_A, enabled: true, dailyBudgetLeftWei: "1" } }, U.address), /relayer can't be the exchange/);
});

test("the genuine templates sign, recover to the key, and pass the same check the API runs", async () => {
  for (const kind of ["jusdApprove", "ctfApprove", "redeem"] as const) {
    const signed = await signPinnedDelegation({ account: U, delegation: buildTemplate(kind, PARAMS), kind, params: PARAMS, chainId: CHAIN_ID });
    assert.deepEqual({ ...signed, signature: "0x" }, buildTemplate(kind, PARAMS));
    assert.match(signed.signature, /^0x[0-9a-f]{130}$/);
    assert.equal(await recoversTo(signed), U.address);
    assert.equal(templateMismatch(signed, kind, PARAMS), null);
  }
});

// ── The 7702 authorization ──────────────────────────────────────────────────

test("the upgrade authorization: never chainId 0, only the fork, only Verex's DeleGator, the user's pending nonce", async () => {
  const asked: unknown[] = [];
  const pc = {
    async getTransactionCount(a: unknown) {
      asked.push(a);
      return 7;
    },
  } as unknown as PublicClient;
  await assert.rejects(signUpgradeAuthorization({ account: U, publicClient: pc, chainId: 0 }), /chainId 0 is valid on every chain/);
  await assert.rejects(signUpgradeAuthorization({ account: U, publicClient: pc, chainId: 1 }), /only for chain 11155111/);
  await assert.rejects(signUpgradeAuthorization({ account: U, publicClient: pc, chainId: CHAIN_ID, delegator: DEAD }), /refusing to delegate to/);
  assert.equal(asked.length, 0, "a refusal reads nothing");

  const auth = await signUpgradeAuthorization({ account: U, publicClient: pc, chainId: CHAIN_ID });
  assert.deepEqual(asked, [{ address: U.address, blockTag: "pending" }]);
  assert.equal(auth.chainId, CHAIN_ID);
  assert.equal(auth.nonce, 7);
  assert.equal(getAddress(auth.address), DELEGATOR_7702);
  assert.equal(await recoverAuthorizationAddress({ authorization: auth }), U.address);
});

test("the Jayverse devnet is a smart-account chain too (spec §9 D11): it signs there, and still nowhere else", async () => {
  // The devnet forks Sepolia, so the DeleGator and DelegationManager are the same contracts at the same addresses.
  assert.deepEqual(SMART_ACCOUNT_CHAIN_IDS, [SEPOLIA_FORK_CHAIN_ID, JAYVERSE_DEVNET_ID]);
  const pc = { getTransactionCount: async () => 0 } as unknown as PublicClient;
  const auth = await signUpgradeAuthorization({ account: U, publicClient: pc, chainId: JAYVERSE_DEVNET_ID });
  assert.equal(auth.chainId, JAYVERSE_DEVNET_ID);
  assert.equal(await recoverAuthorizationAddress({ authorization: auth }), U.address);
  for (const kind of ["jusdApprove", "ctfApprove", "redeem"] as const) {
    const signed = await signPinnedDelegation({ account: U, delegation: buildTemplate(kind, PARAMS), kind, params: PARAMS, chainId: JAYVERSE_DEVNET_ID });
    const signer = await recoverTypedDataAddress({ ...delegationTypedData(signed, JAYVERSE_DEVNET_ID), signature: signed.signature });
    assert.equal(signer, U.address, kind);
    // Signed for the devnet, it is not a fork signature.
    assert.notEqual(await recoversTo(signed), U.address, kind);
  }
  // Plain anvil (31337), real chains and 0 stay refused, before the key is touched.
  for (const chainId of [31337, 1, 84532]) {
    const key = countingKey();
    await assert.rejects(
      signPinnedDelegation({ account: key.account, delegation: buildTemplate("jusdApprove", PARAMS), kind: "jusdApprove", params: PARAMS, chainId }),
      /only for chain 11155111 or 313370/,
    );
    await assert.rejects(signUpgradeAuthorization({ account: U, publicClient: pc, chainId }), /only for chain 11155111 or 313370/);
    assert.equal(key.signed(), 0);
  }
  await assert.rejects(signUpgradeAuthorization({ account: U, publicClient: pc, chainId: 0 }), /chainId 0 is valid on every chain/);
});

// ── EIP-5792 ────────────────────────────────────────────────────────────────

test("wallet_getCapabilities: the atomic status for the fork's chain, cached, and errors mean 'one by one'", async () => {
  assert.equal(parseAtomicStatus({ "0xaa36a7": { atomic: { status: "ready" } } }, CHAIN_ID), "ready");
  assert.equal(parseAtomicStatus({ "0xAA36A7": { atomic: { status: "supported" } } }, CHAIN_ID), "supported");
  assert.equal(parseAtomicStatus({ "0x0": { atomic: { status: "supported" } } }, CHAIN_ID), "supported");
  assert.equal(parseAtomicStatus({ "0xaa36a7": { atomicBatch: { supported: true } } }, CHAIN_ID), "supported");
  assert.equal(parseAtomicStatus({ "0x1": { atomic: { status: "ready" } } }, CHAIN_ID), "unsupported");
  assert.equal(parseAtomicStatus({}, CHAIN_ID), "unsupported");
  assert.equal(parseAtomicStatus(null, CHAIN_ID), undefined);

  const calls: unknown[] = [];
  const wallet = {
    async request(args: { method: string; params?: unknown }) {
      calls.push(args);
      return { "0xaa36a7": { atomic: { status: "ready" } } };
    },
  };
  const owner = privateKeyToAccount(generatePrivateKey()).address;
  assert.equal(await atomicCapability(wallet, owner, CHAIN_ID), "ready");
  assert.equal(await atomicCapability(wallet, owner, CHAIN_ID), "ready");
  assert.deepEqual(calls, [{ method: "wallet_getCapabilities", params: [owner, ["0xaa36a7"]] }], "one ask, then the cache");

  const refusing = (code?: number) => ({
    async request(): Promise<unknown> {
      throw Object.assign(new Error("nope"), code === undefined ? {} : { code });
    },
  });
  for (const code of [-32601, 4100, 4200, 5760]) assert.equal(await atomicCapability(refusing(code), owner, CHAIN_ID), "unsupported");
  assert.equal(await atomicCapability(refusing(), owner, CHAIN_ID), undefined);
});

// ── Which adapter, and what stays the plain wallet's ────────────────────────

function account(owner: Address, deployed = true): TradingAccount {
  return { kind: "7702", owner, address: owner, deployed, delegate: null };
}

test("provider wallets: signOrder, signCancel and redeem are the plain wallet's own functions, batching or not", () => {
  for (const caps of [{ owner: "provider" as const }, { owner: "provider" as const, atomic: "unsupported" as const }]) {
    const a = adapterFor(account(U.address), caps);
    assert.equal(a.kind, "7702");
    for (const step of ["needsSetup", "setup", "signOrder", "signCancel", "redeem"] as const) assert.equal(a[step], eoaAdapter[step], step);
  }
  for (const atomic of ["ready", "supported"] as const) {
    for (const acct of [{ ...account(U.address), kind: "eoa" as const }, account(U.address)]) {
      const a = adapterFor(acct, { owner: "provider", atomic });
      assert.equal(a.kind, "7702");
      assert.equal(a.gasless, false);
      for (const step of ["needsSetup", "signOrder", "signCancel", "redeem"] as const) assert.equal(a[step], eoaAdapter[step], `${atomic} ${step}`);
      assert.notEqual(a.setup, eoaAdapter.setup, "the one-batch setup");
    }
  }
  const local = adapterFor(account(U.address, false), { owner: "local" });
  assert.deepEqual([local.kind, local.signatureType, local.gasless], ["7702", 0, true]);
  assert.equal(local.signOrder, eoaAdapter.signOrder);
  assert.equal(local.signCancel, eoaAdapter.signCancel);
});

function providerCtx(walletClient: WalletClient, publicClient: PublicClient): KindContext {
  const tradingAccount = { ...account(U.address), kind: "eoa" as const };
  const signer: ReadySigner = {
    config: KIND_CONFIG,
    domain: { chainId: CHAIN_ID, verifyingContract: EXCHANGE_A },
    walletClient,
    publicClient,
    owner: { kind: "provider", rdns: "xyz.jaylabs.jayverse.testwallet", address: U.address },
    tradingAccount,
  };
  return { config: KIND_CONFIG, tradingAccount, signer, publicClient };
}

const FORK_CHAIN = {
  id: CHAIN_ID,
  name: "Sepolia fork",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } },
} as const;

test("P1: a batching provider sets up with ONE atomic wallet_sendCalls of approve(exchange, max) + setApprovalForAll(exchange, true)", async () => {
  const requests: { method: string; params?: unknown }[] = [];
  const hash = `0x${"ab".repeat(32)}` as Hex;
  const wallet = {
    async request(args: { method: string; params?: unknown }) {
      requests.push(args);
      if (args.method === "wallet_sendCalls") return { id: "batch-1" };
      if (args.method === "wallet_getCallsStatus") {
        return {
          version: "2.0.0",
          id: "batch-1",
          chainId: "0xaa36a7",
          atomic: true,
          status: 200,
          receipts: [{ logs: [], status: "0x1", blockHash: hash, blockNumber: "0x1", gasUsed: "0x5208", transactionHash: hash }],
        };
      }
      throw Object.assign(new Error(`unexpected ${args.method}`), { code: -32601 });
    },
  };
  const walletClient = createWalletClient({ account: U.address, chain: FORK_CHAIN, transport: custom(wallet) });
  const progress: SetupProgress[] = [];
  const a = adapterFor({ ...account(U.address), kind: "eoa" }, { owner: "provider", atomic: "ready" });
  await a.setup(providerCtx(walletClient, {} as PublicClient), (s) => progress.push(s), { steps: ["jusd", "ctf"], jusdAmountE6: BigInt(5) });

  const sent = requests.filter((r) => r.method === "wallet_sendCalls");
  assert.equal(sent.length, 1);
  const [req] = sent[0]!.params as [{ atomicRequired: boolean; chainId: string; from: string; calls: { to: string; data: Hex }[] }];
  assert.equal(req.atomicRequired, true);
  assert.equal(req.chainId, "0xaa36a7");
  assert.equal(getAddress(req.from), U.address);
  assert.deepEqual(req.calls.map((c) => ({ to: getAddress(c.to), data: c.data })), approvalCalls(KIND_CONFIG, ["jusd", "ctf"]));
  const approve = decodeFunctionData({ abi: erc, data: req.calls[0]!.data });
  assert.deepEqual(approve.args, [EXCHANGE_A, maxUint256]);
  const operator = decodeFunctionData({ abi: erc, data: req.calls[1]!.data });
  assert.deepEqual(operator.args, [EXCHANGE_A, true]);
  assert.deepEqual(progress, [{ phase: "step", step: 1, total: 1 }, { phase: "pending" }]);
});

test("P1 fallback: a wallet that refuses the batch (5760) or whose user declined the upgrade (5750) gets today's two transactions", async () => {
  const publicClient = {
    async simulateContract(a: { address: Address; functionName: string; args: readonly unknown[]; account: unknown }) {
      return { request: a };
    },
    async waitForTransactionReceipt() {
      return { status: "success" };
    },
  } as unknown as PublicClient;
  const messages: Record<number, string> = {
    5760: "Atomic batches are not supported",
    5750: "The user rejected the account upgrade",
  };
  for (const code of [5760, 5750]) {
    const written: string[] = [];
    const walletClient = {
      account: { address: U.address, type: "json-rpc" },
      chain: FORK_CHAIN,
      async sendCalls() {
        throw Object.assign(new Error(messages[code]), { code });
      },
      async writeContract(req: { functionName: string }) {
        written.push(req.functionName);
        return `0x${String(written.length).padStart(64, "0")}` as Hex;
      },
    } as unknown as WalletClient;
    assert.equal(isAtomicUnsupportedError(Object.assign(new Error(messages[code]), { code })), true, `code ${code}`);
    const a = adapterFor({ ...account(U.address), kind: "eoa" }, { owner: "provider", atomic: "ready" });
    await a.setup(providerCtx(walletClient, publicClient), () => {}, { steps: ["jusd", "ctf"], jusdAmountE6: BigInt(5) });
    assert.deepEqual(written, ["approve", "setApprovalForAll"], `code ${code}`);
  }
  // A plain user rejection is not a fallback: it stays an error.
  assert.equal(isAtomicUnsupportedError(Object.assign(new Error("User rejected the request"), { code: 4001 })), false);
});

// ── P2: the Verex wallet through the relayer ────────────────────────────────

function localCtx(publicClient: PublicClient, deployed = false): KindContext {
  const tradingAccount = account(U.address, deployed);
  const walletClient = createWalletClient({ account: U, transport: http("http://127.0.0.1:9", { retryCount: 0 }) });
  const signer: ReadySigner = {
    config: KIND_CONFIG,
    domain: { chainId: CHAIN_ID, verifyingContract: EXCHANGE_A },
    walletClient,
    publicClient,
    owner: { kind: "local", address: U.address },
    tradingAccount,
  };
  return { config: KIND_CONFIG, tradingAccount, signer, publicClient };
}

type Posted = { url: string; method: string; body: any };

/// A fetch that answers the relay route and the job poll, and records what was posted.
function stubFetch(routes: (url: string, method: string, body: any) => unknown | undefined): { posted: Posted[]; restore: () => void } {
  const real = globalThis.fetch;
  const posted: Posted[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    posted.push({ url, method, body });
    const answer = routes(url, method, body);
    if (answer === undefined) return new Response(JSON.stringify({ error: `no stub for ${method} ${url}` }), { status: 404 });
    return new Response(JSON.stringify(answer), { status: 200 });
  }) as typeof fetch;
  return { posted, restore: () => (globalThis.fetch = real) };
}

function chainFake(code: Hex | undefined, extra: Record<string, unknown> = {}) {
  return {
    async getCode() {
      return code;
    },
    async getTransactionCount() {
      return 0;
    },
    async readContract(a: { functionName: string; args?: readonly unknown[] }) {
      if (a.functionName === "allowance") return BigInt(0);
      if (a.functionName === "isApprovedForAll") return false;
      const f = extra[a.functionName];
      if (typeof f === "function") return f(a.args);
      throw new Error(`unexpected read ${a.functionName}`);
    },
    async getBalance() {
      return BigInt(0);
    },
  } as unknown as PublicClient;
}

test("P2 setup: the key signs the authorization and both templates; the relayer gets exactly them; the redeem template is kept", async () => {
  const store = freshStorage();
  const hash = `0x${"cd".repeat(32)}`;
  const net = stubFetch((url, method) => {
    if (method === "POST" && url === "/backend/relayer/7702/setup") return { jobId: "job-setup" };
    if (url === "/backend/jobs/job-setup") return { id: "job-setup", type: "RELAY", status: "CONFIRMED", result: { txHash: hash } };
    return undefined;
  });
  try {
    const a = adapterFor(account(U.address, false), { owner: "local" });
    const ctx = localCtx(chainFake(undefined));
    assert.deepEqual(await a.needsSetup(ctx), { deployed: false, allowance: BigInt(0), ctfApproved: false, noGas: false });
    const progress: SetupProgress[] = [];
    await a.setup(ctx, (s) => progress.push(s));
    assert.deepEqual(progress, [{ phase: "pending" }]);

    const post = net.posted.find((p) => p.method === "POST")!;
    assert.equal(post.url, "/backend/relayer/7702/setup");
    assert.equal(post.body.user, U.address);
    const auth = post.body.authorization;
    assert.deepEqual(Object.keys(auth).sort(), ["address", "chainId", "nonce", "r", "s", "yParity"]);
    assert.equal(auth.chainId, CHAIN_ID);
    assert.equal(auth.nonce, 0);
    assert.equal(getAddress(auth.address), DELEGATOR_7702);
    assert.equal(await recoverAuthorizationAddress({ authorization: auth }), U.address);
    assert.equal(post.body.delegations.length, 2);
    for (const [i, kind] of (["jusdApprove", "ctfApprove"] as const).entries()) {
      const d = post.body.delegations[i] as SignedDelegation;
      assert.equal(templateMismatch(d, kind, PARAMS), null, kind);
      assert.equal(await recoversTo(d), U.address);
    }
    const kept = JSON.parse(store.getItem(localDelegationKey(U.address, EXCHANGE_A))!);
    assert.equal(kept.chainId, CHAIN_ID);
    assert.equal(templateMismatch(kept.redeem, "redeem", PARAMS), null);

    // Already on Verex's DeleGator (e.g. after a flip to B): no authorization at all.
    net.posted.length = 0;
    const upgraded = localCtx(chainFake(designatorFor(DELEGATOR_7702)), true);
    assert.equal((await a.needsSetup(upgraded)).deployed, true);
    await a.setup(upgraded, () => {});
    assert.equal(net.posted.find((p) => p.method === "POST")!.body.authorization, undefined);

    // Delegated somewhere else: refused before anything is signed or sent.
    net.posted.length = 0;
    await assert.rejects(a.setup(localCtx(chainFake(designatorFor(DEAD))), () => {}), (e: unknown) => e instanceof WalletStepError && e.key === "wallet.unknownDelegate");
    assert.equal(net.posted.length, 0);
  } finally {
    net.restore();
  }
});

test("P2 redeem: the stored redeem template goes to the relayer, onSent fires once with the relayed hash, and the API's record is used", async () => {
  freshStorage();
  const hash = `0x${"ef".repeat(32)}`;
  const condition = `0x${"12".repeat(32)}`;
  let polls = 0;
  const net = stubFetch((url, method) => {
    if (url === "/backend/markets/e2e-sw-7702-x") return { slug: "e2e-sw-7702-x", conditionId: condition, yesTokenId: "11", noTokenId: "12" };
    if (method === "POST" && url === "/backend/relayer/7702/redeem") return { jobId: "job-redeem" };
    if (url === "/backend/jobs/job-redeem") {
      polls++;
      return polls === 1
        ? { id: "job-redeem", type: "RELAY", status: "RUNNING", result: { txHash: hash, relayStatus: "SENT" } }
        : { id: "job-redeem", type: "RELAY", status: "CONFIRMED", result: { txHash: hash, jusdReceived: 5, recorded: true } };
    }
    return undefined;
  });
  try {
    const pc = chainFake(designatorFor(DELEGATOR_7702), {
      payoutDenominator: () => BigInt(1),
      balanceOf: (args: readonly unknown[]) => (args[1] === BigInt(11) ? BigInt(5000000) : BigInt(0)),
    });
    const a = adapterFor(account(U.address, true), { owner: "local" });
    const sent: Hex[] = [];
    const r = await a.redeem(localCtx(pc, true), { slug: "e2e-sw-7702-x", onSent: (h) => sent.push(h) });
    assert.deepEqual(r, { txHash: hash, jusdReceived: 5, recorded: true });
    assert.deepEqual(sent, [hash]);
    const post = net.posted.find((p) => p.method === "POST")!;
    assert.equal(post.body.user, U.address);
    assert.equal(post.body.slug, "e2e-sw-7702-x");
    assert.equal(templateMismatch(post.body.delegation, "redeem", PARAMS), null);
    assert.equal(await recoversTo(post.body.delegation), U.address);
  } finally {
    net.restore();
  }
});

test("the stored redeem delegation is re-checked: a tampered, foreign-signed or stale entry is signed again", async () => {
  const store = freshStorage();
  const key = localDelegationKey(U.address, EXCHANGE_A);
  assert.equal(key, `verex-local-delegations:${U.address}:${EXCHANGE_A}`);
  const first = await ensureRedeemDelegation({ account: U, params: PARAMS, chainId: CHAIN_ID });
  assert.deepEqual(await readStoredRedeemDelegation(PARAMS, CHAIN_ID), first);

  // Tampered in storage: collateral swapped (and re-signed by the user, even).
  const evil = withCaveat(buildTemplate("redeem", PARAMS), 3, allowedCalldataCaveat(4, pad(ATTACKER, { size: 32 })));
  store.setItem(key, JSON.stringify({ v: 1, chainId: CHAIN_ID, redeem: { ...evil, signature: await U.signTypedData(delegationTypedData(evil, CHAIN_ID)) } }));
  assert.equal(await readStoredRedeemDelegation(PARAMS, CHAIN_ID), null);
  const counting = countingKey();
  const again = await ensureRedeemDelegation({ account: counting.account, params: PARAMS, chainId: CHAIN_ID });
  assert.equal(counting.signed(), 1);
  assert.equal(templateMismatch(again, "redeem", PARAMS), null);

  // The right template, signed by another key.
  const t = buildTemplate("redeem", PARAMS);
  store.setItem(key, JSON.stringify({ v: 1, chainId: CHAIN_ID, redeem: { ...t, signature: await OTHER.signTypedData(delegationTypedData(t, CHAIN_ID)) } }));
  assert.equal(await readStoredRedeemDelegation(PARAMS, CHAIN_ID), null);

  // Another relayer now: the stored one names the old delegate.
  await ensureRedeemDelegation({ account: U, params: PARAMS, chainId: CHAIN_ID });
  const newRelayer = { ...PARAMS, delegate: privateKeyToAccount(generatePrivateKey()).address };
  assert.equal(await readStoredRedeemDelegation(newRelayer, CHAIN_ID), null);
  assert.equal(await readStoredRedeemDelegation(PARAMS, 1), null);
  store.setItem(key, "{not json");
  assert.equal(await readStoredRedeemDelegation(PARAMS, CHAIN_ID), null);
});
