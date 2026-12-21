"use client";

// "Verex is moving to the Jayverse site", shown under the header while
// JAYVERSE_MOVE=notice. The link opens the same screen there.
//
// Browser storage belongs to one address, so a Verex wallet made here does not
// appear there by itself. A browser that holds one is offered its key: copy it
// or download it here, import it there. The key goes to the clipboard or to a
// file and nowhere else (lib/local-wallet).

import * as React from "react";
import { usePathname } from "next/navigation";
import { Check, Copy, Download, MoveRight } from "lucide-react";
import { useLocale } from "@/components/LocaleProvider";
import { useWallet } from "@/components/WalletProvider";
import { Button } from "@/components/ui/button";
import { movedPath } from "@/lib/jayverse-move";
import { copyLocalKey, downloadLocalKey } from "@/lib/local-wallet";
import { shortAddress } from "@/lib/wallets";

export function MovingNotice({ to }: { to: string }) {
  const { t } = useLocale();
  const { localWalletAddress } = useWallet();
  const [copied, setCopied] = React.useState(false);
  const moved = movedPath(usePathname());
  if (moved === null) return null; // an operator page: it stays here

  return (
    <div role="status" className="border-b bg-muted">
      <div className="container py-2 text-sm">
        <p>
          <span className="font-semibold">{t("move.title")}</span> {t("move.body")}{" "}
          <a href={`${to}${moved}`} className="inline-flex items-center gap-1 font-medium underline underline-offset-2">
            {t("move.open")}
            <MoveRight className="h-3.5 w-3.5" />
          </a>
        </p>
        {localWalletAddress && (
          <div className="mt-2 border-t pt-2">
            <p>{t("move.key", { address: shortAddress(localWalletAddress) })}</p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => void copyLocalKey().then((ok) => setCopied(ok))}>
                {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                {copied ? t("wallet.exportCopied") : t("wallet.exportCopy")}
              </Button>
              <Button size="sm" variant="outline" onClick={() => void downloadLocalKey()}>
                <Download className="h-3 w-3" />
                {t("wallet.exportDownload")}
              </Button>
              <span className="text-xs text-muted-foreground">{t("wallet.exportHint")}</span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
