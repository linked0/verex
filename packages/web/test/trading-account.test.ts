// The trading-account model (lib/trading-account.ts), the Verex wallet's key
// handling (lib/local-wallet.ts), order parties (lib/wallet-signing.ts) and
// the relay client's pure helpers (lib/api.ts). Spec dec-02 WP10a.
//
// The web has no test runner of its own; borrow the API's tsx:
//   cd packages/web && ../api/node_modules/.bin/tsx --test test/trading-account.test.ts
//
// Offline: the chain reads are fakes, and the kit tests point their client
// at a closed port to prove the 4337 address needs no RPC. A fetch firewall
// (below) answers MetaMask's analytics host in-process, so nothing here can
// reach it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { DELEGATOR_7702, SignatureType } from "@verex/sdk";

import {
  DEFAULT_DELEGATOR_7702,
  cancelAddress,
  chainReads,
  configRetryDelayMs,
  deriveTradingAccount,
  delegateOfCode,
  effectiveTradeFrom,
  hybridAddressFor,
  isLiveConfig,
  orderParties,
  ownerWalletKey,
  parseTradeFromMap,
  selfAccount,
  signatureTypeFor,
  smartWalletConfig,
  tradeFromAvailability,
  tradeFromFor,
  verexReadClient,
  withTradeFrom,
  type ChainReads,
  type TradingAccount,
  type WalletOwner,
} from "../src/lib/trading-account";
import type { ApiConfig } from "../src/lib/api";

const OWNER = getAddress("0x1111111111111111111111111111111111111111");
const SAFE = getAddress("0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe");
const HYBRID = getAddress("0x4337433743374337433743374337433743374337");
const OTHER = getAddress("0xff0bdcd0ff0bdcd0ff0bdcd0ff0bdcd0ff0bdcd0");
const EXCHANGE_A = getAddress("0x5CDb61BbEB1251637811776Dc336df5ae6893cE6");
const FACTORY = getAddress("0xfac70f00fac70f00fac70f00fac70f00fac70f00");

const designator = (delegate: Address) => `0xef0100${delegate.slice(2).toLowerCase()}` as Hex;

// ── MetaMask analytics firewall ─────────────────────────────────────────────
// @metamask/smart-accounts-kit 1.7.0 posts usage events to this host from its
// tracked entry points (`toMetaMaskSmartAccount`, …). Its HTTP client keeps
// the `fetch` it finds when the kit first loads, so this wrapper goes in
// before any test can load the kit: calls to that host are recorded and
// answered here, never sent; everything else goes to the fetch in place
// (the tests that stub fetch still swap it out and back).
const MM_ANALYTICS_HOST = "mm-sdk-analytics.api.cx.metamask.io";
const analyticsCalls: string[] = [];
{
  const underlying = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).hostname === MM_ANALYTICS_HOST) {
      analyticsCalls.push(url);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    return underlying(input, init);
  }) as typeof fetch;
}

