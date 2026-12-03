// The kind adapters (lib/wallet-kinds, spec dec-02 WP10b): which adapter a
// trading account gets, the plain wallet's flow moved there unchanged, and
// the 4337 adapter's readiness gate. Wave 3 replaced every stub; the 7702 and
// Safe adapters' own flows are tested in delegation-template.test.ts and
// safe-summary.test.ts.
//
// The web has no test runner of its own; borrow the API's tsx:
//   cd packages/web && ../api/node_modules/.bin/tsx --test test/wallet-kinds.test.ts
//
// Offline: chain reads and sends are fakes, and signing uses a fresh viem
// key whose client points at a closed port (local accounts sign in-process).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, getAddress, http, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { SignatureType, recoverCancelSigner, recoverOrderSigner, type Order } from "@verex/sdk";

import { RelayError, type ApiConfig } from "../src/lib/api";
import { signatureTypeFor, type TradingAccount, type TradingKind, type WalletOwner } from "../src/lib/trading-account";
import { buildLimitOrder, type ReadySigner } from "../src/lib/wallet-signing";
import { WalletStepError } from "../src/lib/wallets";
import type { MessageKey, Translate } from "../src/lib/i18n";
import {
  APPROVE_JUSD_E6,
  KindNotImplementedError,
  accountKey,
  actionErrorText,
  adapterFor,
  canSignFor,
  capabilitiesFor,
  eoaAdapter,
  kindConfig,
  kindLabelKey,
  probeAtomic,
  setupButtonKey,
  type KindAdapter,
  type KindCapabilities,
  type KindContext,
  type KindReadContext,
  type SetupProgress,
} from "../src/lib/wallet-kinds";
import { aa4337Adapter, aaReady } from "../src/lib/wallet-kinds/aa4337";

const CHAIN_ID = 11155111;
const EXCHANGE_A = getAddress("0x5CDb61BbEB1251637811776Dc336df5ae6893cE6");
const EXCHANGE_B = getAddress("0xb0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0");
const CTF = getAddress("0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc");
const JUSD = getAddress("0x9aAE996165b442F77405381fD520F5f5875a79eC");
const SAFE = getAddress("0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe");
const HYBRID = getAddress("0x4337433743374337433743374337433743374337");
const PLAIN = getAddress("0x1111111111111111111111111111111111111111");

const CONFIG = {
  chainId: CHAIN_ID,
  exchange: EXCHANGE_A,
  ctf: CTF,
  jusd: JUSD,
  rpcUrl: "http://127.0.0.1:8545",
  tradingEnabled: true,
  umaAvailable: false,
  umaAdapter: null,
} satisfies ApiConfig;
const KIND_CONFIG = kindConfig(CONFIG)!;

const provider = (address: Address): WalletOwner => ({ kind: "provider", rdns: "io.metamask", address });
const local = (address: Address): WalletOwner => ({ kind: "local", address });
const PROVIDER: KindCapabilities = { owner: "provider" };
const LOCAL: KindCapabilities = { owner: "local" };

function account(kind: TradingKind, owner: Address, address = owner, deployed = true): TradingAccount {
  return { kind, owner, address, deployed, delegate: null };
}

/// A t() that shows which key and vars were used.
const t: Translate = (key: MessageKey, vars?: Record<string, string | number>) =>
  vars ? `${key} ${JSON.stringify(vars)}` : key;

// ── Fakes ───────────────────────────────────────────────────────────────────

type Call = { fn: string; address?: string; args?: readonly unknown[] };

/// A public client that answers the approval reads and records them.
function fakeReader(state: { allowance: bigint; approved: boolean; eth: bigint }) {
  const calls: Call[] = [];
  const pc = {
    async readContract(a: { address: Address; functionName: string; args?: readonly unknown[] }) {
      calls.push({ fn: a.functionName, address: a.address, args: a.args });
      if (a.functionName === "allowance") return state.allowance;
      if (a.functionName === "isApprovedForAll") return state.approved;
      throw new Error(`unexpected read ${a.functionName}`);
    },
    async getBalance(a: { address: Address }) {
      calls.push({ fn: "getBalance", address: a.address });
      return state.eth;
    },
  } as unknown as PublicClient;
  return { pc, calls };
}

