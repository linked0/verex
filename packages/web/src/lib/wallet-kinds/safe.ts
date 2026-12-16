// Design B, the owner's Polymarket-style Safe, signature type 2 (spec dec-02
// §2.4, WP12). The owner — a provider wallet or the Verex wallet — signs;
// the relayer pays every gas fee, so the owner never needs ETH.
//
//  · `needsSetup`: is there code at the Safe? Then its approvals for the
//    active exchange, read at the Safe.
//  · `setup`: the owner signs CreateProxy(0, 0, 0) for VerexSafeFactory and
//    the relayer creates the Safe (`relaySafeCreate`); its setup approves
//    exchanges A and B. An exchange the Safe isn't approved for yet (a
//    redeployed B) gets one approve SafeTx (a MultiSend) through the relayer.
//  · orders: type 2, maker = the Safe, signer = the owner, signed over the
//    active exchange's domain; the API reads the owner off the order.
//  · cancel: the owner's off-chain CancelOrder signature (`address` = owner).
//  · redeem and withdraw: SafeTxs the owner signs and the relayer executes
//    (`relaySafeExec`). A redeem is recorded for the Safe.
//
// Before every CreateProxy or SafeTx signature the owner sees a readable
// summary (lib/safe.ts `describeSafeTx` → `confirmSafeTx`): the typed data a
// wallet shows for a SafeTx is opaque calldata. Order and cancel prompts are
// the exchange's own readable typed data, as for a plain wallet.

import { getAddress, isAddress, type Address, type Hex } from "viem";
import { jusd } from "@verex/sdk";
import { RelayError, relaySafeCreate, relaySafeExec, waitForJob } from "@/lib/api";
import { redeemPreflight, reportRedeem } from "@/lib/external-redeem";
import {
  buildApproveSafeTx,
  buildRedeemSafeTx,
  buildWithdrawSafeTx,
  confirmSafeCreate,
  confirmSafeTx,
  describeSafeTx,
  isSafeDeployed,
  readSafeNonce,
  safeAddress,
  signCreateProxy,
  signSafeTx,
  type SafePurpose,
} from "@/lib/safe";
import { signCancel, signLimitOrder } from "@/lib/wallet-signing";
import { readApprovals } from "@/lib/wallet-kinds/eoa";
import type {
  ApprovalStep,
  KindAdapter,
  KindCapabilities,
  KindConfig,
  KindContext,
  KindReadContext,
  SetupProgress,
  SetupState,
} from "@/lib/wallet-kinds/types";
import type { SafeTx } from "@verex/sdk";

const ZERO = BigInt(0);

const same = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/// The Safe this context trades as; refuses any other kind of account.
function safeOf(ctx: KindReadContext): Address {
  const a = ctx.tradingAccount;
  if (a.kind !== "safe") throw new Error(`the Safe adapter got a ${a.kind} account (${a.address})`);
  return getAddress(a.address);
}

/// Exchange A and B from /config (the approval targets a summary names),
/// plus the active one.
function knownExchanges(c: KindConfig): Address[] {
  const out: Address[] = [];
  for (const x of [c.exchanges?.legacy, c.exchanges?.erc1271, c.exchange]) {
    if (x && isAddress(x, { strict: false }) && !out.some((o) => same(o, x))) out.push(getAddress(x));
  }
  return out;
}

/// Summary → the owner's yes → signature → relayer → the mined tx hash.
/// `onRelayed` fires once the relayer has the job; `onTx` once its tx is out.
async function relayExec(
  ctx: KindContext,
  tx: SafeTx,
  purpose: SafePurpose,
  opts: { slug?: string; markets?: Record<string, string>; onRelayed?: () => void; onTx?: (hash: Hex) => void } = {},
): Promise<Hex> {
  const safe = safeOf(ctx);
  const owner = ctx.tradingAccount.owner;
  const c = ctx.config;
  const summary = describeSafeTx(tx, { safe, owner, jusd: c.jusd, ctf: c.ctf, exchanges: knownExchanges(c), markets: opts.markets });
  await confirmSafeTx(summary, owner);
  const signature = await signSafeTx(ctx.signer, safe, tx);
  const { jobId } = await relaySafeExec({ safe, tx, signature, purpose, ...(opts.slug ? { slug: opts.slug } : {}) });
  opts.onRelayed?.();
  let announced = false;
  const { txHash } = await waitForJob(jobId, {
    onStatus: (job) => {
      const h = job.result?.txHash;
      if (!announced && typeof h === "string") {
        announced = true;
        opts.onTx?.(h as Hex);
      }
    },
  });
  if (!txHash) throw new RelayError("failed", "the relayer confirmed without a transaction hash");
  if (!announced) opts.onTx?.(txHash as Hex);
  return txHash as Hex;
}

