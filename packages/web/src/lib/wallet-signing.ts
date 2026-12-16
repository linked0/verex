// Signing and sending for a wallet the browser controls: an external wallet
// (MetaMask, Jayverse Wallet) or the Verex wallet's browser key.
//
// Only the self-custody components load this module (they are dynamic
// imports), so the sdk never reaches a demo-wallet page's bundle.
//
// Everything the server checks comes from @verex/sdk — the Order typed data,
// its domain and `limitAmountsE6` — so the browser cannot sign a drifted copy
// of the terms the API verifies.
//
// Smart wallets (spec dec-02, WP10a): `readySigner` takes the owner (who
// signs) and the trading account (which address trades), and the order's
// maker / signer / signature type follow the account's kind
// (lib/trading-account.ts). The old `{provider, rdns, address}` form still
// works and means "a provider wallet trading as itself".

import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  getAddress,
  http,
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
  exchange as exchangeReads,
  limitAmountsE6,
  signCancelOrder,
  signOrder,
  type Order,
  type OrderDomain,
} from "@verex/sdk";
import { getConfig, type ApiConfig } from "@/lib/api";
import { localAccount } from "@/lib/local-wallet";
import {
  orderParties,
  selfAccount,
  DEFAULT_DELEGATOR_7702,
  type OrderSignatureType,
  type TradingAccount,
  type WalletOwner,
} from "@/lib/trading-account";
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

/// The same chain, with Verex's own RPC as its only URL. For the Verex
/// wallet, whose clients talk HTTP: viem's Sepolia default is the public
/// Sepolia RPC (web map fact 16), and a browser key must never reach it.
function chainAt(id: number, rpcUrl: string): Chain {
  return { ...chainFor(id), rpcUrls: { default: { http: [rpcUrl] } } };
}

/// The owner as `readySigner` needs it: a provider wallet brings its
/// EIP-1193 provider; the Verex wallet's key is read from this browser.
export type SignerOwner =
  | { kind: "provider"; provider: Eip1193Provider; rdns: string; address: Address }
  | { kind: "local"; address: Address };

export type ReadySigner = {
  config: ApiConfig & { exchange: Address; ctf: Address; jusd: Address };
  /// The order and cancel domain of the **active** exchange.
  domain: OrderDomain;
  /// Signs and sends as the owner.
  walletClient: WalletClient;
  publicClient: PublicClient;
  owner: WalletOwner;
  tradingAccount: TradingAccount;
};

type LegacySignerArgs = { provider: Eip1193Provider; rdns: string; address: Address };
type SignerArgs = { owner: SignerOwner; tradingAccount?: TradingAccount | null };

/// Everything needed before the owner is asked to sign or send: the active
/// config, a client that signs as the owner on Verex's chain, and the
/// trading account the order is for (default: the owner trading as itself).
///
/// Provider wallet: the wallet is put on Verex's chain and `address` must
/// still be granted. The chain check is ours on purpose. MetaMask refuses
/// typed data whose domain chainId differs from the active chain; the
/// Jayverse extension does not. Without this assert a test run with the
/// extension would pass where MetaMask fails.
///
/// Verex wallet: no chain switch (there is no wallet UI); the clients use
/// `http(config.rpcUrl)` — never the chain's default RPC — and the RPC must
/// answer `eth_chainId == config.chainId`. The stored key must still derive
/// to the owner's address.
export async function readySigner(args: LegacySignerArgs | SignerArgs): Promise<ReadySigner> {
  const owner: SignerOwner =
    "owner" in args ? args.owner : { kind: "provider", provider: args.provider, rdns: args.rdns, address: args.address };
  const config = await getConfig();
  if (!config.chainId || !config.exchange || !config.ctf || !config.jusd) {
    throw new WalletStepError("wallet.noChain");
  }
  const ownerAddress = getAddress(owner.address);
  const plainOwner: WalletOwner =
    owner.kind === "provider" ? { kind: "provider", rdns: owner.rdns, address: ownerAddress } : { kind: "local", address: ownerAddress };
  const tradingAccount =
    ("tradingAccount" in args ? args.tradingAccount : null) ??
    // No account given: the owner as itself. The code isn't read here, so a
    // provider wallet counts as `eoa` (type 0 either way).
    selfAccount(plainOwner, "0x", DEFAULT_DELEGATOR_7702).account;
  if (tradingAccount.owner.toLowerCase() !== ownerAddress.toLowerCase()) {
    throw new Error(`trading account ${tradingAccount.address} belongs to ${tradingAccount.owner}, not ${ownerAddress}`);
  }

  let walletClient: WalletClient;
  let publicClient: PublicClient;
  if (owner.kind === "provider") {
    await ensureChain(owner.provider, owner.rdns, config);
    const active = await readChainId(owner.provider);
    if (active !== config.chainId) {
      throw new WalletStepError("wallet.wrongChain", { active, expected: config.chainId });
    }
    // The Jayverse extension never emits accountsChanged, so ask instead of
    // trusting the address we connected with.
    const granted = await readAccounts(owner.provider);
    if (!granted.some((a) => a.toLowerCase() === ownerAddress.toLowerCase())) {
      throw new WalletStepError("wallet.accountGone", { address: ownerAddress });
    }
    const chain = chainFor(config.chainId);
    const transport = custom(owner.provider);
    walletClient = createWalletClient({ account: ownerAddress, chain, transport });
    publicClient = createPublicClient({ chain, transport });
  } else {
    if (!config.rpcUrl || !/^https?:\/\//.test(config.rpcUrl)) throw new WalletStepError("wallet.noRpc");
    const chain = chainAt(config.chainId, config.rpcUrl);
    const transport = http(config.rpcUrl);
    publicClient = createPublicClient({ chain, transport });
    const active = await publicClient.getChainId();
    if (active !== config.chainId) {
      throw new WalletStepError("wallet.rpcWrongChain", { active, expected: config.chainId });
    }
    const account = await localAccount();
    if (!account || account.address.toLowerCase() !== ownerAddress.toLowerCase()) {
      throw new WalletStepError("wallet.localKeyMissing");
    }
    walletClient = createWalletClient({ account, chain, transport });
  }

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
    walletClient,
    publicClient,
    owner: plainOwner,
    tradingAccount,
  };
}

