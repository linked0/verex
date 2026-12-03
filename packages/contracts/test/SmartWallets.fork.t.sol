// SPDX-License-Identifier: MIT
// ^0.8.15 and no ^0.8.24 imports: it compiles together with CTFExchange / VerexCTFExchange (=0.8.15).
pragma solidity ^0.8.15;

import "forge-std/Test.sol";
import { IERC20 } from "openzeppelin-contracts/token/ERC20/IERC20.sol";

// Exchange A (the live legacy exchange) uses upstream types; exchange B uses the v2 copy, so its
// types are aliased (*V2). The two Order structs are different Solidity types.
import { CTFExchange } from "ctf-exchange/exchange/CTFExchange.sol";
import { IConditionalTokens } from "ctf-exchange/exchange/interfaces/IConditionalTokens.sol";
import { Order, Side, SignatureType } from "ctf-exchange/exchange/libraries/OrderStructs.sol";

import { VerexCTFExchange } from "../src/exchange-v2/VerexCTFExchange.sol";
import { ISignaturesEE as ISignaturesEEV2 } from "../src/exchange-v2/interfaces/ISignatures.sol";
import {
    Order as OrderV2,
    Side as SideV2,
    SignatureType as SignatureTypeV2
} from "../src/exchange-v2/libraries/OrderStructs.sol";
import { VerexSafeFactory } from "../src/safe/VerexSafeFactory.sol";
import { SafeApprovals } from "../src/safe/SafeApprovals.sol";
import { DeploySmartWallets } from "../script/DeploySmartWallets.s.sol";

interface ISafe130 {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
}

interface IErc1155 {
    function balanceOf(address, uint256) external view returns (uint256);
    function isApprovedForAll(address, address) external view returns (bool);
    function setApprovalForAll(address, bool) external;
    function safeTransferFrom(address, address, uint256, uint256, bytes calldata) external;
}

interface IHybridOwner {
    function owner() external view returns (address);
}

