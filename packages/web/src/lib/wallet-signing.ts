// Signing and sending through an external wallet (MetaMask, Jayverse Wallet).
//
// Only the external-mode components load this module (they are dynamic
// imports), so the sdk never reaches a demo-wallet page's bundle.
//
// Everything the server checks comes from @verex/sdk — the Order typed data,
// its domain and `limitAmountsE6` — so the browser cannot sign a drifted copy
// of the terms the API verifies.

import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  getAddress,
  parseUnits,
  zeroAddress,
  type Address,
  type Chain,
  type PublicClient,
  type WalletClient,
} from "viem";
import {
  CHAINS,
  Side,
  SignatureType,
  limitAmountsE6,
  signCancelOrder,
  signOrder,
  type Order,
  type OrderDomain,
} from "@verex/sdk";
import { getConfig, type ApiConfig } from "@/lib/api";
import {
  WalletStepError,
  ensureChain,
  readAccounts,
  readChainId,
  type Eip1193Provider,
} from "@/lib/wallets";

/// viem asserts the wallet's chain against the client's before it sends a
/// transaction, so the clients need a Chain object. The sdk's table covers
/// every chain Verex runs on; anything else gets a bare definition.
function chainFor(id: number): Chain {
  return (
    CHAINS[id] ??
    defineChain({
      id,
      name: `Chain ${id}`,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [] } },
    })
  );
}

export type ReadySigner = {
  config: ApiConfig & { exchange: Address; ctf: Address; jusd: Address };
  domain: OrderDomain;
  walletClient: WalletClient;
  publicClient: PublicClient;
};

/// Everything needed before the wallet is asked to sign or send: the active
/// config, the wallet on Verex's chain, and `address` still granted.
///
/// The chain check is ours on purpose. MetaMask refuses typed data whose
/// domain chainId differs from the active chain; the Jayverse extension does
/// not. Without this assert a test run with the extension would pass where
/// MetaMask fails.
export async function readySigner(args: {
  provider: Eip1193Provider;
  rdns: string;
  address: Address;
}): Promise<ReadySigner> {
  const config = await getConfig();
  if (!config.chainId || !config.exchange || !config.ctf || !config.jusd) {
    throw new WalletStepError("wallet.noChain");
  }
  await ensureChain(args.provider, args.rdns, config);
  const active = await readChainId(args.provider);
  if (active !== config.chainId) {
    throw new WalletStepError("wallet.wrongChain", { active, expected: config.chainId });
  }
  // The Jayverse extension never emits accountsChanged, so ask instead of
  // trusting the address we connected with.
  const granted = await readAccounts(args.provider);
  if (!granted.some((a) => a.toLowerCase() === args.address.toLowerCase())) {
    throw new WalletStepError("wallet.accountGone", { address: args.address });
  }
  const chain = chainFor(config.chainId);
  const transport = custom(args.provider);
  return {
    config: {
      ...config,
      exchange: getAddress(config.exchange),
      ctf: getAddress(config.ctf),
      jusd: getAddress(config.jusd),
    },
    // Every address in the typed data is canonical (checksummed) 0x-40-hex;
    // MetaMask validates the format.
    domain: { chainId: config.chainId, verifyingContract: getAddress(config.exchange) },
    walletClient: createWalletClient({ account: getAddress(args.address), chain, transport }),
    publicClient: createPublicClient({ chain, transport }),
  };
}

/// A read-only client over the wallet's own provider, for the approval checks.
/// No chain switch: reading must never pop a wallet prompt.
export function walletPublicClient(provider: Eip1193Provider, chainId: number): PublicClient {
  return createPublicClient({ chain: chainFor(chainId), transport: custom(provider) });
}

function randomSalt(): bigint {
  // Same width as the API's own salts (book.ts randomSalt).
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return BigInt(`0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`);
}

/// The unsigned limit order the API's `verifyExternalOrder` accepts:
/// maker = signer = the wallet, no taker, EOA signature, no fee, no expiry,
/// nonce 0, and the amounts from the shared `limitAmountsE6`. `amount` is the
/// share count exactly as it will be posted — the API derives its size from
/// the same `amount.toFixed(6)`.
export function buildLimitOrder(args: {
  address: Address;
  tokenId: string;
  side: "BUY" | "SELL";
  amount: number;
  price: number;
}): Order {
  const maker = getAddress(args.address);
  const sizeE6 = parseUnits(args.amount.toFixed(6), 6);
  const { makerAmount, takerAmount } = limitAmountsE6(args.side, sizeE6, args.price);
  return {
    salt: randomSalt(),
    maker,
    signer: maker,
    taker: zeroAddress,
    tokenId: BigInt(args.tokenId),
    makerAmount,
    takerAmount,
    // BigInt(0), not 0n: the web compiles to ES2017.
    expiration: BigInt(0),
    nonce: BigInt(0),
    feeRateBps: BigInt(0),
    side: args.side === "BUY" ? Side.BUY : Side.SELL,
    signatureType: SignatureType.EOA,
    signature: "0x",
  };
}

/// JSON form for POST /orders: every uint256 as a decimal string.
export function orderToWire(o: Order) {
  return {
    salt: o.salt.toString(),
    maker: o.maker,
    signer: o.signer,
    taker: o.taker,
    tokenId: o.tokenId.toString(),
    makerAmount: o.makerAmount.toString(),
    takerAmount: o.takerAmount.toString(),
    expiration: o.expiration.toString(),
    nonce: o.nonce.toString(),
    feeRateBps: o.feeRateBps.toString(),
    side: o.side,
    signatureType: o.signatureType,
    signature: o.signature,
  };
}

/// Sign a limit order in the wallet (`eth_signTypedData_v4`).
export async function signLimitOrder(signer: ReadySigner, order: Order): Promise<Order> {
  return signOrder(order, signer.domain, signer.walletClient);
}

/// A signed cancel for DELETE /orders/:id. The deadline sits well inside the
/// API's 600 s window, to absorb clock skew.
export async function signCancel(signer: ReadySigner, orderId: string) {
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
  const signature = await signCancelOrder({ orderId, deadline }, signer.domain, signer.walletClient);
  return { signature, deadline: deadline.toString() };
}
