"use client";

// The Verex wallet's menu (spec dec-02 T9): export (show, copy, download),
// import and forget its browser-held key. Shown only while the Verex wallet
// is the active wallet; built like the faucet's panel (FaucetButton.tsx).
//
// The key is shown only on an explicit "show private key", hidden again
// whenever the panel closes, and never sent anywhere: copy and download go
// to the owner's own clipboard and disk (lib/local-wallet.ts).

import * as React from "react";
import { Check, Copy, Download, KeyRound, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useLocale } from "@/components/LocaleProvider";
import { useWallet } from "@/components/WalletProvider";
import { copyLocalKey, downloadLocalKey, parsePrivateKey, revealLocalKey } from "@/lib/local-wallet";
import { walletErrorText } from "@/lib/wallets";

export function VerexWalletMenu() {
  const { wallet, importLocal, forgetLocal } = useWallet();
  const { t } = useLocale();
  const [open, setOpen] = React.useState(false);
  const [revealed, setRevealed] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [keyInput, setKeyInput] = React.useState("");
  const [note, setNote] = React.useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = React.useState(false);
  const root = React.useRef<HTMLDivElement>(null);

  // Closing the panel (or switching wallets) puts the key away again.
  const close = React.useCallback(() => {
    setOpen(false);
    setRevealed(null);
    setCopied(false);
    setKeyInput("");
    setNote(null);
  }, []);

  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close]);

  const active = wallet.kind === "local" ? wallet.address : null;
  React.useEffect(() => {
    if (!active) close();
  }, [active, close]);
  if (!active) return null;

  const onCopy = async () => {
    if (await copyLocalKey()) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  const onImport = async () => {
    const key = parsePrivateKey(keyInput);
    if (!key) {
      setNote({ ok: false, text: t("wallet.importInvalid") });
      return;
    }
    if (!window.confirm(t("wallet.importReplaceConfirm", { address: active }))) return;
    setBusy(true);
    try {
      const address = await importLocal(key);
      setKeyInput("");
      setRevealed(null);
      setNote({ ok: true, text: t("nav.verexWallet", { address }) });
    } catch (e) {
      setNote({ ok: false, text: e instanceof Error && e.name === "LocalKeyError" ? t("wallet.importInvalid") : walletErrorText(e, t) });
    } finally {
      setBusy(false);
    }
  };

  const onForget = async () => {
    if (!window.confirm(t("wallet.forgetConfirm", { address: active }))) return;
    setBusy(true);
    try {
      await forgetLocal();
      close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={root} className="relative flex shrink-0 items-center">
      <Button
        variant="outline"
        size="sm"
        onClick={() => (open ? close() : setOpen(true))}
        title={t("wallet.localMenu")}
        aria-label={t("wallet.localMenu")}
        aria-expanded={open}
        className="px-2"
      >
        <KeyRound className="h-3.5 w-3.5 shrink-0" />
      </Button>

      {open && (
        // Phones: pinned under the header across the screen, since a 320 px
        // panel right-aligned to this button would run off the left edge.
        <div className="fixed inset-x-4 top-14 z-50 rounded-md border bg-card p-3 shadow-lg sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-1 sm:w-80">
          <div className="text-sm font-medium">{t("nav.verexWalletShort")}</div>
          <code className="mt-1 block break-all font-mono text-[11px] text-muted-foreground">{active}</code>
          <p className="mt-2 flex gap-1.5 text-xs text-amber-600 dark:text-amber-400">
            <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{t("wallet.localKeyWarning")}</span>
          </p>

          <div className="mt-3 border-t pt-2">
            {revealed === null ? (
              <Button size="sm" variant="outline" className="w-full" onClick={() => setRevealed(revealLocalKey())}>
                {t("wallet.export")}
              </Button>
            ) : (
              <>
                <code className="block select-all break-all rounded bg-muted px-2 py-1.5 font-mono text-[11px]">
                  {revealed}
                </code>
                <p className="mt-1 text-[11px] text-muted-foreground">{t("wallet.exportHint")}</p>
                <div className="mt-2 flex gap-2">
                  <Button size="sm" variant="outline" className="flex-1" onClick={() => void onCopy()}>
                    {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copied ? t("wallet.exportCopied") : t("wallet.exportCopy")}
                  </Button>
                  <Button size="sm" variant="outline" className="flex-1" onClick={() => void downloadLocalKey()}>
                    <Download className="h-3 w-3" />
                    {t("wallet.exportDownload")}
                  </Button>
                </div>
              </>
            )}
          </div>

          <div className="mt-3 border-t pt-2">
            <div className="text-xs font-medium">{t("wallet.import")}</div>
            <div className="mt-1 flex gap-2">
              <Input
                type="password"
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void onImport();
                }}
                placeholder={t("wallet.importPlaceholder")}
                spellCheck={false}
                autoComplete="off"
                className="h-8 font-mono text-xs"
              />
              <Button size="sm" onClick={() => void onImport()} disabled={busy || !keyInput.trim()}>
                {t("wallet.importButton")}
              </Button>
            </div>
            {note && (
              <p className={`mt-1 break-words text-xs ${note.ok ? "text-muted-foreground" : "text-destructive"}`}>
                {note.text}
              </p>
            )}
          </div>

          <div className="mt-3 border-t pt-2">
            <Button size="sm" variant="destructive" className="w-full" onClick={() => void onForget()} disabled={busy}>
              {t("wallet.forget")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
