import {
  concat,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getAddress,
  isHex,
  keccak256,
  maxUint256,
  numberToHex,
  pad,
  parseAbi,
  toFunctionSelector,
  toHex,
  zeroHash,
} from "viem";
import { isSameAddress } from "./address";
import { DELEGATION_MANAGER, ENFORCERS } from "./smart-account";
import type { Address, Hex } from "./types";

// ERC-7710 delegations for MetaMask's v1.3.0 DelegationManager, hand-encoded
// with viem. `@metamask/smart-accounts-kit@1.7.0` is the byte-for-byte
// reference (test/delegation.test.ts); the SDK itself stays viem-only because
// it is vendored into rabbit.
//
// Verex signs only three fixed templates (design A, P2). Each one is a single
// root delegation from the user U to the relayer, redeemed in SingleDefault
// mode (the enforcers reject batch mode), and pinned so tightly that the
// relayer can do exactly one thing with it:
//   - jusdApprove: jUSD.approve(exchange, max)
//   - ctfApprove:  CTF.setApprovalForAll(exchange, true)
//   - redeem:      CTF.redeemPositions(jUSD, 0x0, <any condition>, <any sets>)

// ─────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────

/// One caveat. `terms` are signed; `args` are not (the redeemer may set them)
/// and none of Verex's enforcers read them. The kit fills `args` with "0x00",
/// and so does this module, to keep `encodeDelegations` byte-identical.
export interface Caveat {
  enforcer: Address;
  terms: Hex;
  args: Hex;
}

/// A delegation in the kit's JSON-safe shape: `salt` is hex, so the struct
/// survives JSON.stringify. `signature` is "0x" until signed.
export interface Delegation {
  delegate: Address;
  delegator: Address;
  authority: Hex;
  caveats: Caveat[];
  salt: Hex;
  signature: Hex;
}

/// A delegation carrying the delegator's EIP-712 signature over
/// `delegationTypedData(d, chainId)`.
export type SignedDelegation = Delegation & { signature: Hex };

/// One ERC-7579 execution.
export interface Execution {
  target: Address;
  value: bigint;
  callData: Hex;
}

export type DelegationTemplateKind = "jusdApprove" | "ctfApprove" | "redeem";

/// Everything a template depends on. `exchange` is ignored by `redeem`, whose
/// terms do not name it (so a redeem delegation survives an exchange flip).
export interface DelegationTemplateParams {
  delegator: Address;
  delegate: Address;
  jusd: Address;
  ctf: Address;
  exchange: Address;
}

/// Inputs of `executionFor`. `exchange` is needed by the two approvals,
/// `conditionId` by `redeem`.
export interface ExecutionParams {
  jusd: Address;
  ctf: Address;
  exchange?: Address;
  conditionId?: Hex;
}

// ─────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────

/// `authority` of a root delegation (no parent).
export const ROOT_AUTHORITY: Hex = "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";

/// ERC-7579 mode: single call, revert on failure. The only mode Verex uses.
export const MODE_SINGLE_DEFAULT: Hex = zeroHash;

/// EIP-712 types of a delegation, as the DelegationManager hashes them.
/// `args` and `signature` are not part of the signed struct.
export const DELEGATION_TYPES = {
  Delegation: [
    { name: "delegate", type: "address" },
    { name: "delegator", type: "address" },
    { name: "authority", type: "bytes32" },
    { name: "caveats", type: "Caveat[]" },
    { name: "salt", type: "uint256" },
  ],
  Caveat: [
    { name: "enforcer", type: "address" },
    { name: "terms", type: "bytes" },
  ],
} as const;

export const DELEGATION_TYPEHASH: Hex = keccak256(
  toHex(
    "Delegation(address delegate,address delegator,bytes32 authority,Caveat[] caveats,uint256 salt)" +
      "Caveat(address enforcer,bytes terms)",
  ),
);
export const CAVEAT_TYPEHASH: Hex = keccak256(toHex("Caveat(address enforcer,bytes terms)"));

/// The DelegationManager's EIP-712 domain name and version.
export const DELEGATION_DOMAIN_NAME = "DelegationManager";
export const DELEGATION_DOMAIN_VERSION = "1";

/// The DelegationManager calls Verex makes or simulates.
export const DelegationManagerAbi = parseAbi([
  "struct Caveat { address enforcer; bytes terms; bytes args; }",
  "struct Delegation { address delegate; address delegator; bytes32 authority; Caveat[] caveats; uint256 salt; bytes signature; }",
  "function redeemDelegations(bytes[] _permissionContexts, bytes32[] _modes, bytes[] _executionCallDatas)",
  "function disableDelegation(Delegation _delegation)",
  "function disabledDelegations(bytes32 _delegationHash) view returns (bool)",
  "function getDelegationHash(Delegation _input) pure returns (bytes32)",
  "function getDomainHash() view returns (bytes32)",
]);

