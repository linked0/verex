"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Search, Wallet, BriefcaseBusiness, PlusCircle, BookText } from "lucide-react";
import * as React from "react";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { LocaleToggle } from "@/components/LocaleToggle";
import { ThemeToggle } from "@/components/ThemeToggle";
import { useLocale } from "@/components/LocaleProvider";
import { useWallet } from "@/components/WalletProvider";
import { VerexMark } from "@/components/VerexMark";
import { DevnetEthButton } from "@/components/DevnetEthButton";
import { FaucetButton } from "@/components/FaucetButton";
import { FundingChip } from "@/components/FundingChip";
import { SmartAccountBadge } from "@/components/SmartAccountBadge";
import { VerexWalletMenu } from "@/components/VerexWalletMenu";
import type { MessageKey } from "@/lib/i18n";
import { TRADE_FROM_MODES, isTradeFrom, type TradeFrom } from "@/lib/trading-account";
import { voterNumber } from "@/lib/uma-voters";
import { KNOWN_WALLETS, shortAddress } from "@/lib/wallets";

const EXTERNAL_PREFIX = "ext:";
/// The Verex wallet (browser key), under "Your wallets".
const LOCAL_OPTION = "local:verex";
/// "Trade from" options: `from:self`, `from:safe`, `from:4337`.
const FROM_PREFIX = "from:";

const TRADE_FROM_LABEL: Record<TradeFrom, { full: MessageKey; short: MessageKey }> = {
  self: { full: "nav.tradeFromSelf", short: "nav.tradeFromSelfShort" },
  safe: { full: "nav.tradeFromSafe", short: "nav.tradeFromSafeShort" },
  "4337": { full: "nav.tradeFrom4337", short: "nav.tradeFrom4337Short" },
};

