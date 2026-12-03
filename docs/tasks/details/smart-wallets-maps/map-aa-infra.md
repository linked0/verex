# aa-infra report (local fork :8545, read-only)

## Facts

1. **The chain.** :8545 runs `anvil/v1.6.0` as a fork of Sepolia: chain id `0xaa36a7` (11155111), forked at block 12240285, now at block 12240448. The hardfork is `Bpo2`, so type-4 (7702) transactions work. Automine is on. The process was started as `anvil --fork-url … --chain-id 11155111 --state ./anvil-sepolia-state.json --state-interval 60`. `eth_supportedEntryPoints` returns `-32601 Method not found`, so no bundler is running. Anvil handles what a bundler needs:
   - `debug_traceCall` with a custom JS tracer worked (it returned 54 steps);
   - `callTracer` works;
   - `eth_call` with state overrides works.

2. **ERC-4337 pieces, all with code on the fork (`eth_getCode`):**

   | Contract | Address | Size |
   |---|---|---|
   | EntryPoint v0.7 | `0x0000000071727De22E5E9d8BAf0edAc6f37da032` | 16035 B |
   | EntryPoint v0.6 | `0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789` | 23689 B |
   | EntryPoint v0.8 | `0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108` | 21738 B |
   | SimpleAccountFactory v0.7 | `0x91E60e0613810449d098b0b5Ec8b51A0FE8c8985` | 2288 B |
   | SimpleAccountFactory v0.6 | `0x9406Cc6185a346906296840746125a0E44976454` | 3238 B |
   | Deterministic deployer | `0x4e59b44847b379578588920cA78FbF26c0B4956C` | present |
   | CreateX | `0xba5Ed099633D3B313e4D5F7bdc1305d3c28ba5Ed` | present |
   | Multicall3 | `0xcA11bde05977b3631167028862bE2a173976CA11` | present |

   The v0.7 factory's `accountImplementation()` is `0x68641DE71cfEa5a5d0D29712449Ee254bb1400C2`.

3. **MetaMask Delegation Framework v1.3.0: every piece has code.**
   - Addresses come from `@metamask/delegation-deployments@1.4.0`, `dist/index.mjs:2-44`. Line 213 maps Sepolia to the 1.3.0 set, and `getSmartAccountsEnvironment(11155111)` resolves to it (rabbit uses this at `lib/delegation.ts:65-72`).
   - Core contracts: DelegationManager `0xdb9B…dB3`, SimpleFactory `0x69Aa2f9fe1572F1B640E1bbc512f5c3a734fc77c`, HybridDeleGatorImpl `0x48dBe696A4D990079e039489bA2053B36E8FFEC4`, MultiSigDeleGatorImpl `0x56a9EdB16a0105eb5a4C54f4C062e2868844f3A7`, EIP7702StatelessDeleGator `0x63c0…E32B`.
   - On-chain checks: `NAME()`/`VERSION()` return HybridDeleGator 1.3.0, EIP7702StatelessDeleGator 1.3.0 and DelegationManager 1.3.0. Both DeleGators return EntryPoint v0.7 from `entryPoint()`, and Hybrid returns `0xdb9B…` from `delegationManager()`.
   - Enforcers, all with code:

     | Enforcer | Address |
     |---|---|
     | ERC20TransferAmount | `0xf100b0819427117EcF76Ed94B358B1A5b5C6D2Fc` |
     | AllowedTargets | `0x7F20f61b1f09b08D970938F6fa563634d65c4EeB` |
     | AllowedMethods | `0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5` |
     | AllowedCalldata | `0xc2b0d624c1c4319760C96503BA27C347F3260f55` |
     | Timestamp | `0x1046bb45C8d673d4ea75321280DB34899413c069` |
     | LimitedCalls | `0x04658B29F6b82ed55274221a06Fc97D318E25416` |
     | ValueLte | `0x92Bf12322527cAA612fd31a0e810472BBB106A8F` |
     | Redeemer | `0xE144b0b2618071B4E56f746313528a669c7E65c5` |
     | ExactCalldata | `0x99F2e9bF15ce5eC84685604836F71aB835DBBdED` |
     | ExactExecution | `0x146713078D39eCC1F5338309c28405ccf85Abfbb` |
     | ERC20PeriodTransfer | `0x474e3Ae7E169e940607cC624Da8A15Eb120139aB` |
     | ERC1155BalanceChange | `0x63c322732695cAFbbD488Fc6937A0A7B66fC001A` |
     | Nonce | `0xDE4f2FAC4B3D87A1d9953Ca5FC09FCa7F366254f` |
     | NativeTokenTransferAmount | `0xF71af580b9c3078fbc2BBF16FbB8EEd82b330320` |

