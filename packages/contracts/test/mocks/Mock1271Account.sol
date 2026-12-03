// SPDX-License-Identifier: MIT
pragma solidity 0.8.15;

import { ECDSA } from "openzeppelin-contracts/utils/cryptography/ECDSA.sol";
import { ERC1155Holder } from "openzeppelin-contracts/token/ERC1155/utils/ERC1155Holder.sol";

/// @notice Minimal ERC-1271 smart account for the type-3 (POLY_1271) exchange tests.
///         It approves a raw digest signed by `owner` (no wrapping), which is how MetaMask's
///         HybridDeleGator answers, and receives ERC-1155 outcome tokens. Test-only modes let a
///         test make the account misbehave.
contract Mock1271Account is ERC1155Holder {
    bytes4 internal constant MAGIC = 0x1626ba7e;

    enum Mode {
        Normal, // owner ECDSA over the raw hash
        BurnGas, // loops until out of gas
        LongReturn // returns MAGIC followed by an extra word (64 bytes)
    }

    address public immutable owner;
    Mode public mode;

    constructor(address _owner) {
        owner = _owner;
    }

    function setMode(Mode _mode) external {
        mode = _mode;
    }

    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4) {
        if (mode == Mode.BurnGas) {
            uint256 x;
            while (true) {
                x = uint256(keccak256(abi.encode(x)));
            }
        }
        (address recovered, ECDSA.RecoverError err) = ECDSA.tryRecover(hash, signature);
        bool ok = err == ECDSA.RecoverError.NoError && recovered == owner;
        if (mode == Mode.LongReturn) {
            bytes memory out = abi.encode(ok ? MAGIC : bytes4(0xffffffff), uint256(1));
            assembly {
                return(add(out, 0x20), mload(out))
            }
        }
        return ok ? MAGIC : bytes4(0xffffffff);
    }
}
