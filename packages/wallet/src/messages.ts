// The messages this package can raise, by key. It holds no screen text: the app
// that shows a message owns the words, in its own languages. `Translate` takes
// only these keys, so an app's own translator (which knows more keys) fits, and
// one that is missing a key here doesn't compile.

export const MESSAGE_KEYS = [
  "aa.bundlerDown",
  "aa.exchangeNotActive",
  "aa.notDeployed",
  "aa.notServed",
  "approve.button",
  "nav.tradeFromSafe",
  "nav.verexWalletShort",
  "redeem.noMarket",
  "redeem.notSettled",
  "redeem.notThrough",
  "redeem.nothing",
  "relay.budgetExhausted",
  "relay.disabled",
  "relay.failed",
  "relay.rateLimited",
  "relay.rejected",
  "relay.timeout",
  "safe.summary.approve",
  "safe.summary.cancel",
  "safe.summary.redeem",
  "safe.summary.withdraw",
  "setup.aaEnable",
  "setup.gasless",
  "setup.oneClick",
  "setup.safeCreate",
  "wallet.accountGone",
  "wallet.addChainRejected",
  "wallet.badge4337",
  "wallet.badge7702",
  "wallet.badgeSafe",
  "wallet.chainNotAdded",
  "wallet.localKeyMissing",
  "wallet.noAccount",
  "wallet.noChain",
  "wallet.noRpc",
  "wallet.notReady",
  "wallet.owner",
  "wallet.rejected",
  "wallet.rpcWrongChain",
  "wallet.switchRejected",
  "wallet.tradingAccount",
  "wallet.unknownDelegate",
  "wallet.wrongChain",
] as const;

export type MessageKey = (typeof MESSAGE_KEYS)[number];
export type Translate = (key: MessageKey, vars?: Record<string, string | number>) => string;

let pageTranslate: Translate | null = null;

/// The app's translator for the language the page is in, for prompts raised
/// outside its components (the Safe summary before a signature).
export function setPageTranslator(t: Translate | null): void {
  pageTranslate = t;
}

/// Without one the prompt would show bare keys, and nobody should sign under
/// text they can't read: throw instead.
export function pageTranslator(): Translate {
  if (!pageTranslate) throw new Error("@verex/wallet: call setPageTranslator() before asking for a signature");
  return pageTranslate;
}
