// redeemAsSender (lib/external-redeem.ts): what it makes of a redeem that was
// sped up, cancelled or replaced in the wallet. Only the same call at a new
// gas price is still the redeem; whatever else took its nonce paid nothing
// here, even when its receipt is a success (review of PR #30, 2026-12-02).
//
// The web has no test runner of its own; borrow the API's tsx:
//   cd packages/web && ../api/node_modules/.bin/tsx --test test/external-redeem.test.ts
//
// Offline: the API is a stubbed `fetch`, the chain and the wallet are fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Hex } from "viem";

import { redeemAsSender } from "../src/lib/external-redeem";
import type { KindContext } from "../src/lib/wallet-kinds/types";
import { WalletStepError } from "../src/lib/wallets";

const HOLDER = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
const SENT: Hex = `0x${"aa".repeat(32)}`;
const MINED: Hex = `0x${"bb".repeat(32)}`;

/// Redeem with the sent transaction replaced for `reason` (undefined = it mined as sent).
async function redeem(reason?: "repriced" | "cancelled" | "replaced", status: "success" | "reverted" = "success") {
  const reported: string[] = [];
  const config = { ctf: "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6", jusd: "0xADdFC5A8e081398bC233f26A6616fa98B21F3F38" };
  const publicClient = {
    readContract: async () => BigInt(1), // the payout is on-chain, and both tokens are held
    simulateContract: async () => ({ request: {} }),
    waitForTransactionReceipt: async (args: { hash: Hex; onReplaced?: (r: { reason: string }) => void }) => {
      if (reason) args.onReplaced?.({ reason });
      return { status, transactionHash: reason ? MINED : args.hash };
    },
  };
  const ctx = {
    config,
    publicClient,
    tradingAccount: { kind: "eoa", address: HOLDER },
    signer: { config, walletClient: { account: { address: HOLDER }, writeContract: async () => SENT } },
  } as unknown as KindContext;

  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string, init?: { body?: string }) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (String(input).startsWith("/backend/markets/")) return json({ conditionId: SENT, yesTokenId: "11", noTokenId: "22" });
    const { txHash } = JSON.parse(init!.body!);
    reported.push(txHash);
    return json({ slug: "m", jusdReceived: 5, txHash, recorded: true });
  }) as typeof fetch;
  try {
    return { result: await redeemAsSender(ctx, { slug: "m" }), reported };
  } catch (error) {
    return { error, reported };
  } finally {
    globalThis.fetch = real;
  }
}

test("mined as sent: reported under its own hash", async () => {
  const r = await redeem();
  assert.deepEqual(r.result, { txHash: SENT, jusdReceived: 5, recorded: true });
  assert.deepEqual(r.reported, [SENT]);
});

test("sped up (the same call): still the redeem, reported under the hash that mined", async () => {
  const r = await redeem("repriced");
  assert.deepEqual(r.result, { txHash: MINED, jusdReceived: 5, recorded: true });
  assert.deepEqual(r.reported, [MINED]);
});

test("cancelled or replaced by another transaction: not paid, nothing reported", async () => {
  for (const reason of ["cancelled", "replaced"] as const) {
    const r = await redeem(reason);
    assert.ok(r.error instanceof WalletStepError, `${reason}: ${String(r.error ?? "no error")}`);
    assert.equal(r.error.key, "redeem.notThrough");
    assert.deepEqual(r.reported, []);
  }
});

test("reverted: not paid, nothing reported", async () => {
  const r = await redeem("repriced", "reverted");
  assert.ok(r.error instanceof WalletStepError);
  assert.deepEqual(r.reported, []);
});
