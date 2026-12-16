// Who may sign a client order, and is the signature real? (spec §2.2–2.5,
// WP9a; §8 items 14 and 19.)
//
// `POST /orders {signedOrder, owner?}` takes four signature types. book.ts
// checks the order's *terms* (token, side, amounts, fee, expiry); this module
// checks its *signer*, by type, and then asks the exchange itself:
//
//   type 0  maker = signer, ECDSA by the signer: a plain EOA, or an EOA
//           7702-delegated to MetaMask's EIP7702StatelessDeleGator. A BUY
//           maker (it receives ERC-1155 tokens) must have empty code or that
//           exact delegate, and its receive hook must answer (§8 item 14:
//           SELLs from accounts with foreign delegates keep working).
//   type 2  maker = the signer's Safe (`exchange.getSafeAddress(signer)`),
//           ECDSA by the signer (the owner). Safe trading must be on
//           (`getSafeFactory() != 0`) and the Safe already deployed.
//   type 3  maker = signer = a HybridDeleGator account, only on the ERC-1271
//           exchange. The body names the `owner`; the account must be that
//           owner's counterfactual Hybrid, deployed, not a 7702 EOA, and must
//           answer `isValidSignature(digest, sig) == 0x1626ba7e`.
//   type 4  maker = the owner's own account, signer = an agent key the owner
//           approved on the exchange (`setAgent`), ECDSA by the agent. BUY
//           only. The maker's code follows the type-0 BUY rule. The approval
//           must be live, by the exchange and by this server's clock. Whether
//           its cap covers the order next to the agent's other ones is
//           agent-orders.ts's check, inside the placement transaction.
//   type 1  never (Polymarket's proxy wallets; Verex has none).
//
// Then, for every type: the nonce must equal `exchange.nonces(maker)`, and
// `exchange.validateOrder(order)` (an eth_call) must pass. Every rejection is a
// 400 with a message saying what to fix.
//
// Chain access goes through an `OrderVerifyReader`, so the rules are tested
// offline with a stub (test/order-verify.test.ts). `chainOrderReader` builds
// the real one from the chain ctx; this module imports ./chain as a type only.

import {
  encodeFunctionData,
  isAddress,
  zeroAddress,
  type PublicClient,
} from "viem";
import {
  ExchangeRevertError,
  SignatureType,
  Side,
  checksumAddress,
  delegateOf,
  hashOrder,
  isAllowedEoaCode,
  isSameAddress,
  recoverOrderSigner,
  type Address,
  type AgentLimit,
  type ExchangeClient,
  type Hex,
  type Order as SignedOrder,
} from "@verex/sdk";
import type { ActiveExchangeKind } from "./chain";
import { hybridAddressFor } from "./aa-account";
import { readAgentLimit } from "./agent-orders";

/// ERC-1271 magic value: `bytes4(keccak256("isValidSignature(bytes32,bytes)"))`.
export const ERC1271_MAGIC = "0x1626ba7e";
/// `bytes4(keccak256("onERC1155Received(address,address,uint256,uint256,bytes)"))`.
export const ERC1155_RECEIVED = "0xf23a6e61";
/// The exchange caps the type-3 `isValidSignature` staticcall at this much gas
/// (spec T2); the intake eth_call uses the same cap so it can't pass here and
/// fail at settlement.
export const ERC1271_GAS_CAP = 200_000n;

/// Everything intake reads from the chain. Addresses in, plain values out.
export interface OrderVerifyReader {
  /// Account code; `undefined` or "0x" for an EOA.
  getCode(address: Address): Promise<Hex | undefined>;
  nonces(exchange: Address, maker: Address): Promise<bigint>;
  /// Resolves when valid; throws the SDK's ExchangeRevertError on a revert.
  validateOrder(exchange: Address, order: SignedOrder): Promise<void>;
  getSafeFactory(exchange: Address): Promise<Address>;
  getSafeAddress(exchange: Address, owner: Address): Promise<Address>;
  /// The bytes4 `account.isValidSignature(digest, sig)` returns, or null when
  /// the call reverts.
  isValidSignature(account: Address, digest: Hex, signature: Hex): Promise<Hex | null>;
  /// True when `account.onERC1155Received(…)` answers the magic value.
  probeErc1155Receiver(account: Address, operator: Address, tokenId: bigint): Promise<boolean>;
  /// The HybridDeleGator address `owner` controls (aa-account.ts).
  hybridAddressFor(owner: Address): Promise<Address>;
  /// What `maker` still allows `agent` on this exchange, or null when the
  /// exchange has no agent orders.
  agentLimit(exchange: Address, maker: Address, agent: Address): Promise<AgentLimit | null>;
}

