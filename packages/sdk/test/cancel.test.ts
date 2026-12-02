import { describe, expect, it } from "vitest";
import { createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  cancelOrderTypedData,
  recoverCancelSigner,
  signCancelOrder,
  type CancelOrderMessage,
  type OrderDomain,
} from "../src";

// The API admits a signed cancel only when it recovers to the order's maker,
// so these pin the cases that decide that: a real signature recovers to its
// signer, and anything the signature does not cover (another order, another
// deadline, another chain) recovers to someone else.
const DOMAIN: OrderDomain = {
  chainId: 11155111,
  verifyingContract: "0xf13D09eD3cbdD1C930d4de74808de1f33B6b3D4f",
};
const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as const;
const account = privateKeyToAccount(KEY);
const CANCEL: CancelOrderMessage = { orderId: "cmabc123order", deadline: 1_900_000_000n };

describe("cancelOrderTypedData", () => {
  it("uses Verex's order domain and the CancelOrder type", () => {
    const typed = cancelOrderTypedData(CANCEL, DOMAIN);
    expect(typed.domain).toEqual({
      name: "Polymarket CTF Exchange",
      version: "1",
      chainId: 11155111,
      verifyingContract: DOMAIN.verifyingContract,
    });
    expect(typed.primaryType).toBe("CancelOrder");
    expect(typed.types.CancelOrder).toEqual([
      { name: "orderId", type: "string" },
      { name: "deadline", type: "uint256" },
    ]);
    expect(typed.message).toEqual({ orderId: CANCEL.orderId, deadline: CANCEL.deadline });
  });
});

describe("signCancelOrder / recoverCancelSigner", () => {
  it("recovers the signer (local account)", async () => {
    const sig = await signCancelOrder(CANCEL, DOMAIN, account);
    expect(await recoverCancelSigner(CANCEL, DOMAIN, sig)).toBe(account.address);
  });

  it("signs the same bytes from a raw key and from a WalletClient", async () => {
    const fromAccount = await signCancelOrder(CANCEL, DOMAIN, account);
    const fromKey = await signCancelOrder(CANCEL, DOMAIN, { privateKey: KEY });
    // The transport is never called: a local account signs in-process.
    const client = createWalletClient({ account, transport: http("http://127.0.0.1:1") });
    const fromClient = await signCancelOrder(CANCEL, DOMAIN, client);
    expect(fromKey).toBe(fromAccount);
    expect(fromClient).toBe(fromAccount);
  });

  it("does not recover the signer for a different order id", async () => {
    const sig = await signCancelOrder(CANCEL, DOMAIN, account);
    const other = await recoverCancelSigner({ ...CANCEL, orderId: "cmother000order" }, DOMAIN, sig);
    expect(other).not.toBe(account.address);
  });

  it("does not recover the signer for a different deadline", async () => {
    const sig = await signCancelOrder(CANCEL, DOMAIN, account);
    const other = await recoverCancelSigner({ ...CANCEL, deadline: CANCEL.deadline + 600n }, DOMAIN, sig);
    expect(other).not.toBe(account.address);
  });

  it("does not recover the signer on another chain", async () => {
    const sig = await signCancelOrder(CANCEL, DOMAIN, account);
    const other = await recoverCancelSigner(CANCEL, { ...DOMAIN, chainId: 31337 }, sig);
    expect(other).not.toBe(account.address);
  });
});