/// Clients that record simulate → write → receipt, as the sdk's approve helpers drive them.
function fakeSender(from: Address) {
  const sent: Call[] = [];
  const publicClient = {
    async simulateContract(a: { address: Address; functionName: string; args: readonly unknown[]; account: unknown }) {
      return { request: { address: a.address, functionName: a.functionName, args: a.args, account: a.account } };
    },
    async waitForTransactionReceipt() {
      return { status: "success" };
    },
  } as unknown as PublicClient;
  const walletClient = {
    account: { address: from, type: "json-rpc" },
    async writeContract(req: { address: Address; functionName: string; args: readonly unknown[] }) {
      sent.push({ fn: req.functionName, address: req.address, args: req.args });
      return `0x${String(sent.length).padStart(64, "0")}` as Hex;
    },
  } as unknown as WalletClient;
  return { publicClient, walletClient, sent };
}

function ctxFor(tradingAccount: TradingAccount, walletClient: WalletClient, publicClient: PublicClient): KindContext {
  const signer: ReadySigner = {
    config: KIND_CONFIG,
    domain: { chainId: CHAIN_ID, verifyingContract: EXCHANGE_A },
    walletClient,
    publicClient,
    owner: provider(tradingAccount.owner),
    tradingAccount,
  };
  return { config: KIND_CONFIG, tradingAccount, signer, publicClient };
}

/// A fresh throwaway key's wallet client. The transport is a closed port:
/// a local account signs typed data in-process and never calls it.
function freshSigner() {
  const acct = privateKeyToAccount(generatePrivateKey());
  const walletClient = createWalletClient({ account: acct, transport: http("http://127.0.0.1:9", { retryCount: 0 }) });
  return { address: acct.address, walletClient };
}

const TERMS = { tokenId: "123456789", side: "BUY" as const, amount: 10, price: 0.42 };

// ── Which adapter ───────────────────────────────────────────────────────────

test("adapter selection: plain wallet → eoa; batching provider → 7702 (P1); 7702, Safe, 4337 → their own", () => {
  // Today's wallets: the very same eoa adapter object, whatever else is known.
  assert.equal(adapterFor(account("eoa", PLAIN), PROVIDER), eoaAdapter);
  assert.equal(adapterFor(account("eoa", PLAIN), { owner: "provider", atomic: "unsupported" }), eoaAdapter);
  // A foreign-delegate Verex key is an `eoa` account too: no batching from a local key.
  assert.equal(adapterFor(account("eoa", PLAIN), { owner: "local", atomic: "ready" }), eoaAdapter);
  for (const atomic of ["ready", "supported"] as const) {
    const a = adapterFor(account("eoa", PLAIN), { owner: "provider", atomic });
    assert.equal(a.kind, "7702");
    assert.equal(a.signatureType, 0);
    assert.equal(a.gasless, false);
  }

  const rows: [TradingAccount, KindCapabilities, { kind: TradingKind; signatureType: 0 | 2 | 3; gasless: boolean }][] = [
    [account("7702", PLAIN), PROVIDER, { kind: "7702", signatureType: 0, gasless: false }],
    [account("7702", PLAIN, PLAIN, false), LOCAL, { kind: "7702", signatureType: 0, gasless: true }],
    [account("safe", PLAIN, SAFE), PROVIDER, { kind: "safe", signatureType: 2, gasless: true }],
    [account("safe", PLAIN, SAFE), LOCAL, { kind: "safe", signatureType: 2, gasless: true }],
    [account("4337", PLAIN, HYBRID), PROVIDER, { kind: "4337", signatureType: 3, gasless: true }],
    [account("4337", PLAIN, HYBRID), LOCAL, { kind: "4337", signatureType: 3, gasless: true }],
  ];
  for (const [acct, caps, want] of rows) {
    const a = adapterFor(acct, caps);
    assert.deepEqual({ kind: a.kind, signatureType: a.signatureType, gasless: a.gasless }, want, `${acct.kind}/${caps.owner}`);
    // The adapter's type is the trading-account model's (and the sdk enum's).
    assert.equal(a.signatureType, signatureTypeFor(acct.kind));
  }
  assert.equal(SignatureType.POLY_GNOSIS_SAFE, 2);
  assert.equal(SignatureType.POLY_1271, 3);
});

test("capabilities: the owner's kind, plus the atomic status only when it was probed", () => {
  assert.deepEqual(capabilitiesFor(provider(PLAIN)), { owner: "provider" });
  assert.deepEqual(capabilitiesFor(local(PLAIN)), { owner: "local" });
  assert.deepEqual(capabilitiesFor(provider(PLAIN), "ready"), { owner: "provider", atomic: "ready" });
});

