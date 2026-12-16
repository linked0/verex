// Design A in the browser: EIP-7702 at the same address (spec dec-02 §2.3,
// WP11). The pieces lib/wallet-kinds/k7702.ts puts together:
//
//  · P1, a provider wallet (MetaMask, the Jayverse Wallet after P5): ask
//    `wallet_getCapabilities` whether it can batch atomically (no popup), and
//    set up with ONE `wallet_sendCalls` {atomicRequired: true} of
//    jUSD.approve(exchange, max) + CTF.setApprovalForAll(exchange, true). The
//    wallet upgrades the account to MetaMask's EIP7702StatelessDeleGator in
//    that same transaction and pays its gas.
//  · P2, the Verex wallet (a browser key with 0 ETH): sign the 7702
//    authorization (for the fork's or the devnet's chain id, never 0; the
//    user's own nonce; no `executor: 'self'`, because the relayer sends it)
//    and the pinned delegations, and let the relayer send them (lib/api.ts
//    relay7702*).
//
// The browser signs only Verex's three delegation templates (@verex/sdk
// buildTemplate: root authority, salt 0, delegate = the relayer). Anything
// else — a tampered spender, target, delegate or collateral — is refused
// before the key is touched (`signPinnedDelegation`). The API checks the same
// templates again before it relays anything.
//
// Loaded only with the self-custody components (lib/wallet-kinds), so the sdk
// stays out of a demo wallet's bundle. ES2017 target: no bigint literals.

import {
  encodeFunctionData,
  getAddress,
  isAddress,
  maxUint256,
  parseAbi,
  recoverTypedDataAddress,
  toHex,
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  type SignedAuthorization,
  type WalletClient,
} from "viem";
import {
  DELEGATOR_7702,
  buildTemplate,
  delegateOf,
  delegationTypedData,
  templateMismatch,
  type Delegation,
  type DelegationTemplateKind,
  type DelegationTemplateParams,
  type SignedDelegation,
} from "@verex/sdk";
import type { ApiConfig } from "@/lib/api";
import { LOCAL_DELEGATIONS_PREFIX } from "@/lib/local-wallet";
import { smartWalletConfig } from "@/lib/trading-account";
import type { ApprovalStep, AtomicStatus } from "@/lib/wallet-kinds/types";
import { walletErrorCode, type Eip1193Provider } from "@/lib/wallets";

/// The Sepolia fork's chain id.
export const SEPOLIA_FORK_CHAIN_ID = 11155111;

/// The chains the MetaMask v1.3.0 contracts Verex uses are on: the Sepolia
/// fork, and the Jayverse devnet (313370), itself a fork of Sepolia, so the
/// same DeleGator and DelegationManager sit at the same addresses (spec
/// dec-02 §9.0). The API serves `/config.smartAccount` on these chains only.
/// Every authorization and delegation is signed for one of them, never for
/// any other chain (and never 0).
export const SMART_ACCOUNT_CHAIN_IDS: readonly number[] = [SEPOLIA_FORK_CHAIN_ID, 313370];

const smartAccountChain = (chainId: number) => SMART_ACCOUNT_CHAIN_IDS.includes(chainId);

const SIG65_RE = /^0x[0-9a-fA-F]{130}$/;

const same = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toLowerCase() === b.toLowerCase();

/// The browser refused to sign: the thing put in front of the key is not
/// one of Verex's templates, or not for Verex's chain or DeleGator.
export class DelegationRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DelegationRefusedError";
  }
}

// ── The account's code ──────────────────────────────────────────────────────

export type DelegationState = {
  code: Hex | undefined;
  /// The 7702 delegate when the code is a designator, else null.
  delegate: Address | null;
  /// No code at all: a plain EOA.
  empty: boolean;
  /// Delegated to the expected DeleGator (`0xef0100 ‖ 0x63c0…`).
  upgraded: boolean;
  /// Any other code: another delegate, or a contract.
  foreign: boolean;
};

/// What `address` carries: nothing, Verex's DeleGator, or something else.
export async function readDelegation(
  publicClient: Pick<PublicClient, "getCode">,
  address: Address,
  expected: Address = DELEGATOR_7702,
): Promise<DelegationState> {
  const code = await publicClient.getCode({ address });
  const empty = code === undefined || code === "0x";
  const delegate = empty ? null : delegateOf(code);
  const upgraded = delegate !== null && same(delegate, expected);
  return { code, delegate, empty, upgraded, foreign: !empty && !upgraded };
}

// ── EIP-5792: can the provider batch atomically? ────────────────────────────