export function SiteNav() {
  const router = useRouter();
  const params = useSearchParams();
  const {
    accountIndex,
    setAccountIndex,
    summary,
    isAdmin,
    wallet,
    isExternal,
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
    config,
    smartConfig,
    localWalletAddress,
    selectLocal,
  } = useWallet();
  const { t, intl } = useLocale();

  // A failed connect leaves one line under the wallet box; it fades on its own.
  React.useEffect(() => {
    if (!walletError) return;
    const timer = setTimeout(clearWalletError, 10_000);
    return () => clearTimeout(timer);
  }, [walletError, clearWalletError]);

  // "Your wallets": MetaMask and Coinbase Wallet always (as "install" when they
  // never announced — any wallet with an install link), Jayverse Wallet only
  // once its extension announces itself.
  const externalOptions = KNOWN_WALLETS.filter(
    (w) => w.installUrl || wallets.some((a) => a.info.rdns === w.rdns),
  ).map((w) => {
    const announced = wallets.some((a) => a.info.rdns === w.rdns);
    const active = wallet.kind === "external" && wallet.rdns === w.rdns ? wallet.address : null;
    const label = active
      ? t("nav.walletConnected", { name: w.name, address: shortAddress(active) })
      : connecting === w.rdns
        ? t("nav.walletConnecting", { name: w.name })
        : announced
          ? t("nav.walletConnect", { name: w.name })
          : discoveryDone
            ? t("nav.walletInstall", { name: w.name })
            : w.name;
    // Phone widths: the compact select has a fixed width (below), so the label
    // it can show must fit it: once connected, just the address tail
    // ("0x…1e77", as wide as "Operator"). The bare name is only ever seen in
    // the open list, never in the box.
    const short = active ? `0x…${active.slice(-4)}` : w.name.split(" ")[0]!;
    return { ...w, announced, label, short };
  });

  // The Verex wallet: only while the API allows it (`/config.localWalletAllowed`:
  // the local fork, and the devnet since P3), or while a saved one is being restored.
  const localActive = wallet.kind === "local" ? wallet.address : null;
  const localShown = localActive ?? localWalletAddress;
  const localOption =
    smartConfig.localWalletAllowed || localActive
      ? {
          label: localShown ? t("nav.verexWallet", { address: shortAddress(localShown) }) : t("nav.verexWalletCreate"),
          short: localActive ? `0x…${localActive.slice(-4)}` : t("nav.verexWalletShort"),
        }
      : null;

  // "Trade from": which account an owner wallet trades as. Listed only when
  // there is a choice to make — with just "this wallet" on offer (Safe and
  // 4337 not enabled), the picker stays exactly as it was.
  const fromModes = owner ? TRADE_FROM_MODES.filter((m) => tradeFromOptions[m]) : [];
  const fromOptions =
    fromModes.length > 1
      ? fromModes.map((m) => {
          const full = t(TRADE_FROM_LABEL[m].full);
          const short = t(TRADE_FROM_LABEL[m].short);
          const active = m === tradeFrom;
          return {
            mode: m,
            label: active ? t("nav.tradeFromActive", { label: full }) : full,
            short: active ? t("nav.tradeFromActive", { label: short }) : short,
          };
        })
      : [];

  // Demo wallets that hold UMA test tokens; only a local chain has them.
  const umaVoters = config?.umaVoters ?? [];

  const selectValue =
    wallet.kind === "external"
      ? `${EXTERNAL_PREFIX}${wallet.rdns}`
      : wallet.kind === "local"
        ? LOCAL_OPTION
        : String(accountIndex);

  const onWalletChange = (value: string) => {
    if (value === LOCAL_OPTION) {
      void selectLocal();
      return;
    }
    if (value.startsWith(FROM_PREFIX)) {
      // The select stays on the wallet; the mode shows as the ✓ and the badge.
      const mode = value.slice(FROM_PREFIX.length);
      if (isTradeFrom(mode)) setTradeFrom(mode);
      return;
    }
    if (!value.startsWith(EXTERNAL_PREFIX)) {
      setAccountIndex(Number(value));
      return;
    }
    const option = externalOptions.find((o) => `${EXTERNAL_PREFIX}${o.rdns}` === value);
    if (!option) return;
    // The select is controlled: until connect() succeeds it snaps back to the
    // wallet that is still active — which is the revert-on-failure.
    if (!option.announced) {
      if (option.installUrl) window.open(option.installUrl, "_blank", "noopener,noreferrer");
      return;
    }
    void connect(option.rdns);
  };

  const onSearch = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const q = new FormData(e.currentTarget).get("q") as string;
    router.push(q ? `/?q=${encodeURIComponent(q)}` : "/");
  };

  return (
    <header className="sticky top-0 z-40 border-b bg-card/95 backdrop-blur">
      <div className="container flex h-14 items-center gap-2 sm:gap-4">
        <Link href="/" className="flex shrink-0 items-center gap-1.5 text-lg font-bold tracking-tight">
          <VerexMark className="h-6 w-6 shrink-0" />
          <span className="hidden sm:inline">Verex</span>
        </Link>

        <form onSubmit={onSearch} className="relative hidden min-w-0 max-w-sm flex-1 md:block">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input
            name="q"
            placeholder={t("nav.search")}
            defaultValue={params.get("q") ?? ""}
            className="pl-8"
          />
        </form>

        {/* Phone widths (below sm): tighter gaps, no wallet icon, no faucet
            caret and a fixed-width wallet select keep this row inside 390 px. */}
        <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
          <Link
            href="/docs"
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-sm font-medium text-muted-foreground hover:text-foreground"
          >
            <BookText className="h-4 w-4 shrink-0" />
            <span className="hidden lg:inline">{t("nav.docs")}</span>
          </Link>
          {/* Creating a market spends a demo wallet's key; hidden for an
              external wallet. */}
          {!isExternal && (
            <Link
              href="/create"
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-sm font-medium text-muted-foreground hover:text-foreground"
            >
              <PlusCircle className="h-4 w-4 shrink-0" />
              <span className="hidden lg:inline">{t("nav.create")}</span>
            </Link>
          )}
          <Link
            href="/portfolio"
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-sm font-medium text-muted-foreground hover:text-foreground"
          >
            <BriefcaseBusiness className="h-4 w-4 shrink-0" />
            <span className="hidden lg:inline">{t("nav.portfolio")}</span>
          </Link>
          {isAdmin && (
            <Link
              href="/admin/mm"
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-sm font-medium text-muted-foreground hover:text-foreground"
            >
              <span className="hidden lg:inline">{t("admin.mm.title")}</span>
              <span className="lg:hidden">MM</span>
            </Link>
          )}
          <FaucetButton />
          <FundingChip />
          {/* An extension wallet on the devnet pays its own gas: devnet ETH from the devnet's faucet. */}
          <DevnetEthButton />
          <div className="relative flex shrink-0 items-center gap-2 rounded-md border bg-card px-2.5 py-1.5 text-sm">
            {/* Below sm the select's own label ("Wallet 1", "0x…1e77") names
                the wallet, so the icon goes to save the room. */}
            <Wallet className="hidden h-4 w-4 shrink-0 text-primary sm:block" />
            {/* A <select> is as wide as its widest <option>, and option text
                can't be restyled per-breakpoint — so two selects: compact
                labels below sm, full labels from sm up. The compact one also
                has a fixed width (w-20 fits "Operator"), so neither the
                MetaMask/Jayverse names nor the optgroup indent can widen the
                phone header; the open list still shows every label in full. */}
            <select
              aria-label={t("nav.walletLabel")}
              className="w-20 bg-transparent text-sm font-medium outline-none sm:hidden"
              value={selectValue}
              onChange={(e) => onWalletChange(e.target.value)}
            >
              <optgroup label={t("nav.yourWalletsShort")}>
                {externalOptions.map((o) => (
                  <option key={o.rdns} value={`${EXTERNAL_PREFIX}${o.rdns}`}>
                    {o.short}
                  </option>
                ))}
                {localOption && <option value={LOCAL_OPTION}>{localOption.short}</option>}
              </optgroup>
              {fromOptions.length > 0 && (
                <optgroup label={t("nav.tradeFromShort")}>
                  {fromOptions.map((o) => (
                    <option key={o.mode} value={`${FROM_PREFIX}${o.mode}`}>
                      {o.short}
                    </option>
                  ))}
                </optgroup>
              )}
              <optgroup label={t("nav.demoWalletsShort")}>
                {[1, 2, 3, 4, 5].map((i) => (
                  <option key={i} value={i}>
                    {t("nav.demoWalletShort", { n: i })}
                  </option>
                ))}
                <option value={0}>{t("nav.operatorWalletShort")}</option>
              </optgroup>
              {umaVoters.length > 0 && (
                <optgroup label={t("nav.umaVotersShort")}>
                  {umaVoters.map((i) => (
                    <option key={i} value={i}>
                      {t("nav.umaVoterShort", { n: voterNumber(i) ?? i })}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <select
              aria-label={t("nav.walletLabel")}
              className="hidden bg-transparent text-sm font-medium outline-none sm:block"
              value={selectValue}
              onChange={(e) => onWalletChange(e.target.value)}
            >
              <optgroup label={t("nav.yourWallets")}>
                {externalOptions.map((o) => (
                  <option key={o.rdns} value={`${EXTERNAL_PREFIX}${o.rdns}`}>
                    {o.label}
                  </option>
                ))}
                {localOption && <option value={LOCAL_OPTION}>{localOption.label}</option>}
              </optgroup>
              {fromOptions.length > 0 && (
                <optgroup label={t("nav.tradeFrom")}>
                  {fromOptions.map((o) => (
                    <option key={o.mode} value={`${FROM_PREFIX}${o.mode}`}>
                      {o.label}
                    </option>
                  ))}
                </optgroup>
              )}
              <optgroup label={t("nav.demoWallets")}>
                {[1, 2, 3, 4, 5].map((i) => (
                  <option key={i} value={i}>
                    {t("nav.demoWallet", { n: i })}
                  </option>
                ))}
                <option value={0}>{t("nav.operatorWallet")}</option>
              </optgroup>
              {umaVoters.length > 0 && (
                <optgroup label={t("nav.umaVoters")}>
                  {umaVoters.map((i) => (
                    <option key={i} value={i}>
                      {t("nav.umaVoter", { n: voterNumber(i) ?? i })}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <SmartAccountBadge />
            <span className="hidden tabular-nums text-muted-foreground sm:inline">
              {isAdmin ? (
                t("nav.admin")
              ) : summary ? (
                `$${summary.jusd.toLocaleString(intl, { maximumFractionDigits: 0 })}`
              ) : (
                // A balance is worse wrong than absent — while the new wallet
                // loads, show a placeholder rather than the last one's number.
                <Skeleton className="inline-block h-4 w-12 align-middle" />
              )}
            </span>
            {walletError && (
              <button
                type="button"
                role="status"
                onClick={clearWalletError}
                className="absolute right-0 top-full z-50 mt-1 w-72 max-w-[calc(100vw-2rem)] rounded-md border bg-card px-2.5 py-1.5 text-left text-xs text-destructive shadow-lg"
              >
                {walletError}
              </button>
            )}
            {/* A connect waiting on the wallet says where to look (2026-12-02). Not dismissable: it goes when the step does. */}
            {!walletError && connectHint && (
              <div
                role="status"
                className="absolute right-0 top-full z-50 mt-1 w-72 max-w-[calc(100vw-2rem)] rounded-md border bg-card px-2.5 py-1.5 text-left text-xs text-muted-foreground shadow-lg"
              >
                {connectHint}
              </div>
            )}
          </div>
          <VerexWalletMenu />
          <div className="flex items-center">
            <LocaleToggle />
            <ThemeToggle />
          </div>
        </div>
      </div>
    </header>
  );
}
