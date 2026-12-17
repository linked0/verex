"use client";

// Buy/Sell panel — every submit is a real on-chain fill through the API
// (CTFExchange.fillOrder on anvil). Shows est. tokens/payout before the
// trade and the tx hash after.

import * as React from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useWallet } from "@/components/WalletProvider";
import { useLocale } from "@/components/LocaleProvider";
import { demoWalletName } from "@/lib/uma-voters";
import { SettlementChip } from "@/components/SettlementChip";
import { cents, postTrade, type Market, type TradeResult } from "@/lib/api";
import { cn } from "@/lib/utils";

// An external wallet (MetaMask, Jayverse Wallet) signs its own limit orders.
// Loaded on demand, so the sdk and the signing code never reach a demo
// wallet's bundle.
const ExternalTradePanel = dynamic(
  () => import("@/components/ExternalTradePanel").then((m) => m.ExternalTradePanel),
  {
    ssr: false,
    loading: () => (
      <Card>
        <CardContent className="h-64 animate-pulse p-6" />
      </Card>
    ),
  },
);

/// One panel per wallet. Switching starts a fresh one, so an order or an
/// approval still running for the wallet that was left can't put its result,
/// its error or its missing approval on the new one (review of PR #30,
/// 2026-12-02). The key is the owner and its "Trade from" mode, not the trading
/// address: that is empty while a Safe is being read.
export function TradePanel({ market }: { market: Market }) {
  const { isExternal, accountIndex, owner, tradeFrom } = useWallet();
  if (!isExternal) return <DemoTradePanel key={accountIndex} market={market} />;
  const rdns = owner?.kind === "provider" ? owner.rdns : "local";
  return <ExternalTradePanel key={`${rdns}|${owner?.address}|${tradeFrom}`} market={market} />;
}

