// Redeem from your own wallet (jay, 2026-12-02: "add redeem button"). Phase 2 of the MetaMask brief: a demo wallet's
// redeem is sent by the API, which holds its key; an external wallet (MetaMask, Jayverse Wallet) sends its own
// `redeemPositions` and then reports the transaction, which the API verifies before recording (POST /redeem with
// address + txHash → recordExternalRedeem: market resolved, receipt succeeded, a PayoutRedemption by this address for
// this market's condition). The API route existed since V-D; only this half was missing.
//
// indexSets [1, 2] burns both sides in one call: a winning side pays $1 a token, a losing side 0, and an UMA
// "Unresolvable" split pays 50¢ on each side. The API records one REDEEM row with the event's payout.
//
// Sent here rather than through the sdk's `ct.redeemPositions`, which waits on the original hash and drops the
// receipt (review, 2026-12-02): a transaction the user cancels or speeds up in the wallet, or one that reverts, has to
// be told apart from one that paid out, and the hash to report is the one that actually mined.
import { parseAbi, type Address, type Hex } from "viem";
import { getMarketRedeemInfo, postExternalRedeem } from "@/lib/api";
import { readySigner } from "@/lib/wallet-signing";
import { WalletStepError, type Eip1193Provider } from "@/lib/wallets";

const CTF_ABI = parseAbi([
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
  "function payoutDenominator(bytes32 conditionId) view returns (uint256)",
  "function balanceOf(address owner, uint256 id) view returns (uint256)",
]);
const ZERO_PARENT: Hex = "0x0000000000000000000000000000000000000000000000000000000000000000";
/// Retry waits for the report: the API reads the receipt from its own node, which can be a block behind the wallet's.
const REPORT_WAITS_MS = [0, 1_500, 3_000, 6_000, 12_000];

export type ExternalRedeemResult = { txHash: Hex; jusdReceived: number; recorded: boolean };

export async function redeemFromWallet(args: {
  provider: Eip1193Provider;
  rdns: string;
  address: Address;
  slug: string;
  /// Called once the wallet has sent the transaction — the page switches from "confirm in your wallet" to "redeeming".
  onSent?: (hash: Hex) => void;
}): Promise<ExternalRedeemResult> {
  const market = await getMarketRedeemInfo(args.slug);
  if (!market) throw new WalletStepError("redeem.noMarket");
  // Chain switch, account re-check (the Jayverse extension never emits accountsChanged) and clients, as for signing.
  const s = await readySigner({ provider: args.provider, rdns: args.rdns, address: args.address });
  const pc = s.publicClient;

  // The market can be RESOLVED in Verex a moment before reportPayouts lands on-chain; redeeming then reverts with a
  // message the page would cut off. Say what is happening instead.
  const denominator = await pc.readContract({ address: s.config.ctf, abi: CTF_ABI, functionName: "payoutDenominator", args: [market.conditionId] });
  if (denominator === BigInt(0)) throw new WalletStepError("redeem.notSettled");
  // Nothing left (already redeemed, or a stale page): a redeem would still send, pay 0 and be recorded as a $0 REDEEM.
  const [yes, no] = await Promise.all(
    [market.yesTokenId, market.noTokenId].map((id) =>
      pc.readContract({ address: s.config.ctf, abi: CTF_ABI, functionName: "balanceOf", args: [args.address, id] }),
    ),
  );
  if (yes === BigInt(0) && no === BigInt(0)) throw new WalletStepError("redeem.nothing");

  // Simulate first, so a revert surfaces before the wallet prompt. No 1n literals: the web targets < ES2020.
  const { request } = await pc.simulateContract({
    address: s.config.ctf,
    abi: CTF_ABI,
    functionName: "redeemPositions",
    args: [s.config.jusd, ZERO_PARENT, market.conditionId, [BigInt(1), BigInt(2)]],
    account: args.address,
  });
  const sent = await s.walletClient.writeContract(request);
  args.onSent?.(sent);
  let cancelled = false;
  const receipt = await pc.waitForTransactionReceipt({
    hash: sent,
    onReplaced: (r) => {
      if (r.reason === "cancelled") cancelled = true;
    },
  });
  if (cancelled || receipt.status !== "success") throw new WalletStepError("redeem.notThrough");
  const txHash = receipt.transactionHash; // the replacement's, after a speed-up

  // The tokens are burned and the jUSD paid at this point; reporting only adds the history row. It is idempotent on
  // txHash, so retrying is safe. A 4xx is a verdict (not this market, not this redeemer) and is not retried.
  for (const wait of REPORT_WAITS_MS) {
    if (wait) await new Promise((res) => setTimeout(res, wait));
    try {
      const r = await postExternalRedeem({ slug: args.slug, address: args.address, txHash });
      return { txHash, jusdReceived: r.jusdReceived, recorded: r.recorded || r.jusdReceived > 0 };
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status !== undefined && status >= 400 && status < 500) break;
    }
  }
  return { txHash, jusdReceived: 0, recorded: false };
}
