"use client";

// The trading account, beside the wallet picker (spec dec-02 §2.6): which
// account trades when it isn't simply the wallet in the select. "Trade from:
// Smart account" for a wallet upgraded to Verex's 7702 delegator, "Trade from:
// Safe" or "Trade from: Smart account (4337)" when trading from one (with
// " · not set up yet" until it exists), and a warning when the owner's code
// delegates to a contract Verex doesn't recognise (the API refuses that
// wallet's buy orders, §8 item 14). Nothing for a demo wallet or a plain EOA.
//
// The text is a caption under the wallet box, at every width (wave 2 review:
// an icon alone left phone users unable to see which account they trade
// from). The header row has no room for it — it already runs to the edge at
// 390 px and at 640 px with a Verex wallet — so the caption is positioned
// absolutely in the strip between the box and the header's bottom edge, which
// nothing else in the row uses; it adds no width. It positions against the
// wallet box, which SiteNav makes `relative` (for its error popup too).

import { ShieldCheck, TriangleAlert } from "lucide-react";
import { useLocale } from "@/components/LocaleProvider";
import { useWallet } from "@/components/WalletProvider";
import { shortAddress } from "@/lib/wallets";
import type { MessageKey } from "@/lib/i18n";

type ShownKind = "7702" | "safe" | "4337";

const BADGE: Record<ShownKind, MessageKey> = {
  "7702": "wallet.badge7702",
  safe: "wallet.badgeSafe",
  "4337": "wallet.badge4337",
};

/// The picker's own wording for the gasless modes ("Verex Safe (no gas)"),
/// for the tooltip.
const MODE_FULL: Partial<Record<ShownKind, MessageKey>> = {
  safe: "nav.tradeFromSafe",
  "4337": "nav.tradeFrom4337",
};

export function SmartAccountBadge() {
  const { tradingAccount, smartStatus, owner, tradeFrom } = useWallet();
  const { t } = useLocale();
  if (!owner) return null;

  if (smartStatus === "unknown-delegate" && tradingAccount) {
    const delegate = tradingAccount.delegate ?? "?";
    return (
      <span
        role="status"
        title={t("wallet.unknownDelegate", { delegate })}
        className="inline-flex shrink-0 items-center gap-1 rounded-full border border-destructive/40 bg-destructive/10 px-1.5 py-0.5 text-[11px] font-medium text-destructive"
      >
        <TriangleAlert className="h-3 w-3 shrink-0" />
        <span className="hidden lg:inline">{shortAddress(delegate)}</span>
      </span>
    );
  }

  // Which account trades. A Safe or smart account whose address is still
  // being read already shows the chosen mode; a plain wallet trading as itself
  // shows nothing (the select names it), and neither does a Verex wallet
  // before its 7702 setup (the trade panel offers the setup).
  let kind: ShownKind | null;
  if (tradingAccount) {
    kind = tradingAccount.kind === "eoa" || (tradingAccount.kind === "7702" && !tradingAccount.deployed) ? null : tradingAccount.kind;
  } else {
    kind = tradeFrom === "self" ? null : tradeFrom;
  }
  if (!kind) return null;

  const reading = !tradingAccount;
  // Not created yet. A failed read ("error") says nothing either way.
  const notSetUp = !!tradingAccount && !tradingAccount.deployed && smartStatus === "undeployed";
  const withSetup = (s: string) => (notSetUp ? t("wallet.badgeSetup", { badge: s }) : s);
  const text = withSetup(t("wallet.tradeFromBadge", { account: t(BADGE[kind]) }));
  const full = MODE_FULL[kind];
  const title = [
    full ? withSetup(t("wallet.tradeFromBadge", { account: t(full) })) : text,
    ...(tradingAccount
      ? [`${t("wallet.tradingAccount")}: ${tradingAccount.address}`, `${t("wallet.owner")}: ${tradingAccount.owner}`]
      : [`${t("wallet.owner")}: ${owner.address}`]),
    // A 7702 account is turned off in the wallet, not here: only the wallet can sign
    // the authorization that clears it (Jayverse Wallet popup, or MetaMask's settings).
    ...(kind === "7702" && !notSetUp ? ["", t("wallet.smartOffHint")] : []),
  ].join("\n");
  const muted = reading || notSetUp;

  return (
    <>
      <span
        aria-hidden
        title={title}
        className={`inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 ${
          muted ? "border-dashed text-muted-foreground" : "border-primary/40 bg-primary/10 text-primary"
        }`}
      >
        <ShieldCheck className="h-3 w-3 shrink-0" />
      </span>
      <span
        data-trading-account={kind}
        title={title}
        className={`absolute left-1/2 top-full mt-px -translate-x-1/2 whitespace-nowrap text-[10px] font-medium leading-none sm:left-2.5 sm:translate-x-0 ${
          muted ? "text-muted-foreground" : "text-primary"
        }`}
      >
        {text}
      </span>
    </>
  );
}
