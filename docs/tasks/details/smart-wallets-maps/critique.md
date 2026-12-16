1. **The MM never re-quotes on exchange B, so nothing on B can fill.**
   - Evidence: there is no periodic MM cycle. `postLadders` is called only from:
     - `requoteAfterFill` (`mm.ts:186-201`, after a fill);
     - `group-create.ts:405`;
     - `mm-admin.ts:262` `repostAll`, which runs only on the `resume` action and also sets `paused:false`;
     - `mm-admin.ts:303`.

     After the flip, A's MM orders are parked and B's book is empty, so no fill can happen to trigger a re-quote. The steps that fill "against the MM" (WP11 step 4, WP12 step 5, WP13 step 5, WP14 step 6) all stall. WP14 step 4 claims "re-quotes on its next cycle"; that cycle doesn't exist.
   - Fix:
     - WP9b adds `action:"requote"` to `mmConfigWrite`. It calls `repostAll()` and does not touch `paused`.
     - `set-active-exchange.ts` calls `POST /admin/mm/config {accountIndex:0, action:"requote"}` after every flip, in both directions.
     - Reword WP14 step 8. `postLadders` cancels MM orders on both exchanges (`mm.ts:73-76` has no exchange filter), so only non-MM parked orders "reappear".

2. **WP8's operator-key deploy races the live API's operator sends.**
   - Evidence: the operator signs outside the worker lane in two places:
     - the faucet, `trade.ts:220` `chain.jusdAs(0).mint`;
     - `ensureFunds` mints on a demo BUY (`book.ts:~321`).

     SETTLE_MATCH also signs as the operator (`book.ts:896`). Forge pre-computes its nonces, and under automine `pending == latest` is always true, so the preflight proves nothing. About 15 operator transactions (11 `registerToken` calls among them) leave a wide window.
   - Fix: add `VEREX_DEPLOYER_KEY`, a fresh key funded by `fund-local.sh`.
     - The forge script, under the deployer key:
       - deploys B, SafeApprovals and F;
       - calls `B.setSafeFactory(F)`, `B.addAdmin(operator)` and `B.addOperator(operator)`.
     - The TypeScript wrapper, also under the deployer key, does every `registerToken` on B.
     - Only three operator transactions remain: `A.setSafeFactory(F)`, `jusd.approve(B)` and `ctf.setApprovalForAll(B)`.
       - Send them from the wrapper with viem, one at a time.
       - Fetch the nonce with `pending` just before each, and retry once on "nonce too low".
     - Drop the `A.isAdmin(deployer)` preflight.
     - Add a forge dry-run without `--broadcast` first. The operator is 7702-delegated, which is inherited from real Sepolia (it has the same `0xef0100‖63c0…` code on publicnode).

3. **Settlement signs the demo taker for the active exchange, not the maker's.**
   - Evidence: `book.ts:892` passes `exchangeAddr: chain.exchangeAddr` to `buildSignedOrder`. WP9a only rebinds `matchOrders` (`:896-898`).
   - Failure: a job that retries across a flip (5 s and 25 s backoff) signs the taker for B while matching on A. That gives `InvalidSignature`, the failure is classed as the taker's fault, and the taker is cancelled.
   - Fix:
     - WP9a uses `exchangeAddr: p.exchange` and fills in `SettlePayload.exchange` when the match is made.
     - `set-active-exchange.ts` refuses to flip while any SETTLE_MATCH job is PENDING or RUNNING.

4. **The worker lanes as specified would run RELAY jobs in two loops.**
   - Evidence:
     - `claimNext` takes any PENDING job, with no type filter (`worker.ts:~89-101`).
     - `runJob` marks jobs with an unknown type FAILED ("no handler for …").
     - `drain` has one `draining` flag.

     So the operator lane would claim RELAY jobs, and relayer nonces would clash. A process without the relayer lane wired fails RELAY jobs outright.
   - Fix:
     - `claimNext(laneTypes)` filters `type: {in: laneTypes}` in both the `findFirst` and the claim `updateMany`.
     - Each lane gets its own `draining` flag and its own `recoverStuck`; `wake()` wakes every lane.
     - Register RELAY in the same save that creates the relayer lane.

