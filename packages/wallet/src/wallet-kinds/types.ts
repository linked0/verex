// The kind adapters (spec dec-02 §2.6, WP10b): one object per trading-account
// kind that knows how that kind sets up, signs an order, signs a cancel and
// redeems. The trade panel, open orders and the portfolio call the adapter
// and never branch on the kind themselves.
//
//   kind   │ module      │ type │ gasless │ owner
//   eoa    │ eoa.ts      │ 0    │ no      │ a provider wallet trading as itself (today's flow)
//   7702   │ k7702.ts    │ 0    │ local   │ a wallet upgraded to Verex's 7702 delegator, or the Verex wallet (WP11)
//   safe   │ safe.ts     │ 2    │ yes     │ the owner's Polymarket-style Safe (WP12)
//   4337   │ aa4337.ts   │ 3    │ yes     │ the owner's HybridDeleGator account on exchange B (WP13)
//
// This file holds the shared types and the small pure helpers. It imports
// nothing heavy (no @verex/sdk at runtime), so a page can use the helpers
// without pulling the signing code into its bundle.

import { getAddress, parseUnits, type Address, type Hex, type PublicClient } from "viem";
import type { Order } from "@verex/sdk";
import { RelayError, relayErrorKey, type ApiConfig } from "../api.js";
import type { MessageKey, Translate } from "../messages.js";
import type { OrderSignatureType, TradingAccount, TradingKind, WalletOwner } from "../trading-account.js";
import type { ReadySigner } from "../wallet-signing.js";
import { walletErrorText, type Eip1193Provider } from "../wallets.js";

/// `/config` with the three contracts an adapter needs known to be set,
/// checksummed (the same shape as `ReadySigner["config"]`).
export type KindConfig = ReadySigner["config"];

/// What reading an account's set-up state needs. No signer: a read never
/// opens a wallet prompt. `publicClient` reads Verex's chain — the provider
/// wallet's own RPC (so the reads describe the chain it will send to), or
/// `http(config.rpcUrl)` for the Verex wallet.
export type KindReadContext = {
  config: KindConfig;
  tradingAccount: TradingAccount;
  publicClient: PublicClient;
};

/// The context every signing step gets (spec §2.6:
/// `{config, tradingAccount, signer: ReadySigner, publicClient}`).
export type KindContext = KindReadContext & { signer: ReadySigner };

/// `wallet_getCapabilities(owner, [chainId]).atomic.status` (EIP-5792).
export type AtomicStatus = "ready" | "supported" | "unsupported";

/// What the owner can do, as `adapterFor` needs it. `owner`: a provider
/// wallet sends its own transactions; the Verex wallet's key has no ETH and
/// goes through the relayer. `atomic`: the provider's batching capability,
/// when it was probed (absent = not probed, which means "no batching").
export type KindCapabilities = {
  owner: WalletOwner["kind"];
  atomic?: AtomicStatus;
};

/// An account's set-up state, as `needsSetup` reads it.
export type SetupState = {
  /// The account exists and is wired the way its kind needs before any
  /// approval counts: the 7702 designator is in place, the Safe or 4337
  /// account has code. Always true for a plain wallet. False means the
  /// panel offers the kind's setup and Sign stays blocked.
  deployed: boolean;
  /// jUSD allowance(trading account → active exchange), E6.
  allowance: bigint;
  /// CTF isApprovedForAll(trading account, active exchange).
  ctfApproved: boolean;
  /// The address that pays the setup's gas holds 0 ETH. Always false for a
  /// gasless kind.
  noGas: boolean;
};

export type ApprovalStep = "jusd" | "ctf";

/// What the panel asks `setup` for. The plain wallet sends exactly these
/// steps in this order; a kind with a one-shot setup may ignore it.
export type SetupRequest = {
  /// The approvals still missing, the one that unblocks the traded side first.
  steps: ApprovalStep[];
  /// The jUSD allowance to grant.
  jusdAmountE6: bigint;
};

/// Progress for the panel's button: `step` while the owner confirms
/// transaction `step` of `total` (approve.busy); `pending` while a relayed or
/// batched setup is on its way (setup.pending).
export type SetupProgress = { phase: "step"; step: number; total: number } | { phase: "pending" };

/// A signed order, ready for POST /orders. `owner` goes in the body only
/// when the kind needs it (type 3, where maker = signer = the account).
export type SignedOrderBody = { order: Order; owner?: Address };

/// The order a cancel is for: its id and the exchange it was signed for
/// (`OpenOrder.exchange`; absent on an API from before WP9a = the active one).
export type CancelTarget = { id: string; exchange?: string | null };

/// The body of DELETE /orders/:id: `address` is always the owner (§2.6).
export type CancelSignature = { address: Address; signature: Hex; deadline: string };

export type RedeemRequest = {
  slug: string;
  /// Called once the redeem is on its way (the wallet sent it, or the relayer
  /// took it): the page switches from "confirm" to "redeeming".
  onSent?: (hash: Hex) => void;
};

/// `txHash` is the transaction that actually mined; `recorded` says whether
/// Verex wrote the history row (it verifies the receipt first).
export type RedeemResult = { txHash: Hex; jusdReceived: number; recorded: boolean };

