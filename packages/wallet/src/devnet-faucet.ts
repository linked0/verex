// The Jayverse devnet's own ETH faucet (spec dec-02 §9, D12). MetaMask won't
// do EIP-7702 on the devnet (chain 313370), so a MetaMask, Coinbase Wallet or
// Jayverse Wallet user there is a plain wallet and pays gas in devnet ETH.
// The devnet already runs a faucet with budgets; Verex only calls it — no
// drip server of its own.
//
//   POST {url} {"address":"0x…"}
//     200      {ok: true, hash, amountEth, block, remainingTodayEth}
//     400/429  {ok: false, error}  (bad address; 10 ETH per address per day,
//                                    5 requests per IP per hour, daily budget)
//   CORS *, so the browser calls it directly. The faucet waits for the
//   receipt before it answers, so a 200 means the ETH has landed.
//
// Loaded by the header on every page: viem only. Tested in
// test/devnet-faucet.test.ts with a fake fetch — the real faucet spends a
// shared budget.

import { parseEther } from "viem";

/// The faucet and the one chain it pays on. The URL is used only while
/// `/config.chainId` is this chain.
export const DEVNET_FAUCET = {
  chainId: 313370,
  url: "https://devnet.jaylabs.xyz/faucet",
  /// Otterscan, for the payout's transaction.
  explorer: "https://devnet.jaylabs.xyz/explorer",
} as const;

/// Below this the header button stands out. An approval costs well under
/// 0.001 ETH at devnet gas prices, so 0.01 ETH means "about to run out", and
/// 0 means the approvals can't be sent at all.
export const LOW_NATIVE_WEI = parseEther("0.01");

/// Whether to offer devnet ETH: Verex runs on the devnet and the active
/// wallet is an extension wallet, which pays its own gas. Never for the Verex
/// wallet (the relayer pays its gas) or a demo wallet (the API's keys).
export const devnetFaucetOffered = (
  chainId: number | null | undefined,
  walletKind: "demo" | "external" | "local",
): boolean => chainId === DEVNET_FAUCET.chainId && walletKind === "external";

/// A known balance under LOW_NATIVE_WEI. Unknown (not read yet, or the read
/// failed) is not low: the button then stays in its quiet form.
export const isLowNative = (wei: bigint | null | undefined): boolean => typeof wei === "bigint" && wei < LOW_NATIVE_WEI;

export type DevnetFaucetResult =
  | { ok: true; txHash: string | null; amountEth: string | null }
  | { ok: false; error: string; status?: number };

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/// Ask the faucet for ETH at `address`. Never throws: a refusal comes back
/// with the faucet's own sentence (`error`), anything else with a short
/// reason. `fetchImpl` is for tests.
export async function requestDevnetEth(
  address: string,
  fetchImpl: FetchLike = (url, init) => fetch(url, init),
): Promise<DevnetFaucetResult> {
  try {
    const res = await fetchImpl(DEVNET_FAUCET.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address }),
    });
    const body = (await res.json().catch(() => null)) as
      | { ok?: unknown; error?: unknown; hash?: unknown; amountEth?: unknown }
      | null;
    if (!res.ok || body?.ok !== true) {
      const said = typeof body?.error === "string" ? body.error.trim() : "";
      return { ok: false, error: said || `HTTP ${res.status}`, status: res.status };
    }
    return {
      ok: true,
      txHash: typeof body.hash === "string" && TX_HASH_RE.test(body.hash) ? body.hash : null,
      amountEth: typeof body.amountEth === "string" && body.amountEth.trim() ? body.amountEth.trim() : null,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error && e.message ? e.message : "the devnet faucet is unreachable" };
  }
}

/// The payout's page on the devnet explorer.
export const devnetTxUrl = (txHash: string) => `${DEVNET_FAUCET.explorer}/tx/${txHash}`;
