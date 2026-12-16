"use client";

// "Get devnet ETH" (spec dec-02 §9, D12). On the Jayverse devnet an extension
// wallet (MetaMask, Coinbase Wallet, Jayverse Wallet) is a plain wallet and
// pays gas in devnet ETH, which the devnet's own faucet hands out
// (lib/devnet-faucet.ts). Two places:
//
//  · `DevnetEthButton`, in the header beside the wallet box, whenever it is
//    offered: quiet (an outline icon, labelled from xl up) while the wallet
//    has gas, filled (labelled from lg up) once the balance is under
//    0.01 ETH, so it can always be found and stands out when it is needed.
//    Not between sm and md (640–767 px): there the wallet select shows its
//    full label and the row is already full (Coinbase Wallet overflows it
//    without this button); measured, 2026-12-14. Phones get the compact
//    select, so the icon fits again below sm;
//  · `DevnetEthInline`, in the trade panel under "This wallet has 0 ETH",
//    which is where a new wallet first finds out.
//
// Both fund the OWNER, the address that pays gas (with "Trade from: Safe",
// the wallet itself, not its Safe). The result stays on screen for a few
// seconds: the faucet's own sentence on a refusal, the transaction on success.

import * as React from "react";
import { Fuel } from "lucide-react";
import { formatEther, type Address } from "viem";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/components/LocaleProvider";
import { useWallet } from "@/components/WalletProvider";
import { devnetFaucetOffered, devnetTxUrl, isLowNative, requestDevnetEth } from "@/lib/devnet-faucet";
import { verexReadClient } from "@/lib/trading-account";
import { shortAddress } from "@/lib/wallets";

const POLL_MS = 30_000;
const NOTE_MS = 12_000;
/// Fired after a payout, so the header re-reads the balance when the panel's
/// button was the one used.
const FUNDED_EVENT = "verex:devnet-eth";

type Note = { ok: true; text: string; txHash: string | null } | { ok: false; text: string };

/// The owner the faucet would fund, or null when the button isn't offered.
function useFaucetOwner(): Address | null {
  const { wallet, config } = useWallet();
  return wallet.kind === "external" && devnetFaucetOffered(config?.chainId, wallet.kind) ? wallet.address : null;
}

function useDrip(owner: Address | null, onFunded?: () => void) {
  const { t } = useLocale();
  const [busy, setBusy] = React.useState(false);
  const [note, setNote] = React.useState<Note | null>(null);

  React.useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), NOTE_MS);
    return () => clearTimeout(timer);
  }, [note]);

  const drip = async () => {
    if (!owner || busy) return;
    setBusy(true);
    setNote(null);
    const r = await requestDevnetEth(owner);
    setBusy(false);
    if (!r.ok) {
      setNote({ ok: false, text: t("devnetEth.failed", { error: r.error }) });
      return;
    }
    const address = shortAddress(owner);
    setNote({
      ok: true,
      text: r.amountEth ? t("devnetEth.sent", { amount: r.amountEth, address }) : t("devnetEth.sentAny", { address }),
      txHash: r.txHash,
    });
    window.dispatchEvent(new Event(FUNDED_EVENT));
    onFunded?.();
  };

  return { busy, note, drip, clear: () => setNote(null) };
}

function NoteText({ note }: { note: Note }) {
  const { t } = useLocale();
  if (!note.ok) return <>{note.text}</>;
  return (
    <>
      {note.text}
      {note.txHash && (
        <>
          {" · "}
          <a href={devnetTxUrl(note.txHash)} target="_blank" rel="noreferrer" className="font-mono underline-offset-2 hover:underline">
            {t("devnetEth.tx", { hash: shortAddress(note.txHash) })}
          </a>
        </>
      )}
    </>
  );
}

export function DevnetEthButton() {
  const owner = useFaucetOwner();
  const { smartConfig } = useWallet();
  const { t, intl } = useLocale();
  const { busy, note, drip, clear } = useDrip(owner);
  const [balance, setBalance] = React.useState<{ owner: Address; wei: bigint } | null>(null);
  const { chainId, rpcUrl } = smartConfig;

  // The owner's ETH, over Verex's RPC (`/config.rpcUrl`, the devnet's public
  // one), not the wallet's: reading must never prompt. A failed read leaves
  // the balance unknown, and the button quiet.
  React.useEffect(() => {
    if (!owner || !rpcUrl) return;
    let live = true;
    const client = verexReadClient({ chainId, rpcUrl });
    const load = () => {
      void client.getBalance({ address: owner }).then(
        (wei) => {
          if (live) setBalance({ owner, wei });
        },
        () => undefined,
      );
    };
    load();
    const timer = setInterval(load, POLL_MS);
    window.addEventListener(FUNDED_EVENT, load);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener(FUNDED_EVENT, load);
    };
  }, [owner, chainId, rpcUrl]);

  if (!owner) return null;
  const wei = balance && balance.owner === owner ? balance.wei : null;
  const low = isLowNative(wei);
  const eth = wei === null ? null : Number(formatEther(wei)).toLocaleString(intl, { maximumFractionDigits: 4 });
  const title = low
    ? t("devnetEth.titleLow", { balance: eth ?? "0" })
    : eth === null
      ? t("devnetEth.title")
      : `${t("devnetEth.title")} ${t("devnetEth.balance", { balance: eth })}`;

  return (
    <div className="relative flex shrink-0 items-center sm:max-md:hidden">
      <Button
        variant={low ? "default" : "outline"}
        size="sm"
        onClick={() => void drip()}
        disabled={busy}
        title={title}
        aria-label={t("devnetEth.button")}
      >
        <Fuel className="h-3.5 w-3.5 shrink-0" />
        <span className={low ? "hidden lg:inline" : "hidden xl:inline"}>
          {busy ? t("devnetEth.busy") : t("devnetEth.button")}
        </span>
      </Button>
      {note && (
        // Phones: pinned under the header across the screen, like the Verex
        // wallet menu, since a box right-aligned to this button would run off
        // the left edge.
        <div
          role="status"
          onClick={clear}
          className={`fixed inset-x-4 top-14 z-50 break-words rounded-md border bg-card px-2.5 py-1.5 text-left text-xs shadow-lg sm:absolute sm:inset-x-auto sm:right-0 sm:top-full sm:mt-1 sm:w-72 ${
            note.ok ? "text-muted-foreground" : "text-destructive"
          }`}
        >
          <NoteText note={note} />
        </div>
      )}
    </div>
  );
}

/// The same faucet in the trade panel, under "This wallet has 0 ETH". The
/// button shows while `needed`; the result stays after `onFunded` re-read the
/// panel's checks and the 0 ETH line went away.
export function DevnetEthInline({ needed, onFunded }: { needed: boolean; onFunded?: () => void }) {
  const owner = useFaucetOwner();
  const { t } = useLocale();
  const { busy, note, drip } = useDrip(owner, onFunded);
  if (!owner || (!needed && !note && !busy)) return null;
  return (
    <>
      {(needed || busy) && (
        <Button size="sm" variant="outline" className="w-full" disabled={busy} onClick={() => void drip()} title={t("devnetEth.title")}>
          <Fuel className="h-3.5 w-3.5 shrink-0" />
          {busy ? t("devnetEth.busy") : t("devnetEth.button")}
        </Button>
      )}
      {note && (
        <p className={`break-words ${note.ok ? "text-muted-foreground" : "font-medium text-no"}`}>
          <NoteText note={note} />
        </p>
      )}
    </>
  );
}
