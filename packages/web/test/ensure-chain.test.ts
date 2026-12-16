// ensureChain (lib/wallets.ts) against a mock EIP-1193 provider: the switch,
// MetaMask's 4902 → wallet_addEthereumChain → switch again, and 4001 mapped to
// a message key. Spec step 14 / §3 step 5.
//
// The web has no test runner of its own; borrow the API's tsx:
//   cd packages/web && ../api/node_modules/.bin/tsx --test test/ensure-chain.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletClient, custom } from "viem";

import {
  COINBASE_RDNS,
  ensureChain,
  isUserRejection,
  JAYVERSE_RDNS,
  METAMASK_RDNS,
  WalletStepError,
  type ChainTarget,
  type Eip1193Provider,
  walletErrorCode,
} from "../src/lib/wallets";

const DEVNET: ChainTarget = {
  chainId: 313370,
  chainName: "Jayverse Devnet",
  rpcUrl: "https://devnet.jaylabs.xyz/rpc",
  nativeSymbol: "ETH",
};
const DEVNET_HEX = "0x4c81a";
const SEPOLIA_HEX = "0xaa36a7";

type Call = { method: string; params?: unknown };
type Handler = (params: unknown, wallet: { chainId: number }) => unknown;

/// A wallet that starts on `start` and answers by method; unlisted methods
/// throw. A switch handler that doesn't throw moves the wallet.
function mockWallet(start: number, handlers: Partial<Record<string, Handler>>) {
  const wallet = { chainId: start };
  const calls: Call[] = [];
  const provider: Eip1193Provider = {
    async request({ method, params }) {
      calls.push({ method, params });
      if (method === "eth_chainId") return `0x${wallet.chainId.toString(16)}`;
      const h = handlers[method];
      if (!h) throw new Error(`unexpected ${method}`);
      return h(params, wallet);
    },
  };
  return { provider, calls, wallet, methods: () => calls.map((c) => c.method) };
}

const rpcError = (code: number, message = `error ${code}`) => Object.assign(new Error(message), { code });
const switchesTo = (params: unknown, wallet: { chainId: number }) => {
  wallet.chainId = Number((params as [{ chainId: string }])[0].chainId);
  return null;
};

async function rejectsWithKey(p: Promise<unknown>, key: string, vars?: Record<string, unknown>) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof WalletStepError, `expected WalletStepError, got ${String(e)}`);
    assert.equal(e.key, key);
    if (vars) assert.deepEqual(e.vars, vars);
    return true;
  });
}

test("(a) already on the chain: no switch", async () => {
  const w = mockWallet(313370, {});
  assert.equal(await ensureChain(w.provider, METAMASK_RDNS, DEVNET), 313370);
  assert.deepEqual(w.methods(), ["eth_chainId"]);
});

test("(b) the switch succeeds", async () => {
  const w = mockWallet(11155111, { wallet_switchEthereumChain: switchesTo });
  assert.equal(await ensureChain(w.provider, METAMASK_RDNS, DEVNET), 313370);
  assert.deepEqual(w.methods(), ["eth_chainId", "wallet_switchEthereumChain", "eth_chainId"]);
  assert.deepEqual(w.calls[1]!.params, [{ chainId: DEVNET_HEX }]);
});

test("(c) MetaMask 4902, the add doesn't switch: add with /config's values, then switch again", async () => {
  let switches = 0;
  const w = mockWallet(11155111, {
    wallet_switchEthereumChain: (p, wallet) => {
      if (switches++ === 0) throw rpcError(4902, "Unrecognized chain ID");
      return switchesTo(p, wallet);
    },
    wallet_addEthereumChain: () => null,
  });
  assert.equal(await ensureChain(w.provider, METAMASK_RDNS, DEVNET), 313370);
  assert.deepEqual(w.methods(), [
    "eth_chainId",
    "wallet_switchEthereumChain",
    "wallet_addEthereumChain",
    "eth_chainId",
    "wallet_switchEthereumChain",
    "eth_chainId",
  ]);
  assert.deepEqual(w.calls[2]!.params, [
    {
      chainId: DEVNET_HEX,
      chainName: "Jayverse Devnet",
      rpcUrls: ["https://devnet.jaylabs.xyz/rpc"],
      nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    },
  ]);
});

