"use client";

// Wallet context. Two kinds of wallet (2026-12-01, MetaMask phase 1):
//
//  · demo — an anvil account index (0..5; 0 = operator / admin) whose key the
//    API holds, persisted in localStorage `verex-account`. Unchanged: this
//    keeps the trading loop one-click on the local chain.
//  · external — a browser wallet found through EIP-6963 (MetaMask, Jayverse
//    Wallet) that signs for itself. Persisted as `verex-wallet` and restored
//    on load with `eth_accounts`, which never opens a popup.
//
// `accountIndex` keeps working for every existing consumer. In external mode
// it is -1, which no API route accepts — so a consumer that forgot to check
// `isExternal` fails loudly instead of quietly acting as a demo wallet.

import * as React from "react";
import { getAddress, isAddress, type Address } from "viem";
import { getConfig, getWallet, type WalletSummary } from "@/lib/api";
import { useLocale } from "@/components/LocaleProvider";
import {
  WalletStepError,
  ensureChain,
  readAccounts,
  readChainId,
  walletErrorText,
  walletName,
  watchWallets,
  type AnnouncedWallet,
  type Eip1193Provider,
} from "@/lib/wallets";

export type WalletSelection =
  | { kind: "demo"; index: number }
  | { kind: "external"; rdns: string; address: Address };

/// `accountIndex` while an external wallet is active.
export const NO_DEMO_INDEX = -1;

const DEMO_KEY = "verex-account";
const EXTERNAL_KEY = "verex-wallet";
/// How long to wait for wallets to announce before calling MetaMask "absent"
/// and giving up on restoring a saved external wallet. Extensions inject at
/// document start, so this is generous.
const DISCOVERY_MS = 1_500;
/// How long a connect step may wait on the wallet before a hint says where to
/// look. The step is never abandoned: a popup can still be answered later.
const WAIT_HINT_MS = 5_000;

type WalletCtx = {
  accountIndex: number;
  setAccountIndex: (i: number) => void;
  summary: WalletSummary | null;
  refresh: () => Promise<void>;
  /// True while a fetch is in flight. `summary` is null whenever it would
  /// otherwise belong to a different wallet, so consumers can render a
  /// loading state instead of someone else's balance.
  loading: boolean;
  /// Operator #0 active — shows admin controls (resolve) instead of trading.
  isAdmin: boolean;

  wallet: WalletSelection;
  isExternal: boolean;
  /// The external wallet's address, or the demo wallet's once its summary loaded.
  address: Address | null;
  /// The external wallet's EIP-1193 provider. Null for a demo wallet, and
  /// while a saved external wallet is still being re-checked on load.
  provider: Eip1193Provider | null;
  /// The chain the external wallet is on, as last read or announced.
  walletChainId: number | null;
  /// Known wallets that announced themselves (EIP-6963).
  wallets: AnnouncedWallet[];
  /// True once the announcement window has passed — before that, a missing
  /// MetaMask may simply not have answered yet.
  discoveryDone: boolean;
  /// Run the connect flow for `rdns`. On any failure the previous wallet stays
  /// active and `walletError` says why.
  connect: (rdns: string) => Promise<void>;
  connecting: string | null;
  /// One line while a connect step has waited on the wallet for a while
  /// (an unanswered popup, a locked wallet): what to approve, and where.
  connectHint: string | null;
  walletError: string | null;
  clearWalletError: () => void;
};

const Ctx = React.createContext<WalletCtx | null>(null);

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage disabled: the choice simply doesn't survive a reload.
  }
}