5. **RELAY jobs are not idempotent.**
   - Evidence: the worker retries with backoff, and `recoverStuck` re-queues a RUNNING job after `STUCK_RUNNING_MS` (`worker.ts:~84-125`). A relay that broadcast but timed out waiting for its receipt is sent again: a type-4 setup with a stale authorization nonce, a second `createProxy`, or an `execTransaction` with a used Safe nonce. Each reverts and burns budget.
   - Fix:
     - `relaySend` writes `{txHash}` to `job.result` (or a SENT `RelayerSpend` row) straight after broadcast.
     - A re-run that finds a hash waits on that receipt instead of sending again.
     - Policy rejections throw `retryable:false`.

6. **The `RelayerSpend` model can't record paymaster sponsorship.**
   - Evidence:
     - The model has `txHash @unique` and non-null gas fields, but the paymaster signs before any transaction exists; Alto sends the bundle.
     - viem's bundler client calls `pm_getPaymasterStubData` and `pm_getPaymasterData` for every UserOp.
     - At 6 per minute, e2e-4337 (setup, redeem, withdraw and so on) hits 429.
   - Fix (WP4 schema):
     - `txHash String? @unique`, `userOpHash String? @unique`, `status` (SIGNED, SENT, MINED), and nullable gas fields.
     - Count only `pm_getPaymasterData` and real broadcasts, never stub, estimate or receipt calls.
     - Charge the budget at signing with `maxCost`, and reconcile through `eth_getUserOperationReceipt` in `/aa/bundler`.

