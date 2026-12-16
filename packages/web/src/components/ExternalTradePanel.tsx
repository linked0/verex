"use client";

// Trade panel for an external wallet (MetaMask, Jayverse Wallet) — phase 1:
// limit orders only, each signed in the wallet with eth_signTypedData_v4 and
// posted as a `signedOrder`. Trading costs no gas (the operator settles
// matched pairs); the one-time approval does.
//
// Market orders stay off: the API refuses an external market order, because
// the wallet would have to sign worst-case terms (phase 2).

import * as React from "react";
import { useRouter } from "next/navigation";
import { formatUnits, getAddress, parseUnits } from "viem";
import { ct, jusd } from "@verex/sdk";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useWallet } from "@/components/WalletProvider";
import { useLocale } from "@/components/LocaleProvider";
import { SettlementChip } from "@/components/SettlementChip";
import { OpenOrders } from "@/components/OpenOrders";
import { cents, getConfig, postSignedOrder, type Market, type PlaceOrderResult } from "@/lib/api";
import { approvalShortfall, approveAmountE6 } from "@/lib/approval";
import { MAX_ORDER_SHARES, limitOrderJusdE6 } from "@/lib/order-size";
import {
  buildLimitOrder,
  orderToWire,
  readySigner,
  signLimitOrder,
  walletPublicClient,
} from "@/lib/wallet-signing";
import { ensureChain, readChainId, shortAddress, walletErrorText } from "@/lib/wallets";
import { cn } from "@/lib/utils";

/// The allowance the approve step grants — the same figure the API approves
/// for a demo wallet (book.ts ensureFunds).
const APPROVE_JUSD = parseUnits("1000000000", 6);