const ERC20_APPROVE = "approve(address,uint256)";
const ERC1155_SET_APPROVAL_FOR_ALL = "setApprovalForAll(address,bool)";
const CTF_REDEEM_POSITIONS = "redeemPositions(address,bytes32,bytes32,uint256[])";

const tokenAbi = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function setApprovalForAll(address operator, bool approved)",
  "function redeemPositions(address collateralToken, bytes32 parentCollectionId, bytes32 conditionId, uint256[] indexSets)",
]);

/// Binary markets redeem both outcome slots.
const BINARY_INDEX_SETS = [1n, 2n] as const;

/// Caveat args, as the kit sets them.
const CAVEAT_ARGS: Hex = "0x00";

const lower = (h: string) => h.toLowerCase() as Hex;

// ─────────────────────────────────────────────────────────────────────
// Caveat terms (v1.3.0 enforcers)
// ─────────────────────────────────────────────────────────────────────

/// AllowedTargets: the packed 20-byte targets.
export function allowedTargetsCaveat(targets: Address[]): Caveat {
  if (targets.length === 0) throw new Error("allowedTargets: at least one target");
  return {
    enforcer: ENFORCERS.AllowedTargetsEnforcer,
    terms: lower(concat(targets.map((t) => getAddress(t)))),
    args: CAVEAT_ARGS,
  };
}

/// AllowedMethods: the packed 4-byte selectors. Accepts selectors or
/// signatures such as "approve(address,uint256)".
export function allowedMethodsCaveat(methods: (Hex | string)[]): Caveat {
  if (methods.length === 0) throw new Error("allowedMethods: at least one method");
  const selectors = methods.map((m) => (isHex(m) && m.length === 10 ? m : toFunctionSelector(m)));
  return { enforcer: ENFORCERS.AllowedMethodsEnforcer, terms: lower(concat(selectors)), args: CAVEAT_ARGS };
}

/// ValueLte: a uint256 cap on the execution's native value.
export function valueLteCaveat(maxValue: bigint): Caveat {
  return { enforcer: ENFORCERS.ValueLteEnforcer, terms: numberToHex(maxValue, { size: 32 }), args: CAVEAT_ARGS };
}

/// ExactCalldata: the raw calldata the execution must carry.
export function exactCalldataCaveat(calldata: Hex): Caveat {
  return { enforcer: ENFORCERS.ExactCalldataEnforcer, terms: lower(calldata), args: CAVEAT_ARGS };
}

/// AllowedCalldata: a uint256 start index followed by the bytes that must sit
/// at that offset of the calldata.
export function allowedCalldataCaveat(startIndex: number, value: Hex): Caveat {
  if (!Number.isInteger(startIndex) || startIndex < 0) throw new Error("allowedCalldata: bad startIndex");
  return {
    enforcer: ENFORCERS.AllowedCalldataEnforcer,
    terms: lower(concat([numberToHex(startIndex, { size: 32 }), value])),
    args: CAVEAT_ARGS,
  };
}

// ─────────────────────────────────────────────────────────────────────
// Templates
// ─────────────────────────────────────────────────────────────────────

/// The execution a template allows, ready for `encodeRedeemDelegations`.
/// `redeem` needs `conditionId`; the approvals need `exchange`.
export function executionFor(kind: DelegationTemplateKind, params: ExecutionParams): Execution {
  const jusd = getAddress(params.jusd);
  const ctf = getAddress(params.ctf);
  switch (kind) {
    case "jusdApprove":
      return {
        target: jusd,
        value: 0n,
        callData: encodeFunctionData({
          abi: tokenAbi,
          functionName: "approve",
          args: [getAddress(requireParam(params.exchange, "exchange")), maxUint256],
        }),
      };
    case "ctfApprove":
      return {
        target: ctf,
        value: 0n,
        callData: encodeFunctionData({
          abi: tokenAbi,
          functionName: "setApprovalForAll",
          args: [getAddress(requireParam(params.exchange, "exchange")), true],
        }),
      };
    case "redeem":
      return {
        target: ctf,
        value: 0n,
        callData: encodeFunctionData({
          abi: tokenAbi,
          functionName: "redeemPositions",
          args: [jusd, zeroHash, requireParam(params.conditionId, "conditionId"), [...BINARY_INDEX_SETS]],
        }),
      };
    default:
      throw new Error(`unknown delegation template: ${String(kind)}`);
  }
}

function requireParam<T>(value: T | undefined, name: string): T {
  if (value === undefined || value === null) throw new Error(`executionFor: ${name} required`);
  return value;
}

