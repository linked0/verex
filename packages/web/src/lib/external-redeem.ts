// Redeem from your own wallet (jay, 2026-12-02: "add redeem button"). Phase 2 of the MetaMask brief: a demo wallet's
// redeem is sent by the API, which holds its key; an external wallet (MetaMask, Jayverse Wallet) sends its own
// `redeemPositions` and then reports the transaction, which the API verifies before recording (POST /redeem with
// address + txHash → recordExternalRedeem: market resolved, receipt succeeded, a PayoutRedemption by this address for
// this market's condition). The API route existed since V-D; only this half was missing.
//
// indexSets [1, 2] burns both sides in one call: a winning side pays $1 a token, a losing side 0, and an UMA
// "Unresolvable" split pays 50¢ on each side. The API records one REDEEM row for a winner, one per side for a split.
//
// Sent here rather than through the sdk's `ct.redeemPositions`, which waits on the original hash and drops the
// receipt (review, 2026-12-02): a transaction the user cancels or speeds up in the wallet, or one that reverts, has to
// be told apart from one that paid out, and the hash to report is the one that actually mined.
//
// Smart wallets (spec dec-02 WP10b): this is the redeem of the kinds whose trading account sends its own transaction
// (`eoa`, and a provider wallet upgraded to 7702), reached through `adapter.redeem` (lib/wallet-kinds). Every redeem
// is reported with `address = tradingAccount.address`. The pieces are exported for the kinds that wrap the same call
// in something else (a SafeTx, a UserOp, a delegation): `redeemPreflight`, `redeemPositionsCall`, `reportRedeem`.
import { encodeFunctionData, parseAbi, type Address, type Hex } from "viem";
import { getMarketRedeemInfo, postExternalRedeem } from "@/lib/api";
import type { KindConfig, KindContext, KindReadContext, RedeemRequest, RedeemResult } from "@/lib/wallet-kinds/types";
import { WalletStepError } from "@/lib/wallets";

export const CTF_REDEEM_ABI = parseAbi([
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
  "function payoutDenominator(bytes32 conditionId) view returns (uint256)",
  "function balanceOf(address owner, uint256 id) view returns (uint256)",
]);
const ZERO_PARENT: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";
/// Retry waits for the report: the API reads the receipt from its own node, which can be a block behind the wallet's.
const REPORT_WAITS_MS = [0, 1_500, 3_000, 6_000, 12_000];

export type ExternalRedeemResult = RedeemResult;

export type RedeemMarket = { conditionId: Hex; yesTokenId: bigint; noTokenId: bigint };

/// What every redeem checks before anything is signed: the market's condition from Verex, the payout already on-chain,
/// and something left to redeem at the trading account.
export async function redeemPreflight(ctx: KindReadContext, slug: string): Promise<RedeemMarket> {
  const market = await getMarketRedeemInfo(slug);
  if (!market) throw new WalletStepError("redeem.noMarket");
  const pc = ctx.publicClient;
  const ctf = ctx.config.ctf;
  const holder = ctx.tradingAccount.address;

  // The market can be RESOLVED in Verex a moment before reportPayouts lands on-chain; redeeming then reverts with a
  // message the page would cut off. Say what is happening instead.
  const denominator = await pc.readContract({ address: ctf, abi: CTF_REDEEM_ABI, functionName: "payoutDenominator", args: [market.conditionId] });
  if (denominator === BigInt(0)) throw new WalletStepError("redeem.notSettled");
  // Nothing left (already redeemed, or a stale page): a redeem would still send, pay 0 and be recorded as a $0 REDEEM.
  const [yes, no] = await Promise.all(
    [market.yesTokenId, market.noTokenId].map((id) =>
      pc.readContract({ address: ctf, abi: CTF_REDEEM_ABI, functionName: "balanceOf", args: [holder, id] }),
    ),
  );
  if (yes === BigInt(0) && no === BigInt(0)) throw new WalletStepError("redeem.nothing");
  return market;
}

/// The CTF call a redeem makes: `redeemPositions(jUSD, 0, conditionId, [1, 2])`, from whichever address holds the
/// tokens. No 1n literals: the web targets < ES2020.
export function redeemPositionsCall(config: Pick<KindConfig, "ctf" | "jusd">, conditionId: Hex): { to: Address; value: bigint; data: Hex } {
  return {
    to: config.ctf,
    value: BigInt(0),
    data: encodeFunctionData({
      abi: CTF_REDEEM_ABI,
      functionName: "redeemPositions",
      args: [config.jusd, ZERO_PARENT, conditionId, [BigInt(1), BigInt(2)]],
    }),
  };
}

/// Report a redeem that mined, so Verex records it for `address` (the trading account that held the tokens).
///
/// The tokens are burned and the jUSD paid at this point; reporting only adds the history row. It is idempotent on
/// txHash, so retrying is safe. A 4xx is a verdict (not this market, not this redeemer) and is not retried.
export async function reportRedeem(args: { slug: string; address: Address; txHash: Hex }): Promise<RedeemResult> {
  for (const wait of REPORT_WAITS_MS) {
    if (wait) await new Promise((res) => setTimeout(res, wait));
    try {
      const r = await postExternalRedeem({ slug: args.slug, address: args.address, txHash: args.txHash });
      return { txHash: args.txHash, jusdReceived: r.jusdReceived, recorded: r.recorded || r.jusdReceived > 0 };
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status !== undefined && status >= 400 && status < 500) break;
    }
  }
  return { txHash: args.txHash, jusdReceived: 0, recorded: false };
}

/// The trading account sends `redeemPositions` itself, from the owner's wallet: a plain wallet, or a provider wallet
/// upgraded to 7702 (the same address). A Safe or 4337 account can't — its owner's wallet isn't the token holder —
/// and is refused before anything is read.
export async function redeemAsSender(ctx: KindContext, req: RedeemRequest): Promise<RedeemResult> {
  const s = ctx.signer;
  const sender = s.walletClient.account;
  const holder = ctx.tradingAccount.address;
  if (!sender || sender.address.toLowerCase() !== holder.toLowerCase()) {
    throw new Error(`the ${ctx.tradingAccount.kind} account ${holder} can't send its own redeem from ${sender?.address ?? "no wallet"}`);
  }
  const market = await redeemPreflight(ctx, req.slug);
  const pc = ctx.publicClient;

  // Simulate first, so a revert surfaces before the wallet prompt.
  const { request } = await pc.simulateContract({
    address: s.config.ctf,
    abi: CTF_REDEEM_ABI,
    functionName: "redeemPositions",
    args: [s.config.jusd, ZERO_PARENT, market.conditionId, [BigInt(1), BigInt(2)]],
    account: sender,
  });
  const sent = await s.walletClient.writeContract(request);
  req.onSent?.(sent);
  // Only `repriced` is still this redeem (the same call, sped up). `cancelled` and `replaced` both mean another
  // transaction took its nonce: its receipt can be a success that paid nothing here (review of PR #30, 2026-12-02).
  let displaced = false;
  const receipt = await pc.waitForTransactionReceipt({
    hash: sent,
    onReplaced: (r) => {
      if (r.reason !== "repriced") displaced = true;
    },
  });
  if (displaced || receipt.status !== "success") throw new WalletStepError("redeem.notThrough");
  // The replacement's hash, after a speed-up.
  return reportRedeem({ slug: req.slug, address: holder, txHash: receipt.transactionHash });
}