4. **Safe contracts, all with code:**
   - **1.4.1:** Safe `0x41675C099F32341bf84BFc5382aF534df5C7461a` (VERSION 1.4.1), SafeL2 `0x29fcB43b46531BcA003ddC8FCB67FFE91900C762`, SafeProxyFactory `0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67`, CompatibilityFallbackHandler `0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99`, MultiSend `0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526`, MultiSendCallOnly `0x9641d764fc13c8B624c04430C7356C1C7C8102e2`, SignMessageLib and CreateCall.
   - **1.3.0:** GnosisSafe `0xd9Db…9552`, the L2 copy, ProxyFactory `0xa6B7…6AB2`, the fallback handler and MultiSend.
   - **4337 modules:** Safe4337Module v0.3.0 `0x75cf…c226` (`SUPPORTED_ENTRYPOINT` = v0.7), SafeModuleSetup `0x2dd6…2b47`, and Safe4337Module v0.2.0 `0xa581…4037` (for v0.6).
   - **`masterCopy()` reverts** on both canonical factories (1.4.1 and 1.3.0). This confirms the plan: the exchange's `getSafeFactoryImplementation` cannot use them.
   - **Polymarket's own factory has no code here.** `0xaacFeEa03eb1561C4e67d661e40682Bd20E3541b` is the address in `lib/ctf-exchange/broadcast/.../137/deployExchange-latest.json`. `0xE51abdf814f8854941b9Fe8e3A4F65CAB4e7A4a8` does have code (Safe VERSION 1.3.0), but I'm going from memory that it is Polymarket's masterCopy; nothing in the repo confirms it.
   - **The local exchange has both factories unset.** Exchange `0x5CDb61BbEB1251637811776Dc336df5ae6893cE6` (from API `/config`) returns `0x0` for `safeFactory()` and `proxyFactory()`.

5. **Hybrid account behaviour (read-only `eth_call`s via `/private/tmp/claude-501/-Users-jay-work/98383bca-15bd-40b8-8c40-59c396c31462/scratchpad/sim-hybrid2.cjs`).**
   - The Hybrid account for owner anvil #0 is already deployed: `0x6471b693cD31541523e63b0b9924ff6189872C0f`, with nonce 4 and an EntryPoint deposit of about 0.0033 ETH. The one for anvil #1 is also deployed: `0x4663f3D1EB3d820dAE3335eB792ABE4E45e38c1b`.
   - `isValidSignature(rawEip712Digest, ownerSig)` returns `0x1626ba7e`. A wrong digest returns `0xffffffff`. So the account checks the **raw digest with no rewrap**, which is exactly what an exchange type-3 order needs.
   - `supportsInterface(0x4e2312e0)` is true and `onERC1155Received` returns `0xf23a6e61`, so fills reach the account.
   - The kit passes `signTypedData` straight to the owner (`smart-accounts-kit/dist/index.mjs:83-94`).

6. **Anvil's default accounts are already 7702-delegated on the fork.** These are public keys:
   - #0 `0xf39F…2266` points at `0xff0bdcd0…a013`, whose `onERC1155Received` **reverts**.
   - #6 to #9 point at `0x386fd05a…972a`.
   - #1 to #5 are clean.

   Verex's operator is `0xABDB…6d8B` (not #0), and demo wallets use indices 0..5 (`packages/api/src/uma-demo.ts:101`).

