import { concat, getAddress, isHex } from "viem";
import type { Address, Hex } from "./types";

// Smart-account contracts already deployed on the Sepolia fork (chain id
// 11155111). MetaMask's canonical v1.3.0 delegation framework, ERC-4337
// EntryPoint v0.7 and Safe 1.3.0; every address below was checked with
// getCode on :8545 and, for the MetaMask set, against
// `@metamask/smart-accounts-kit@1.7.0`'s `getSmartAccountsEnvironment(11155111)`
// (see test/delegation.test.ts).

/// MetaMask `EIP7702StatelessDeleGator` v1.3.0: the only 7702 delegate Verex
/// accepts for a type-0 maker (design A).
export const DELEGATOR_7702: Address = "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B";

/// MetaMask `DelegationManager` v1.3.0. Verifying contract of every delegation
/// (`delegation.ts`) and the `to` of every relayed `redeemDelegations`.
export const DELEGATION_MANAGER: Address = "0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3";

/// ERC-4337 EntryPoint v0.7 (design C).
export const ENTRY_POINT_07: Address = "0x0000000071727De22E5E9d8BAf0edAc6f37da032";

/// MetaMask `HybridDeleGator` v1.3.0 implementation (design C accounts).
export const HYBRID_IMPL: Address = "0x48dBe696A4D990079e039489bA2053B36E8FFEC4";

/// MetaMask `SimpleFactory` v1.3.0, which deploys HybridDeleGator proxies.
export const SIMPLE_FACTORY: Address = "0x69Aa2f9fe1572F1B640E1bbc512f5c3a734fc77c";

/// The v1.3.0 caveat enforcers Verex uses. Keys are the kit's
/// `environment.caveatEnforcers` names, so the two can be compared directly.
export const ENFORCERS = {
  AllowedTargetsEnforcer: "0x7F20f61b1f09b08D970938F6fa563634d65c4EeB",
  AllowedMethodsEnforcer: "0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5",
  AllowedCalldataEnforcer: "0xc2b0d624c1c4319760C96503BA27C347F3260f55",
  ExactCalldataEnforcer: "0x99F2e9bF15ce5eC84685604836F71aB835DBBdED",
  ValueLteEnforcer: "0x92Bf12322527cAA612fd31a0e810472BBB106A8F",
  ERC20TransferAmountEnforcer: "0xf100b0819427117EcF76Ed94B358B1A5b5C6D2Fc",
  TimestampEnforcer: "0x1046bb45C8d673d4ea75321280DB34899413c069",
  LimitedCallsEnforcer: "0x04658B29F6b82ed55274221a06Fc97D318E25416",
  NonceEnforcer: "0xDE4f2FAC4B3D87A1d9953Ca5FC09FCa7F366254f",
} as const satisfies Record<string, Address>;

/// Canonical Safe 1.3.0 `GnosisSafeL2` singleton (design B master copy).
export const SAFE_L2_130: Address = "0x3E5c63644E683549055b9Be8653de26E0B4CD36E";

/// Canonical Safe 1.3.0 `CompatibilityFallbackHandler` (answers the ERC-1155
/// receive hooks, so a Safe can hold outcome tokens).
export const SAFE_FALLBACK_130: Address = "0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4";

/// Canonical Safe 1.3.0 `MultiSendCallOnly` (410 bytes of code on :8545).
/// A SafeTx reaches it with `operation = 1` (delegatecall); every inner call
/// must be `operation = 0`.
export const MULTISEND_CALL_ONLY_130: Address = "0x40A2aCCbd92BCA938b02010E17A5b8929b49130D";

/// EIP-7702 delegation designator prefix: an upgraded EOA's code is exactly
/// `0xef0100 ‖ delegate` (23 bytes).
export const DESIGNATOR_PREFIX: Hex = "0xef0100";

/// The code an EOA carries once it is 7702-delegated to `delegate`.
export function designatorFor(delegate: Address): Hex {
  return concat([DESIGNATOR_PREFIX, getAddress(delegate)]).toLowerCase() as Hex;
}

function isEmptyCode(code: Hex | string | null | undefined): boolean {
  return code === undefined || code === null || code === "" || code === "0x";
}

/// The 7702 delegate of an account, read from its code (`getCode`), or null
/// when the code is empty or is not a delegation designator (a regular
/// contract, or garbage). The address is checksummed.
export function delegateOf(code: Hex | string | null | undefined): Address | null {
  if (isEmptyCode(code) || typeof code !== "string" || !isHex(code)) return null;
  const lower = code.toLowerCase();
  if (lower.length !== 2 + 23 * 2 || !lower.startsWith(DESIGNATOR_PREFIX)) return null;
  return getAddress(`0x${lower.slice(2 + 3 * 2)}`);
}

/// The type-0 maker rule: true for a plain EOA (no code; viem's `getCode`
/// returns `undefined` for that) or an EOA 7702-delegated to
/// `DELEGATOR_7702`. False for any other delegate and for contract code.
export function isAllowedEoaCode(code: Hex | string | null | undefined): boolean {
  if (isEmptyCode(code)) return true;
  const delegate = delegateOf(code);
  return delegate !== null && delegate.toLowerCase() === DELEGATOR_7702.toLowerCase();
}
