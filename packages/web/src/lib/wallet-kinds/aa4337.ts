// Design C, an ERC-4337 HybridDeleGator account at a new address, signature
// type 3 on exchange B (spec dec-02 §2.5, §3 WP13).
//
//  · needsSetup: the account's code and its approvals for B, read at the
//    account. Never "no gas": the paymaster pays.
//  · setup: one UserOp that deploys the account (SimpleFactory, the owner's
//    Hybrid) and sets both approvals on B — jUSD.approve(B, max) and
//    CTF.setApprovalForAll(B, true) — sponsored by the API's paymaster and
//    sent through /backend/aa/bundler. The owner signs the UserOp (EIP-712,
//    HybridDeleGator domain); neither the owner nor the account holds ETH.
//  · signOrder: refused until the account is deployed; then the owner signs
//    the Order (maker = signer = the account, type 3) over exchange B's domain
//    — the raw digest, which the account accepts through ERC-1271 — and the
//    POST /orders body carries `owner`.
//  · signCancel: the owner's signature over the order's own exchange domain.
//  · redeem: a UserOp `redeemPositions(jUSD, 0, conditionId, [1, 2])`, then
//    POST /redeem with address = the account and the bundle's tx hash.
//  · withdraw: a UserOp `jUSD.transfer(owner, amount)`.
//
// Every step but signCancel refuses (with a clear message) unless
// `/config.activeExchange === 'erc1271'` and `/config.aa` is served. The
// account code (lib/smart-account-4337.ts) and with it the MetaMask kit and
// viem's account-abstraction client are imported only when a step runs.

import { encodeFunctionData, getAddress, isAddress, maxUint256, parseAbi, type Address, type Hex } from "viem";
import { BROWSER_API, RelayError, type RelayErrorKind } from "@/lib/api";
import { redeemPositionsCall, redeemPreflight, reportRedeem } from "@/lib/external-redeem";
import { signCancel, signLimitOrder } from "@/lib/wallet-signing";
import { readApprovals } from "@/lib/wallet-kinds/eoa";
import { WalletStepError } from "@/lib/wallets";
import { verexReadClient } from "@/lib/trading-account";
import type { KindAdapter, KindCapabilities, KindConfig, KindContext, KindReadContext, SetupState } from "@/lib/wallet-kinds/types";
import type { UserOpCall, UserOpResult } from "@/lib/smart-account-4337";

const ERC20_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);
const CTF_ABI = parseAbi(["function setApprovalForAll(address operator, bool approved)"]);

const AA_PATH_RE = /^\/[A-Za-z0-9/_-]+$/;

type AaReady = { exchange: Address; bundlerUrl: string; paymasterUrl: string };

/// A same-origin URL for an API path, through the /backend proxy.
function backendUrl(path: string): string {
  const origin = typeof window !== "undefined" && window.location ? window.location.origin : "";
  return `${origin}${BROWSER_API}${path}`;
}

/// 4337 is usable only on the ERC-1271 exchange (B active) with the API's
/// bundler and paymaster. Throws the reason otherwise.
export function aaReady(config: KindConfig): AaReady {
  if (config.activeExchange !== "erc1271") throw new WalletStepError("aa.exchangeNotActive");
  const b = config.exchanges?.erc1271;
  const active = config.exchange;
  // Both sides checksummed: the API's letter case is not part of the contract.
  if (!b || !isAddress(b, { strict: false }) || !isAddress(active, { strict: false }) || getAddress(b) !== getAddress(active)) {
    throw new WalletStepError("aa.exchangeNotActive");
  }
  const aa = config.aa;
  if (!aa || typeof aa !== "object" || !aa.paymaster || !AA_PATH_RE.test(aa.bundlerPath ?? "") || !AA_PATH_RE.test(aa.paymasterPath ?? "")) {
    throw new WalletStepError("aa.notServed");
  }
  return { exchange: getAddress(active), bundlerUrl: backendUrl(aa.bundlerPath), paymasterUrl: backendUrl(aa.paymasterPath) };
}

function assertAccount(ctx: KindReadContext) {
  const a = ctx.tradingAccount;
  if (a.kind !== "4337") throw new Error(`a ${a.kind} account is not a 4337 smart account`);
  if (a.address.toLowerCase() === a.owner.toLowerCase()) throw new Error("a 4337 account is never its owner's address");
  return a;
}

async function hasCode(ctx: KindReadContext, address: Address): Promise<boolean> {
  const code = await ctx.publicClient.getCode({ address });
  return !!code && code !== "0x";
}

const RELAY_KINDS: readonly RelayErrorKind[] = ["rejected", "rateLimited", "budgetExhausted", "disabled"];

/// The API's refusals (JSON-RPC errors with data.code) as the relayer's
/// RelayError, so the panel shows its relay.* text; an unreachable proxy as
/// aa.bundlerDown. Anything else (a wallet rejection, …) as it is.
export function aaError(e: unknown): unknown {
  for (let c: any = e, depth = 0; c && depth < 8; c = c.cause, depth++) {
    const code = c?.data?.code;
    if (typeof code === "string" && (RELAY_KINDS as readonly string[]).includes(code)) {
      const text = typeof c.details === "string" ? c.details : typeof c.shortMessage === "string" ? c.shortMessage : String(c.message ?? code);
      return new RelayError(code as RelayErrorKind, text.split("\n")[0]!.slice(0, 240), typeof c.data.status === "number" ? c.data.status : undefined);
    }
    if (c?.name === "HttpRequestError" || (typeof c?.status === "number" && c.status >= 500)) {
      return new WalletStepError("aa.bundlerDown");
    }
  }
  return e;
}

