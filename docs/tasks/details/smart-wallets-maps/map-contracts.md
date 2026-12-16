# Contracts area map for the three smart-wallet designs (verex `packages/contracts`)

## Facts

**Foundry layout**

1. **foundry.toml** (`packages/contracts/foundry.toml:1-20`)
   - No `solc` pin: forge picks the version per file. CTFExchange is `=0.8.15`; Verex's own files use `^0.8.24`.
   - `optimizer_runs = 200`.
   - `fs_permissions`: read for `lib/ctf-exchange/artifacts` and `out`; read-write for `broadcast` and `cache`.
2. **Submodules** (`.gitmodules`, `foundry.lock`)
   - `lib/ctf-exchange` is Polymarket/ctf-exchange, tag 0.0.1, rev `503c0af`, working tree clean.
   - `lib/forge-std` is v1.16.1.
   - OpenZeppelin comes in through the submodule, version 4.7.0. It has `IERC1271.sol` and `SignatureChecker.sol`.
3. **Remappings**
   - `remappings.txt:1-4` maps only `forge-std/`, `ctf-exchange/`, `openzeppelin-contracts/` and `solmate/`.
   - `forge remappings` also adds `common/`, `exchange/`, `dev/` and others, taken automatically from `lib/ctf-exchange/remappings.txt`.
   - The exchange relies on that: `BaseExchange.sol:5` imports `common/ReentrancyGuard.sol`, and TransferHelper imports `common/libraries/SafeTransferLib.sol`.
4. **No vendored copy exists.** `packages/contracts/src` has no `exchange/` directory. CTFExchange is compiled straight from `lib/ctf-exchange/src/exchange/` through the `ctf-exchange/` import (`DeployCTF.s.sol:8`, `:115-124`).
   - The exchange subtree is about 30 files and 1,541 lines: BaseExchange, CTFExchange, 11 interfaces, 5 libraries and 11 mixins.
   - Its only non-relative imports are `openzeppelin-contracts/*` and `common/*`.

**The vendored exchange**

5. **CTFExchange** (`lib/ctf-exchange/src/exchange/CTFExchange.sol`)
   - EIP-712 domain: `Hashing("Polymarket CTF Exchange","1")` at `:29`.
   - Constructor `(collateral, ctf, proxyFactory, safeFactory)` at `:35-38`.
   - `fillOrder` and `fillOrders` are `onlyOperator` (`:61-75`). `matchOrders` is `nonReentrant onlyOperator notPaused` (`:82-89`).
   - `setSafeFactory` (`:103-105`) and `registerToken` (`:111-113`) are `onlyAdmin`.
6. **Roles** (`mixins/Auth.sol:15-28`): the constructor makes the deployer both admin and operator. `addOperator` and `addAdmin` are `onlyAdmin` (`:41-52`).
7. **Signatures.sol**
   - `IERC1271` is imported at `:4` but never used.
   - The dispatch at `:35-50` checks EOA, then Safe, and sends everything else to POLY_PROXY in an `else` branch. There is no explicit "unknown type" case.
   - The EOA check is `signer == maker && ECDSA.recover(hash) == signer` (`:60-66`).
   - The Safe check is ECDSA by the owner plus `getSafeAddress(signer) == maker` (`:105-111`).
   - The hash passed in is the full EIP-712 digest (`Trading.sol:230-233` → `Hashing.sol:19-38`).
8. **OrderStructs.sol**
   - `ORDER_TYPEHASH` (`:4-6`) encodes `signatureType` as `uint8`.
   - `enum SignatureType {EOA, POLY_PROXY, POLY_GNOSIS_SAFE}` (`:39-47`). A value of 3 fails ABI decoding today.
9. **PolySafeLib.sol**
   - `proxyCreationCode` (`:7-8`) is GnosisSafeProxy compiled with solc 0.8.4 (metadata ends in `...0008040033`).
   - `getSafeAddress(signer, masterCopy, deployer)` (`:13-21`) is CREATE2 with deployer = factory, salt = `keccak256(abi.encode(signer))`, and initcode hash = `keccak256(proxyCreationCode ‖ abi.encode(masterCopy))`.
   - `getContractBytecode(masterCopy)` is `internal pure` (`:23-25`), so another contract can import and reuse it.
10. **PolyFactoryHelper.sol**
    - The exchange calls `IPolySafeFactory(safeFactory).masterCopy()` (`:11-13`, `:46-48`, `:58-60`).
    - With `safeFactory = 0`, any type-2 order reverts on a call to a codeless address. It does not return false.
