import { describe, expect, it } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  getAddress,
  hashTypedData,
  toFunctionSelector,
  type PublicClient,
} from "viem";

import {
  CTFExchangeAbi,
  VerexCTFExchangeAbi,
  createExchangeClient,
  exchange,
  hashOrder,
  orderTypedData,
  recoverOrderSigner,
  signOrder,
  Side,
  SignatureType,
  type Order,
  type OrderDomain,
} from "../src";

// Agent orders (signature type 4): maker = the owner, signer = an agent key the
// owner approved on the exchange with `setAgent`.

// Throwaway in-memory agent key, never used on a chain.
const agent = privateKeyToAccount("0x6666666666666666666666666666666666666666666666666666666666666666");
const OWNER = getAddress("0xaa00000000000000000000000000000000000001");
const EXCHANGE = getAddress("0xb000000000000000000000000000000000000004");
const DOMAIN: OrderDomain = { chainId: 11155111, verifyingContract: EXCHANGE };

const ORDER: Order = {
  salt: 12345n,
  maker: OWNER,
  signer: agent.address,
  taker: "0x0000000000000000000000000000000000000000",
  tokenId: 0xabcdef0123456789n,
  makerAmount: 60_000_000n,
  takerAmount: 100_000_000n,
  expiration: 0n,
  nonce: 7n,
  feeRateBps: 0n,
  side: Side.BUY,
  signatureType: SignatureType.AGENT,
  signature: "0x",
};

describe("type 4 (agent) round trip", () => {
  it("AGENT is 4", () => {
    expect(SignatureType.AGENT).toBe(4);
  });

  it("the agent signs; the signature recovers to the agent, not the owner", async () => {
    const signed = await signOrder(ORDER, DOMAIN, agent);
    expect(hashTypedData(orderTypedData(signed, DOMAIN))).toBe(hashOrder(signed, DOMAIN));
    const recovered = await recoverOrderSigner(signed, DOMAIN);
    expect(recovered).toBe(agent.address);
    expect(recovered.toLowerCase()).not.toBe(OWNER.toLowerCase());
  });

  it("the type and the maker are part of what was signed", async () => {
    const signed = await signOrder(ORDER, DOMAIN, agent);
    expect(await recoverOrderSigner({ ...signed, signatureType: SignatureType.EOA }, DOMAIN)).not.toBe(agent.address);
    expect(await recoverOrderSigner({ ...signed, maker: EXCHANGE }, DOMAIN)).not.toBe(agent.address);
  });
});

describe("encodeSetAgent", () => {
  const args = { agent: agent.address, cap: 25_000_000n, expiry: 1_800_000_000n };

  it("is a call to setAgent(address,uint128,uint64) with the arguments in order", () => {
    const data = exchange.encodeSetAgent(args);
    expect(data.slice(0, 10)).toBe(toFunctionSelector("setAgent(address,uint128,uint64)"));
    const decoded = decodeFunctionData({ abi: VerexCTFExchangeAbi, data });
    expect(decoded.functionName).toBe("setAgent");
    expect(decoded.args).toEqual([agent.address, 25_000_000n, 1_800_000_000n]);
  });

  it("refuses a cap over uint128 and an expiry over uint64 instead of cutting them", () => {
    expect(() => exchange.encodeSetAgent({ ...args, cap: 2n ** 128n })).toThrow();
    expect(() => exchange.encodeSetAgent({ ...args, expiry: 2n ** 64n })).toThrow();
    expect(() => exchange.encodeSetAgent({ ...args, cap: -1n })).toThrow();
  });
});

describe("agentLimits", () => {
  /// A client whose only answer is `result` for eth_call; records the call.
  const stub = (result: () => `0x${string}`) => {
    const calls: { to: string; data: `0x${string}` }[] = [];
    const publicClient = createPublicClient({
      transport: custom(
        {
          request: async ({ method, params }) => {
            if (method !== "eth_call") throw new Error(`unexpected ${method}`);
            calls.push(params[0]);
            return result();
          },
        },
        { retryCount: 0 },
      ),
    }) as PublicClient;
    return { calls, publicClient };
  };

  it("asks the exchange for (maker, agent) and names the two values", async () => {
    const answer = encodeAbiParameters([{ type: "uint128" }, { type: "uint64" }], [12_500_000n, 1_800_000_000n]);
    const { calls, publicClient } = stub(() => answer);
    const want = { remaining: 12_500_000n, expiry: 1_800_000_000n };
    expect(await exchange.agentLimits(publicClient, EXCHANGE, OWNER, agent.address)).toEqual(want);
    expect(await createExchangeClient({ address: EXCHANGE, publicClient }).agentLimits(OWNER, agent.address)).toEqual(want);
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c.to.toLowerCase()).toBe(EXCHANGE.toLowerCase());
      expect(decodeFunctionData({ abi: VerexCTFExchangeAbi, data: c.data })).toEqual({
        functionName: "agentLimits",
        args: [OWNER, agent.address],
      });
    }
  });

  it("rejects when the exchange has no agent orders, rather than answering 'no approval'", async () => {
    const { publicClient } = stub(() => "0x");
    await expect(exchange.agentLimits(publicClient, EXCHANGE, OWNER, agent.address)).rejects.toThrow();
  });
});

describe("VerexCTFExchangeAbi", () => {
  it("has every entry of CTFExchangeAbi, so either ABI reads the shared functions", () => {
    const key = (e: { type: string; name?: string; inputs?: readonly { type: string }[] }) =>
      `${e.type} ${e.name ?? ""}(${(e.inputs ?? []).map((i) => i.type).join(",")})`;
    const verex = new Set(VerexCTFExchangeAbi.map(key));
    expect(CTFExchangeAbi.map(key).filter((k) => !verex.has(k))).toEqual([]);
    for (const k of [
      "function agentLimits(address,address)",
      "function setAgent(address,uint128,uint64)",
      "event AgentSet(address,address,uint128,uint64)",
      "error AgentOrderNotBuy()",
      "error AgentLimitExceeded()",
    ]) {
      expect(verex.has(k), k).toBe(true);
    }
  });
});
