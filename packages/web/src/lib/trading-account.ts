// The trading account (spec dec-02 §2.2): who signs, and which address
// trades.
//
//   tradingAccount = {kind: 'eoa'|'7702'|'safe'|'4337', owner, address, …}
//
// Every signature comes from `owner` (the connected or Verex wallet). Orders,
// portfolio, open orders, faucet and redeem all key on `address`:
//
//   trade from │ kind      │ address                 │ order maker │ signer │ type
//   self       │ eoa, 7702 │ the owner               │ owner       │ owner  │ 0
//   safe       │ safe      │ exchange.getSafeAddress │ the Safe    │ owner  │ 2
//   4337       │ 4337      │ Hybrid counterfactual   │ the account │ account│ 3
//
// The pure part (kinds, parties, availability, the stored choice) is tested
// in test/trading-account.test.ts. The chain reads are injected
// (`ChainReads`), so the derivation is tested with fakes too.
//
// Loaded by WalletProvider on every page: viem only, never @verex/sdk
// statically. lib/smart-account-4337.ts (with the sdk and the kit's `/utils`
// entry, never its tracked main entry) comes in only through a dynamic
// import, in 4337 mode.

import {
  createPublicClient,
  defineChain,
  getAddress,
  http,
  isAddress,
  parseAbi,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import type { ApiConfig } from "@/lib/api";

/// MetaMask `EIP7702StatelessDeleGator` v1.3.0, the one 7702 delegate Verex
/// accepts. The same value as @verex/sdk's DELEGATOR_7702 (the test checks),
/// copied because the sdk stays out of the every-page bundle. `/config`'s
/// `smartAccount.delegator` wins when the API sends it.
export const DEFAULT_DELEGATOR_7702: Address = "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B";

const DESIGNATOR_PREFIX = "0xef0100";

export type TradeFrom = "self" | "safe" | "4337";
export const TRADE_FROM_MODES: readonly TradeFrom[] = ["self", "safe", "4337"];

export type TradingKind = "eoa" | "7702" | "safe" | "4337";

/// The wallet that signs. `provider`: an EIP-6963 extension (MetaMask,
/// Jayverse Wallet); `local`: the Verex wallet's browser key.
export type WalletOwner =
  | { kind: "provider"; rdns: string; address: Address }
  | { kind: "local"; address: Address };

export type TradingAccount = {
  kind: TradingKind;
  /// The EOA that signs everything for this account.
  owner: Address;
  /// The address that trades: the maker of its orders, the holder of its tokens.
  address: Address;
  /// eoa: always true. 7702: the owner's code is the expected designator
  /// (a Verex wallet that isn't upgraded yet is a 7702 account with
  /// `deployed: false`, which is what its setup fixes). safe / 4337: the
  /// account has code.
  deployed: boolean;
  /// The owner's 7702 delegate, when its code is a designator (any delegate;
  /// compare with the expected one before trusting it). Null otherwise.
  delegate: Address | null;
};

/// What the badge shows. `none`: demo wallet. `loading`: not read yet.
/// `plain`: an EOA with no code. `smart`: upgraded to the expected
/// delegator, or a deployed Safe / 4337 account. `unknown-delegate`: the
/// owner's code is anything else. `undeployed`: a Safe / 4337 account not
/// created yet. `error`: the chain couldn't be read.
export type SmartStatus = "none" | "loading" | "plain" | "smart" | "unknown-delegate" | "undeployed" | "error";

/// The exchange's SignatureType values Verex uses (sdk `SignatureType`).
export type OrderSignatureType = 0 | 2 | 3;

export function signatureTypeFor(kind: TradingKind): OrderSignatureType {
  switch (kind) {
    case "eoa":
    case "7702":
      return 0; // EOA: maker = signer, plain ECDSA (a 7702 account signs as itself)
    case "safe":
      return 2; // POLY_GNOSIS_SAFE: maker = the Safe, signer = its owner
    case "4337":
      return 3; // POLY_1271: maker = signer = the account, checked with isValidSignature
  }
}

/// The order's maker and signer fields and its signature type. The signature
/// itself always comes from `account.owner`; for type 3 the account then
/// vouches for it through ERC-1271.
export function orderParties(account: TradingAccount): {
  maker: Address;
  signer: Address;
  signatureType: OrderSignatureType;
} {
  const signatureType = signatureTypeFor(account.kind);
  switch (account.kind) {
    case "safe":
      return { maker: account.address, signer: account.owner, signatureType };
    case "4337":
      return { maker: account.address, signer: account.address, signatureType };
    default:
      return { maker: account.owner, signer: account.owner, signatureType };
  }
}

/// Who signs a cancel, and the `address` DELETE /orders/:id carries: always
/// the owner (spec §2.6: it must equal `order.owner`).
export const cancelAddress = (account: TradingAccount): Address => account.owner;

/// The 7702 delegate in `code`, or null when the code is empty or isn't a
/// delegation designator (`0xef0100 ‖ address`, 23 bytes).
export function delegateOfCode(code: Hex | string | null | undefined): Address | null {
  if (typeof code !== "string") return null;
  const lower = code.toLowerCase();
  if (lower.length !== 2 + 23 * 2 || !lower.startsWith(DESIGNATOR_PREFIX)) return null;
  const tail = `0x${lower.slice(2 + 3 * 2)}`;
  return isAddress(tail) ? getAddress(tail) : null;
}

const isEmptyCode = (code: Hex | string | null | undefined) =>
  code === undefined || code === null || code === "" || code === "0x";

const sameAddress = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/// The account an owner trades as itself, from the owner's code.
/// `code === undefined` means "not read" (status `loading`); pass
/// `readFailed` when the read threw (status `error`).
///
/// A provider wallet is `eoa` until it is upgraded to the expected delegator,
/// then `7702`. The Verex wallet is always `7702` — that is its design (P2) —
/// with `deployed` saying whether the upgrade has happened.
export function selfAccount(
  owner: WalletOwner,
  code: Hex | string | null | undefined,
  expectedDelegator: Address,
  readFailed = false,
): { account: TradingAccount; status: SmartStatus } {
  const base = { owner: owner.address, address: owner.address };
  const local = owner.kind === "local";
  if (readFailed || code === undefined) {
    return {
      account: { ...base, kind: local ? "7702" : "eoa", deployed: !local, delegate: null },
      status: readFailed ? "error" : "loading",
    };
  }
  if (isEmptyCode(code)) {
    return { account: { ...base, kind: local ? "7702" : "eoa", deployed: !local, delegate: null }, status: "plain" };
  }
  const delegate = delegateOfCode(code);
  if (delegate && sameAddress(delegate, expectedDelegator)) {
    return { account: { ...base, kind: "7702", deployed: true, delegate }, status: "smart" };
  }
  // A foreign delegate (anvil #0 and #6–#9 carry one) or contract code: still
  // usable to sell and to read, but the API refuses its BUY orders (§8 item 14).
  return { account: { ...base, kind: "eoa", deployed: true, delegate }, status: "unknown-delegate" };
}

// ── /config, read defensively ──────────────────────────────────────────────

/// The smart-wallet part of `/config`, with every missing or malformed field
/// read as null / false — an API from before WP9b sends none of them.
export type SmartWalletConfig = {
  chainId: number;
  rpcUrl: string | null;
  /// The active exchange (`/config.exchange`).
  exchange: Address | null;
  activeExchange: "legacy" | "erc1271";
  /// Non-zero only: Safe trading is off while it is null.
  safeFactory: Address | null;
  /// `activeExchange === 'erc1271'` and an `aa` block: the only time 4337 is offered.
  aaAvailable: boolean;
  delegator: Address;
  localWalletAllowed: boolean;
  relayer: { address: Address; enabled: boolean } | null;
};

const addressOrNull = (v: unknown): Address | null =>
  typeof v === "string" && isAddress(v) && !sameAddress(v, zeroAddress) ? getAddress(v) : null;

export function smartWalletConfig(config: ApiConfig | null | undefined): SmartWalletConfig {
  const c = (config ?? {}) as Partial<ApiConfig>;
  const activeExchange = c.activeExchange === "erc1271" ? "erc1271" : "legacy";
  const aa = c.aa && typeof c.aa === "object" ? c.aa : null;
  const relayerAddress = addressOrNull(c.relayer?.address);
  return {
    chainId: typeof c.chainId === "number" ? c.chainId : 0,
    rpcUrl: typeof c.rpcUrl === "string" && /^https?:\/\//.test(c.rpcUrl) ? c.rpcUrl : null,
    exchange: addressOrNull(c.exchange),
    activeExchange,
    safeFactory: addressOrNull(c.safeFactory),
    aaAvailable: activeExchange === "erc1271" && aa !== null,
    delegator: addressOrNull(c.smartAccount?.delegator) ?? DEFAULT_DELEGATOR_7702,
    localWalletAllowed: c.localWalletAllowed === true,
    relayer: relayerAddress ? { address: relayerAddress, enabled: c.relayer?.enabled === true } : null,
  };
}

/// A `/config` answer the web may act on. A failed fetch (getConfig's
/// browse-only fallback) and the API's own fallback (no ChainConfig row, a DB
/// blip) both say chainId 0 and offer nothing. Neither may replace a good
/// config: it would hide the Verex wallet, Safe and 4337 options and step an
/// active Verex wallet off to a demo wallet (wave 2 review).
export const isLiveConfig = (c: ApiConfig | null | undefined): c is ApiConfig =>
  !!c && typeof c.chainId === "number" && Number.isInteger(c.chainId) && c.chainId > 0;

/// How long to wait before fetching `/config` again after a failed answer:
/// 1 s, 2 s, 4 s, 8 s, 16 s, then every 30 s until one succeeds.
export function configRetryDelayMs(attempt: number): number {
  const n = Number.isFinite(attempt) ? Math.min(Math.max(0, Math.floor(attempt)), 5) : 5;
  return Math.min(30_000, 1_000 * 2 ** n);
}

export type TradeFromAvailability = Record<TradeFrom, boolean>;

/// Which "Trade from" options exist. Safe: a factory is set, and the
/// exchange's `getSafeAddress(owner)` didn't revert (`safeAddress` null);
/// `undefined` = not read yet, which counts as available so a saved Safe
/// choice doesn't flicker to "self" while it is read. 4337: only on the
/// ERC-1271 exchange with an AA block.
export function tradeFromAvailability(
  cfg: SmartWalletConfig,
  safeAddress: Address | null | undefined,
): TradeFromAvailability {
  return {
    self: true,
    safe: cfg.safeFactory !== null && safeAddress !== null,
    "4337": cfg.aaAvailable,
  };
}

/// The saved choice when it is still on offer, else "self". The saved choice
/// itself is kept, so it comes back when the option does (e.g. after the
/// exchange flips back).
export const effectiveTradeFrom = (stored: TradeFrom, available: TradeFromAvailability): TradeFrom =>
  available[stored] ? stored : "self";

// ── The saved "Trade from" choice, per owner (localStorage `verex-trade-from`) ──

export const TRADE_FROM_STORAGE = "verex-trade-from";

export const isTradeFrom = (v: unknown): v is TradeFrom => v === "self" || v === "safe" || v === "4337";

/// `{ <owner lowercase>: mode }`. Anything unreadable is ignored.
export function parseTradeFromMap(raw: string | null | undefined): Record<string, TradeFrom> {
  const out: Record<string, TradeFrom> = {};
  try {
    const parsed: unknown = JSON.parse(raw ?? "null");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (isAddress(k, { strict: false }) && isTradeFrom(v)) out[k.toLowerCase()] = v;
    }
  } catch {
    // Unreadable: no saved choices.
  }
  return out;
}

