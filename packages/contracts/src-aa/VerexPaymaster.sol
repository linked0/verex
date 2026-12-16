// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {VerifyingPaymaster} from "account-abstraction/samples/VerifyingPaymaster.sol";

/// @title VerexPaymaster
/// @notice eth-infinitism VerifyingPaymaster v0.7.0, unchanged, for EntryPoint v0.7. It pays gas
///         for a UserOperation when `verifyingSigner` (the API's paymaster key) has signed it.
///         The API decides what to sponsor (allowlisted Hybrid calls from known owners); this
///         contract only checks the signature and the validity window.
/// @dev Built only in the isolated `aa` foundry profile (`FOUNDRY_PROFILE=aa`), because it needs
///      OpenZeppelin 5. The deployer becomes the Ownable owner (withdrawTo, addStake, unlockStake,
///      withdrawStake); anyone may call `deposit()`.
///
///      paymasterAndData (v0.7), as read by EntryPoint v0.7 and VerifyingPaymaster v0.7.0:
///        [  0: 20] paymaster address
///        [ 20: 36] paymasterVerificationGasLimit, uint128 big-endian
///        [ 36: 52] paymasterPostOpGasLimit, uint128 big-endian
///        [ 52:116] abi.encode(uint48 validUntil, uint48 validAfter), two 32-byte words
///        [116:   ] signature, 65 bytes r||s||v (64-byte compact also accepted)
///      The signature is ECDSA by `verifyingSigner` over
///      toEthSignedMessageHash(getHash(userOp, validUntil, validAfter)), i.e. EIP-191 personal_sign
///      of the 32-byte hash. (The "[20:84]" comment inside the upstream source is a stale v0.6 note.)
contract VerexPaymaster is VerifyingPaymaster {
    constructor(IEntryPoint entryPoint_, address verifyingSigner_) VerifyingPaymaster(entryPoint_, verifyingSigner_) {
        require(verifyingSigner_ != address(0), "VerexPaymaster: zero signer");
    }
}