test("probeAtomic asks wallet_getCapabilities once; an uncoded error means not known", async () => {
  const requests: { method: string; params?: unknown }[] = [];
  const wallet = {
    request: async (args: { method: string; params?: unknown }) => {
      requests.push(args);
      throw new Error("a wallet error with no code");
    },
  };
  // Not known (undefined), not "unsupported": only a coded refusal says that.
  assert.equal(await probeAtomic(wallet, PLAIN, CHAIN_ID), undefined);
  assert.deepEqual(requests, [{ method: "wallet_getCapabilities", params: [PLAIN, ["0xaa36a7"]] }]);
  // The panel re-checks on every settlement; the answer is reused, not asked again.
  assert.equal(await probeAtomic(wallet, PLAIN, CHAIN_ID), undefined);
  assert.equal(requests.length, 1);
});

// ── The plain wallet, moved unchanged ───────────────────────────────────────

test("eoa needsSetup: allowance and CTF approval for the active exchange, and ETH, all at the trading account", async () => {
  const { pc, calls } = fakeReader({ allowance: BigInt(5), approved: true, eth: BigInt(0) });
  const ctx: KindReadContext = { config: KIND_CONFIG, tradingAccount: account("eoa", PLAIN), publicClient: pc };
  const state = await eoaAdapter.needsSetup(ctx);
  assert.deepEqual(state, { deployed: true, allowance: BigInt(5), ctfApproved: true, noGas: true });
  assert.deepEqual(calls, [
    { fn: "allowance", address: JUSD, args: [PLAIN, EXCHANGE_A] },
    { fn: "isApprovedForAll", address: CTF, args: [PLAIN, EXCHANGE_A] },
    { fn: "getBalance", address: PLAIN },
  ]);
  const funded = fakeReader({ allowance: BigInt(0), approved: false, eth: BigInt(1) });
  const s2 = await eoaAdapter.needsSetup({ ...ctx, publicClient: funded.pc });
  assert.deepEqual(s2, { deployed: true, allowance: BigInt(0), ctfApproved: false, noGas: false });
});

test("eoa setup: one wallet transaction per missing step, in the order asked, with progress", async () => {
  const { publicClient, walletClient, sent } = fakeSender(PLAIN);
  const ctx = ctxFor(account("eoa", PLAIN), walletClient, publicClient);
  const progress: SetupProgress[] = [];
  const grant = BigInt(1234);
  // A SELL: the CTF step unblocks it, so it goes first.
  await eoaAdapter.setup(ctx, (p) => progress.push(p), { steps: ["ctf", "jusd"], jusdAmountE6: grant });
  assert.deepEqual(sent, [
    { fn: "setApprovalForAll", address: CTF, args: [EXCHANGE_A, true] },
    { fn: "approve", address: JUSD, args: [EXCHANGE_A, grant] },
  ]);
  assert.deepEqual(progress, [
    { phase: "step", step: 1, total: 2 },
    { phase: "step", step: 2, total: 2 },
  ]);

  // Only what is missing; with no request, both with the standard grant.
  const one = fakeSender(PLAIN);
  await eoaAdapter.setup(ctxFor(account("eoa", PLAIN), one.walletClient, one.publicClient), () => {}, {
    steps: ["jusd"],
    jusdAmountE6: grant,
  });
  assert.deepEqual(one.sent.map((c) => c.fn), ["approve"]);
  const both = fakeSender(PLAIN);
  await eoaAdapter.setup(ctxFor(account("eoa", PLAIN), both.walletClient, both.publicClient), () => {});
  assert.deepEqual(both.sent, [
    { fn: "approve", address: JUSD, args: [EXCHANGE_A, APPROVE_JUSD_E6] },
    { fn: "setApprovalForAll", address: CTF, args: [EXCHANGE_A, true] },
  ]);
  assert.equal(APPROVE_JUSD_E6, BigInt("1000000000000000")); // 1e9 jUSD, the API's own figure
});

