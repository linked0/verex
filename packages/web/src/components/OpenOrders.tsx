"use client";

// An external wallet's resting orders, each with a Cancel that the wallet
// signs (CancelOrder{orderId, deadline}). A demo wallet never renders this —
// verex holds its key, so it cancels by index.

import * as React from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useLocale } from "@/components/LocaleProvider";
import { useWallet } from "@/components/WalletProvider";
import { cancelOrderSigned, getOpenOrdersByAddress, type OpenOrder } from "@/lib/api";
import { readySigner, signCancel } from "@/lib/wallet-signing";
import { walletErrorText } from "@/lib/wallets";

export function OpenOrders({
  slug,
  reloadKey = 0,
  onChanged,
}: {
  /// One market's orders; omitted = every market (portfolio).
  slug?: string;
  /// Bump to re-read (after placing an order).
  reloadKey?: number;
  onChanged?: () => void;
}) {
  const { address, provider, wallet } = useWallet();
  const { t } = useLocale();
  const [orders, setOrders] = React.useState<OpenOrder[] | null>(null);
  const [busyId, setBusyId] = React.useState<string | null>(null);
  const [note, setNote] = React.useState<{ ok: boolean; text: string } | null>(null);

  const load = React.useCallback(async () => {
    if (!address) return;
    const rows = await getOpenOrdersByAddress(address, slug);
    setOrders(rows);
  }, [address, slug]);

  React.useEffect(() => {
    setOrders(null);
    void load();
  }, [load, reloadKey]);

  const cancel = async (id: string) => {
    if (!provider || !address || wallet.kind !== "external") return;
    setBusyId(id);
    setNote(null);
    try {
      const signer = await readySigner({ provider, rdns: wallet.rdns, address });
      const { signature, deadline } = await signCancel(signer, id);
      const res = await cancelOrderSigned(id, { address, signature, deadline });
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
        setNote({ ok: false, text: walletErrorText(e, t) });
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
              <li key={o.id} className="flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs">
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
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 shrink-0 px-2 text-xs"
                  disabled={busyId !== null || !provider}
                  onClick={() => void cancel(o.id)}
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
