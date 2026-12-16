// SPDX-License-Identifier: MIT
pragma solidity <0.9.0;

import { Order } from "../libraries/OrderStructs.sol";

interface ISignaturesEE {
    error InvalidSignature();
    /// @notice A type-4 order is not a BUY
    error AgentOrderNotBuy();
    /// @notice A type-4 fill is larger than what the maker still lets the agent spend
    error AgentLimitExceeded();

    /// @notice Emitted when a maker sets or removes (cap 0) an agent's limit
    event AgentSet(address indexed maker, address indexed agent, uint128 cap, uint64 expiry);
}

abstract contract ISignatures is ISignaturesEE {
    function validateOrderSignature(bytes32 orderHash, Order memory order) public view virtual;

    function _spendAgentLimit(Order memory order, uint256 making) internal virtual;
}