test("eoa signOrder: type 0 signed by the wallet over the active exchange's domain, no owner in the body", async () => {
  const { address, walletClient } = freshSigner();
  const ctx = ctxFor(account("eoa", address), walletClient, fakeReader({ allowance: BigInt(0), approved: false, eth: BigInt(0) }).pc);
  const unsigned = buildLimitOrder({ ...TERMS, maker: address, signer: address, signatureType: 0, nonce: BigInt(0) });
  const body = await eoaAdapter.signOrder(ctx, unsigned);
  assert.equal(body.owner, undefined);
  assert.equal(body.order.signatureType, SignatureType.EOA);
  assert.notEqual(body.order.signature, "0x");
  assert.equal(await recoverOrderSigner(body.order, { chainId: CHAIN_ID, verifyingContract: EXCHANGE_A }), address);
  // Every term is the one that was built.
  const { signature: _s, ...terms } = body.order;
  const { signature: _u, ...built } = unsigned;
  assert.deepEqual(terms, built);

  // An order for some other maker is refused, not signed.
  const other: Order = { ...unsigned, maker: SAFE };
  await assert.rejects(eoaAdapter.signOrder(ctx, other), /not the trading account/);
});

test("eoa signCancel: the owner signs over the order's own exchange, or the active one when the row has none", async () => {
  const { address, walletClient } = freshSigner();
  const ctx = ctxFor(account("eoa", address), walletClient, fakeReader({ allowance: BigInt(0), approved: false, eth: BigInt(0) }).pc);

  const active = await eoaAdapter.signCancel(ctx, { id: "ord-1" });
  assert.equal(active.address, address);
  assert.match(active.deadline, /^\d+$/);
  const now = Math.floor(Date.now() / 1000);
  assert.ok(Number(active.deadline) > now && Number(active.deadline) <= now + 600);
  const msgA = { orderId: "ord-1", deadline: BigInt(active.deadline) };
  assert.equal(await recoverCancelSigner(msgA, { chainId: CHAIN_ID, verifyingContract: EXCHANGE_A }, active.signature), address);

  // A parked order signed for exchange B is cancelled with B's domain.
  const parked = await eoaAdapter.signCancel(ctx, { id: "ord-2", exchange: EXCHANGE_B.toLowerCase() });
  const msgB = { orderId: "ord-2", deadline: BigInt(parked.deadline) };
  assert.equal(await recoverCancelSigner(msgB, { chainId: CHAIN_ID, verifyingContract: EXCHANGE_B }, parked.signature), address);
  assert.notEqual(await recoverCancelSigner(msgB, { chainId: CHAIN_ID, verifyingContract: EXCHANGE_A }, parked.signature), address);
});

