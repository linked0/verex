// The trading preflight (src/preflight.ts, P3 §9): which contracts are
// checked, how a missing or unreadable one is reported, the ~60 s cache that
// keeps GET /config from costing an RPC round per request, and the gate that
// answers 503 on order intake and the relayer routes while the check fails.
// Offline: an injected code reader and clock, and a Fastify instance with
// stand-in routes. Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { getAddress, type Address } from "viem";
import { DELEGATION_MANAGER, DELEGATOR_7702 } from "@verex/sdk";

import type { ChainCtx } from "../src/chain";
import {
  PREFLIGHT_ERROR_TTL_MS,
  PREFLIGHT_READ_TIMEOUT_MS,
  PREFLIGHT_TTL_MS,
  checkCode,
  makePreflight,
  needsPreflight,
  preflightRefusal,
  preflightTargets,
  registerPreflightGate,
  type CodeReader,
  type PreflightChain,
  type PreflightResult,
} from "../src/preflight";

const JUSD: Address = "0x9aAE996165b442F77405381fD520F5f5875a79eC";
const CTF: Address = "0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc";
const EXCHANGE_A: Address = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6";
const EXCHANGE_B: Address = "0xADdFC5A8e081398bC233f26A6616fa98B21F3F38";
const FACTORY: Address = "0xDeED1eee6f80176aBF5d9f2Ba95c613891Fe7877";

const FORK: PreflightChain = {
  chainId: 11155111,
  jusdAddr: JUSD,
  ctfAddr: CTF,
  legacyExchangeAddr: EXCHANGE_A,
  exchange1271Addr: EXCHANGE_B,
  safeFactoryAddr: FACTORY,
};
const DEVNET: PreflightChain = { ...FORK, chainId: 313370, exchange1271Addr: null, safeFactoryAddr: null };
const ANVIL: PreflightChain = { ...FORK, chainId: 31337, exchange1271Addr: null, safeFactoryAddr: null };

/// A code reader over a set of addresses that have code; counts its reads.
function codeAt(withCode: Address[], opts: { fail?: Address[] } = {}) {
  const has = new Set(withCode.map((a) => a.toLowerCase()));
  const fail = new Set((opts.fail ?? []).map((a) => a.toLowerCase()));
  const reads: Address[] = [];
  const read: CodeReader = async (address) => {
    reads.push(address);
    await Promise.resolve();
    if (fail.has(address.toLowerCase())) {
      throw new Error("HTTP request failed. URL: https://rpc.example/v2/SECRET_API_KEY");
    }
    return has.has(address.toLowerCase()) ? "0x6080604052" : undefined;
  };
  return { read, reads };
}

const ALL = [JUSD, CTF, EXCHANGE_A, EXCHANGE_B, FACTORY, DELEGATOR_7702, DELEGATION_MANAGER];

// ── What is checked ─────────────────────────────────────────────────────────

test("targets: jUSD, CTF, the legacy exchange; B and the Safe factory when set; the 7702 pieces on smart-account chains", () => {
  assert.deepEqual(preflightTargets(FORK), [
    { name: "jusd", address: JUSD },
    { name: "ctf", address: CTF },
    { name: "exchanges.legacy", address: EXCHANGE_A },
    { name: "exchanges.erc1271", address: EXCHANGE_B },
    { name: "safeFactory", address: FACTORY },
    { name: "smartAccount.delegator", address: DELEGATOR_7702 },
    { name: "smartAccount.delegationManager", address: DELEGATION_MANAGER },
  ]);
  // The devnet before P3-DEPLOY's B and F: the backbone plus the 7702 pieces.
  assert.deepEqual(
    preflightTargets(DEVNET).map((t) => t.name),
    ["jusd", "ctf", "exchanges.legacy", "smartAccount.delegator", "smartAccount.delegationManager"],
  );
  // Plain anvil offers no smart accounts, so the MetaMask contracts aren't required there.
  assert.deepEqual(preflightTargets(ANVIL).map((t) => t.name), ["jusd", "ctf", "exchanges.legacy"]);
  // Addresses come back checksummed whatever case ChainConfig holds.
  assert.equal(preflightTargets({ ...ANVIL, jusdAddr: JUSD.toLowerCase() as Address })[0]!.address, getAddress(JUSD));
});

test("checkCode: ok when every target has code; empty code ('0x', undefined, null, '') is missing", async () => {
  const targets = preflightTargets(FORK);
  assert.deepEqual(await checkCode(targets, codeAt(ALL).read), { ok: true, missing: [] });
  const r = await checkCode(targets, codeAt([CTF, EXCHANGE_B, FACTORY, DELEGATOR_7702, DELEGATION_MANAGER]).read);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, [
    { name: "jusd", address: JUSD },
    { name: "exchanges.legacy", address: EXCHANGE_A },
  ]);
  assert.equal(r.error, undefined, "missing code is not a read error");
  for (const empty of ["0x", "", null, undefined]) {
    const one = await checkCode([{ name: "jusd", address: JUSD }], async () => empty);
    assert.deepEqual(one.missing.map((m) => m.name), ["jusd"], `code ${JSON.stringify(empty)}`);
  }
});

