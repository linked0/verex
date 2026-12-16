// SPDX-License-Identifier: MIT
// ^0.8.15: shares a compile unit with VerexCTFExchange / CTFExchange (both =0.8.15).
pragma solidity ^0.8.15;

import "forge-std/Test.sol";
import { IERC20 } from "openzeppelin-contracts/token/ERC20/IERC20.sol";

// Exchange B (the Verex v2 copy). Its Order is a different type from upstream's, so the upstream
// types below are aliased (Up*).
import { VerexCTFExchange } from "../src/exchange-v2/VerexCTFExchange.sol";
import { IConditionalTokens } from "../src/exchange-v2/interfaces/IConditionalTokens.sol";
import { ISignaturesEE } from "../src/exchange-v2/interfaces/ISignatures.sol";
import { Order, Side, SignatureType, ORDER_TYPEHASH } from "../src/exchange-v2/libraries/OrderStructs.sol";

// Upstream exchange A, only for the hashOrder comparison.
import { CTFExchange } from "ctf-exchange/exchange/CTFExchange.sol";
import {
    Order as UpOrder,
    Side as UpSide,
    SignatureType as UpSignatureType,
    ORDER_TYPEHASH as UP_ORDER_TYPEHASH
} from "ctf-exchange/exchange/libraries/OrderStructs.sol";

import { VerexSafeFactory } from "../src/safe/VerexSafeFactory.sol";
import { SafeApprovals } from "../src/safe/SafeApprovals.sol";
import { JUSD } from "../src/JUSD.sol";
import { Mock1271Account } from "./mocks/Mock1271Account.sol";