function DemoTradePanel({ market }: { market: Market }) {
  const router = useRouter();
  const { accountIndex, summary, refresh } = useWallet();
  const { t, intl } = useLocale();

  const [side, setSide] = React.useState<"BUY" | "SELL">("BUY");
  const [outcome, setOutcome] = React.useState<"Yes" | "No">("Yes");
  const [amount, setAmount] = React.useState("10");
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<TradeResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  // Snapshot of the submitted trade's estimate, shown immediately on click
  // (before the on-chain confirmation returns) so the wait doesn't feel like
  // dead time. Captured at submit time rather than read live off `amt` so it
  // can't drift if the user edits the input while a request is in flight.
  const [pending, setPending] = React.useState<{
    side: "BUY" | "SELL";
    outcome: "Yes" | "No";
    tokensOut: number;
    jusdOut: number;
  } | null>(null);

  const yes = market.outcomes.find((o) => o.label === "Yes");
  const no = market.outcomes.find((o) => o.label === "No");
  const price = Number((outcome === "Yes" ? yes : no)?.price ?? 0.5);
  const amt = Number(amount) || 0;

  // closesAt is the trading cutoff (the API enforces it too); resolution runs
  // on its own clock, so a market can sit closed-but-unresolved for a while.
  const closedForTrading =
    market.status === "OPEN" &&
    !!market.closesAt &&
    new Date(market.closesAt).getTime() <= Date.now();

  // BUY: amount = jUSD in → tokens out. SELL: amount = tokens in → jUSD out.
  const tokensOut = price > 0 ? amt / price : 0;
  const jusdOut = amt * price;
  const position = summary?.positions.find(
    (p) => p.slug === market.slug && p.outcome === outcome,
  );

  const submit = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    setPending({ side, outcome, tokensOut, jusdOut });
    try {
      const r = await postTrade({
        slug: market.slug,
        outcome,
        side,
        amount: amt,
        accountIndex,
      });
      setPending(null); // clear before setResult so the two boxes never overlap
      setResult(r);
      await refresh();
      router.refresh(); // re-render server components with new prices
    } catch (e: any) {
      setPending(null);
      setError(e?.message ?? t("market.tradeFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <CardTitle className="text-base">{t("market.trade")}</CardTitle>
          <Tabs value={side} onValueChange={(v) => setSide(v as "BUY" | "SELL")}>
            <TabsList className="h-8">
              <TabsTrigger value="BUY" className="px-4 text-xs">
                {t("market.buy")}
              </TabsTrigger>
              <TabsTrigger value="SELL" className="px-4 text-xs">
                {t("market.sell")}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-2">
          <button
            onClick={() => setOutcome("Yes")}
            className={cn(
              "rounded-md border px-3 py-2.5 text-sm font-semibold transition-colors",
              outcome === "Yes"
                ? "border-yes bg-yes text-yes-foreground"
                : "border-yes/30 bg-yes/10 text-yes hover:bg-yes/20",
            )}
          >
            Yes {yes ? cents(yes.price) : ""}
          </button>
          <button
            onClick={() => setOutcome("No")}
            className={cn(
              "rounded-md border px-3 py-2.5 text-sm font-semibold transition-colors",
              outcome === "No"
                ? "border-no bg-no text-no-foreground"
                : "border-no/30 bg-no/10 text-no hover:bg-no/20",
            )}
          >
            No {no ? cents(no.price) : ""}
          </button>
        </div>

        <div>
          <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
            {side === "BUY"
              ? t("market.amountJusd")
              : t("market.tokensToSell", { outcome })}
          </label>
          <Input
            type="number"
            min="0"
            step="1"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
          <div className="mt-1.5 flex gap-1.5">
            {(side === "BUY" ? [10, 25, 50, 100] : [10, 50, 100]).map((v) => (
              <Button key={v} variant="secondary" size="sm" onClick={() => setAmount(String(v))}>
                {v}
              </Button>
            ))}
            {side === "SELL" && position && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setAmount(String(Math.floor(position.tokens)))}
              >
                {t("market.max")}
              </Button>
            )}
          </div>
        </div>

        <Separator />

        <div className="space-y-1.5 text-sm">
          <div className="flex justify-between text-muted-foreground">
            <span>{t("market.priceLabel")}</span>
            <span className="tabular-nums">{cents(price)}</span>
          </div>
          {side === "BUY" ? (
            <>
              <div className="flex justify-between text-muted-foreground">
                <span>{t("market.estTokens", { outcome })}</span>
                <span className="tabular-nums">{tokensOut.toFixed(2)}</span>
              </div>
              <div className="flex justify-between font-semibold">
                <span>{t("market.payoutIfWins", { outcome })}</span>
                <span className="tabular-nums text-yes">${tokensOut.toFixed(2)}</span>
              </div>
            </>
          ) : (
            <>
              <div className="flex justify-between text-muted-foreground">
                <span>{t("market.youHold")}</span>
                <span className="tabular-nums">{position ? position.tokens.toFixed(2) : "0"}</span>
              </div>
              <div className="flex justify-between font-semibold">
                <span>{t("market.youReceive")}</span>
                <span className="tabular-nums">${jusdOut.toFixed(2)}</span>
              </div>
            </>
          )}
        </div>

        <Button
          className="w-full"
          size="lg"
          disabled={busy || amt <= 0 || closedForTrading}
          variant={outcome === "Yes" ? "yes" : "no"}
          onClick={submit}
        >
          {closedForTrading
            ? t("market.tradingClosed")
            : busy
              ? t("market.matching")
              : t(side === "BUY" ? "market.buyOutcome" : "market.sellOutcome", { outcome })}
        </Button>

        {closedForTrading && (
          <div className="rounded-md border bg-muted/50 p-2.5 text-xs text-muted-foreground">
            {t("market.closedNote", {
              date: new Date(market.closesAt!).toLocaleString(intl, {
                month: "short",
                day: "numeric",
                year: "numeric",
              }),
            })}
          </div>
        )}

        {pending && (
          <div className="animate-pulse rounded-md border border-primary/30 bg-primary/5 p-2.5 text-xs">
            <div className="font-semibold text-primary">
              {t("market.pendingLine", {
                side: t(pending.side === "BUY" ? "market.buy" : "market.sell"),
                tokens: pending.tokensOut.toFixed(2),
                outcome: pending.outcome,
                jusd: pending.jusdOut.toFixed(2),
              })}
            </div>
            <div className="mt-1 text-muted-foreground">{t("market.matching")}</div>
          </div>
        )}
        {result && (
          <div className="rounded-md border border-yes/30 bg-yes/10 p-2.5 text-xs">
            <div className="font-semibold text-yes">
              {t("market.filledLine", {
                side: t(result.side === "BUY" ? "market.buy" : "market.sell"),
                tokens: result.tokenAmount.toFixed(2),
                outcome: result.outcome,
                jusd: result.jusdAmount.toFixed(2),
              })}
              {result.price != null
                ? t("market.avgPrice", { price: Math.round(result.price * 100) })
                : ""}
            </div>
            {result.jobId && (
              <div className="mt-1">
                <SettlementChip jobId={result.jobId} onSettled={() => void refresh()} />
              </div>
            )}
            {result.faucetMinted && (
              <div className="mt-1 text-muted-foreground">{t("market.faucetTopUp")}</div>
            )}
          </div>
        )}
        {error && (
          <div className="rounded-md border border-no/30 bg-no/10 p-2.5 text-xs font-medium text-no">
            {error}
          </div>
        )}

        <p className="text-[11px] leading-relaxed text-muted-foreground">
          {t("market.tradeNote")} {demoWalletName(t, accountIndex)}
          {summary ? ` · $${summary.jusd.toLocaleString(intl, { maximumFractionDigits: 0 })} jUSD` : ""}
        </p>
      </CardContent>
    </Card>
  );
}