/// Runs `fn` with MetaMask analytics switched ON as far as the kit can tell
/// (no DO_NOT_TRACK / CI), so a tracked call would show in `analyticsCalls`.
async function withAnalyticsOn<T>(fn: () => Promise<T>): Promise<T> {
  const saved = { DO_NOT_TRACK: process.env.DO_NOT_TRACK, CI: process.env.CI };
  delete process.env.DO_NOT_TRACK;
  delete process.env.CI;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/// Waits past the kit's send delay (its batch timer starts at 100 ms).
const settle = (ms = 400) => new Promise((r) => setTimeout(r, ms));

const PROVIDER: WalletOwner = { kind: "provider", rdns: "io.metamask", address: OWNER };
const LOCAL: WalletOwner = { kind: "local", address: OWNER };

/// /config exactly as the API serves it before WP9b: no smart-wallet fields.
const TODAY: ApiConfig = {
  chainId: 11155111,
  exchange: EXCHANGE_A,
  ctf: "0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc",
  jusd: "0x9aAE996165b442F77405381fD520F5f5875a79eC",
  rpcUrl: "http://127.0.0.1:8545",
  tradingEnabled: true,
  umaAvailable: true,
  umaAdapter: null,
};
const WITH_SAFE: ApiConfig = { ...TODAY, safeFactory: FACTORY, localWalletAllowed: true };
const ON_B: ApiConfig = {
  ...WITH_SAFE,
  activeExchange: "erc1271",
  aa: { mode: "bundler", bundlerPath: "/aa/bundler", paymasterPath: "/aa/paymaster", paymaster: null },
};

/// Fake chain: code per address, a Safe address (or null = factory unset /
/// revert), a Hybrid address (or throws). Records the reads.
function fakeReads(opts: {
  code?: Record<string, Hex>;
  safe?: Address | null | Error;
  hybrid?: Address | Error;
  codeFails?: boolean;
}): ChainReads & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async getCode(address) {
      calls.push(`getCode:${address}`);
      if (opts.codeFails) throw new Error("rpc down");
      return opts.code?.[address.toLowerCase()];
    },
    async safeAddress(owner) {
      calls.push(`safeAddress:${owner}`);
      if (opts.safe instanceof Error) throw opts.safe;
      return opts.safe ?? null;
    },
    async hybridAddress(owner) {
      calls.push(`hybrid:${owner}`);
      if (opts.hybrid instanceof Error) throw opts.hybrid;
      if (!opts.hybrid) throw new Error("no kit");
      return opts.hybrid;
    },
  };
}

// ── kinds and parties ───────────────────────────────────────────────────────

test("the fallback 7702 delegator is the sdk's DELEGATOR_7702", () => {
  assert.equal(DEFAULT_DELEGATOR_7702, DELEGATOR_7702);
});

test("kind → signature type matches the sdk enum (0, 0, 2, 3)", () => {
  assert.equal(signatureTypeFor("eoa"), SignatureType.EOA);
  assert.equal(signatureTypeFor("7702"), SignatureType.EOA);
  assert.equal(signatureTypeFor("safe"), SignatureType.POLY_GNOSIS_SAFE);
  assert.equal(signatureTypeFor("4337"), SignatureType.POLY_1271);
});

test("order parties: self → owner/owner; Safe → Safe/owner; 4337 → account/account; cancels are always the owner's", () => {
  const acct = (kind: TradingAccount["kind"], address: Address): TradingAccount => ({
    kind,
    owner: OWNER,
    address,
    deployed: true,
    delegate: null,
  });
  assert.deepEqual(orderParties(acct("eoa", OWNER)), { maker: OWNER, signer: OWNER, signatureType: 0 });
  assert.deepEqual(orderParties(acct("7702", OWNER)), { maker: OWNER, signer: OWNER, signatureType: 0 });
  assert.deepEqual(orderParties(acct("safe", SAFE)), { maker: SAFE, signer: OWNER, signatureType: 2 });
  assert.deepEqual(orderParties(acct("4337", HYBRID)), { maker: HYBRID, signer: HYBRID, signatureType: 3 });
  for (const kind of ["eoa", "7702", "safe", "4337"] as const) {
    assert.equal(cancelAddress(acct(kind, kind === "safe" ? SAFE : kind === "4337" ? HYBRID : OWNER)), OWNER);
  }
});

test("buildLimitOrder carries the parties and nonce it is given; the old {address} form stays type 0, nonce 0", async () => {
  const { buildLimitOrder } = await import("../src/lib/wallet-signing");
  const terms = { tokenId: "123", side: "BUY" as const, amount: 10, price: 0.42 };
  const safeOrder = buildLimitOrder({ ...terms, maker: SAFE, signer: OWNER, signatureType: 2, nonce: BigInt(7) });
  assert.equal(safeOrder.maker, SAFE);
  assert.equal(safeOrder.signer, OWNER);
  assert.equal(safeOrder.signatureType, SignatureType.POLY_GNOSIS_SAFE);
  assert.equal(safeOrder.nonce, BigInt(7));
  const legacy = buildLimitOrder({ ...terms, address: OWNER });
  assert.equal(legacy.maker, OWNER);
  assert.equal(legacy.signer, OWNER);
  assert.equal(legacy.signatureType, SignatureType.EOA);
  assert.equal(legacy.nonce, BigInt(0));
  // Same terms → same amounts, whatever the parties.
  assert.equal(safeOrder.makerAmount, legacy.makerAmount);
  assert.equal(safeOrder.takerAmount, legacy.takerAmount);
});