7. **Library versions installed:**
   - **verex:** viem `^2.21.0` in api, sdk, web and cli (`packages/api/package.json:29`, `sdk:20`, `web:29`, `cli:22`), resolved to **viem 2.48.8**. That version already exports `createBundlerClient`, `createPaymasterClient`, `entryPoint07Address`/`08`, `toSmartAccount`, `toSimple7702SmartAccount` and `toCoinbaseSmartAccount`. There is no `@metamask/*`, permissionless or Safe SDK.
   - **rabbit:** `@metamask/smart-accounts-kit` `^1.7.0`, resolved 1.7.0 (`package.json:30`), with delegation-deployments 1.4.0, delegation-core 2.2.1 and peer viem ^2.31.4. viem `^2.55.10`, resolved 2.55.10 (`package.json:48`).
   - **jayverse-wallet:** viem 2.56.3.
   - **Not installed anywhere:** permissionless. npm latest is 0.5.2, peer viem ^2.44.4.
   - **The kit's account model:**
     - Hybrid accounts are counterfactual through SimpleFactory and use EntryPoint v0.7.
     - Stateless7702 accounts cannot be counterfactual. They need `address: EOA` (`dist/index.mjs:256-272`).
     - UserOps are signed as EIP-712 with domain `{name: "HybridDeleGator", version "1", chainId, verifyingContract: account}` (`dist/index.mjs:323-345`). MetaMask can sign that with `eth_signTypedData_v4`.
     - The kit's latest release, 2.0.0, moves to delegation-deployments ^2.0.0.

8. **Rabbit's AA today.**
   - `lib/aa-bundler.ts:1-27`: `AA_MODE=local` means self-relay, with no paymaster.
   - `scripts/aa-self-relay.mjs:9-19,45-74`: a relayer calls `EntryPoint v0.6.handleOps` for a Coinbase account, and the account pays its own gas.
   - `lib/chains.ts:329-339`: the bundler is "none" locally and "planned Rundler/Alto" on devnet.
   - `lib/delegation.ts:137-147`: Hybrid accounts use `deployParams [owner,[],[],[]]`, `deploySalt "0x"`.

9. **No account-abstraction Solidity source exists on this machine.** I searched `~/work`, `~/.foundry`, the npx/bun caches and the jayverse-* repos. There is no VerifyingPaymaster, BasePaymaster, EntryPoint, SimpleAccount or delegation-framework source.
   - Verex's foundry has only `lib/ctf-exchange` (0.0.1) and `lib/forge-std` (v1.16.1) (`packages/contracts/foundry.lock`).
   - `remappings.txt:3` maps `openzeppelin-contracts/` to ctf-exchange's OpenZeppelin **4.7.0**, which has no `MessageHashUtils`. VerifyingPaymaster v0.7 needs OpenZeppelin 5.

10. **Alto (`@pimlico/alto`): npm latest is 0.0.21**, released 2026-08-18 (`main` tag is `0.0.0-main.20261120`). I checked the extracted tarball without running it (`…/scratchpad/alto-src/x/package/esm/cli/config/options.js`):
    - `--entrypoints` is required (`:3`).
    - `--executor-private-keys` is required (`:407`).
    - `--rpc-url` is required (`:622`).
    - `--port` defaults to **3000** (`:599`), which **collides with verex web :3000**. Port 4337 is free right now (lsof).
    - `--safe-mode` defaults to true (`:28`).
    - `--deploy-simulations-contract` defaults to true (`:770`). It **requires `--utility-private-key`** and CREATE2-deploys Pimlico/EntryPoint simulation contracts through `0x4e59…`, which exists on the fork (`deploySimulationsContract.js`).
    - `--enable-cors` defaults to false (`:776`).
    - `--eip-7702-support` defaults to true (`:585`).
    - Executor refill only happens when `--min-executor-balance` and a utility key are both set (`executor/senderManager/validateAndRefill.js:165-167`).
    - Every flag can also be set as an `ALTO_*` env var (`cli/alto.js:49`, `.env("ALTO")`).
    - It never calls `eth_simulateV1`.
    - Rundler and Skandha are not installed, and there is no cargo.

11. **`@pimlico/mock-paymaster` is 0.0.8** (peers prool ^0.0.25, viem ^2.44.4). It deploys Pimlico SingletonPaymaster v06/07/08 through `0x4e59…` and serves `pm_getPaymasterStubData`, `pm_getPaymasterData` and `pm_sponsorUserOperation`. It sponsors everything. Its keys are hardcoded public values (`0xaaaa…` for the deployer and `0xbbbb…` for the signer), and it calls `anvil_setBalance` (`setup.ts`, `helpers/erc20-utils.ts:30-48`). Use it only for a smoke test.