test("eoa redeem refuses an account its wallet can't send for (a Safe), before any read or fetch", async () => {
  const { publicClient, walletClient } = fakeSender(PLAIN);
  const ctx = ctxFor(account("safe", PLAIN, SAFE), walletClient, publicClient);
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error("must not fetch");
  }) as typeof fetch;
  try {
    await assert.rejects(eoaAdapter.redeem(ctx, { slug: "m" }), /can't send its own redeem/);
    await assert.rejects(eoaAdapter.setup(ctx, () => {}), /doesn't trade as its owner/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── The smart-account adapters ──────────────────────────────────────────────

test("an upgraded provider wallet (7702) that can't batch trades exactly like the plain wallet", async () => {
  const a = adapterFor(account("7702", PLAIN), PROVIDER);
  assert.equal(a.needsSetup, eoaAdapter.needsSetup);
  assert.equal(a.setup, eoaAdapter.setup);
  assert.equal(a.signOrder, eoaAdapter.signOrder);
  assert.equal(a.signCancel, eoaAdapter.signCancel);
  assert.equal(a.redeem, eoaAdapter.redeem);
  const { pc } = fakeReader({ allowance: BigInt(7), approved: true, eth: BigInt(1) });
  assert.deepEqual(await a.needsSetup({ config: KIND_CONFIG, tradingAccount: account("7702", PLAIN), publicClient: pc }), {
    deployed: true,
    allowance: BigInt(7),
    ctfApproved: true,
    noGas: false,
  });
});

test("selection: the Verex wallet's 7702, the Safe and 4337 get their own adapters (no step runs)", () => {
  // Pure: adapterFor and the adapters' fields only. No async step is called,
  // so nothing can outlive the test.
  const rows: [TradingAccount, KindCapabilities, [TradingKind, 0 | 2 | 3, boolean], boolean][] = [
    [account("7702", PLAIN, PLAIN, false), LOCAL, ["7702", 0, true], false],
    [account("safe", PLAIN, SAFE, false), PROVIDER, ["safe", 2, true], true],
    [account("4337", PLAIN, HYBRID, false), PROVIDER, ["4337", 3, true], true],
  ];
  for (const [acct, caps, want, withdraws] of rows) {
    const a: KindAdapter = adapterFor(acct, caps);
    assert.deepEqual([a.kind, a.signatureType, a.gasless], want, `${acct.kind}/${caps.owner}`);
    assert.equal(a.signatureType, signatureTypeFor(acct.kind));
    // Its own setup and reads, not the plain wallet's.
    assert.notEqual(a.setup, eoaAdapter.setup, acct.kind);
    assert.notEqual(a.needsSetup, eoaAdapter.needsSetup, acct.kind);
    // Safe and 4337 withdraw to the owner; the 7702 account is the owner.
    assert.equal(typeof a.withdraw === "function", withdraws, `${acct.kind} withdraw`);
  }
});

// ── 4337: the readiness gate ────────────────────────────────────────────────

const AA = { mode: "bundler" as const, bundlerPath: "/aa/bundler", paymasterPath: "/aa/paymaster", paymaster: getAddress("0x5ad90F725C84915D1406a8fe2DDc91622D27f466") };
const ON_B = { ...KIND_CONFIG, exchange: EXCHANGE_B, activeExchange: "erc1271" as const, exchanges: { legacy: EXCHANGE_A, erc1271: EXCHANGE_B }, aa: AA };
const lower = (a: string) => a.toLowerCase() as Address;
const isStep = (key: string) => (e: unknown) => e instanceof WalletStepError && e.key === key;

test("aaReady: B is compared checksummed on both sides, so any letter case from the API passes", () => {
  const cases: [Address, string][] = [
    [EXCHANGE_B, EXCHANGE_B],
    [lower(EXCHANGE_B), EXCHANGE_B],
    [EXCHANGE_B, lower(EXCHANGE_B)],
    [lower(EXCHANGE_B), lower(EXCHANGE_B)],
  ];
  for (const [exchange, erc1271] of cases) {
    const r = aaReady({ ...ON_B, exchange, exchanges: { legacy: EXCHANGE_A, erc1271 } });
    assert.equal(r.exchange, EXCHANGE_B, `${exchange} / ${erc1271}`);
    assert.equal(r.bundlerUrl, "/backend/aa/bundler");
    assert.equal(r.paymasterUrl, "/backend/aa/paymaster");
  }
  // Still refused: legacy active, B not the active exchange, or no B at all.
  assert.throws(() => aaReady(KIND_CONFIG), isStep("aa.exchangeNotActive"));
  assert.throws(() => aaReady({ ...ON_B, exchange: EXCHANGE_A }), isStep("aa.exchangeNotActive"));
  assert.throws(() => aaReady({ ...ON_B, exchanges: { legacy: EXCHANGE_A, erc1271: null } }), isStep("aa.exchangeNotActive"));
  assert.throws(() => aaReady({ ...ON_B, exchanges: { legacy: EXCHANGE_A, erc1271: "0xnot-an-address" } }), isStep("aa.exchangeNotActive"));
});

test("aaReady: a /config without a usable aa block is aa.notServed, a translated key", () => {
  for (const aa of [undefined, null, { ...AA, paymaster: null }, { ...AA, bundlerPath: "http://elsewhere/x" }, { ...AA, paymasterPath: "" }]) {
    assert.throws(() => aaReady({ ...ON_B, aa }), isStep("aa.notServed"), JSON.stringify(aa));
  }
  assert.equal(actionErrorText(new WalletStepError("aa.notServed"), t), "aa.notServed");
});

test("aa4337 refuses every chain step before any read while the gate is closed", async () => {
  const untouchable = new Proxy({}, {
    get: (_t, prop) => {
      throw new Error(`no chain read expected (${String(prop)})`);
    },
  }) as unknown as PublicClient;
  const { walletClient } = fakeSender(PLAIN);
  const acct = account("4337", PLAIN, HYBRID, false);
  const a = aa4337Adapter(PROVIDER);
  const unsigned = buildLimitOrder({ ...TERMS, maker: HYBRID, signer: HYBRID, signatureType: 3, nonce: BigInt(0) });
  for (const [config, key] of [[KIND_CONFIG, "aa.exchangeNotActive"], [{ ...ON_B, aa: null }, "aa.notServed"]] as const) {
    const ctx: KindContext = { ...ctxFor(acct, walletClient, untouchable), config };
    // Each step is started only when it is awaited, so no rejection goes unhandled.
    const steps: (() => Promise<unknown>)[] = [
      () => a.needsSetup(ctx),
      () => a.setup(ctx, () => {}),
      () => a.signOrder(ctx, unsigned),
      () => a.redeem(ctx, { slug: "m" }),
      () => a.withdraw!(ctx, BigInt(1)),
    ];
    for (const step of steps) await assert.rejects(step, isStep(key));
  }
});

// ── Pure helpers ────────────────────────────────────────────────────────────

test("setup button: plain wallet keeps 'Approve for trading'; batching → one step; gasless kinds say what they do", () => {
  const eoa = { kind: "eoa" as const, gasless: false };
  assert.equal(setupButtonKey(eoa, PROVIDER, { deployed: true }), "approve.button");
  assert.equal(setupButtonKey({ kind: "7702", gasless: false }, { owner: "provider", atomic: "ready" }, { deployed: true }), "setup.oneClick");
  assert.equal(setupButtonKey({ kind: "7702", gasless: false }, { owner: "provider", atomic: "unsupported" }, { deployed: true }), "approve.button");
  assert.equal(setupButtonKey({ kind: "7702", gasless: true }, LOCAL, { deployed: false }), "setup.gasless");
  assert.equal(setupButtonKey({ kind: "safe", gasless: true }, PROVIDER, { deployed: false }), "setup.safeCreate");
  assert.equal(setupButtonKey({ kind: "safe", gasless: true }, PROVIDER, { deployed: true }), "setup.gasless");
  assert.equal(setupButtonKey({ kind: "4337", gasless: true }, PROVIDER, { deployed: false }), "setup.aaEnable");
});

test("balance-card label: none for a plain wallet, the kind otherwise", () => {
  assert.equal(kindLabelKey(null), null);
  assert.equal(kindLabelKey(account("eoa", PLAIN)), null);
  assert.equal(kindLabelKey(account("7702", PLAIN)), "wallet.badge7702");
  assert.equal(kindLabelKey(account("7702", PLAIN, PLAIN, false)), "nav.verexWalletShort");
  assert.equal(kindLabelKey(account("safe", PLAIN, SAFE)), "wallet.badgeSafe");
  assert.equal(kindLabelKey(account("4337", PLAIN, HYBRID)), "wallet.badge4337");
});

test("kindConfig: null until the chain and all three contracts are known; checksummed otherwise", () => {
  assert.equal(kindConfig({ ...CONFIG, exchange: null }), null);
  assert.equal(kindConfig({ ...CONFIG, chainId: 0 }), null);
  assert.equal(kindConfig({ ...CONFIG, jusd: undefined }), null);
  const c = kindConfig({ ...CONFIG, exchange: EXCHANGE_A.toLowerCase(), ctf: CTF.toLowerCase(), jusd: JUSD.toLowerCase() })!;
  assert.equal(c.exchange, EXCHANGE_A);
  assert.equal(c.ctf, CTF);
  assert.equal(c.jusd, JUSD);
  assert.equal(c.chainId, CHAIN_ID);
});

test("who can sign: the Verex wallet always, a provider wallet once its provider is there", () => {
  const wallet = { request: async () => null };
  assert.equal(canSignFor(null, wallet), false);
  assert.equal(canSignFor(provider(PLAIN), null), false);
  assert.equal(canSignFor(provider(PLAIN), wallet), true);
  assert.equal(canSignFor(local(PLAIN), null), true);
});

test("accountKey changes with anything a read depends on, and is empty without an account", () => {
  const a = account("safe", PLAIN, SAFE, false);
  assert.equal(accountKey(null), "");
  assert.equal(accountKey(a), accountKey({ ...a }));
  assert.notEqual(accountKey(a), accountKey({ ...a, deployed: true }));
  assert.notEqual(accountKey(a), accountKey({ ...a, kind: "4337" }));
  assert.notEqual(accountKey(a), accountKey({ ...a, address: HYBRID }));
});

test("errors: relayer refusals in their own words, wallet steps translated, anything else as is", () => {
  assert.equal(actionErrorText(new RelayError("rateLimited", "slow down", 429), t), 'relay.rateLimited {"reason":"slow down"}');
  assert.equal(actionErrorText(new RelayError("rejected", "template mismatch", 400), t), 'relay.rejected {"reason":"template mismatch"}');
  assert.equal(actionErrorText(new WalletStepError("redeem.nothing"), t), "redeem.nothing");
  assert.equal(actionErrorText(new KindNotImplementedError("Trading from a Verex Safe"), t), "Trading from a Verex Safe is not implemented yet");
  assert.equal(actionErrorText(Object.assign(new Error("x"), { code: 4001 }), t), "wallet.rejected");
});