// ── the owner's own code ────────────────────────────────────────────────────

test("delegateOfCode reads a 23-byte designator only, case-insensitively", () => {
  assert.equal(delegateOfCode(designator(DELEGATOR_7702 as Address)), DELEGATOR_7702);
  assert.equal(delegateOfCode(designator(DELEGATOR_7702 as Address).toUpperCase().replace("0X", "0x")), DELEGATOR_7702);
  assert.equal(delegateOfCode("0x"), null);
  assert.equal(delegateOfCode(undefined), null);
  assert.equal(delegateOfCode("0x6080604052"), null);
  assert.equal(delegateOfCode(`${designator(OTHER)}00`), null);
});

test("self account: provider EOA, upgraded 7702, foreign delegate, contract code, unread, failed", () => {
  const d = DEFAULT_DELEGATOR_7702;
  assert.deepEqual(selfAccount(PROVIDER, "0x", d), {
    account: { kind: "eoa", owner: OWNER, address: OWNER, deployed: true, delegate: null },
    status: "plain",
  });
  // Mixed-case expected delegator still matches (§8 item 19).
  assert.deepEqual(selfAccount(PROVIDER, designator(d), d.toLowerCase() as Address), {
    account: { kind: "7702", owner: OWNER, address: OWNER, deployed: true, delegate: d },
    status: "smart",
  });
  const foreign = selfAccount(PROVIDER, designator(OTHER), d);
  assert.equal(foreign.status, "unknown-delegate");
  assert.equal(foreign.account.kind, "eoa");
  assert.equal(foreign.account.delegate, OTHER);
  assert.equal(selfAccount(PROVIDER, "0x6080604052", d).status, "unknown-delegate");
  assert.equal(selfAccount(PROVIDER, undefined, d).status, "loading");
  assert.equal(selfAccount(PROVIDER, null, d, true).status, "error");
  // The address never waits on the read.
  assert.equal(selfAccount(PROVIDER, undefined, d).account.address, OWNER);
});

test("self account: the Verex wallet is a 7702 account, deployed only once upgraded", () => {
  const d = DEFAULT_DELEGATOR_7702;
  assert.deepEqual(selfAccount(LOCAL, "0x", d).account, {
    kind: "7702",
    owner: OWNER,
    address: OWNER,
    deployed: false,
    delegate: null,
  });
  assert.equal(selfAccount(LOCAL, designator(d), d).account.deployed, true);
  assert.equal(selfAccount(LOCAL, undefined, d).account.kind, "7702");
});

// ── /config, read defensively ───────────────────────────────────────────────

test("today's /config (no smart-wallet fields) gives plain wallets only", () => {
  const cfg = smartWalletConfig(TODAY);
  assert.equal(cfg.localWalletAllowed, false);
  assert.equal(cfg.safeFactory, null);
  assert.equal(cfg.aaAvailable, false);
  assert.equal(cfg.activeExchange, "legacy");
  assert.equal(cfg.delegator, DEFAULT_DELEGATOR_7702);
  assert.equal(cfg.relayer, null);
  assert.equal(cfg.exchange, EXCHANGE_A);
  assert.deepEqual(tradeFromAvailability(cfg, undefined), { self: true, safe: false, "4337": false });
  // And a null config (API unreachable) the same.
  assert.deepEqual(tradeFromAvailability(smartWalletConfig(null), undefined), { self: true, safe: false, "4337": false });
});

test("malformed or zero fields read as off", () => {
  const cfg = smartWalletConfig({
    ...TODAY,
    safeFactory: zeroAddress,
    localWalletAllowed: "yes" as unknown as boolean,
    activeExchange: "erc1271",
    aa: null,
    rpcUrl: "ws://127.0.0.1:8545",
    smartAccount: { delegator: "nonsense" } as unknown as ApiConfig["smartAccount"],
  });
  assert.equal(cfg.safeFactory, null);
  assert.equal(cfg.localWalletAllowed, false);
  assert.equal(cfg.aaAvailable, false, "erc1271 without an aa block is not 4337");
  assert.equal(cfg.rpcUrl, null);
  assert.equal(cfg.delegator, DEFAULT_DELEGATOR_7702);
});

