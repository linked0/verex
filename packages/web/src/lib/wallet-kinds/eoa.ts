// The plain wallet (`eoa`): a provider wallet (MetaMask, Jayverse Wallet)
// trading as itself. This is the MetaMask phase 1 flow, moved here unchanged
// from ExternalTradePanel, OpenOrders and lib/external-redeem.ts (spec dec-02
// WP10b):
//
//  · setup: `jusd.approve(exchange, grant)` and `ct.setApprovalForAll(exchange,
//    true)`, one wallet transaction each, in the order the panel asks (the
//    step that unblocks the traded side first); the wallet pays the gas;
//  · orders: type 0, maker = signer = the wallet, signed with
//    eth_signTypedData_v4 over the active exchange's domain;
//  · cancels: CancelOrder{orderId, deadline} signed by the wallet over the
//    domain of the order's own exchange;
//  · redeem: the wallet sends `redeemPositions` itself, then Verex verifies
//    and records it.

import { ct, jusd } from "@verex/sdk";
import { redeemAsSender } from "@/lib/external-redeem";
import { signCancel, signLimitOrder } from "@/lib/wallet-signing";
import {
  APPROVE_JUSD_E6,
  type ApprovalStep,
  type KindAdapter,
  type KindContext,
  type KindReadContext,
  type SetupState,
} from "@/lib/wallet-kinds/types";

const IS_APPROVED_FOR_ALL_ABI = [
  {
    name: "isApprovedForAll",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "account", type: "address" },
      { name: "operator", type: "address" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

/// The trading account's approvals for the active exchange, and whether it
/// has ETH for gas. Every read is at `tradingAccount.address`, through
/// `ctx.publicClient`. Shared by the kinds that read the same way.
export async function readApprovals(ctx: KindReadContext): Promise<{ allowance: bigint; ctfApproved: boolean; eth: bigint }> {
  const { config, publicClient: pc } = ctx;
  const address = ctx.tradingAccount.address;
  const [allowance, ctfApproved, eth] = await Promise.all([
    jusd.getAllowance(pc, config.jusd, address, config.exchange),
    pc.readContract({
      address: config.ctf,
      abi: IS_APPROVED_FOR_ALL_ABI,
      functionName: "isApprovedForAll",
      args: [address, config.exchange],
    }),
    pc.getBalance({ address }),
  ]);
  return { allowance, ctfApproved, eth };
}

/// The order and cancel come from the owner's wallet, so it must be the
/// trading account itself (a plain or 7702 wallet).
function assertSelf(ctx: KindContext) {
  const a = ctx.tradingAccount;
  if (a.address.toLowerCase() !== a.owner.toLowerCase()) {
    throw new Error(`a ${a.kind} account (${a.address}) doesn't trade as its owner ${a.owner}`);
  }
}

export const eoaAdapter: KindAdapter = {
  kind: "eoa",
  signatureType: 0,
  gasless: false,

  async needsSetup(ctx): Promise<SetupState> {
    const { allowance, ctfApproved, eth } = await readApprovals(ctx);
    return { deployed: true, allowance, ctfApproved, noGas: eth === BigInt(0) };
  },

  async setup(ctx, onStatus, request) {
    assertSelf(ctx);
    const s = ctx.signer;
    const steps: ApprovalStep[] = request?.steps ?? ["jusd", "ctf"];
    const grant = request?.jusdAmountE6 ?? APPROVE_JUSD_E6;
    for (let i = 0; i < steps.length; i++) {
      onStatus({ phase: "step", step: i + 1, total: steps.length });
      // Each helper simulates, sends, and waits for the receipt.
      if (steps[i] === "jusd") {
        await jusd.approve(s.publicClient, s.walletClient, s.config.jusd, s.config.exchange, grant);
      } else {
        await ct.setApprovalForAll(s.publicClient, s.walletClient, s.config.ctf, s.config.exchange, true);
      }
    }
  },

  async signOrder(ctx, unsigned) {
    assertSelf(ctx);
    if (unsigned.maker.toLowerCase() !== ctx.tradingAccount.address.toLowerCase()) {
      throw new Error(`order maker ${unsigned.maker} is not the trading account ${ctx.tradingAccount.address}`);
    }
    // No `owner` in the body: the API reads a type-0 owner off the order.
    return { order: await signLimitOrder(ctx.signer, unsigned) };
  },

  async signCancel(ctx, order) {
    const { signature, deadline, address } = await signCancel(ctx.signer, order.id, { exchange: order.exchange });
    return { address, signature, deadline };
  },

  redeem: (ctx, market) => redeemAsSender(ctx, market),
};
