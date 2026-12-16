// SPDX-License-Identifier: MIT
pragma solidity ^0.8.10;

import { IERC1271 } from "openzeppelin-contracts/interfaces/IERC1271.sol";
import { ECDSA } from "openzeppelin-contracts/utils/cryptography/ECDSA.sol";

import { SignatureType, Order, Side, AgentLimit } from "../libraries/OrderStructs.sol";

import { ISignatures } from "../interfaces/ISignatures.sol";

import { PolyFactoryHelper } from "./PolyFactoryHelper.sol";

/// @title Signatures
/// @notice Maintains logic that defines the various signature types and validates them
/// @dev Verex changes from upstream: every signature type has an explicit branch and anything
///      else returns false; POLY_PROXY / POLY_GNOSIS_SAFE return false (instead of reverting on a
///      call to a codeless address) while their factory is unset; new POLY_1271 (type 3) asks the
///      maker contract through a gas-capped ERC-1271 staticcall; new AGENT (type 4) accepts a key
///      the maker approved with `setAgent`, and keeps that approval's remaining cap.
abstract contract Signatures is ISignatures, PolyFactoryHelper {
    /// @notice Gas forwarded to a maker's ERC-1271 `isValidSignature`. Caps what a hostile maker
    ///         can burn of the operator's matchOrders gas.
    uint256 internal constant ERC1271_GAS_CAP = 200_000;

    /// @notice maker => agent => what the maker still lets that agent spend (type 4)
    mapping(address => mapping(address => AgentLimit)) public agentLimits;

    constructor(address _proxyFactory, address _safeFactory) PolyFactoryHelper(_proxyFactory, _safeFactory) { }

    /// @notice Lets `agent` sign BUY orders that spend the caller's collateral, up to `cap` in total
    ///         and until `expiry`. Replaces the caller's previous limit for that agent. The caller
    ///         is always the maker: nobody can set a limit on someone else's account.
    /// @param agent   - The agent key's address
    /// @param cap     - Collateral the agent may spend in total. 0 removes the approval
    /// @param expiry  - Last timestamp at which the approval is valid
    function setAgent(address agent, uint128 cap, uint64 expiry) external {
        if (cap == 0) expiry = 0; // nothing of the entry stays behind
        agentLimits[msg.sender][agent] = AgentLimit({ remaining: cap, expiry: expiry });
        emit AgentSet(msg.sender, agent, cap, expiry);
    }

    /// @notice Validates the signature of an order
    /// @param orderHash - The hash of the order
    /// @param order     - The order
    function validateOrderSignature(bytes32 orderHash, Order memory order) public view override {
        if (!isValidSignature(order.signer, order.maker, orderHash, order.signature, order.signatureType)) {
            revert InvalidSignature();
        }
    }

    /// @notice Verifies a signature for signed Order structs
    /// @param signer           - Address of the signer
    /// @param associated       - Address associated with the signer.
    ///                           For signature type EOA, this MUST be the same as the signer address.
    ///                           For signature types POLY_PROXY and POLY_GNOSIS_SAFE, this is the address of the proxy or the safe
    ///                           For signature type POLY_1271, this MUST be the same as the signer address (the account)
    ///                           For signature type AGENT, this is the maker that approved the signer with setAgent
    /// @param structHash       - The hash of the struct being verified
    /// @param signature        - The signature to be verified
    /// @param signatureType    - The signature type to be verified
    function isValidSignature(
        address signer,
        address associated,
        bytes32 structHash,
        bytes memory signature,
        SignatureType signatureType
    ) internal view returns (bool) {
        if (signatureType == SignatureType.EOA) {
            return verifyEOASignature(signer, associated, structHash, signature);
        } else if (signatureType == SignatureType.POLY_PROXY) {
            return verifyPolyProxySignature(signer, associated, structHash, signature);
        } else if (signatureType == SignatureType.POLY_GNOSIS_SAFE) {
            return verifyPolySafeSignature(signer, associated, structHash, signature);
        } else if (signatureType == SignatureType.POLY_1271) {
            return verify1271Signature(signer, associated, structHash, signature);
        } else if (signatureType == SignatureType.AGENT) {
            return verifyAgentSignature(signer, associated, structHash, signature);
        }
        return false;
    }

    /// @notice Verifies an EOA ECDSA signature
    /// Verifies that:
    /// 1) the signature is valid
    /// 2) the signer and maker are the same
    /// @param signer      - The address of the signer
    /// @param maker       - The address of the maker
    /// @param structHash  - The hash of the struct being verified
    /// @param signature   - The signature to be verified
    function verifyEOASignature(address signer, address maker, bytes32 structHash, bytes memory signature)
        internal
        pure
        returns (bool)
    {
        return (signer == maker) && verifyECDSASignature(signer, structHash, signature);
    }

    /// @notice Verifies an ECDSA signature
    /// @dev Reverts if the signature length is invalid or the recovered signer is the zero address
    /// @param signer      - Address of the signer
    /// @param structHash  - The hash of the struct being verified
    /// @param signature   - The signature to be verified
    function verifyECDSASignature(address signer, bytes32 structHash, bytes memory signature)
        internal
        pure
        returns (bool)
    {
        return ECDSA.recover(structHash, signature) == signer;
    }

    /// @notice Verifies a signature signed by a Polymarket proxy wallet
    // Verifies that:
    // 1) the ECDSA signature is valid
    // 2) the Proxy wallet is owned by the signer
    /// @param signer       - Address of the signer
    /// @param proxyWallet  - Address of the poly proxy wallet
    /// @param structHash   - Hash of the struct being verified
    /// @param signature    - Signature to be verified
    function verifyPolyProxySignature(address signer, address proxyWallet, bytes32 structHash, bytes memory signature)
        internal
        view
        returns (bool)
    {
        // Verex: no proxy factory configured -> the type is disabled (upstream reverts here)
        if (proxyFactory == address(0)) return false;
        return verifyECDSASignature(signer, structHash, signature) && getPolyProxyWalletAddress(signer) == proxyWallet;
    }

    /// @notice Verifies a signature signed by a Polymarket Gnosis safe
    // Verifies that:
    // 1) the ECDSA signature is valid
    // 2) the Safe is owned by the signer
    /// @param signer      - Address of the signer
    /// @param safeAddress - Address of the safe
    /// @param hash        - Hash of the struct being verified
    /// @param signature   - Signature to be verified
    function verifyPolySafeSignature(address signer, address safeAddress, bytes32 hash, bytes memory signature)
        internal
        view
        returns (bool)
    {
        // Verex: no Safe factory configured -> the type is disabled (upstream reverts here)
        if (safeFactory == address(0)) return false;
        return verifyECDSASignature(signer, hash, signature) && getSafeAddress(signer) == safeAddress;
    }

    /// @notice Verifies an order signed for a contract account through ERC-1271 (Verex, type 3)
    // Verifies that:
    // 1) the signer is the maker (the account itself)
    // 2) the maker has code (a counterfactual account must be deployed before its first fill)
    // 3) maker.isValidSignature(hash, signature) returns exactly the 32-byte ABI-encoded magic
    //    value 0x1626ba7e, within ERC1271_GAS_CAP gas
    /// @param signer      - Address of the signer
    /// @param maker       - Address of the maker
    /// @param hash        - The full EIP-712 order digest
    /// @param signature   - Signature passed through to the account unchanged
    function verify1271Signature(address signer, address maker, bytes32 hash, bytes memory signature)
        internal
        view
        returns (bool)
    {
        if (signer != maker || maker.code.length == 0) return false;

        bytes memory callData = abi.encodeWithSelector(IERC1271.isValidSignature.selector, hash, signature);
        uint256 gasCap = ERC1271_GAS_CAP;
        bool success;
        bytes32 magic;
        // Hand-rolled staticcall: the gas is capped, and at most 32 bytes of return data are copied
        // (a Solidity `(bool, bytes memory)` call would copy whatever the maker returns).
        assembly {
            success := staticcall(gasCap, maker, add(callData, 0x20), mload(callData), 0, 0)
            if and(success, eq(returndatasize(), 0x20)) {
                returndatacopy(0, 0, 0x20) // scratch space
                magic := mload(0)
            }
        }
        return success && magic == bytes32(IERC1271.isValidSignature.selector);
    }

    /// @notice Verifies an order signed by an agent key the maker approved (Verex, type 4)
    // Verifies that:
    // 1) the signer is not the maker (the maker's own orders are type 0)
    // 2) the maker's approval of the signer has not expired and has some cap left
    // 3) the ECDSA signature is the signer's
    /// @dev View only, so it cannot know how much a fill will spend, and it does not look at the
    ///      side: both are checked by `_spendAgentLimit` when the order is filled. An order that
    ///      passes `validateOrder` can therefore still revert in a fill.
    /// @param signer      - Address of the agent key
    /// @param maker       - Address of the maker, whose collateral is spent
    /// @param structHash  - The hash of the struct being verified
    /// @param signature   - The signature to be verified
    function verifyAgentSignature(address signer, address maker, bytes32 structHash, bytes memory signature)
        internal
        view
        returns (bool)
    {
        if (signer == maker) return false;
        AgentLimit memory limit = agentLimits[maker][signer];
        if (limit.remaining == 0 || limit.expiry < block.timestamp) return false;
        return verifyECDSASignature(signer, structHash, signature);
    }

    /// @notice Subtracts a fill of a type-4 order from its agent's limit, or reverts
    /// @dev Only called from the fill path, after the order is validated. For a BUY the making
    ///      amount is collateral. A taker that gets a better price is refunded after this, and the
    ///      refund is not given back to the cap.
    /// @param order   - The order being filled
    /// @param making  - The amount being filled, in terms of the maker amount
    function _spendAgentLimit(Order memory order, uint256 making) internal override {
        if (order.side != Side.BUY) revert AgentOrderNotBuy();
        AgentLimit storage limit = agentLimits[order.maker][order.signer];
        uint128 remaining = limit.remaining;
        if (making > remaining) revert AgentLimitExceeded();
        // casting to 'uint128' is safe because making <= remaining, which is a uint128
        // forge-lint: disable-next-line(unsafe-typecast)
        limit.remaining = remaining - uint128(making);
    }
}