export const tradeFromFor = (map: Record<string, TradeFrom>, owner: Address | null | undefined): TradeFrom =>
  (owner && map[owner.toLowerCase()]) || "self";

export function withTradeFrom(
  map: Record<string, TradeFrom>,
  owner: Address,
  mode: TradeFrom,
): Record<string, TradeFrom> {
  const next = { ...map };
  if (mode === "self") delete next[owner.toLowerCase()];
  else next[owner.toLowerCase()] = mode;
  return next;
}

/// The summary cache key (spec: `ext:${owner}:${mode}`), so one account's
/// balance never shows under another.
export const ownerWalletKey = (owner: Address, mode: TradeFrom) => `ext:${getAddress(owner)}:${mode}`;

// ── Deriving the account from the chain ────────────────────────────────────

/// The reads the derivation needs. `safeAddress` answers null when Safe
/// trading is off (factory 0), the exchange's factory isn't the one
/// `/config` names, or `getSafeAddress` reverts.
export type ChainReads = {
  getCode(address: Address): Promise<Hex | undefined>;
  safeAddress(owner: Address): Promise<Address | null>;
  hybridAddress(owner: Address): Promise<Address>;
};

export type DerivedAccount = {
  /// The mode in effect: the saved one, or "self" when that isn't available.
  mode: TradeFrom;
  account: TradingAccount;
  status: SmartStatus;
  available: TradeFromAvailability;
  safeAddress: Address | null;
};

