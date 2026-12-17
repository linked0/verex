"use client";

// Wallet context. Three kinds of wallet:
//
//  · demo — an anvil account index (0..5; 0 = operator / admin; 11..20 = the
//    UMA voters, local chain only) whose key the
//    API holds, persisted in localStorage `verex-account`. Unchanged: this
//    keeps the trading loop one-click on the local chain.
//  · external — a browser wallet found through EIP-6963 (MetaMask, Jayverse
//    Wallet) that signs for itself. Persisted as `verex-wallet` and restored
//    on load with `eth_accounts`, which never opens a popup. (2026-12-01,
//    MetaMask phase 1.)
//  · local — the Verex wallet: a key generated and kept in this browser
//    (lib/local-wallet.ts), offered only while `/config.localWalletAllowed`.
//    Persisted as `verex-wallet` `{kind:"local", address}`. (Spec dec-02 T9.)
//
// External and local wallets are **owners**: they sign. Which address trades
// is the **trading account** (lib/trading-account.ts), picked by "Trade from"
// (saved per owner in `verex-trade-from`): the owner itself (plain or 7702),
// its Safe, or its 4337 smart account. `address` is the trading account's
// address, so the faucet, open orders and the portfolio follow it with no
// change of their own; `owner` is who signs.
//
// `accountIndex` keeps working for every existing consumer. For an owner
// wallet it is -1, which no API route accepts — so a consumer that forgot to
// check `isExternal` fails loudly instead of quietly acting as a demo wallet.

import * as React from "react";
import { getAddress, isAddress, type Address } from "viem";
import { getConfig, getWallet, type ApiConfig, type WalletSummary } from "@/lib/api";
import { useLocale } from "@/components/LocaleProvider";
import { demoWalletName } from "@/lib/uma-voters";
import { createLocalWallet, forgetLocalKey, hasLocalKey, importLocalKey, localAddress } from "@/lib/local-wallet";
import { tradingPause } from "@/lib/preflight";
import {
  TRADE_FROM_STORAGE,
  chainReads,
  configRetryDelayMs,
  deriveTradingAccount,
  isLiveConfig,
  ownerWalletKey,
  parseTradeFromMap,
  selfAccount,
  smartWalletConfig,
  tradeFromAvailability,
  tradeFromFor,
  withTradeFrom,
  type DerivedAccount,
  type SmartStatus,
  type SmartWalletConfig,
  type TradeFrom,
  type TradeFromAvailability,
  type TradingAccount,
  type WalletOwner,
} from "@/lib/trading-account";
import {
  WalletStepError,
  ensureChain,
  readAccounts,
  readChainId,
  shortAddress,
  walletErrorText,
  walletName,
  watchWallets,
  type AnnouncedWallet,
  type Eip1193Provider,
} from "@/lib/wallets";

export type WalletSelection =
  | { kind: "demo"; index: number }
  | { kind: "external"; rdns: string; address: Address }
  | { kind: "local"; address: Address };

export type { TradeFrom, TradingAccount, WalletOwner, SmartStatus } from "@/lib/trading-account";

/// `accountIndex` while an owner wallet (external or local) is active.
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
/// `refreshAccount()` resolves once the account is read again, or after this.
const REFRESH_WAIT_MS = 15_000;
/// How often /config is read again while the API says trading is paused.
const PAUSED_RECHECK_MS = 15_000;