11. **Trading.sol**
    - `validateOrder` is `public view` (`:29-32`), so it can be used as an `eth_call` pre-check.
    - On-chain cancel requires `msg.sender == maker` (`:54-55`).
    - `_validateOrder` (`:65-83`) checks the signature and `nonces[maker]`.
12. **ERC-1155 deliveries:** fills use `safeTransferFrom` to the maker (`mixins/AssetOperations.sol:34-36`), so a Safe or 4337 maker must answer `onERC1155Received`. `Registry._registerToken` reverts with `AlreadyRegistered` (`Registry.sol:41-51`).

**How the local deploy is done today**

13. **Entry point:** `scripts/reset.sh`
    - It loads `<repo>/.env` (`:29-40`) and falls back to anvil #0's key if `VEREX_OPERATOR_KEY` is unset (`:44`).
    - It then runs `pnpm --filter @verex/api db:reset` (`:92`): `prisma migrate reset` followed by `prisma/seed.ts`.
    - `scripts/dev-local.sh:45-46` does the same on first setup.
    - Either one wipes the database and deploys a fresh backbone, so the build must not run them.
14. **seed.ts, local target** (`seed.ts:617-623`, `:630-668`)
    - Runs `forge script script/DeployCTF.s.sol --rpc-url $RPC --broadcast` in `packages/contracts`.
    - Parses stdout for the labels `JUSD:`, `ConditionalTokens:` and `CTFExchange:` (`:407-419`).
    - Then runs `DeployMockOracle.s.sol`, passing `ALLOW_REAL_CHAIN=1` on a loopback RPC.
15. **seed.ts, operator setup**
    - `addOperator` plus approvals to the exchange (`:759-771`).
    - Demo wallets #1–5 approve the exchange (`:785-797`).
    - It writes `ChainConfig` row id=1 (`:813-829`, schema `prisma/schema.prisma:69-91`).
    - Each market goes through `createBinaryMarketOnChain`, which calls `registerToken` on `chain.exchangeAddr` only (`api/src/market-create.ts:101-106`).
16. **How the API and web find the addresses**
    - The API reads `ChainConfig` in `loadChain` and rebuilds its context when the addresses change (`api/src/chain.ts:186-262`).
    - `GET /config` serves `exchange`, `ctf` and `jusd` (`api/src/index.ts:63-90`). The web reads `/config`.
17. **deployments.json** only has staging, prod and devnet. Local addresses are never recorded there (`api/scripts/save-deployment.ts:28-33`).
    - The local fork deploy is in `broadcast/DeployCTF.s.sol/11155111/run-latest.json`, blocks 11609471–73.
    - Env files contain `VEREX_RPC_URL`, `VEREX_CHAIN_ID` and `VEREX_OPERATOR_KEY` (names only). `packages/contracts/.env` is comments only.

**Live state on :8545 (read-only calls)**

18. **Current addresses** (from `/config`)

    | Item | Address |
    |---|---|
    | Chain id | 11155111 |
    | Exchange A | `0x5CDb61BbEB1251637811776Dc336df5ae6893cE6` |
    | CTF | `0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc` |
    | jUSD | `0x9aAE996165b442F77405381fD520F5f5875a79eC` |
    | Operator | `0xABDB93C5642f3342D5195fcf8c1A735e32266d8B` |
    | UMA adapter (mock oracle) | `0x0f12FbC0DcF1963B661D9fae19269Abda90B3308` |

19. **Exchange A state** (`eth_call`)
    - `safeFactory()` = 0 and `proxyFactory()` = 0.
    - `isAdmin(0xABDB…)` and `isOperator(0xABDB…)` are both true. Anvil #0 is **not** an admin.
    - `getMaxFeeRate` = 1000, `paused` = false, `domainSeparator` = `0x317679c5…7441075`.
    - So `setSafeFactory` must be signed by the root-.env operator key.
20. **Market registrations can't be rebuilt from logs.** `registry(yesTokenId)` works for the database markets (checked on eth-above-10k-2026).
    - `eth_getLogs` on A since its deploy block returns 63 logs: only OrderFilled (42) and OrdersMatched (21). There are no TokenRegistered or NewOperator events.
    - So the market list for a second exchange has to come from the database: `Market.yesTokenId`, `noTokenId` and `conditionId`. `/markets` lists 11 (10 open, 1 resolved).
21. **Same addresses exist on real Sepolia.** The operator's nonce is 600 on the fork and 447 on real Sepolia.
    - `0x5cdb…` also has code on real Sepolia, but a different 5,849-byte contract (`getCollateral` reverts there).
    - So "EXCHANGE_ADDR has code" is not a usable fork guard.

