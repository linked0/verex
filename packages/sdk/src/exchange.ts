import { BaseError, ContractFunctionRevertedError, encodeFunctionData } from "viem";
import type { PublicClient, WalletClient } from "viem";
import { CTFExchangeAbi, VerexCTFExchangeAbi } from "./abis";
import type { Address, AgentLimit, Hex, Order } from "./types";

function requireAccount(wc: WalletClient) {
  if (!wc.account) throw new Error("walletClient.account required");
  return wc.account;
}

// ─────────────────────────────────────────────────────────────────────
// Read helpers
// ─────────────────────────────────────────────────────────────────────

/// Calls `exchange.hashOrder(order)` on-chain. Use the off-chain `hashOrder`
/// from `./orders` in production paths; this is here for tests and parity
/// checks against the contract.
export async function hashOrderViaContract(
  publicClient: PublicClient,
  exchange: Address,
  order: Order,
): Promise<Hex> {
  return publicClient.readContract({
    address: exchange,
    abi: CTFExchangeAbi,
    functionName: "hashOrder",
    args: [orderForCall(order)],
  });
}

export async function getDomainSeparator(
  publicClient: PublicClient,
  exchange: Address,
): Promise<Hex> {
  return publicClient.readContract({
    address: exchange,
    abi: CTFExchangeAbi,
    functionName: "domainSeparator",
  });
}

/// The exchange's current nonce for `account` (the order's maker). A new
/// order must carry exactly this nonce; `incrementNonce` from the maker
/// invalidates every order signed with an older one.
export async function nonces(
  publicClient: PublicClient,
  exchange: Address,
  account: Address,
): Promise<bigint> {
  return publicClient.readContract({
    address: exchange,
    abi: CTFExchangeAbi,
    functionName: "nonces",
    args: [account],
  });
}

/// `exchange.isValidNonce(account, nonce)`: true when `nonce` equals the
/// account's current nonce.
export async function isValidNonce(
  publicClient: PublicClient,
  exchange: Address,
  account: Address,
  nonce: bigint,
): Promise<boolean> {
  return publicClient.readContract({
    address: exchange,
    abi: CTFExchangeAbi,
    functionName: "isValidNonce",
    args: [account, nonce],
  });
}

/// The Safe factory the exchange derives type-2 makers from. The zero
/// address means Safe trading is not enabled on that exchange.
export async function getSafeFactory(
  publicClient: PublicClient,
  exchange: Address,
): Promise<Address> {
  return publicClient.readContract({
    address: exchange,
    abi: CTFExchangeAbi,
    functionName: "getSafeFactory",
  });
}

/// The Safe address the exchange accepts as maker for a type-2 order signed
/// by `owner` (CREATE2 from the factory, its master copy and the owner).
/// Reverts while `getSafeFactory()` is zero, so check that first.
export async function getSafeAddress(
  publicClient: PublicClient,
  exchange: Address,
  owner: Address,
): Promise<Address> {
  return publicClient.readContract({
    address: exchange,
    abi: CTFExchangeAbi,
    functionName: "getSafeAddress",
    args: [owner],
  });
}

/// What `maker` still allows `agent` on this exchange. Both fields are 0 when
/// there is no approval. Rejects on an exchange without agent orders (the
/// legacy `CTFExchange`, or a `VerexCTFExchange` deployed before them).
export async function agentLimits(
  publicClient: PublicClient,
  exchange: Address,
  maker: Address,
  agent: Address,
): Promise<AgentLimit> {
  const [remaining, expiry] = await publicClient.readContract({
    address: exchange,
    abi: VerexCTFExchangeAbi,
    functionName: "agentLimits",
    args: [maker, agent],
  });
  return { remaining, expiry };
}

/// A revert from an exchange call, decoded against the exchange ABI.
/// `errorName` is the custom error ("InvalidSignature", "InvalidNonce",
/// "OrderExpired", …) or the require reason; `args` are its arguments.
export class ExchangeRevertError extends Error {
  readonly errorName: string;
  readonly args: readonly unknown[];
  constructor(fn: string, errorName: string, args: readonly unknown[], cause: unknown) {
    super(`${fn} reverted: ${errorName}`, { cause });
    this.name = "ExchangeRevertError";
    this.errorName = errorName;
    this.args = args;
  }
}

/// Runs `exchange.validateOrder(order)` as an eth_call: everything the
/// exchange checks before a fill (expiry, signature by type, fee, token,
/// filled/cancelled, nonce). Resolves when the order is valid. A revert
/// throws an `ExchangeRevertError` naming the decoded error; transport and
/// other failures are rethrown unchanged.
export async function validateOrder(
  publicClient: PublicClient,
  exchange: Address,
  order: Order,
): Promise<void> {
  try {
    await publicClient.readContract({
      address: exchange,
      abi: CTFExchangeAbi,
      functionName: "validateOrder",
      args: [orderForCall(order)],
    });
  } catch (e) {
    throw decodeRevert("validateOrder", e);
  }
}

/// Turns a viem contract error into an `ExchangeRevertError` when it carries
/// a revert; returns anything else unchanged.
function decodeRevert(fn: string, e: unknown): unknown {
  if (!(e instanceof BaseError)) return e;
  const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError);
  if (!(reverted instanceof ContractFunctionRevertedError)) return e;
  // A require(string) decodes as errorName "Error"; its reason is the useful part.
  const custom = reverted.data?.errorName;
  const name =
    (custom && custom !== "Error" ? custom : undefined) ?? reverted.reason ?? reverted.signature ?? "unknown revert";
  return new ExchangeRevertError(fn, name, reverted.data?.args ?? [], e);
}

