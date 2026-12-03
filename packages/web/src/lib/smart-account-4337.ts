// Design C's ERC-4337 account in the browser (spec dec-02 §2.5, §3 WP13): the
// owner's MetaMask HybridDeleGator (SimpleFactory, deployParams [owner, [],
// [], []], salt "0x", EntryPoint v0.7), and UserOperations sent through the
// API's proxies (/backend/aa/bundler, /backend/aa/paymaster).
//
// Why not the kit's `toMetaMaskSmartAccount`: in kit 1.7.0 it calls
// `trackSmartAccountsKitFunctionCall("toMetaMaskSmartAccount", …)`, which
// bootstraps the kit's analytics and POSTs to mm-sdk-analytics.api.cx.metamask.io
// unless DO_NOT_TRACK/CI is set in process.env or navigator/window.doNotTrack
// is "1" — none of which a page can set for its users. So the account is
// built with viem's `toSmartAccount` from the kit's pure `/utils` entry
// (getCounterfactualAccountData, encodeCallsForCaller), which tracks nothing
// — the same choice packages/api/src/aa-account.ts made. The UserOp typed data
// and the EOA stub signature are the kit's own (copied below and pinned by the
// WP13 golden check against toMetaMaskSmartAccount run with DO_NOT_TRACK=1).
//
// Loaded only through dynamic imports — by lib/wallet-kinds/aa4337.ts (the
// UserOps) and by lib/trading-account.ts (`hybridAddressFor`, the 4337
// address) — and it imports the kit's `/utils` dynamically too: neither
// reaches a page that never trades from a smart account. Nothing in the web
// loads the kit's main entry (test/trading-account.test.ts scans for it).

import { getAddress, hexToBigInt, http, parseAbi, type Address, type Hex, type LocalAccount, type PublicClient, type WalletClient } from "viem";
import {
  createBundlerClient,
  createPaymasterClient,
  entryPoint07Abi,
  toPackedUserOperation,
  toSmartAccount,
  type SmartAccount,
  type UserOperation,
} from "viem/account-abstraction";
import type { Implementation } from "@metamask/smart-accounts-kit";
import { ENTRY_POINT_07, HYBRID_IMPL, SIMPLE_FACTORY } from "@verex/sdk";

/// The three contracts a Hybrid account needs. `/config.smartAccount` wins;
/// the SDK's fork constants are the fallback.
export type AaEnv = { entryPoint: Address; simpleFactory: Address; hybridImpl: Address };

export const DEFAULT_AA_ENV: AaEnv = { entryPoint: ENTRY_POINT_07, simpleFactory: SIMPLE_FACTORY, hybridImpl: HYBRID_IMPL };

export function aaEnvFrom(smartAccount: { entryPoint?: string; simpleFactory?: string; hybridImpl?: string } | null | undefined): AaEnv {
  const pick = (v: string | undefined, d: Address) => (typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) ? getAddress(v) : d);
  return {
    entryPoint: pick(smartAccount?.entryPoint, DEFAULT_AA_ENV.entryPoint),
    simpleFactory: pick(smartAccount?.simpleFactory, DEFAULT_AA_ENV.simpleFactory),
    hybridImpl: pick(smartAccount?.hybridImpl, DEFAULT_AA_ENV.hybridImpl),
  };
}

/// The kit's SIGNABLE_USER_OP_TYPED_DATA: the owner signs the packed op plus
/// the EntryPoint, under the account's own domain ("HybridDeleGator", "1").
export const HYBRID_USER_OP_TYPES = {
  PackedUserOperation: [
    { name: "sender", type: "address" },
    { name: "nonce", type: "uint256" },
    { name: "initCode", type: "bytes" },
    { name: "callData", type: "bytes" },
    { name: "accountGasLimits", type: "bytes32" },
    { name: "preVerificationGas", type: "uint256" },
    { name: "gasFees", type: "bytes32" },
    { name: "paymasterAndData", type: "bytes" },
    { name: "entryPoint", type: "address" },
  ],
} as const;

/// The kit's EOA stub signature for gas estimation (r = 1, s = 1, v = 27).
export const HYBRID_STUB_SIGNATURE: Hex =
  "0x000000000000000000000000000000000000000000000000000000000000000100000000000000000000000000000000000000000000000000000000000000011b";

const GET_NONCE_ABI = parseAbi(["function getNonce(address sender, uint192 key) view returns (uint256)"]);

/// The owner's account for the Hybrid's (counterfactual) address and its
/// deploy data. Offline.
export async function counterfactualHybrid(owner: Address, env: AaEnv = DEFAULT_AA_ENV): Promise<{ address: Address; factory: Address; factoryData: Hex }> {
  const { getCounterfactualAccountData } = await import("@metamask/smart-accounts-kit/utils");
  const { address, factoryData } = await getCounterfactualAccountData({
    factory: env.simpleFactory,
    implementations: { HybridDeleGatorImpl: env.hybridImpl } as Parameters<typeof getCounterfactualAccountData>[0]["implementations"],
    implementation: "Hybrid" as Implementation.Hybrid,
    deployParams: [getAddress(owner), [], [], []],
    deploySalt: "0x",
  });
  return { address: getAddress(address), factory: env.simpleFactory, factoryData };
}

/// Who signs for the account: the owner's wallet client (a provider wallet:
/// eth_signTypedData_v4 / personal_sign) or the Verex wallet's local account.
export type HybridOwnerSigner = { kind: "wallet"; client: WalletClient } | { kind: "local"; account: LocalAccount };

type TypedDataArgs = Parameters<LocalAccount["signTypedData"]>[0];
type MessageArg = Parameters<LocalAccount["signMessage"]>[0]["message"];

