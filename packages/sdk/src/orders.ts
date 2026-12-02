import { hashTypedData, parseUnits, recoverTypedDataAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { Account, WalletClient } from "viem";
import type { Address, Hex, Order, OrderDomain } from "./types";

const E6 = 1_000_000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/// The maker/taker amounts a limit order at (`side`, `sizeE6`, `price`) must
/// carry. One formula, used by verex to build its own orders, by the API to
/// check a client's, and by an external wallet's client to build the order it
/// signs — so a mismatch means the client signed *different terms* than the
/// ones it is asking the book to record ("amounts do not match").
///
/// `sizeE6` is the share count in E6 fixed point. The API derives it from the
/// request's `amount` as `parseUnits(amount.toFixed(6), 6)`; a client must do
/// the same. A BUY rounds its jUSD up (it never under-pays at its own price),
/// a SELL rounds down (it never asks for more than its price).
export function limitAmountsE6(side: "BUY" | "SELL", sizeE6: bigint, price: number) {
  const priceE6 = parseUnits(price.toFixed(6), 6);
  const jusdE6 = side === "BUY" ? ceilDiv(sizeE6 * priceE6, E6) : (sizeE6 * priceE6) / E6;
  return {
    jusdE6,
    makerAmount: side === "BUY" ? jusdE6 : sizeE6,
    takerAmount: side === "BUY" ? sizeE6 : jusdE6,
  };
}

/// EIP-712 domain values fixed by Polymarket's CTFExchange constructor.
/// `Hashing("Polymarket CTF Exchange", "1")` in CTFExchange.sol.
const DOMAIN_NAME = "Polymarket CTF Exchange";
const DOMAIN_VERSION = "1";

/// The Order struct used in the EIP-712 typed-data hash. Mirrors
/// ORDER_TYPEHASH in Polymarket's OrderStructs.sol — fields 1..12 of the
/// solidity struct (the `signature` field is not part of the hash).
export const ORDER_TYPES = {
  Order: [
    { name: "salt", type: "uint256" },
    { name: "maker", type: "address" },
    { name: "signer", type: "address" },
    { name: "taker", type: "address" },
    { name: "tokenId", type: "uint256" },
    { name: "makerAmount", type: "uint256" },
    { name: "takerAmount", type: "uint256" },
    { name: "expiration", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "feeRateBps", type: "uint256" },
    { name: "side", type: "uint8" },
    { name: "signatureType", type: "uint8" },
  ],
} as const;

/// Verex's EIP-712 domain. Also the domain of the off-chain CancelOrder
/// message (cancel.ts), so a wallet shows one familiar domain for both.
export function domainOf(domain: OrderDomain) {
  return {
    name: DOMAIN_NAME,
    version: DOMAIN_VERSION,
    chainId: domain.chainId,
    verifyingContract: domain.verifyingContract,
  } as const;
}

function messageOf(order: Order) {
  // signatureType + side ride as numeric enums; viem accepts number for uint8.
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
  };
}

/// The full EIP-712 typed data for an Order — what a browser wallet signs.
/// Hand it to viem's `walletClient.signTypedData({ account, ...typed })`;
/// over an EIP-1193 provider (MetaMask, Jayverse Wallet) viem sends it as
/// `eth_signTypedData_v4`. Built from the same ORDER_TYPES and domain as
/// `hashOrder` / `recoverOrderSigner`, so the client cannot sign a drifted copy.
export function orderTypedData(order: Order, domain: OrderDomain) {
  return {
    domain: domainOf(domain),
    types: ORDER_TYPES,
    primaryType: "Order" as const,
    message: messageOf(order),
  };
}

/// Compute the EIP-712 digest for an Order off-chain. Identical to
/// `CTFExchange.hashOrder(order)` on-chain. Used as input for signing and
/// for sanity-checking that the SDK's domain reconstruction matches the
/// contract.
export function hashOrder(order: Order, domain: OrderDomain): Hex {
  return hashTypedData({
    domain: domainOf(domain),
    types: ORDER_TYPES,
    primaryType: "Order",
    message: messageOf(order),
  });
}

/// Sign an order with the given account (or raw private key) and return a
/// new Order with the signature field populated. Signature is `r||s||v` —
/// same layout as `abi.encodePacked(r, s, v)` in the Foundry test's
/// `_sign` helper.
export async function signOrder(
  order: Order,
  domain: OrderDomain,
  signer: Account | { privateKey: Hex } | WalletClient,
): Promise<Order> {
  const account: Account =
    "privateKey" in signer
      ? privateKeyToAccount(signer.privateKey)
      : "account" in signer && signer.account
        ? (signer.account as Account)
        : (signer as Account);

  if (!account.signTypedData) {
    // A JSON-RPC account — a browser wallet (MetaMask, Jayverse Wallet) behind
    // an EIP-1193 provider — holds no key here. Let its WalletClient ask the
    // wallet; viem sends `eth_signTypedData_v4`. Local accounts (every demo
    // wallet) never reach this branch.
    if ("request" in signer) {
      const signature = await signer.signTypedData({ account, ...orderTypedData(order, domain) });
      return { ...order, signature };
    }
    throw new Error("signOrder: account does not support signTypedData");
  }

  const signature = await account.signTypedData({
    domain: domainOf(domain),
    types: ORDER_TYPES,
    primaryType: "Order",
    message: messageOf(order),
  });

  return { ...order, signature };
}

/// Recover the address that signed an order. The counterpart to `signOrder`:
/// the server verifying a client-supplied order has the signature but not the
/// key, so it re-derives the signer from the same typed data and compares.
///
/// A mismatch means the order was signed over *different* terms than the ones
/// presented — the failure mode that a second, drifted copy of ORDER_TYPES
/// produces, and the reason this lives here rather than being re-implemented
/// per consumer.
export async function recoverOrderSigner(order: Order, domain: OrderDomain): Promise<Address> {
  if (!order.signature || order.signature === "0x") {
    throw new Error("recoverOrderSigner: order has no signature");
  }
  return recoverTypedDataAddress({
    domain: domainOf(domain),
    types: ORDER_TYPES,
    primaryType: "Order",
    message: messageOf(order),
    signature: order.signature,
  });
}
