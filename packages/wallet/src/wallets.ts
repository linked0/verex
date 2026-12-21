// Browser wallets, found through EIP-6963 (2026-12-01, MetaMask phase 1).
//
// Every wallet extension announces itself with an `eip6963:announceProvider`
// event carrying its own EIP-1193 provider, so two wallets in one browser stay
// two separate handles. **Never `window.ethereum`**: the Jayverse extension
// overwrites it unconditionally (jayverse-wallet/extension/src/inpage.ts), so
// which wallet owns it depends on injection order.
//
// This module is loaded by WalletProvider on every page, so it imports viem
// only — nothing from @verex/sdk. Signing lives in lib/wallet-signing.ts,
// which only the external-mode components load.

import { getAddress, isAddress, type Address } from "viem";
import type { MessageKey, Translate } from "./messages.js";

export type Eip1193Provider = {
  request(args: { method: string; params?: unknown }): Promise<unknown>;
  on?(event: string, listener: (...args: any[]) => void): void;
  removeListener?(event: string, listener: (...args: any[]) => void): void;
};

export type WalletInfo = { uuid: string; name: string; icon: string; rdns: string };
export type AnnouncedWallet = { info: WalletInfo; provider: Eip1193Provider };

export const METAMASK_RDNS = "io.metamask";
export const JAYVERSE_RDNS = "xyz.jaylabs.jayverse.testwallet";
/// The Coinbase Wallet browser extension (jay, 2026-12-07: "add also coinbase
/// wallet"). The same rdns wagmi's Coinbase connector matches on.
export const COINBASE_RDNS = "com.coinbase.wallet";

/// The wallets the dropdown offers, in order. A wallet with an `installUrl`
/// (MetaMask, Coinbase Wallet) is always listed, as "install" when absent;
/// Jayverse Wallet only once it announces itself. `addsChain`: on 4902
/// (unknown chain) `ensureChain` may add the chain — only for wallets that
/// send that numeric code.
export const KNOWN_WALLETS: { rdns: string; name: string; installUrl?: string; addsChain?: boolean }[] = [
  { rdns: METAMASK_RDNS, name: "MetaMask", installUrl: "https://metamask.io/download/", addsChain: true },
  { rdns: JAYVERSE_RDNS, name: "Jayverse Wallet" },
  {
    rdns: COINBASE_RDNS,
    name: "Coinbase Wallet",
    installUrl: "https://chromewebstore.google.com/detail/coinbase-wallet-extension/hnfanknocfeofbddgcijnmhnfnkdnaad",
    addsChain: true,
  },
];

/// The Verex wallet (spec dec-02 T9): a key generated and kept in this browser
/// (lib/local-wallet.ts), offered only while `/config.localWalletAllowed`.
/// Deliberately NOT in KNOWN_WALLETS: `watchWallets` keeps only announced
/// rdns values from that list, and no extension may claim to be this one.
export const VEREX_LOCAL = "xyz.verex.local";
export const VEREX_LOCAL_NAME = "Verex wallet";

export const walletName = (rdns: string) =>
  rdns === VEREX_LOCAL ? VEREX_LOCAL_NAME : (KNOWN_WALLETS.find((w) => w.rdns === rdns)?.name ?? rdns);

/// Listen for announcements, then ask every wallet to announce. Returns the
/// unsubscribe. Only the known rdns values are kept; the first announcement
/// per rdns wins.
export function watchWallets(onChange: (wallets: AnnouncedWallet[]) => void): () => void {
  const found = new Map<string, AnnouncedWallet>();
  const onAnnounce = (e: Event) => {
    const detail = (e as CustomEvent<AnnouncedWallet>).detail;
    const rdns = detail?.info?.rdns;
    if (!rdns || !detail.provider || found.has(rdns)) return;
    if (!KNOWN_WALLETS.some((w) => w.rdns === rdns)) return;
    found.set(rdns, { info: detail.info, provider: detail.provider });
    onChange([...found.values()]);
  };
  window.addEventListener("eip6963:announceProvider", onAnnounce);
  window.dispatchEvent(new Event("eip6963:requestProvider"));
  return () => window.removeEventListener("eip6963:announceProvider", onAnnounce);
}

/// A step of the wallet flow failed for a reason we can name. Carries a message
/// key, so the UI shows it in the active language.
export class WalletStepError extends Error {
  constructor(
    public readonly key: MessageKey,
    public readonly vars?: Record<string, string | number>,
  ) {
    super(key);
  }
}

/// Codes that only say "something failed": -32603 "internal error", which
/// MetaMask Mobile puts around the real error, and viem's -1 for "no code".
const WRAPPER_CODES = new Set([-32603, -1]);

