## rabbit-delegation map

Everything was read-only. The proofs below are `eth_call` only, with throwaway keys made in memory; nothing was broadcast and anvil was not touched. The two simulation scripts are `/private/tmp/claude-501/-Users-jay-work/98383bca-15bd-40b8-8c40-59c396c31462/scratchpad/sim-p2-p4.mjs` and `/private/tmp/claude-501/-Users-jay-work/98383bca-15bd-40b8-8c40-59c396c31462/scratchpad/sim-auth.mjs`.

### Facts

1. **Toolkit.** rabbit uses `@metamask/smart-accounts-kit` **1.7.0**, with viem 2.55.10 (`rabbit/package.json:30,48`). The kit's peer dependency is `viem ^2.31.4`, and its own dependencies are `delegation-core@2.2.1`, `delegation-abis@1.1.0`, `delegation-deployments@1.4.0`, `7715-permission-types@1.0.0` and `ox@0.8.1`. `@metamask/delegation-toolkit` is the old name of the same package (`rabbit/docs/history/2026-08-04-rabbit-history.md:64`), and it isn't installed. verex has no MetaMask package; all its packages resolve viem **2.48.8**.
2. **Chain lookup.** `lib/delegation.ts:65-98` `loadEnv()` asks the RPC for the chain id, then calls `getSmartAccountsEnvironment(chainId)`. On 11155111 that returns the canonical v1.3.0 set: DelegationManager `0xdb9B…dB3` and `implementations.EIP7702StatelessDeleGatorImpl` `0x63c0…E32B`. On 313370 the kit throws "No contracts found for version 1.3.0 chain 313370". rabbit then falls back to `.delegation-anvil.json`, which today holds the **313370** Jayverse-seeded set (DM `0xb927…908e`, written by `scripts/sync-devnet-delegation.mjs`).
3. **Contracts on :8545.** All v1.3.0 contracts have code on the fork (chain id `0xaa36a7`): DM, the 7702 Stateless DeleGator, Hybrid, SimpleFactory, EntryPoint v0.7, and the enforcers. Their addresses:
   - AllowedTargets `0x7F20…4EeB`, AllowedMethods `0x2c21…42B5`, AllowedCalldata `0xc2b0…0f55`, ExactCalldata `0x99F2…BdED`
   - ValueLte `0x92Bf…6A8F`, ERC20TransferAmount `0xf100…D2Fc`, Timestamp `0x1046…c069`
   - Redeemer `0xE144…65c5`, LimitedCalls `0x0465…5416`, Nonce `0xDE4f…254f`, LogicalOrWrapper `0xE130…B46c`, ERC20PeriodTransfer `0x474e…39aB`
4. **Enforcers reject batch mode.** With batch mode, `beforeHook` on AllowedTargets, AllowedMethods, AllowedCalldata, ValueLte and ERC20TransferAmount reverts `CaveatEnforcer:invalid-call-type`. So every redeem must use **SingleDefault** mode. One `redeemDelegations` call can still carry several single-mode entries.
5. **How delegations are built** (`lib/delegation.ts:220-242` `buildMandate`). The server builds the struct and the browser only signs it. It calls `createDelegation({ from: delegator, to: agentAddress(), scope: Erc20TransferAmount(jusd, cap), caveats: [Timestamp(0, expiresAtSec)] })`, which gives the caveats **ValueLte(0) + ERC20TransferAmount + Timestamp**. `mandateTypedData` (`:254-268`) uses the domain `{name:"DelegationManager", version:"1", chainId, verifyingContract: DM}` and sends `salt` as a string because of the bigint/JSON bug.
6. **Who the delegator is today, on the signed path.** It is a **Hybrid smart account at a new address**, not a 7702 account. `ownerSmartAccount` (`:137-148`, `Implementation.Hybrid`, `deployParams [owner,[],[],[]]`, `deploySalt "0x"`) computes it. `ensureOwnerDeployed` (`:155-169`) deploys it from the agent key. `app/api/agent/mandate/prepare/route.ts:71-83` then deploys it, funds it from the verex faucet and builds the mandate.
7. **Redeem path.**
   - Stored shape: `StoredMandate = signed-delegation | erc7715{context, delegationManager}` (`:180-195`).
   - `redeemMandate` (`:360-411`) sends the draw through `DelegationManager.execute.redeemDelegations` with `SingleDefault` and the execution `jUSD.transfer(agent, amount)` (`drawExecution` `:298-307`).
   - For a 7715 mandate it calls `erc7710WalletActions().sendTransactionWithDelegation(permissionContext, delegationManager)`.
   - `simulateMandateDraw` (`:323-358`) does an `eth_call` with the same bytes (`redeemCalldataFor7715` `:311-321`).
   - Errors are decoded with `DelegationManager.decode.redeemDelegationsError`.
   - The agent sends the redeem itself and pays the gas.
