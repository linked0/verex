// The budget of an agent order (agent-orders.ts): what the owner still allows
// must cover the new order next to everything the agent already has committed.
// Offline: a fake transaction and fake chain reads. The SQL itself runs in
// test/agent-orders.db.test.ts.
// Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BaseError, ContractFunctionRevertedError, getAddress } from "viem";
import { CTFExchangeAbi, type Address, type AgentLimit } from "@verex/sdk";

import { readAgentLimit, requireAgentBudget, reserveAgentBudget, supportsAgentOrders } from "../src/agent-orders";

const addr = (n: number) => getAddress(`0x${n.toString(16).padStart(40, "0")}`);
const KEY = { exchange: addr(0xb2), maker: addr(0xa11ce), agent: addr(0xb0b) };
const LIMIT: AgentLimit = { remaining: 50_000_000n, expiry: 1_900_000_000n };

const is400 = (message: RegExp) => (e: any) => {
  assert.equal(e.statusCode, 400, `status (message: ${e.message})`);
  assert.match(e.message, message);
  return true;
};

/// What the chain answers for an exchange without `agentLimits`.
const reverted = () =>
  new BaseError("The contract function reverted.", {
    cause: new ContractFunctionRevertedError({ abi: CTFExchangeAbi, functionName: "agentLimits" }),
  });

test("the cap covers the order exactly, and not one unit more", () => {
  requireAgentBudget({ remainingE6: 10_000_000n, committedE6: 0n, orderE6: 10_000_000n });
  assert.throws(
    () => requireAgentBudget({ remainingE6: 10_000_000n, committedE6: 0n, orderE6: 10_000_001n }),
    is400(/over what the owner still allows/),
  );
});

test("what the agent already has committed counts", () => {
  requireAgentBudget({ remainingE6: 10_000_000n, committedE6: 6_000_000n, orderE6: 4_000_000n });
  assert.throws(
    () => requireAgentBudget({ remainingE6: 10_000_000n, committedE6: 6_000_001n, orderE6: 4_000_000n }),
    is400(/needs 4 jUSD.*10 left on the exchange, 6\.000001 of it in open orders and unsettled buys/),
  );
});

/// Records the order of the calls; the sum query answers `committed`.
function fakeTx(committed: string, log: string[]) {
  return {
    $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
      log.push(`lock ${sql.join("?")} ${values.join()}`);
      return 1;
    },
    $queryRaw: async () => {
      log.push("sum");
      return [{ e6: committed }];
    },
  } as any;
}

test("the check locks first, then sums, then reads the chain", async () => {
  // The chain last: a buy that settles in between is counted twice, never missed.
  const log: string[] = [];
  await reserveAgentBudget(fakeTx("6000000", log), KEY, 4_000_000n, async () => {
    log.push("chain");
    return 10_000_000n;
  });
  assert.equal(log.length, 3);
  assert.match(log[0]!, /pg_advisory_xact_lock/);
  assert.deepEqual(log.slice(1), ["sum", "chain"]);
});

test("the lock is one per exchange, maker and agent, whatever the spelling", async () => {
  const name = async (key: typeof KEY) => {
    const log: string[] = [];
    await reserveAgentBudget(fakeTx("0", log), key, 1n, async () => 1n);
    return log[0]!;
  };
  const base = await name(KEY);
  const lower = (a: Address) => a.toLowerCase() as Address;
  assert.equal(await name({ exchange: lower(KEY.exchange), maker: lower(KEY.maker), agent: lower(KEY.agent) }), base);
  for (const other of [{ exchange: addr(1) }, { maker: addr(1) }, { agent: addr(1) }]) {
    assert.notEqual(await name({ ...KEY, ...other }), base);
  }
});

test("over the cap → 400, and an RPC failure is not a 400", async () => {
  await assert.rejects(
    reserveAgentBudget(fakeTx("6000001", []), KEY, 4_000_000n, async () => 10_000_000n),
    is400(/over what the owner still allows/),
  );
  await assert.rejects(
    reserveAgentBudget(fakeTx("0", []), KEY, 1n, async () => {
      throw new Error("HTTP request failed");
    }),
    (e: any) => e.statusCode === undefined,
  );
});

test("readAgentLimit: a revert means no agent orders, an RPC failure propagates", async () => {
  assert.deepEqual(await readAgentLimit({ agentLimits: async () => LIMIT }, KEY.maker, KEY.agent), LIMIT);
  const reverts = {
    agentLimits: async () => {
      throw reverted();
    },
  };
  assert.equal(await readAgentLimit(reverts, KEY.maker, KEY.agent), null);
  const down = {
    agentLimits: async () => {
      throw new Error("HTTP request failed");
    },
  };
  await assert.rejects(readAgentLimit(down, KEY.maker, KEY.agent), /HTTP request failed/);
});

test("supportsAgentOrders: asks an exchange once, and asks again after an RPC failure", async () => {
  const exchange = (address: Address, answer: () => AgentLimit) => {
    const x = { address, calls: 0, agentLimits: async () => (x.calls++, answer()) };
    return x;
  };
  const yes = exchange(addr(0x51), () => ({ remaining: 0n, expiry: 0n }));
  assert.equal(await supportsAgentOrders(yes), true);
  assert.equal(await supportsAgentOrders(yes), true);
  assert.equal(yes.calls, 1);

  const no = exchange(addr(0x52), () => {
    throw reverted();
  });
  assert.equal(await supportsAgentOrders(no), false);
  assert.equal(await supportsAgentOrders(no), false);
  assert.equal(no.calls, 1);

  let down = true;
  const flaky = exchange(addr(0x53), () => {
    if (down) throw new Error("HTTP request failed");
    return { remaining: 0n, expiry: 0n };
  });
  assert.equal(await supportsAgentOrders(flaky), false);
  down = false;
  assert.equal(await supportsAgentOrders(flaky), true);
});
