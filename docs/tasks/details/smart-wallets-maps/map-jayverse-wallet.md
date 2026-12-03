# Jayverse Wallet extension: P5 map (EIP-7702 one-click setup)

The extension already signs with a local viem account, so a 7702 upgrade (a type-4 transaction carrying an authorization list) needs no new dependency. All of the P5 work fits in `background.ts`, plus one line in `content.ts` and a small popup button. Nothing was edited and no transaction was sent. I only made `eth_getCode`/`eth_call` reads and GETs.

## Facts

1. **Repo state.** `/Users/jay/work/jayverse-wallet` is on `main`, clean, with HEAD at `980d715` (2026-09-15). It is a single Next.js app (`package.json`: `dev` runs on :3060, with `build:ext` and `watch:ext`). viem is 2.56.3 and esbuild 0.28. The branches `claude/phase-1`, `claude/devnet-rollout` and `claude/jusd-rename` already exist. There is no P5 branch yet.

2. **Extension layout.** It is an MV3 extension (`extension/manifest.json:1-53`, v0.2.0):
   - `inpage.js` runs in the page's MAIN world and `content.js` in the ISOLATED world (`manifest.json:26-46`).
   - The service worker is `background.js` (`:15-17`).
   - It only asks for the `storage` permission plus `<all_urls>`.
   - The manifest description still says "chainId 31337. Auto-approves" (`:5`), which is out of date.

3. **How Verex discovers it.**
   - `inpage.ts:62` sets `window.ethereum = provider` unconditionally.
   - `inpage.ts:70-76` announces it through EIP-6963 with `rdns: WALLET_RDNS`, which is `"xyz.jaylabs.jayverse.testwallet"` (`config.ts:11`).
   - Verex matches that string at `packages/web/src/lib/wallets.ts:26,30-33` and listens for announcements at `:41-54`. It never reads `window.ethereum` (`:5-7`).

4. **How a request travels.** The page posts `{target:"jayverse-content"}` (`inpage.ts:37-43`). The content script relays it with `chrome.runtime.sendMessage` (`content.ts:5-21`), and the background's `handle()` answers (`background.ts:112-117`). Any method the background doesn't handle goes straight to the selected node's RPC (`background.ts:43-53,107-108`).

5. **Where keys live.**
   - The unlocked account is kept in `chrome.storage.session.unlocked`, either as `{type:"local", index}` (an anvil HD account) or `{type:"key", pk}`, a raw key held in memory (`popup.ts:101,109,129`). It is read back at `background.ts:35-41`.
   - Imported keys are encrypted with PBKDF2 (310k rounds) and AES-256-GCM and stored in `chrome.storage.local.vault` (`lib/vault.ts:18-19`, `popup.ts:127-128`).
   - Both account types are viem local accounts with `signAuthorization`, as `lib/delegation.ts:19-21` notes.

6. **How it signs.** Every request is auto-approved; the extension never shows a per-transaction popup.
   - `eth_sendTransaction` (`background.ts:80-92`) passes only `to`, `data`, `value` and `gas` to `client.sendTransaction`. It ignores `from`, `nonce`, the fee fields, `type` and `authorizationList`.
   - `eth_signTypedData_v4` (`:101-106`) calls `account.signTypedData(JSON.parse(params[1]))` and ignores `params[0]`. Verex has confirmed this produces a byte-identical order signature (`verex/docs/tasks/details/dec-01-wallet-dropdown-metamask.md:206`).
   - `personal_sign` is at `:93-100`.

7. **No 7702 or wallet-call support today.**
   - The extension has no `wallet_sendCalls`, `wallet_getCapabilities` or `wallet_getCallsStatus` handler, so these fall through to the node.
   - :8545 (anvil 1.6.0) answers `-32601 Method not found`.
   - The devnet answers `-32601 "...refused: method not allowed on this devnet"`.
   - `lib/delegation.ts:34-47` (`signDelegation`/`verifyDelegation`) is dead code. Nothing imports it, and its chain id defaults to 31337.

8. **viem already supports everything P5 needs.**
   - In 2.56.3, `prepareAuthorization` with `executor:'self'` signs for the pending nonce + 1 (`node_modules/viem/_esm/actions/wallet/prepareAuthorization.js:70-77`).
   - `sendTransaction` accepts `authorizationList` (`sendTransaction.js:63,83-87`).
   - The client-side wallet-call shapes viem sends and expects:
     - `sendCalls` sends `wallet_sendCalls` with params `[{version:'2.0.0', chainId, from, atomicRequired, calls:[{to,data,value}], capabilities}]`, and accepts either a string or `{id}` back (`sendCalls.js:81-96`).
     - `getCallsStatus` expects `{status: 100|200|4xx-6xx, atomic, chainId, receipts:[raw receipt]}` (`getCallsStatus.js:62-90`).
     - `getCapabilities` sends `[address, [chainIdHex]]` (`getCapabilities.js:26-31`).