export interface VerifyOrderContext {
  /// The exchange the order must be signed for: the active one.
  exchange: Address;
  chainId: number;
  /// Which exchange is active; types 3 and 4 need "erc1271".
  activeExchangeKind: ActiveExchangeKind;
  /// The body's `owner` (type 3 only; for types 0, 2 and 4 it must match the
  /// owner the order implies, when sent).
  owner?: unknown;
  reader: OrderVerifyReader;
  /// Unix seconds, for the tests. Default: this server's clock.
  nowSec?: number;
}

export interface VerifiedSigner {
  /// Checksummed: the order's signer field.
  signer: Address;
  /// Checksummed: the EOA that controls the order (spec T6). Self-match
  /// exclusion and signed cancels key on it.
  owner: Address;
  signatureType: SignatureType;
}

function badOrder(why: string): Error {
  return Object.assign(new Error(`signedOrder ${why}`), { statusCode: 400 });
}

/// Run the signer checks for one client order. Throws a 400 Error (with
/// `statusCode`) on any rejection; RPC failures propagate unchanged (500).
export async function verifyOrderSignature(
  clientOrder: SignedOrder,
  ctx: VerifyOrderContext,
): Promise<VerifiedSigner> {
  const { reader, exchange } = ctx;
  if (!isAddress(clientOrder.maker, { strict: false })) throw badOrder("maker is not a valid address");
  if (!isAddress(clientOrder.signer, { strict: false })) throw badOrder("signer is not a valid address");
  const maker = checksumAddress(clientOrder.maker);
  const signer = checksumAddress(clientOrder.signer);
  // The EIP-712 hash covers the address values, not their spelling; viem's
  // hashing refuses a mixed-case address whose checksum is wrong, so every
  // check below runs on the checksummed form (§8 item 19).
  const order: SignedOrder = { ...clientOrder, maker, signer };
  const isBuy = order.side === Side.BUY;
  const domain = { chainId: ctx.chainId, verifyingContract: exchange };

  let owner: Address;
  switch (order.signatureType) {
    case SignatureType.EOA: {
      if (!isSameAddress(maker, signer)) throw badOrder("maker and signer must match for signatureType 0");
      await requireEcdsa(order, domain, signer);
      if (isBuy) await requireEoaReceiver(reader, maker, exchange, order);
      owner = maker;
      break;
    }

    case SignatureType.POLY_PROXY:
      throw badOrder("signatureType 1 (Polymarket proxy wallet) is not supported");

    case SignatureType.POLY_GNOSIS_SAFE: {
      const factory = await reader.getSafeFactory(exchange);
      if (isSameAddress(factory, zeroAddress)) {
        throw badOrder("Safe trading not enabled on this exchange (no Safe factory set)");
      }
      await requireEcdsa(order, domain, signer);
      const safe = await reader.getSafeAddress(exchange, signer);
      if (!isSameAddress(safe, maker)) {
        throw badOrder(`maker ${maker} is not the signer's Safe (expected ${checksumAddress(safe)})`);
      }
      if (isEmptyCode(await reader.getCode(maker))) {
        throw badOrder(`Safe ${maker} is not deployed yet: create it first (POST /relayer/safe/create)`);
      }
      if (isBuy) await requireReceiver(reader, maker, exchange, order.tokenId);
      owner = signer;
      break;
    }

    case SignatureType.POLY_1271: {
      if (ctx.activeExchangeKind !== "erc1271") {
        throw badOrder("signatureType 3 needs the ERC-1271 exchange, which is not active");
      }
      if (!isSameAddress(maker, signer)) throw badOrder("maker and signer must match for signatureType 3");
      if (typeof ctx.owner !== "string" || !isAddress(ctx.owner, { strict: false })) {
        throw badOrder("signatureType 3 needs `owner`, the EOA that controls the account");
      }
      const claimedOwner = checksumAddress(ctx.owner);
      const code = await reader.getCode(maker);
      if (isEmptyCode(code)) throw badOrder(`account ${maker} not deployed: enable trading first`);
      if (delegateOf(code) !== null) {
        throw badOrder("signatureType 3 maker is a 7702-delegated EOA; sign it as signatureType 0");
      }
      const expected = await reader.hybridAddressFor(claimedOwner);
      if (!isSameAddress(expected, maker)) {
        throw badOrder(`maker ${maker} is not ${claimedOwner}'s smart account (expected ${expected})`);
      }
      const magic = await reader.isValidSignature(maker, hashOrder(order, domain), order.signature);
      if (magic === null || magic.toLowerCase() !== ERC1271_MAGIC) {
        throw badOrder(`ERC-1271 signature check failed: ${maker}.isValidSignature did not return ${ERC1271_MAGIC}`);
      }
      if (isBuy) await requireReceiver(reader, maker, exchange, order.tokenId);
      owner = claimedOwner;
      break;
    }

    case SignatureType.AGENT: {
      const noAgents = "signatureType 4 needs an exchange with agent orders, and the active one has none";
      if (ctx.activeExchangeKind !== "erc1271") throw badOrder(noAgents);
      // `validateOrder` can't see these two: the exchange refuses a sell only
      // in the fill, when a counterparty is already matched.
      if (!isBuy) throw badOrder("side must be BUY for signatureType 4: an agent may not sell");
      if (isSameAddress(maker, signer)) {
        throw badOrder("maker and signer must differ for signatureType 4; an owner signs signatureType 0");
      }
      await requireEcdsa(order, domain, signer);
      await requireEoaReceiver(reader, maker, exchange, order);
      const limit = await reader.agentLimit(exchange, maker, signer);
      if (limit === null) throw badOrder(noAgents);
      if (limit.remaining === 0n) {
        throw badOrder(
          limit.expiry === 0n
            ? `maker ${maker} has not approved agent ${signer} on this exchange (setAgent)`
            : `the cap ${maker} gave agent ${signer} is used up`,
        );
      }
      // The exchange compares the expiry with the block's time. A local fork's
      // last block can be hours old, so `validateOrder` below would still pass:
      // compare with the real clock too. Like the exchange, the expiry's own
      // second still counts.
      const now = BigInt(ctx.nowSec ?? Math.floor(Date.now() / 1000));
      if (limit.expiry < now) throw badOrder(`the approval of agent ${signer} expired at ${limit.expiry} (unix seconds)`);
      owner = maker;
      break;
    }

    default:
      throw badOrder(`signatureType ${String(order.signatureType)} is not supported`);
  }

  // Types 0, 2 and 4 imply their owner; a body that names a different one is
  // confused about which account it is trading from.
  if (
    order.signatureType !== SignatureType.POLY_1271 &&
    ctx.owner !== undefined &&
    ctx.owner !== null &&
    !isSameAddress(String(ctx.owner), owner)
  ) {
    throw badOrder(`owner ${String(ctx.owner)} does not match the order's owner ${owner}`);
  }

  const nonce = await reader.nonces(exchange, maker);
  if (order.nonce !== nonce) {
    throw badOrder(`nonce must be ${nonce} (the exchange's current nonce for ${maker}), not ${order.nonce}`);
  }

  try {
    await reader.validateOrder(exchange, order);
  } catch (e) {
    if (e instanceof ExchangeRevertError) throw badOrder(validateOrderMessage(e.errorName));
    throw e;
  }

  return { signer, owner, signatureType: order.signatureType };
}