test("(d) MetaMask 4902, the add also switches: no second switch", async () => {
  const w = mockWallet(11155111, {
    wallet_switchEthereumChain: () => {
      throw rpcError(4902);
    },
    wallet_addEthereumChain: switchesTo,
  });
  assert.equal(await ensureChain(w.provider, METAMASK_RDNS, DEVNET), 313370);
  assert.deepEqual(w.methods(), [
    "eth_chainId",
    "wallet_switchEthereumChain",
    "wallet_addEthereumChain",
    "eth_chainId",
    "eth_chainId",
  ]);
});

test("(e) 4001 on the add: wallet.addChainRejected naming the chain", async () => {
  const w = mockWallet(11155111, {
    wallet_switchEthereumChain: () => {
      throw rpcError(4902);
    },
    wallet_addEthereumChain: () => {
      throw rpcError(4001, "User rejected the request.");
    },
  });
  await rejectsWithKey(ensureChain(w.provider, METAMASK_RDNS, DEVNET), "wallet.addChainRejected", {
    chain: "Jayverse Devnet",
  });
});

test("(f) 4001 on the first switch: wallet.switchRejected", async () => {
  const w = mockWallet(11155111, {
    wallet_switchEthereumChain: () => {
      throw rpcError(4001);
    },
  });
  await rejectsWithKey(ensureChain(w.provider, METAMASK_RDNS, DEVNET), "wallet.switchRejected", {
    chain: "Jayverse Devnet",
  });
  assert.ok(!w.methods().includes("wallet_addEthereumChain"));
});

test("(g) 4001 on the switch retried after the add: wallet.switchRejected", async () => {
  let switches = 0;
  const w = mockWallet(11155111, {
    wallet_switchEthereumChain: () => {
      throw rpcError(switches++ === 0 ? 4902 : 4001);
    },
    wallet_addEthereumChain: () => null,
  });
  await rejectsWithKey(ensureChain(w.provider, METAMASK_RDNS, DEVNET), "wallet.switchRejected", {
    chain: "Jayverse Devnet",
  });
  assert.equal(switches, 2);
});

test("(h) a 4001 nested as cause or data.originalError is still a cancel", async () => {
  for (const nested of [{ cause: { code: 4001 } }, { data: { originalError: { code: 4001 } } }]) {
    const w = mockWallet(11155111, {
      wallet_switchEthereumChain: () => {
        throw Object.assign(new Error("wrapped"), nested);
      },
    });
    await rejectsWithKey(ensureChain(w.provider, METAMASK_RDNS, DEVNET), "wallet.switchRejected");
  }
  // The chain id stands in when /config has no name.
  const w = mockWallet(1, {
    wallet_switchEthereumChain: () => {
      throw rpcError(4001);
    },
  });
  await rejectsWithKey(
    ensureChain(w.provider, METAMASK_RDNS, { chainId: 11155111 }),
    "wallet.switchRejected",
    { chain: "11155111" },
  );
});

test("(i) 4902 without rpcUrl or nativeSymbol: wallet.chainNotAdded, no add", async () => {
  for (const target of [
    { ...DEVNET, rpcUrl: null },
    { ...DEVNET, nativeSymbol: undefined },
  ]) {
    const w = mockWallet(11155111, {
      wallet_switchEthereumChain: () => {
        throw rpcError(4902);
      },
    });
    await rejectsWithKey(ensureChain(w.provider, METAMASK_RDNS, target), "wallet.chainNotAdded", {
      chainId: 313370,
    });
    assert.ok(!w.methods().includes("wallet_addEthereumChain"));
  }
});

test("(j) Jayverse Wallet's {message}-only error is rethrown as is, never an add", async () => {
  const original = new Error("Unsupported chain 0x4c81a");
  const w = mockWallet(11155111, {
    wallet_switchEthereumChain: () => {
      throw original;
    },
  });
  await assert.rejects(ensureChain(w.provider, JAYVERSE_RDNS, DEVNET), (e) => e === original);
  assert.ok(!w.methods().includes("wallet_addEthereumChain"));
  // Even a real 4902 from a wallet without `addsChain` is not answered with an
  // add (brief §3 step 5: the add was MetaMask only; Coinbase Wallet joined it
  // 2026-12-07, see (m)).
  const w2 = mockWallet(11155111, {
    wallet_switchEthereumChain: () => {
      throw rpcError(4902);
    },
  });
  await assert.rejects(ensureChain(w2.provider, JAYVERSE_RDNS, DEVNET), (e: any) => e.code === 4902);
  assert.ok(!w2.methods().includes("wallet_addEthereumChain"));
});