export interface KindAdapter {
  kind: TradingKind;
  signatureType: OrderSignatureType;
  /// The owner never pays gas (relayer, paymaster): the panel hides "no ETH".
  gasless: boolean;
  /// Read the account's set-up state for the active exchange.
  needsSetup(ctx: KindReadContext): Promise<SetupState>;
  /// Make the account ready to trade: approvals, upgrade, creation.
  setup(ctx: KindContext, onStatus: (s: SetupProgress) => void, request?: SetupRequest): Promise<void>;
  /// Sign `unsigned` (built by `buildLimitOrderFor`: parties and nonce from
  /// the trading account) as the owner.
  signOrder(ctx: KindContext, unsigned: Order): Promise<SignedOrderBody>;
  /// The owner's signed cancel, over the domain of the order's own exchange.
  signCancel(ctx: KindContext, order: CancelTarget): Promise<CancelSignature>;
  /// Redeem the account's position in a resolved market, and report it.
  redeem(ctx: KindContext, market: RedeemRequest): Promise<RedeemResult>;
  /// Send jUSD from the account back to its owner (Safe, 4337).
  withdraw?(ctx: KindContext, amountE6: bigint): Promise<{ txHash: Hex | null }>;
}

/// The allowance the plain wallet's approve step grants by default — the
/// same figure the API approves for a demo wallet (book.ts ensureFunds).
export const APPROVE_JUSD_E6 = parseUnits("1000000000", 6);

/// An adapter (or one path of it) that a later work package fills in.
export class KindNotImplementedError extends Error {
  constructor(public readonly what: string) {
    super(`${what} is not implemented yet`);
    this.name = "KindNotImplementedError";
  }
}

/// An adapter whose every step rejects with KindNotImplementedError.
export function notImplementedAdapter(
  kind: TradingKind,
  signatureType: OrderSignatureType,
  gasless: boolean,
  what: string,
): KindAdapter {
  const fail = async (): Promise<never> => {
    throw new KindNotImplementedError(what);
  };
  return { kind, signatureType, gasless, needsSetup: fail, setup: fail, signOrder: fail, signCancel: fail, redeem: fail };
}

// ── Pure helpers ────────────────────────────────────────────────────────────

export function capabilitiesFor(owner: WalletOwner, atomic?: AtomicStatus): KindCapabilities {
  return atomic ? { owner: owner.kind, atomic } : { owner: owner.kind };
}

/// True when this owner can sign right now: the Verex wallet always (its key
/// is read at signing), a provider wallet once its provider is confirmed.
export const canSignFor = (owner: WalletOwner | null, provider: Eip1193Provider | null): boolean =>
  owner?.kind === "local" || (owner?.kind === "provider" && provider !== null);

/// A trading account as a string, for memo and effect keys: WalletProvider
/// builds a fresh account object on some renders, and a dependency on the
/// object itself would re-run a read on every one of them.
export const accountKey = (a: TradingAccount | null | undefined): string =>
  a ? [a.kind, a.address, a.owner, a.deployed, a.delegate ?? ""].join("|") : "";

/// `/config` as an adapter needs it, or null while the chain or one of the
/// three contracts is missing (the panel then says `wallet.noChain`).
/// Throws on a malformed address, like the reads it replaces.
export function kindConfig(config: ApiConfig): KindConfig | null {
  if (!config.chainId || !config.exchange || !config.ctf || !config.jusd) return null;
  return {
    ...config,
    exchange: getAddress(config.exchange),
    ctf: getAddress(config.ctf),
    jusd: getAddress(config.jusd),
  };
}

/// The setup button's label. A plain wallet keeps today's "Approve for
/// trading"; a provider wallet that can batch gets "Approve in one step";
/// gasless kinds say what their setup does.
export function setupButtonKey(
  adapter: Pick<KindAdapter, "kind" | "gasless">,
  caps: KindCapabilities,
  state: Pick<SetupState, "deployed">,
): MessageKey {
  if (adapter.gasless) {
    if (!state.deployed && adapter.kind === "safe") return "setup.safeCreate";
    if (!state.deployed && adapter.kind === "4337") return "setup.aaEnable";
    return "setup.gasless";
  }
  if (caps.atomic === "ready" || caps.atomic === "supported") return "setup.oneClick";
  return "approve.button";
}

/// The kind's short label for the portfolio's balance card. Null for a plain
/// wallet, whose card keeps today's "Wallet balance" alone.
export function kindLabelKey(account: TradingAccount | null | undefined): MessageKey | null {
  switch (account?.kind) {
    case "7702":
      // Not upgraded yet: only the Verex wallet is a 7702 account before its setup.
      return account.deployed ? "wallet.badge7702" : "nav.verexWalletShort";
    case "safe":
      return "wallet.badgeSafe";
    case "4337":
      return "wallet.badge4337";
    default:
      return null;
  }
}

/// One line for the UI: a relayer refusal in its own words (429, 503, …),
/// everything else as `walletErrorText` says it.
export function actionErrorText(e: unknown, t: Translate): string {
  if (e instanceof RelayError) return t(relayErrorKey(e.kind), { reason: e.message });
  return walletErrorText(e, t);
}