**Polymarket's SafeProxyFactory**

22. **Source:** verified on Sourcify for Polygon `0xaacFeEa0…541b`: `SafeProxyFactory`, solc 0.8.4, 200 runs, Istanbul. I saved the source and bytecode at:
    - `/private/tmp/claude-501/-Users-jay-work/98383bca-15bd-40b8-8c40-59c396c31462/scratchpad/safefactory/sourcify.json`
    - `/private/tmp/claude-501/-Users-jay-work/98383bca-15bd-40b8-8c40-59c396c31462/scratchpad/safefactory/sourcify_bc.json`
    - Its creation code contains PolySafeLib's `proxyCreationCode` byte for byte (checked).
    - Constructor `(masterCopy, fallbackHandler)`. On Polygon these are `0xE51abdf814f8854941b9Fe8e3A4F65CAB4e7A4a8` (confirmed with a `masterCopy()` call) and `0xe16ba5bf81e5bb113e4752e4fdc20351d796fb24`.
23. **Gasless Safe creation from an owner signature works.** This answers the plan's "Not checked yet".
    - `createProxy(address paymentToken, uint256 payment, address paymentReceiver, (uint8 v, bytes32 r, bytes32 s))`, selector `0xa1884d2c`.
    - The owner is recovered from an EIP-712 signature:
      - domain `EIP712Domain(string name, uint256 chainId, address verifyingContract)`, with **no version field**;
      - name "Polymarket Contract Proxy Factory";
      - `CreateProxy(address paymentToken,uint256 payment,address paymentReceiver)`, typehash `0xdee5f558…`.
    - It then does a CREATE2 with salt `keccak256(abi.encode(owner))` and calls `setup([owner], 1, address(0), "", fallbackHandler, paymentToken, payment, paymentReceiver)`.
    - Anyone, such as a relayer, can submit it.
    - It has **no approval hook**, so the exchange approvals need a second, owner-signed Safe transaction.
    - Other getters: `masterCopy`, `fallbackHandler`, `domainSeparator`, `getSalt`, `computeProxyAddress`, `proxyCreationCode`, `getContractBytecode`.
24. **Contracts already on the fork**
    - Polymarket's own factory: **no code** on the fork or on real Sepolia.
    - Polymarket's Safe singleton `0xE51abdf…` (Safe 1.3.0, 24,170 bytes) and its CompatibilityFallbackHandler `0xe16ba5bf…` are present, with code hashes identical to Polygon. The handler has `onERC1155Received`, `onERC1155BatchReceived`, `isValidSignature` and `getMessageHash`.
    - Canonical Safe 1.3.0: GnosisSafe `0xd9Db…9552`, GnosisSafeL2 `0x3E5c…D36E`, CompatibilityFallbackHandler `0xf48f…e5e4`, MultiSend `0xA238…7761`, MultiSendCallOnly `0x40A2…130D`. The 1.4.1 set is also present.
25. **MetaMask contracts and other infrastructure on the fork**
    - `EIP7702StatelessDeleGator` `0x63c0…` and DelegationManager `0xdb9B…` are present.
    - `HybridDeleGator` implementation `0x48dBe696A4D990079e039489bA2053B36E8FFEC4`: VERSION 1.3.0, `entryPoint()` = v0.7, `delegationManager()` = `0xdb9B…`.
    - Also present: SimpleFactory `0x69Aa2f9fe1572F1B640E1bbc512f5c3a734fc77c`, EntryPoint v0.7 and v0.8, CreateX, and the Arachnid CREATE2 deployer.
    - The Hybrid and Stateless bytecode both contain the selectors for `isValidSignature` (`1626ba7e`), the ERC-1155 receivers, `execute(bytes32,bytes)` and `validateUserOp`.
    - No account-abstraction library (for example a VerifyingPaymaster) is vendored in verex or rabbit.
26. **SDK**
    - `sdk/src/types.ts:15-19` has only `SignatureType` 0–2.
    - The domain name is fixed in `orders.ts:29-31`.
    - The ABI is generated from `out/CTFExchange.sol/CTFExchange.json` (`sdk/scripts/sync-abis.mjs:11,17`).
    - The API rejects anything other than type 0 at `api/src/book.ts:222`.

## What the build must change here

**1. New exchange with order type 3 (design C)**
- **Copy** `lib/ctf-exchange/src/exchange/{BaseExchange.sol, CTFExchange.sol, interfaces/*, libraries/*, mixins/*}` (not `test/` or `scripts/`) into a new folder, `packages/contracts/src/exchange-v2/`.
  - Avoid the name `src/exchange/`: `exchange/` is already an auto-remapping into the submodule.
  - Copy the whole subtree. Changing the enum makes `Order` a different type, so copied and original files can't be mixed.