const SELF_ONLY: TradeFromAvailability = { self: true, safe: false, "4337": false };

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
  /// Any wallet that signs for itself (external or the Verex wallet) — i.e.
  /// not a demo wallet. Gates the trade panel, Create, Funding and UMA.
  isExternal: boolean;
  /// The trading account's address (the external or Verex wallet itself, its
  /// Safe, or its smart account), or the demo wallet's once its summary
  /// loaded. Null while a Safe / smart-account address is still being read.
  address: Address | null;
  /// The external wallet's EIP-1193 provider. Null for a demo or Verex
  /// wallet, and while a saved external wallet is still being re-checked.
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

  // ── Smart wallets (spec dec-02 §2.6) ──
  /// Who signs: the external wallet or the Verex wallet. Null for a demo wallet.
  owner: WalletOwner | null;
  /// The "Trade from" mode in effect (the saved one, or "self" when that
  /// option isn't on offer right now).
  tradeFrom: TradeFrom;
  setTradeFrom: (mode: TradeFrom) => void;
  /// Which "Trade from" options exist for this owner right now.
  tradeFromOptions: TradeFromAvailability;
  /// The account that trades. Null for a demo wallet, and while a Safe /
  /// smart-account address is still being read.
  tradingAccount: TradingAccount | null;
  smartStatus: SmartStatus;
  /// Re-read /config and the account's code (after a setup, an upgrade, an
  /// exchange flip). Resolves once the account has been read again.
  refreshAccount: () => Promise<void>;
  /// The last `/config` (null until the first answer).
  config: ApiConfig | null;
  /// The smart-wallet part of `config`, with missing fields as null / false.
  smartConfig: SmartWalletConfig;
  /// The Verex wallet's address when this browser holds its key (active or not).
  localWalletAddress: Address | null;
  /// Pick the Verex wallet, creating its key first if there is none.
  selectLocal: () => Promise<void>;
  /// Replace the Verex wallet's key with an imported one (the caller
  /// confirms first) and make it active. Throws LocalKeyError on a bad key.
  importLocal: (input: string) => Promise<Address>;
  /// Delete the Verex wallet's key; back to the last demo wallet if it was active.
  forgetLocal: () => Promise<void>;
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

type SavedSelection = { kind: "external"; rdns: string; address: Address } | { kind: "local"; address: Address };