/// Build the owner's account, check it is this trading account, and run one
/// sponsored UserOp to completion.
async function runUserOp(
  ctx: KindContext,
  ready: AaReady,
  calls: UserOpCall[],
  onSent?: (hash: Hex) => void,
): Promise<UserOpResult> {
  const a = assertAccount(ctx);
  const sa = await import("@/lib/smart-account-4337");
  const config = ctx.config;
  // Reads go to Verex's own RPC (never a wallet's or the chain's default).
  const client =
    config.rpcUrl && /^https?:\/\//.test(config.rpcUrl) ? verexReadClient({ chainId: config.chainId, rpcUrl: config.rpcUrl }) : ctx.publicClient;
  try {
    const account = await sa.hybridAccount({
      client,
      owner: a.owner,
      signer: sa.ownerSignerFrom(ctx.signer.walletClient),
      env: sa.aaEnvFrom(config.smartAccount),
    });
    if (account.address.toLowerCase() !== a.address.toLowerCase()) {
      throw new Error(`the owner's smart account is ${account.address}, not ${a.address}`);
    }
    return await sa.sendUserOp({
      account,
      client,
      owner: a.owner,
      bundlerUrl: ready.bundlerUrl,
      paymasterUrl: ready.paymasterUrl,
      calls,
      onSent,
    });
  } catch (e) {
    throw aaError(e);
  }
}

export function aa4337Adapter(_caps: KindCapabilities): KindAdapter {
  return {
    kind: "4337",
    signatureType: 3,
    gasless: true,

    async needsSetup(ctx): Promise<SetupState> {
      aaReady(ctx.config);
      const a = assertAccount(ctx);
      const [deployed, approvals] = await Promise.all([hasCode(ctx, a.address), readApprovals(ctx)]);
      return { deployed, allowance: approvals.allowance, ctfApproved: approvals.ctfApproved, noGas: false };
    },

    async setup(ctx, onStatus) {
      const ready = aaReady(ctx.config);
      onStatus({ phase: "pending" });
      const calls: UserOpCall[] = [
        { to: ctx.config.jusd, data: encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [ready.exchange, maxUint256] }) },
        { to: ctx.config.ctf, data: encodeFunctionData({ abi: CTF_ABI, functionName: "setApprovalForAll", args: [ready.exchange, true] }) },
      ];
      const r = await runUserOp(ctx, ready, calls);
      if (!r.success) throw new Error(`the setup UserOperation reverted${r.reason ? `: ${r.reason}` : ""} (tx ${r.transactionHash})`);
    },

    async signOrder(ctx, unsigned) {
      const ready = aaReady(ctx.config);
      const a = assertAccount(ctx);
      if (!(await hasCode(ctx, a.address))) throw new WalletStepError("aa.notDeployed");
      if (
        unsigned.maker.toLowerCase() !== a.address.toLowerCase() ||
        unsigned.signer.toLowerCase() !== a.address.toLowerCase() ||
        Number(unsigned.signatureType) !== 3
      ) {
        throw new Error(`a 4337 order must have maker = signer = ${a.address} and signature type 3`);
      }
      if (ctx.signer.domain.verifyingContract.toLowerCase() !== ready.exchange.toLowerCase()) {
        throw new WalletStepError("aa.exchangeNotActive");
      }
      // The owner's signature over B's raw order digest; the account vouches
      // for it with isValidSignature. `owner` goes in the POST /orders body.
      return { order: await signLimitOrder(ctx.signer, unsigned), owner: getAddress(a.owner) };
    },

    async signCancel(ctx, order) {
      const { signature, deadline, address } = await signCancel(ctx.signer, order.id, { exchange: order.exchange });
      return { address, signature, deadline };
    },

    async redeem(ctx, req) {
      const ready = aaReady(ctx.config);
      const a = assertAccount(ctx);
      if (!(await hasCode(ctx, a.address))) throw new WalletStepError("aa.notDeployed");
      const market = await redeemPreflight(ctx, req.slug);
      const r = await runUserOp(ctx, ready, [redeemPositionsCall(ctx.config, market.conditionId)], req.onSent);
      if (!r.success) throw new WalletStepError("redeem.notThrough");
      return reportRedeem({ slug: req.slug, address: a.address, txHash: r.transactionHash });
    },

    async withdraw(ctx, amountE6) {
      const ready = aaReady(ctx.config);
      const a = assertAccount(ctx);
      if (amountE6 <= BigInt(0)) throw new Error("the amount to withdraw must be positive");
      if (!(await hasCode(ctx, a.address))) throw new WalletStepError("aa.notDeployed");
      const call: UserOpCall = {
        to: ctx.config.jusd,
        data: encodeFunctionData({ abi: ERC20_ABI, functionName: "transfer", args: [getAddress(a.owner), amountE6] }),
      };
      const r = await runUserOp(ctx, ready, [call]);
      if (!r.success) throw new Error(`the withdraw UserOperation reverted${r.reason ? `: ${r.reason}` : ""} (tx ${r.transactionHash})`);
      return { txHash: r.transactionHash };
    },
  };
}