test("availability: Safe needs a factory and a non-reverting getSafeAddress; 4337 needs erc1271 + aa", () => {
  const safeCfg = smartWalletConfig(WITH_SAFE);
  assert.equal(tradeFromAvailability(safeCfg, undefined).safe, true, "not read yet counts as available");
  assert.equal(tradeFromAvailability(safeCfg, SAFE).safe, true);
  assert.equal(tradeFromAvailability(safeCfg, null).safe, false, "reverted → hidden");
  assert.equal(tradeFromAvailability(safeCfg, SAFE)["4337"], false);
  assert.equal(tradeFromAvailability(smartWalletConfig(ON_B), SAFE)["4337"], true);
  assert.equal(effectiveTradeFrom("4337", tradeFromAvailability(safeCfg, SAFE)), "self");
  assert.equal(effectiveTradeFrom("safe", tradeFromAvailability(safeCfg, SAFE)), "safe");
});

// ── the saved choice ────────────────────────────────────────────────────────

test("trade-from map: per owner, case-insensitive, garbage-proof", () => {
  assert.deepEqual(parseTradeFromMap(null), {});
  assert.deepEqual(parseTradeFromMap("not json"), {});
  assert.deepEqual(parseTradeFromMap("[1,2]"), {});
  const map = parseTradeFromMap(
    JSON.stringify({ [OWNER]: "safe", "0xnotanaddress": "safe", [SAFE.toLowerCase()]: "bogus" }),
  );
  assert.deepEqual(map, { [OWNER.toLowerCase()]: "safe" });
  assert.equal(tradeFromFor(map, OWNER.toLowerCase() as Address), "safe");
  assert.equal(tradeFromFor(map, SAFE), "self");
  assert.equal(tradeFromFor(map, null), "self");
  const next = withTradeFrom(map, SAFE, "4337");
  assert.equal(tradeFromFor(next, SAFE), "4337");
  assert.deepEqual(map, { [OWNER.toLowerCase()]: "safe" }, "the input map is not mutated");
  assert.deepEqual(withTradeFrom(next, OWNER, "self"), { [SAFE.toLowerCase()]: "4337" }, "self is the default, so not stored");
});

test("summary key is ext:<owner>:<mode>, checksummed", () => {
  assert.equal(ownerWalletKey(OWNER.toLowerCase() as Address, "safe"), `ext:${OWNER}:safe`);
});

// ── derivation against a (fake) chain ───────────────────────────────────────

test("derive: today's API → self only, no Safe read, the owner's code decides eoa vs 7702", async () => {
  const reads = fakeReads({ code: { [OWNER.toLowerCase()]: designator(DEFAULT_DELEGATOR_7702) } });
  const out = await deriveTradingAccount({ owner: PROVIDER, stored: "safe", cfg: smartWalletConfig(TODAY), reads });
  assert.equal(out.mode, "self", "a saved Safe choice falls back while Safe is off");
  assert.equal(out.account.kind, "7702");
  assert.equal(out.status, "smart");
  assert.deepEqual(out.available, { self: true, safe: false, "4337": false });
  assert.deepEqual(reads.calls, [`getCode:${OWNER}`]);
});

test("derive: Safe mode trades from the Safe address; undeployed until it has code", async () => {
  const cfg = smartWalletConfig(WITH_SAFE);
  const bare = await deriveTradingAccount({ owner: LOCAL, stored: "safe", cfg, reads: fakeReads({ safe: SAFE }) });
  assert.equal(bare.mode, "safe");
  assert.deepEqual(bare.account, { kind: "safe", owner: OWNER, address: SAFE, deployed: false, delegate: null });
  assert.equal(bare.status, "undeployed");
  const live = await deriveTradingAccount({
    owner: LOCAL,
    stored: "safe",
    cfg,
    reads: fakeReads({ safe: SAFE, code: { [SAFE.toLowerCase()]: "0x6080" } }),
  });
  assert.equal(live.account.deployed, true);
  assert.equal(live.status, "smart");
});

