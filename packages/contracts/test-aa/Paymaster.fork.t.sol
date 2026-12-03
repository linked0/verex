// SPDX-License-Identifier: GPL-3.0
pragma solidity ^0.8.23;

import {Test, Vm, console2} from "forge-std/Test.sol";
import {IEntryPoint} from "account-abstraction/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "account-abstraction/interfaces/PackedUserOperation.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {VerexPaymaster} from "../src-aa/VerexPaymaster.sol";
import {DeployPaymaster} from "../script-aa/DeployPaymaster.s.sol";

/// eth-infinitism SimpleAccountFactory v0.7, already deployed on the Sepolia fork.
interface ISimpleAccountFactory07 {
    function createAccount(address owner, uint256 salt) external returns (address);
    function getAddress(address owner, uint256 salt) external view returns (address);
}

interface ISimpleAccount07 {
    function execute(address dest, uint256 value, bytes calldata func) external;
}

/// In-memory fork test of VerexPaymaster against the real EntryPoint v0.7 on the anvil Sepolia fork.
///
///   cd packages/contracts
///   FOUNDRY_PROFILE=aa FORK_URL=http://127.0.0.1:8545 forge test
///
/// Forge forks into memory and only reads from :8545; nothing is sent to anvil. Without
/// FORK_URL every test is skipped. All keys are fresh, derived from labels inside this file.
contract PaymasterForkTest is Test {
    IEntryPoint internal constant EP = IEntryPoint(0x0000000071727De22E5E9d8BAf0edAc6f37da032);
    ISimpleAccountFactory07 internal constant FACTORY =
        ISimpleAccountFactory07(0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985);

    uint128 internal constant VERIFICATION_GAS = 500_000;
    uint128 internal constant CALL_GAS = 100_000;
    uint128 internal constant PM_VERIFICATION_GAS = 100_000;
    uint128 internal constant PM_POSTOP_GAS = 0; // VerifyingPaymaster has no postOp (empty context)
    uint256 internal constant PRE_VERIFICATION_GAS = 60_000;
    uint128 internal constant MAX_PRIORITY_FEE = 1 gwei;
    uint128 internal constant MAX_FEE = 2 gwei;
    uint48 internal constant VALIDITY = 300; // the API signs for now + 5 minutes
    uint256 internal constant SALT = 0x5eed;

    bool internal forked;
    VerexPaymaster internal pm;
    address internal signer;
    uint256 internal signerKey;
    address internal deployer;
    address internal owner;
    uint256 internal ownerKey;
    address internal target;
    address payable internal bundler;

    modifier onlyFork() {
        if (!forked) vm.skip(true, "FORK_URL is not set");
        _;
    }

    function setUp() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url);
        forked = true;
        require(block.chainid == 11155111, "FORK_URL must be the anvil Sepolia fork (11155111)");
        require(address(EP).code.length > 0, "EntryPoint v0.7 missing on the fork");
        require(address(FACTORY).code.length > 0, "SimpleAccountFactory v0.7 missing on the fork");

        (signer, signerKey) = makeAddrAndKey("verex-aa-test paymaster signer");
        deployer = makeAddr("verex-aa-test paymaster deployer");
        (owner, ownerKey) = makeAddrAndKey("verex-aa-test account owner");
        target = makeAddr("verex-aa-test call target");
        bundler = payable(makeAddr("verex-aa-test bundler"));

        vm.deal(deployer, 20 ether);
        vm.startPrank(deployer);
        pm = new VerexPaymaster(EP, signer);
        pm.deposit{value: 10 ether}();
        vm.stopPrank();
    }

    // ---------------------------------------------------------------- deployment

    function test_deployedPaymasterState() public onlyFork {
        assertEq(address(pm.entryPoint()), address(EP), "entryPoint");
        assertEq(pm.verifyingSigner(), signer, "verifyingSigner");
        assertEq(pm.owner(), deployer, "owner is the deployer");
        assertEq(pm.getDeposit(), 10 ether, "deposit");
        assertEq(EP.balanceOf(address(pm)), 10 ether, "EntryPoint balanceOf");
    }

    function test_zeroSignerRejected() public onlyFork {
        vm.expectRevert(bytes("VerexPaymaster: zero signer"));
        new VerexPaymaster(EP, address(0));
    }

    function test_deployScript() public onlyFork {
        (address scriptDeployer, uint256 scriptDeployerKey) = makeAddrAndKey("verex-aa-test script deployer");
        vm.deal(scriptDeployer, 11 ether);
        vm.setEnv("PAYMASTER_SIGNER_ADDR", vm.toString(signer));
        vm.setEnv("VEREX_DEPLOYER_KEY", vm.toString(bytes32(scriptDeployerKey)));

        VerexPaymaster deployed = new DeployPaymaster().run();

        assertGt(address(deployed).code.length, 0, "deployed");
        assertEq(deployed.verifyingSigner(), signer, "verifyingSigner");
        assertEq(deployed.owner(), scriptDeployer, "owner is the broadcaster");
        assertEq(EP.balanceOf(address(deployed)), 10 ether, "10 ETH deposit");
    }

    // ---------------------------------------------------------------- hash layout (for the API)

    /// Pins the exact getHash inputs and paymasterAndData offsets the API reproduces.
    function test_getHashLayout() public onlyFork {
        PackedUserOperation memory op;
        op.sender = address(0x1111);
        op.nonce = 7;
        op.initCode = hex"aabb";
        op.callData = hex"ccdd";
        op.accountGasLimits = bytes32((uint256(0x11) << 128) | 0x22);
        op.preVerificationGas = 0x33;
        op.gasFees = bytes32((uint256(0x44) << 128) | 0x55);
        op.paymasterAndData = abi.encodePacked(address(pm), uint128(0x66), uint128(0x77));
        op.signature = hex"99";
        uint48 validUntil = 1000;
        uint48 validAfter = 10;

        bytes32 expected = keccak256(
            abi.encode(
                op.sender,
                op.nonce,
                keccak256(op.initCode),
                keccak256(op.callData),
                op.accountGasLimits,
                (uint256(0x66) << 128) | 0x77, // paymasterAndData[20:52] as one uint256
                op.preVerificationGas,
                op.gasFees,
                block.chainid,
                address(pm),
                validUntil,
                validAfter
            )
        );
        assertEq(pm.getHash(op, validUntil, validAfter), expected, "getHash inputs");

        // Neither the account signature nor anything after byte 52 of paymasterAndData is hashed.
        bytes memory sig = new bytes(65);
        sig[64] = 0x1b;
        op.signature = hex"1234";
        op.paymasterAndData = abi.encodePacked(op.paymasterAndData, abi.encode(validUntil, validAfter), sig);
        assertEq(pm.getHash(op, validUntil, validAfter), expected, "tail not hashed");
        assertEq(op.paymasterAndData.length, 20 + 16 + 16 + 64 + 65, "181 bytes with a 65-byte signature");

        (uint48 pu, uint48 pa, bytes memory ps) = pm.parsePaymasterAndData(op.paymasterAndData);
        assertEq(pu, validUntil, "validUntil at [52:84]");
        assertEq(pa, validAfter, "validAfter at [84:116]");
        assertEq(ps, sig, "signature at [116:]");
    }

    // ---------------------------------------------------------------- handleOps

    function test_sponsoredOpDeploysFreshAccount() public onlyFork {
        (PackedUserOperation memory op, address sender) = _newAccountOp(SALT);
        assertEq(sender.code.length, 0, "account is fresh");
        assertEq(sender.balance, 0, "account holds no ETH");
        _sponsor(op, uint48(block.timestamp) + VALIDITY, 0, signerKey);
        _signAccount(op);

        uint256 depositBefore = EP.balanceOf(address(pm));
        uint256 bundlerBefore = bundler.balance;
        vm.recordLogs();
        _handle(op);

        (bool found, bool success, address paymaster, uint256 gasCost) = _userOpEvent(sender);
        assertTrue(found, "UserOperationEvent");
        assertTrue(success, "inner call succeeded");
        assertEq(paymaster, address(pm), "sponsored by VerexPaymaster");
        assertGt(sender.code.length, 0, "account deployed");
        assertEq(EP.getNonce(sender, 0), 1, "nonce used");
        assertEq(sender.balance, 0, "account still holds no ETH");
        assertEq(EP.balanceOf(sender), 0, "account has no EntryPoint deposit");
        assertEq(depositBefore - EP.balanceOf(address(pm)), gasCost, "paymaster paid the gas");
        assertEq(bundler.balance - bundlerBefore, gasCost, "bundler was compensated");
        console2.log("deploy op actualGasCost (wei):", gasCost);
    }

    function test_sponsoredOpOnDeployedAccount() public onlyFork {
        (PackedUserOperation memory op, address sender) = _newAccountOp(SALT + 1);
        _sponsor(op, uint48(block.timestamp) + VALIDITY, 0, signerKey);
        _signAccount(op);
        _handle(op);
        assertGt(sender.code.length, 0, "account deployed");

        PackedUserOperation memory op2 = _baseOp(sender, "");
        assertEq(op2.nonce, 1, "second nonce");
        _sponsor(op2, uint48(block.timestamp) + VALIDITY, 0, signerKey);
        _signAccount(op2);
        vm.recordLogs();
        _handle(op2);
        (bool found, bool success, address paymaster,) = _userOpEvent(sender);
        assertTrue(found && success, "second op succeeded");
        assertEq(paymaster, address(pm), "sponsored");
        assertEq(EP.getNonce(sender, 0), 2, "nonce 2");
        assertEq(sender.balance, 0, "account still holds no ETH");
    }

    function test_tamperedValidUntilRevertsAA34() public onlyFork {
        (PackedUserOperation memory op,) = _newAccountOp(SALT + 2);
        uint48 validUntil = uint48(block.timestamp) + VALIDITY;
        bytes memory sig = _pmSignature(op, validUntil, 0, signerKey);
        op.paymasterAndData = _pmData(validUntil + 1, 0, sig); // signed for validUntil, claims validUntil+1
        _signAccount(op);
        _expectFailedOp("AA34 signature error");
        _handle(op);
    }

    function test_tamperedCallDataRevertsAA34() public onlyFork {
        (PackedUserOperation memory op,) = _newAccountOp(SALT + 3);
        _sponsor(op, uint48(block.timestamp) + VALIDITY, 0, signerKey);
        op.callData = abi.encodeCall(ISimpleAccount07.execute, (makeAddr("other target"), 0, ""));
        _signAccount(op); // the owner signs the swapped call; the paymaster never did
        _expectFailedOp("AA34 signature error");
        _handle(op);
    }

    function test_wrongSignerRevertsAA34() public onlyFork {
        (PackedUserOperation memory op,) = _newAccountOp(SALT + 4);
        (, uint256 strangerKey) = makeAddrAndKey("verex-aa-test stranger");
        _sponsor(op, uint48(block.timestamp) + VALIDITY, 0, strangerKey);
        _signAccount(op);
        _expectFailedOp("AA34 signature error");
        _handle(op);
    }

    function test_expiredRevertsAA32() public onlyFork {
        (PackedUserOperation memory op,) = _newAccountOp(SALT + 5);
        _sponsor(op, uint48(block.timestamp) - 1, 0, signerKey);
        _signAccount(op);
        _expectFailedOp("AA32 paymaster expired or not due");
        _handle(op);
    }

    /// Pitfall for pm_getPaymasterStubData: OpenZeppelin 5 ECDSA.recover reverts on a signature
    /// that recovers to address(0), so an all-zero placeholder fails validation with AA33 (revert)
    /// instead of AA34 (soft signature failure). A stub must carry a well-formed signature.
    function test_zeroPlaceholderSignatureRevertsAA33() public onlyFork {
        (PackedUserOperation memory op,) = _newAccountOp(SALT + 7);
        op.paymasterAndData = _pmData(uint48(block.timestamp) + VALIDITY, 0, new bytes(65));
        _signAccount(op);
        vm.expectRevert(
            abi.encodeWithSelector(
                IEntryPoint.FailedOpWithRevert.selector,
                uint256(0),
                "AA33 reverted",
                abi.encodeWithSelector(ECDSA.ECDSAInvalidSignature.selector)
            )
        );
        _handle(op);
    }

    /// Gas of validatePaymasterUserOp for a deploy op, to size paymasterVerificationGasLimit.
    function test_paymasterValidationGas() public onlyFork {
        (PackedUserOperation memory op,) = _newAccountOp(SALT + 6);
        uint48 validUntil = uint48(block.timestamp) + VALIDITY;
        _sponsor(op, validUntil, 0, signerKey);
        _signAccount(op);
        bytes32 userOpHash = EP.getUserOpHash(op);

        vm.prank(address(EP));
        uint256 before = gasleft();
        (bytes memory context, uint256 validationData) = pm.validatePaymasterUserOp(op, userOpHash, 1 ether);
        uint256 used = before - gasleft();

        assertEq(context.length, 0, "no postOp context");
        // validationData = sigFailed/aggregator (low 160 bits) | validUntil << 160 | validAfter << 208
        assertEq(validationData & type(uint160).max, 0, "signature accepted");
        assertEq((validationData >> 160) & type(uint48).max, validUntil, "validUntil packed");
        assertEq(validationData >> 208, 0, "validAfter packed");
        assertLt(used, PM_VERIFICATION_GAS, "fits paymasterVerificationGasLimit");
        console2.log("validatePaymasterUserOp gas:", used);
    }

    // ---------------------------------------------------------------- helpers

    function _baseOp(address sender, bytes memory initCode) internal view returns (PackedUserOperation memory op) {
        op.sender = sender;
        op.nonce = EP.getNonce(sender, 0);
        op.initCode = initCode;
        op.callData = abi.encodeCall(ISimpleAccount07.execute, (target, 0, ""));
        op.accountGasLimits = bytes32((uint256(VERIFICATION_GAS) << 128) | CALL_GAS);
        op.preVerificationGas = PRE_VERIFICATION_GAS;
        op.gasFees = bytes32((uint256(MAX_PRIORITY_FEE) << 128) | MAX_FEE);
    }

    function _newAccountOp(uint256 salt) internal view returns (PackedUserOperation memory op, address sender) {
        sender = FACTORY.getAddress(owner, salt);
        bytes memory initCode =
            abi.encodePacked(address(FACTORY), abi.encodeCall(ISimpleAccountFactory07.createAccount, (owner, salt)));
        op = _baseOp(sender, initCode);
    }

    function _pmData(uint48 validUntil, uint48 validAfter, bytes memory sig) internal view returns (bytes memory) {
        return
            abi.encodePacked(address(pm), PM_VERIFICATION_GAS, PM_POSTOP_GAS, abi.encode(validUntil, validAfter), sig);
    }

    /// What the API does: eth_call getHash with the 52-byte static prefix, then EIP-191 sign it.
    function _pmSignature(PackedUserOperation memory op, uint48 validUntil, uint48 validAfter, uint256 key)
        internal
        view
        returns (bytes memory)
    {
        op.paymasterAndData = abi.encodePacked(address(pm), PM_VERIFICATION_GAS, PM_POSTOP_GAS);
        bytes32 h = pm.getHash(op, validUntil, validAfter);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, MessageHashUtils.toEthSignedMessageHash(h));
        return abi.encodePacked(r, s, v);
    }

    function _sponsor(PackedUserOperation memory op, uint48 validUntil, uint48 validAfter, uint256 key) internal view {
        bytes memory sig = _pmSignature(op, validUntil, validAfter, key);
        op.paymasterAndData = _pmData(validUntil, validAfter, sig);
    }

    /// SimpleAccount v0.7 checks ECDSA(owner) over toEthSignedMessageHash(userOpHash). Signed last,
    /// because userOpHash covers paymasterAndData.
    function _signAccount(PackedUserOperation memory op) internal view {
        bytes32 h = EP.getUserOpHash(op);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ownerKey, MessageHashUtils.toEthSignedMessageHash(h));
        op.signature = abi.encodePacked(r, s, v);
    }

    function _handle(PackedUserOperation memory op) internal {
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = op;
        vm.prank(bundler, bundler);
        EP.handleOps(ops, bundler);
    }

    function _expectFailedOp(string memory reason) internal {
        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, uint256(0), reason));
    }

    function _userOpEvent(address sender)
        internal
        view
        returns (bool found, bool success, address paymaster, uint256 actualGasCost)
    {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            if (
                logs[i].emitter == address(EP) && logs[i].topics.length == 4
                    && logs[i].topics[0] == IEntryPoint.UserOperationEvent.selector
                    && address(uint160(uint256(logs[i].topics[2]))) == sender
            ) {
                paymaster = address(uint160(uint256(logs[i].topics[3])));
                (, success, actualGasCost,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                return (true, success, paymaster, actualGasCost);
            }
        }
    }
}
