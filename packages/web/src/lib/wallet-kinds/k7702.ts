// Design A, 7702 at the same address (spec dec-02 §2.3, WP11). The pieces
// live in lib/smart-account-7702.ts; this file picks them per owner:
//
//  · provider owner (MetaMask, Jayverse Wallet) that can batch atomically
//    (`probeAtomic` → ready / supported): setup is ONE `wallet_sendCalls`
//    (P1), which also upgrades a plain account to the DeleGator; a wallet
//    that then refuses to batch falls back to today's two transactions;
//  · provider owner that can't batch (or wasn't probed): exactly the plain
//    wallet (eoa.ts), only labelled 7702;
//  · in both provider cases **signOrder, signCancel and redeem are eoa.ts's
//    own functions**, byte for byte: the panel keeps using the eoa adapter
//    for a plain account until refreshAccount sees the 7702 code, so both
//    must sign and send the same thing;
//  · the Verex wallet (local owner, 0 ETH): setup and redeem go through the
//    relayer (P2). The key signs the 7702 authorization and Verex's pinned
//    delegation templates only; the signed redeem delegation is kept in this
//    browser under `verex-local-delegations:<U>:<exchange>`. Orders and
//    cancels are type 0, signed by the key — again eoa.ts's functions.

import { getAddress, type Address, type Hex, type LocalAccount } from "viem";
import { buildTemplate, type DelegationTemplateKind, type SignedDelegation } from "@verex/sdk";
import { RelayError, relay7702Redeem, relay7702Setup, waitForJob } from "@/lib/api";
import { redeemPreflight, reportRedeem } from "@/lib/external-redeem";
import {
  approvalCalls,
  atomicCapability,
  authorizationToWire,
  ensureRedeemDelegation,
  isAtomicUnsupportedError,
  pinnedTemplateParams,
  readDelegation,
  setupViaSendCalls,
  signPinnedDelegation,
  signUpgradeAuthorization,
} from "@/lib/smart-account-7702";
import { smartWalletConfig } from "@/lib/trading-account";
import { eoaAdapter, readApprovals } from "@/lib/wallet-kinds/eoa";
import type {
  AtomicStatus,
  KindAdapter,
  KindCapabilities,
  KindContext,
  RedeemResult,
  SetupState,
} from "@/lib/wallet-kinds/types";
import { WalletStepError, type Eip1193Provider } from "@/lib/wallets";

const RELAY_TIMEOUT_MS = 120_000;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/// A provider wallet or the Verex wallet acting as itself: the trading
/// account must be the owner's own address.
function assertSelf(ctx: KindContext) {
  const a = ctx.tradingAccount;
  if (a.address.toLowerCase() !== a.owner.toLowerCase()) {
    throw new Error(`a 7702 account (${a.address}) trades as its owner, not ${a.owner}`);
  }
}

// ── Provider wallets ────────────────────────────────────────────────────────

/// Can't batch (or not probed): the plain wallet, labelled 7702.
const providerPlainAdapter: KindAdapter = { ...eoaAdapter, kind: "7702" };

/// Can batch: one atomic `wallet_sendCalls` for the setup (P1); everything
/// else is the plain wallet's.
const providerBatchAdapter: KindAdapter = {
  ...eoaAdapter,
  kind: "7702",

  async setup(ctx, onStatus, request) {
    assertSelf(ctx);
    const calls = approvalCalls(ctx.config, request?.steps ?? ["jusd", "ctf"]);
    if (calls.length === 0) return;
    onStatus({ phase: "step", step: 1, total: 1 });
    try {
      await setupViaSendCalls({
        walletClient: ctx.signer.walletClient,
        calls,
        onPending: () => onStatus({ phase: "pending" }),
      });
    } catch (e) {
      // The wallet said it could batch, then wouldn't: today's two transactions.
      if (!isAtomicUnsupportedError(e)) throw e;
      await eoaAdapter.setup(ctx, onStatus, request);
    }
  },
};

// ── The Verex wallet (local key, relayer) ───────────────────────────────────

/// The Verex wallet's key, which must be the trading account itself.
function localSigner(ctx: KindContext): { account: LocalAccount; user: Address } {
  assertSelf(ctx);
  const account = ctx.signer.walletClient.account;
  if (!account || account.type !== "local" || account.address.toLowerCase() !== ctx.tradingAccount.owner.toLowerCase()) {
    throw new WalletStepError("wallet.localKeyMissing");
  }
  return { account, user: getAddress(ctx.tradingAccount.owner) };
}

const SETUP_KINDS: readonly DelegationTemplateKind[] = ["jusdApprove", "ctfApprove"];

