"use client";

// "Trading is paused" (spec dec-02 §9, P3-WEB): shown under the header while
// `/config.preflight.ok` is false, i.e. the API found no code at one of this
// network's contracts (a devnet reset wipes them; spec §9.0). The details
// line names what is missing, so the cause is on screen rather than in a log.
//
// When the API's node just didn't answer, it says that instead: the contracts
// may well be there.
//
// Reads the config WalletProvider already holds: only a live answer is ever
// stored there, so a failed /config fetch never raises the banner, and it is
// read again while trading is paused, so the banner goes away by itself.

import { TriangleAlert } from "lucide-react";
import { useLocale } from "@/components/LocaleProvider";
import { useWallet } from "@/components/WalletProvider";
import { tradingPause } from "@/lib/preflight";
import { shortAddress } from "@/lib/wallets";

export function TradingPausedBanner() {
  const { config } = useWallet();
  const { t } = useLocale();
  const pause = tradingPause(config);
  if (!pause) return null;

  const named = (full: boolean) =>
    pause.missing.map((m) => (m.address ? `${m.name} (${full ? m.address : shortAddress(m.address)})` : m.name)).join(", ");

  return (
    <div role="status" className="border-b border-amber-500/40 bg-amber-500/10">
      <div className="container flex gap-2 py-2 text-sm text-amber-800 dark:text-amber-300">
        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <div className="min-w-0">
          <p>
            <span className="font-semibold">{t("preflight.title")}</span> {t(pause.unanswered ? "preflight.unanswered" : "preflight.body")}
          </p>
          {pause.missing.length > 0 && (
            <p className="mt-0.5 break-words text-xs opacity-90" title={named(true)}>
              {t(pause.unanswered ? "preflight.unchecked" : "preflight.missing", { list: named(false) })}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