- **Rename** the copied `CTFExchange.sol` to `VerexCTFExchange.sol` with `contract VerexCTFExchange`. Otherwise its artifact clashes with `out/CTFExchange.sol/CTFExchange.json`, which sync-abis reads.
- **Imports:** change the two `common/...` imports to `ctf-exchange/common/...`.
- **Domain:** keep `Hashing("Polymarket CTF Exchange","1")` so the SDK's domain still matches; only `verifyingContract` changes.
- **`libraries/OrderStructs.sol`** (copy): add `POLY_1271` as the 4th enum member (value 3). The typehash doesn't change.
- **`mixins/Signatures.sol`** (copy), `isValidSignature`: give every type an explicit branch, end with `return false`, and add:
  ```solidity
  } else if (signatureType == SignatureType.POLY_1271) {
      return verify1271Signature(signer, associated, structHash, signature);
  }
  return false;

  function verify1271Signature(address signer, address maker, bytes32 hash, bytes memory signature)
      internal view returns (bool)
  {
      if (signer != maker || maker.code.length == 0) return false;
      (bool ok, bytes memory ret) =
          maker.staticcall(abi.encodeWithSelector(IERC1271.isValidSignature.selector, hash, signature));
      return ok && ret.length == 32 && abi.decode(ret, (bytes32)) == bytes32(IERC1271.isValidSignature.selector);
  }
  ```
  - `hash` is the full order digest.
  - A 7702 account has code (`0xef0100‖addr`), so it passes the code check too.
  - A counterfactual 4337 account has no code, so it must be deployed before its first fill. ERC-6492 isn't supported.
  - Optional: return false instead of reverting when `safeFactory` or `proxyFactory` is 0.

**2. Safe factory (design B)**
- **New `src/safe/VerexSafeFactory.sol`** (0.8.15), keeping Polymarket's ABI and EIP-712 format:
  - public `masterCopy()`, `fallbackHandler()`, `domainSeparator()`, `CREATE_PROXY_TYPEHASH`, `getSalt`;
  - `computeProxyAddress(owner)` returns `PolySafeLib.getSafeAddress(owner, masterCopy, address(this))`;
  - `createProxy(...)` with the same signature, which CREATE2s `PolySafeLib.getContractBytecode(masterCopy)` with salt `keccak256(abi.encode(owner))`.
  - Because the factory uses the exchange's own constant, its derived address matches `getSafeAddress(owner)` by construction. Compiling GnosisSafeProxy from source would change the metadata hash and break the match.
  - `setup` call: `setup([owner], 1, setupHelper, abi.encodeCall(SafeApprovals.approveExchanges, ()), fallbackHandler, paymentToken, payment, paymentReceiver)`.
- **New `src/safe/SafeApprovals.sol`**:
  - immutables `jusd`, `ctf`, `exA`, `exB`;
  - `approveExchanges()` runs inside the Safe (Safe.setup delegatecalls it): `approve(max)` and `setApprovalForAll(true)` for each non-zero exchange.
  - So a newly created Safe is ready to trade. For any later exchange, use an owner-signed Safe transaction through MultiSendCallOnly `0x40A2…`.
- **Singleton and handler:** default to canonical GnosisSafeL2 1.3.0 `0x3E5c63644E683549055b9Be8653de26E0B4CD36E` with CompatibilityFallbackHandler `0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4`. Polymarket's own pair (`0xE51abdf…` / `0xe16ba5bf…`) is an equivalent choice; both are on the fork.
- **Alternative:** deploy Polymarket's exact bytecode from the Sourcify file as a raw create, the same way the CTF is deployed.
  - This needs a vendored artifact and an `fs_permissions` entry.
  - It also means a second owner signature for approvals.

