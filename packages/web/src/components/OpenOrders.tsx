"use client";

// The resting orders of a wallet that signs for itself (an external wallet or
// the Verex wallet, trading as itself, from its Safe or from its smart
// account), each with a Cancel that the owner signs (CancelOrder{orderId,
// deadline}) through the trading account's kind adapter (lib/wallet-kinds),
// over the domain of the exchange the order was signed for. A demo wallet
// never renders this — verex holds its key, so it cancels by index.
//
// Orders are listed by the trading account's address (the maker). A row
// signed for the exchange that isn't active is "parked": out of the book
// until that exchange is active again, and still cancellable.

import * as React from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useLocale } from "@/components/LocaleProvider";
import { useWallet } from "@/components/WalletProvider";
import { cancelOrderSigned, getOpenOrdersByAddress, type OpenOrder } from "@/lib/api";
import { accountKey, actionErrorText, adapterFor, canSignFor, capabilitiesFor, kindContext } from "@/lib/wallet-kinds";

type OpenOrdersProps = {
  /// One market's orders; omitted = every market (portfolio).
  slug?: string;
  /// Bump to re-read (after placing an order).
  reloadKey?: number;
  onChanged?: () => void;
};

/// One list per trading account and market. After a switch, a read or a cancel
/// still running for the previous account finishes into a list that is gone,
/// so its orders and its message never show under the new one (review of
/// PR #30, 2026-12-02).
export function OpenOrders(props: OpenOrdersProps) {
  const { address } = useWallet();
  return <OpenOrderList key={`${address ?? ""}|${props.slug ?? ""}`} {...props} />;
}

function OpenOrderList({ slug, reloadKey = 0, onChanged }: OpenOrdersProps) {
  const { address, provider, owner, tradingAccount } = useWallet();
  const { t } = useLocale();
  const [orders, setOrders] = React.useState<OpenOrder[] | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<{ ok: boolean; text: string } | null>(null);
  const canSign = canSignFor(owner, provider) && tradingAccount !== null;
  // The account as it was read, stable across renders that rebuild the same one.
  const acctKey = accountKey(tradingAccount);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `acctKey` describes `tradingAccount`
  const account = React.useMemo(() => tradingAccount, [acctKey]);

  // Rising id: of two reads of this list, the one asked for last wins.
  const requestId = React.useRef(0);
  const load = React.useCallback(async () => {
    if (!address) return;
    const id = ++requestId.current;
    const rows = await getOpenOrdersByAddress(address, slug);
    if (id === requestId.current) setOrders(rows);
  }, [address, slug]);

  React.useEffect(() => {
    setOrders(null);
    void load();
  }, [load, reloadKey]);

  const cancel = async (o: OpenOrder) => {
    if (!canSign || !owner || !account) return;
    setBusyId(o.id);
    setNote(null);
    try {
      const ctx = await kindContext({ owner, provider, tradingAccount: account });
      const adapter = adapterFor(account, capabilitiesFor(owner));
      // The owner signs, over the order's own exchange; `address` is the owner.
      const { address: signedBy, signature, deadline } = await adapter.signCancel(ctx, o);
      const res = await cancelOrderSigned(o.id, { address: signedBy, signature, deadline });
      // Say what actually happened: part may have filled before the cancel.
      setNote({
        ok: true,
        text:
          res.sizeFilled > 0
            ? t("orders.cancelledPartly", {
                filled: res.sizeFilled.toFixed(2),
                cancelled: res.cancelledSize.toFixed(2),
              })
            : t("orders.cancelled"),
      });
      onChanged?.();
    } catch (e) {
      const refused = e as { orderStatus?: string; settlementPending?: boolean } | null;
      if (refused?.orderStatus === "FILLED") {
        // A fill won the race: not an error, but the position changed. While
        // that fill is still settling it isn't final: the API kept the cancel,
        // and it applies if the settlement fails.
        setNote({
          ok: true,
          text: t(refused.settlementPending ? "orders.filledSettling" : "orders.alreadyFilled"),
        });
        onChanged?.();
      } else {
        setNote({ ok: false, text: actionErrorText(e, t) });
      }
    } finally {
      setBusyId(null);
      await load();
    }
  };

  return (
    <div className="space-y-2">
      <div className="text-xs font-medium text-muted-foreground">{t("orders.title")}</div>
      {orders === null ? (
        <Skeleton className="h-8 w-full" />
      ) : orders.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("market.noOrders")}</p>
      ) : (
        <ul className="space-y-1.5">
          {orders.map((o) => {
            const size = Number(o.size);
            const filled = Number(o.sizeFilled);
            return (
              <li
                key={o.id}
                className={`flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs${o.parked ? " border-dashed" : ""}`}
              >
                <div className="min-w-0 flex-1">
                  {!slug && (
                    <Link href={`/market/${o.market.slug}`} className="block truncate font-medium hover:underline">
                      {o.market.title}
                    </Link>
                  )}
                  <span
                    className={o.side === "BUY" ? "font-semibold text-yes" : "font-semibold text-no"}
                  >
                    {t(o.side === "BUY" ? "market.buy" : "market.sell")}
                  </span>{" "}
                  {t("orders.row", {
                    outcome: o.outcome.label,
                    size: size.toFixed(2),
                    price: Math.round(Number(o.price) * 100),
                  })}
                  {filled > 0 && (
                    <span className="text-muted-foreground">
                      {" "}
                      · {t("orders.filled", { n: filled.toFixed(2) })}
                    </span>
                  )}
                  {o.parked && (
                    <span className="mt-0.5 block text-[11px] leading-snug text-muted-foreground">
                      {t("orders.parked")}
                    </span>
                  )}
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 shrink-0 px-2 text-xs"
                  disabled={busyId !== null || !canSign}
                  onClick={() => void cancel(o)}
                >
                  {busyId === o.id ? t("orders.cancelling") : t("orders.cancel")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {note && (
        <p className={`break-words text-xs ${note.ok ? "text-muted-foreground" : "text-destructive"}`}>
          {note.text}
        </p>
      )}
    </div>
  );
}
