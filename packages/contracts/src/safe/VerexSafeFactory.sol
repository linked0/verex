// SPDX-License-Identifier: MIT
// =0.8.15 to share a compile unit with the exchanges (CTFExchange / VerexCTFExchange are =0.8.15).
pragma solidity =0.8.15;

// The ORIGINAL library from the submodule, not the exchange-v2 copy: the proxy initcode constant
// is what both exchanges hash in getSafeAddress, so using it here makes
// computeProxyAddress(owner) == exchange.getSafeAddress(owner) by construction.
import { PolySafeLib } from "ctf-exchange/exchange/libraries/PolySafeLib.sol";
import { ECDSA } from "openzeppelin-contracts/utils/cryptography/ECDSA.sol";

import { SafeApprovals } from "./SafeApprovals.sol";

/// @dev The one Safe 1.3.0 entry point the factory calls.
interface IGnosisSafeSetup {
    function setup(
        address[] calldata _owners,
        uint256 _threshold,
        address to,
        bytes calldata data,
        address fallbackHandler,
        address paymentToken,
        uint256 payment,
        address payable paymentReceiver
    ) external;
}

/// @title VerexSafeFactory
/// @notice Polymarket-style gasless Safe factory (same ABI and EIP-712 format as Polymarket's
///         SafeProxyFactory): the owner signs `CreateProxy(paymentToken,payment,paymentReceiver)`,
///         anyone (the Verex relayer) submits it, and the Safe is CREATE2-deployed at
///         `getSafeAddress(owner)` of any exchange whose safeFactory is this contract.
/// @dev Differences from Polymarket's factory:
///      - Safe setup delegatecalls `approvals` (a SafeApprovals) so a new Safe is already approved
///        on the exchanges and can trade at once.
///      - `approvals` is an admin-settable slot. The Safe address depends only on this factory's
///        address, `masterCopy` (immutable) and the owner, so changing the slot never moves a Safe.
contract VerexSafeFactory {
    event ProxyCreation(address proxy, address owner);
    event ApprovalsUpdated(address indexed oldApprovals, address indexed newApprovals);
    event AdminUpdated(address indexed oldAdmin, address indexed newAdmin);

    struct Sig {
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    /// @notice EIP-712 domain type. Note: no `version` field (Polymarket's format).
    bytes32 public constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,uint256 chainId,address verifyingContract)");

    /// @notice Typehash of the owner's create request (starts 0xdee5f558).
    bytes32 public constant CREATE_PROXY_TYPEHASH =
        keccak256("CreateProxy(address paymentToken,uint256 payment,address paymentReceiver)");

    string public constant NAME = "Polymarket Contract Proxy Factory";

    /// @notice Safe singleton every proxy points at (part of the CREATE2 initcode).
    address public immutable masterCopy;
    /// @notice Fallback handler set on every new Safe (answers the ERC-1155 receive hooks).
    address public immutable fallbackHandler;
    bytes32 public immutable domainSeparator;

    /// @notice Setup helper delegatecalled by each new Safe (0 = no setup call).
    address public approvals;
    /// @notice May replace `approvals` and hand over the admin role.
    address public admin;

    modifier onlyAdmin() {
        require(msg.sender == admin, "VerexSafeFactory: not admin");
        _;
    }

    constructor(address _masterCopy, address _fallbackHandler, address _approvals) {
        require(_masterCopy.code.length > 0, "VerexSafeFactory: masterCopy has no code");
        require(_fallbackHandler != address(0), "VerexSafeFactory: zero fallbackHandler");
        masterCopy = _masterCopy;
        fallbackHandler = _fallbackHandler;
        domainSeparator = keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256(bytes(NAME)), block.chainid, address(this)));

        admin = msg.sender;
        emit AdminUpdated(address(0), msg.sender);
        _setApprovals(_approvals);
    }

    /*//////////////////////////////////////////////////////////////
                        VIEWS
    //////////////////////////////////////////////////////////////*/

    function getSalt(address user) public pure returns (bytes32) {
        return keccak256(abi.encode(user));
    }

    /// @notice Proxy initcode: GnosisSafeProxy creation code ‖ abi.encode(masterCopy).
    function getContractBytecode() public view returns (bytes memory) {
        return PolySafeLib.getContractBytecode(masterCopy);
    }

    /// @notice The Safe address `owner` gets from this factory (deployed or not).
    function computeProxyAddress(address owner) public view returns (address) {
        return PolySafeLib.getSafeAddress(owner, masterCopy, address(this));
    }

    /*//////////////////////////////////////////////////////////////
                        CREATE
    //////////////////////////////////////////////////////////////*/

    /// @notice Creates the Safe of the owner who signed CreateProxy(paymentToken, payment, paymentReceiver).
    /// @dev Safe.setup pays `payment` of `paymentToken` from the new Safe to `paymentReceiver`
    ///      (tx.origin when 0) if payment > 0. The Verex relayer always uses (0, 0, 0).
    function createProxy(
        address paymentToken,
        uint256 payment,
        address payable paymentReceiver,
        Sig calldata createSig
    ) external {
        address owner = _getSigner(paymentToken, payment, paymentReceiver, createSig);
        require(owner != address(0), "VerexSafeFactory: zero owner");
        require(computeProxyAddress(owner).code.length == 0, "VerexSafeFactory: Safe already exists");

        bytes memory deploymentData = PolySafeLib.getContractBytecode(masterCopy);
        bytes32 salt = getSalt(owner);
        address proxy;
        assembly {
            proxy := create2(0x0, add(0x20, deploymentData), mload(deploymentData), salt)
        }
        require(proxy != address(0), "VerexSafeFactory: create2 failed");

        _setupSafe(proxy, owner, paymentToken, payment, paymentReceiver);

        emit ProxyCreation(proxy, owner);
    }

    /*//////////////////////////////////////////////////////////////
                        ADMIN
    //////////////////////////////////////////////////////////////*/

    /// @notice Points new Safes at another setup helper (e.g. after exchange B is redeployed).
    ///         Existing Safes are unaffected and keep their address.
    function setApprovals(address _approvals) external onlyAdmin {
        _setApprovals(_approvals);
    }

    function setAdmin(address _admin) external onlyAdmin {
        require(_admin != address(0), "VerexSafeFactory: zero admin");
        emit AdminUpdated(admin, _admin);
        admin = _admin;
    }

    /// @dev setup([owner], 1, approvals, approveExchanges(), fallbackHandler, payment...). Its own
    ///      function to stay under the legacy codegen's stack limit.
    function _setupSafe(
        address proxy,
        address owner,
        address paymentToken,
        uint256 payment,
        address payable paymentReceiver
    ) private {
        address[] memory owners = new address[](1);
        owners[0] = owner;
        IGnosisSafeSetup(proxy).setup(
            owners, 1, approvals, _setupData(), fallbackHandler, paymentToken, payment, paymentReceiver
        );
    }

    function _setupData() private view returns (bytes memory) {
        return approvals == address(0) ? bytes("") : abi.encodeCall(SafeApprovals.approveExchanges, ());
    }

    function _setApprovals(address _approvals) internal {
        require(_approvals == address(0) || _approvals.code.length > 0, "VerexSafeFactory: approvals has no code");
        emit ApprovalsUpdated(approvals, _approvals);
        approvals = _approvals;
    }

    function _getSigner(address paymentToken, uint256 payment, address payable paymentReceiver, Sig calldata sig)
        internal
        view
        returns (address)
    {
        bytes32 structHash = keccak256(abi.encode(CREATE_PROXY_TYPEHASH, paymentToken, payment, paymentReceiver));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
        return ECDSA.recover(digest, sig.v, sig.r, sig.s);
    }
}