function templateCaveats(kind: DelegationTemplateKind, p: DelegationTemplateParams): Caveat[] {
  switch (kind) {
    case "jusdApprove":
      return [
        allowedTargetsCaveat([p.jusd]),
        allowedMethodsCaveat([ERC20_APPROVE]),
        valueLteCaveat(0n),
        exactCalldataCaveat(executionFor("jusdApprove", p).callData),
      ];
    case "ctfApprove":
      return [
        allowedTargetsCaveat([p.ctf]),
        allowedMethodsCaveat([ERC1155_SET_APPROVAL_FOR_ALL]),
        valueLteCaveat(0n),
        exactCalldataCaveat(executionFor("ctfApprove", p).callData),
      ];
    case "redeem":
      return [
        allowedTargetsCaveat([p.ctf]),
        allowedMethodsCaveat([CTF_REDEEM_POSITIONS]),
        valueLteCaveat(0n),
        // collateralToken (first argument) must be jUSD
        allowedCalldataCaveat(4, pad(getAddress(p.jusd), { size: 32 })),
        // parentCollectionId (second argument) must be 0
        allowedCalldataCaveat(36, zeroHash),
      ];
    default:
      throw new Error(`unknown delegation template: ${String(kind)}`);
  }
}

/// One of Verex's three pinned delegations (T11): root authority, salt 0,
/// `delegate` = the relayer. Deterministic, so the API can rebuild it byte for
/// byte and compare. Unsigned (`signature` = "0x").
export function buildTemplate(kind: DelegationTemplateKind, params: DelegationTemplateParams): Delegation {
  return {
    delegate: getAddress(params.delegate),
    delegator: getAddress(params.delegator),
    authority: ROOT_AUTHORITY,
    caveats: templateCaveats(kind, params),
    salt: "0x00",
    signature: "0x",
  };
}

/// Hex that viem can encode, for untrusted input: a lowercase "0x" prefix and
/// whole bytes. A case-insensitive compare alone would let "0X…" through, and
/// viem treats that as non-hex (padHex keeps the "X"), so encodeDelegations
/// would emit broken calldata or throw a raw error instead of a 400.
function isStrictHexBytes(v: unknown): v is Hex {
  return typeof v === "string" && /^0x(?:[0-9a-fA-F]{2})*$/.test(v);
}

/// Why `d` is not exactly `buildTemplate(kind, params)` (ignoring the
/// signature and address letter case), or null when it is. Never throws, so
/// it is safe on an untrusted JSON body; the API can return the reason in a
/// 400. Every hex field it accepts (authority, terms, args) is strict
/// lowercase-"0x" even-length hex, so encodeRedeemDelegations can encode it.
export function templateMismatch(
  d: unknown,
  kind: DelegationTemplateKind,
  params: DelegationTemplateParams,
): string | null {
  let expected: Delegation;
  try {
    expected = buildTemplate(kind, params);
  } catch (e) {
    return `cannot build ${String(kind)} template: ${(e as Error).message}`;
  }
  if (!d || typeof d !== "object") return "delegation missing";
  const got = d as Partial<Delegation>;
  if (!isSameAddress(got.delegate, expected.delegate)) return "unexpected delegate";
  if (!isSameAddress(got.delegator, expected.delegator)) return "unexpected delegator";
  if (!isStrictHexBytes(got.authority) || got.authority.toLowerCase() !== ROOT_AUTHORITY) {
    return "authority must be ROOT";
  }
  let salt: bigint | null = null;
  try {
    if (typeof got.salt === "string" || typeof got.salt === "bigint") salt = saltOf(got.salt);
  } catch {
    salt = null;
  }
  if (salt !== 0n) return "salt must be 0";
  if (!Array.isArray(got.caveats) || got.caveats.length !== expected.caveats.length) {
    return `expected ${expected.caveats.length} caveats`;
  }
  for (let i = 0; i < expected.caveats.length; i++) {
    const c = got.caveats[i] as Partial<Caveat> | undefined;
    const want = expected.caveats[i]!;
    if (!c || !isSameAddress(c.enforcer, want.enforcer)) return `caveat ${i}: unexpected enforcer`;
    if (!isStrictHexBytes(c.terms) || c.terms.toLowerCase() !== want.terms) return `caveat ${i}: unexpected terms`;
    // args must be present (encodeDelegations reads it), and empty as in the
    // template: exactly "0x" or "0x00" (lowercase x; the zeros have no case).
    if (c.args !== "0x" && c.args !== "0x00") {
      return `caveat ${i}: unexpected args`;
    }
  }
  return null;
}