/// -32601 / 4200: no such method; 4100: the wallet won't answer for this
/// account (the Jayverse Wallet: locked or another address); 5760: atomic
/// batches unsupported. All mean "send the approvals one by one".
const CAPABILITY_UNSUPPORTED = new Set([-32601, 4100, 4200, 5760]);
/// What `wallet_sendCalls` answers when it can't batch after all (5710: not
/// this chain; 5750: the user declined the account upgrade, so the wallet
/// can't batch for this account; 5760: atomic batches unsupported). Each
/// falls back to the two plain approvals. 4100 is left out on purpose: the
/// two-transaction path would hit the same refusal. A plain user rejection
/// (4001) stays an error.
const SEND_CALLS_UNSUPPORTED = new Set([-32601, 4200, 5710, 5750, 5760]);

/// The `atomic` status for `chainId` in a `wallet_getCapabilities` answer.
/// Keys are hex chain ids ("0xaa36a7", any letter case); "0x0" holds
/// chain-agnostic capabilities. A wallet from before EIP-5792's `atomic`
/// says `atomicBatch: {supported: true}`. An answer with nothing usable for
/// this chain means no batching; one that isn't an object means "not known".
export function parseAtomicStatus(raw: unknown, chainId: number): AtomicStatus | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>);
  const forChain = (id: number) => entries.find(([k]) => /^0x[0-9a-fA-F]+$/.test(k) && Number(k) === id)?.[1];
  for (const entry of [forChain(chainId), forChain(0)]) {
    if (!entry || typeof entry !== "object") continue;
    const caps = entry as { atomic?: { status?: unknown }; atomicBatch?: { supported?: unknown } };
    const status = caps.atomic?.status;
    if (status === "ready" || status === "supported" || status === "unsupported") return status;
    if (caps.atomicBatch?.supported === true) return "supported";
  }
  return "unsupported";
}

const CAPABILITY_TTL_MS = 5_000;
const capabilityCache = new WeakMap<object, Map<string, { at: number; value: Promise<AtomicStatus | undefined> }>>();

async function askCapabilities(provider: Eip1193Provider, owner: Address, chainId: number): Promise<AtomicStatus | undefined> {
  try {
    const raw = await provider.request({ method: "wallet_getCapabilities", params: [owner, [toHex(chainId)]] });
    return parseAtomicStatus(raw, chainId);
  } catch (e) {
    const code = walletErrorCode(e);
    return code !== undefined && CAPABILITY_UNSUPPORTED.has(code) ? "unsupported" : undefined;
  }
}

/// The provider's atomic-batch status for `owner` on `chainId` (EIP-5792
/// `wallet_getCapabilities`; no popup). `ready`: it will upgrade the account
/// in its first batch; `supported`: already upgraded; `unsupported` or
/// undefined: approve one transaction at a time. Answers are kept for a few
/// seconds, because the trade panel re-checks on every settlement.
export function atomicCapability(
  provider: Eip1193Provider,
  owner: Address,
  chainId: number,
): Promise<AtomicStatus | undefined> {
  const key = `${owner.toLowerCase()}:${chainId}`;
  let byProvider = capabilityCache.get(provider);
  if (!byProvider) {
    byProvider = new Map();
    capabilityCache.set(provider, byProvider);
  }
  const hit = byProvider.get(key);
  if (hit && Date.now() - hit.at < CAPABILITY_TTL_MS) return hit.value;
  const value = askCapabilities(provider, owner, chainId);
  byProvider.set(key, { at: Date.now(), value });
  return value;
}

/// `wallet_sendCalls` refused to batch: fall back to separate transactions.
export function isAtomicUnsupportedError(e: unknown): boolean {
  const code = walletErrorCode(e);
  if (code !== undefined && SEND_CALLS_UNSUPPORTED.has(code)) return true;
  // viem names these when the wallet's error has no standard code.
  for (let c: any = e, depth = 0; c && depth < 5; c = c.cause, depth++) {
    if (c.name === "AtomicityNotSupportedError" || c.name === "MethodNotFoundRpcError" || c.name === "MethodNotSupportedRpcError") {
      return true;
    }
  }
  return false;
}

// ── P1: one atomic batch from the provider wallet ───────────────────────────

const TOKEN_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
]);

export type BatchCall = { to: Address; data: Hex };

/// The setup's calls for the missing `steps`, in that order:
/// jUSD.approve(exchange, max) and CTF.setApprovalForAll(exchange, true).
export function approvalCalls(
  config: { jusd: Address; ctf: Address; exchange: Address },
  steps: readonly ApprovalStep[] = ["jusd", "ctf"],
): BatchCall[] {
  return steps.map((step) =>
    step === "jusd"
      ? { to: getAddress(config.jusd), data: encodeFunctionData({ abi: TOKEN_ABI, functionName: "approve", args: [getAddress(config.exchange), maxUint256] }) }
      : { to: getAddress(config.ctf), data: encodeFunctionData({ abi: TOKEN_ABI, functionName: "setApprovalForAll", args: [getAddress(config.exchange), true] }) },
  );
}