const IS_APPROVED_FOR_ALL_ABI = [
  {
    name: "isApprovedForAll",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "account", type: "address" },
      { name: "operator", type: "address" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

const clampCents = (price: number) => Math.min(99, Math.max(1, Math.round(price * 100)));

export function ExternalTradePanel({ market }: { market: Market }) {
  const router = useRouter();
  const { address, provider, summary, refresh, wallet } = useWallet();
  const { t, intl } = useLocale();
  const rdns = wallet.kind === "external" ? wallet.rdns : "";

  const [side, setSide] = React.useState<"BUY" | "SELL">("BUY");
  const [outcome, setOutcome] = React.useState<"Yes" | "No">("Yes");
  const yes = market.outcomes.find((o) => o.label === "Yes");
  const no = market.outcomes.find((o) => o.label === "No");
  const selected = outcome === "Yes" ? yes : no;
  const [amount, setAmount] = React.useState("10");
  const [priceCents, setPriceCents] = React.useState(() =>
    String(clampCents(Number(yes?.price ?? 0.5))),
  );
  const [busy, setBusy] = React.useState<"sign" | "post" | null>(null);
  const [result, setResult] = React.useState<PlaceOrderResult | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [ordersKey, setOrdersKey] = React.useState(0);
  const [approval, setApproval] = React.useState<ApprovalKind>("checking");
  // Bumped after a submit and after a settlement, so the approval panel
  // re-reads the allowance the exchange may just have spent.
  const [approvalKey, setApprovalKey] = React.useState(0);

  // A new outcome starts from its own current price, not the other side's.
  const pickOutcome = (o: "Yes" | "No") => {
    setOutcome(o);
    setPriceCents(String(clampCents(Number((o === "Yes" ? yes : no)?.price ?? 0.5))));
  };

  const amt = Number(amount) || 0;
  const priceInt = Number(priceCents);
  const priceOk = Number.isInteger(priceInt) && priceInt >= 1 && priceInt <= 99;
  const price = priceInt / 100;

  // What the signed order commits to, from the very formula the API checks.
  // null while it can't be placed (no size, over the API's cap, bad price):
  // the cost reads "—" and Sign stays disabled.
  const orderJusdE6 = React.useMemo(
    () => (priceOk ? limitOrderJusdE6(side, amt, price) : null),
    [amt, priceOk, price, side],
  );
  const overMaxShares = amt > MAX_ORDER_SHARES;
  const jusdIfFilled = orderJusdE6 === null ? null : Number(formatUnits(orderJusdE6, 6));
  // A BUY's makerAmount is the jUSD the exchange pulls at fill time, and the
  // API refuses the order when the allowance is below it (book.ts
  // checkExternalFunds). A SELL pulls outcome tokens, covered by the CTF
  // operator approval alone.
  const requiredJusdE6 = side === "BUY" && orderJusdE6 !== null ? orderJusdE6 : BigInt(0);

  const closedForTrading =
    market.status === "OPEN" &&
    !!market.closesAt &&
    new Date(market.closesAt).getTime() <= Date.now();
  const position = summary?.positions.find(
    (p) => p.slug === market.slug && p.outcome === outcome,
  );

  const submit = async () => {
    if (!provider || !address || !selected) return;
    // The button is disabled then too, but onStatus lands one render late.
    if (approval === "needed") return;
    setBusy("sign");
    setError(null);
    setResult(null);
    try {
      const signer = await readySigner({ provider, rdns, address });
      const order = buildLimitOrder({ address, tokenId: selected.tokenId, side, amount: amt, price });
      const signed = await signLimitOrder(signer, order);
      setBusy("post");
      const r = await postSignedOrder({
        slug: market.slug,
        outcome,
        side,
        amount: amt,
        price,
        signedOrder: orderToWire(signed),
      });
      setResult(r);
      setOrdersKey((k) => k + 1);
      await refresh();
      router.refresh(); // re-render server components with new prices
    } catch (e) {
      setError(walletErrorText(e, t));
    } finally {
      setBusy(null);
      // A refused order (the server's "insufficient jUSD allowance" 400) brings
      // the approval panel back; an accepted one may have spent the allowance.
      setApprovalKey((k) => k + 1);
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
        <ApproveTrading
          side={side}
          requiredJusdE6={requiredJusdE6}
          reloadKey={approvalKey}
          onStatus={setApproval}
        />

        <div>
          <Tabs value="limit">
            <TabsList className="grid h-8 w-full grid-cols-2">
              <TabsTrigger value="market" disabled className="text-xs">
                {t("market.orderMarket")}
              </TabsTrigger>
              <TabsTrigger value="limit" className="text-xs">
                {t("market.orderLimit")}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
            {t("market.marketDisabledExternal")}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2">
          <button
            onClick={() => pickOutcome("Yes")}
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
            onClick={() => pickOutcome("No")}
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

        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
              {t("market.shares", { outcome })}
            </label>
            <Input
              type="number"
              min="0"
              step="1"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
          </div>
          <div>
            <label className="mb-1.5 block text-xs font-medium text-muted-foreground">
              {t("market.limitPrice")}
            </label>
            <Input
              type="number"
              min="1"
              max="99"
              step="1"
              inputMode="numeric"
              value={priceCents}
              onChange={(e) => setPriceCents(e.target.value)}
            />
          </div>
        </div>
        {overMaxShares && (
          <p className="-mt-2 text-[11px] leading-relaxed text-destructive">
            {t("market.maxShares", { max: MAX_ORDER_SHARES.toLocaleString(intl) })}
          </p>
        )}
        <div className="flex flex-wrap gap-1.5">
          {[10, 50, 100].map((v) => (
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

        <Separator />

        <div className="space-y-1.5 text-sm">
          {side === "SELL" && (
            <div className="flex justify-between text-muted-foreground">
              <span>{t("market.youHold")}</span>
              <span className="tabular-nums">{position ? position.tokens.toFixed(2) : "0"}</span>
            </div>
          )}
          <div className="flex justify-between font-semibold">
            <span>{t(side === "BUY" ? "market.limitCost" : "market.limitProceeds")}</span>
            <span className="tabular-nums">
              {jusdIfFilled === null ? "—" : `$${jusdIfFilled.toFixed(2)}`}
            </span>
          </div>
          {side === "BUY" && (
            <div className="flex justify-between text-muted-foreground">
              <span>{t("market.payoutIfWins", { outcome })}</span>
              <span className="tabular-nums text-yes">${amt > 0 ? amt.toFixed(2) : "0.00"}</span>
            </div>
          )}
        </div>

        <Button
          className="w-full"
          size="lg"
          disabled={
            busy !== null ||
            !provider ||
            orderJusdE6 === null ||
            closedForTrading ||
            approval === "needed"
          }
          variant={outcome === "Yes" ? "yes" : "no"}
          onClick={() => void submit()}
        >
          {closedForTrading
            ? t("market.tradingClosed")
            : !provider
              ? t("wallet.notReady")
              : busy === "sign"
                ? t("market.signing")
                : busy === "post"
                  ? t("market.matching")
                  : t(side === "BUY" ? "market.signBuy" : "market.signSell", { outcome })}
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

        {result && (
          <div className="space-y-1 rounded-md border border-yes/30 bg-yes/10 p-2.5 text-xs">
            {result.totalTokens > 0 && (
              <div className="font-semibold text-yes">
                {t("market.filledLine", {
                  side: t(result.side === "BUY" ? "market.buy" : "market.sell"),
                  tokens: result.totalTokens.toFixed(2),
                  outcome: result.outcome,
                  jusd: result.totalJusd.toFixed(2),
                })}
                {result.avgPrice != null
                  ? t("market.avgPrice", { price: Math.round(result.avgPrice * 100) })
                  : ""}
              </div>
            )}
            {result.restingSize > 0 && (
              <div className="font-medium text-foreground">
                {t("market.restingLine", {
                  tokens: result.restingSize.toFixed(2),
                  outcome: result.outcome,
                  price: priceInt,
                })}
              </div>
            )}
            {result.jobId && (
              <SettlementChip
                jobId={result.jobId}
                onSettled={() => {
                  void refresh();
                  // Settlement is when the exchange pulls the jUSD.
                  setApprovalKey((k) => k + 1);
                }}
              />
            )}
          </div>
        )}
        {error && (
          <div className="break-words rounded-md border border-no/30 bg-no/10 p-2.5 text-xs font-medium text-no">
            {error}
          </div>
        )}

        <Separator />
        <OpenOrders slug={market.slug} reloadKey={ordersKey} onChanged={() => void refresh()} />

        <p className="text-[11px] leading-relaxed text-muted-foreground">
          {t("market.externalNote", { address: address ? shortAddress(address) : "—" })}
          {summary ? ` · $${summary.jusd.toLocaleString(intl, { maximumFractionDigits: 0 })} jUSD` : ""}
        </p>
      </CardContent>
    </Card>
  );
}

type ApprovalKind = "checking" | "ok" | "needed" | "wrongChain" | "wrongRpc" | "error";

/// `read` holds the raw chain values; whether they are enough depends on the
/// order being typed, so "needed" / "ok" is derived at render time.
type ApprovalState =
  | { kind: "checking" }
  | { kind: "read"; allowance: bigint; ctfApproved: boolean; noGas: boolean }
  | { kind: "wrongChain"; active: number; expected: number }
  | { kind: "wrongRpc"; address: string }
  | { kind: "error"; text: string };

/// "Approve for trading", per address. The server only reads: a BUY needs a
/// jUSD allowance for the exchange of at least the order's makerAmount, and a
/// SELL needs the CTF operator approval; only the wallet can grant either.
/// A zero allowance always counts as missing, so a fresh address gets both
/// approvals in one click on either tab. Reads go through the wallet's own
/// provider (eth_call), so they describe the chain it will send to.
function ApproveTrading({
  side,
  requiredJusdE6,
  reloadKey,
  onStatus,
}: {
  side: "BUY" | "SELL";
  /// The jUSD allowance the order being typed needs (0 for a SELL).
  requiredJusdE6: bigint;
  /// Changing it re-reads the chain without the "checking" flash.
  reloadKey: number;
  onStatus: (kind: ApprovalKind) => void;
}) {
  const { address, provider, wallet, walletChainId } = useWallet();
  const { t } = useLocale();
  const [state, setState] = React.useState<ApprovalState>({ kind: "checking" });
  const [busy, setBusy] = React.useState<{ step: number; total: number } | null>(null);
  const [switching, setSwitching] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const rdns = wallet.kind === "external" ? wallet.rdns : "";
  // Only the latest read may set state: re-checks now overlap (after a submit,
  // a settlement, an approve, an address or chain change).
  const seq = React.useRef(0);

  // Derived from the order being typed, so a new side, size or price shows or
  // hides the panel at once, without another chain read.
  const read = state.kind === "read" ? state : null;
  const short = read ? approvalShortfall(read, side, requiredJusdE6) : null;
  const kind: ApprovalKind =
    state.kind !== "read" ? state.kind : short && short.blocking ? "needed" : "ok";
  // The panel and the Sign gate are separate (review, 2026-12-01). Sign is gated by the traded side only (`kind`), but the
  // panel shows whenever any approval is missing, as in brief §3 step 9 ("show one button that sends both"): when it
  // does not block, it is an optional hint. Tied together, a BUY whose CTF step was rejected after the jUSD step hid the
  // panel and its error, and a BUY with only CTF missing had no button at all.
  const missing = !!short && (short.jusd || short.ctf);
  const showApprove = state.kind === "read" && missing;

  React.useEffect(() => onStatus(kind), [kind, onStatus]);

  const check = React.useCallback(async () => {
    if (!provider || !address) return;
    const mine = ++seq.current;
    const put = (next: ApprovalState) => {
      if (mine === seq.current) setState(next);
    };
    try {
      const config = await getConfig();
      if (!config.chainId || !config.exchange || !config.ctf || !config.jusd) {
        put({ kind: "error", text: t("wallet.noChain") });
        return;
      }
      // Off Verex's chain, the wallet's reads describe some other chain.
      const active = await readChainId(provider);
      if (active !== config.chainId) {
        put({ kind: "wrongChain", active, expected: config.chainId });
        return;
      }
      const pc = walletPublicClient(provider, config.chainId);
      const exchange = getAddress(config.exchange);
      // A wallet whose RPC for this chain id is not ours (MetaMask keeps its
      // own Sepolia default even after localhost is added) reads another
      // chain, and its approvals would land there, so stop here. Exchange and
      // CTF alone don't tell: real Sepolia has (different) code at both. jUSD,
      // redeployed on every local reset, is the one the fork alone has.
      const contracts = [exchange, getAddress(config.ctf), getAddress(config.jusd)];
      const codes = await Promise.all(contracts.map((a) => pc.getCode({ address: a })));
      const missing = contracts.find((_, i) => !codes[i] || codes[i] === "0x");
      if (missing) {
        put({ kind: "wrongRpc", address: missing });
        return;
      }
      const [allowance, approvedAll, eth] = await Promise.all([
        jusd.getAllowance(pc, getAddress(config.jusd), address, exchange),
        pc.readContract({
          address: getAddress(config.ctf),
          abi: IS_APPROVED_FOR_ALL_ABI,
          functionName: "isApprovedForAll",
          args: [address, exchange],
        }),
        pc.getBalance({ address }),
      ]);
      put({ kind: "read", allowance, ctfApproved: approvedAll, noGas: eth === BigInt(0) });
    } catch (e) {
      put({ kind: "error", text: walletErrorText(e, t) });
    }
  }, [provider, address, t]);

  // Re-check on a new address or a chain switch made in the wallet.
  React.useEffect(() => {
    seq.current++; // a read still in flight for the old address loses
    setState({ kind: "checking" });
    void check();
  }, [check, walletChainId]);

  // Re-check after the parent's submit or settlement, keeping what is shown:
  // "checking" would hide the panel and enable the trade button meanwhile.
  React.useEffect(() => {
    if (reloadKey > 0) void check();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on a new key
  }, [reloadKey]);

  const approve = async () => {
    if (!provider || !address || !short || !missing) return;
    setError(null);
    // The step that unblocks the side being traded goes first (CTF for a SELL, jUSD for a BUY), so rejecting or failing
    // the other one never keeps this order blocked.
    const order: ("jusd" | "ctf")[] = side === "SELL" ? ["ctf", "jusd"] : ["jusd", "ctf"];
    const steps = order.filter((k) => short[k]);
    const grant = approveAmountE6(requiredJusdE6, APPROVE_JUSD);
    try {
      const s = await readySigner({ provider, rdns, address });
      for (let i = 0; i < steps.length; i++) {
        setBusy({ step: i + 1, total: steps.length });
        // Each helper simulates, sends, and waits for the receipt.
        if (steps[i] === "jusd") {
          await jusd.approve(s.publicClient, s.walletClient, s.config.jusd, s.config.exchange, grant);
        } else {
          await ct.setApprovalForAll(s.publicClient, s.walletClient, s.config.ctf, s.config.exchange, true);
        }
      }
    } catch (e) {
      setError(walletErrorText(e, t));
    } finally {
      setBusy(null);
      await check();
    }
  };

  const switchChain = async () => {
    if (!provider || state.kind !== "wrongChain") return;
    setSwitching(true);
    setError(null);
    try {
      await ensureChain(provider, rdns, { ...(await getConfig()), chainId: state.expected });
    } catch (e) {
      setError(walletErrorText(e, t));
    } finally {
      setSwitching(false);
      await check();
    }
  };

  if (!provider || kind === "checking" || (kind === "ok" && !showApprove)) return null;

  return (
    <div className="space-y-2 rounded-md border border-primary/30 bg-primary/5 p-2.5 text-xs">
      {showApprove && read && short && (
        <>
          <div className="text-sm font-semibold">{t("approve.title")}</div>
          {!short.blocking && (
            <p className="text-muted-foreground">{t(side === "BUY" ? "approve.optionalBuy" : "approve.optionalSell")}</p>
          )}
          {short.allowanceLow && (
            <p className="text-muted-foreground">
              {t("approve.allowanceLow", {
                have: Number(formatUnits(read.allowance, 6)).toFixed(2),
                need: Number(formatUnits(requiredJusdE6, 6)).toFixed(2),
              })}
            </p>
          )}
          {(!short.allowanceLow || short.ctf) && (
            <p className="text-muted-foreground">
              {t("approve.note", { count: Number(short.jusd) + Number(short.ctf) })}
            </p>
          )}
          {read.noGas && <p className="font-medium text-no">{t("approve.noGas")}</p>}
          <Button size="sm" className="w-full" disabled={busy !== null} onClick={() => void approve()}>
            {busy ? t("approve.busy", busy) : t("approve.button")}
          </Button>
        </>
      )}
      {state.kind === "wrongChain" && (
        <>
          <p className="text-muted-foreground">
            {t("wallet.wrongChain", { active: state.active, expected: state.expected })}
          </p>
          <Button size="sm" variant="outline" className="w-full" disabled={switching} onClick={() => void switchChain()}>
            {t("approve.switch")}
          </Button>
        </>
      )}
      {state.kind === "wrongRpc" && (
        <p className="break-words text-muted-foreground">
          {t("approve.wrongRpc", { address: shortAddress(state.address) })}
        </p>
      )}
      {state.kind === "error" && <p className="break-words text-no">{state.text}</p>}
      {error && <p className="break-words font-medium text-no">{error}</p>}
    </div>
  );
}