// ─────────────────────────────────────────────────────────────────────
// Write helpers
// ─────────────────────────────────────────────────────────────────────

/// Operator-only. Registers a YES/NO token pair under a given conditionId.
/// Required before `fillOrder` can match against those tokens.
export async function registerToken(
  publicClient: PublicClient,
  walletClient: WalletClient,
  exchange: Address,
  yesTokenId: bigint,
  noTokenId: bigint,
  conditionId: Hex,
): Promise<Hex> {
  const account = requireAccount(walletClient);
  const { request } = await publicClient.simulateContract({
    address: exchange,
    abi: CTFExchangeAbi,
    functionName: "registerToken",
    args: [yesTokenId, noTokenId, conditionId],
    account,
  });
  const hash = await walletClient.writeContract(request);
  await publicClient.waitForTransactionReceipt({ hash });
  return hash;
}

/// Admin-only. Adds an address to the operator allowlist so it can call
/// `fillOrder` / `matchOrders`. Required during setup.
export async function addOperator(
  publicClient: PublicClient,
  walletClient: WalletClient,
  exchange: Address,
  operator: Address,
): Promise<Hex> {
  const account = requireAccount(walletClient);
  const { request } = await publicClient.simulateContract({
    address: exchange,
    abi: CTFExchangeAbi,
    functionName: "addOperator",
    args: [operator],
    account,
  });
  const hash = await walletClient.writeContract(request);
  await publicClient.waitForTransactionReceipt({ hash });
  return hash;
}

/// Operator-only. Settles a signed maker `order` against contract inventory
/// for `fillAmount` (in maker-amount terms — see Polymarket OrderStructs.sol
/// docs).
export async function fillOrder(
  publicClient: PublicClient,
  walletClient: WalletClient,
  exchange: Address,
  order: Order,
  fillAmount: bigint,
): Promise<Hex> {
  const account = requireAccount(walletClient);
  const { request } = await publicClient.simulateContract({
    address: exchange,
    abi: CTFExchangeAbi,
    functionName: "fillOrder",
    args: [orderForCall(order), fillAmount],
    account,
  });
  const hash = await walletClient.writeContract(request);
  await publicClient.waitForTransactionReceipt({ hash });
  return hash;
}

/// Operator-only. Crosses a taker order against maker orders — the CLOB
/// settlement primitive. `takerFillAmount` is in the taker order's
/// makerAmount units; each `makerFillAmounts[i]` is in that maker order's
/// makerAmount units (see Polymarket Trading.sol).
export async function matchOrders(
  publicClient: PublicClient,
  walletClient: WalletClient,
  exchange: Address,
  takerOrder: Order,
  makerOrders: Order[],
  takerFillAmount: bigint,
  makerFillAmounts: bigint[],
): Promise<Hex> {
  const account = requireAccount(walletClient);
  const { request } = await publicClient.simulateContract({
    address: exchange,
    abi: CTFExchangeAbi,
    functionName: "matchOrders",
    args: [orderForCall(takerOrder), makerOrders.map(orderForCall), takerFillAmount, makerFillAmounts],
    account,
  });
  const hash = await walletClient.writeContract(request);
  await publicClient.waitForTransactionReceipt({ hash });
  return hash;
}

/// Maker-only. Cancels a signed order on-chain by burning its nonce. Use
/// when the off-chain book has retracted an order and we want to guarantee
/// it can never be filled even if the operator misbehaves.
export async function cancelOrder(
  publicClient: PublicClient,
  walletClient: WalletClient,
  exchange: Address,
  order: Order,
): Promise<Hex> {
  const account = requireAccount(walletClient);
  const { request } = await publicClient.simulateContract({
    address: exchange,
    abi: CTFExchangeAbi,
    functionName: "cancelOrder",
    args: [orderForCall(order)],
    account,
  });
  const hash = await walletClient.writeContract(request);
  await publicClient.waitForTransactionReceipt({ hash });
  return hash;
}

/// Calldata for `exchange.setAgent(agent, cap, expiry)`. The caller's own
/// entry is the one that changes, so the maker sends it from their wallet.
/// `cap` is jUSD (6 decimals) and `expiry` Unix seconds. It replaces any
/// earlier approval of the same agent; a cap of 0 takes the approval away.
export function encodeSetAgent(args: { agent: Address; cap: bigint; expiry: bigint }): Hex {
  return encodeFunctionData({
    abi: VerexCTFExchangeAbi,
    functionName: "setAgent",
    args: [args.agent, args.cap, args.expiry],
  });
}

// ─────────────────────────────────────────────────────────────────────
// Internal
// ─────────────────────────────────────────────────────────────────────

/// viem's contract call layer expects enums as numeric uint8s already — our
/// `Order` already stores them as `Side | SignatureType` numeric enums, so
/// this is effectively an identity cast that nails down the call shape.
function orderForCall(order: Order) {
  return {
    salt: order.salt,
    maker: order.maker,
    signer: order.signer,
    taker: order.taker,
    tokenId: order.tokenId,
    makerAmount: order.makerAmount,
    takerAmount: order.takerAmount,
    expiration: order.expiration,
    nonce: order.nonce,
    feeRateBps: order.feeRateBps,
    side: order.side,
    signatureType: order.signatureType,
    signature: order.signature,
  };
}
