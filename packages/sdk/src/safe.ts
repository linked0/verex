import {
  concat,
  encodeFunctionData,
  encodePacked,
  getAddress,
  keccak256,
  parseAbi,
  parseSignature,
  size,
  toHex,
  zeroAddress,
} from "viem";
import type { Address, Hex } from "./types";

// Design B: a Polymarket-style Safe per owner, created by VerexSafeFactory and
// trading as signature type 2 (maker = Safe, signer = owner).
//
//   - createProxyTypedData: what the owner signs so the relayer can create
//     the Safe (`VerexSafeFactory.createProxy`); the owner needs no ETH.
//   - safeTxTypedData: what the owner signs for every later Safe action
//     (redeem, withdraw, approvals), relayed through `execTransaction`.
//   - encodeMultiSend: several inner calls in one SafeTx, through
//     MultiSendCallOnly 1.3.0 with a delegatecall.

// ─────────────────────────────────────────────────────────────────────
// ABIs (hand-written; the SDK's ABIs do not come from forge here)
// ─────────────────────────────────────────────────────────────────────

/// VerexSafeFactory (packages/contracts/src/safe/VerexSafeFactory.sol), the
/// interface fixed in the spec (§2.6) plus the admin surface of §8 item 10.
/// Its createProxy and EIP-712 domain are Polymarket's SafeProxyFactory's.
/// The admin (the deployer) may repoint `approvals` with setApprovals; a
/// Safe's address depends only on the factory, masterCopy and the owner, so
/// existing Safes keep their address. Every function and its mutability match
/// the compiled contract (test/safe.test.ts).
export const VerexSafeFactoryAbi = parseAbi([
  "function masterCopy() view returns (address)",
  "function fallbackHandler() view returns (address)",
  "function approvals() view returns (address)",
  "function admin() view returns (address)",
  "function domainSeparator() view returns (bytes32)",
  "function DOMAIN_TYPEHASH() view returns (bytes32)",
  "function NAME() view returns (string)",
  "function CREATE_PROXY_TYPEHASH() view returns (bytes32)",
  "function getSalt(address user) pure returns (bytes32)",
  "function computeProxyAddress(address owner) view returns (address)",
  "function getContractBytecode() view returns (bytes)",
  "function createProxy(address paymentToken, uint256 payment, address paymentReceiver, (uint8 v, bytes32 r, bytes32 s) createSig)",
  "function setApprovals(address _approvals)",
  "function setAdmin(address _admin)",
  "event ProxyCreation(address proxy, address owner)",
  "event ApprovalsUpdated(address indexed oldApprovals, address indexed newApprovals)",
  "event AdminUpdated(address indexed oldAdmin, address indexed newAdmin)",
]);

/// The Safe 1.3.0 calls Verex uses (GnosisSafeL2 singleton behind each proxy).
export const SafeAbi = parseAbi([
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)",
  "function nonce() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function isOwner(address owner) view returns (bool)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function domainSeparator() view returns (bytes32)",
  "function VERSION() view returns (string)",
  "event ExecutionSuccess(bytes32 txHash, uint256 payment)",
  "event ExecutionFailure(bytes32 txHash, uint256 payment)",
]);

/// MultiSend / MultiSendCallOnly 1.3.0.
export const MultiSendAbi = parseAbi(["function multiSend(bytes transactions) payable"]);

// ─────────────────────────────────────────────────────────────────────
// CreateProxy (VerexSafeFactory, Polymarket's domain)
// ─────────────────────────────────────────────────────────────────────

export const SAFE_FACTORY_DOMAIN_NAME = "Polymarket Contract Proxy Factory";

export const CREATE_PROXY_TYPES = {
  CreateProxy: [
    { name: "paymentToken", type: "address" },
    { name: "payment", type: "uint256" },
    { name: "paymentReceiver", type: "address" },
  ],
} as const;

/// keccak256("CreateProxy(address paymentToken,uint256 payment,address paymentReceiver)"), 0xdee5f558…
export const CREATE_PROXY_TYPEHASH: Hex = keccak256(
  toHex("CreateProxy(address paymentToken,uint256 payment,address paymentReceiver)"),
);

/// What the owner signs to have the relayer create their Safe. The domain has
/// **no version field** (`EIP712Domain(string name,uint256 chainId,address
/// verifyingContract)`); viem derives the domain type from the keys present.
/// Payment is always (0, 0, 0): Verex never charges for creation.
export function createProxyTypedData(args: { factory: Address; chainId: number }) {
  return {
    domain: {
      name: SAFE_FACTORY_DOMAIN_NAME,
      chainId: args.chainId,
      verifyingContract: getAddress(args.factory),
    },
    types: CREATE_PROXY_TYPES,
    primaryType: "CreateProxy" as const,
    message: { paymentToken: zeroAddress, payment: 0n, paymentReceiver: zeroAddress },
  };
}

/// Split a 65-byte `r‖s‖v` signature into the `(uint8 v, bytes32 r, bytes32 s)`
/// tuple `createProxy` takes. `v` is 27 or 28.
export function signatureToVrs(signature: Hex): { v: number; r: Hex; s: Hex } {
  const { r, s, v, yParity } = parseSignature(signature);
  const vNum = v !== undefined ? Number(v) : yParity + 27;
  return { v: vNum < 27 ? vNum + 27 : vNum, r, s };
}