/// The trading account for `owner` trading as `stored`, read from the chain.
/// Never throws: a failed read degrades to "self" (Safe / 4337 address
/// unknown) or to status `error` (code unknown). `reads` null = no RPC to
/// read from: self only, status `error`.
export async function deriveTradingAccount(args: {
  owner: WalletOwner;
  stored: TradeFrom;
  cfg: SmartWalletConfig;
  reads: ChainReads | null;
}): Promise<DerivedAccount> {
  const { owner, cfg, reads } = args;
  let safeAddress: Address | null = null;
  if (cfg.safeFactory && reads) {
    safeAddress = await reads.safeAddress(owner.address).catch(() => null);
  }
  const available = tradeFromAvailability(cfg, safeAddress);
  let mode = effectiveTradeFrom(args.stored, available);

  if (mode === "safe" && safeAddress && reads) {
    let code: Hex | undefined;
    let failed = false;
    try {
      code = await reads.getCode(safeAddress);
    } catch {
      failed = true;
    }
    const deployed = !failed && !isEmptyCode(code);
    return {
      mode,
      account: { kind: "safe", owner: owner.address, address: safeAddress, deployed, delegate: null },
      status: failed ? "error" : deployed ? "smart" : "undeployed",
      available,
      safeAddress,
    };
  }

  if (mode === "4337" && reads) {
    try {
      const address = await reads.hybridAddress(owner.address);
      let code: Hex | undefined;
      let failed = false;
      try {
        code = await reads.getCode(address);
      } catch {
        failed = true;
      }
      const deployed = !failed && !isEmptyCode(code);
      return {
        mode,
        account: { kind: "4337", owner: owner.address, address, deployed, delegate: null },
        status: failed ? "error" : deployed ? "smart" : "undeployed",
        available,
        safeAddress,
      };
    } catch {
      // The kit couldn't derive the account (no environment for this chain,
      // or it failed to load): 4337 isn't usable here.
      available["4337"] = false;
    }
  }

  mode = "self";
  if (!reads) return { mode, ...selfAccount(owner, null, cfg.delegator, true), available, safeAddress };
  try {
    const code = await reads.getCode(owner.address);
    return { mode, ...selfAccount(owner, code ?? "0x", cfg.delegator), available, safeAddress };
  } catch {
    return { mode, ...selfAccount(owner, null, cfg.delegator, true), available, safeAddress };
  }
}