9. **The recipe is already proven.** Rabbit ran it on the fork on 2026-12-02 with a throwaway key (`rabbit/app/live/7702/page.tsx:113-136`):
   - `signAuthorization({contractAddress: 0x63c0…, executor:"self"})`;
   - `execute(bytes32 mode = 0x01‖00×31, abi.encode((address,uint256,bytes)[]))`;
   - `sendTransaction({to: self, data, authorizationList})`.

   The result was one type-4 transaction using 95,313 gas. The account's code became `0xef0100‖63c0…`. A call from anyone else reverts with `0x0796d945` (NotEntryPointOrSelf).

10. **On-chain checks I ran.**
    - 0x63c0… and the DelegationManager 0xdb9B… both have code on :8545 and on devnet 313370.
    - Their bytecode contains the selectors for `execute(bytes32,bytes)`, `execute((address,uint256,bytes))`, `supportsExecutionMode`, `isValidSignature`, `onERC1155Received`/`onERC1155BatchReceived` and `validateUserOp`.
    - `supportsExecutionMode(0x01…)` returns 1 (batch mode is supported).
    - `NAME()` returns "EIP7702StatelessDeleGator".
    - Both chains are Prague or later: `requestsHash` is present, and :8545 reports hardfork `Bpo2`.

11. **Networks.** There are three built-in networks (`networks.ts:20-33`): devnet 313370 (the default, `:48`), "own" 31337 on :8546, and "fork" 11155111 on :8545. `wallet_switchEthereumChain` picks the first network whose chain id matches (`background.ts:61-74`), so 11155111 always picks :8545. The signing chain comes from the network the user selected (`background.ts:16-22,83-84`).

12. **Bug: dapps never receive `chainChanged`.** `content.ts:26` posts events with `target:"jayverse-inpage"` and no `id`. `inpage.ts:16-19` drops any `jayverse-inpage` message that has no pending id, and only emits on `target:"jayverse-event"` (`:22-23`). The built bundle has the same mismatch (`dist/content.js:23`, `dist/inpage.js:16,22`). The extension also never emits `accountsChanged`.

13. **Error codes are dropped.** The background replies `{error:{message}}` only (`background.ts:115`). The inpage `Object.assign` (`inpage.ts:20`) would carry a `code` through if one were sent. Verex already works around the missing codes (`wallets.ts:79-81,115-117`).

14. **Build and load.**
    - `extension/build.mjs` uses esbuild to emit IIFE bundles for inpage, content, background and popup, then copies the manifest, icons and popup HTML into `extension/dist`. That folder is gitignored (`.gitignore`, last line).
    - **The dist is not stale any more.** It was rebuilt on 2026-12-01 15:08 with no source edits (`verex/docs/history/2026-12-01.md:120`). The last source change was 2026-09-15, and the dist contains the devnet network.
    - `tsconfig.json` excludes `extension`, so `pnpm typecheck` never type-checks the extension, and esbuild doesn't either.

15. **How Playwright drives it.** The 2026-12-01 run is `/private/tmp/claude-501/-Users-jay-work/89f6a84f-757c-4a61-bcd9-0d17ffb52c92/scratchpad/verex-e2e/e2e.cjs:7,104-142`:
    - It uses playwright-core 1.62.1 from `~/.npm/_npx/705bc6b22212b352` and `launchPersistentContext` with `channel:"chromium"` (bundled chromium-1234), headless, with `--disable-extensions-except=<dist> --load-extension=<dist>`. Chrome 158 itself ignores `--load-extension` (`history 2026-12-01.md:80`).
    - It takes the service worker from `ctx.serviceWorkers()[0]`.
    - It unlocks with `sw.evaluate(pk => chrome.storage.session.set({unlocked:{type:"key",pk}}))` and resets the network by removing `selectedNetwork`.
    - It picks the wallet in the dropdown by `option[value="ext:xyz.jaylabs.jayverse.testwallet"]`, then asserts the extension switched to `"fork"`.

16. **Local Verex config** (`GET :4000/config`): chainId 11155111, exchange `0x5CDb…3cE6`, ctf `0xf959…F0Bc`, jusd `0x9aAE…79eC`. These are the approve targets for the P5 end-to-end test.

## What the build must change here

Do this in `jayverse-wallet` on a new `claude/<topic>` branch. It is on `main` now.