/// The signer for a wallet client from `readySigner` (its account is the owner).
export function ownerSignerFrom(walletClient: WalletClient): HybridOwnerSigner {
  const account = walletClient.account;
  if (account && account.type === "local") return { kind: "local", account: account as LocalAccount };
  return { kind: "wallet", client: walletClient };
}

function ownerOf(signer: HybridOwnerSigner): Address {
  if (signer.kind === "local") return signer.account.address;
  if (!signer.client.account) throw new Error("the owner's wallet client has no account");
  return signer.client.account.address;
}

function signTypedDataAs(signer: HybridOwnerSigner, td: TypedDataArgs): Promise<Hex> {
  if (signer.kind === "local") return signer.account.signTypedData(td);
  return signer.client.signTypedData({ ...(td as any), account: signer.client.account! });
}

function signMessageAs(signer: HybridOwnerSigner, message: MessageArg): Promise<Hex> {
  if (signer.kind === "local") return signer.account.signMessage({ message });
  return signer.client.signMessage({ message, account: signer.client.account! });
}

/// The owner's HybridDeleGator as a viem SmartAccount. `client` reads the
/// chain (nonce, code) and must be on Verex's chain; `signer` is the owner.
/// Nonces use key 0 (sequential), so one UserOp at a time per account.
export async function hybridAccount(args: {
  client: PublicClient;
  owner: Address;
  signer: HybridOwnerSigner;
  env?: AaEnv;
}): Promise<SmartAccount> {
  const env = args.env ?? DEFAULT_AA_ENV;
  const owner = getAddress(args.owner);
  if (ownerOf(args.signer).toLowerCase() !== owner.toLowerCase()) {
    throw new Error(`the signer ${ownerOf(args.signer)} is not the account's owner ${owner}`);
  }
  const chainId = args.client.chain?.id ?? (await args.client.getChainId());
  const { address, factory, factoryData } = await counterfactualHybrid(owner, env);
  const { encodeCallsForCaller } = await import("@metamask/smart-accounts-kit/utils");

  return toSmartAccount({
    client: args.client,
    entryPoint: { abi: entryPoint07Abi, address: env.entryPoint, version: "0.7" },
    getAddress: async () => address,
    getFactoryArgs: async () => ({ factory, factoryData }),
    encodeCalls: (calls) => encodeCallsForCaller(address, calls),
    getNonce: async () =>
      args.client.readContract({ address: env.entryPoint, abi: GET_NONCE_ABI, functionName: "getNonce", args: [address, BigInt(0)] }),
    getStubSignature: async () => HYBRID_STUB_SIGNATURE,
    // Hybrid's isValidSignature takes the owner's plain ECDSA over the hash.
    signMessage: async ({ message }) => signMessageAs(args.signer, message),
    signTypedData: async (td) => signTypedDataAs(args.signer, td as TypedDataArgs),
    signUserOperation: async (params) => {
      const { chainId: opChainId, ...userOp } = params as typeof params & { chainId?: number };
      const packed = toPackedUserOperation({ ...(userOp as UserOperation<"0.7">), sender: address, signature: "0x" });
      return signTypedDataAs(args.signer, {
        domain: { name: "HybridDeleGator", version: "1", chainId: opChainId ?? chainId, verifyingContract: address },
        types: HYBRID_USER_OP_TYPES,
        primaryType: "PackedUserOperation",
        message: { ...packed, entryPoint: env.entryPoint },
      } as TypedDataArgs);
    },
  });
}

export type UserOpCall = { to: Address; data: Hex; value?: bigint };

export type UserOpResult = {
  userOpHash: Hex;
  /// The bundle transaction that mined it (EntryPoint.handleOps).
  transactionHash: Hex;
  /// The account's calls ran without reverting.
  success: boolean;
  reason?: string;
};

type GasPriceTier = { maxFeePerGas: Hex; maxPriorityFeePerGas: Hex };

/// Send `calls` as one UserOperation from `account`, sponsored by Verex's
/// paymaster (context {owner}), through the API's bundler proxy, and wait for
/// it to mine. Fees come from pimlico_getUserOperationGasPrice ("fast").
/// `onSent` fires with the userOpHash once the bundler has accepted the op.
export async function sendUserOp(args: {
  account: SmartAccount;
  client: PublicClient;
  owner: Address;
  bundlerUrl: string;
  paymasterUrl: string;
  calls: readonly UserOpCall[];
  onSent?: (userOpHash: Hex) => void;
  timeoutMs?: number;
}): Promise<UserOpResult> {
  const bundler = createBundlerClient({
    account: args.account,
    client: args.client,
    transport: http(args.bundlerUrl, { retryCount: 0 }),
    paymaster: createPaymasterClient({ transport: http(args.paymasterUrl, { retryCount: 0 }) }),
    paymasterContext: { owner: getAddress(args.owner) },
    userOperation: {
      estimateFeesPerGas: async ({ bundlerClient }) => {
        const r = (await bundlerClient.request({ method: "pimlico_getUserOperationGasPrice" as any, params: [] as any })) as unknown as {
          fast: GasPriceTier;
        };
        return { maxFeePerGas: hexToBigInt(r.fast.maxFeePerGas), maxPriorityFeePerGas: hexToBigInt(r.fast.maxPriorityFeePerGas) };
      },
    },
  });
  const userOpHash = await bundler.sendUserOperation({
    calls: args.calls.map((c) => ({ to: c.to, data: c.data, value: c.value ?? BigInt(0) })),
  });
  args.onSent?.(userOpHash);
  const receipt = await bundler.waitForUserOperationReceipt({ hash: userOpHash, timeout: args.timeoutMs ?? 120_000 });
  return {
    userOpHash,
    transactionHash: receipt.receipt.transactionHash,
    success: receipt.success,
    ...(receipt.reason ? { reason: receipt.reason } : {}),
  };
}