test("checkCode: a read the node doesn't answer is missing with an error that names the target, never the RPC URL", async () => {
  const r = await checkCode(preflightTargets(FORK), codeAt(ALL, { fail: [CTF] }).read);
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, [{ name: "ctf", address: CTF }]);
  assert.equal(r.error, "the node did not answer eth_getCode for ctf");
  assert.equal(JSON.stringify(r).includes("SECRET_API_KEY"), false);
  assert.equal(JSON.stringify(r).includes("rpc.example"), false);
});

test("checkCode: a node that never answers is given up on after the time limit, not waited for", async () => {
  // Accepts the read and hangs: before the limit, GET /config hung with it (41 s through viem).
  const hangs: CodeReader = (address) => (address === CTF ? new Promise<never>(() => {}) : Promise.resolve("0x60"));
  const started = Date.now();
  const r = await checkCode(preflightTargets(FORK), hangs, 30);
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(r, {
    ok: false,
    missing: [{ name: "ctf", address: CTF }],
    error: "the node did not answer eth_getCode for ctf",
  });
  // The cached preflight passes its limit on, and /config's default is a few seconds.
  assert.equal((await makePreflight({ readTimeoutMs: 30 })(FORK, hangs)).ok, false);
  assert.equal(PREFLIGHT_READ_TIMEOUT_MS, 5_000);
});

// ── The cache ───────────────────────────────────────────────────────────────

test("cache: one round of reads per 60 s for the same chain; then it reads again", async () => {
  let t = 1_000_000;
  const pf = makePreflight({ now: () => t });
  const c = codeAt(ALL);
  assert.equal((await pf(FORK, c.read)).ok, true);
  assert.equal(c.reads.length, 7);
  for (let i = 0; i < 50; i++) await pf(FORK, c.read); // fifty /config requests
  assert.equal(c.reads.length, 7, "answered from the cache");
  t += PREFLIGHT_TTL_MS - 1;
  await pf(FORK, c.read);
  assert.equal(c.reads.length, 7);
  t += 1;
  await pf(FORK, c.read);
  assert.equal(c.reads.length, 14, "60 s later: one new round");
  assert.equal(PREFLIGHT_TTL_MS, 60_000);
});

test("cache: concurrent callers share one round; a new ChainConfig (redeploy) is checked at once", async () => {
  const pf = makePreflight({ now: () => 5 });
  const c = codeAt(ALL);
  const answers = await Promise.all(Array.from({ length: 20 }, () => pf(FORK, c.read)));
  assert.equal(c.reads.length, 7, "twenty parallel requests, one round");
  assert.ok(answers.every((a) => a.ok));
  // A redeploy writes new addresses: a different key, read now (and found empty).
  const NEW_JUSD = getAddress("0x3090fb4f937b7e45a721fe030db37df2b6c619a6"); // the Jayverse jUSD
  const r = await pf({ ...FORK, jusdAddr: NEW_JUSD }, c.read);
  assert.equal(c.reads.length, 14);
  assert.deepEqual(r.missing, [{ name: "jusd", address: NEW_JUSD }]);
  // A flip to the devnet's chain id is a new key too.
  await pf({ ...FORK, chainId: 313370 }, c.read);
  assert.equal(c.reads.length, 21);
});

test("cache: a missing contract is cached like a pass; a node error only for 5 s", async () => {
  let t = 0;
  const pf = makePreflight({ now: () => t });
  const gone = codeAt([]);
  assert.equal((await pf(DEVNET, gone.read)).ok, false);
  t += PREFLIGHT_ERROR_TTL_MS + 1;
  await pf(DEVNET, gone.read);
  assert.equal(gone.reads.length, 5, "no code is an answer: kept for the full minute");

  const pf2 = makePreflight({ now: () => t });
  const flaky = codeAt(ALL, { fail: [JUSD] });
  assert.ok((await pf2(DEVNET, flaky.read)).error);
  t += PREFLIGHT_ERROR_TTL_MS - 1;
  await pf2(DEVNET, flaky.read);
  assert.equal(flaky.reads.length, 5);
  t += 1;
  const healed = codeAt(ALL);
  assert.deepEqual(await pf2(DEVNET, healed.read), { ok: true, missing: [] }, "5 s later the node is asked again");
  assert.equal(PREFLIGHT_ERROR_TTL_MS, 5_000);
});

// ── The gate ────────────────────────────────────────────────────────────────