- **`extension/src/background.ts`: new constants and helpers**
  - Add `DELEGATOR = 0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B`, `BATCH_MODE = 0x01‖00×31` and the `execute(bytes32,bytes)` ABI.
  - Add `accountKind(addr)`, which reads `eth_getCode` and returns:
    - `'eoa'` for `0x`;
    - `'smart'` for exactly `0xef0100‖63c0…` (lowercase);
    - `'other'` for any other designator or code. Refuse `'other'`: a delegate without the ERC-1155 hook breaks fills.
  - Add `sendBatch(account, net, calls)`:
    - encode `execute(BATCH_MODE, abi.encode((address,uint256,bytes)[]))`;
    - if the account is `'eoa'`, call `client.signAuthorization({contractAddress: DELEGATOR, executor:'self'})` and pass it as `authorizationList`;
    - send with `client.sendTransaction({to: account.address, data, authorizationList?})`;
    - run sends through a promise-chain mutex, because the self nonce + 1 races when two sends overlap.
- **`background.ts` `handle()`: three new cases**
  - `wallet_getCapabilities` returns `{[toHex(chainId)]: {atomic: {status: 'supported' if smart, 'ready' if eoa and 0x63c0 has code, else 'unsupported'}}}`.
  - `wallet_sendCalls`:
    - check that `chainId` matches the selected network (else 5710) and `from` matches the account (else 4100);
    - reject any non-optional capability with 5700;
    - call `sendBatch`, and return `{id: txHash}`.
  - `wallet_getCallsStatus(id)`:
    - read `eth_getTransactionReceipt(id)`;
    - return `{version:"2.0.0", id, chainId, atomic:true, status: 100 while pending, 200 if `0x1`, 500 if reverted, receipts}`.
- **`background.ts` `handle()`: upgrade from the popup**
  - Add an internal method, `jayverse_upgradeSmartAccount`, that upgrades with an empty batch.
  - Only accept it from extension pages, not tabs (check that `_sender.tab` is absent, `:112`).
- **`background.ts` error reply (`:115`):** return `{message, code: e?.code ?? e?.cause?.code}`.
- **`background.ts` `eth_sendTransaction` (`:85-91`), optional:** check that `p.from` equals the unlocked account. That is the smallest safety fix.
- **`extension/src/popup.ts` `render()`, unlocked branch (`:72-83`):**
  - show "Smart account ✓ (0x63c0…)" or an **Upgrade to smart account** button that calls `chrome.runtime.sendMessage({method:"jayverse_upgradeSmartAccount"})`;
  - optionally add "Revert to plain wallet", which signs an authorization to `zeroAddress`.
- **`extension/src/content.ts:26`:** post events with `target:"jayverse-event"` so `chainChanged` reaches dapps (fact 12). The alternative is to branch on `d.event` in `inpage.ts:16`.
- **`extension/manifest.json`:** bump to 0.3.0 and fix the description (`:4-5`).
- **Build and verify:**
  - run `pnpm build:ext` and reload the extension;
  - add a small extension `tsconfig` or run `tsc --noEmit` over `extension/src`, since it isn't type-checked today;
  - run a Playwright end-to-end check, using the same harness as fact 15:
    1. Unlock a fresh throwaway key and select the `fork` network.
    2. Call `wallet_getCapabilities` and expect `ready`.
    3. Send `wallet_sendCalls` with `[jUSD.approve(exchange,max), CTF.setApprovalForAll(exchange,true)]` and expect status 200.
    4. Check `eth_getCode(U) == 0xef0100‖63c0…`, the allowance and `isApprovedForAll`.
    5. Call `wallet_getCapabilities` again and expect `supported`.
    6. Send a second `sendCalls`, which should go out with no `authorizationList`.
    7. Place a type-0 Verex order that fills and cancels.
- **Verex side:** none beyond P1's `wallet_sendCalls` path, as long as the web gates "smart account" on `wallet_getCapabilities` and not on the MetaMask rdns. Then the Jayverse wallet on 313370 gets the same one-click flow.

## Unknowns

- I haven't checked whether the devnet RPC gateway passes a type-4 `eth_sendRawTransaction`. It does refuse `wallet_*` and admin `anvil_*`.
- I haven't checked whether an empty `execute` batch succeeds on 0x63c0 for the upgrade-only path. If it doesn't, the fallback is a type-4 send to `0x0` with no data. The authorization applies either way, even if the call reverts.
- On the fork, the authorization is signed with chainId 11155111, so it is replayable on real Sepolia. Use throwaway keys only.
- Today the extension auto-approves everything. jay hasn't said whether the 7702 upgrade should get a confirmation popup.
- The extension has never sent a type-4 transaction itself. Rabbit's run (fact 9) went through a Node script, not the extension, so gas estimation with `authorizationList` through the background client is unconfirmed.