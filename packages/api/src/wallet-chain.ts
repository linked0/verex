// What a browser wallet needs to add Verex's chain (2026-12-01, MetaMask spec
// step 14). `GET /config` spreads this in, and the web passes it to
// `wallet_addEthereumChain` when MetaMask answers 4902 (unknown chain).
//
// Per environment:
//   local    the node's loopback origin (http://127.0.0.1:8545 by default),
//            "SepoliaETH" — the anvil fork keeps Sepolia's id 11155111
//   staging  a keyless public Sepolia RPC, "SepoliaETH"
//   prod     https://devnet.jaylabs.xyz/rpc, "ETH" (Jayverse devnet 313370)
//
// **Only public URLs leave this file.** The two RPC URLs the API itself uses
// are never echoed: VEREX_RPC_URL comes from Secret Manager on staging and
// prod, and ChainConfig.rpcUrl (written by the seed) can be the same keyed
// provider URL. A loopback node is the one exception, and even then only its
// origin (scheme://host:port) is served, so a path, query or userinfo can't
// leak. Everything else comes from the hardcoded table below.
//
// Pure — no prisma, no chain imports — so test/wallet-chain.test.ts runs
// without a database.

import { CHAINS, JAYVERSE_DEVNET_ID, jayverseDevnet } from "@verex/sdk";

const SEPOLIA_ID = 11155111;

/// Keyless public Sepolia RPC. Only MetaMask's `wallet_addEthereumChain` uses
/// it, and MetaMask has Sepolia built in, so in practice it is rarely needed.
export const PUBLIC_SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";

/// Public RPCs a wallet may be told about, by chain id. A remote chain missing
/// here gets `rpcUrl: null`, and the web then asks the user to add it by hand.
const PUBLIC_RPC: Record<number, string> = {
  [JAYVERSE_DEVNET_ID]: jayverseDevnet.rpcUrls.default.http[0], // https://devnet.jaylabs.xyz/rpc
  [SEPOLIA_ID]: PUBLIC_SEPOLIA_RPC,
};

export type WalletChainInfo = {
  chainName: string | null;
  rpcUrl: string | null;
  nativeSymbol: string | null;
};

/// `localRpcUrl`: the node's RPC only when it is loopback (IS_LOCAL_NODE),
/// otherwise null. Never pass VEREX_RPC_URL or ChainConfig.rpcUrl for a remote
/// node: either can carry an API key.
export function walletChainInfo(chainId: number, localRpcUrl: string | null): WalletChainInfo {
  if (!chainId) return { chainName: null, rpcUrl: null, nativeSymbol: null };
  const known = CHAINS[chainId];
  // MetaMask insists on "SepoliaETH" for Sepolia; viem's sepolia says "ETH".
  const isSepolia = chainId === SEPOLIA_ID;
  return {
    chainName: isSepolia ? "Sepolia" : (known?.name ?? null),
    rpcUrl: localRpcUrl !== null ? loopbackOrigin(localRpcUrl) : (PUBLIC_RPC[chainId] ?? null),
    nativeSymbol: isSepolia ? "SepoliaETH" : (known?.nativeCurrency.symbol ?? "ETH"),
  };
}

/// scheme://host:port only — drops path, query and userinfo. Null if unparsable.
function loopbackOrigin(url: string): string | null {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}