test("(k) the wallet stays on the wrong chain after everything: wallet.wrongChain", async () => {
  // The switch "succeeds" without moving.
  const w = mockWallet(11155111, { wallet_switchEthereumChain: () => null });
  await rejectsWithKey(ensureChain(w.provider, METAMASK_RDNS, DEVNET), "wallet.wrongChain", {
    active: 11155111,
    expected: 313370,
  });
  // 4902 → add → retried switch, none of which moves the wallet.
  let switches = 0;
  const w2 = mockWallet(11155111, {
    wallet_switchEthereumChain: () => {
      if (switches++ === 0) throw rpcError(4902);
      return null;
    },
    wallet_addEthereumChain: () => null,
  });
  await rejectsWithKey(ensureChain(w2.provider, METAMASK_RDNS, DEVNET), "wallet.wrongChain", {
    active: 11155111,
    expected: 313370,
  });
  assert.equal(switches, 2);
});

test("(l) a non-4001 failure of the add is rethrown unchanged", async () => {
  const bad = rpcError(-32602, "Expected 1-6 character string 'nativeCurrency.symbol'");
  const w = mockWallet(11155111, {
    wallet_switchEthereumChain: () => {
      throw rpcError(4902);
    },
    wallet_addEthereumChain: () => {
      throw bad;
    },
  });
  await assert.rejects(ensureChain(w.provider, METAMASK_RDNS, DEVNET), (e) => e === bad);
});

test("(m) Coinbase Wallet 4902: added like MetaMask, then switched", async () => {
  let switches = 0;
  const w = mockWallet(11155111, {
    wallet_switchEthereumChain: (p, wallet) => {
      if (switches++ === 0) throw rpcError(4902, "Unrecognized chain ID");
      return switchesTo(p, wallet);
    },
    wallet_addEthereumChain: () => null,
  });
  assert.equal(await ensureChain(w.provider, COINBASE_RDNS, DEVNET), 313370);
  assert.deepEqual(w.methods(), [
    "eth_chainId",
    "wallet_switchEthereumChain",
    "wallet_addEthereumChain",
    "eth_chainId",
    "wallet_switchEthereumChain",
    "eth_chainId",
  ]);
});

/// MetaMask Mobile's shape: a generic "internal error" around the real one.
const wrapped = (code: number) => Object.assign(rpcError(-32603), { data: { originalError: { code } } });

test("(n) a 4902 or 4001 inside a -32603 is read as itself", async () => {
  let switches = 0;
  const unknown = mockWallet(11155111, {
    wallet_switchEthereumChain: (p, wallet) => {
      if (switches++ === 0) throw wrapped(4902);
      return switchesTo(p, wallet);
    },
    wallet_addEthereumChain: () => null,
  });
  assert.equal(await ensureChain(unknown.provider, METAMASK_RDNS, DEVNET), 313370);
  assert.ok(unknown.methods().includes("wallet_addEthereumChain"));

  const cancelled = mockWallet(11155111, {
    wallet_switchEthereumChain: () => {
      throw wrapped(4001);
    },
  });
  await rejectsWithKey(ensureChain(cancelled.provider, METAMASK_RDNS, DEVNET), "wallet.switchRejected");
});

test("(o) the same through viem, which repeats the wrapper's code around it", async () => {
  // How a cancelled approval or redeem arrives: a walletClient call, not the provider's own.
  for (const thrown of [wrapped(4001), { message: "no code", data: { originalError: { code: 4001 } } }]) {
    const w = mockWallet(1, {
      eth_sendTransaction: () => {
        throw thrown;
      },
    });
    const client = createWalletClient({ transport: custom(w.provider, { retryCount: 0 }) });
    const to = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
    await assert.rejects(client.sendTransaction({ account: to, to, chain: null }), (e) => isUserRejection(e));
  }
});

test("(p) a wrapper with nothing inside keeps its own code; a real code is never replaced by a wrapper", () => {
  assert.equal(walletErrorCode(rpcError(-32603)), -32603);
  assert.equal(walletErrorCode({ code: 4001, cause: { code: -32603 } }), 4001);
  assert.equal(walletErrorCode(new Error("no code")), undefined);
});

test("Sepolia's hex id is what the switch asks for", async () => {
  const w = mockWallet(313370, { wallet_switchEthereumChain: switchesTo });
  assert.equal(await ensureChain(w.provider, METAMASK_RDNS, { chainId: 11155111 }), 11155111);
  assert.deepEqual(w.calls[1]!.params, [{ chainId: SEPOLIA_HEX }]);
});
