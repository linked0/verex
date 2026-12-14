// The devnet ETH faucet (lib/devnet-faucet.ts, spec dec-02 §9 D12): when the
// "Get devnet ETH" button is offered, when the balance counts as low, and what
// a faucet answer becomes. The faucet is a fake fetch: the real one spends a
// budget shared by everyone on the devnet.
//
// The web has no test runner of its own; borrow the API's tsx:
//   cd packages/web && ../api/node_modules/.bin/tsx --test test/devnet-faucet.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEther } from "viem";
import { JAYVERSE_DEVNET_ID, jayverseDevnet } from "@verex/sdk";

import {
  DEVNET_FAUCET,
  LOW_NATIVE_WEI,
  devnetFaucetOffered,
  devnetTxUrl,
  isLowNative,
  requestDevnetEth,
} from "../src/lib/devnet-faucet";

const USER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const HASH = `0x${"ab".repeat(32)}`;

type Seen = { url: string; init: RequestInit };

/// A fetch that answers `status` with `body` (an object is sent as JSON, a
/// string as is) and records what it was asked.
function fakeFetch(status: number, body: unknown) {
  const seen: Seen[] = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const text = typeof body === "string" ? body : JSON.stringify(body);
    return new Response(text, { status, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, seen };
}

test("the faucet constant is the devnet's: the sdk's chain id, the host its RPC is on", () => {
  assert.equal(DEVNET_FAUCET.chainId, JAYVERSE_DEVNET_ID);
  const rpc = new URL(jayverseDevnet.rpcUrls.default.http[0]!);
  const faucet = new URL(DEVNET_FAUCET.url);
  assert.equal(faucet.protocol, "https:");
  assert.equal(faucet.host, rpc.host);
  assert.equal(faucet.pathname, "/faucet");
  assert.equal(DEVNET_FAUCET.explorer, jayverseDevnet.blockExplorers?.default.url);
  assert.equal(devnetTxUrl(HASH), `${jayverseDevnet.blockExplorers?.default.url}/tx/${HASH}`);
});

test("offered only on the devnet, and only to an extension wallet", () => {
  assert.equal(devnetFaucetOffered(313370, "external"), true);
  // The Verex wallet's gas is the relayer's; a demo wallet's key is the API's.
  assert.equal(devnetFaucetOffered(313370, "local"), false);
  assert.equal(devnetFaucetOffered(313370, "demo"), false);
  // Any other chain, or no /config yet.
  for (const chainId of [11155111, 31337, 1, 0, null, undefined]) {
    assert.equal(devnetFaucetOffered(chainId, "external"), false, `chain ${chainId}`);
  }
});

test("low means a known balance under 0.01 ETH; unknown is not low", () => {
  assert.equal(LOW_NATIVE_WEI, parseEther("0.01"));
  assert.equal(isLowNative(null), false);
  assert.equal(isLowNative(undefined), false);
  assert.equal(isLowNative(BigInt(0)), true);
  assert.equal(isLowNative(parseEther("0.0099")), true);
  assert.equal(isLowNative(parseEther("0.01")), false);
  assert.equal(isLowNative(parseEther("10")), false);
});

test("a payout: POST {address} as JSON to the faucet, the hash and amount back", async () => {
  const f = fakeFetch(200, { ok: true, status: 200, hash: HASH, amountEth: "10", block: 123, remainingTodayEth: "490" });
  assert.deepEqual(await requestDevnetEth(USER, f.fetchImpl), { ok: true, txHash: HASH, amountEth: "10" });
  assert.equal(f.seen.length, 1);
  const { url, init } = f.seen[0]!;
  assert.equal(url, DEVNET_FAUCET.url);
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, { "content-type": "application/json" });
  assert.deepEqual(JSON.parse(String(init.body)), { address: USER });
});

test("a payout with an odd hash or no amount keeps what it can", async () => {
  const f = fakeFetch(200, { ok: true, hash: "0x1234", amountEth: " " });
  assert.deepEqual(await requestDevnetEth(USER, f.fetchImpl), { ok: true, txHash: null, amountEth: null });
});

test("a refusal comes back in the faucet's own words, with its status", async () => {
  const cap = "per-address daily cap reached (10 ETH); resets at UTC midnight";
  assert.deepEqual(await requestDevnetEth(USER, fakeFetch(429, { ok: false, status: 429, error: cap }).fetchImpl), {
    ok: false,
    error: cap,
    status: 429,
  });
  const ip = "faucet rate limit for this IP; try again later";
  assert.deepEqual(await requestDevnetEth(USER, fakeFetch(429, { ok: false, error: ip }).fetchImpl), {
    ok: false,
    error: ip,
    status: 429,
  });
  const bad = "not a valid EVM address";
  assert.deepEqual(await requestDevnetEth("0xnope", fakeFetch(400, { ok: false, error: bad }).fetchImpl), {
    ok: false,
    error: bad,
    status: 400,
  });
});

test("an answer that isn't the faucet's JSON is a failure with the HTTP status", async () => {
  // A proxy's HTML error page.
  assert.deepEqual(await requestDevnetEth(USER, fakeFetch(502, "<html>Bad Gateway</html>").fetchImpl), {
    ok: false,
    error: "HTTP 502",
    status: 502,
  });
  // A 200 that doesn't say ok: no payout is claimed.
  assert.deepEqual(await requestDevnetEth(USER, fakeFetch(200, { hash: HASH }).fetchImpl), {
    ok: false,
    error: "HTTP 200",
    status: 200,
  });
});

test("an unreachable faucet never throws", async () => {
  const offline = async () => {
    throw new TypeError("Failed to fetch");
  };
  assert.deepEqual(await requestDevnetEth(USER, offline), { ok: false, error: "Failed to fetch" });
  const silent = async () => {
    throw new Error("");
  };
  assert.deepEqual(await requestDevnetEth(USER, silent), { ok: false, error: "the devnet faucet is unreachable" });
});