/// EIP-1193 error code, wherever the wallet or viem put it. MetaMask Mobile
/// nests it in `data.originalError`; viem keeps the provider's error as `cause`
/// and repeats its code. So a wrapper's own code is the answer only when
/// nothing further in says more: read first, it hid a 4902 (the chain was never
/// added) and a 4001 (a cancel read as a failure; review of PR #30, 2026-12-02).
export function walletErrorCode(e: unknown): number | undefined {
  let wrapper: number | undefined;
  let cur: any = e;
  for (let depth = 0; cur && depth < 5; depth++) {
    for (const code of [cur.data?.originalError?.code, cur.code]) {
      if (typeof code !== "number") continue;
      if (!WRAPPER_CODES.has(code)) return code;
      wrapper ??= code;
    }
    cur = cur.cause;
  }
  return wrapper;
}

/// 4001 is the standard "user rejected". The Jayverse extension sends only
/// `{message}`, so this is a nicety for MetaMask, never something to rely on.
export const isUserRejection = (e: unknown) => walletErrorCode(e) === 4001;

/// The wallet doesn't implement the method (-32601 from the node a wallet
/// proxies to, 4200 "unsupported method"), or won't answer it for this
/// account (4100). The `wallet_getCapabilities` probe treats all three as
/// "no batching here" and falls back to separate transactions.
export const isMethodUnsupported = (e: unknown) => {
  const code = walletErrorCode(e);
  return code === -32601 || code === 4200 || code === 4100;
};

/// One line for the UI.
export function walletErrorText(e: unknown, t: Translate): string {
  if (e instanceof WalletStepError) return t(e.key, e.vars);
  if (isUserRejection(e)) return t("wallet.rejected");
  const any = e as { shortMessage?: string; message?: string } | null;
  const text = any?.shortMessage ?? any?.message ?? String(e);
  return text.split("\n")[0]!.slice(0, 240);
}

export async function readChainId(provider: Eip1193Provider): Promise<number> {
  return Number(await provider.request({ method: "eth_chainId" }));
}

/// The accounts the wallet has already granted this site, with no popup.
export async function readAccounts(provider: Eip1193Provider): Promise<Address[]> {
  const raw = await provider.request({ method: "eth_accounts" });
  return Array.isArray(raw) ? raw.filter((a) => isAddress(a)).map((a) => getAddress(a)) : [];
}

/// The parts of `/config` the chain switch needs. The API sends `chainName`,
/// `rpcUrl` and `nativeSymbol` since spec step 14 (public values only); a
/// chain MetaMask doesn't know can be added only when all of them are there.
export type ChainTarget = {
  chainId: number;
  chainName?: string | null;
  rpcUrl?: string | null;
  nativeSymbol?: string | null;
};

/// Put the wallet on `target.chainId`, or throw. Returns the chain id read back
/// afterwards, so a wallet that "succeeds" without switching is caught here.
///
/// MetaMask and Coinbase Wallet only (`addsChain`): on 4902 (unknown chain) it
/// adds the chain, then switches again if the add didn't. Numeric codes are
/// never relied on for the Jayverse extension — it sends only `{message}`, so
/// any failure there is just shown.
/// A 4001 (user cancelled) becomes a message naming the step that was
/// cancelled.
export async function ensureChain(
  provider: Eip1193Provider,
  rdns: string,
  target: ChainTarget,
): Promise<number> {
  const want = target.chainId;
  if ((await readChainId(provider)) === want) return want;
  const hex = `0x${want.toString(16)}`;
  const chain = target.chainName ?? String(want);
  const switchTo = async () => {
    try {
      await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
    } catch (e) {
      if (isUserRejection(e)) throw new WalletStepError("wallet.switchRejected", { chain });
      throw e;
    }
  };
  try {
    await switchTo();
  } catch (e) {
    const addsChain = KNOWN_WALLETS.some((w) => w.rdns === rdns && w.addsChain);
    if (!addsChain || walletErrorCode(e) !== 4902) throw e;
    if (!target.rpcUrl || !target.nativeSymbol) {
      throw new WalletStepError("wallet.chainNotAdded", { chainId: want });
    }
    try {
      await provider.request({
        method: "wallet_addEthereumChain",
        params: [
          {
            chainId: hex,
            chainName: target.chainName ?? `Chain ${want}`,
            rpcUrls: [target.rpcUrl],
            // For Sepolia MetaMask insists on "SepoliaETH" — the API sends the
            // symbol per environment rather than this file guessing it.
            nativeCurrency: { name: target.nativeSymbol, symbol: target.nativeSymbol, decimals: 18 },
          },
        ],
      });
    } catch (e2) {
      if (isUserRejection(e2)) throw new WalletStepError("wallet.addChainRejected", { chain });
      throw e2;
    }
    // MetaMask usually switches as part of the add, but not every version
    // does, so switch once more if it didn't.
    if ((await readChainId(provider)) !== want) await switchTo();
  }
  const active = await readChainId(provider);
  if (active !== want) throw new WalletStepError("wallet.wrongChain", { active, expected: want });
  return active;
}

export const shortAddress = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
