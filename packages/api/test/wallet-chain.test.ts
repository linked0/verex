// `/config`'s wallet fields (spec step 14): what the web hands to MetaMask's
// `wallet_addEthereumChain`. Pure — no database, no chain.
// Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";

import { walletChainInfo, PUBLIC_SEPOLIA_RPC } from "../src/wallet-chain";

test("chain id 0 (un-seeded DB): nothing to add", () => {
  assert.deepEqual(walletChainInfo(0, null), { chainName: null, rpcUrl: null, nativeSymbol: null });
  assert.deepEqual(walletChainInfo(0, "http://127.0.0.1:8545"), {
    chainName: null,
    rpcUrl: null,
    nativeSymbol: null,
  });
});

test("local Sepolia fork: loopback RPC and SepoliaETH", () => {
  assert.deepEqual(walletChainInfo(11155111, "http://127.0.0.1:8545"), {
    chainName: "Sepolia",
    rpcUrl: "http://127.0.0.1:8545",
    nativeSymbol: "SepoliaETH",
  });
});

test("a loopback RPC is reduced to its origin: no path, query or userinfo", () => {
  const info = walletChainInfo(11155111, "http://u:p@localhost:8545/x?key=abc");
  assert.equal(info.rpcUrl, "http://localhost:8545");
  const json = JSON.stringify(info);
  assert.ok(!json.includes("abc"), json);
  assert.ok(!json.includes("u:p"), json);
  assert.ok(!json.includes("/x"), json);
});

test("an unparsable local RPC gives no URL rather than echoing it", () => {
  assert.equal(walletChainInfo(11155111, "not a url").rpcUrl, null);
});

test("staging (remote Sepolia): the public RPC, never the node's own", () => {
  const info = walletChainInfo(11155111, null);
  assert.equal(info.rpcUrl, PUBLIC_SEPOLIA_RPC);
  assert.ok(PUBLIC_SEPOLIA_RPC.startsWith("https://"));
  assert.equal(info.nativeSymbol, "SepoliaETH");
  assert.equal(info.chainName, "Sepolia");
});

test("prod (Jayverse devnet 313370): devnet name, URL and symbol", () => {
  assert.deepEqual(walletChainInfo(313370, null), {
    chainName: "Jayverse Devnet",
    rpcUrl: "https://devnet.jaylabs.xyz/rpc",
    nativeSymbol: "ETH",
  });
});

test("an unknown remote chain gets no RPC, so the web asks the user to add it", () => {
  assert.deepEqual(walletChainInfo(999, null), { chainName: null, rpcUrl: null, nativeSymbol: "ETH" });
});

test("plain anvil (31337): loopback RPC, ETH", () => {
  assert.deepEqual(walletChainInfo(31337, "http://127.0.0.1:8545"), {
    chainName: "Foundry",
    rpcUrl: "http://127.0.0.1:8545",
    nativeSymbol: "ETH",
  });
});

test("a remote 31337 gets no RPC: foundry's loopback default is not public", () => {
  assert.equal(walletChainInfo(31337, null).rpcUrl, null);
});