/// A read-only client over the wallet's own provider, for the approval checks.
/// No chain switch: reading must never pop a wallet prompt.
export function walletPublicClient(provider: Eip1193Provider, chainId: number): PublicClient {
  return createPublicClient({ chain: chainFor(chainId), transport: custom(provider) });
}

/// The order and cancel domain of a given exchange, e.g. an order's own
/// `exchange` when it was signed for the one that is no longer active.
export function domainFor(signer: ReadySigner, exchange?: string | null): OrderDomain {
  return exchange ? { chainId: signer.domain.chainId, verifyingContract: getAddress(exchange) } : signer.domain;
}

/// The active exchange's current nonce for `maker`. A new order must carry
/// exactly this (the API refuses any other: "nonce must be N").
export async function readOrderNonce(signer: ReadySigner, maker: Address): Promise<bigint> {
  return exchangeReads.nonces(signer.publicClient, signer.config.exchange, maker);
}

function randomSalt(): bigint {
  // Same width as the API's own salts (book.ts randomSalt).
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return BigInt(`0x${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`);
}

type LimitTerms = {
  tokenId: string;
  side: "BUY" | "SELL";
  amount: number;
  price: number;
};

/// The unsigned limit order the API accepts: no taker, no fee, no expiry,
/// and the amounts from the shared `limitAmountsE6`. `amount` is the share
/// count exactly as it will be posted — the API derives its size from the
/// same `amount.toFixed(6)`.
///
/// Parties (spec §2.6): `{maker, signer, signatureType, nonce}` — see
/// `orderParties` in lib/trading-account.ts, and `buildLimitOrderFor` for
/// the whole step with the nonce read. The older `{address}` form means
/// maker = signer = address, type 0, nonce 0.
export function buildLimitOrder(
  args: LimitTerms &
    (
      | { address: Address }
      | { maker: Address; signer: Address; signatureType: OrderSignatureType; nonce: bigint }
    ),
): Order {
  const parties =
    "address" in args
      ? { maker: getAddress(args.address), signer: getAddress(args.address), signatureType: 0, nonce: BigInt(0) }
      : { maker: getAddress(args.maker), signer: getAddress(args.signer), signatureType: args.signatureType, nonce: args.nonce };
  const sizeE6 = parseUnits(args.amount.toFixed(6), 6);
  const { makerAmount, takerAmount } = limitAmountsE6(args.side, sizeE6, args.price);
  return {
    salt: randomSalt(),
    maker: parties.maker,
    signer: parties.signer,
    taker: zeroAddress,
    tokenId: BigInt(args.tokenId),
    makerAmount,
    takerAmount,
    // BigInt(0), not 0n: the web compiles to ES2017.
    expiration: BigInt(0),
    nonce: parties.nonce,
    feeRateBps: BigInt(0),
    side: args.side === "BUY" ? Side.BUY : Side.SELL,
    // The sdk enum's values are exactly 0 | 2 | 3 here.
    signatureType: parties.signatureType as Order["signatureType"],
    signature: "0x",
  };
}

/// `buildLimitOrder` for the signer's trading account: its maker, signer and
/// signature type, and the exchange's current nonce for that maker.
export async function buildLimitOrderFor(signer: ReadySigner, terms: LimitTerms): Promise<Order> {
  const parties = orderParties(signer.tradingAccount);
  const nonce = await readOrderNonce(signer, parties.maker);
  return buildLimitOrder({ ...terms, ...parties, nonce });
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

/// Sign a limit order as the owner (`eth_signTypedData_v4` in a provider
/// wallet, a local signature for the Verex wallet), over the active
/// exchange's domain. For type 3 this is the owner's signature over the raw
/// order digest, which the account accepts through ERC-1271.
export async function signLimitOrder(signer: ReadySigner, order: Order): Promise<Order> {
  return signOrder(order, signer.domain, signer.walletClient);
}

/// A signed cancel for DELETE /orders/:id, by the owner. The deadline sits
/// well inside the API's 600 s window, to absorb clock skew. Pass the order's
/// own `exchange` (OpenOrder.exchange) when it may differ from the active one;
/// the API verifies against the order's exchange.
export async function signCancel(signer: ReadySigner, orderId: string, opts: { exchange?: string | null } = {}) {
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
  const signature = await signCancelOrder({ orderId, deadline }, domainFor(signer, opts.exchange), signer.walletClient);
  return { signature, deadline: deadline.toString(), address: signer.owner.address };
}