test("derive: getSafeAddress reverting hides Safe and falls back to self", async () => {
  for (const safe of [null, new Error("execution reverted")]) {
    const out = await deriveTradingAccount({
      owner: PROVIDER,
      stored: "safe",
      cfg: smartWalletConfig(WITH_SAFE),
      reads: fakeReads({ safe }),
    });
    assert.equal(out.mode, "self");
    assert.equal(out.available.safe, false);
    assert.equal(out.account.address, OWNER);
  }
});

test("derive: 4337 mode on exchange B uses the Hybrid address; a kit failure hides 4337", async () => {
  const cfg = smartWalletConfig(ON_B);
  const out = await deriveTradingAccount({ owner: PROVIDER, stored: "4337", cfg, reads: fakeReads({ safe: SAFE, hybrid: HYBRID }) });
  assert.equal(out.mode, "4337");
  assert.deepEqual(out.account, { kind: "4337", owner: OWNER, address: HYBRID, deployed: false, delegate: null });
  assert.equal(out.status, "undeployed");
  const broken = await deriveTradingAccount({
    owner: PROVIDER,
    stored: "4337",
    cfg,
    reads: fakeReads({ safe: SAFE, hybrid: new Error("no environment") }),
  });
  assert.equal(broken.mode, "self");
  assert.equal(broken.available["4337"], false);
  // On the legacy exchange a saved 4337 choice is parked, not used.
  const legacy = await deriveTradingAccount({
    owner: PROVIDER,
    stored: "4337",
    cfg: smartWalletConfig(WITH_SAFE),
    reads: fakeReads({ safe: SAFE, hybrid: HYBRID }),
  });
  assert.equal(legacy.mode, "self");
  assert.ok(!legacy.account || legacy.account.address === OWNER);
});

test("derive: no RPC or a failing one degrades to self with status error, never throws", async () => {
  const none = await deriveTradingAccount({ owner: LOCAL, stored: "self", cfg: smartWalletConfig(TODAY), reads: null });
  assert.equal(none.status, "error");
  assert.equal(none.account.address, OWNER);
  const down = await deriveTradingAccount({
    owner: PROVIDER,
    stored: "self",
    cfg: smartWalletConfig(TODAY),
    reads: fakeReads({ codeFails: true }),
  });
  assert.equal(down.status, "error");
  assert.equal(down.account.kind, "eoa");
});

// ── the real reads (chainReads) over a fake client ──────────────────────────

/// A fake viem client: the chain id, the exchange's getSafeFactory and
/// getSafeAddress answers, and a log of what was read.
function fakeClient(opts: { chainId?: number; factory: Address; safe?: Address }) {
  const calls: string[] = [];
  const client = {
    async getChainId() {
      calls.push("chainId");
      return opts.chainId ?? 11155111;
    },
    async getCode() {
      calls.push("getCode");
      return undefined;
    },
    async readContract(args: { address: Address; functionName: string; args?: readonly unknown[] }) {
      calls.push(`${args.functionName}@${args.address}`);
      if (args.functionName === "getSafeFactory") return opts.factory;
      if (args.functionName === "getSafeAddress") return opts.safe ?? SAFE;
      throw new Error(`unexpected read ${args.functionName}`);
    },
  };
  return { client: client as unknown as PublicClient, calls };
}