12. **Verex config plumbing.**
    - `RPC_URL` defaults to `http://127.0.0.1:8545` (`packages/api/src/chain.ts:47`). `IS_LOCAL_NODE` is a loopback check (`chain.ts:60-70`).
    - Local addresses live in Prisma `ChainConfig` (`packages/api/prisma/schema.prisma:70-91`), not in `deployments.json`. That file has only staging, prod and devnet.
    - `/config` is built at `packages/api/src/index.ts:63-80`.
    - Root `.env` has only `VEREX_RPC_URL`, `VEREX_CHAIN_ID` and `VEREX_OPERATOR_KEY` (names only).

## Recommendations
- **Bundler: Alto 0.0.21 through npx**, in unsafe mode, on :4337, serving EntryPoint v0.7. v0.7 is required because the DeleGator 1.3.0 contracts are bound to it.
- **Paymaster: eth-infinitism `VerifyingPaymaster` from account-abstraction v0.7.0**, deployed by verex. The signer key stays in the API, and the API signs only allowlisted calls through ERC-7677. It needs a deposit but no stake in unsafe mode, and the same shape works on devnet. Mock-paymaster is for a one-off smoke test only. I don't recommend `EntryPoint.depositTo(account)` as sponsorship, because the account can withdraw that deposit (`withdrawDeposit`).
- **TypeScript: viem's built-in `viem/account-abstraction`** (bundler and paymaster clients, already in verex) **plus `@metamask/smart-accounts-kit@1.7.0`, pinned exactly to match rabbit.** The kit's `toMetaMaskSmartAccount` covers Hybrid for Track C and Stateless7702 for Track A. Skip permissionless: it would be a third AA library and adds nothing these two don't.

Commands for the build (not run):
```
# fresh keys only (never anvil #0/#6-#9); fund on fork:
cast rpc --rpc-url http://127.0.0.1:8545 anvil_setBalance <executorAddr> 0x56BC75E2D63100000
cast rpc --rpc-url http://127.0.0.1:8545 anvil_setBalance <utilityAddr>  0x56BC75E2D63100000
npx -y @pimlico/alto@0.0.21 \
  --rpc-url http://127.0.0.1:8545 \
  --entrypoints 0x0000000071727De22E5E9d8BAf0edAc6f37da032 \
  --executor-private-keys "$ALTO_EXECUTOR_KEY" --utility-private-key "$ALTO_UTILITY_KEY" \
  --safe-mode false --port 4337 --enable-cors --enable-debug-endpoints --log-level info
curl -s -XPOST -H 'content-type: application/json' localhost:4337 \
  -d '{"jsonrpc":"2.0","id":1,"method":"eth_supportedEntryPoints","params":[]}'
# paymaster sources (packages/contracts):
forge install eth-infinitism/account-abstraction@v0.7.0 OpenZeppelin/openzeppelin-contracts@v5.0.2
#   remappings += @openzeppelin/contracts/=lib/openzeppelin-contracts/contracts/
#                 account-abstraction/=lib/account-abstraction/contracts/
```

## What the build must change here
- **Root `package.json`:** add an `aa:bundler` script running the Alto command above. Add a new `scripts/aa-local.sh` that:
  - refuses unless the RPC is loopback and the chain id is 11155111 (reuse the `isLoopbackRpc` logic);
  - preflights `getCode` for EntryPoint v0.7, SimpleFactory, the Hybrid impl, DelegationManager and `0x63c0…`;
  - funds fresh executor, utility, relayer and paymaster-signer keys with `anvil_setBalance`;
  - starts Alto on :4337.

  jay starts it; the build never auto-starts it.