8. **The J2 tick** (`lib/agent-tick.ts`).
   - It loads the active mandate (`:76`), probes the chain on expiry (`:99`), and on a BUY draws `notional = sizeJusd` on-chain first (`:221,243`).
   - It then calls `placeSignedLimitOrder` (`:256`). The agent signs as its **own maker**: `maker = signer = agent`, `SignatureType.EOA`, `nonce: 0n` (`lib/verex-client.ts:102-131`).
   - **Bug:** the DB counter goes up by `placed.totalJusd` (`agent-tick.ts:260-263`), not by the amount actually drawn, so the DB and the ERC20TransferAmountEnforcer's running total drift apart.
9. **Keys and environment variables (names only).**
   - Agent: `AGENT_PRIVATE_KEY` (`lib/agent-wallet.ts`, on the server; a temporary key is made when it's missing in dev), and `CLOUD_AGENT_PRIVATE_KEY`, `CLOUD_AGENT_RPC_URL`, `CLOUD_VEREX_API_URL`.
   - Chain and services: `ANVIL_RPC_URL` (in `.env`, pointing at :8545), `VEREX_API_URL`, `DELEGATION_DEPLOYMENT`, `ANVIL_FIRST_PRIVATE_KEY` (ETH top-ups, `api/agent/fund`), `AGENT_APPROVE_JUSD` (default 10000), `USER_PRIVATE_KEY` (optional, `api/agent/participants`), `AA_MODE`.
   - The agent's own approvals are a finite jUSD amount plus CTF `setApprovalForAll` (`scripts/agent-approve.mjs`, `app/api/agent/approve/route.ts`).
10. **MandatePanel** (`app/live/agent/console/MandatePanel.tsx`).
    - `grant()` chooses its path **by chain id** (`:222-227`): every chain except 31337 goes to `grantVia7715` (`:128-208`).
    - That calls `requestExecutionPermissions([{chainId, expiry, to: agent, permission: "erc20-token-allowance" {tokenAddress, allowanceAmount, startTime: latest block time}}])` (`:166-182`) and stores `{context, delegationManager}`.
    - Because the fork is now 11155111, MetaMask on :8545 **always takes the 7715 path**. The delegator is then MetaMask's own account U, which MetaMask upgrades to 7702. A grant on an 11155111 fork worked on 2026-08-31 (`rabbit/docs/history/2026-08-31-rabbit-history.md:37`).
    - Only 31337 uses prepare (Hybrid) plus `eth_signTypedData_v4` (`:230-241`).
    - The comments at `lib/delegation.ts:33-40` still describe the 31337-only world.
11. **Revoke and positions.**
    - Revoke only marks the DB row (`app/api/agent/mandate/route.ts:177-187`, and auto-revoke at `:156`). Nothing calls `disableDelegation` on-chain, so a signed delegation stays redeemable until it expires.
    - The console shows **no agent positions**. The participants route returns only ETH and jUSD balances (`app/api/agent/participants/route.ts:58`). `verex.wallet(address)` (the positions shape in `lib/verex-client.ts`) is used nowhere.
12. **`app/live/7702`.** The code that ran on the fork on 2026-12-02 exists only as a string inside the page (`app/live/7702/page.tsx:104-143`, code block `:110-138`); there is no script file. What it shows:
    - `signAuthorization({contractAddress: 0x63c0…, executor: "self"})`;
    - an ERC-7579 batch `execute(bytes32 mode=0x01…, abi.encode((address,uint256,bytes)[]))`, with `jUSD.approve(EXCHANGE, maxUint256)` and `CTF.setApprovalForAll(EXCHANGE, true)`;
    - one type-4 transaction sent to self (95,313 gas).
    - That file is **uncommitted** on rabbit branch `claude/agent-office`, along with `prisma/schema.prisma`, `lib/chains.ts` and others.
13. **Design C pieces already in rabbit.**
    - `scripts/aa-self-relay.mjs` sends a UserOp itself via `handleOps`, but on EntryPoint **v0.6** with a Coinbase account.
    - `lib/aa-bundler.ts` switches with `AA_MODE`.
    - `lib/aa-bet.ts` plus `app/markets/BetDrawer.tsx` → `app/api/markets/quote/route.ts:27` → `encodeBetCalls` (`lib/verex-client.ts:244-291`) calls the operator-only `fillOrder` (`:286`).
14. **Simulated proofs** (`eth_call` against the live verex `/config`: exchange `0x5CDb…3cE6`, CTF `0xf959…F0Bc`, jUSD `0x9aAE…79eC`).

    | Case | Result |
    |---|---|
    | P2 setup: two single entries in one `redeemDelegations` (jUSD.approve + CTF approval, each ExactCalldata-pinned to the exchange) | **OK**, both with a state override and with a real `authorizationList` (U nonce 0, executor not self) in the same call |
    | Same setup with no code on U | reverts, so the authorization must ride in the relayer's first transaction |
    | approve to another spender | `ExactCalldataEnforcer:invalid-calldata` |
    | redeemPositions with jUSD | enforcers pass; CTF reverts "result for condition not received yet" |
    | redeemPositions with other collateral | `AllowedCalldataEnforcer:invalid-calldata` |
    | P4 draw of 0 with delegator = 7702 U | OK |
    | P4 draw of 11 against a cap of 10 | `ERC20TransferAmountEnforcer:allowance-exceeded` |
15. **Relayed redeems pass verex's check.** verex accepts a redeem when the CTF's `PayoutRedemption` event names the holder (`verex/packages/api/src/resolve.ts:338-396`). Under 7710 the CTF's `msg.sender` is U, so a relayer-sent redeem still passes, and rabbit's `verex.reportRedeem` pattern can be reused.

### What the build must change here

- **verex `packages/sdk`: new `src/delegation.ts`, hand-encoded with viem.**
  - Delegation and Caveat EIP-712 types; `abi.encode(Delegation[])`; single-mode execution `encodePacked(target, value, callData)`; mode `0x00…`; v1.3.0 addresses as constants.
  - Three pinned templates, each `delegate = relayer`, `authority = ROOT`, single mode:
    - **jusdApprove:** AllowedTargets[jUSD] + AllowedMethods[approve] + ValueLte(0) + ExactCalldata(`approve(exchange, max)`);
    - **ctfApprove:** AllowedTargets[CTF] + AllowedMethods[setApprovalForAll] + ValueLte(0) + ExactCalldata(`setApprovalForAll(exchange, true)`);
    - **redeem:** AllowedTargets[CTF] + AllowedMethods[`redeemPositions(address,bytes32,bytes32,uint256[])`] + ValueLte(0) + AllowedCalldata(4, jUSD) + AllowedCalldata(36, 0).
  - `isExpectedTemplate()` for the web's "refuse anything else" check.
  - The exchange inside ExactCalldata must come from the exchange `/config` selects. If config switches to the new type-3 exchange, new delegations are needed.
- **verex `packages/api`, relayer.**
  - The first transaction is type 4: `to: DM`, `data: redeemDelegations([...])`, `authorizationList: [U's auth]`, with the auth signed in the browser **without** `executor: "self"`, so nonce = U's current nonce. The rabbit page does the opposite.
  - Later transactions are plain `redeemDelegations`.
  - Simulate first (as in `simulateMandateDraw`) and decode reverts with the `delegation-abis` ABI.
- **verex `packages/web`.** For the Verex wallet: sign the authorization and the three delegations with the browser key (viem `signAuthorization` + `signTypedData`). MetaMask P1 uses `wallet_sendCalls`; rabbit has no code for that.
- **rabbit `lib/delegation.ts`.**
  - Add a 7702 delegator mode: skip `ownerSmartAccount`/`ensureOwnerDeployed`, and set `delegator = owner` after checking that `getCode(owner) == 0xef0100‖environment.implementations.EIP7702StatelessDeleGatorImpl`. `buildMandate`, `redeemMandate` and `simulateMandateDraw` work unchanged for U (shown in fact 14).
  - Refresh the stale comments at `:33-40` and `:128-136`.
- **rabbit `app/api/agent/mandate/prepare/route.ts:71-83`.** Branch on a `delegatorKind` (`7702` | `hybrid`). For 7702, faucet to U and don't deploy.
- **rabbit `MandatePanel.tsx:222-227`.** Choose the path by wallet kind, not `chainId !== 31337`: MetaMask → 7715 (already works on the fork); Verex wallet → a directly signed delegation with delegator U.
- **rabbit `app/api/agent/mandate/route.ts` DELETE.** Add an on-chain revoke: U calls `DM.disableDelegation(struct)`. For 7715, decode the struct from `context` with `decodeDelegations`. Keep the DB row as a mirror.
- **rabbit `lib/agent-tick.ts:243-263`.** Count what was drawn, not `placed.totalJusd`; or draw exactly the order's `jusdE6`.
- **Owner sees agent positions.** Call `verex.wallet(agentAddress())` from a new console panel or the participants route. In verex web, show "agent positions" for owner U; this needs the owner→agent link, which today exists only in rabbit's `Mandate` table.
- **Rabbit cleanup** (plan phase 6). Remove `encodeBetCalls` and the `fillOrder` leg (`lib/verex-client.ts:244-291`, `app/api/markets/quote/route.ts`, `app/markets/BetDrawer.tsx`), or rewire it to post a type-3 signed order once exchange C exists.
- **Don't run these on the shared fork:**
  - `scripts/verify-delegation.mjs` calls `evm_increaseTime`/`evm_mine`, which moves the fork's clock permanently.
  - `scripts/deploy-delegation.mjs` deploys a second framework and overwrites `.delegation-anvil.json`; it isn't needed on 11155111.

### Recommendation: toolkit or viem

Don't use `@metamask/delegation-toolkit`; it's the old, renamed package. **Hand-encode in `@verex/sdk` with viem 2.48.8.** Add `@metamask/smart-accounts-kit@1.7.0` (exact pin, the same as rabbit's) as a **devDependency only**, in a vitest golden test that checks our encoded delegations, typed-data hashes and redeem calldata are byte-identical to the kit's `createDelegation` and `encodeDelegations`. Reasons:

- verex needs only 7 enforcers and 3 fixed templates.
- The web's template-refusal check needs one shared, predictable encoder.
- The kit looks up addresses by chain id and doesn't know 313370, so devnet would need its global `overrideDeployedEnvironment`.
- `@verex/sdk` is copied into rabbit (`vendor/verex-sdk`), so keeping it viem-only avoids two copies of the kit and version skew.
- The kit pulls in a second `ox` copy plus `openapi-fetch`.

Add the kit at runtime (1.7.0, `packages/web` only) only if the P4 MetaMask 7715 grant moves into verex web. A middle option is `@metamask/delegation-core@2.2.1`, which has term encoders and `hashDelegation` with no viem peer dependency, but it pulls in `@metamask/utils`.

### Unknowns

- What caveats MetaMask's 7715 `erc20-token-allowance` context actually uses. A comment points to ERC20PeriodTransferEnforcer ("transfer-not-started"), not the plan's ERC20TransferAmount + Timestamp. This needs a `decodeDelegations(context)` on a real grant.
- Where the Verex-wallet P4 grant UI lives. The browser key sits at verex :3000's origin, so rabbit :3100 can't sign with it. Who stores the signed delegation, rabbit's DB or verex's API?
- How verex web learns owner→agent, so the owner can see the agent's positions.
- Infinite (`maxUint256`, as on the rabbit page and in the simulation) versus finite approvals in the P2 template.
- Whether a single delegation per setup should use `LimitedCalls(1)`, or a `Nonce` caveat so the user can revoke everything at once.
- Which rabbit branch P4 edits should go on. rabbit is on `claude/agent-office` with unrelated uncommitted work, including `app/live/7702/page.tsx` and `prisma/schema.prisma`.
- Devnet: decision 3 (canonical v1.3.0 or the Jayverse-seeded set) decides whether rabbit's `.delegation-anvil.json` (313370, DM `0xb927…`) stays.
- Fact 14 was proven with `eth_call` only. A broadcast fork test of the relayer's real type-4 transaction (gas, and anvil's nonce handling for a sender other than U) still has to be done.