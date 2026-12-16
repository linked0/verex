// SPDX-License-Identifier: MIT
// ^0.8.15: shares a compile unit with VerexCTFExchange (=0.8.15).
pragma solidity ^0.8.15;

import "forge-std/Test.sol";
import { IERC20 } from "openzeppelin-contracts/token/ERC20/IERC20.sol";

import { VerexCTFExchange } from "../src/exchange-v2/VerexCTFExchange.sol";
import { IConditionalTokens } from "../src/exchange-v2/interfaces/IConditionalTokens.sol";
import { ISignaturesEE } from "../src/exchange-v2/interfaces/ISignatures.sol";
import { ITradingEE } from "../src/exchange-v2/interfaces/ITrading.sol";
import { Order, Side, SignatureType } from "../src/exchange-v2/libraries/OrderStructs.sol";
import { JUSD } from "../src/JUSD.sol";

/// @notice Order type 4 (AGENT): the maker is the owner's account, the signer is an agent key the
///         owner approved with `setAgent(agent, cap, expiry)`. No fork; set up like
///         VerexExchange1271.t.sol.
///
///         "Fails to validate" means `validateOrder` reverts, which is what the API checks before
///         it takes an order. A sell and a fill over the cap pass that check and revert in the fill,
///         so those two are tested through a fill.
contract VerexExchangeAgentTest is Test {
    // Mirrors ISignaturesEE (an event can't be emitted through another contract's name in 0.8.15).
    event AgentSet(address indexed maker, address indexed agent, uint128 cap, uint64 expiry);

    IConditionalTokens internal ctf;
    JUSD internal jusd;
    VerexCTFExchange internal exchange;

    address internal oracle = makeAddr("oracle");
    bytes32 internal questionId = keccak256("verex-agent: will it rain?");
    bytes32 internal conditionId;
    uint256 internal yesId;
    uint256 internal noId;

    /// The owner: the maker of every agent order. Its key signs none of them.
    uint256 internal ownerPk = uint256(keccak256("verex-agent-owner"));
    address internal owner;
    /// The agent's key. It holds nothing and has approved nothing.
    uint256 internal agentPk = uint256(keccak256("verex-agent-key"));
    address internal agent;
    /// A plain counterparty.
    uint256 internal eoaPk = uint256(keccak256("verex-agent-eoa"));
    address internal eoa;

    address internal operator = makeAddr("operator");

    uint64 internal expiry;

    function setUp() public {
        vm.warp(1_800_000_000); // a real date, so "in the past" can be tested
        expiry = uint64(block.timestamp + 1 days);

        owner = vm.addr(ownerPk);
        agent = vm.addr(agentPk);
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

        _mintAndSplit(operator, 1000e6);
        _approveCtf(operator, address(exchange));
        _fundAndApproveJusd(owner, 1000e6);
    }

    // ─────────────────────────────────────────────────────────────────────
    // A buy: who pays, who receives, and what it costs the cap
    // ─────────────────────────────────────────────────────────────────────

    function test_Agent_FillOrder_Buy_SpendsTheCap() public {
        _setAgent(owner, agent, 100e6, expiry);
        Order memory order = _agentBuy(60e6, 100e6);

        exchange.validateOrder(order); // the eth_call pre-check the API runs
        _fill(order, 60e6);

        assertEq(jusd.balanceOf(owner), 940e6, "owner paid 60 jUSD");
        assertEq(_balance1155(owner, yesId), 100e6, "owner received 100 YES");
        assertEq(jusd.balanceOf(agent), 0, "agent holds no jUSD");
        assertEq(_balance1155(agent, yesId), 0, "agent holds no YES");
        _assertLimit(owner, agent, 40e6, expiry);
    }

    function test_Agent_PartialFills_SubtractOnlyTheirPart() public {
        _setAgent(owner, agent, 100e6, expiry);
        Order memory order = _agentBuy(60e6, 100e6);

        _fill(order, 15e6);
        _assertLimit(owner, agent, 85e6, expiry);
        assertEq(_balance1155(owner, yesId), 25e6, "a quarter of the order");

        _fill(order, 45e6);
        _assertLimit(owner, agent, 40e6, expiry);
        assertEq(_balance1155(owner, yesId), 100e6, "the whole order");
    }

    /// The cap is a total over all of the agent's orders, not a limit per order.
    function test_Agent_CapIsSharedByItsOrders() public {
        _setAgent(owner, agent, 100e6, expiry);
        _fill(_agentBuy(60e6, 100e6), 60e6);

        Order memory second = _agentBuy(50e6, 100e6);
        vm.expectRevert(ISignaturesEE.AgentLimitExceeded.selector);
        _fill(second, 50e6);

        _fill(second, 40e6); // what is left still fills
        _assertLimit(owner, agent, 0, expiry);
        assertEq(jusd.balanceOf(owner), 900e6, "the owner spent exactly the cap");
    }

    /// Agent BUY as the taker against a plain SELL: the case the API settles most often.
    function test_Agent_MatchOrders_TakerBuy_vs_EoaSell() public {
        _setAgent(owner, agent, 60e6, expiry);
        _mintAndSplit(eoa, 100e6);
        _approveCtf(eoa, address(exchange));

        Order memory taker = _agentBuy(60e6, 100e6);
        Order memory maker = _order(eoa, eoa, yesId, 100e6, 60e6, Side.SELL, SignatureType.EOA);
        _sign(maker, eoaPk);

        _match(taker, maker, 60e6, 100e6);

        assertEq(_balance1155(owner, yesId), 100e6, "owner got YES");
        assertEq(jusd.balanceOf(eoa), 60e6, "seller got jUSD");
        _assertLimit(owner, agent, 0, expiry);
    }

    /// Agent BUY resting on the book, hit by a plain SELL taker.
    function test_Agent_MatchOrders_MakerBuy_vs_EoaSell() public {
        _setAgent(owner, agent, 100e6, expiry);
        _mintAndSplit(eoa, 100e6);
        _approveCtf(eoa, address(exchange));

        Order memory taker = _order(eoa, eoa, yesId, 100e6, 60e6, Side.SELL, SignatureType.EOA);
        _sign(taker, eoaPk);

        _match(taker, _agentBuy(60e6, 100e6), 100e6, 60e6);

        assertEq(_balance1155(owner, yesId), 100e6, "owner got YES");
        _assertLimit(owner, agent, 40e6, expiry);
    }

    /// Agent BUY YES as a maker against a plain BUY NO taker (MINT).
    function test_Agent_MatchOrders_MakerBuy_Mint() public {
        _setAgent(owner, agent, 100e6, expiry);
        _fundAndApproveJusd(eoa, 40e6);

        Order memory taker = _order(eoa, eoa, noId, 40e6, 100e6, Side.BUY, SignatureType.EOA);
        _sign(taker, eoaPk);

        _match(taker, _agentBuy(60e6, 100e6), 40e6, 60e6);

        assertEq(_balance1155(owner, yesId), 100e6, "owner got YES");
        assertEq(_balance1155(eoa, noId), 100e6, "eoa got NO");
        _assertLimit(owner, agent, 40e6, expiry);
    }

    /// A taker filled for 60 that costs 50 gets 10 back. The cap still drops by the fill, 60: it can
    /// only be too strict, never too loose. (The API passes each fill's exact cost, so there it is 50.)
    function test_Agent_BetterPrice_RefundDoesNotRestoreTheCap() public {
        _setAgent(owner, agent, 100e6, expiry);
        _mintAndSplit(eoa, 100e6);
        _approveCtf(eoa, address(exchange));

        Order memory maker = _order(eoa, eoa, yesId, 100e6, 50e6, Side.SELL, SignatureType.EOA);
        _sign(maker, eoaPk);

        _match(_agentBuy(60e6, 100e6), maker, 60e6, 100e6);

        assertEq(jusd.balanceOf(owner), 950e6, "owner paid 50, 10 refunded");
        _assertLimit(owner, agent, 40e6, expiry);
    }

    // ─────────────────────────────────────────────────────────────────────
    // The limits
    // ─────────────────────────────────────────────────────────────────────

    function test_Agent_FillAboveTheCap_Reverts() public {
        _setAgent(owner, agent, 59e6, expiry);
        Order memory order = _agentBuy(60e6, 100e6);

        exchange.validateOrder(order); // passes: some cap is left. The API has to compare the amounts
        vm.expectRevert(ISignaturesEE.AgentLimitExceeded.selector);
        _fill(order, 60e6);

        _assertLimit(owner, agent, 59e6, expiry);
        assertEq(jusd.balanceOf(owner), 1000e6, "nothing moved");
    }

    /// A fill whose low 128 bits are tiny must not slip under the cap.
    function test_Agent_FillAboveUint128_Reverts() public {
        _setAgent(owner, agent, 100e6, expiry);
        uint256 huge = uint256(type(uint128).max) + 2;
        Order memory order = _agentBuy(huge, huge);
        vm.expectRevert(ISignaturesEE.AgentLimitExceeded.selector);
        _fill(order, huge);
    }

    function test_Agent_UsedUpCap_FailsToValidate() public {
        _setAgent(owner, agent, 60e6, expiry);
        _fill(_agentBuy(60e6, 100e6), 60e6);
        _assertInvalid(_agentBuy(1e6, 2e6));
    }

    /// Valid up to and including the expiry, like an order's own expiration.
    function test_Agent_Expired_Fails() public {
        _setAgent(owner, agent, 100e6, expiry);
        Order memory order = _agentBuy(60e6, 100e6);

        vm.warp(expiry);
        exchange.validateOrder(order);

        vm.warp(uint256(expiry) + 1);
        _assertInvalid(order);
        _assertLimit(owner, agent, 100e6, expiry);
    }

    /// Expiry 0 is already expired. (An order's expiration 0 means "never"; this one must not.)
    function test_Agent_ExpiryZero_IsExpired() public {
        _setAgent(owner, agent, 100e6, 0);
        _assertInvalid(_agentBuy(60e6, 100e6));
    }

    /// The exchange refuses a sell in the fill, even with the owner's tokens there and approved.
    function test_Agent_Sell_Reverts() public {
        _setAgent(owner, agent, 100e6, expiry);
        _mintAndSplit(owner, 100e6);
        _approveCtf(owner, address(exchange));

        Order memory order = _order(owner, agent, yesId, 50e6, 25e6, Side.SELL, SignatureType.AGENT);
        _sign(order, agentPk);

        exchange.validateOrder(order); // passes: the check is in the fill. The API refuses the side itself
        jusd.mint(operator, 25e6);
        vm.prank(operator);
        jusd.approve(address(exchange), 25e6);

        vm.expectRevert(ISignaturesEE.AgentOrderNotBuy.selector);
        _fill(order, 50e6);
        assertEq(_balance1155(owner, yesId), 100e6, "owner kept its YES");
    }

    // ─────────────────────────────────────────────────────────────────────
    // The signature
    // ─────────────────────────────────────────────────────────────────────

    function test_Agent_NoApproval_Fails() public {
        _assertInvalid(_agentBuy(60e6, 100e6));
    }

    function test_Agent_SignedByAnotherKey_Fails() public {
        _setAgent(owner, agent, 100e6, expiry);
        Order memory order = _order(owner, agent, yesId, 60e6, 100e6, Side.BUY, SignatureType.AGENT);

        _sign(order, eoaPk); // a stranger
        _assertInvalid(order);
        _sign(order, ownerPk); // not even the owner signs in the agent's name
        _assertInvalid(order);
    }

    /// An unapproved key can't use another agent's approval by naming itself as the signer.
    function test_Agent_UnapprovedSigner_Fails() public {
        _setAgent(owner, agent, 100e6, expiry);
        Order memory order = _order(owner, eoa, yesId, 60e6, 100e6, Side.BUY, SignatureType.AGENT);
        _sign(order, eoaPk);
        _assertInvalid(order);
    }

    /// Type 4 is never the maker's own signature, even when the maker approved itself.
    function test_Agent_SignerIsMaker_Fails() public {
        _setAgent(owner, owner, 100e6, expiry);
        Order memory order = _order(owner, owner, yesId, 60e6, 100e6, Side.BUY, SignatureType.AGENT);
        _sign(order, ownerPk);
        _assertInvalid(order);
    }

    /// An approval opens type 4 only. The same order signed as type 0 still needs signer == maker.
    function test_Agent_ApprovalDoesNotOpenType0() public {
        _setAgent(owner, agent, 100e6, expiry);
        Order memory order = _order(owner, agent, yesId, 60e6, 100e6, Side.BUY, SignatureType.EOA);
        _sign(order, agentPk);
        _assertInvalid(order);

        // Relabelling a signed type-4 order breaks its signature: the type is part of the hash.
        order = _agentBuy(60e6, 100e6);
        order.signatureType = SignatureType.EOA;
        _assertInvalid(order);
    }

    // ─────────────────────────────────────────────────────────────────────
    // setAgent
    // ─────────────────────────────────────────────────────────────────────

    function test_SetAgent_StoresAndEmits() public {
        vm.expectEmit(true, true, true, true, address(exchange));
        emit AgentSet(owner, agent, 100e6, expiry);
        _setAgent(owner, agent, 100e6, expiry);
        _assertLimit(owner, agent, 100e6, expiry);
    }

    /// Revoking makes an order the agent left waiting invalid, part-filled or not.
    function test_SetAgent_CapZero_InvalidatesAWaitingOrder() public {
        _setAgent(owner, agent, 100e6, expiry);
        Order memory order = _agentBuy(60e6, 100e6);
        _fill(order, 15e6);

        vm.expectEmit(true, true, true, true, address(exchange));
        emit AgentSet(owner, agent, 0, 0);
        _setAgent(owner, agent, 0, expiry); // a leftover expiry is dropped too

        _assertLimit(owner, agent, 0, 0);
        _assertInvalid(order);
        assertEq(jusd.balanceOf(owner), 985e6, "only the first part was spent");
    }

    /// A new approval replaces the old one; it does not add to what is left.
    function test_SetAgent_ReplacesThePreviousLimit() public {
        _setAgent(owner, agent, 100e6, expiry);
        _fill(_agentBuy(60e6, 100e6), 60e6);

        _setAgent(owner, agent, 10e6, expiry + 1 days);
        _assertLimit(owner, agent, 10e6, expiry + 1 days);
    }

    /// Only the maker's own call changes the maker's entry: a call writes under msg.sender.
    function test_SetAgent_OnlyTheMakersOwnEntry() public {
        _setAgent(owner, agent, 100e6, expiry);

        _setAgent(agent, agent, type(uint128).max, type(uint64).max); // the agent tries to raise it
        _setAgent(eoa, agent, 0, 0); // a stranger tries to revoke it
        vm.prank(operator);
        exchange.setAgent(agent, 0, 0);
        exchange.setAgent(agent, 0, 0); // this test is the exchange's admin

        _assertLimit(owner, agent, 100e6, expiry);
        exchange.validateOrder(_agentBuy(60e6, 100e6));
    }

    /// One agent key, two makers (rabbit has one key for the whole server): each has its own cap.
    function test_SetAgent_TwoMakers_SeparateLimits() public {
        _setAgent(owner, agent, 100e6, expiry);
        _setAgent(eoa, agent, 30e6, expiry);
        _fundAndApproveJusd(eoa, 100e6);

        Order memory order = _order(eoa, agent, yesId, 20e6, 40e6, Side.BUY, SignatureType.AGENT);
        _sign(order, agentPk);
        _fill(order, 20e6);

        _assertLimit(eoa, agent, 10e6, expiry);
        _assertLimit(owner, agent, 100e6, expiry);
        assertEq(_balance1155(eoa, yesId), 40e6, "the order's own maker received the tokens");
    }

    // ─────────────────────────────────────────────────────────────────────
    // The maker's other controls still work
    // ─────────────────────────────────────────────────────────────────────

    function test_Agent_MakerCancelsOnChain_AgentCannot() public {
        _setAgent(owner, agent, 100e6, expiry);
        Order memory order = _agentBuy(60e6, 100e6);

        vm.expectRevert(ITradingEE.NotOwner.selector);
        vm.prank(agent);
        exchange.cancelOrder(order);

        vm.prank(owner);
        exchange.cancelOrder(order);
        vm.expectRevert(ITradingEE.OrderFilledOrCancelled.selector);
        exchange.validateOrder(order);
    }

    function test_Agent_MakersNonce_InvalidatesItsOrders() public {
        _setAgent(owner, agent, 100e6, expiry);
        Order memory order = _agentBuy(60e6, 100e6);
        vm.prank(owner);
        exchange.incrementNonce();
        vm.expectRevert(ITradingEE.InvalidNonce.selector);
        exchange.validateOrder(order);
    }

    /// The owner's own orders neither need the approval nor spend it.
    function test_Type0_DoesNotSpendTheCap() public {
        _setAgent(owner, agent, 100e6, expiry);
        Order memory order = _order(owner, owner, yesId, 60e6, 100e6, Side.BUY, SignatureType.EOA);
        _sign(order, ownerPk);
        _fill(order, 60e6);
        _assertLimit(owner, agent, 100e6, expiry);
    }

    /// Whatever the cap and the fills, the owner never spends more than the cap through the agent,
    /// and the cap always equals what was set minus what was spent.
    function testFuzz_Agent_NeverSpendsMoreThanTheCap(uint128 cap, uint64[6] calldata fills) public {
        cap = uint128(bound(cap, 1, 900e6));
        _setAgent(owner, agent, cap, expiry);
        Order memory order = _agentBuy(1000e6, 1000e6);

        uint256 spent;
        for (uint256 i = 0; i < fills.length; i++) {
            uint256 fill = bound(fills[i], 1, 400e6);
            vm.prank(operator);
            try exchange.fillOrder(order, fill) {
                spent += fill;
            } catch {
                assertGt(spent + fill, cap, "only a fill over the cap may revert");
            }
            assertLe(spent, cap);
            assertEq(jusd.balanceOf(owner), 1000e6 - spent, "owner's jUSD");
            _assertLimit(owner, agent, uint128(cap - spent), expiry);
        }
    }

    // ─────────────────────────────────────────────────────────────────────
    // Helpers
    // ─────────────────────────────────────────────────────────────────────

    function _setAgent(address maker, address who, uint128 cap, uint64 until) internal {
        vm.prank(maker);
        exchange.setAgent(who, cap, until);
    }

    function _assertLimit(address maker, address who, uint128 remaining, uint64 until) internal view {
        (uint128 r, uint64 e) = exchange.agentLimits(maker, who);
        assertEq(r, remaining, "remaining cap");
        assertEq(e, until, "expiry");
    }

    /// InvalidSignature both in the API's pre-check and in a fill.
    function _assertInvalid(Order memory order) internal {
        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        exchange.validateOrder(order);
        vm.expectRevert(ISignaturesEE.InvalidSignature.selector);
        vm.prank(operator);
        exchange.fillOrder(order, 1);
    }

    /// A YES buy for the owner, signed by the agent's key.
    function _agentBuy(uint256 jusdAmount, uint256 tokens) internal view returns (Order memory order) {
        order = _order(owner, agent, yesId, jusdAmount, tokens, Side.BUY, SignatureType.AGENT);
        _sign(order, agentPk);
    }

    function _fill(Order memory order, uint256 amount) internal {
        vm.prank(operator);
        exchange.fillOrder(order, amount);
    }

    function _match(Order memory taker, Order memory maker, uint256 takerFill, uint256 makerFill) internal {
        Order[] memory makers = new Order[](1);
        makers[0] = maker;
        uint256[] memory fills = new uint256[](1);
        fills[0] = makerFill;
        vm.prank(operator);
        exchange.matchOrders(taker, makers, takerFill, fills);
    }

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

    function _sign(Order memory order, uint256 pk) internal view {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, exchange.hashOrder(order));
        order.signature = abi.encodePacked(r, s, v);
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
