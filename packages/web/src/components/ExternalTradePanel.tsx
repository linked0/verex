"use client";

// Trade panel for a wallet that signs for itself (MetaMask, Jayverse Wallet,
// the Verex wallet) — phase 1: limit orders only, each signed by the owner
// (eth_signTypedData_v4 in a provider wallet) and posted as a `signedOrder`.
// Trading costs no gas (the operator settles matched pairs); the one-time
// approval does, unless the trading account's kind is gasless.
//
// Smart wallets (spec dec-02 WP10b): every step goes through the trading
// account's kind adapter (lib/wallet-kinds) — setup, signing, and the reads
// that decide whether setup is needed. A plain wallet's adapter is exactly
// the flow this panel had before.
//
// Market orders stay off: the API refuses an external market order, because
// the wallet would have to sign worst-case terms (phase 2).

import * as React from "react";
import { useRouter } from "next/navigation";
import { formatUnits, type PublicClient } from "viem";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DevnetEthInline } from "@/components/DevnetEthButton";
import { useWallet } from "@/components/WalletProvider";
import { useLocale } from "@/components/LocaleProvider";
import { SettlementChip } from "@/components/SettlementChip";
import { OpenOrders } from "@/components/OpenOrders";
import { cents, getConfig, postSignedOrder, type Market, type PlaceOrderResult } from "@/lib/api";
import { approvalShortfall, approveAmountE6 } from "@/lib/approval";
import { MAX_ORDER_SHARES, limitOrderJusdE6 } from "@/lib/order-size";
import { verexReadClient } from "@/lib/trading-account";
import { buildLimitOrderFor, orderToWire, walletPublicClient } from "@/lib/wallet-signing";
import {
  APPROVE_JUSD_E6,
  accountKey,
  actionErrorText,
  adapterFor,
  canSignFor,
  capabilitiesFor,
  kindConfig,
  kindContext,
  probeAtomic,
  setupButtonKey,
  type AtomicStatus,
  type SetupProgress,
  type SetupState,
} from "@/lib/wallet-kinds";
import { ensureChain, readChainId, shortAddress } from "@/lib/wallets";
import { cn } from "@/lib/utils";

const clampCents = (price: number) => Math.min(99, Math.max(1, Math.round(price * 100)));

export function ExternalTradePanel({ market }: { market: Market }) {
  const router = useRouter();
  const { address, provider, summary, refresh, owner, tradingAccount } = useWallet();
  const { t, intl } = useLocale();
  // The account as it was read, stable across renders that rebuild the same one.
  const acctKey = accountKey(tradingAccount);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `acctKey` describes `tradingAccount`
  const account = React.useMemo(() => tradingAccount, [acctKey]);
  // The owner can sign now (a provider wallet once confirmed, the Verex wallet
  // always), and the trading account is known (a Safe's address may still be read).
  const canSign = canSignFor(owner, provider) && account !== null;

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
    if (!canSign || !owner || !account || !selected) return;
    // The button is disabled then too, but onStatus lands one render late.
    if (approvalBlocks(approval)) return;
    setBusy("sign");
    setError(null);
    setResult(null);
    try {
      const ctx = await kindContext({ owner, provider, tradingAccount: account });
      const adapter = adapterFor(account, capabilitiesFor(owner));
      // Maker, signer and signature type from the trading account; the nonce
      // is the active exchange's current one for that maker.
      const unsigned = await buildLimitOrderFor(ctx.signer, { tokenId: selected.tokenId, side, amount: amt, price });
      const { order: signed, owner: orderOwner } = await adapter.signOrder(ctx, unsigned);
      setBusy("post");
      const r = await postSignedOrder({
        slug: market.slug,
        outcome,
        side,
        amount: amt,
        price,
        signedOrder: orderToWire(signed),
        // Only the kinds whose order doesn't name its owner send it (type 3).
        ...(orderOwner ? { owner: orderOwner } : {}),
      });
      setResult(r);
      setOrdersKey((k) => k + 1);
      await refresh();
      router.refresh(); // re-render server components with new prices
    } catch (e) {
      setError(actionErrorText(e, t));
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
            !canSign ||
            orderJusdE6 === null ||
            closedForTrading ||
            approvalBlocks(approval)
          }
          variant={outcome === "Yes" ? "yes" : "no"}
          onClick={() => void submit()}
        >
          {closedForTrading
            ? t("market.tradingClosed")
            : !canSign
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
          {/* A Safe or smart account trades at its own address: name the owner that signs too. */}
          {owner && address && owner.address.toLowerCase() !== address.toLowerCase()
            ? ` · ${t("wallet.owner")} ${shortAddress(owner.address)}`
            : ""}
          {summary ? ` · $${summary.jusd.toLocaleString(intl, { maximumFractionDigits: 0 })} jUSD` : ""}
        </p>
      </CardContent>
    </Card>
  );
}

type ApprovalKind = "checking" | "ok" | "needed" | "wrongChain" | "wrongRpc" | "error";