**3. Deploy script**
- **New `script/DeploySmartWallets.s.sol`** (`^0.8.15`), signed with `VEREX_OPERATOR_KEY`. That key is A's admin, `0xABDB…`.
  - **Environment:** `JUSD_ADDR`, `CTF_ADDR`, `EXCHANGE_ADDR` (A), `SAFE_MASTER_COPY`, `SAFE_FALLBACK_HANDLER`.
  - **Preflight checks:**
    - chain id is 11155111 or 31337;
    - jUSD, CTF, A, the singleton and the handler all have code;
    - `A.isAdmin(deployer)`;
    - `A.getCollateral() == jusd` and `A.getCtf() == ctf`.
  - **Deploy steps, in order:**
    1. Deploy B as `new VerexCTFExchange(jusd, ctf, 0, 0)`. The deployer becomes admin and operator.
    2. Deploy `SafeApprovals(jusd, ctf, A, B)`.
    3. Deploy `VerexSafeFactory(masterCopy, handler, approvals)`.
    4. Call `A.setSafeFactory(F)` and `B.setSafeFactory(F)`. Use the same factory on both so each owner has one Safe address.
    5. Operator approvals: `jusd.approve(B, buffer)` and `ctf.setApprovalForAll(B, true)`.
    6. If the API's operator differs from the deployer, call `B.addOperator(op)`.
  - **Output:** print stable labels — `VerexCTFExchange: 0x…`, `VerexSafeFactory: 0x…`, `SafeApprovals: 0x…` — in the format seed.ts already parses.
  - **Do not run** reset.sh, db:reset, dev-local.sh or DeployCTF.
- **A TypeScript wrapper** in `packages/api/scripts/` (API area) should:
  - refuse a non-loopback RPC, using `isLoopbackRpc` the same way seed.ts does;
  - run the forge script;
  - register every database market on B with the SDK's `registerToken` (`sdk/src/exchange.ts:47`), skipping tokens already registered there;
  - write the new addresses to `ChainConfig`.

**4. Tests**
- **`test/VerexExchange1271.t.sol`** (no fork; set up like `CTFFillOrder.t.sol:59-96`, `:316`).
  - Use a mock ERC-1271 account that holds an owner ECDSA key and has ERC-1155 hooks.
  - Cases:
    - type-3 fill and match succeed;
    - wrong signature reverts with `InvalidSignature`;
    - signer ≠ maker fails;
    - a maker with no code fails;
    - type 0 still behaves as before;
    - `hashOrder` matches upstream except for `verifyingContract`.
- **Fork test** with `forge test --fork-url http://127.0.0.1:8545`, skipped when no fork URL is set. Forge forks in memory and sends no transactions to anvil.
  - Check that `getSafeAddress(owner) == computeProxyAddress(owner) == created Safe`.
  - Check that a new Safe has both approvals and can receive ERC-1155 tokens.
  - Fill a type-2 order through `matchOrders`.
  - Fill a type-3 order from a HybridDeleGator deployed through SimpleFactory `0x69Aa…`.

**5. Code outside contracts that this touches (pointers only)**
- **SDK:** add `POLY_1271 = 3` to `sdk/src/types.ts:15-19`. Add `"VerexCTFExchange"` and `"VerexSafeFactory"` to `sync-abis.mjs:17`; the exchange ABI is otherwise the same, since the enum is still `uint8`.
- **API:**
  - `ChainConfig` needs nullable columns for the new exchange, the Safe factory and an active-exchange selector, and `loadChain`'s cache key (`chain.ts:199-206`) and `/config` must include them;
  - `market-create.ts:101-106` must register new markets on both exchanges;
  - `book.ts:222` must accept type 2 and type 3.

## Unknowns

1. **HybridDeleGator's `isValidSignature`.** It probably checks the owner's ECDSA over the raw digest, with no ERC-7739 wrapping. The selectors are there, but I didn't run it; the fork test should confirm it.
2. **Which Safe singleton to use:** Polymarket's `0xE51a…` or canonical L2 `0x3E5c…`. Whether each exists on devnet 313370 wasn't checked.
3. **Why A's registration logs are missing.** Anvil was probably restarted from saved state. Either way, the database is the only source for the market list.
4. **Gas cap on the ERC-1271 call.** A maker whose `isValidSignature` burns gas can make the operator's `matchOrders` fail. Whether to cap the staticcall (for example `{gas: 200_000}`) is a decision.
5. **One book or two.** Should B become the only active book (it accepts types 0, 2 and 3), or should A and B run side by side? Open orders signed for A can't move to B.
6. **Bundler and paymaster contracts.** VerifyingPaymaster v0.7 needs a new submodule (eth-infinitism/account-abstraction v0.7.0) and an EntryPoint deposit. Alto runs as a separate process. Neither was mapped.
7. **Replay to real Sepolia.**
   - Fork transactions signed by `0xABDB…` at nonces 447–599 would be valid on real Sepolia if they ever leaked; real Sepolia's nonce is 447 today.
   - The new deploys start at nonce 600, so they can't be replayed until real Sepolia's nonce reaches that.
8. **Forge artifact paths.** About 30 file names will be duplicated (Signatures.sol, Trading.sol and so on), and forge nests clashing artifacts. After the build, check that `pnpm --filter @verex/sdk sync-abis` still finds `out/CTFExchange.sol/CTFExchange.json`.