const localAdapter: KindAdapter = {
  kind: "7702",
  signatureType: 0,
  gasless: true,

  /// `deployed` is the DeleGator designator at the key's address; the
  /// approvals are read for the active exchange (a flip to B needs a new
  /// setup, which then goes without an authorization).
  async needsSetup(ctx): Promise<SetupState> {
    const expected = smartWalletConfig(ctx.config).delegator;
    const [{ allowance, ctfApproved }, state] = await Promise.all([
      readApprovals(ctx),
      readDelegation(ctx.publicClient, ctx.tradingAccount.address, expected),
    ]);
    return { deployed: state.upgraded, allowance, ctfApproved, noGas: false };
  },

  /// P2: the key signs the authorization (only while the account has no
  /// code) and the two approval templates, keeps a signed redeem template for
  /// later, and the relayer sends one type-4 transaction. Both approvals are
  /// always sent: the API takes exactly [jusdApprove, ctfApprove].
  async setup(ctx, onStatus) {
    const { account, user } = localSigner(ctx);
    const chainId = ctx.config.chainId;
    const smart = smartWalletConfig(ctx.config);
    if (!smart.relayer) throw new RelayError("disabled", "the API offers no relayer");
    const state = await readDelegation(ctx.publicClient, user, smart.delegator);
    if (state.foreign) throw new WalletStepError("wallet.unknownDelegate", { delegate: state.delegate ?? "contract code" });
    const params = pinnedTemplateParams(ctx.config, user);

    const authorization = state.upgraded
      ? null
      : await signUpgradeAuthorization({ account, publicClient: ctx.publicClient, chainId, delegator: smart.delegator });
    const delegations: SignedDelegation[] = [];
    for (const kind of SETUP_KINDS) {
      delegations.push(await signPinnedDelegation({ account, delegation: buildTemplate(kind, params), kind, params, chainId }));
    }
    await ensureRedeemDelegation({ account, params, chainId });

    onStatus({ phase: "pending" });
    const { jobId } = await relay7702Setup({
      user,
      ...(authorization ? { authorization: authorizationToWire(authorization) } : {}),
      delegations,
    });
    await waitForJob(jobId, { timeoutMs: RELAY_TIMEOUT_MS });
  },

  signOrder: eoaAdapter.signOrder,
  signCancel: eoaAdapter.signCancel,

  /// The relayer redeems through the stored redeem delegation; the API
  /// records the history row itself once the receipt is in.
  async redeem(ctx, req): Promise<RedeemResult> {
    const { account, user } = localSigner(ctx);
    await redeemPreflight(ctx, req.slug);
    const params = pinnedTemplateParams(ctx.config, user);
    const delegation = await ensureRedeemDelegation({ account, params, chainId: ctx.config.chainId });
    const { jobId } = await relay7702Redeem({ user, delegation, slug: req.slug });

    let announced = false;
    const announce = (hash: unknown) => {
      if (announced || typeof hash !== "string" || !TX_HASH_RE.test(hash)) return;
      announced = true;
      req.onSent?.(hash as Hex);
    };
    const { txHash, result } = await waitForJob(jobId, {
      timeoutMs: RELAY_TIMEOUT_MS,
      onStatus: (job) => announce(job.result?.txHash),
    });
    if (!txHash || !TX_HASH_RE.test(txHash)) throw new RelayError("failed", "the relayer finished without a transaction");
    announce(txHash);
    const jusdReceived = result?.jusdReceived;
    const recorded = result?.recorded;
    if (typeof jusdReceived === "number" && typeof recorded === "boolean") {
      return { txHash: txHash as Hex, jusdReceived, recorded };
    }
    // An API that didn't record it: report it the way a provider wallet does (idempotent).
    return reportRedeem({ slug: req.slug, address: user, txHash: txHash as Hex });
  },
};

// ── Exports (lib/wallet-kinds/index.ts) ─────────────────────────────────────

export function k7702Adapter(caps: KindCapabilities): KindAdapter {
  if (caps.owner === "local") return localAdapter;
  return caps.atomic === "ready" || caps.atomic === "supported" ? providerBatchAdapter : providerPlainAdapter;
}

/// The provider wallet's EIP-5792 atomic status for `owner` on `chainId`, for
/// `adapterFor` (no popup; -32601, 4100, 4200 and 5760 mean "unsupported").
/// Called on every approval check, so answers are cached for a few seconds.
export function probeAtomic(provider: Eip1193Provider, owner: Address, chainId: number): Promise<AtomicStatus | undefined> {
  return atomicCapability(provider, owner, chainId);
}