/// 400 text for a `validateOrder` revert.
export function validateOrderMessage(errorName: string): string {
  switch (errorName) {
    case "InvalidSignature":
      return "rejected by the exchange: InvalidSignature (the signature does not verify for this exchange)";
    case "InvalidNonce":
      return "rejected by the exchange: InvalidNonce (the nonce is not the maker's current one)";
    case "OrderExpired":
      return "rejected by the exchange: OrderExpired";
    case "OrderFilledOrCancelled":
      return "rejected by the exchange: OrderFilledOrCancelled (already filled or cancelled on-chain)";
    case "InvalidTokenId":
      return "rejected by the exchange: InvalidTokenId (the outcome token is not registered on this exchange)";
    default:
      return `rejected by the exchange: ${errorName}`;
  }
}

function isEmptyCode(code: Hex | string | undefined | null): boolean {
  return code === undefined || code === null || code === "" || code === "0x";
}

async function requireEcdsa(
  order: SignedOrder,
  domain: { chainId: number; verifyingContract: Address },
  signer: Address,
): Promise<void> {
  let recovered: Address;
  try {
    recovered = await recoverOrderSigner(order, domain);
  } catch {
    throw badOrder("signature is malformed");
  }
  if (!isSameAddress(recovered, signer)) {
    throw badOrder(`signature recovers to ${recovered}, not ${signer}`);
  }
}

