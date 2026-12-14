// P3 (dec-02-smart-wallets-spec.md §9): the relayer on the Jayverse devnet
// (313370). chain.ts's node gate (relayerNodeRefusal) for every combination,
// and the live relayerAddress() of a process configured for the devnet: off
// unless VEREX_RELAYER_ON_DEVNET=1, and the T17 operator check and the key
// format check still hold there. Fresh throwaway keys only; no database, no
// RPC (nothing here reads the chain). Run: `pnpm --filter @verex/api test`.
//
// This file sets VEREX_CHAIN_ID / VEREX_RPC_URL before it loads chain.ts
// (lazily, inside the tests), whose IS_* constants are read at load. node
// --test runs each file in its own process, so no other test file sees them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { english, generateMnemonic, generatePrivateKey, privateKeyToAccount } from "viem/accounts";

process.env.VEREX_CHAIN_ID = "313370";
process.env.VEREX_RPC_URL = "https://devnet.jaylabs.xyz/rpc";
delete process.env.VEREX_OPERATOR_KEY;
delete process.env.VEREX_RELAYER_KEY;
delete process.env.VEREX_RELAYER_ON_DEVNET;
process.env.VEREX_DEMO_MNEMONIC = generateMnemonic(english);

const load = async () => ({ chain: await import("../src/chain"), send: await import("../src/relayer/send") });

test("relayerNodeRefusal: loopback always; the devnet only with VEREX_RELAYER_ON_DEVNET=1; any other remote chain never", async () => {
  const { relayerNodeRefusal } = (await load()).chain;
  assert.equal(relayerNodeRefusal({ local: true, devnet: false }, {}), null);
  assert.equal(relayerNodeRefusal({ local: true, devnet: true }, {}), null, "a loopback devnet fork needs no opt-in");
  assert.match(relayerNodeRefusal({ local: false, devnet: true }, {}) ?? "", /Jayverse devnet \(313370\) and VEREX_RELAYER_ON_DEVNET is not 1/);
  assert.equal(relayerNodeRefusal({ local: false, devnet: true }, { VEREX_RELAYER_ON_DEVNET: "1" }), null);
  assert.equal(relayerNodeRefusal({ local: false, devnet: true }, { VEREX_RELAYER_ON_DEVNET: " 1\n" }), null, "Secret Manager newline");
  for (const v of ["0", "true", "yes", "", "11"]) {
    assert.notEqual(relayerNodeRefusal({ local: false, devnet: true }, { VEREX_RELAYER_ON_DEVNET: v }), null, `"${v}" is not an opt-in`);
  }
  // Real Sepolia, mainnet, anything remote that isn't the devnet: the opt-in doesn't apply.
  assert.match(
    relayerNodeRefusal({ local: false, devnet: false }, { VEREX_RELAYER_ON_DEVNET: "1" }) ?? "",
    /not a loopback node .* not the Jayverse devnet/,
  );
});

test("SMART_ACCOUNT_CHAIN_IDS: the Sepolia fork and the Jayverse devnet, nothing else", async () => {
  const { chain } = await load();
  assert.deepEqual([...chain.SMART_ACCOUNT_CHAIN_IDS].sort(), [11155111, 313370]);
  assert.equal(chain.SMART_ACCOUNT_CHAIN_IDS.has(31337), false);
  assert.equal(chain.SMART_ACCOUNT_CHAIN_IDS.has(1), false);
});

test("localWalletAllowed (/config, D11): loopback and the devnet, with a chain; never another remote chain", async () => {
  const { localWalletAllowed } = (await load()).chain;
  assert.equal(localWalletAllowed(313370), true, "this process is configured for the devnet");
  assert.equal(localWalletAllowed(313370, { local: false, devnet: true }), true);
  assert.equal(localWalletAllowed(11155111, { local: true, devnet: false }), true, "the local fork");
  assert.equal(localWalletAllowed(31337, { local: true, devnet: false }), true);
  assert.equal(localWalletAllowed(11155111, { local: false, devnet: false }), false, "real Sepolia (staging)");
  assert.equal(localWalletAllowed(0, { local: true, devnet: false }), false, "browse-only: no chain");
  assert.equal(localWalletAllowed(0), false);
});

test("a devnet process: IS_LOCAL_NODE false, IS_JAYVERSE_DEVNET true", async () => {
  const { chain } = await load();
  assert.equal(chain.IS_LOCAL_NODE, false);
  assert.equal(chain.IS_JAYVERSE_DEVNET, true);
});

test("devnet relayer: off without the opt-in, on with it; T17 and the key format still refuse", async () => {
  const { chain, send } = await load();
  const { relayerDisabledReason } = send;
  const key = generatePrivateKey();
  const other = generatePrivateKey();
  try {
    process.env.VEREX_RELAYER_KEY = key;
    // No opt-in: off, and the reason names the switch (never the key).
    assert.equal(chain.relayerAddress(), null);
    const off = relayerDisabledReason() ?? "";
    assert.match(off, /VEREX_RELAYER_ON_DEVNET is not 1/);
    assert.equal(off.includes(key.slice(2)), false);

    process.env.VEREX_RELAYER_ON_DEVNET = "1";
    assert.equal(chain.relayerAddress(), privateKeyToAccount(key).address);
    assert.equal(relayerDisabledReason(), null);

    // T17: the operator's key is refused on the devnet too.
    process.env.VEREX_OPERATOR_KEY = key;
    assert.equal(chain.relayerAddress(), null);
    assert.match(relayerDisabledReason() ?? "", /is the operator's key/);
    process.env.VEREX_RELAYER_KEY = other;
    assert.equal(chain.relayerAddress(), privateKeyToAccount(other).address);

    // A malformed key, or none, stays off.
    process.env.VEREX_RELAYER_KEY = "0x1234";
    assert.equal(chain.relayerAddress(), null);
    assert.match(relayerDisabledReason() ?? "", /not 0x followed by 64 hex characters/);
    delete process.env.VEREX_RELAYER_KEY;
    assert.match(relayerDisabledReason() ?? "", /VEREX_RELAYER_KEY is unset/);

    // The switch is read on every call: turning it off turns the relayer off.
    process.env.VEREX_RELAYER_KEY = other;
    process.env.VEREX_RELAYER_ON_DEVNET = "0";
    assert.equal(chain.relayerAddress(), null);
  } finally {
    delete process.env.VEREX_OPERATOR_KEY;
    delete process.env.VEREX_RELAYER_KEY;
    delete process.env.VEREX_RELAYER_ON_DEVNET;
  }
});