/// Sign waits while setup is needed, and while the check itself failed
/// ("error": the account couldn't be read, or its kind isn't implemented
/// yet): an unread account can't be known to be ready, and signing would only
/// fail the same way (wave 2 review). The panel shows the error with a retry.
const approvalBlocks = (kind: ApprovalKind) => kind === "needed" || kind === "error";

/// `read` holds the raw chain values; whether they are enough depends on the
/// order being typed, so "needed" / "ok" is derived at render time. `atomic`
/// is the provider wallet's batching capability, when it was probed.
type ApprovalState =
  | { kind: "checking" }
  | ({ kind: "read"; atomic?: AtomicStatus } & SetupState)
  | { kind: "wrongChain"; active: number; expected: number }
  | { kind: "wrongRpc"; address: string }
  | { kind: "error"; text: string };

/// "Approve for trading", per trading account. The server only reads: a BUY
/// needs a jUSD allowance for the exchange of at least the order's
/// makerAmount, and a SELL needs the CTF operator approval; only the account
/// can grant either. A zero allowance always counts as missing, so a fresh
/// address gets both approvals in one click on either tab. A Safe, smart
/// account or Verex wallet that isn't set up yet (`deployed` false) needs its
/// kind's setup first, and blocks Sign until then.
///
/// Reads go through the kind adapter's `needsSetup`, at the trading account.
/// A provider wallet is read through its own provider (eth_call), so the
/// reads describe the chain it will send to; the Verex wallet through
/// Verex's RPC (`http(config.rpcUrl)`), checked to be on Verex's chain.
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
  const { provider, owner, tradingAccount, walletChainId, refreshAccount } = useWallet();
  const { t } = useLocale();
  const [state, setState] = React.useState<ApprovalState>({ kind: "checking" });
  const [busy, setBusy] = React.useState<SetupProgress | null>(null);
  const [switching, setSwitching] = React.useState(false);
  const [retrying, setRetrying] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const rdns = owner?.kind === "provider" ? owner.rdns : "";
  const acctKey = accountKey(tradingAccount);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `acctKey` describes `tradingAccount`
  const account = React.useMemo(() => tradingAccount, [acctKey]);
  const canSign = canSignFor(owner, provider) && account !== null;
  // Only the latest read may set state: re-checks now overlap (after a submit,
  // a settlement, an approve, an address or chain change).
  const seq = React.useRef(0);

  // Derived from the order being typed, so a new side, size or price shows or
  // hides the panel at once, without another chain read.
  const read = state.kind === "read" ? state : null;
  const short = read ? approvalShortfall(read, side, requiredJusdE6) : null;
  // The account itself isn't set up yet: nothing trades until its setup ran.
  const undeployed = !!read && !read.deployed;
  const kind: ApprovalKind =
    state.kind !== "read" ? state.kind : undeployed || (short && short.blocking) ? "needed" : "ok";
  // The panel and the Sign gate are separate (review, 2026-12-01). Sign is gated by the traded side only (`kind`), but the
  // panel shows whenever any approval is missing, as in brief §3 step 9 ("show one button that sends both"): when it
  // does not block, it is an optional hint. Tied together, a BUY whose CTF step was rejected after the jUSD step hid the
  // panel and its error, and a BUY with only CTF missing had no button at all.
  const missing = undeployed || (!!short && (short.jusd || short.ctf));
  const showApprove = state.kind === "read" && missing;
  // The adapter the setup goes through, with what the read learned about the wallet.
  const caps = owner ? capabilitiesFor(owner, read?.atomic) : null;
  const adapter = account && caps ? adapterFor(account, caps) : null;
  const batches = caps?.atomic === "ready" || caps?.atomic === "supported";

  React.useEffect(() => onStatus(kind), [kind, onStatus]);

  const check = React.useCallback(async () => {
    if (!owner || !account) return;
    if (owner.kind === "provider" && !provider) return;
    const mine = ++seq.current;
    const put = (next: ApprovalState) => {
      if (mine === seq.current) setState(next);
    };
    try {
      const config = kindConfig(await getConfig());
      if (!config) {
        put({ kind: "error", text: t("wallet.noChain") });
        return;
      }
      let pc: PublicClient;
      let atomic: AtomicStatus | undefined;
      if (owner.kind === "provider" && provider) {
        // Off Verex's chain, the wallet's reads describe some other chain.
        const active = await readChainId(provider);
        if (active !== config.chainId) {
          put({ kind: "wrongChain", active, expected: config.chainId });
          return;
        }
        const wpc = walletPublicClient(provider, config.chainId);
        pc = wpc;
        // A wallet whose RPC for this chain id is not ours (MetaMask keeps its
        // own Sepolia default even after localhost is added) reads another
        // chain, and its approvals would land there, so stop here. Exchange and
        // CTF alone don't tell: real Sepolia has (different) code at both. jUSD,
        // redeployed on every local reset, is the one the fork alone has.
        const contracts = [config.exchange, config.ctf, config.jusd];
        const codes = await Promise.all(contracts.map((a) => wpc.getCode({ address: a })));
        const absent = contracts.find((_, i) => !codes[i] || codes[i] === "0x");
        if (absent) {
          put({ kind: "wrongRpc", address: absent });
          return;
        }
        // Can the wallet batch its setup into one call (design A, P1)? No popup.
        if (account.kind === "eoa" || account.kind === "7702") {
          atomic = await probeAtomic(provider, owner.address, config.chainId).catch(() => undefined);
        }
      } else {
        // The Verex wallet: Verex's own RPC, never a chain's default one, and
        // it must be on Verex's chain.
        if (!config.rpcUrl || !/^https?:\/\//.test(config.rpcUrl)) {
          put({ kind: "error", text: t("wallet.noRpc") });
          return;
        }
        pc = verexReadClient({ chainId: config.chainId, rpcUrl: config.rpcUrl });
        const active = await pc.getChainId();
        if (active !== config.chainId) {
          put({ kind: "error", text: t("wallet.rpcWrongChain", { active, expected: config.chainId }) });
          return;
        }
      }
      const setup = await adapterFor(account, capabilitiesFor(owner, atomic)).needsSetup({
        config,
        tradingAccount: account,
        publicClient: pc,
      });
      put({ kind: "read", ...setup, atomic });
    } catch (e) {
      put({ kind: "error", text: actionErrorText(e, t) });
    }
  }, [owner, provider, account, t]);

  // Re-check on a new account or a chain switch made in the wallet.
  React.useEffect(() => {
    seq.current++; // a read still in flight for the old account loses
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
    if (!canSign || !owner || !account || !adapter || !short || !missing) return;
    setError(null);
    // The step that unblocks the side being traded goes first (CTF for a SELL, jUSD for a BUY), so rejecting or failing
    // the other one never keeps this order blocked.
    const order: ("jusd" | "ctf")[] = side === "SELL" ? ["ctf", "jusd"] : ["jusd", "ctf"];
    const steps = order.filter((k) => short[k]);
    const grant = approveAmountE6(requiredJusdE6, APPROVE_JUSD_E6);
    try {
      const ctx = await kindContext({ owner, provider, tradingAccount: account });
      await adapter.setup(ctx, setBusy, { steps, jusdAmountE6: grant });
      // A setup that creates or upgrades the account changes what the wallet
      // read about it (deployed, kind). A plain wallet's approvals don't.
      if (account.kind !== "eoa" || adapter.kind !== "eoa") await refreshAccount();
    } catch (e) {
      setError(actionErrorText(e, t));
    } finally {
      setBusy(null);
      await check();
    }
  };

  // After a failed check: read again, keeping the error on screen (and Sign
  // blocked) until the new answer lands.
  const retry = async () => {
    setRetrying(true);
    try {
      await check();
    } finally {
      setRetrying(false);
    }
  };

  const switchChain = async () => {
    if (!provider || state.kind !== "wrongChain") return;
    setSwitching(true);
    setError(null);
    try {
      await ensureChain(provider, rdns, { ...(await getConfig()), chainId: state.expected });
    } catch (e) {
      setError(actionErrorText(e, t));
    } finally {
      setSwitching(false);
      await check();
    }
  };

  if (!canSign || kind === "checking" || (kind === "ok" && !showApprove)) return null;

  return (
    <div className="space-y-2 rounded-md border border-primary/30 bg-primary/5 p-2.5 text-xs">
      {showApprove && read && short && adapter && caps && (
        <>
          <div className="text-sm font-semibold">{t("approve.title")}</div>
          {!undeployed && !short.blocking && (
            <p className="text-muted-foreground">{t(side === "BUY" ? "approve.optionalBuy" : "approve.optionalSell")}</p>
          )}
          {!undeployed && short.allowanceLow && (
            <p className="text-muted-foreground">
              {t("approve.allowanceLow", {
                have: Number(formatUnits(read.allowance, 6)).toFixed(2),
                need: Number(formatUnits(requiredJusdE6, 6)).toFixed(2),
              })}
            </p>
          )}
          {/* Gas is the owner's only when the kind isn't gasless. */}
          {!adapter.gasless && (!short.allowanceLow || short.ctf) && (
            <p className="text-muted-foreground">
              {t("approve.note", { count: batches ? 1 : Number(short.jusd) + Number(short.ctf) })}
            </p>
          )}
          {!adapter.gasless && read.noGas && <p className="font-medium text-no">{t("approve.noGas")}</p>}
          {/* On the devnet: ETH from the devnet's faucet, then read the wallet again. */}
          {!adapter.gasless && <DevnetEthInline needed={read.noGas} onFunded={() => void check()} />}
          <Button size="sm" className="w-full" disabled={busy !== null} onClick={() => void approve()}>
            {busy
              ? busy.phase === "step"
                ? t("approve.busy", { step: busy.step, total: busy.total })
                : t("setup.pending")
              : t(setupButtonKey(adapter, caps, read))}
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
      {state.kind === "error" && (
        <>
          <p className="break-words text-no">{state.text}</p>
          <Button size="sm" variant="outline" className="w-full" disabled={retrying} onClick={() => void retry()}>
            {t("approve.retry")}
          </Button>
        </>
      )}
      {error && <p className="break-words font-medium text-no">{error}</p>}
    </div>
  );
}