test("chainReads: Safe only when the exchange's factory is non-zero AND the one /config names", async () => {
  const cfg = smartWalletConfig(WITH_SAFE); // safeFactory = FACTORY
  // The same factory (any case, §8 item 19) → the exchange's Safe address.
  for (const factory of [FACTORY, FACTORY.toLowerCase() as Address]) {
    const { client, calls } = fakeClient({ factory });
    assert.equal(await chainReads(cfg, client)!.safeAddress(OWNER), SAFE);
    assert.deepEqual(calls, ["chainId", `getSafeFactory@${EXCHANGE_A}`, `getSafeAddress@${EXCHANGE_A}`]);
  }
  // A different factory on the exchange (a --redeploy-b, a stale config) → no Safe, and no address derived from it.
  const other = fakeClient({ factory: OTHER });
  assert.equal(await chainReads(cfg, other.client)!.safeAddress(OWNER), null);
  assert.deepEqual(other.calls, ["chainId", `getSafeFactory@${EXCHANGE_A}`], "getSafeAddress is never read");
  // Factory unset on the exchange → no Safe.
  assert.equal(await chainReads(cfg, fakeClient({ factory: zeroAddress }).client)!.safeAddress(OWNER), null);
  // /config without a factory → no read at all.
  const off = fakeClient({ factory: FACTORY });
  assert.equal(await chainReads(smartWalletConfig(TODAY), off.client)!.safeAddress(OWNER), null);
  assert.deepEqual(off.calls, []);
});

test("derive over chainReads: a factory mismatch hides Safe and a saved Safe choice falls back to self", async () => {
  const cfg = smartWalletConfig(WITH_SAFE);
  const mismatch = await deriveTradingAccount({
    owner: PROVIDER,
    stored: "safe",
    cfg,
    reads: chainReads(cfg, fakeClient({ factory: OTHER }).client),
  });
  assert.equal(mismatch.mode, "self");
  assert.equal(mismatch.available.safe, false);
  assert.equal(mismatch.safeAddress, null);
  assert.equal(mismatch.account.address, OWNER);
  const match = await deriveTradingAccount({
    owner: PROVIDER,
    stored: "safe",
    cfg,
    reads: chainReads(cfg, fakeClient({ factory: FACTORY }).client),
  });
  assert.equal(match.mode, "safe");
  assert.equal(match.account.address, SAFE);
  assert.equal(match.status, "undeployed");
});

test("chainReads: an RPC on another chain answers nothing (Safe hidden)", async () => {
  const cfg = smartWalletConfig(WITH_SAFE);
  const out = await deriveTradingAccount({
    owner: PROVIDER,
    stored: "safe",
    cfg,
    reads: chainReads(cfg, fakeClient({ factory: FACTORY, chainId: 1 }).client),
  });
  assert.equal(out.available.safe, false);
  assert.equal(out.status, "error");
});

// ── /config: only a live answer counts ──────────────────────────────────────

