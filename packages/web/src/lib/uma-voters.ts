// The ten UMA voters are demo wallets #11-20 (packages/api/src/demo-wallets.ts).
// The UI calls them "UMA Voter 1-10"; which ones exist comes from
// `/config.umaVoters`.

import type { MessageKey } from "@/lib/i18n";

/// 1-10 for a voter's wallet index, null for any other wallet.
export function voterNumber(index: number | null | undefined): number | null {
  return index != null && index >= 11 && index <= 20 ? index - 10 : null;
}

/// "Demo Wallet 3" or "UMA Voter 3": what the wallet menu calls a demo wallet.
export function demoWalletName(
  t: (key: MessageKey, vars?: Record<string, string | number>) => string,
  index: number,
): string {
  const n = voterNumber(index);
  return n === null ? t("nav.demoWallet", { n: index }) : t("nav.umaVoter", { n });
}