7. **Wave 2 edits that depend on each other break jay's live :4000 and :3000.**
   - Evidence: `tsx watch` doesn't type-check.
     - WP9a's `book.ts` calls `chain.exchangeFor` and `legacyExchangeAddr`, which WP9b adds to `chain.ts` in parallel.
     - `revertDetail` lives in `index.ts:357-364` (WP9b's file), but WP9a creates `src/revert.ts`.
     - WP9b registers `{lane}` on WP9a's `worker.ts`.
     - WP10b's ExternalTradePanel uses the `useWallet` fields WP10a is still adding.

     A bad save order means a TypeError inside a live SETTLE_MATCH, and `onFailed` then cancels the taker.
   - Fix:
     - Serialize: WP9b-core (additive `chain.ts` plus `revert.ts`, owned by WP9b) → WP9a → WP9b wiring (`index.ts`, relayer registration), and WP10a → WP10b wiring.
     - WP9b's test expects `exchanges.erc1271 = B` and `safeFactory = F`, but those exist only after WP8, which runs in the same wave. Allow null there, and move the check into WP8's test.
     - WP8's scripts import nothing from `src/`.

8. **The e2e redeem steps would resolve one of jay's markets, and the count checks would break.**
   - Evidence: no step creates a test market. `POST /markets/:slug/resolve` (`index.ts:483`) is operator-only and can't be undone. §5 and WP8 assert "/markets lists 11", which any new market breaks.
   - Fix:
     - Add `scripts/lib/e2e-market.ts`. It creates a non-UMA market via `POST /market-groups` with a slug prefix of `e2e-sw-`, waits for CREATE_GROUP, and checks the registry on A and B.
     - The e2e scripts resolve only those slugs.
     - Replace "lists 11" with a WP0 snapshot of jay's 11 slugs, statuses and centers, compared at the end.

9. **The four-maker test on B is missing B approvals.**
   - Evidence: P2 templates pin `approve(activeExchange)` (ExactCalldata), and `e2e-7702` runs in WP14 step 3 under legacy, so the 7702 Verex wallet and the plain EOA are approved only for A.
   - Fix: WP14 step 6 first re-runs the 7702 relayer setup for B (no authorization), has the plain EOA approve B, and funds all four makers with the faucet. `e2e-7702.ts` takes the active exchange from `/config`.

10. **The Safe factory locks in exchange B, so B can't be fixed later.**
    - Evidence: the Safe address depends on F (CREATE2 deployer), and F's `approvals` (SafeApprovals with an immutable `exB`) is fixed. A WP14 bug fix to exchange-v2 means a new B, but new Safes would still approve the old B, and changing F changes every owner's Safe address. WP8's idempotent skip also blocks a redeploy.
    - Fix:
      - F keeps an admin-settable `approvals` slot, or SafeApprovals reads A and B from an immutable registry contract.
      - Add `deploy-smart-wallets.ts --redeploy-b`, which keeps F and re-approves existing Safes via MultiSend SafeTx.

11. **Switching rabbit's branch would strand jay's agent-office work, and two running servers are missing from §0.**
    - Evidence:
      - `git status`: rabbit has 15 modified and 7 untracked files on `claude/agent-office`. `switch -c` carries them over, so jay's next agent-office commit would land on the new branch.
      - lsof: rabbit `next dev` is on :3100 (pid 72182) and jayverse-wallet dev is on :3060 (pid 18858). §0 lists neither.
      - `app/api/agent/preflight/route.ts:5` imports `ownerSmartAccount`.
    - Fix:
      - Don't switch rabbit. Leave WP7's edits uncommitted on agent-office with a file list, or ask jay first.
      - Add :3100 and :3060 to §0.
      - Run a baseline rabbit `tsc` before editing, since jay's in-progress work may already have type errors.
      - Keep the `ownerSmartAccount` export, and add `preflight/route.ts` to WP7's files for 7702 mode.

12. **WP1 and WP2 would build in parallel, and WP2's remappings test would fail anyway.**
    - Evidence:
      - Both work in `packages/contracts`. WP2 runs a default-profile build and `forge install` while WP1 compiles into the shared `out/` and `cache/`.
      - Foundry auto-detects remappings from every folder under `libs=["lib"]`. That's where `common/` and `exchange/` come from today (`lib/ctf-exchange/remappings.txt`). So `lib/oz-v5` (its remappings.txt has `@openzeppelin/contracts/`) and `lib/account-abstraction` will add lines to the default profile, and "identical output" fails.
      - forge 1.6 doesn't commit on install (`--commit` is opt-in), so that part is fine.
    - Fix:
      - Put the AA libraries under `packages/contracts/lib-aa/`, and set `libs=["lib-aa","lib"]` only in `[profile.aa]`. The default profile then stays byte-identical.
      - WP2 runs only `FOUNDRY_PROFILE=aa` commands and installs before WP1's first build. Use `--shallow`.

13. **The flip disturbs jay's live site and rabbit's J2 agent.**
    - Evidence: while `erc1271` is active:
      - :3000 signs for B, and jay's A orders are hidden;
      - rabbit's agent approves `cfg.exchange` (`rabbit app/api/agent/approve/route.ts:57-79`), so its orders get 400s.
    - Fix: get jay's go-ahead before WP14 step 4, pause J2 ticks, and flip back in a `finally` even if steps 5–7 fail.

14. **The Verex delegate allowlist changes behavior for jay's Jayverse Wallet accounts.**
    - Evidence: the extension exposes anvil #0–#9 (`jayverse-wallet lib/local-accounts.ts:18-25`). On the fork, #0 is delegated to `0xff0bdcd0…` and #6–#9 to `0x386fd05a…`. Every type-0 order from those accounts becomes a 400, although SELLs settle today. Separately, `GET /wallet/0` is the operator `0xABDB…`, not anvil #0, so the §4 "Watch" and §7 item 7 are moot.
    - Fix: apply the allowlist only to orders that receive ERC-1155 (BUY), or list it in §4 as a deliberate change with an explicit 400 message.

15. **WP6's e2e key has no gas.**
    - Evidence: P5 is a self-sent type-4 transaction, so U pays gas. WP6's fresh key gets no ETH, and WP5's `fund-local.sh` runs in parallel.
    - Fix: the WP6 e2e calls `anvil_setBalance` on its fresh key after the T16 guard. Also note that `build:ext` overwrites the `extension/dist` jay's Chrome loads; the change takes effect on his next extension reload.

16. **`aa-local.sh` could leak keys to Alto.**
    - Evidence: `VEREX_OPERATOR_KEY` is in the root `.env` (`env.ts:21`), and Alto reads every `ALTO_*` variable (`cli/alto.js:49`). `set -a; source .env` would hand the operator and relayer keys to the `npx` child process.
    - Fix: read only the two `ALTO_*` names and run Alto under `env -i PATH=… HOME=… ALTO_…`.

17. **The fork test's imports clash.**
    - Evidence: it imports both the original and the copied `Order` and `SignatureType`, which gives "Identifier already declared". `src/*` is `^0.8.24`, while B is `=0.8.15`.
    - Fix: aliased imports (`Order as OrderV2`), and no imports of `^0.8.24` sources.

18. **Cancel verification takes an unneeded chain dependency.**
    - Evidence: by T6 the owner is always an EOA. `verifyTypedData` on a 7702 owner goes through the delegate's `isValidSignature`, so a user with a foreign delegate can't cancel, and the cancel path now needs the chain.
    - Fix: check `recoverTypedDataAddress == order.owner`, offline, so `cancel-auth.ts` stays free of chain imports.

19. **The exchange filter compares addresses case-sensitively.**
    - Evidence: `COALESCE(exchange, legacy) = ${chain.exchangeAddr}` is a text compare, and addresses come from forge stdout, the backfill and `getAddress`.
    - Fix: every writer stores `getAddress(x)`, SQL compares `lower(…)`, and a unit test covers mixed case.

20. **Two of WP4's checks don't prove what they claim.**
    - Evidence:
      - `order-cancel.db.test.ts` is skipped unless `VEREX_TEST_DATABASE_URL` is set (`:3-31`), so "still passes" verifies nothing.
      - jay's old code keeps inserting NULL-column rows until WP9a reloads it, so the NULL count drifts.
    - Fix: say the test is skipped (or provision a scratch DB). Re-run the idempotent backfill at the end of WP9a and again before the flip.

21. **The spec isn't saved anywhere, and the history and plan-doc rules aren't covered.**
    - Evidence: the spec has no path. CLAUDE.md requires an append-only daily history: verex keeps its own `docs/history/YYYY-MM-DD.md`, which today is jay's uncommitted file. rabbit and jayverse-wallet go in alice `docs/history/<date>-<project>-history.md`, opening with "## Added" then "## Done". The plan's "0. Summary" must link the work.
    - Fix:
      - Save the spec as `verex/docs/tasks/details/dec-02-smart-wallets-spec.md` and link it from #5033.
      - WP14 appends titled blocks only, never rewrites.
      - Flag "nothing committed" at the end.

**Spec assumptions now resolved:**
- **§2.1 MultiSendCallOnly** `0x40A2aCCbd92BCA938b02010E17A5b8929b49130D` has 410 bytes of code on :8545. GnosisSafeL2 has 23,800 and the handler 5,492.
- **§7 item 1:** kit 1.7.0 derives the Hybrid address with no working RPC (a dead endpoint) and a random dummy signer. Owner anvil #1 gives `0x4663f3D1EB3d820dAE3335eB792ABE4E45e38c1b`, which matches the deployed account. Script: `/private/tmp/claude-501/-Users-jay-work/98383bca-15bd-40b8-8c40-59c396c31462/scratchpad/critic/hybrid-addr.mjs`
- **The web's `wrongRpc` guard still works:** jUSD `0x9aAE…` has no code on real Sepolia. `0x5CDb…` and the CTF do, but with different code. Keep jUSD in every check that runs for a provider wallet.
- **`/backend`** proxies POST JSON bodies (`web/src/app/backend/[...path]/route.ts`), so `/aa/bundler` and `/aa/paymaster` work through it.
- **`POST /orders`** passes `req.body` straight to `placeOrder` (`index.ts:368-379`), so adding `owner` needs no change to `index.ts`.