// ─────────────────────────────────────────────────────────────────────
// SafeTx (Safe 1.3.0)
// ─────────────────────────────────────────────────────────────────────

/// One Safe transaction. Verex always uses safeTxGas = baseGas = gasPrice = 0
/// and gasToken = refundReceiver = 0 (no refunds; the relayer pays), so a
/// failing inner call reverts the whole `execTransaction` (Safe "GS013").
export interface SafeTx {
  to: Address;
  value: bigint;
  data: Hex;
  /// 0 = call, 1 = delegatecall (only to MultiSendCallOnly).
  operation: 0 | 1;
  safeTxGas: bigint;
  baseGas: bigint;
  gasPrice: bigint;
  gasToken: Address;
  refundReceiver: Address;
  nonce: bigint;
}

export const SAFE_TX_TYPES = {
  SafeTx: [
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "data", type: "bytes" },
    { name: "operation", type: "uint8" },
    { name: "safeTxGas", type: "uint256" },
    { name: "baseGas", type: "uint256" },
    { name: "gasPrice", type: "uint256" },
    { name: "gasToken", type: "address" },
    { name: "refundReceiver", type: "address" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

/// Safe 1.3.0 `SAFE_TX_TYPEHASH`, keccak256 of
/// "SafeTx(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,
/// uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 nonce)".
export const SAFE_TX_TYPEHASH: Hex = "0xbb8310d486368db6bd6f849402fdd73ad53d316b5a4b2644ad6efe0f941286d8";

/// Safe 1.3.0 `DOMAIN_SEPARATOR_TYPEHASH`:
/// keccak256("EIP712Domain(uint256 chainId,address verifyingContract)").
export const SAFE_DOMAIN_TYPEHASH: Hex = "0x47e79534a245952e8b16893a336b85a3d9ea9fa8c573f3d803afb92a79469218";

/// A SafeTx with Verex's fixed gas/refund fields (all zero).
export function buildSafeTx(args: {
  to: Address;
  data: Hex;
  nonce: bigint;
  value?: bigint;
  operation?: 0 | 1;
}): SafeTx {
  return {
    to: getAddress(args.to),
    value: args.value ?? 0n,
    data: args.data,
    operation: args.operation ?? 0,
    safeTxGas: 0n,
    baseGas: 0n,
    gasPrice: 0n,
    gasToken: zeroAddress,
    refundReceiver: zeroAddress,
    nonce: args.nonce,
  };
}

/// What the owner signs for a Safe transaction. Domain
/// `{chainId, verifyingContract: safe}`, as Safe 1.3.0 defines it. The
/// signature goes to `execTransaction` as `r‖s‖v` with v = 27/28.
export function safeTxTypedData(args: { safe: Address; chainId: number; tx: SafeTx }) {
  const { tx } = args;
  return {
    domain: { chainId: args.chainId, verifyingContract: getAddress(args.safe) },
    types: SAFE_TX_TYPES,
    primaryType: "SafeTx" as const,
    message: {
      to: getAddress(tx.to),
      value: tx.value,
      data: tx.data,
      operation: tx.operation,
      safeTxGas: tx.safeTxGas,
      baseGas: tx.baseGas,
      gasPrice: tx.gasPrice,
      gasToken: getAddress(tx.gasToken),
      refundReceiver: getAddress(tx.refundReceiver),
      nonce: tx.nonce,
    },
  };
}

/// Calldata for `Safe.execTransaction(tx…, signatures)`.
export function encodeExecTransaction(tx: SafeTx, signatures: Hex): Hex {
  return encodeFunctionData({
    abi: SafeAbi,
    functionName: "execTransaction",
    args: [
      getAddress(tx.to),
      tx.value,
      tx.data,
      tx.operation,
      tx.safeTxGas,
      tx.baseGas,
      tx.gasPrice,
      getAddress(tx.gasToken),
      getAddress(tx.refundReceiver),
      signatures,
    ],
  });
}

// ─────────────────────────────────────────────────────────────────────
// MultiSend
// ─────────────────────────────────────────────────────────────────────

/// One inner call of a MultiSend batch. MultiSendCallOnly accepts only
/// `operation = 0` (the default).
export interface MultiSendCall {
  to: Address;
  data: Hex;
  value?: bigint;
  operation?: 0 | 1;
}

/// The packed `transactions` bytes: for each call,
/// `uint8 operation ‖ address to ‖ uint256 value ‖ uint256 dataLength ‖ bytes data`.
export function encodeMultiSendTransactions(calls: MultiSendCall[]): Hex {
  if (calls.length === 0) throw new Error("encodeMultiSend: no calls");
  return concat(
    calls.map((c) =>
      encodePacked(
        ["uint8", "address", "uint256", "uint256", "bytes"],
        [c.operation ?? 0, getAddress(c.to), c.value ?? 0n, BigInt(size(c.data)), c.data],
      ),
    ),
  );
}

/// Calldata for `multiSend(bytes)`. Use it as a SafeTx's `data`, with
/// `to = MULTISEND_CALL_ONLY_130` and `operation = 1` (delegatecall).
export function encodeMultiSend(calls: MultiSendCall[]): Hex {
  return encodeFunctionData({
    abi: MultiSendAbi,
    functionName: "multiSend",
    args: [encodeMultiSendTransactions(calls)],
  });
}