function readSavedExternal(): { rdns: string; address: Address } | null {
  try {
    const raw = JSON.parse(readStorage(EXTERNAL_KEY) ?? "null");
    if (raw && typeof raw.rdns === "string" && isAddress(raw.address)) {
      return { rdns: raw.rdns, address: getAddress(raw.address) };
    }
  } catch {
    // Unreadable — treat as no saved wallet.
  }
  return null;
}

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const { t } = useLocale();
  const [wallet, setWallet] = React.useState<WalletSelection>({ kind: "demo", index: 1 });
  // Mirrors `wallet` for event handlers registered once.
  const walletRef = React.useRef(wallet);
  walletRef.current = wallet;
  // Where to go back to when an external wallet disconnects.
  const lastDemoIndex = React.useRef(1);

  const [wallets, setWallets] = React.useState<AnnouncedWallet[]>([]);
  const walletsRef = React.useRef(wallets);
  walletsRef.current = wallets;
  const [discoveryDone, setDiscoveryDone] = React.useState(false);
  // A saved external wallet is shown at once (its reads need no provider),
  // then confirmed with eth_accounts. Until then it can't sign.
  const [restoring, setRestoring] = React.useState(false);
  const [walletChainId, setWalletChainId] = React.useState<number | null>(null);
  const [connecting, setConnecting] = React.useState<string | null>(null);
  // Which step a connect is waiting on, and whether it has waited long.
  const [connectStage, setConnectStage] = React.useState<"accounts" | "chain" | null>(null);
  const [connectSlow, setConnectSlow] = React.useState(false);
  // Rising id: picking another wallet cancels a connect still waiting on the
  // wallet, so its late answer must not take over.
  const connectSeq = React.useRef(0);
  // The wallet a connect is waiting on, for the re-pick guard in connect().
  const connectingRef = React.useRef<string | null>(null);
  const [walletError, setWalletError] = React.useState<string | null>(null);

  const walletKey = wallet.kind === "demo" ? `demo:${wallet.index}` : `ext:${wallet.address}`;
  const target = wallet.kind === "demo" ? wallet.index : wallet.address;

  // The summary is stored WITH the wallet it describes. Switching wallets used
  // to leave the previous wallet's balance and positions on screen for as long
  // as the fetch took — not merely stale, but attributed to the wrong account.
  const [fetched, setFetched] = React.useState<{
    key: string;
    summary: WalletSummary | null;
  } | null>(null);
  const [loading, setLoading] = React.useState(true);
  // Rising id: a slow response for a wallet you already switched away from
  // must not overwrite a newer one.
  const requestId = React.useRef(0);

  const refresh = React.useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    try {
      // The operator (#0) gets address + balance only from the API — its
      // token holdings are MM inventory, not a portfolio. An external wallet
      // is read by address.
      const summary = await getWallet(target);
      if (id !== requestId.current) return;
      setFetched({ key: walletKey, summary });
    } finally {
      if (id === requestId.current) setLoading(false);
    }
    // `target` is fully described by `walletKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletKey]);

  // `stale` is "we have no answer for THIS wallet yet" — distinct from "the
  // answer was null", which is a failed fetch and must stop the skeletons
  // rather than spin forever.
  const stale = !fetched || fetched.key !== walletKey;
  const summary = stale ? null : fetched.summary;

  const selectDemo = React.useCallback((index: number) => {
    connectSeq.current++; // a connect still waiting on the wallet is cancelled
    connectingRef.current = null;
    setConnecting(null);
    setConnectStage(null);
    setRestoring(false); // and a silent restore still in flight must not take this choice back
    lastDemoIndex.current = index;
    writeStorage(DEMO_KEY, String(index));
    writeStorage(EXTERNAL_KEY, null);
    setWalletChainId(null);
    setWallet({ kind: "demo", index });
  }, []);

  const selectExternal = React.useCallback((rdns: string, address: Address) => {
    writeStorage(EXTERNAL_KEY, JSON.stringify({ rdns, address }));
    setWallet({ kind: "external", rdns, address });
  }, []);

  /// Back to the last demo wallet for now. The saved external choice is kept:
  /// a locked MetaMask also reports no accounts, and should come back by
  /// itself on the next load once unlocked. Only picking a demo wallet drops it.
  const fallBackToDemo = React.useCallback(() => {
    // A connect still waiting (e.g. on the switch) is for a wallet that just went away: cancel it, so its hint and
    // late answer don't describe a wallet that is no longer active (review, 2026-12-02).
    connectSeq.current++;
    connectingRef.current = null;
    setConnecting(null);
    setConnectStage(null);
    setWalletChainId(null);
    setWallet({ kind: "demo", index: lastDemoIndex.current });
  }, []);

  React.useEffect(() => {
    const saved = Number(readStorage(DEMO_KEY) ?? "1");
    if (saved >= 0 && saved <= 5) lastDemoIndex.current = saved;
    const external = readSavedExternal();
    if (external) {
      setRestoring(true);
      setWallet({ kind: "external", ...external });
    } else {
      setWallet({ kind: "demo", index: lastDemoIndex.current });
    }
  }, []);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);

  // EIP-6963 discovery, once per page load.
  React.useEffect(() => {
    const stop = watchWallets(setWallets);
    const timer = setTimeout(() => setDiscoveryDone(true), DISCOVERY_MS);
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, []);

  // Silent reconnect: confirm a saved external wallet with eth_accounts.
  React.useEffect(() => {
    if (!restoring) return;
    const w = walletRef.current;
    if (w.kind !== "external") {
      setRestoring(false);
      return;
    }
    const found = wallets.find((x) => x.info.rdns === w.rdns);
    if (!found) {
      if (discoveryDone) {
        // Not installed (or disabled) in this browser right now.
        fallBackToDemo();
        setRestoring(false);
      }
      return;
    }
    let live = true;
    // Still the wallet being restored (review, 2026-12-02: a slow eth_accounts — MetaMask's service worker cold-starting —
    // used to answer after the user had picked another wallet and take that choice back). A connect that fails before
    // selecting anything leaves the selection alone, so the restore still confirms the saved wallet then.
    const still = () =>
      live && walletRef.current.kind === "external" &&
      walletRef.current.rdns === w.rdns && walletRef.current.address === w.address;
    void (async () => {
      try {
        const accounts = await readAccounts(found.provider);
        if (!still()) return;
        const match = accounts.find((a) => a.toLowerCase() === w.address.toLowerCase());
        if (match || accounts[0]) {
          // The wallet's active account may have changed while the page was
          // closed; follow it, as accountsChanged would have.
          if (!match) selectExternal(w.rdns, accounts[0]!);
          setWalletChainId(await readChainId(found.provider).catch(() => null));
        } else {
          fallBackToDemo(); // locked, or the site is no longer connected
        }
      } catch {
        if (still()) fallBackToDemo();
      } finally {
        if (live) setRestoring(false);
      }
    })();
    return () => {
      live = false;
    };
  }, [restoring, wallets, discoveryDone, fallBackToDemo, selectExternal]);

  const provider =
    wallet.kind === "external" && !restoring
      ? (wallets.find((x) => x.info.rdns === wallet.rdns)?.provider ?? null)
      : null;

  // Follow the wallet. The Jayverse extension never emits accountsChanged, so
  // nothing may depend on it: signing re-reads eth_accounts (wallet-signing.ts).
  React.useEffect(() => {
    if (!provider?.on) return;
    const onAccounts = (accounts: unknown) => {
      const w = walletRef.current;
      if (w.kind !== "external") return;
      const list = Array.isArray(accounts) ? accounts.filter((a) => isAddress(a)) : [];
      if (!list.length) {
        fallBackToDemo(); // locked or disconnected in the wallet
        return;
      }
      const next = getAddress(list[0]);
      if (next !== w.address) selectExternal(w.rdns, next);
    };
    const onChain = (chainId: unknown) => {
      const id = Number(chainId);
      setWalletChainId(Number.isFinite(id) ? id : null);
    };
    provider.on("accountsChanged", onAccounts);
    provider.on("chainChanged", onChain);
    return () => {
      provider.removeListener?.("accountsChanged", onAccounts);
      provider.removeListener?.("chainChanged", onChain);
    };
  }, [provider, fallBackToDemo, selectExternal]);

  /// Connect flow: accounts → select → Verex's chain (from /config, never
  /// hardcoded: prod runs on the devnet).
  ///
  /// **An approved account is "connected"** (jay, 2026-12-02: "my test MetaMask
  /// wallet is connected already … the check mark should be on the MetaMask
  /// line"). The wallet is selected and saved the moment `eth_requestAccounts`
  /// answers; the chain switch comes after. Before, nothing changed until the
  /// switch also finished, so a switch prompt left unanswered (or refused) kept
  /// MetaMask "connected" in the extension and "connecting…" here, with Demo
  /// Wallet 1 still ticked. A wallet on the wrong chain is safe to select: the
  /// trade panel shows "switch network" and signing re-checks the chain
  /// (wallet-signing.ts). A cancel or failure *before* the account is approved
  /// still leaves the previous wallet in place (brief §3 step 5.4).
  const connect = React.useCallback(
    async (rdns: string) => {
      const name = walletName(rdns);
      const found = walletsRef.current.find((x) => x.info.rdns === rdns);
      setWalletError(null);
      if (!found) {
        setWalletError(t("wallet.notInstalled", { name }));
        return;
      }
      // Picking the wallet that is already waiting again (the popup hid behind the window) must not send a second
      // request: MetaMask refuses it with -32002 "already processing", and that refusal used to supersede the first
      // request, so approving the original popup then did nothing (review, 2026-12-02). Show the hint at once instead.
      if (connectingRef.current === rdns) {
        setConnectSlow(true);
        return;
      }
      const mine = ++connectSeq.current;
      const current = () => mine === connectSeq.current;
      connectingRef.current = rdns;
      setConnecting(rdns);
      setConnectStage("accounts");
      let selected = false;
      try {
        const raw = await found.provider.request({ method: "eth_requestAccounts" });
        if (!current()) return; // another wallet was picked meanwhile
        // A locked Jayverse extension answers [] instead of an error.
        const first = Array.isArray(raw) ? raw.find((a) => isAddress(a)) : undefined;
        if (!first) throw new WalletStepError("wallet.noAccount");
        selectExternal(rdns, getAddress(first));
        setRestoring(false); // a restore still in flight is for the old choice; this wallet is confirmed now
        selected = true;
        setWalletChainId(await readChainId(found.provider).catch(() => null));
        if (!current()) return;
        setConnectStage("chain");
        const config = await getConfig();
        if (!config.chainId) throw new WalletStepError("wallet.noChain");
        const chainId = await ensureChain(found.provider, rdns, config);
        if (!current()) return;
        setWalletChainId(chainId);
      } catch (e) {
        if (!current()) return;
        const reason = walletErrorText(e, t);
        if (selected) {
          // Connected, but not on Verex's chain: stay connected. The trade
          // panel offers the switch again.
          setWalletError(t("wallet.connectedOffChain", { name, reason }));
          void readChainId(found.provider).then(setWalletChainId, () => undefined);
        } else {
          const previous = (() => {
            const w = walletRef.current;
            if (w.kind === "external") return walletName(w.rdns);
            return w.index === 0 ? t("nav.operatorWallet") : t("nav.demoWallet", { n: w.index });
          })();
          setWalletError(t("wallet.connectFailed", { name, previous, reason }));
        }
      } finally {
        if (current()) {
          connectingRef.current = null;
          setConnecting(null);
          setConnectStage(null);
        }
      }
    },
    [t, selectExternal],
  );

  // The hint appears once a step has waited WAIT_HINT_MS, and goes with it.
  React.useEffect(() => {
    setConnectSlow(false);
    if (!connectStage) return;
    const timer = setTimeout(() => setConnectSlow(true), WAIT_HINT_MS);
    return () => clearTimeout(timer);
  }, [connectStage, connecting]);
  const connectHint =
    connecting && connectStage && connectSlow
      ? t(connectStage === "accounts" ? "wallet.waitAccounts" : "wallet.waitChain", {
          name: walletName(connecting),
        })
      : null;

  const clearWalletError = React.useCallback(() => setWalletError(null), []);

  const isExternal = wallet.kind === "external";
  const accountIndex = wallet.kind === "demo" ? wallet.index : NO_DEMO_INDEX;
  const address: Address | null =
    wallet.kind === "external"
      ? wallet.address
      : summary?.address && isAddress(summary.address)
        ? getAddress(summary.address)
        : null;

  return (
    <Ctx.Provider
      value={{
        accountIndex,
        setAccountIndex: selectDemo,
        summary,
        refresh,
        loading: loading || stale,
        isAdmin: wallet.kind === "demo" && wallet.index === 0,
        wallet,
        isExternal,
        address,
        provider,
        walletChainId,
        wallets,
        discoveryDone,
        connect,
        connecting,
        connectHint,
        walletError,
        clearWalletError,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useWallet(): WalletCtx {
  const ctx = React.useContext(Ctx);
  if (!ctx) throw new Error("useWallet must be used inside WalletProvider");
  return ctx;
}