/// @notice Smart wallets on an IN-MEMORY fork of jay's anvil (:8545). Forge only reads from the
///         RPC; nothing is sent to anvil. Skipped (returns early) when FORK_URL is unset:
///           FORK_URL=http://127.0.0.1:8545 forge test --match-path test/SmartWallets.fork.t.sol
contract SmartWalletsForkTest is Test {
    // Live fork addresses (spec §2.1).
    CTFExchange internal constant A = CTFExchange(0x5CDb61BbEB1251637811776Dc336df5ae6893cE6);
    address internal constant CTF = 0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc;
    address internal constant JUSD = 0x9aAE996165b442F77405381fD520F5f5875a79eC;
    address internal constant OPERATOR = 0xABDB93C5642f3342D5195fcf8c1A735e32266d8B;
    address internal constant SAFE_L2_130 = 0x3E5c63644E683549055b9Be8653de26E0B4CD36E;
    address internal constant SAFE_FALLBACK_130 = 0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4;
    // Existing HybridDeleGator owned by anvil #1. Usable ONLY in memory (spec §2.1).
    address internal constant HYBRID_1 = 0x4663f3D1EB3d820dAE3335eB792ABE4E45e38c1b;
    // Safe 1.3.0 FallbackManager slot: keccak256("fallback_manager.handler.address").
    bytes32 internal constant FALLBACK_HANDLER_SLOT = 0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5;

    bool internal noFork;

    VerexCTFExchange internal B;
    SafeApprovals internal approvals;
    VerexSafeFactory internal F;

    // Fresh in-test keys (never anvil #0/#6-#9, the operator or demo wallets).
    uint256 internal ownerPk = uint256(keccak256("verex-sw-fork-owner"));
    address internal owner;
    uint256 internal sellerPk = uint256(keccak256("verex-sw-fork-seller"));
    address internal seller;
    address internal relayer = makeAddr("verex-sw-fork-relayer");

    function setUp() public {
        string memory url = vm.envOr("FORK_URL", string(""));
        if (bytes(url).length == 0) {
            noFork = true;
            return;
        }
        vm.createSelectFork(url);
        require(block.chainid == 11155111, "FORK_URL must be the local Sepolia fork");

        owner = vm.addr(ownerPk);
        seller = vm.addr(sellerPk);

        // 1. Deploy B, the approvals helper and F (this test contract is B's admin + operator).
        B = new VerexCTFExchange(JUSD, CTF, address(0), address(0));
        approvals = new SafeApprovals(JUSD, CTF, address(A), address(B));
        F = new VerexSafeFactory(SAFE_L2_130, SAFE_FALLBACK_130, address(approvals));
        B.setSafeFactory(address(F));

        // 2. A's admin is the operator.
        vm.prank(OPERATOR);
        A.setSafeFactory(address(F));
    }

    // ─────────────────────────────────────────────────────────────────────
    // Safe: address agreement, creation, approvals, ERC-1155 receipt
    // ─────────────────────────────────────────────────────────────────────

    function test_Fork_SafeAddress_CreateProxy_Approvals() public {
        if (noFork) return;

        address predicted = F.computeProxyAddress(owner);
        assertEq(A.getSafeAddress(owner), predicted, "A.getSafeAddress == F.computeProxyAddress");
        assertEq(B.getSafeAddress(owner), predicted, "B.getSafeAddress == F.computeProxyAddress");
        assertEq(predicted.code.length, 0, "not deployed yet");

        address safe = _createSafe(owner, ownerPk);
        assertEq(safe, predicted, "created Safe at the derived address");
        assertGt(safe.code.length, 0, "Safe deployed");

        address[] memory owners = ISafe130(safe).getOwners();
        assertEq(owners.length, 1);
        assertEq(owners[0], owner, "owner");
        assertEq(ISafe130(safe).getThreshold(), 1, "threshold 1");
        assertEq(address(uint160(uint256(vm.load(safe, FALLBACK_HANDLER_SLOT)))), SAFE_FALLBACK_130, "fallback handler");
        assertEq(owner.balance, 0, "owner never needed ETH");

        // Approvals made by the Safe itself during setup (SafeApprovals by delegatecall).
        assertEq(IERC20(JUSD).allowance(safe, address(A)), type(uint256).max, "jUSD allowance A");
        assertEq(IERC20(JUSD).allowance(safe, address(B)), type(uint256).max, "jUSD allowance B");
        assertTrue(IErc1155(CTF).isApprovedForAll(safe, address(A)), "CTF approval A");
        assertTrue(IErc1155(CTF).isApprovedForAll(safe, address(B)), "CTF approval B");

        // A second create for the same owner is refused.
        VerexSafeFactory.Sig memory sig = _createSig(ownerPk);
        vm.prank(relayer);
        vm.expectRevert("VerexSafeFactory: Safe already exists");
        F.createProxy(address(0), 0, payable(address(0)), sig);
    }

    function test_Fork_SafeReceivesErc1155() public {
        if (noFork) return;
        address safe = _createSafe(owner, ownerPk);

        (bytes32 conditionId, uint256 yesId, uint256 noId) = _freshCondition("verex-sw-fork: erc1155 receipt");
        _splitTo(seller, 10e6, conditionId);

        vm.prank(seller);
        IErc1155(CTF).safeTransferFrom(seller, safe, yesId, 10e6, "");
        assertEq(IErc1155(CTF).balanceOf(safe, yesId), 10e6, "Safe holds YES");
        assertEq(IErc1155(CTF).balanceOf(seller, noId), 10e6, "seller kept NO");
    }

    // ─────────────────────────────────────────────────────────────────────
    // Type 2 on exchange A: maker = Safe, signer = owner
    // ─────────────────────────────────────────────────────────────────────

    function test_Fork_Type2_MatchOnA() public {
        if (noFork) return;
        address safe = _createSafe(owner, ownerPk);

        (bytes32 conditionId, uint256 yesId, uint256 noId) = _freshCondition("verex-sw-fork: type 2 on A");
        vm.prank(OPERATOR);
        A.registerToken(yesId, noId, conditionId);

        deal(JUSD, safe, 60e6);
        _splitTo(seller, 100e6, conditionId);
        vm.prank(seller);
        IErc1155(CTF).setApprovalForAll(address(A), true);

        Order memory taker = Order({
            salt: 1,
            maker: safe,
            signer: owner,
            taker: address(0),
            tokenId: yesId,
            makerAmount: 60e6,
            takerAmount: 100e6,
            expiration: 0,
            nonce: A.nonces(safe),
            feeRateBps: 0,
            side: Side.BUY,
            signatureType: SignatureType.POLY_GNOSIS_SAFE,
            signature: ""
        });
        taker.signature = _sig(ownerPk, A.hashOrder(taker));
        A.validateOrder(taker);

        Order memory maker = Order({
            salt: 2,
            maker: seller,
            signer: seller,
            taker: address(0),
            tokenId: yesId,
            makerAmount: 100e6,
            takerAmount: 60e6,
            expiration: 0,
            nonce: A.nonces(seller),
            feeRateBps: 0,
            side: Side.SELL,
            signatureType: SignatureType.EOA,
            signature: ""
        });
        maker.signature = _sig(sellerPk, A.hashOrder(maker));

        Order[] memory makers = new Order[](1);
        makers[0] = maker;
        uint256[] memory fills = new uint256[](1);
        fills[0] = 100e6;

        vm.prank(OPERATOR);
        A.matchOrders(taker, makers, 60e6, fills);

        assertEq(IErc1155(CTF).balanceOf(safe, yesId), 100e6, "Safe received 100 YES");
        assertEq(IERC20(JUSD).balanceOf(safe), 0, "Safe paid 60 jUSD");
        assertEq(IERC20(JUSD).balanceOf(seller), 60e6, "seller received 60 jUSD");
    }

    // ─────────────────────────────────────────────────────────────────────
    // Type 3 on exchange B: the existing HybridDeleGator (owner anvil #1), raw-digest 1271
    // ─────────────────────────────────────────────────────────────────────

    function test_Fork_Type3_HybridOnB() public {
        if (noFork) return;
        uint256 owner1Pk = vm.deriveKey("test test test test test test test test test test test junk", 1);
        assertEq(IHybridOwner(HYBRID_1).owner(), vm.addr(owner1Pk), "Hybrid owner is anvil #1");
        assertGt(HYBRID_1.code.length, 0, "Hybrid deployed");

        (bytes32 conditionId, uint256 yesId, uint256 noId) = _freshCondition("verex-sw-fork: type 3 on B");
        B.registerToken(yesId, noId, conditionId); // this contract is B's admin

        deal(JUSD, HYBRID_1, 60e6);
        vm.prank(HYBRID_1);
        IERC20(JUSD).approve(address(B), type(uint256).max);
        _splitTo(seller, 100e6, conditionId);
        vm.prank(seller);
        IErc1155(CTF).setApprovalForAll(address(B), true);

        OrderV2 memory taker = OrderV2({
            salt: 3,
            maker: HYBRID_1,
            signer: HYBRID_1,
            taker: address(0),
            tokenId: yesId,
            makerAmount: 60e6,
            takerAmount: 100e6,
            expiration: 0,
            nonce: B.nonces(HYBRID_1),
            feeRateBps: 0,
            side: SideV2.BUY,
            signatureType: SignatureTypeV2.POLY_1271,
            signature: ""
        });
        bytes32 digest = B.hashOrder(taker);

        // A wrong key is rejected by the account, so by B.
        taker.signature = _sig(uint256(keccak256("not-anvil-1")), digest);
        vm.expectRevert(ISignaturesEEV2.InvalidSignature.selector);
        B.validateOrder(taker);

        // The owner's plain signature over the raw order digest is accepted (no wrapping).
        taker.signature = _sig(owner1Pk, digest);
        B.validateOrder(taker);

        OrderV2 memory maker = OrderV2({
            salt: 4,
            maker: seller,
            signer: seller,
            taker: address(0),
            tokenId: yesId,
            makerAmount: 100e6,
            takerAmount: 60e6,
            expiration: 0,
            nonce: B.nonces(seller),
            feeRateBps: 0,
            side: SideV2.SELL,
            signatureType: SignatureTypeV2.EOA,
            signature: ""
        });
        maker.signature = _sig(sellerPk, B.hashOrder(maker));

        OrderV2[] memory makers = new OrderV2[](1);
        makers[0] = maker;
        uint256[] memory fills = new uint256[](1);
        fills[0] = 100e6;

        B.matchOrders(taker, makers, 60e6, fills); // this contract is B's operator

        assertEq(IErc1155(CTF).balanceOf(HYBRID_1, yesId), 100e6, "Hybrid received 100 YES");
        assertEq(IERC20(JUSD).balanceOf(seller), 60e6, "seller received 60 jUSD");
    }

    // ─────────────────────────────────────────────────────────────────────
    // The deploy script itself, run in memory with a fresh deployer key
    // ─────────────────────────────────────────────────────────────────────

    function test_Fork_DeployScript_InMemory() public {
        if (noFork) return;
        address factoryOnA = A.getSafeFactory(); // set by setUp
        uint256 deployerPk = uint256(keccak256("verex-sw-fork-deployer"));
        address deployer = vm.addr(deployerPk);
        vm.deal(deployer, 10 ether);

        // Fresh throwaway key for this in-memory run only (the real VEREX_DEPLOYER_KEY is never read here).
        vm.setEnv("VEREX_DEPLOYER_KEY", vm.toString(bytes32(deployerPk)));
        vm.setEnv("JUSD_ADDR", vm.toString(JUSD));
        vm.setEnv("CTF_ADDR", vm.toString(CTF));
        vm.setEnv("EXCHANGE_ADDR", vm.toString(address(A)));
        vm.setEnv("SAFE_MASTER_COPY", vm.toString(SAFE_L2_130));
        vm.setEnv("SAFE_FALLBACK_HANDLER", vm.toString(SAFE_FALLBACK_130));
        // Full-deploy mode: an empty SAFE_FACTORY_ADDR means "deploy a new F", so a value left in
        // the shell (e.g. while working on --redeploy-b) can't switch this run into redeploy-B mode.
        vm.setEnv("SAFE_FACTORY_ADDR", "");

        DeploySmartWallets script = new DeploySmartWallets();

        // An OPERATOR_ADDR that is not A's admin is refused before anything is deployed.
        vm.setEnv("OPERATOR_ADDR", vm.toString(makeAddr("not-the-operator")));
        vm.expectRevert("OPERATOR_ADDR is not exchange A's admin");
        script.run();

        vm.setEnv("OPERATOR_ADDR", vm.toString(OPERATOR));
        (address exB, address sa, address f) = script.run();

        VerexCTFExchange b = VerexCTFExchange(exB);
        assertGt(exB.code.length, 0, "B deployed");
        assertEq(b.getCollateral(), JUSD);
        assertEq(b.getCtf(), CTF);
        assertEq(b.getSafeFactory(), f, "B.safeFactory == F");
        assertTrue(b.isAdmin(OPERATOR) && b.isOperator(OPERATOR), "operator roles on B");
        assertTrue(b.isAdmin(deployer) && b.isOperator(deployer), "deployer keeps admin on B");
        assertEq(SafeApprovals(sa).exA(), address(A));
        assertEq(SafeApprovals(sa).exB(), exB);
        assertEq(VerexSafeFactory(f).approvals(), sa);
        assertEq(VerexSafeFactory(f).admin(), deployer, "deployer is F's admin");
        assertEq(VerexSafeFactory(f).masterCopy(), SAFE_L2_130);
        assertEq(VerexSafeFactory(f).fallbackHandler(), SAFE_FALLBACK_130);
        assertEq(A.getSafeFactory(), factoryOnA, "script never touches A");
    }

    // ─────────────────────────────────────────────────────────────────────
    // Helpers
    // ─────────────────────────────────────────────────────────────────────

    function _createSig(uint256 pk) internal view returns (VerexSafeFactory.Sig memory sig) {
        bytes32 structHash = keccak256(abi.encode(F.CREATE_PROXY_TYPEHASH(), address(0), uint256(0), address(0)));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", F.domainSeparator(), structHash));
        (sig.v, sig.r, sig.s) = vm.sign(pk, digest);
    }

    /// The relayer submits the owner's CreateProxy(0, 0, 0) signature; the owner pays nothing.
    function _createSafe(address o, uint256 pk) internal returns (address safe) {
        safe = F.computeProxyAddress(o);
        VerexSafeFactory.Sig memory sig = _createSig(pk);
        vm.expectEmit(false, false, false, true, address(F));
        emit ProxyCreation(safe, o);
        vm.prank(relayer);
        F.createProxy(address(0), 0, payable(address(0)), sig);
    }

    event ProxyCreation(address proxy, address owner);

    function _sig(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// A fresh condition on the forked CTF (prepareCondition is permissionless).
    function _freshCondition(string memory question)
        internal
        returns (bytes32 conditionId, uint256 yesId, uint256 noId)
    {
        address oracle = makeAddr("verex-sw-fork-oracle");
        bytes32 questionId = keccak256(bytes(question));
        IConditionalTokens(CTF).prepareCondition(oracle, questionId, 2);
        conditionId = keccak256(abi.encodePacked(oracle, questionId, uint256(2)));
        IConditionalTokens ctf = IConditionalTokens(CTF);
        yesId = ctf.getPositionId(IERC20(JUSD), ctf.getCollectionId(bytes32(0), conditionId, 1));
        noId = ctf.getPositionId(IERC20(JUSD), ctf.getCollectionId(bytes32(0), conditionId, 2));
    }

    /// Gives `who` `amount` of both outcomes of `conditionId` (via deal + split).
    function _splitTo(address who, uint256 amount, bytes32 conditionId) internal {
        deal(JUSD, who, IERC20(JUSD).balanceOf(who) + amount);
        vm.prank(who);
        IERC20(JUSD).approve(CTF, amount);
        uint256[] memory partition = new uint256[](2);
        partition[0] = 1;
        partition[1] = 2;
        vm.prank(who);
        IConditionalTokens(CTF).splitPosition(IERC20(JUSD), bytes32(0), conditionId, partition, amount);
    }
}
