// SPDX-License-Identifier: MIT
// ^0.8.15 to share a compile unit with VerexCTFExchange / VerexSafeFactory (=0.8.15).
pragma solidity ^0.8.15;

import "forge-std/Script.sol";

import { VerexCTFExchange } from "../src/exchange-v2/VerexCTFExchange.sol";
import { SafeApprovals } from "../src/safe/SafeApprovals.sol";
import { VerexSafeFactory } from "../src/safe/VerexSafeFactory.sol";

/// @dev The views of exchange A (the legacy CTFExchange) that the preflight needs, plus the one
///      admin call the devnet path sends (setSafeFactory).
interface IExchangeA {
    function getCollateral() external view returns (address);
    function getCtf() external view returns (address);
    function isAdmin(address) external view returns (bool);
    function isOperator(address) external view returns (bool);
    function getSafeFactory() external view returns (address);
    function setSafeFactory(address) external;
}

/// @dev The operator's approvals to exchange B (devnet path only).
interface IOperatorAllowances {
    function allowance(address owner, address spender) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function isApprovedForAll(address owner, address operator) external view returns (bool);
    function setApprovalForAll(address operator, bool approved) external;
}

/// @notice Smart wallets, contracts half: deploys exchange B (VerexCTFExchange, order type 3),
///         SafeApprovals and VerexSafeFactory F beside the existing exchange A, then wires B:
///         B.setSafeFactory(F), B.addAdmin(operator), B.addOperator(operator).
///
///         Broadcasts ONLY with VEREX_DEPLOYER_KEY (a fresh key; it stays B's admin so the
///         wrapper can registerToken on B). It never reads VEREX_OPERATOR_KEY: that is the real
///         Sepolia staging key and the fork shares chain id 11155111, so nothing here may be signed
///         by it. The operator ADDRESS comes from OPERATOR_ADDR.
///
///         NOT done here (operator-only; packages/api/scripts/deploy-smart-wallets.ts sends them by
///         anvil_impersonateAccount, so no operator signature exists):
///           A.setSafeFactory(F), jusd.approve(B, amount), ctf.setApprovalForAll(B, true).
///
///         Env (addresses): JUSD_ADDR, CTF_ADDR, EXCHANGE_ADDR (A), SAFE_MASTER_COPY,
///                          SAFE_FALLBACK_HANDLER, OPERATOR_ADDR
///         Env (optional):  SAFE_FACTORY_ADDR (redeploy-B mode, below; leave unset or empty for
///                          a full deploy)
///         Env (key):       VEREX_DEPLOYER_KEY (environment only; never a CLI argument)
///
///         Redeploy-B mode (spec §8 items 10 and 27), when SAFE_FACTORY_ADDR is set: F must have
///         code, its admin() must be the deployer, and its masterCopy/fallbackHandler must match the
///         env. The script keeps F (a Safe's address depends only on F, masterCopy and the owner, so
///         every owner keeps their Safe), deploys a new B and a new SafeApprovals(jusd, ctf, A, newB),
///         calls F.setApprovals(newSA), then newB.setSafeFactory(F), newB.addAdmin(operator) and
///         newB.addOperator(operator). Still to do afterwards, outside this script: the operator's
///         jusd.approve(newB) and ctf.setApprovalForAll(newB) by impersonation, registerToken on newB
///         for every market, the ChainConfig update, and an owner-signed MultiSend SafeTx for each
///         existing Safe to approve newB (Safes created from now on approve newB during setup).
///
///         Devnet (chain 313370, spec §9 D2; driven by scripts/devnet-redeploy.sh): the prod
///         operator deploys and administers everything, so there VEREX_DEPLOYER_KEY MUST be the
///         operator's key (deployer == OPERATOR_ADDR) and the fork-only rules above (fresh key,
///         not an A admin) do not apply. Because the deployer is the operator, the same broadcast
///         also sends the three operator calls the fork wrapper sends by impersonation:
///         A.setSafeFactory(F) (skipped when A already names F), jusd.approve(B, 100,000 jUSD)
///         and ctf.setApprovalForAll(B, true). The no-operator-signature rule exists because the
///         fork shares Sepolia's chain id; a 313370 signature can't be replayed on Sepolia
///         (EIP-155), so it has nothing to protect there.
///
///         Dry run first (no --broadcast), then:
///           forge script script/DeploySmartWallets.s.sol --rpc-url http://127.0.0.1:8545 --broadcast
///         Output labels (one per line, in both modes): "VerexCTFExchange: 0x…",
///         "SafeApprovals: 0x…", "VerexSafeFactory: 0x…" (the reused F in redeploy-B mode).
contract DeploySmartWallets is Script {
    uint256 internal constant SEPOLIA_CHAIN_ID = 11155111;
    uint256 internal constant ANVIL_CHAIN_ID = 31337;
    /// The Jayverse devnet (spec §9). Remote and public, but disposable and faucet-funded.
    uint256 internal constant DEVNET_CHAIN_ID = 313370;
    /// seed.ts OPERATOR_JUSD_BUFFER: the operator's jUSD approval to an exchange (MM bids pull it).
    uint256 internal constant OPERATOR_JUSD_APPROVAL = 100_000e6;

    struct Inputs {
        address jusd;
        address ctf;
        address exchangeA;
        address masterCopy;
        address fallbackHandler;
        address operator;
        /// SAFE_FACTORY_ADDR: an existing F to keep (redeploy-B mode); 0 = deploy a new F.
        address existingFactory;
    }

    function run() external returns (address exchangeB, address approvals, address factory) {
        Inputs memory p = _readInputs();
        _preflight(p);
        bool reuseFactory = p.existingFactory != address(0);

        uint256 deployerKey = vm.envUint("VEREX_DEPLOYER_KEY");
        address deployer = vm.addr(deployerKey);
        bool devnet = block.chainid == DEVNET_CHAIN_ID;
        if (devnet) {
            require(deployer == p.operator, "devnet (313370): VEREX_DEPLOYER_KEY must be the operator's key (spec 9 D2)");
        } else {
            require(deployer != p.operator, "VEREX_DEPLOYER_KEY must be a fresh key, not the operator's");
            require(!IExchangeA(p.exchangeA).isAdmin(deployer), "VEREX_DEPLOYER_KEY must not be an exchange A admin");
        }
        if (reuseFactory) {
            require(
                VerexSafeFactory(p.existingFactory).admin() == deployer,
                "SAFE_FACTORY_ADDR admin() is not VEREX_DEPLOYER_KEY's address"
            );
        }

        vm.startBroadcast(deployerKey);

        // 1. Exchange B: the deployer becomes its admin and operator. Factories 0, set below.
        VerexCTFExchange b = new VerexCTFExchange(p.jusd, p.ctf, address(0), address(0));
        // 2. Safe setup helper: approves jUSD + CTF for A and B inside each new Safe.
        SafeApprovals sa = new SafeApprovals(p.jusd, p.ctf, p.exchangeA, address(b));
        // 3. Safe factory F (the same F goes on A, so each owner has one Safe address).
        VerexSafeFactory f;
        if (reuseFactory) {
            // Redeploy-B: keep F, so Safe addresses don't change; new Safes now approve A and the new B.
            f = VerexSafeFactory(p.existingFactory);
            f.setApprovals(address(sa));
        } else {
            f = new VerexSafeFactory(p.masterCopy, p.fallbackHandler, address(sa));
        }
        // 4. Wire B. (A.setSafeFactory(F) is operator-only; the wrapper sends it.)
        b.setSafeFactory(address(f));
        b.addAdmin(p.operator);
        b.addOperator(p.operator);
        // 5. Devnet only: the deployer is the operator, so it sends the operator wiring itself.
        if (devnet) {
            IExchangeA a = IExchangeA(p.exchangeA);
            if (a.getSafeFactory() != address(f)) a.setSafeFactory(address(f));
            IOperatorAllowances(p.jusd).approve(address(b), OPERATOR_JUSD_APPROVAL);
            IOperatorAllowances(p.ctf).setApprovalForAll(address(b), true);
        }

        vm.stopBroadcast();

        _postflight(p, b, sa, f, deployer);
        if (devnet) _postflightDevnet(p, b, f);

        exchangeB = address(b);
        approvals = address(sa);
        factory = address(f);

        console2.log("=== smart wallets: contracts deployed ===");
        console2.log(reuseFactory ? "Mode: redeploy-B (kept the existing F)" : "Mode: full deploy (new F)");
        console2.log("Deployer:", deployer);
        console2.log("Operator:", p.operator);
        console2.log("VerexCTFExchange:", exchangeB);
        console2.log("SafeApprovals:", approvals);
        console2.log("VerexSafeFactory:", factory);
        if (devnet) {
            console2.log("Operator wiring sent in this broadcast (devnet: deployer == operator):");
            console2.log("  A.setSafeFactory(F), jusd.approve(B, 100,000 jUSD), ctf.setApprovalForAll(B, true)");
            if (reuseFactory) console2.log("Existing Safes approve only the old B: each needs an owner-signed MultiSend SafeTx.");
            return (exchangeB, approvals, factory);
        }
        console2.log("Still to send as the operator (by impersonation, not signed):");
        if (reuseFactory) {
            console2.log("  jusd.approve(B, amount), ctf.setApprovalForAll(B, true)");
            console2.log("  A.getSafeFactory() == F already:", IExchangeA(p.exchangeA).getSafeFactory() == factory);
            console2.log("Existing Safes approve only the old B: each needs an owner-signed MultiSend SafeTx.");
        } else {
            console2.log("  A.setSafeFactory(F), jusd.approve(B, amount), ctf.setApprovalForAll(B, true)");
        }
    }

    function _readInputs() internal view returns (Inputs memory p) {
        p.jusd = vm.envAddress("JUSD_ADDR");
        p.ctf = vm.envAddress("CTF_ADDR");
        p.exchangeA = vm.envAddress("EXCHANGE_ADDR");
        p.masterCopy = vm.envAddress("SAFE_MASTER_COPY");
        p.fallbackHandler = vm.envAddress("SAFE_FALLBACK_HANDLER");
        p.operator = vm.envAddress("OPERATOR_ADDR");
        // Read as a string so an unset or empty variable both mean "full deploy".
        string memory rawFactory = vm.envOr("SAFE_FACTORY_ADDR", string(""));
        if (bytes(rawFactory).length != 0) {
            p.existingFactory = vm.parseAddress(rawFactory);
            require(p.existingFactory != address(0), "SAFE_FACTORY_ADDR is zero: unset it for a full deploy");
        }
    }

    function _preflight(Inputs memory p) internal {
        require(
            block.chainid == SEPOLIA_CHAIN_ID || block.chainid == ANVIL_CHAIN_ID || block.chainid == DEVNET_CHAIN_ID,
            "chain id must be 11155111 (local Sepolia fork), 31337 or 313370 (Jayverse devnet)"
        );
        // Fork guard (T16): on 11155111 the node must be anvil, never real Sepolia. 313370 needs no
        // such check: the real devnet is a legitimate target (scripts/devnet-redeploy.sh guards it).
        if (block.chainid == SEPOLIA_CHAIN_ID) {
            require(_isAnvil(), "web3_clientVersion is not anvil/: refusing to deploy on a real chain");
        }

        _requireCode(p.jusd, "JUSD_ADDR has no code");
        _requireCode(p.ctf, "CTF_ADDR has no code");
        _requireCode(p.exchangeA, "EXCHANGE_ADDR has no code");
        _requireCode(p.masterCopy, "SAFE_MASTER_COPY has no code");
        _requireCode(p.fallbackHandler, "SAFE_FALLBACK_HANDLER has no code");
        require(p.operator != address(0), "OPERATOR_ADDR is zero");

        IExchangeA a = IExchangeA(p.exchangeA);
        require(a.getCollateral() == p.jusd, "EXCHANGE_ADDR collateral != JUSD_ADDR");
        require(a.getCtf() == p.ctf, "EXCHANGE_ADDR ctf != CTF_ADDR");
        // B grants admin to OPERATOR_ADDR, so it must already be A's admin (catches a mistyped address).
        require(a.isAdmin(p.operator), "OPERATOR_ADDR is not exchange A's admin");

        // Redeploy-B: the kept F must be a live factory built from the same Safe singleton and handler.
        if (p.existingFactory != address(0)) {
            _requireCode(p.existingFactory, "SAFE_FACTORY_ADDR has no code");
            VerexSafeFactory f = VerexSafeFactory(p.existingFactory);
            require(f.masterCopy() == p.masterCopy, "SAFE_FACTORY_ADDR masterCopy != SAFE_MASTER_COPY");
            require(
                f.fallbackHandler() == p.fallbackHandler, "SAFE_FACTORY_ADDR fallbackHandler != SAFE_FALLBACK_HANDLER"
            );
        }
    }

    function _postflight(Inputs memory p, VerexCTFExchange b, SafeApprovals sa, VerexSafeFactory f, address deployer)
        internal
        view
    {
        require(b.getCollateral() == p.jusd && b.getCtf() == p.ctf, "B assets");
        require(b.getSafeFactory() == address(f), "B safeFactory");
        require(b.isAdmin(p.operator) && b.isOperator(p.operator), "B operator roles");
        require(b.isAdmin(deployer), "B deployer admin");
        require(sa.exA() == p.exchangeA && sa.exB() == address(b), "SafeApprovals exchanges");
        // In redeploy-B mode this is the check that F now points new Safes at the new SafeApprovals.
        require(f.approvals() == address(sa), "F.approvals() != the new SafeApprovals");
        require(f.masterCopy() == p.masterCopy, "factory masterCopy");
        require(f.admin() == deployer, "F admin");
        require(f.computeProxyAddress(p.operator) == b.getSafeAddress(p.operator), "Safe address derivation");
    }

    /// @dev The operator wiring the devnet path sends (A's factory, the operator's approvals to B).
    function _postflightDevnet(Inputs memory p, VerexCTFExchange b, VerexSafeFactory f) internal view {
        require(IExchangeA(p.exchangeA).getSafeFactory() == address(f), "A.getSafeFactory() != F");
        require(
            IOperatorAllowances(p.jusd).allowance(p.operator, address(b)) >= OPERATOR_JUSD_APPROVAL,
            "operator jUSD allowance to B"
        );
        require(IOperatorAllowances(p.ctf).isApprovedForAll(p.operator, address(b)), "operator CTF approval for B");
    }

    function _requireCode(address target, string memory message) internal view {
        require(target.code.length > 0, message);
    }

    /// @dev web3_clientVersion through the script's own RPC. Any failure counts as "not anvil".
    ///      forge returns a JSON string result ABI-encoded (abi.encode(string)); raw bytes are
    ///      accepted too in case that changes.
    function _isAnvil() internal returns (bool) {
        try vm.rpc("web3_clientVersion", "[]") returns (bytes memory raw) {
            bytes memory version = raw;
            // first word == 0x20 means an ABI-encoded string (offset)
            // forge-lint: disable-next-line(unsafe-typecast)
            if (raw.length >= 64 && uint256(bytes32(raw)) == 0x20) version = bytes(abi.decode(raw, (string)));
            bytes memory prefix = bytes("anvil/");
            if (version.length < prefix.length) return false;
            for (uint256 i = 0; i < prefix.length; i++) {
                if (version[i] != prefix[i]) return false;
            }
            return true;
        } catch {
            return false;
        }
    }
}
