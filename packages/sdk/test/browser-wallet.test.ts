import { describe, expect, it } from "vitest";
import { createWalletClient, custom } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  recoverCancelSigner,
  recoverOrderSigner,
  signCancelOrder,
  signOrder,
  Side,
  SignatureType,
  type Order,
  type OrderDomain,
} from "../src";

// A browser wallet (MetaMask, Jayverse Wallet) is a JSON-RPC account: the key
// is in the wallet, and viem reaches it through an EIP-1193 provider with
// `eth_signTypedData_v4` and a JSON string. This stands in for that provider —
// it parses the JSON the way a wallet does and signs it — so the test proves
// that the JSON round trip (bigints as strings, the EIP712Domain type viem
// adds) signs the same bytes as a local key does.
const KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as const;
const local = privateKeyToAccount(KEY);
const DOMAIN: OrderDomain = {
  chainId: 11155111,
  verifyingContract: "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6",
};

const methods: string[] = [];
const provider = {
  async request({ method, params }: { method: string; params?: unknown }) {
    methods.push(method);
    if (method === "eth_signTypedData_v4") {
      const [address, json] = params as [string, string];
      expect(address.toLowerCase()).toBe(local.address.toLowerCase());
      const { domain, types, primaryType, message } = JSON.parse(json);
      const { EIP712Domain: _domainType, ...rest } = types;
      return local.signTypedData({ domain, types: rest, primaryType, message });
    }
    throw new Error(`mock wallet: ${method} not supported`);
  },
};
// `account: address` (a string) is what makes it a JSON-RPC account.
const wallet = createWalletClient({ account: local.address, transport: custom(provider) });

const ORDER: Order = {
  salt: 987654321n,
  maker: local.address,
  signer: local.address,
  taker: "0x0000000000000000000000000000000000000000",
  tokenId: 0x1234567890abcdef1234567890abcdefn,
  makerAmount: 5_500_000n,
  takerAmount: 10_000_000n,
  expiration: 0n,
  nonce: 0n,
  feeRateBps: 0n,
  side: Side.BUY,
  signatureType: SignatureType.EOA,
  signature: "0x",
};

describe("signing through a browser wallet (EIP-1193, JSON-RPC account)", () => {
  it("signOrder: same signature as a local key, via eth_signTypedData_v4", async () => {
    methods.length = 0;
    const viaWallet = await signOrder(ORDER, DOMAIN, wallet);
    const viaKey = await signOrder(ORDER, DOMAIN, local);
    expect(methods).toEqual(["eth_signTypedData_v4"]);
    expect(viaWallet.signature).toBe(viaKey.signature);
    expect(await recoverOrderSigner(viaWallet, DOMAIN)).toBe(local.address);
  });

  it("signCancelOrder: same signature as a local key, via eth_signTypedData_v4", async () => {
    const cancel = { orderId: "cmx480a280002ovo3a6jh5yl3", deadline: 1_900_000_300n };
    methods.length = 0;
    const viaWallet = await signCancelOrder(cancel, DOMAIN, wallet);
    expect(methods).toEqual(["eth_signTypedData_v4"]);
    expect(viaWallet).toBe(await signCancelOrder(cancel, DOMAIN, local));
    expect(await recoverCancelSigner(cancel, DOMAIN, viaWallet)).toBe(local.address);
  });
});