/// @notice Exchange B (VerexCTFExchange): order type 3 (POLY_1271) through an ERC-1271 account,
///         explicit per-type branches, and the unchanged type-0 path. No fork; set up like
///         CTFFillOrder.t.sol.
contract VerexExchange1271Test is Test {
    IConditionalTokens internal ctf;
    JUSD internal jusd;
    VerexCTFExchange internal exchange;

    address internal oracle = makeAddr("oracle");
    bytes32 internal questionId = keccak256("verex-1271: will it rain?");
    bytes32 internal conditionId;
    uint256 internal yesId;
    uint256 internal noId;

    // Owner key of the smart account (signs the raw order digest).
    uint256 internal ownerPk = uint256(keccak256("verex-1271-owner"));
    address internal owner;
    Mock1271Account internal account;

    // Plain EOA counterparty.
    uint256 internal eoaPk = uint256(keccak256("verex-1271-eoa"));
    address internal eoa;

    address internal operator = makeAddr("operator");

    function setUp() public {
        owner = vm.addr(ownerPk);
        eoa = vm.addr(eoaPk);

        ctf = IConditionalTokens(_deployCTF());
        jusd = new JUSD();
        exchange = new VerexCTFExchange(address(jusd), address(ctf), address(0), address(0));

        ctf.prepareCondition(oracle, questionId, 2);
        conditionId = keccak256(abi.encodePacked(oracle, questionId, uint256(2)));
        yesId = ctf.getPositionId(IERC20(address(jusd)), ctf.getCollectionId(bytes32(0), conditionId, 1));
        noId = ctf.getPositionId(IERC20(address(jusd)), ctf.getCollectionId(bytes32(0), conditionId, 2));

        exchange.registerToken(yesId, noId, conditionId);
        exchange.addOperator(operator);

        // Operator inventory: 1000 YES + 1000 NO, approved to the exchange.
        _mintAndSplit(operator, 1000e6);
        _approveCtf(operator, address(exchange));

        account = new Mock1271Account(owner);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Type 3: fill and match
    // ─────────────────────────────────────────────────────────────────────

    function test_Type3_FillOrder_Buy() public {
        _fundAndApproveJusd(address(account), 60e6);

        Order memory order = _order(address(account), address(account), yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_1271);
        _sign(order, ownerPk);

        exchange.validateOrder(order); // the eth_call pre-check the API runs

        vm.prank(operator);
        exchange.fillOrder(order, 60e6);

        assertEq(jusd.balanceOf(address(account)), 0, "account paid 60 jUSD");
        assertEq(_balance1155(address(account), yesId), 100e6, "account received 100 YES");
        assertEq(jusd.balanceOf(operator), 60e6, "operator received 60 jUSD");
    }

    /// Type-3 BUY as the taker against a type-0 SELL (COMPLEMENTARY).
    function test_Type3_MatchOrders_TakerBuy_vs_EoaSell() public {
        _fundAndApproveJusd(address(account), 60e6);
        _mintAndSplit(eoa, 100e6);
        _approveCtf(eoa, address(exchange));

        Order memory taker = _order(address(account), address(account), yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_1271);
        _sign(taker, ownerPk);
        Order memory maker = _order(eoa, eoa, yesId, 100e6, 60e6, Side.SELL, SignatureType.EOA);
        _sign(maker, eoaPk);

        Order[] memory makers = new Order[](1);
        makers[0] = maker;
        uint256[] memory fills = new uint256[](1);
        fills[0] = 100e6;

        vm.prank(operator);
        exchange.matchOrders(taker, makers, 60e6, fills);

        assertEq(_balance1155(address(account), yesId), 100e6, "account got YES");
        assertEq(jusd.balanceOf(eoa), 60e6, "seller got jUSD");
        assertEq(_balance1155(eoa, yesId), 0, "seller YES gone");
    }

    /// Type-3 BUY YES as a maker against a type-0 BUY NO taker (MINT).
    function test_Type3_MatchOrders_MakerBuy_Mint() public {
        _fundAndApproveJusd(address(account), 60e6);
        _fundAndApproveJusd(eoa, 40e6);

        Order memory taker = _order(eoa, eoa, noId, 40e6, 100e6, Side.BUY, SignatureType.EOA);
        _sign(taker, eoaPk);
        Order memory maker = _order(address(account), address(account), yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_1271);
        _sign(maker, ownerPk);

        Order[] memory makers = new Order[](1);
        makers[0] = maker;
        uint256[] memory fills = new uint256[](1);
        fills[0] = 60e6;

        vm.prank(operator);
        exchange.matchOrders(taker, makers, 40e6, fills);

        assertEq(_balance1155(address(account), yesId), 100e6, "account got YES");
        assertEq(_balance1155(eoa, noId), 100e6, "eoa got NO");
        assertEq(jusd.balanceOf(address(account)), 0, "account paid");
    }

    // ─────────────────────────────────────────────────────────────────────
    // Type 3: rejections
    // ─────────────────────────────────────────────────────────────────────

    function test_Type3_WrongSignature_InvalidSignature() public {
        _fundAndApproveJusd(address(account), 60e6);
        Order memory order = _order(address(account), address(account), yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_1271);
        _sign(order, uint256(keccak256("not-the-owner")));

        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        exchange.validateOrder(order);

        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        vm.prank(operator);
        exchange.fillOrder(order, 60e6);
    }

    /// signer must equal maker for type 3, even when the signer is another account of the same owner
    /// or the owner EOA itself.
    function test_Type3_SignerNotMaker_InvalidSignature() public {
        Mock1271Account other = new Mock1271Account(owner);

        Order memory order = _order(address(account), address(other), yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_1271);
        _sign(order, ownerPk);
        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        exchange.validateOrder(order);

        order = _order(address(account), owner, yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_1271);
        _sign(order, ownerPk);
        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        exchange.validateOrder(order);
    }

    /// A maker with no code (e.g. a counterfactual 4337 account, or a plain EOA) fails type 3 even
    /// with a valid ECDSA signature by that address.
    function test_Type3_MakerWithoutCode_InvalidSignature() public {
        assertEq(eoa.code.length, 0);
        Order memory order = _order(eoa, eoa, yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_1271);
        _sign(order, eoaPk);
        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        exchange.validateOrder(order);
    }

    /// A hostile account that burns gas is cut off at the 200k cap and the order is simply invalid.
    function test_Type3_GasCap_BurnGasAccount() public {
        account.setMode(Mock1271Account.Mode.BurnGas);
        Order memory order = _order(address(account), address(account), yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_1271);
        _sign(order, ownerPk);

        uint256 before = gasleft();
        try exchange.validateOrder{gas: 5_000_000}(order) {
            fail("burn-gas account must not validate");
        } catch (bytes memory reason) {
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(reason), ISignaturesEE.InvalidSignature.selector, "InvalidSignature");
        }
        uint256 used = before - gasleft();
        emit log_named_uint("validateOrder gas with a burn-gas 1271 maker", used);
        assertLt(used, 300_000, "cap held: far below the 5M forwarded");
    }

    /// Only an exact 32-byte magic return counts.
    function test_Type3_LongReturn_InvalidSignature() public {
        account.setMode(Mock1271Account.Mode.LongReturn);
        Order memory order = _order(address(account), address(account), yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_1271);
        _sign(order, ownerPk);
        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        exchange.validateOrder(order);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Types 0, 1, 2
    // ─────────────────────────────────────────────────────────────────────

    function test_Type0_FillOrder_AsBefore() public {
        _fundAndApproveJusd(eoa, 60e6);
        Order memory order = _order(eoa, eoa, yesId, 60e6, 100e6, Side.BUY, SignatureType.EOA);
        _sign(order, eoaPk);

        vm.prank(operator);
        exchange.fillOrder(order, 60e6);
        assertEq(_balance1155(eoa, yesId), 100e6);
    }

    function test_Type0_SignerNotMaker_InvalidSignature() public {
        Order memory order = _order(eoa, owner, yesId, 60e6, 100e6, Side.BUY, SignatureType.EOA);
        _sign(order, ownerPk);
        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        exchange.validateOrder(order);
    }

    /// Type 0 never consults ERC-1271: an account maker with a valid owner signature is rejected.
    function test_Type0_ContractMakerNotAccepted() public {
        Order memory order = _order(address(account), address(account), yesId, 60e6, 100e6, Side.BUY, SignatureType.EOA);
        _sign(order, ownerPk);
        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        exchange.validateOrder(order);
    }

    /// With safeFactory == 0, type 2 returns false (InvalidSignature) instead of reverting on a call
    /// to a codeless factory (upstream behaviour).
    function test_Type2_ZeroFactory_InvalidSignature() public {
        assertEq(exchange.getSafeFactory(), address(0));
        Order memory order = _order(makeAddr("someSafe"), owner, yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_GNOSIS_SAFE);
        _sign(order, ownerPk);
        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        exchange.validateOrder(order);
    }

    /// Same for type 1 with proxyFactory == 0.
    function test_Type1_ZeroFactory_InvalidSignature() public {
        Order memory order = _order(makeAddr("someProxy"), owner, yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_PROXY);
        _sign(order, ownerPk);
        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        exchange.validateOrder(order);
    }

    /// With VerexSafeFactory set, type 2 validates for maker = factory-derived Safe of the signer.
    /// (The exchange only re-derives the address; deployment is the API's check.)
    function test_Type2_WithFactory_ValidatesDerivedSafe() public {
        VerexSafeFactory factory = _factoryWithDummySingleton();
        exchange.setSafeFactory(address(factory));

        address safe = factory.computeProxyAddress(owner);
        assertEq(exchange.getSafeAddress(owner), safe, "exchange and factory agree");

        Order memory order = _order(safe, owner, yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_GNOSIS_SAFE);
        _sign(order, ownerPk);
        exchange.validateOrder(order);

        // Someone else's Safe address fails.
        order = _order(factory.computeProxyAddress(eoa), owner, yesId, 60e6, 100e6, Side.BUY, SignatureType.POLY_GNOSIS_SAFE);
        _sign(order, ownerPk);
        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        exchange.validateOrder(order);
    }

    // ─────────────────────────────────────────────────────────────────────
    // Hashing: same as upstream except verifyingContract
    // ─────────────────────────────────────────────────────────────────────

    function test_HashOrder_EqualsUpstreamExceptVerifyingContract() public {
        CTFExchange upstream = new CTFExchange(address(jusd), address(ctf), address(0), address(0));
        assertEq(ORDER_TYPEHASH, UP_ORDER_TYPEHASH, "typehash unchanged");

        Order memory b = _order(eoa, eoa, yesId, 60e6, 100e6, Side.BUY, SignatureType.EOA);
        UpOrder memory a = UpOrder({
            salt: b.salt,
            maker: b.maker,
            signer: b.signer,
            taker: b.taker,
            tokenId: b.tokenId,
            makerAmount: b.makerAmount,
            takerAmount: b.takerAmount,
            expiration: b.expiration,
            nonce: b.nonce,
            feeRateBps: b.feeRateBps,
            side: UpSide.BUY,
            signatureType: UpSignatureType.EOA,
            signature: ""
        });

        bytes32 structHash = _structHash(b);
        assertEq(upstream.hashOrder(a), _digest(address(upstream), structHash), "upstream digest");
        assertEq(exchange.hashOrder(b), _digest(address(exchange), structHash), "v2 digest");
        assertEq(exchange.domainSeparator(), _domain(address(exchange)), "v2 domain: Polymarket CTF Exchange/1");
        assertTrue(exchange.hashOrder(b) != upstream.hashOrder(a), "only verifyingContract differs");

        // Type 3 still hashes signatureType as uint8.
        b.signatureType = SignatureType.POLY_1271;
        assertEq(exchange.hashOrder(b), _digest(address(exchange), _structHash(b)), "type-3 digest");
    }

    // ─────────────────────────────────────────────────────────────────────
    // VerexSafeFactory (no Safe singleton needed)
    // ─────────────────────────────────────────────────────────────────────

    function test_SafeFactory_TypehashAndDomain() public {
        VerexSafeFactory factory = _factoryWithDummySingleton();
        assertEq(bytes4(factory.CREATE_PROXY_TYPEHASH()), bytes4(0xdee5f558), "CreateProxy typehash");
        assertEq(
            factory.domainSeparator(),
            keccak256(
                abi.encode(
                    keccak256("EIP712Domain(string name,uint256 chainId,address verifyingContract)"),
                    keccak256("Polymarket Contract Proxy Factory"),
                    block.chainid,
                    address(factory)
                )
            )
        );
    }

    /// The approvals slot is admin-only, and changing it never moves a Safe address.
    function test_SafeFactory_ApprovalsSlot_AdminOnly_AddressStable() public {
        VerexSafeFactory factory = _factoryWithDummySingleton();
        address before = factory.computeProxyAddress(owner);

        SafeApprovals next = new SafeApprovals(address(jusd), address(ctf), address(exchange), address(0));
        vm.prank(makeAddr("stranger"));
        vm.expectRevert("VerexSafeFactory: not admin");
        factory.setApprovals(address(next));

        factory.setApprovals(address(next));
        assertEq(factory.approvals(), address(next));
        assertEq(factory.computeProxyAddress(owner), before, "address independent of approvals");

        vm.expectRevert("VerexSafeFactory: approvals has no code");
        factory.setApprovals(makeAddr("eoa-approvals"));

        factory.setAdmin(makeAddr("newAdmin"));
        vm.expectRevert("VerexSafeFactory: not admin");
        factory.setApprovals(address(0));
    }

    function test_SafeApprovals_OnlyDelegateCall() public {
        SafeApprovals helper = new SafeApprovals(address(jusd), address(ctf), address(exchange), address(0));
        vm.expectRevert(SafeApprovals.OnlyDelegateCall.selector);
        helper.approveExchanges();
    }

    // ─────────────────────────────────────────────────────────────────────
    // Helpers
    // ─────────────────────────────────────────────────────────────────────

    function _order(
        address maker,
        address signer,
        uint256 tokenId,
        uint256 makerAmount,
        uint256 takerAmount,
        Side side,
        SignatureType sigType
    ) internal view returns (Order memory) {
        return Order({
            salt: uint256(keccak256(abi.encode(maker, signer, tokenId, makerAmount, takerAmount, side, sigType))),
            maker: maker,
            signer: signer,
            taker: address(0),
            tokenId: tokenId,
            makerAmount: makerAmount,
            takerAmount: takerAmount,
            expiration: 0,
            nonce: exchange.nonces(maker),
            feeRateBps: 0,
            side: side,
            signatureType: sigType,
            signature: ""
        });
    }

    /// Raw 65-byte ECDSA over the full order digest (what a provider's eth_signTypedData_v4 returns).
    function _sign(Order memory order, uint256 pk) internal view {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, exchange.hashOrder(order));
        order.signature = abi.encodePacked(r, s, v);
    }

    function _structHash(Order memory o) internal pure returns (bytes32) {
        return keccak256(
            abi.encode(
                ORDER_TYPEHASH,
                o.salt,
                o.maker,
                o.signer,
                o.taker,
                o.tokenId,
                o.makerAmount,
                o.takerAmount,
                o.expiration,
                o.nonce,
                o.feeRateBps,
                uint8(o.side),
                uint8(o.signatureType)
            )
        );
    }

    function _domain(address verifyingContract) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Polymarket CTF Exchange"),
                keccak256("1"),
                block.chainid,
                verifyingContract
            )
        );
    }

    function _digest(address verifyingContract, bytes32 structHash) internal view returns (bytes32) {
        return keccak256(abi.encodePacked("\x19\x01", _domain(verifyingContract), structHash));
    }

    function _factoryWithDummySingleton() internal returns (VerexSafeFactory) {
        address singleton = makeAddr("safeSingleton");
        vm.etch(singleton, hex"00");
        SafeApprovals helper = new SafeApprovals(address(jusd), address(ctf), address(exchange), address(0));
        return new VerexSafeFactory(singleton, makeAddr("fallbackHandler"), address(helper));
    }

    function _fundAndApproveJusd(address who, uint256 amount) internal {
        jusd.mint(who, amount);
        vm.prank(who);
        jusd.approve(address(exchange), type(uint256).max);
    }

    function _mintAndSplit(address who, uint256 amount) internal {
        jusd.mint(who, amount);
        vm.prank(who);
        jusd.approve(address(ctf), amount);
        uint256[] memory partition = new uint256[](2);
        partition[0] = 1;
        partition[1] = 2;
        vm.prank(who);
        ctf.splitPosition(IERC20(address(jusd)), bytes32(0), conditionId, partition, amount);
    }

    function _approveCtf(address who, address spender) internal {
        vm.prank(who);
        (bool ok,) = address(ctf).call(abi.encodeWithSignature("setApprovalForAll(address,bool)", spender, true));
        require(ok, "setApprovalForAll failed");
    }

    function _balance1155(address holder, uint256 tokenId) internal view returns (uint256) {
        (bool ok, bytes memory data) =
            address(ctf).staticcall(abi.encodeWithSignature("balanceOf(address,uint256)", holder, tokenId));
        require(ok, "balanceOf failed");
        return abi.decode(data, (uint256));
    }

    function _deployCTF() internal returns (address addr) {
        bytes memory bytecode =
            vm.parseJsonBytes(vm.readFile("lib/ctf-exchange/artifacts/ConditionalTokens.json"), ".bytecode.object");
        assembly {
            addr := create(0, add(bytecode, 0x20), mload(bytecode))
        }
        require(addr != address(0), "CTF deployment failed");
    }
}
