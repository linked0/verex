// SPDX-License-Identifier: MIT
// Pinned to 0.8.15: VerexSafeFactory (=0.8.15) imports it for abi.encodeCall, and a single
// version gives one plain artifact, out/SafeApprovals.sol/SafeApprovals.json.
pragma solidity 0.8.15;

/// @title SafeApprovals
/// @notice Setup helper for Verex Safes. VerexSafeFactory passes it as the `to` of Safe 1.3.0
///         `setup(...)`, so `approveExchanges()` runs by DELEGATECALL inside the new Safe and the
///         approvals below are made by the Safe itself: jUSD `approve(max)` and CTF
///         `setApprovalForAll(true)` for exchange A and, when set, exchange B.
/// @dev All configuration is immutable (it lives in this contract's code, so it is still readable
///      under delegatecall). To approve a different exchange set, deploy a new SafeApprovals and
///      point the factory's `approvals` slot at it; existing Safes need an owner-signed SafeTx.
contract SafeApprovals {
    address public immutable jusd;
    address public immutable ctf;
    address public immutable exA;
    address public immutable exB;

    address private immutable self;

    error OnlyDelegateCall();
    error ApproveFailed(address token, address spender);
    error SetApprovalForAllFailed(address token, address operator);

    constructor(address _jusd, address _ctf, address _exA, address _exB) {
        require(_jusd != address(0) && _ctf != address(0), "SafeApprovals: zero token");
        jusd = _jusd;
        ctf = _ctf;
        exA = _exA;
        exB = _exB;
        self = address(this);
    }

    /// @notice Approves jUSD (max) and CTF (operator) for every non-zero exchange.
    ///         Must run by delegatecall from the Safe during setup.
    function approveExchanges() external {
        if (address(this) == self) revert OnlyDelegateCall();
        if (exA != address(0)) _approve(exA);
        if (exB != address(0)) _approve(exB);
    }

    function _approve(address exchange) private {
        // Low-level calls so a token that returns nothing (non-standard ERC-20) still works.
        (bool ok, bytes memory ret) =
            jusd.call(abi.encodeWithSignature("approve(address,uint256)", exchange, type(uint256).max));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert ApproveFailed(jusd, exchange);

        (ok,) = ctf.call(abi.encodeWithSignature("setApprovalForAll(address,bool)", exchange, true));
        if (!ok) revert SetApprovalForAllFailed(ctf, exchange);
    }
}