test("isLiveConfig: the browse-only fallback (chainId 0) never counts; a real answer does", async () => {
  assert.equal(isLiveConfig(TODAY), true);
  assert.equal(isLiveConfig(WITH_SAFE), true);
  assert.equal(isLiveConfig(null), false);
  assert.equal(isLiveConfig(undefined), false);
  assert.equal(isLiveConfig({ ...TODAY, chainId: 0 }), false);
  assert.equal(isLiveConfig({ ...TODAY, chainId: Number.NaN }), false);
  assert.equal(isLiveConfig({ ...TODAY, chainId: "11155111" as unknown as number }), false);
  // getConfig's own fallback when the fetch fails: exactly what WalletProvider must ignore.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  try {
    const { getConfig } = await import("../src/lib/api");
    const fallback = await getConfig();
    assert.equal(fallback.chainId, 0);
    assert.equal(isLiveConfig(fallback), false);
    // And a failed fallback would have read as "no Verex wallet here" — the bug this guards.
    assert.equal(smartWalletConfig(fallback).localWalletAllowed, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("config retry backoff: 1 s doubling to a 30 s cap", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 50].map(configRetryDelayMs), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.equal(configRetryDelayMs(-3), 1000);
  assert.equal(configRetryDelayMs(Number.NaN), 30000);
});

test("the 4337 address is derived offline with no MetaMask analytics: anvil #1 → its deployed Hybrid (spec §8)", async () => {
  await withAnalyticsOn(async () => {
    const before = analyticsCalls.length;
    const address = await hybridAddressFor("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    assert.equal(address, "0x4663f3D1EB3d820dAE3335eB792ABE4E45e38c1b");
    // Any letter case gives the same checksummed account.
    assert.equal(await hybridAddressFor("0x70997970c51812dc3a010c7d01b50e0d17dc79c8" as Address), address);
    await settle();
    assert.equal(analyticsCalls.length - before, 0, `analytics calls: ${analyticsCalls.join(", ")}`);

    // Control: the kit's tracked entry, under the same conditions, does post
    // (answered by the firewall above) and derives the same address. So the
    // zero above means "nothing tracked", not "the probe can't see it".
    const { toMetaMaskSmartAccount, Implementation } = await import("@metamask/smart-accounts-kit");
    // A closed port: an RPC the kit tried would fail this test.
    const client = verexReadClient({ chainId: 11155111, rpcUrl: "http://127.0.0.1:9" });
    const tracked = await toMetaMaskSmartAccount({
      client,
      implementation: Implementation.Hybrid,
      deployParams: ["0x70997970C51812dc3A010C7d01b50e0d17dc79C8", [], [], []],
      deploySalt: "0x",
    });
    assert.equal(getAddress(tracked.address), address);
    for (let i = 0; i < 20 && analyticsCalls.length === before; i++) await settle(100);
    assert.ok(analyticsCalls.length > before, "the control call was expected to reach the analytics host");
    assert.ok(analyticsCalls.slice(before).every((u) => new URL(u).hostname === MM_ANALYTICS_HOST));
  });
});

test("no web source loads the MetaMask kit's tracked main entry (only `import type` or the /utils entry)", () => {
  const src = fileURLToPath(new URL("../src", import.meta.url));
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name)) files.push(p);
    }
  };
  walk(src);
  assert.ok(files.length > 20, "the scan found the web sources");
  const MAIN = String.raw`["']@metamask/smart-accounts-kit["']`;
  const offenders: string[] = [];
  let typeOnly = 0;
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    // Static imports / re-exports of the main entry: only `import type … from` is allowed.
    for (const m of text.matchAll(new RegExp(String.raw`(?:^|[;\n])\s*(import|export)\s+(type\s+)?[^;]*?from\s*` + MAIN, "g"))) {
      if (m[1] === "import" && m[2]) typeOnly++;
      else offenders.push(`${file}: ${m[0].trim().slice(0, 80)}`);
    }
    // Dynamic imports, requires and bare side-effect imports of the main entry.
    for (const re of [String.raw`import\(\s*` + MAIN + String.raw`\s*\)`, String.raw`require\(\s*` + MAIN + String.raw`\s*\)`, String.raw`(?:^|\n)\s*import\s*` + MAIN]) {
      for (const m of text.matchAll(new RegExp(re, "g"))) offenders.push(`${file}: ${m[0].trim()}`);
    }
  }
  assert.deepEqual(offenders, []);
  assert.ok(typeOnly >= 1, "smart-account-4337.ts imports the kit's types only");
});

// ── the Verex wallet's key ──────────────────────────────────────────────────

class MemoryStorage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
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

test("local key: parse accepts 64 hex with or without 0x, refuses everything else", async () => {
  const { parsePrivateKey } = await import("../src/lib/local-wallet");
  const hex = "ab".repeat(32);
  assert.equal(parsePrivateKey(hex), `0x${hex}`);
  assert.equal(parsePrivateKey(`  0x${hex.toUpperCase()}\n`), `0x${hex}`);
  assert.equal(parsePrivateKey(`0X${hex}`), `0x${hex}`);
  assert.equal(parsePrivateKey(hex.slice(2)), null);
  assert.equal(parsePrivateKey(`${hex}00`), null);
  assert.equal(parsePrivateKey(`0x${"zz".repeat(32)}`), null);
  assert.equal(parsePrivateKey(`0x${"00".repeat(32)}`), null);
  assert.equal(parsePrivateKey("test test test test test test test test test test test junk"), null);
});