const SAFE_READ_ABI = parseAbi([
  "function getSafeFactory() view returns (address)",
  "function getSafeAddress(address _addr) view returns (address)",
]);

/// A read-only client on Verex's chain: `http(config.rpcUrl)`, **never** the
/// chain's default RPC (viem's Sepolia default is public Sepolia — web map
/// fact 16), and no retries, so an unreachable RPC fails fast.
export function verexReadClient(cfg: { chainId: number; rpcUrl: string }): PublicClient {
  const chain = defineChain({
    id: cfg.chainId,
    name: `Chain ${cfg.chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
  });
  return createPublicClient({ chain, transport: http(cfg.rpcUrl, { retryCount: 0 }) });
}

/// The HybridDeleGator account `owner` gets on SimpleFactory (spec T12:
/// deployParams [owner,[],[],[]], deploySalt "0x"), with the SDK's fork
/// contracts — the same derivation the API's intake checks (aa-account.ts).
/// Pure CREATE2 math, offline. It goes through lib/smart-account-4337.ts,
/// which uses only the kit's `/utils` entry: the kit's main entry
/// (`toMetaMaskSmartAccount`) posts usage analytics to MetaMask from the
/// browser, so it is never loaded. Imported on demand, only in 4337 mode.
export async function hybridAddressFor(owner: Address): Promise<Address> {
  const { counterfactualHybrid } = await import("@/lib/smart-account-4337");
  return (await counterfactualHybrid(getAddress(owner))).address;
}

/// The real reads, over `verexReadClient` (`testClient` replaces it in tests).
/// Every read first checks once that the RPC is on `cfg.chainId`. Null when
/// `/config` has no chain or RPC.
///
/// Safe is offered only when the exchange's own factory is non-zero AND is
/// the one `/config.safeFactory` advertises: a stale or mismatched config
/// (a `--redeploy-b`, a config mistake) would otherwise derive the Safe from
/// one factory while the API checks orders against another.
export function chainReads(cfg: SmartWalletConfig, testClient?: PublicClient): ChainReads | null {
  if (!cfg.chainId || !cfg.rpcUrl) return null;
  const client = testClient ?? verexReadClient({ chainId: cfg.chainId, rpcUrl: cfg.rpcUrl });
  let checked: Promise<void> | null = null;
  const onChain = () =>
    (checked ??= client.getChainId().then((id) => {
      if (id !== cfg.chainId) throw new Error(`the RPC is on chain ${id}, not ${cfg.chainId}`);
    }));
  return {
    async getCode(address) {
      await onChain();
      return client.getCode({ address });
    },
    async safeAddress(owner) {
      const exchange = cfg.exchange;
      if (!exchange || !cfg.safeFactory) return null;
      await onChain();
      try {
        const factory = await client.readContract({ address: exchange, abi: SAFE_READ_ABI, functionName: "getSafeFactory" });
        if (sameAddress(factory, zeroAddress) || !sameAddress(factory, cfg.safeFactory)) return null;
        const safe = await client.readContract({
          address: exchange,
          abi: SAFE_READ_ABI,
          functionName: "getSafeAddress",
          args: [owner],
        });
        return addressOrNull(safe);
      } catch {
        return null; // reverts while the factory is unset: no Safe option
      }
    },
    async hybridAddress(owner) {
      await onChain();
      return hybridAddressFor(owner);
    },
  };
}
