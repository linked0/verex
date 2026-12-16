// The budget of an agent order (agent-orders.ts) against a real Postgres: what
// the sum counts, and the lock that keeps two orders from using the same room.
//
// Skipped unless VEREX_TEST_DATABASE_URL points at a SCRATCH database, with the
// same guard and the same way to run as test/order-cancel.db.test.ts.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient, type Prisma } from "@prisma/client";
import { getAddress } from "viem";
import { SignatureType, type Address } from "@verex/sdk";

import { agentCommittedE6, reserveAgentBudget, type AgentBudgetKey } from "../src/agent-orders";

const DB_URL = process.env.VEREX_TEST_DATABASE_URL;
const EXCHANGE: Address = "0xFe71094654c29E2ff99bCD4240df5525F5d578Cd";
const OTHER_EXCHANGE: Address = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6";
const COUNTERPARTY: Address = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"; // anvil #5 (public test key)
const HOLD_MS = 300;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randomAddress = (): Address => getAddress(`0x${randomBytes(20).toString("hex")}`);
const newKey = (): AgentBudgetKey => ({ exchange: EXCHANGE, maker: randomAddress(), agent: randomAddress() });

describe("the agent budget (scratch Postgres)", { skip: DB_URL ? false : "set VEREX_TEST_DATABASE_URL to a scratch database" }, () => {
  let db: PrismaClient;
  const markets: { id: string; outcomeId: string }[] = [];

  before(async () => {
    const name = new URL(DB_URL!).pathname.replace(/^\//, "");
    if (!/test|scratch|race/i.test(name)) {
      throw new Error(`refusing to run: database "${name}" does not look like a scratch database`);
    }
    if (process.env.DATABASE_URL && new URL(process.env.DATABASE_URL).pathname.replace(/^\//, "") === name) {
      throw new Error(`refusing to run: VEREX_TEST_DATABASE_URL names DATABASE_URL's database`);
    }
    db = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    for (let i = 0; i < 2; i++) {
      const tag = randomBytes(6).toString("hex");
      const yes = `1${parseInt(tag, 16)}`;
      const no = `2${parseInt(tag, 16)}`;
      const market = await db.market.create({
        data: {
          slug: `agent-budget-${tag}`,
          title: "agent budget test",
          category: "Tech & Science",
          questionId: `0xq${tag}`,
          conditionId: `0xc${tag}`,
          yesTokenId: yes,
          noTokenId: no,
          outcomes: {
            create: [
              { label: "Yes", price: 0.5, tokenId: yes, sortOrder: 0 },
              { label: "No", price: 0.5, tokenId: no, sortOrder: 1 },
            ],
          },
        },
        include: { outcomes: true },
      });
      markets.push({ id: market.id, outcomeId: market.outcomes[0]!.id });
    }
  });

  after(async () => {
    if (!db) return;
    await db.market.deleteMany({ where: { id: { in: markets.map((m) => m.id) } } }); // cascades
    await db.$disconnect();
  });

  function addOrder(
    tx: Prisma.TransactionClient,
    key: AgentBudgetKey,
    over: Partial<Prisma.OrderUncheckedCreateInput> = {},
    market = markets[0]!,
  ) {
    return tx.order.create({
      data: {
        marketId: market.id,
        outcomeId: market.outcomeId,
        maker: key.maker,
        owner: key.maker,
        signer: key.agent,
        signatureType: SignatureType.AGENT,
        exchange: key.exchange,
        side: "BUY",
        price: "0.5",
        size: "10",
        ...over,
      },
    });
  }

  function addTrade(key: AgentBudgetKey, over: Partial<Prisma.TradeUncheckedCreateInput>) {
    return db.trade.create({
      data: {
        marketId: markets[0]!.id,
        outcomeId: markets[0]!.outcomeId,
        user: key.maker,
        side: "BUY",
        tokenAmount: "10",
        jusdAmount: "4",
        price: "0.4",
        settlement: "PENDING",
        ...over,
      },
    });
  }

  test("nothing committed is zero", async () => {
    assert.equal(await agentCommittedE6(db, newKey()), 0n);
  });

  test("open orders count what is left of them, at their own price, rounded up", async () => {
    const key = newKey();
    await addOrder(db, key); // 10 x 0.5 = 5
    await addOrder(db, key, { status: "PARTIALLY_FILLED", size: "10", sizeFilled: "4", price: "0.25" }); // 6 x 0.25 = 1.5
    await addOrder(db, key, {}, markets[1]!); // another market, 5
    assert.equal(await agentCommittedE6(db, key), 11_500_000n);
    await addOrder(db, key, { size: "0.000001", price: "0.33" }); // a third of a unit
    assert.equal(await agentCommittedE6(db, key), 11_500_001n);
  });

  test("closed orders, and orders that are not this agent's for this maker here, don't count", async () => {
    const key = newKey();
    await addOrder(db, key, { status: "CANCELLED" });
    await addOrder(db, key, { status: "FILLED", sizeFilled: "10" });
    await addOrder(db, key, { signer: randomAddress() });
    await addOrder(db, key, { maker: randomAddress() });
    await addOrder(db, key, { exchange: OTHER_EXCHANGE });
    await addOrder(db, key, { exchange: null });
    // The owner's own order, signed by the owner.
    await addOrder(db, key, { signatureType: SignatureType.EOA, signer: key.maker });
    // Another order type never spends the cap, whoever signed it.
    await addOrder(db, key, { signatureType: SignatureType.POLY_GNOSIS_SAFE });
    assert.equal(await agentCommittedE6(db, key), 0n);
  });

  test("a matched buy counts until it settles, at the price it filled at, on either side of the match", async () => {
    const key = newKey();
    const taker = await addOrder(db, key, { status: "FILLED", sizeFilled: "10" });
    const resting = await addOrder(db, key, { status: "FILLED", sizeFilled: "10" });
    const other = await addOrder(db, { ...key, maker: COUNTERPARTY }, { signatureType: 0, signer: COUNTERPARTY, side: "SELL", status: "FILLED", sizeFilled: "10" });
    const link = { takerOrderId: taker.id, makerOrderId: other.id };
    const asTaker = await addTrade(key, link); // 4
    await addTrade(key, { ...link, user: COUNTERPARTY, side: "SELL" }); // the counterparty's row of the same fill
    const asMaker = await addTrade(key, { takerOrderId: other.id, makerOrderId: resting.id, jusdAmount: "2.5" });
    assert.equal(await agentCommittedE6(db, key), 6_500_000n);

    await db.trade.update({ where: { id: asTaker.id }, data: { settlement: "CONFIRMED" } });
    assert.equal(await agentCommittedE6(db, key), 2_500_000n);
    await db.trade.update({ where: { id: asMaker.id }, data: { settlement: "FAILED" } });
    assert.equal(await agentCommittedE6(db, key), 0n);
  });

  test("cancelling the rest of an order doesn't release the part that is matched", async () => {
    const key = newKey();
    const o = await addOrder(db, key, { status: "CANCELLED", sizeFilled: "8" });
    await addTrade(key, { takerOrderId: o.id, jusdAmount: "4" });
    assert.equal(await agentCommittedE6(db, key), 4_000_000n);
  });

  test("the owner's own unsettled buys are not the agent's", async () => {
    const key = newKey();
    const own = await addOrder(db, key, { signatureType: SignatureType.EOA, signer: key.maker, status: "FILLED", sizeFilled: "10" });
    await addTrade(key, { takerOrderId: own.id });
    assert.equal(await agentCommittedE6(db, key), 0n);
  });

  /// placeOrder's shape: reserve, then write the row, in one transaction. Holds
  /// the transaction open for a moment so that the other one starts inside it.
  const place = (key: AgentBudgetKey, market: (typeof markets)[number], capE6: bigint) =>
    db.$transaction(async (tx) => {
      await reserveAgentBudget(tx, key, 5_000_000n, async () => capE6);
      await sleep(HOLD_MS);
      return addOrder(tx, key, {}, market);
    });

  test("two orders at once in different markets can't both use the last of the cap", async () => {
    const key = newKey();
    const results = await Promise.allSettled([place(key, markets[0]!, 8_000_000n), place(key, markets[1]!, 8_000_000n)]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.equal(refused.reason.statusCode, 400, String(refused.reason));
    assert.equal(await agentCommittedE6(db, key), 5_000_000n);
  });

  test("two orders that both fit both pass, and another agent doesn't wait", async () => {
    const key = newKey();
    const t0 = Date.now();
    await Promise.all([place(key, markets[0]!, 10_000_000n), place(key, markets[1]!, 10_000_000n)]);
    assert.ok(Date.now() - t0 >= 2 * HOLD_MS, "the same agent's orders take turns");
    assert.equal(await agentCommittedE6(db, key), 10_000_000n);

    const t1 = Date.now();
    await Promise.all([place(newKey(), markets[0]!, 5_000_000n), place(newKey(), markets[1]!, 5_000_000n)]);
    assert.ok(Date.now() - t1 < 2 * HOLD_MS, "different agents don't");
  });
});