test("local key: create once, import replaces, forget drops the key and its delegations", async () => {
  const mem = new MemoryStorage();
  (globalThis as { localStorage?: unknown }).localStorage = mem;
  try {
    const lw = await import("../src/lib/local-wallet");
    assert.equal(await lw.localAddress(), null);
    const a = await lw.createLocalWallet();
    assert.equal(await lw.createLocalWallet(), a, "never replaces an existing key");
    assert.equal(await lw.localAddress(), a);
    assert.match(mem.getItem(lw.LOCAL_KEY_STORAGE)!, /^0x[0-9a-f]{64}$/);

    // A throwaway key generated here, never a known or funded one.
    const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
    const other = generatePrivateKey();
    const b = privateKeyToAccount(other).address;
    mem.setItem(`${lw.LOCAL_DELEGATIONS_PREFIX}${a}:${EXCHANGE_A}`, "{}");
    await assert.rejects(lw.importLocalKey("nope"), { name: "LocalKeyError" });
    assert.equal(await lw.localAddress(), a, "a bad import leaves the key alone");
    // The curve order n is 64 hex digits but not a usable key.
    await assert.rejects(
      lw.importLocalKey("fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141"),
      { name: "LocalKeyError" },
    );
    assert.equal(await lw.importLocalKey(other.slice(2)), b);
    assert.equal(await lw.localAddress(), b);
    assert.equal(mem.getItem(`${lw.LOCAL_DELEGATIONS_PREFIX}${a}:${EXCHANGE_A}`), null, "the replaced wallet's delegations go");

    mem.setItem(`${lw.LOCAL_DELEGATIONS_PREFIX}${b.toLowerCase()}:${EXCHANGE_A}`, "{}");
    mem.setItem("verex-account", "3");
    await lw.forgetLocalKey();
    assert.equal(await lw.localAddress(), null);
    assert.equal(mem.getItem(`${lw.LOCAL_DELEGATIONS_PREFIX}${b.toLowerCase()}:${EXCHANGE_A}`), null);
    assert.equal(mem.getItem("verex-account"), "3", "other storage is untouched");
    assert.match(lw.keyFileText(b, other), /TEST key/);
  } finally {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

// ── relay client helpers ────────────────────────────────────────────────────

test("relay errors map 400 / 429 / 503 to their message keys; any other 5xx is a failure, not a refusal", async () => {
  const { relayErrorKind, relayErrorKey, toWireJson } = await import("../src/lib/api");
  assert.equal(relayErrorKind(400, { error: "template mismatch" }), "rejected");
  assert.equal(relayErrorKind(400, { error: "x", code: "rejected" }), "rejected");
  assert.equal(relayErrorKind(404, null), "rejected");
  assert.equal(relayErrorKind(429, { error: "slow down" }), "rateLimited");
  assert.equal(relayErrorKind(429, { error: "x", code: "rateLimited" }), "rateLimited");
  assert.equal(relayErrorKind(503, { error: "daily gas budget exhausted" }), "budgetExhausted");
  assert.equal(relayErrorKind(503, { error: "relayer disabled" }), "disabled");
  assert.equal(relayErrorKind(503, null), "disabled");
  assert.equal(relayErrorKind(503, { error: "x", code: "budgetExhausted" }), "budgetExhausted");
  assert.equal(relayErrorKind(503, { error: "budget", code: "disabled" }), "disabled", "503: the code wins over the text");
  // A crashed relay route (the API's replyRelayError answers a non-RelayError with 500 and no code), or the
  // /backend proxy failing to reach the API: the server failed, the request wasn't refused.
  assert.equal(relayErrorKind(500, null), "failed");
  assert.equal(relayErrorKind(500, { error: "execution reverted" }), "failed");
  assert.equal(relayErrorKind(502, null), "failed");
  assert.equal(relayErrorKind(504, { error: "gateway timeout" }), "failed");
  assert.equal(relayErrorKind(500, { error: "x", code: "rejected" }), "failed", "only a 503 carries a coded refusal at 5xx");
  assert.equal(relayErrorKind(500, { error: "x", code: "budgetExhausted" }), "failed");
  assert.equal(relayErrorKey("failed"), "relay.failed");
  assert.equal(relayErrorKey("rateLimited"), "relay.rateLimited");
  assert.equal(toWireJson({ nonce: BigInt(5), v: [BigInt(1)], s: "0x" }), '{"nonce":"5","v":["1"],"s":"0x"}');
});
