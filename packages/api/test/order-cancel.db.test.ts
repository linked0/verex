// Cancel vs fill, against a real Postgres: the row lock in `cancelIfOpen`.
//
// Skipped unless VEREX_TEST_DATABASE_URL points at a SCRATCH database (its name
// must contain "test", "scratch" or "race"). It seeds its own market and
// deletes it afterwards. Never point it at the working book. To run:
//   DATABASE_URL=<scratch> pnpm --filter @verex/api exec prisma db push --skip-generate
//   VEREX_TEST_DATABASE_URL=<scratch> pnpm --filter @verex/api test
//
// A stand-in "matcher" transaction takes the same row lock placeOrder takes
// (`SELECT … FOR UPDATE`), writes a fill and holds the lock for a moment; the
// cancel starts while it is held. The writes copy book.ts (placeOrder's maker
// update and trades, onFailed's sizeFilled give-back) without importing it,
// which would pull in the chain and the worker. onFailed's status write is the
// real one, `reopenOrCancelMaker`, which book.ts imports from order-cancel.ts.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient, type Prisma } from "@prisma/client";

import { cancelIfOpen, CancelRefusedError, reopenOrCancelMaker } from "../src/order-cancel";

const DB_URL = process.env.VEREX_TEST_DATABASE_URL;
const HOLD_MS = 400;
const MAKER = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"; // anvil #5 (public test key)
const TAKER = "0x976EA74026E726554dB657fA54763abd0C3a0aa9"; // anvil #6

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe(
  "cancelIfOpen under the row lock (scratch Postgres)",
  { skip: DB_URL ? false : "set VEREX_TEST_DATABASE_URL to a scratch database" },
  () => {
    let db: PrismaClient;
    let marketId: string;
    let outcomeId: string;

    before(async () => {
      // Guard: a scratch database only, never the one the API runs on.
      const name = new URL(DB_URL!).pathname.replace(/^\//, "");
      if (!/test|scratch|race/i.test(name)) {
        throw new Error(`refusing to run: database "${name}" does not look like a scratch database`);
      }
      if (process.env.DATABASE_URL && new URL(process.env.DATABASE_URL).pathname.replace(/^\//, "") === name) {
        throw new Error(`refusing to run: VEREX_TEST_DATABASE_URL names DATABASE_URL's database`);
      }
      db = new PrismaClient({ datasources: { db: { url: DB_URL } } });
      const tag = randomBytes(6).toString("hex");
      const market = await db.market.create({
        data: {
          slug: `cancel-race-${tag}`,
          title: "cancel race test",
          category: "Tech & Science",
          questionId: `0xq${tag}`,
          conditionId: `0xc${tag}`,
          yesTokenId: `1${parseInt(tag, 16)}`,
          noTokenId: `2${parseInt(tag, 16)}`,
          outcomes: {
            create: [
              { label: "Yes", price: 0.5, tokenId: `1${parseInt(tag, 16)}`, sortOrder: 0 },
              { label: "No", price: 0.5, tokenId: `2${parseInt(tag, 16)}`, sortOrder: 1 },
            ],
          },
        },
        include: { outcomes: true },
      });
      marketId = market.id;
      outcomeId = market.outcomes.find((o) => o.label === "Yes")!.id;
    });

    after(async () => {
      if (!db) return;
      if (marketId) await db.market.delete({ where: { id: marketId } }); // cascades to outcomes + orders
      await db.$disconnect();
    });

    /// A fresh resting SELL by MAKER (an external maker: no index).
    const newOrder = (o: { size?: number; sizeFilled?: number; status?: "OPEN" | "PARTIALLY_FILLED" | "FILLED" } = {}) =>
      db.order.create({
        data: {
          marketId,
          outcomeId,
          maker: MAKER,
          makerIndex: null,
          side: "SELL",
          price: 0.6,
          size: o.size ?? 10,
          sizeFilled: o.sizeFilled ?? 0,
          status: o.status ?? "OPEN",
        },
      });

    const read = (id: string) => db.order.findUniqueOrThrow({ where: { id } });

    /// The maker-side trade placeOrder writes for a fill, settlement PENDING
    /// until SETTLE_MATCH confirms it.
    const fillTrade = (
      makerOrderId: string,
      tokens: number,
      settlement: "PENDING" | "CONFIRMED" = "PENDING",
      client: Prisma.TransactionClient = db,
    ) =>
      client.trade.create({
        data: {
          marketId,
          outcomeId,
          user: MAKER,
          side: "SELL",
          jusdAmount: tokens * 0.6,
          tokenAmount: tokens,
          price: 0.6,
          settlement,
          makerOrderId,
        },
      });

    /// SETTLE_MATCH onFailed's compensation for one fill of `tokens` (book.ts):
    /// trades FAILED, sizeFilled given back, then its status write.
    const settlementFails = (makerOrderId: string, tokens: number) =>
      db.$transaction([
        db.trade.updateMany({ where: { makerOrderId, settlement: "PENDING" }, data: { settlement: "FAILED" } }),
        db.order.update({ where: { id: makerOrderId }, data: { sizeFilled: { decrement: tokens } } }),
        ...reopenOrCancelMaker(db, makerOrderId),
      ]);

    /// Take the order's row lock the way placeOrder does, run `write`, hold
    /// the lock for HOLD_MS, commit. `locked` resolves once the lock is held.
    function holdRowLock(id: string, write: (tx: Prisma.TransactionClient) => Promise<unknown>) {
      let signal!: () => void;
      const locked = new Promise<void>((r) => (signal = r));
      const done = db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`;
          signal();
          await write(tx);
          await sleep(HOLD_MS);
        },
        { timeout: 10_000 },
      );
      return { locked, done };
    }

    /// placeOrder's maker lock query (book.ts), for a BUY taker crossing SELLs.
    const matcherLock = (tx: Prisma.TransactionClient) =>
      tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Order"
        WHERE "outcomeId" = ${outcomeId}
          AND side = ${"SELL"}::"OrderSide"
          AND status IN ('OPEN', 'PARTIALLY_FILLED')
          AND maker <> ${TAKER}
        FOR UPDATE
      `;

    test("(a) a fill that wins the race: 409 FILLED, and the row stays FILLED", async () => {
      const o = await newOrder();
      const matcher = holdRowLock(o.id, (tx) =>
        tx.order.update({ where: { id: o.id }, data: { sizeFilled: 10, status: "FILLED" } }),
      );
      await matcher.locked;
      const t0 = Date.now();
      await assert.rejects(cancelIfOpen(db, o.id), (e: unknown) => {
        assert.ok(e instanceof CancelRefusedError);
        assert.equal(e.statusCode, 409);
        assert.deepEqual(e.outcome, {
          orderId: o.id,
          status: "FILLED",
          size: 10,
          sizeFilled: 10,
          cancelledSize: 0,
          settlementPending: false, // the stand-in fill wrote no trades
        });
        return true;
      });
      assert.ok(Date.now() - t0 >= HOLD_MS - 100, "the cancel waited for the matcher's row lock");
      await matcher.done;
      const row = await read(o.id);
      assert.equal(row.status, "FILLED");
      assert.equal(Number(row.sizeFilled), 10);
    });

    test("(b) a partial fill that wins the race: CANCELLED, reporting 4 filled and 6 cancelled", async () => {
      const o = await newOrder();
      const matcher = holdRowLock(o.id, (tx) =>
        tx.order.update({ where: { id: o.id }, data: { sizeFilled: 4, status: "PARTIALLY_FILLED" } }),
      );
      await matcher.locked;
      const t0 = Date.now();
      const res = await cancelIfOpen(db, o.id);
      assert.ok(Date.now() - t0 >= HOLD_MS - 100, "the cancel waited for the matcher's row lock");
      assert.deepEqual(res, { orderId: o.id, status: "CANCELLED", size: 10, sizeFilled: 4, cancelledSize: 6 });
      await matcher.done;
      const row = await read(o.id);
      assert.equal(row.status, "CANCELLED");
      assert.equal(Number(row.sizeFilled), 4);
    });

    test("(c) a cancelled order can't fill: the matcher's lock query skips it", async () => {
      const o = await newOrder();
      // Control: while OPEN, the matcher would lock it.
      const whileOpen = await db.$transaction((tx) => matcherLock(tx));
      assert.ok(whileOpen.some((r) => r.id === o.id));

      const res = await cancelIfOpen(db, o.id);
      assert.equal(res.status, "CANCELLED");
      const afterCancel = await db.$transaction((tx) => matcherLock(tx));
      assert.ok(!afterCancel.some((r) => r.id === o.id));
    });

    test("(c') concurrent: a matcher waiting on the cancel's lock re-checks status and skips the row", async () => {
      const o = await newOrder();
      // Stand-in for the cancel's transaction, held open so the matcher waits.
      const cancel = holdRowLock(o.id, (tx) =>
        tx.order.update({ where: { id: o.id }, data: { status: "CANCELLED" } }),
      );
      await cancel.locked;
      const t0 = Date.now();
      const rows = await db.$transaction((tx) => matcherLock(tx), { timeout: 10_000 });
      assert.ok(Date.now() - t0 >= HOLD_MS - 100, "the matcher waited for the row lock");
      assert.ok(!rows.some((r) => r.id === o.id));
      await cancel.done;
      assert.equal((await read(o.id)).status, "CANCELLED");
    });

    test("(d) a settlement failure after the cancel gives the tokens back but does not reopen it", async () => {
      const o = await newOrder({ sizeFilled: 4, status: "PARTIALLY_FILLED" });
      const res = await cancelIfOpen(db, o.id);
      assert.deepEqual(res, { orderId: o.id, status: "CANCELLED", size: 10, sizeFilled: 4, cancelledSize: 6 });
      // onFailed's compensation (book.ts SETTLE_MATCH), for the 4 matched.
      await settlementFails(o.id, 4);
      const row = await read(o.id);
      assert.equal(row.status, "CANCELLED");
      assert.equal(Number(row.sizeFilled), 0);
    });

    test("(f) a cancel refused by a still-settling fill applies if that settlement fails", async () => {
      // The fill wins the race, and its settlement is still PENDING.
      const o = await newOrder();
      const matcher = holdRowLock(o.id, async (tx) => {
        await tx.order.update({ where: { id: o.id }, data: { sizeFilled: 10, status: "FILLED" } });
        await fillTrade(o.id, 10, "PENDING", tx);
      });
      await matcher.locked;
      await assert.rejects(cancelIfOpen(db, o.id), (e: unknown) => {
        assert.ok(e instanceof CancelRefusedError);
        assert.equal(e.statusCode, 409);
        assert.deepEqual(e.outcome, {
          orderId: o.id,
          status: "FILLED",
          size: 10,
          sizeFilled: 10,
          cancelledSize: 0,
          settlementPending: true,
        });
        return true;
      });
      await matcher.done;
      const refused = await read(o.id);
      assert.equal(refused.status, "FILLED", "the refusal leaves the fill as it is");
      assert.ok(refused.cancelRequestedAt, "but records the cancel");

      // matchOrders reverts (e.g. the maker revoked its allowance): onFailed.
      await settlementFails(o.id, 10);
      const row = await read(o.id);
      assert.equal(row.status, "CANCELLED");
      assert.equal(Number(row.sizeFilled), 0);
      const relocked = await db.$transaction((tx) => matcherLock(tx));
      assert.ok(!relocked.some((r) => r.id === o.id), "the matcher can't fill it again");
    });

    test("(f') control: with no cancel, the same settlement failure reopens the order", async () => {
      const o = await newOrder({ sizeFilled: 10, status: "FILLED" });
      await fillTrade(o.id, 10);
      await settlementFails(o.id, 10);
      const row = await read(o.id);
      assert.equal(row.status, "PARTIALLY_FILLED");
      assert.equal(Number(row.sizeFilled), 0);
      const relocked = await db.$transaction((tx) => matcherLock(tx));
      assert.ok(relocked.some((r) => r.id === o.id));
    });

    test("(f'') a recorded cancel that outlives a successful settlement changes nothing", async () => {
      const o = await newOrder({ sizeFilled: 10, status: "FILLED" });
      const t = await fillTrade(o.id, 10);
      await assert.rejects(cancelIfOpen(db, o.id), CancelRefusedError);
      const recorded = await read(o.id);
      assert.ok(recorded.cancelRequestedAt);
      // A replay doesn't write again.
      await assert.rejects(cancelIfOpen(db, o.id), (e: unknown) => {
        assert.ok(e instanceof CancelRefusedError);
        assert.equal(e.outcome.settlementPending, true);
        return true;
      });
      assert.equal((await read(o.id)).updatedAt.getTime(), recorded.updatedAt.getTime());
      // SETTLE_MATCH confirms: the order stays FILLED.
      await db.trade.update({ where: { id: t.id }, data: { settlement: "CONFIRMED" } });
      assert.equal((await read(o.id)).status, "FILLED");
    });

    test("(g) a FILLED order whose fill already settled: 409 with settlementPending false, nothing written", async () => {
      const o = await newOrder({ sizeFilled: 10, status: "FILLED" });
      await fillTrade(o.id, 10, "CONFIRMED");
      await assert.rejects(cancelIfOpen(db, o.id), (e: unknown) => {
        assert.ok(e instanceof CancelRefusedError);
        assert.equal(e.outcome.status, "FILLED");
        assert.equal(e.outcome.settlementPending, false);
        return true;
      });
      const row = await read(o.id);
      assert.equal(row.cancelRequestedAt, null);
      assert.equal(row.updatedAt.getTime(), o.updatedAt.getTime());
    });

    test("a replayed cancel: 409 CANCELLED, and the row is not written again", async () => {
      const o = await newOrder();
      await cancelIfOpen(db, o.id);
      const first = await read(o.id);
      await assert.rejects(cancelIfOpen(db, o.id), (e: unknown) => {
        assert.ok(e instanceof CancelRefusedError);
        assert.equal(e.outcome.status, "CANCELLED");
        assert.equal(e.outcome.cancelledSize, 0);
        return true;
      });
      const second = await read(o.id);
      assert.equal(second.updatedAt.getTime(), first.updatedAt.getTime());
    });

    test("a successful cancel moves updatedAt (Prisma update, not raw SQL)", async () => {
      const o = await newOrder();
      await sleep(5);
      await cancelIfOpen(db, o.id);
      assert.ok((await read(o.id)).updatedAt.getTime() > o.updatedAt.getTime());
    });

    test("(e) an unknown id: 404", async () => {
      await assert.rejects(cancelIfOpen(db, "cm-no-such-order"), (e: unknown) => {
        assert.equal((e as { statusCode?: number }).statusCode, 404);
        return true;
      });
    });
  },
);
