// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {Script, console2} from "forge-std/Script.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {VerexPaymaster} from "../src-aa/VerexPaymaster.sol";

/// @notice Deploys VerexPaymaster for EntryPoint v0.7 and deposits 10 ETH for it at the EntryPoint.
///
///   cd packages/contracts
///   FOUNDRY_PROFILE=aa forge script script-aa/DeployPaymaster.s.sol \
///     --rpc-url http://127.0.0.1:8545 --broadcast
///
/// Environment (names only; never pass a key on the command line):
///   PAYMASTER_SIGNER_ADDR  address of VEREX_PAYMASTER_SIGNER_KEY (the API's signing key)
///   VEREX_DEPLOYER_KEY     required, no fallback: broadcaster, and the paymaster's Ownable owner
/// No other key is read: not the operator key (its address is also refused as broadcaster), and
/// not the relayer key (a live API lane key whose nonce a forge broadcast could race).
///
/// Output: `VerexPaymaster: 0x…` (parsed by the deploy wrapper).
///
/// Guards: chain id 11155111 or 31337; on 11155111 the node must answer web3_clientVersion
/// with "anvil/" (11155111 is also real Sepolia, so a broadcast there would be live). The
/// loopback-URL part of the fork guard (T16) is the caller's job, before it starts forge.
contract DeployPaymaster is Script {
    IEntryPoint internal constant EP07 = IEntryPoint(0x0000000071727De22E5E9d8BAf0edAc6f37da032);
    /// Exchange A's admin and operator. Its key must never sign on the fork (spec §8b item 22).
    address internal constant OPERATOR = 0xABDB93C5642f3342D5195fcf8c1A735e32266d8B;
    uint256 internal constant DEPOSIT = 10 ether;

    function run() external returns (VerexPaymaster pm) {
        address signer = vm.envAddress("PAYMASTER_SIGNER_ADDR");
        // Reverts when VEREX_DEPLOYER_KEY is unset; there is deliberately no fallback key.
        uint256 key = vm.envUint("VEREX_DEPLOYER_KEY");
        address deployer = vm.addr(key);

        _preflight(signer, deployer);
        console2.log("broadcast key: env VEREX_DEPLOYER_KEY");
        console2.log("deployer:", deployer);

        vm.startBroadcast(key);
        pm = new VerexPaymaster(EP07, signer);
        pm.deposit{value: DEPOSIT}();
        vm.stopBroadcast();

        require(pm.verifyingSigner() == signer, "verifyingSigner mismatch");
        require(pm.getDeposit() >= DEPOSIT, "EntryPoint deposit missing");

        console2.log("VerexPaymaster:", address(pm));
        console2.log("verifyingSigner:", signer);
        console2.log("entryPoint deposit (wei):", pm.getDeposit());
    }

    function _preflight(address signer, address deployer) internal {
        require(
            block.chainid == 11155111 || block.chainid == 31337,
            "chain id must be 11155111 (anvil Sepolia fork) or 31337"
        );
        if (block.chainid == 11155111) {
            string memory client = abi.decode(vm.rpc("web3_clientVersion", "[]"), (string));
            require(_startsWith(client, "anvil/"), "fork guard: node is not anvil, refusing chain 11155111");
        }
        require(address(EP07).code.length > 0, "EntryPoint v0.7 has no code");
        require(signer != address(0), "PAYMASTER_SIGNER_ADDR is zero");
        require(deployer != OPERATOR, "refusing to broadcast with the operator key");
        require(deployer.balance > DEPOSIT, "broadcaster needs more than 10 ETH (run fund:local)");
    }

    function _startsWith(string memory s, string memory prefix) internal pure returns (bool) {
        bytes memory a = bytes(s);
        bytes memory p = bytes(prefix);
        if (a.length < p.length) return false;
        for (uint256 i = 0; i < p.length; i++) {
            if (a[i] != p[i]) return false;
        }
        return true;
    }
}