/// True when `d` is exactly the `kind` template for `params` (any signature,
/// any address letter case). The web refuses to sign, and the API refuses to
/// relay, anything else.
export function isExpectedTemplate(
  d: unknown,
  kind: DelegationTemplateKind,
  params: DelegationTemplateParams,
): boolean {
  return templateMismatch(d, kind, params) === null;
}

// ─────────────────────────────────────────────────────────────────────
// Hashing and signing
// ─────────────────────────────────────────────────────────────────────

/// The delegation's salt as a uint256 ("0x" counts as 0, as in the kit).
function saltOf(salt: Hex | bigint): bigint {
  if (typeof salt === "bigint") return salt;
  return salt === "0x" ? 0n : BigInt(salt);
}

/// EIP-712 typed data the delegator signs. Hand it to
/// `account.signTypedData(...)` or a WalletClient's `signTypedData`.
/// `delegationManager` defaults to the v1.3.0 DelegationManager.
export function delegationTypedData(
  d: Delegation,
  chainId: number,
  delegationManager: Address = DELEGATION_MANAGER,
) {
  return {
    domain: {
      name: DELEGATION_DOMAIN_NAME,
      version: DELEGATION_DOMAIN_VERSION,
      chainId,
      verifyingContract: getAddress(delegationManager),
    },
    types: DELEGATION_TYPES,
    primaryType: "Delegation" as const,
    message: {
      delegate: getAddress(d.delegate),
      delegator: getAddress(d.delegator),
      authority: d.authority,
      caveats: d.caveats.map((c) => ({ enforcer: getAddress(c.enforcer), terms: c.terms })),
      salt: saltOf(d.salt),
    },
  };
}

function caveatHash(c: Caveat): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "bytes32" }],
      [CAVEAT_TYPEHASH, getAddress(c.enforcer), keccak256(c.terms)],
    ),
  );
}

/// The EIP-712 struct hash of a delegation (no domain). This is the key the
/// DelegationManager uses for `disabledDelegations(hash)` and for a child's
/// `authority`.
export function hashDelegation(d: Delegation): Hex {
  const caveatsHash = keccak256(d.caveats.length === 0 ? "0x" : concat(d.caveats.map(caveatHash)));
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "address" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "uint256" },
      ],
      [DELEGATION_TYPEHASH, getAddress(d.delegate), getAddress(d.delegator), d.authority, caveatsHash, saltOf(d.salt)],
    ),
  );
}

// ─────────────────────────────────────────────────────────────────────
// Redemption
// ─────────────────────────────────────────────────────────────────────

const DELEGATION_ARRAY_PARAM = [
  {
    type: "tuple[]",
    components: [
      { name: "delegate", type: "address" },
      { name: "delegator", type: "address" },
      { name: "authority", type: "bytes32" },
      {
        name: "caveats",
        type: "tuple[]",
        components: [
          { name: "enforcer", type: "address" },
          { name: "terms", type: "bytes" },
          { name: "args", type: "bytes" },
        ],
      },
      { name: "salt", type: "uint256" },
      { name: "signature", type: "bytes" },
    ],
  },
] as const;

/// A permission context: `abi.encode(Delegation[])`, leaf first.
export function encodeDelegations(delegations: Delegation[]): Hex {
  return encodeAbiParameters(DELEGATION_ARRAY_PARAM, [
    delegations.map((d) => ({
      delegate: getAddress(d.delegate),
      delegator: getAddress(d.delegator),
      authority: d.authority,
      caveats: d.caveats.map((c) => ({ enforcer: getAddress(c.enforcer), terms: c.terms, args: c.args })),
      salt: saltOf(d.salt),
      signature: d.signature,
    })),
  ]);
}

/// ERC-7579 single-mode execution calldata: `target ‖ value ‖ callData`.
export function encodeExecutionSingle(exec: Execution): Hex {
  return encodePacked(["address", "uint256", "bytes"], [getAddress(exec.target), exec.value, exec.callData]);
}

/// Calldata for `DelegationManager.redeemDelegations(bytes[],bytes32[],bytes[])`,
/// one SingleDefault entry per element. Several entries ride in one
/// transaction (P2 setup sends both approvals at once).
export function encodeRedeemDelegations(
  entries: { delegations: SignedDelegation[]; execution: Execution }[],
): Hex {
  if (entries.length === 0) throw new Error("encodeRedeemDelegations: no entries");
  return encodeFunctionData({
    abi: DelegationManagerAbi,
    functionName: "redeemDelegations",
    args: [
      entries.map((e) => encodeDelegations(e.delegations)),
      entries.map(() => MODE_SINGLE_DEFAULT),
      entries.map((e) => encodeExecutionSingle(e.execution)),
    ],
  });
}