/// Create the Safe through the relayer. A create queued twice (a double
/// click, two tabs) fails "already exists" once the first lands; that counts
/// as done.
async function createSafe(ctx: KindContext, onStatus: (s: SetupProgress) => void): Promise<void> {
  const safe = safeOf(ctx);
  const owner = ctx.tradingAccount.owner;
  const c = ctx.config;
  const pc = ctx.publicClient;
  if (!c.safeFactory || !isAddress(c.safeFactory, { strict: false })) {
    throw new Error("Safe trading is off here: /config has no safeFactory");
  }
  const factory = getAddress(c.safeFactory);
  // The Safe the relayer will create must be the one this account trades as.
  const expected = await safeAddress(pc, { exchange: c.exchange, owner, factory });
  if (!expected || !same(expected, safe)) {
    throw new Error(`the factory would create ${expected ?? "no Safe"} for ${owner}, not ${safe}`);
  }
  await confirmSafeCreate({ safe, owner, exchanges: knownExchanges(c) });
  const signature = await signCreateProxy(ctx.signer, factory);
  onStatus({ phase: "pending" });
  try {
    const { jobId } = await relaySafeCreate({ owner, signature });
    await waitForJob(jobId);
  } catch (e) {
    if (!(await isSafeDeployed(pc, safe))) throw e;
  }
  if (!(await isSafeDeployed(pc, safe))) throw new RelayError("failed", `the relayer finished, but ${safe} has no code`);
}

export function safeAdapter(_caps: KindCapabilities): KindAdapter {
  return {
    kind: "safe",
    signatureType: 2,
    gasless: true,

    async needsSetup(ctx): Promise<SetupState> {
      const safe = safeOf(ctx);
      if (!(await isSafeDeployed(ctx.publicClient, safe))) {
        return { deployed: false, allowance: ZERO, ctfApproved: false, noGas: false };
      }
      const { allowance, ctfApproved } = await readApprovals(ctx);
      return { deployed: true, allowance, ctfApproved, noGas: false };
    },

    async setup(ctx, onStatus, request) {
      const safe = safeOf(ctx);
      const c = ctx.config;
      if (!(await isSafeDeployed(ctx.publicClient, safe))) await createSafe(ctx, onStatus);

      // The Safe's setup approved A and B; only an exchange added since needs more.
      const { allowance, ctfApproved } = await readApprovals(ctx);
      const want = request?.jusdAmountE6 && request.jusdAmountE6 > ZERO ? request.jusdAmountE6 : BigInt(1);
      const steps: ApprovalStep[] = [];
      if (allowance < want) steps.push("jusd");
      if (!ctfApproved) steps.push("ctf");
      if (steps.length === 0) return;
      const nonce = await readSafeNonce(ctx.publicClient, safe);
      const tx = buildApproveSafeTx({ jusd: c.jusd, ctf: c.ctf, exchange: c.exchange, nonce, steps });
      await relayExec(ctx, tx, "approve", { onRelayed: () => onStatus({ phase: "pending" }) });
    },

    async signOrder(ctx, unsigned) {
      const safe = safeOf(ctx);
      const owner = ctx.tradingAccount.owner;
      if (!same(unsigned.maker, safe) || !same(unsigned.signer, owner) || Number(unsigned.signatureType) !== 2) {
        throw new Error(`a Safe order needs maker ${safe}, signer ${owner} and signature type 2`);
      }
      // No `owner` in the body: for type 2 the API reads it off the order (signer).
      return { order: await signLimitOrder(ctx.signer, unsigned) };
    },

    async signCancel(ctx, order) {
      safeOf(ctx);
      // Signed by the owner over the order's own exchange; `address` is the owner.
      const { signature, deadline, address } = await signCancel(ctx.signer, order.id, { exchange: order.exchange });
      return { address, signature, deadline };
    },

    async redeem(ctx, req) {
      const safe = safeOf(ctx);
      const c = ctx.config;
      // Something to redeem at the Safe, and the payout already on-chain.
      const market = await redeemPreflight(ctx, req.slug);
      const nonce = await readSafeNonce(ctx.publicClient, safe);
      const tx = buildRedeemSafeTx({ ctf: c.ctf, jusd: c.jusd, conditionId: market.conditionId, nonce });
      const txHash = await relayExec(ctx, tx, "redeem", {
        slug: req.slug,
        markets: { [market.conditionId.toLowerCase()]: req.slug },
        onTx: req.onSent,
      });
      // The relayer already recorded it for the Safe; reporting again is
      // idempotent on txHash and returns the amount paid.
      return reportRedeem({ slug: req.slug, address: safe, txHash });
    },

    async withdraw(ctx, amountE6) {
      const safe = safeOf(ctx);
      const c = ctx.config;
      if (amountE6 <= ZERO) throw new Error("withdraw amount must be positive");
      const balance = await jusd.getBalance(ctx.publicClient, c.jusd, safe);
      if (amountE6 > balance) throw new Error(`the Safe holds ${balance} jUSD (E6), less than ${amountE6}`);
      const nonce = await readSafeNonce(ctx.publicClient, safe);
      const tx = buildWithdrawSafeTx({ jusd: c.jusd, owner: ctx.tradingAccount.owner, amountE6, nonce });
      return { txHash: await relayExec(ctx, tx, "withdraw") };
    },
  };
}