test("needsPreflight: POST /orders, POST /trade and every POST /relayer/* route; nothing else", () => {
  for (const r of ["/orders", "/trade", "/relayer/7702/setup", "/relayer/7702/redeem", "/relayer/safe/create", "/relayer/safe/exec"]) {
    assert.equal(needsPreflight("POST", r), true, r);
  }
  assert.equal(needsPreflight("GET", "/relayer/status"), false);
  assert.equal(needsPreflight("GET", "/orders"), false);
  assert.equal(needsPreflight("DELETE", "/orders/:id"), false, "cancelling stays possible");
  for (const r of ["/faucet", "/redeem", "/market-groups", "/aa/paymaster", "/aa/bundler", "/webhooks/stripe"]) {
    assert.equal(needsPreflight("POST", r), false, r);
  }
  assert.equal(needsPreflight("POST", undefined), false);
});

test("preflightRefusal: code 'disabled', the missing contracts in the message, and no 'budget' (the web would misread it)", () => {
  const p: PreflightResult = { ok: false, missing: [{ name: "jusd", address: JUSD }, { name: "ctf", address: CTF }] };
  const body = preflightRefusal(313370, p);
  assert.equal(body.code, "disabled");
  assert.deepEqual(body.preflight, p);
  assert.match(body.error, /^trading is paused: no contract code on chain 313370 at jusd 0x9aAE\S+, ctf 0xf959\S+/);
  const unread = preflightRefusal(313370, { ...p, error: "the node did not answer eth_getCode for jusd, ctf" });
  assert.match(unread.error, /the node did not answer/);
  for (const b of [body, unread]) assert.equal(/budget/i.test(b.error), false);
});

/// A Fastify app with the gate and stand-in routes that count their calls.
async function gatedApp(deps: { chain?: Partial<ChainCtx> | Error; result?: PreflightResult }) {
  const app = Fastify();
  const handled: string[] = [];
  let preflights = 0;
  registerPreflightGate(app, {
    loadChain: async () => {
      if (deps.chain instanceof Error) throw deps.chain;
      return { ...FORK, ...deps.chain } as ChainCtx;
    },
    preflight: async () => {
      preflights++;
      return deps.result ?? { ok: true, missing: [] };
    },
  });
  for (const [method, url] of [
    ["POST", "/orders"],
    ["POST", "/trade"],
    ["POST", "/relayer/7702/setup"],
    ["POST", "/relayer/safe/exec"],
    ["GET", "/relayer/status"],
    ["GET", "/markets"],
    ["POST", "/faucet"],
    ["DELETE", "/orders/:id"],
  ] as const) {
    app.route({ method, url, handler: async () => {
      handled.push(`${method} ${url}`);
      return { ok: true };
    } });
  }
  await app.ready();
  return { app, handled, preflights: () => preflights };
}

const DEAD: PreflightResult = { ok: false, missing: [{ name: "jusd", address: JUSD }, { name: "ctf", address: CTF }, { name: "exchanges.legacy", address: EXCHANGE_A }] };

test("gate: while the preflight fails, order intake and the relayer routes answer 503 and never reach their handler", async () => {
  const g = await gatedApp({ chain: { chainId: 313370 }, result: DEAD });
  for (const url of ["/orders", "/trade", "/relayer/7702/setup", "/relayer/safe/exec", "/%72elayer/7702/setup"]) {
    const r = await g.app.inject({ method: "POST", url, payload: {} });
    assert.equal(r.statusCode, 503, url);
    const body = r.json();
    assert.equal(body.code, "disabled");
    assert.equal(body.preflight.ok, false);
    assert.deepEqual(body.preflight.missing.map((m: { name: string }) => m.name), ["jusd", "ctf", "exchanges.legacy"]);
    assert.match(body.error, /trading is paused: no contract code on chain 313370/);
  }
  assert.deepEqual(g.handled, [], "no handler ran");
  // Reads, browsing, the faucet and cancels are not gated.
  for (const [method, url] of [["GET", "/relayer/status"], ["GET", "/markets"], ["POST", "/faucet"], ["DELETE", "/orders/x"]] as const) {
    assert.equal((await g.app.inject({ method, url, payload: method === "GET" ? undefined : {} })).statusCode, 200, `${method} ${url}`);
  }
  assert.equal(g.preflights(), 5, "the preflight is asked only on gated routes");
  await g.app.close();
});

test("gate: a passing preflight lets everything through; no ChainConfig or chain id 0 leaves the route's own answer", async () => {
  const ok = await gatedApp({});
  assert.equal((await ok.app.inject({ method: "POST", url: "/orders", payload: {} })).statusCode, 200);
  assert.equal((await ok.app.inject({ method: "POST", url: "/relayer/7702/setup", payload: {} })).statusCode, 200);
  assert.deepEqual(ok.handled, ["POST /orders", "POST /relayer/7702/setup"]);
  await ok.app.close();

  for (const chain of [new Error("ChainConfig missing"), { chainId: 0 }]) {
    const g = await gatedApp({ chain, result: DEAD });
    assert.equal((await g.app.inject({ method: "POST", url: "/orders", payload: {} })).statusCode, 200);
    assert.equal(g.preflights(), 0, "nothing to check without a chain");
    await g.app.close();
  }
});