function readSavedSelection(): SavedSelection | null {
  try {
    const raw = JSON.parse(readStorage(EXTERNAL_KEY) ?? "null");
    if (raw && raw.kind === "local" && isAddress(raw.address)) {
      return { kind: "local", address: getAddress(raw.address) };
    }
    if (raw && typeof raw.rdns === "string" && isAddress(raw.address)) {
      return { kind: "external", rdns: raw.rdns, address: getAddress(raw.address) };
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
  // A saved Verex wallet is shown at once too, then confirmed against /config
  // (still allowed?) and the stored key (still there, same address?).
  const [restoringLocal, setRestoringLocal] = React.useState(false);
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

  // /config: which smart-wallet options exist. Read on load and again by
  // refreshAccount(); signing re-reads it fresh anyway (wallet-signing.ts).
  // Only a live answer (`isLiveConfig`) is ever stored: a failed fetch — the
  // browse-only fallback, chainId 0, e.g. while tsx watch restarts :4000 —
  // keeps the last good config and tries again with backoff, so it can neither
  // hide the smart-wallet options nor step an active Verex wallet off to a
  // demo wallet (wave 2 review). `config` stays null until the first good one.
  const [config, setConfig] = React.useState<ApiConfig | null>(null);
  const configRef = React.useRef(config);
  configRef.current = config;
  const smartConfig = React.useMemo(() => smartWalletConfig(config), [config]);
  // Rising id per fetch, and the id of the config in state: a slow good answer
  // must not replace a newer good one.
  const configSeq = React.useRef(0);
  const configApplied = React.useRef(0);
  const configRetry = React.useRef<{ timer: ReturnType<typeof setTimeout> | null; attempt: number }>({
    timer: null,
    attempt: 0,
  });
  const configAlive = React.useRef(true);

  /// Fetch /config once. A live answer is stored (if no newer one is) and
  /// returned; a failed one changes nothing, schedules the next try (one
  /// timer at a time, 1 s doubling to 30 s) and returns null.
  const loadConfig = React.useCallback(async (): Promise<ApiConfig | null> => {
    const id = ++configSeq.current;
    const c = await getConfig();
    if (!configAlive.current) return null;
    const retry = configRetry.current;
    if (isLiveConfig(c)) {
      if (id > configApplied.current) {
        configApplied.current = id;
        configRef.current = c; // for a caller reading it before the next render
        setConfig(c);
      }
      retry.attempt = 0;
      if (retry.timer) clearTimeout(retry.timer);
      retry.timer = null;
      return configRef.current ?? c;
    }
    // (A failure older than the good answer already stored needs no retry.)
    if (!retry.timer && id > configApplied.current) {
      retry.timer = setTimeout(() => {
        retry.timer = null;
        void loadConfig();
      }, configRetryDelayMs(retry.attempt++));
    }
    return null;
  }, []);
  const [localWalletAddress, setLocalWalletAddress] = React.useState<Address | null>(null);
  const [tradeFromMap, setTradeFromMap] = React.useState<Record<string, TradeFrom>>({});
  // Bumped by refreshAccount() to read the account again.
  const [accountEpoch, setAccountEpoch] = React.useState(0);
  const epochRef = React.useRef(0);

  // ── Owner and trading account ──
  const ownerKind = wallet.kind === "demo" ? null : wallet.kind;
  const ownerAddress = wallet.kind === "demo" ? null : wallet.address;
  const ownerRdns = wallet.kind === "external" ? wallet.rdns : null;
  const owner = React.useMemo<WalletOwner | null>(() => {
    if (!ownerAddress) return null;
    return ownerKind === "external" && ownerRdns
      ? { kind: "provider", rdns: ownerRdns, address: ownerAddress }
      : { kind: "local", address: ownerAddress };
  }, [ownerKind, ownerAddress, ownerRdns]);
  const ownerRef = React.useRef(owner);
  ownerRef.current = owner;
  const storedMode = tradeFromFor(tradeFromMap, ownerAddress);

  // What the account depends on: the owner and its saved mode (`accountKey`),
  // then the config it is read against and the refresh epoch (`deriveKey`).
  const accountKey = owner ? `${owner.kind}:${owner.address}:${storedMode}` : null;
  const deriveKey =
    accountKey && config
      ? [
          accountKey,
          smartConfig.chainId,
          smartConfig.rpcUrl,
          smartConfig.exchange,
          smartConfig.safeFactory,
          smartConfig.aaAvailable,
          smartConfig.delegator,
          accountEpoch,
        ].join("|")
      : null;
  const [derived, setDerived] = React.useState<{ accountKey: string; deriveKey: string; value: DerivedAccount } | null>(
    null,
  );
  const refreshWaiters = React.useRef<{ epoch: number; resolve: () => void }[]>([]);
  const settleWaiters = React.useCallback((epoch: number) => {
    refreshWaiters.current = refreshWaiters.current.filter((w) => {
      if (w.epoch > epoch) return true;
      w.resolve();
      return false;
    });
  }, []);

  React.useEffect(() => {
    if (!deriveKey || !accountKey || !owner) {
      settleWaiters(accountEpoch); // nothing to read: a refresh is done at once
      return;
    }
    let live = true;
    const epoch = accountEpoch;
    void deriveTradingAccount({ owner, stored: storedMode, cfg: smartConfig, reads: chainReads(smartConfig) }).then(
      (value) => {
        if (!live) return;
        setDerived({ accountKey, deriveKey, value });
        settleWaiters(epoch);
      },
    );
    return () => {
      live = false;
    };
    // Everything the read uses is in `deriveKey`; `accountEpoch` is listed too
    // so a refresh with no owner (demo wallet) still settles its waiter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deriveKey, accountEpoch]);

  // The last reading for THIS owner and mode. During a refresh it stays in
  // place (same address), so the balance doesn't flicker.
  const current = derived && derived.accountKey === accountKey ? derived.value : null;
  // What stands in until the account is read. Memoized: built inline, they were
  // new objects on every render, so a consumer effect keyed on
  // `tradingAccount` / `tradeFromOptions` re-ran on every render meanwhile
  // (wave 2 review).
  const pendingAccount = React.useMemo(
    () => (owner ? selfAccount(owner, undefined, smartConfig.delegator).account : null),
    [owner, smartConfig.delegator],
  );
  const pendingOptions = React.useMemo(
    () => (config ? tradeFromAvailability(smartConfig, undefined) : SELF_ONLY),
    [config, smartConfig],
  );
  let tradingAccount: TradingAccount | null = null;
  let smartStatus: SmartStatus = "none";
  let tradeFrom: TradeFrom = "self";
  let tradeFromOptions: TradeFromAvailability = SELF_ONLY;
  if (owner && current) {
    tradingAccount = current.account;
    smartStatus = current.status;
    tradeFrom = current.mode;
    tradeFromOptions = current.available;
  } else if (owner) {
    // Not read yet. Trading as itself needs no read to know the address, so a
    // plain wallet's balance loads exactly as it always did; a Safe or smart
    // account waits for its address.
    tradeFromOptions = pendingOptions;
    const pendingOther = storedMode !== "self" && (!config || tradeFromOptions[storedMode]);
    smartStatus = "loading";
    if (pendingOther) {
      tradeFrom = storedMode;
    } else {
      tradingAccount = pendingAccount;
    }
  }

  const walletKey = wallet.kind === "demo" ? `demo:${wallet.index}` : ownerWalletKey(wallet.address, tradeFrom);
  const target: number | string | null = wallet.kind === "demo" ? wallet.index : (tradingAccount?.address ?? null);
  // The summary is stored WITH the wallet it describes: the key names both the
  // wallet and the address the summary was read for.
  const summaryKey = target === null ? null : `${walletKey}@${target}`;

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
  const currentKey = React.useRef(summaryKey);
  currentKey.current = summaryKey;

  const refresh = React.useCallback(async () => {
    // A Safe / smart account whose address isn't read yet: nothing to fetch.
    if (summaryKey === null || target === null) return;
    // An action that started under a wallet since left (an order, a cancel)
    // ends with that wallet's `refresh`. It would take the newest id, drop the
    // new wallet's answer and leave it on skeletons, with nothing to ask again
    // (review of PR #30, 2026-12-02). The new wallet fetched its own already.
    if (summaryKey !== currentKey.current) return;
    const id = ++requestId.current;
    setLoading(true);
    try {
      // The operator (#0) gets address + balance only from the API — its
      // token holdings are MM inventory, not a portfolio. An owner wallet's
      // trading account is read by address.
      const summary = await getWallet(target);
      if (id !== requestId.current) return;
      setFetched({ key: summaryKey, summary });
    } finally {
      if (id === requestId.current) setLoading(false);
    }
    // `target` is fully described by `summaryKey`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [summaryKey]);

  // `stale` is "we have no answer for THIS wallet yet" — distinct from "the
  // answer was null", which is a failed fetch and must stop the skeletons
  // rather than spin forever.
  const stale = !fetched || fetched.key !== summaryKey;
  const summary = stale ? null : fetched.summary;

  const selectDemo = React.useCallback((index: number) => {
    connectSeq.current++; // a connect still waiting on the wallet is cancelled
    connectingRef.current = null;
    setConnecting(null);
    setConnectStage(null);
    setRestoring(false); // and a silent restore still in flight must not take this choice back
    setRestoringLocal(false);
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

  const selectLocalAddress = React.useCallback((address: Address) => {
    writeStorage(EXTERNAL_KEY, JSON.stringify({ kind: "local", address }));
    setWalletChainId(null);
    setWallet({ kind: "local", address });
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
    // 11..20 are the UMA voters (/config.umaVoters); only a local chain ever saved one.
    if ((saved >= 0 && saved <= 5) || (saved >= 11 && saved <= 20)) lastDemoIndex.current = saved;
    setTradeFromMap(parseTradeFromMap(readStorage(TRADE_FROM_STORAGE)));
    const savedSelection = readSavedSelection();
    if (savedSelection?.kind === "external") {
      setRestoring(true);
      setWallet(savedSelection);
    } else if (savedSelection?.kind === "local") {
      setRestoringLocal(true);
      setWallet(savedSelection);
    } else {
      setWallet({ kind: "demo", index: lastDemoIndex.current });
    }
    // Only a browser that holds a key loads the curve code to name it.
    if (hasLocalKey()) void localAddress().then(setLocalWalletAddress, () => undefined);
  }, []);

  // The first /config, retried until one answers (loadConfig).
  React.useEffect(() => {
    configAlive.current = true;
    const retry = configRetry.current;
    void loadConfig();
    return () => {
      configAlive.current = false;
      if (retry.timer) clearTimeout(retry.timer);
      retry.timer = null;
    };
  }, [loadConfig]);

  // While the API says trading is paused (lib/preflight.ts), ask again: a node
  // that missed one check must not leave the banner up until a reload.
  const tradingPaused = tradingPause(config) !== null;
  React.useEffect(() => {
    if (!tradingPaused) return;
    const timer = setInterval(() => void loadConfig(), PAUSED_RECHECK_MS);
    return () => clearInterval(timer);
  }, [tradingPaused, loadConfig]);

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

  // The Verex wallet exists only while the API allows it (the local fork, and
  // the devnet since P3). A saved one is confirmed once /config answers: still
  // allowed, and the key still in this browser. If the API stops allowing it,
  // step off it — but only on a live answer that says so, never on a failed
  // fetch (which is never stored; checked again here so it can't creep back).
  React.useEffect(() => {
    if (wallet.kind !== "local" || !isLiveConfig(config)) return;
    if (!smartConfig.localWalletAllowed) {
      // Like a locked MetaMask: the saved choice stays, and comes back on a
      // load where the API allows it again.
      setRestoringLocal(false);
      fallBackToDemo();
      return;
    }
    if (!restoringLocal) return;
    let live = true;
    const savedAddress = wallet.address;
    void localAddress().then(
      (address) => {
        if (!live) return;
        setRestoringLocal(false);
        setLocalWalletAddress(address);
        const w = walletRef.current;
        if (w.kind !== "local" || w.address !== savedAddress) return; // another wallet was picked meanwhile
        if (!address) {
          writeStorage(EXTERNAL_KEY, null); // the key is gone; there is nothing to come back to
          fallBackToDemo();
        } else if (address !== savedAddress) {
          selectLocalAddress(address);
        }
      },
      () => {
        if (live) setRestoringLocal(false);
      },
    );
    return () => {
      live = false;
    };
  }, [wallet, config, smartConfig.localWalletAllowed, restoringLocal, fallBackToDemo, selectLocalAddress]);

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
        setRestoringLocal(false);
        selected = true;
        setWalletChainId(await readChainId(found.provider).catch(() => null));
        if (!current()) return;
        setConnectStage("chain");
        // The last good /config: chain id and RPC don't change while the page
        // lives, and an API restart mid-connect mustn't fail the switch.
        const config = configRef.current ?? (await loadConfig());
        if (!config?.chainId) throw new WalletStepError("wallet.noChain");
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
            if (w.kind === "local") return t("nav.verexWallet", { address: shortAddress(w.address) });
            return w.index === 0 ? t("nav.operatorWallet") : demoWalletName(t, w.index);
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
    [t, selectExternal, loadConfig],
  );

  /// Pick the Verex wallet. Its key is created the first time (the picker
  /// labels that option "create"); it never leaves this browser.
  const selectLocal = React.useCallback(async () => {
    setWalletError(null);
    const live = configRef.current ?? (await loadConfig());
    if (!smartWalletConfig(live).localWalletAllowed) {
      // No answer from the API at all is not "not allowed here".
      setWalletError(t(live ? "wallet.localNotAllowed" : "wallet.noChain"));
      return;
    }
    connectSeq.current++; // a connect still waiting on another wallet is cancelled
    connectingRef.current = null;
    setConnecting(null);
    setConnectStage(null);
    setRestoring(false);
    setRestoringLocal(false);
    try {
      const address = await createLocalWallet();
      setLocalWalletAddress(address);
      selectLocalAddress(address);
    } catch (e) {
      setWalletError(walletErrorText(e, t));
    }
  }, [t, selectLocalAddress, loadConfig]);

  const importLocal = React.useCallback(
    async (input: string) => {
      const address = await importLocalKey(input);
      setLocalWalletAddress(address);
      setRestoringLocal(false);
      selectLocalAddress(address);
      return address;
    },
    [selectLocalAddress],
  );

  const forgetLocal = React.useCallback(async () => {
    await forgetLocalKey();
    setLocalWalletAddress(null);
    if (walletRef.current.kind === "local") selectDemo(lastDemoIndex.current);
  }, [selectDemo]);

  const setTradeFrom = React.useCallback((mode: TradeFrom) => {
    const o = ownerRef.current;
    if (!o) return;
    setTradeFromMap((map) => {
      const next = withTradeFrom(map, o.address, mode);
      writeStorage(TRADE_FROM_STORAGE, JSON.stringify(next));
      return next;
    });
  }, []);

  const refreshAccount = React.useCallback(async () => {
    // A failed fetch keeps the last good config (and retries in the
    // background); the account is read again against it either way.
    await loadConfig();
    const epoch = ++epochRef.current;
    const done = new Promise<void>((resolve) => {
      refreshWaiters.current.push({ epoch, resolve });
      setTimeout(resolve, REFRESH_WAIT_MS);
    });
    setAccountEpoch(epoch);
    await done;
  }, [loadConfig]);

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

  const isExternal = wallet.kind !== "demo";
  const accountIndex = wallet.kind === "demo" ? wallet.index : NO_DEMO_INDEX;
  const address: Address | null =
    wallet.kind !== "demo"
      ? (tradingAccount?.address ?? null)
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
        owner,
        tradeFrom,
        setTradeFrom,
        tradeFromOptions,
        tradingAccount,
        smartStatus,
        refreshAccount,
        config,
        smartConfig,
        localWalletAddress,
        selectLocal,
        importLocal,
        forgetLocal,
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