/// Send `calls` as one atomic batch (`wallet_sendCalls`, atomicRequired) and
/// wait until the wallet reports it mined. A wallet that can upgrade the
/// account (atomic `ready`) does so in this same transaction. Throws when the
/// batch fails or reverts; `onPending` runs once the wallet accepted it.
export async function setupViaSendCalls(args: {
  walletClient: WalletClient;
  calls: readonly BatchCall[];
  onPending?: () => void;
  timeoutMs?: number;
}): Promise<{ id: string; txHash: Hex | null }> {
  const { walletClient, calls } = args;
  const account = walletClient.account;
  if (!account) throw new Error("the wallet client has no account");
  if (calls.length === 0) throw new Error("nothing to send");
  const { id } = await walletClient.sendCalls({
    account,
    chain: walletClient.chain,
    calls: calls.map((c) => ({ to: c.to, data: c.data })),
    forceAtomic: true,
  });
  args.onPending?.();
  const result = await walletClient.waitForCallsStatus({ id, timeout: args.timeoutMs ?? 120_000, pollingInterval: 1_000 });
  const receipts = result.receipts ?? [];
  if (result.status !== "success" || receipts.some((r) => r.status !== "success")) {
    throw new Error(`the wallet's batch ${id} did not go through (status ${result.status ?? result.statusCode})`);
  }
  const txHash = receipts.find((r) => typeof r.transactionHash === "string")?.transactionHash ?? null;
  return { id, txHash };
}

// ── P2: what the Verex wallet's key signs ───────────────────────────────────

/// The 7702 authorization that upgrades the Verex wallet to Verex's DeleGator,
/// for the relayer to carry. It is signed only for a SMART_ACCOUNT_CHAIN_IDS
/// chain (never 0, which every chain would accept) and only for
/// EIP7702StatelessDeleGator, with the user's next nonce: the relayer sends
/// the transaction, so the user's nonce is not bumped first (no
/// `executor: 'self'`).
export async function signUpgradeAuthorization(args: {
  account: Pick<LocalAccount, "address" | "signAuthorization">;
  publicClient: Pick<PublicClient, "getTransactionCount">;
  chainId: number;
  delegator?: Address;
}): Promise<SignedAuthorization> {
  const { account, chainId } = args;
  if (chainId === 0) {
    throw new DelegationRefusedError("a 7702 authorization for chainId 0 is valid on every chain — refusing to sign it");
  }
  if (!smartAccountChain(chainId)) {
    throw new DelegationRefusedError(
      `Verex signs 7702 authorizations only for chain ${SMART_ACCOUNT_CHAIN_IDS.join(" or ")}, not ${chainId}`,
    );
  }
  const delegator = args.delegator ?? DELEGATOR_7702;
  if (!same(delegator, DELEGATOR_7702)) {
    throw new DelegationRefusedError(`refusing to delegate to ${delegator}: Verex's smart account is ${DELEGATOR_7702}`);
  }
  if (!account.signAuthorization) throw new Error("this account can't sign a 7702 authorization");
  const nonce = await args.publicClient.getTransactionCount({ address: account.address, blockTag: "pending" });
  return account.signAuthorization({ contractAddress: DELEGATOR_7702, chainId, nonce });
}

/// The authorization as POST /relayer/7702/setup takes it (no deprecated `v`).
export function authorizationToWire(a: SignedAuthorization) {
  return { address: a.address, chainId: a.chainId, nonce: a.nonce, r: a.r, s: a.s, yParity: a.yParity };
}

/// The template parameters for `user`, from `/config`: delegate = the
/// relayer, the active exchange as the approvals' spender. Refuses a config
/// that contradicts itself — an `exchange` that isn't the active one of
/// `exchanges`, or a relayer that is one of the other parties.
export function pinnedTemplateParams(config: ApiConfig, user: Address): DelegationTemplateParams {
  const relayer = smartWalletConfig(config).relayer?.address;
  if (!relayer) throw new DelegationRefusedError("the API offers no relayer, so there is nothing to delegate to");
  const addr = (v: unknown, what: string): Address => {
    if (typeof v !== "string" || !isAddress(v, { strict: false })) throw new DelegationRefusedError(`/config has no ${what}`);
    return getAddress(v);
  };
  const jusd = addr(config.jusd, "jUSD");
  const ctf = addr(config.ctf, "CTF");
  const exchange = addr(config.exchange, "exchange");
  if (config.exchanges) {
    const active = config.activeExchange === "erc1271" ? config.exchanges.erc1271 : config.exchanges.legacy;
    if (!same(active, exchange)) {
      throw new DelegationRefusedError(`refusing to approve ${exchange}: it is not the active exchange in /config.exchanges`);
    }
  }
  const delegator = addr(user, "user");
  const parties: [string, Address][] = [["the user", delegator], ["jUSD", jusd], ["the CTF", ctf], ["the exchange", exchange]];
  for (const [name, a] of parties) {
    if (same(relayer, a)) throw new DelegationRefusedError(`the relayer can't be ${name}`);
  }
  return { delegator, delegate: relayer, jusd, ctf, exchange };
}