/// A BUY whose maker is an EOA (types 0 and 4). §8 item 14: the delegate
/// allowlist guards the account that receives ERC-1155 tokens, so a SELL maker
/// doesn't need it.
async function requireEoaReceiver(
  reader: OrderVerifyReader,
  maker: Address,
  exchange: Address,
  order: SignedOrder,
): Promise<void> {
  const code = await reader.getCode(maker);
  if (!isAllowedEoaCode(code)) {
    const delegate = delegateOf(code);
    throw badOrder(
      delegate
        ? `maker is 7702-delegated to an unknown smart-account delegate ${delegate}; ` +
            "only MetaMask's EIP7702StatelessDeleGator may receive outcome tokens"
        : `maker has contract code; signatureType ${order.signatureType} is for an EOA (plain or 7702)`,
    );
  }
  if (!isEmptyCode(code)) await requireReceiver(reader, maker, exchange, order.tokenId);
}

async function requireReceiver(
  reader: OrderVerifyReader,
  account: Address,
  exchange: Address,
  tokenId: bigint,
): Promise<void> {
  if (!(await reader.probeErc1155Receiver(account, exchange, tokenId))) {
    throw badOrder(
      `${account} does not accept outcome tokens (onERC1155Received did not answer ${ERC1155_RECEIVED}); ` +
        "a BUY would fail at settlement",
    );
  }
}

// ── The chain-backed reader ─────────────────────────────────────────────────

const RECEIVER_ABI = [
  {
    type: "function",
    name: "onERC1155Received",
    stateMutability: "nonpayable",
    inputs: [
      { name: "operator", type: "address" },
      { name: "from", type: "address" },
      { name: "id", type: "uint256" },
      { name: "value", type: "uint256" },
      { name: "data", type: "bytes" },
    ],
    outputs: [{ type: "bytes4" }],
  },
] as const;

const ERC1271_ABI = [
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [
      { name: "hash", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ type: "bytes4" }],
  },
] as const;

/// `onERC1155Received` probe by eth_call (the one prisma/seed.ts uses on the
/// fork): true when the account answers the magic value. A revert, or code
/// that answers anything else, is false. RPC failures propagate.
export async function probeErc1155Receiver(
  publicClient: PublicClient,
  account: Address,
  operator: Address,
  tokenId: bigint,
): Promise<boolean> {
  const data = encodeFunctionData({
    abi: RECEIVER_ABI,
    functionName: "onERC1155Received",
    args: [operator, operator, tokenId, 0n, "0x"],
  });
  try {
    const r = await publicClient.call({ to: account, data });
    return Boolean(r.data?.toLowerCase().startsWith(ERC1155_RECEIVED));
  } catch (e) {
    if (isCallRevert(e)) return false;
    throw e;
  }
}

/// viem's call error for an execution revert (as opposed to a transport
/// failure, which must not read as "the account refused").
function isCallRevert(e: unknown): boolean {
  for (let c: any = e, depth = 0; c && depth < 10; c = c.cause, depth++) {
    if (c.name === "CallExecutionError" && /revert/i.test(String(c.details ?? c.shortMessage ?? ""))) return true;
    if (c.name === "ExecutionRevertedError" || c.name === "ContractFunctionRevertedError") return true;
    if (typeof c.data === "string" && c.data.startsWith("0x") && /revert/i.test(String(c.message))) return true;
  }
  return false;
}

/// The live reader: the public client plus read-only exchange clients for A
/// or B (`chain.exchangeReader`).
export function chainOrderReader(chain: {
  publicClient: PublicClient;
  exchangeReader: (addr?: string | null) => ExchangeClient;
}): OrderVerifyReader {
  const { publicClient } = chain;
  return {
    getCode: (address) => publicClient.getCode({ address }),
    nonces: (exchange, maker) => chain.exchangeReader(exchange).nonces(maker),
    validateOrder: (exchange, order) => chain.exchangeReader(exchange).validateOrder(order),
    getSafeFactory: (exchange) => chain.exchangeReader(exchange).getSafeFactory(),
    getSafeAddress: (exchange, owner) => chain.exchangeReader(exchange).getSafeAddress(owner),
    isValidSignature: async (account, digest, signature) => {
      const data = encodeFunctionData({ abi: ERC1271_ABI, functionName: "isValidSignature", args: [digest, signature] });
      try {
        const r = await publicClient.call({ to: account, data, gas: ERC1271_GAS_CAP });
        return r.data && r.data.length >= 10 ? (r.data.slice(0, 10) as Hex) : null;
      } catch (e) {
        if (isCallRevert(e)) return null;
        throw e;
      }
    },
    probeErc1155Receiver: (account, operator, tokenId) =>
      probeErc1155Receiver(publicClient, account, operator, tokenId),
    hybridAddressFor: (owner) => hybridAddressFor(owner),
    agentLimit: (exchange, maker, agent) => readAgentLimit(chain.exchangeReader(exchange), maker, agent),
  };
}