- **Root `.env` names to add:** `VEREX_AA_MODE` (`bundler` or `self-relay`), `VEREX_BUNDLER_URL=http://127.0.0.1:4337`, `VEREX_RELAYER_KEY`, `VEREX_PAYMASTER_SIGNER_KEY`, `ALTO_EXECUTOR_PRIVATE_KEYS`, `ALTO_UTILITY_PRIVATE_KEY`.
- **`packages/contracts`:**
  - add the forge installs and remappings above;
  - new `script/DeployPaymaster.s.sol`: `new VerifyingPaymaster(IEntryPoint(0x0000000071727De22E5E9d8BAf0edAc6f37da032), signer)` followed by `deposit{value: 10 ether}()`;
  - new fork test (`vm.createSelectFork("http://127.0.0.1:8545")`): a Hybrid account from SimpleFactory, with initCode plus the paymaster, goes through `handleOps`, then a type-3 `isValidSignature` check.
- **`packages/api/prisma/schema.prisma` `ChainConfig`:** add nullable `paymasterAddr` (and `exchange1271Addr` if the exchange owner uses the same table), plus a migration.
- **New `packages/api/src/aa.ts`:**
  - **`POST /aa/paymaster` (ERC-7677).** Handles `pm_getPaymasterStubData` and `pm_getPaymasterData`, returning `{paymaster, paymasterData, paymasterVerificationGasLimit, paymasterPostOpGasLimit}`. Before signing, it decodes the Hybrid `execute`/`executeBatch` callData and allows only:
    - jUSD `approve` to the type-3 exchange;
    - CTF `setApprovalForAll` to the type-3 exchange;
    - `cancelOrder`;
    - `redeemPositions`;
    - jUSD `transfer` to the owner.

    The sender must be the SimpleFactory counterfactual address for a known owner. Use a short `validUntil` and share the Phase-0 relayer's rate limit and budget.
  - **Optional `POST /aa/bundler`**, a proxy to Alto so the web only talks to the API origin.
  - **A self-relay fallback:** the relayer calls `EntryPoint07.handleOps([packedOp], relayer)`. This ports rabbit's `scripts/aa-self-relay.mjs` from v0.6 to v0.7.
- **`packages/api/src/index.ts:63` `/config`:** add `aa: { mode, entryPoint, simpleFactory, hybridImpl, stateless7702, delegationManager, bundlerUrl|null, paymaster|null }`.
- **`packages/web/package.json` and `packages/api/package.json`:** add `"@metamask/smart-accounts-kit": "1.7.0"` (exact). viem 2.48.8 already satisfies the ^2.31.4 peer.
- **Web wiring:**
  - `toMetaMaskSmartAccount({implementation: Hybrid, deployParams: [owner,[],[],[]], deploySalt: "0x", signer: { walletClient }})`;
  - `createBundlerClient({transport: http(aa.bundlerUrl), paymaster: createPaymasterClient({transport: http(api + "/aa/paymaster")}), userOperation: { estimateFeesPerGas: pimlico_getUserOperationGasPrice → .fast }})`.
- **Intake for type-3 orders:** require `getCode(maker) != "0x"`. A counterfactual account can't answer ERC-1271, and there's no ERC-6492. So the first "enable trading" UserOp has to carry the initCode and both approvals before any order.
- **Test fixtures:** generate fresh owner, relayer and executor keys. Never use anvil #0 or #6 to #9 (fact 6). Remember that the Hybrid accounts for #0 and #1 already exist, so a "fresh account" test needs a new owner.

## Unknowns
- I didn't run Alto 0.0.21 against this anvil. Safe mode might work, since anvil runs JS tracers, but `--safe-mode false` is the recommendation.
- Alto may reject fees below its floor, given anvil's base fee of 7 wei and gas price around 1 gwei. Taking fees from `pimlico_getUserOperationGasPrice` should avoid that.
- I don't know where the 7702 designators on anvil #0 and #6 to #9 came from. They are probably real-Sepolia state inherited through the fork. I also don't know who deployed the #0 and #1 Hybrid accounts (probably rabbit J2).
- I couldn't confirm from the repo that `0xE51abdf…` is Polymarket's masterCopy.
- My `eth_simulateV1` probe failed on parameter shape. Alto doesn't use that method, so it doesn't block anything.
- Replay risk: UserOp signatures, paymaster signatures and delegations are all signed for chain id 11155111, so they could be replayed on real Sepolia. Use throwaway keys only, as the plan already says.
- I didn't check devnet 313370; this report covers the local fork only.

Note: `anvil_nodeInfo` shows the fork URL with an Alchemy API key in it. I left it out of this report.