/// Sign `delegation` with the Verex wallet's key — only if it is exactly the
/// `kind` template for `params` (@verex/sdk templateMismatch: delegate,
/// delegator, authority, salt and every caveat's enforcer and terms). What is
/// signed is the template rebuilt from `params`, never the object passed in.
export async function signPinnedDelegation(args: {
  account: Pick<LocalAccount, "address" | "signTypedData">;
  delegation: Delegation;
  kind: DelegationTemplateKind;
  params: DelegationTemplateParams;
  chainId: number;
}): Promise<SignedDelegation> {
  const { account, kind, params, chainId } = args;
  if (!smartAccountChain(chainId)) {
    throw new DelegationRefusedError(`Verex signs delegations only for chain ${SMART_ACCOUNT_CHAIN_IDS.join(" or ")}, not ${chainId}`);
  }
  if (!same(params.delegator, account.address)) {
    throw new DelegationRefusedError(`the delegator ${params.delegator} is not this key's address ${account.address}`);
  }
  const why = templateMismatch(args.delegation, kind, params);
  if (why) throw new DelegationRefusedError(`refusing to sign a ${kind} delegation that isn't Verex's template: ${why}`);
  const exact = buildTemplate(kind, params);
  const signature = await account.signTypedData(delegationTypedData(exact, chainId));
  return { ...exact, signature };
}

// ── The redeem delegation, kept in this browser ─────────────────────────────

/// `verex-local-delegations:<U>:<exchange>` (local-wallet.ts drops these
/// when the key is forgotten or replaced).
export const localDelegationKey = (user: Address, exchange: Address) =>
  `${LOCAL_DELEGATIONS_PREFIX}${getAddress(user)}:${getAddress(exchange)}`;

type StoredDelegations = { v: 1; chainId: number; redeem: SignedDelegation };

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // storage disabled by the browser
  }
}

/// The stored redeem delegation for `params`, or null when there is none or
/// it no longer fits: another relayer, another chain, a tampered entry, or a
/// signature that doesn't recover to the user.
export async function readStoredRedeemDelegation(
  params: DelegationTemplateParams,
  chainId: number,
): Promise<SignedDelegation | null> {
  let parsed: Partial<StoredDelegations> | null = null;
  try {
    const raw = storage()?.getItem(localDelegationKey(params.delegator, params.exchange));
    parsed = raw ? (JSON.parse(raw) as Partial<StoredDelegations>) : null;
  } catch {
    return null;
  }
  if (!parsed || parsed.v !== 1 || parsed.chainId !== chainId || !parsed.redeem) return null;
  if (templateMismatch(parsed.redeem, "redeem", params) !== null) return null;
  const signature = parsed.redeem.signature;
  if (typeof signature !== "string" || !SIG65_RE.test(signature)) return null;
  const rebuilt: SignedDelegation = { ...buildTemplate("redeem", params), signature: signature as Hex };
  try {
    const signer = await recoverTypedDataAddress({ ...delegationTypedData(rebuilt, chainId), signature: rebuilt.signature });
    return same(signer, params.delegator) ? rebuilt : null;
  } catch {
    return null;
  }
}

function storeRedeemDelegation(params: DelegationTemplateParams, chainId: number, redeem: SignedDelegation) {
  const value: StoredDelegations = { v: 1, chainId, redeem };
  try {
    storage()?.setItem(localDelegationKey(params.delegator, params.exchange), JSON.stringify(value));
  } catch {
    // Best effort: without storage the key simply signs it again next time.
  }
}

/// The signed redeem delegation for `params`: the stored one when it still
/// fits, else freshly signed (the key is in this browser; no prompt) and
/// stored under `verex-local-delegations:<U>:<exchange>`.
export async function ensureRedeemDelegation(args: {
  account: Pick<LocalAccount, "address" | "signTypedData">;
  params: DelegationTemplateParams;
  chainId: number;
}): Promise<SignedDelegation> {
  const stored = await readStoredRedeemDelegation(args.params, args.chainId);
  if (stored) return stored;
  const signed = await signPinnedDelegation({
    account: args.account,
    delegation: buildTemplate("redeem", args.params),
    kind: "redeem",
    params: args.params,
    chainId: args.chainId,
  });
  storeRedeemDelegation(args.params, args.chainId, signed);
  return signed;
}
