// Picks the kind adapter for a trading account (spec dec-02 §2.6, WP10b) and
// builds the context its signing steps run in. See ./types.ts for the
// adapter interface and the table of kinds.
//
// Loaded only by the self-custody components (the trade panel, open orders,
// and the portfolio's redeem, which imports it on demand), so @verex/sdk
// stays out of a demo wallet's bundle.

import type { TradingAccount, WalletOwner } from "@/lib/trading-account";
import { readySigner, type SignerOwner } from "@/lib/wallet-signing";
import { WalletStepError, type Eip1193Provider } from "@/lib/wallets";
import { aa4337Adapter } from "@/lib/wallet-kinds/aa4337";
import { eoaAdapter } from "@/lib/wallet-kinds/eoa";
import { k7702Adapter } from "@/lib/wallet-kinds/k7702";
import { safeAdapter } from "@/lib/wallet-kinds/safe";
import type { KindAdapter, KindCapabilities, KindContext } from "@/lib/wallet-kinds/types";

export * from "@/lib/wallet-kinds/types";
export { eoaAdapter, readApprovals } from "@/lib/wallet-kinds/eoa";
export { probeAtomic } from "@/lib/wallet-kinds/k7702";

/// The adapter for `account`, given what its owner can do.
///
///  · `eoa` → the plain wallet, unless it is a provider wallet that can batch
///    atomically: then design A's one-click setup (P1), whose first
///    `wallet_sendCalls` upgrades it to 7702 at the same address.
///  · `7702` → design A (a provider wallet already upgraded, or the Verex wallet).
///  · `safe` → design B. `4337` → design C.
export function adapterFor(account: TradingAccount, caps: KindCapabilities): KindAdapter {
  switch (account.kind) {
    case "safe":
      return safeAdapter(caps);
    case "4337":
      return aa4337Adapter(caps);
    case "7702":
      return k7702Adapter(caps);
    case "eoa":
    default: {
      const batches = caps.atomic === "ready" || caps.atomic === "supported";
      return caps.owner === "provider" && batches ? k7702Adapter(caps) : eoaAdapter;
    }
  }
}

/// The signing context for `owner` acting for `tradingAccount`: `readySigner`
/// (the provider wallet put on Verex's chain and its account re-checked, or
/// the Verex wallet's key over `http(config.rpcUrl)`), with the active config.
export async function kindContext(args: {
  owner: WalletOwner;
  provider: Eip1193Provider | null;
  tradingAccount: TradingAccount;
}): Promise<KindContext> {
  const { owner, provider, tradingAccount } = args;
  let signerOwner: SignerOwner;
  if (owner.kind === "provider") {
    if (!provider) throw new WalletStepError("wallet.notReady");
    signerOwner = { kind: "provider", provider, rdns: owner.rdns, address: owner.address };
  } else {
    signerOwner = { kind: "local", address: owner.address };
  }
  const signer = await readySigner({ owner: signerOwner, tradingAccount });
  return { config: signer.config, tradingAccount: signer.tradingAccount, signer, publicClient: signer.publicClient };
}
