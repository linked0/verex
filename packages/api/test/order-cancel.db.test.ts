// Cancel vs fill, against a real Postgres: the row lock in `cancelIfOpen`.
//
// Skipped unless VEREX_TEST_DATABASE_URL points at a SCRATCH database (its name
// must contain "test", "scratch" or "race"). It seeds its own market and
// deletes it afterwards. Never point it at the working book. To run:
//   DATABASE_URL=<scratch> pnpm --filter @verex/api exec prisma db push --skip-generate
//   VEREX_TEST_DATABASE_URL=<scratch> pnpm --filter @verex/api test
//
// A stand-in "matcher" transaction takes the same locks placeOrder takes (the
// Market row, then `SELECT … FOR UPDATE` on the makers it can cross, with the
// owner and exchange filters), writes a fill and holds the lock for a moment;
// the cancel starts while it is held. The writes copy book.ts without
// importing it, which would pull in the chain and the worker:
//   - `matcherLock`  = placeOrder's lock query (book.ts, Market lock first);
//   - `giveBack`     = SETTLE_MATCH's giveBackFill: Market lock, the trades'
//                      PENDING → FAILED flip as the guard, both Order rows
//                      locked, the decrements, the maker's status write, the
//                      taker's (with the crossing check), the volume rollback.
// The status writes and the crossing query are the real ones book.ts uses:
// `reopenOrCancelMaker` / `cancelForFault` (order-cancel.ts) and
// `takerStatusAfterGiveBack` / `remainderCrossesBook` (settle-fault.ts).
// If book.ts's lock query or giveBackFill changes, change these copies too.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PrismaClient, type Prisma } from "@prisma/client";
import { addressKey } from "@verex/sdk";

import { cancelForFault, cancelIfOpen, CancelRefusedError, reopenOrCancelMaker } from "../src/order-cancel";
import { REMAINDER_CROSSES_REASON, remainderCrossesBook, takerStatusAfterGiveBack } from "../src/settle-fault";

const DB_URL = process.env.VEREX_TEST_DATABASE_URL;
const HOLD_MS = 400;
const MAKER = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"; // anvil #5 (public test key)
const TAKER = "0x976EA74026E726554dB657fA54763abd0C3a0aa9"; // anvil #6
const THIRD = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955"; // anvil #7, another maker
const SAFE_OF_TAKER = "0x5afe00000000000000000000000000000000a11c"; // a maker owned by TAKER
// Exchange A (legacy; a null Order.exchange is A's) and a stand-in B.
const EXCHANGE_A = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6";
const EXCHANGE_B = "0xADdFC5A8e081398bC233f26A6616fa98B21F3F38";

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
          volume: 1000, // give-backs roll it back; keep it positive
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

    /// A fresh resting order, by default a SELL at 0.60 by MAKER (an external
    /// maker: no index) with the smart-wallet columns as placeOrder writes them.
    const newOrder = (
      o: {
        side?: "BUY" | "SELL";
        maker?: string;
        owner?: string | null;
        price?: number;
        size?: number;
        sizeFilled?: number;
        status?: "OPEN" | "PARTIALLY_FILLED" | "FILLED";
        exchange?: string | null;
        /// A limit order's stored signature (any JSON stands in); null = IOC.
        signed?: boolean;
        /// Defaults to the shared Yes outcome; the give-back tests each use a
        /// fresh one, so earlier tests' resting orders can't cross them.
        outcome?: string;
      } = {},
    ) => {
      const maker = o.maker ?? MAKER;
      return db.order.create({
        data: {
          marketId,
          outcomeId: o.outcome ?? outcomeId,
          maker,
          makerIndex: null,
          side: o.side ?? "SELL",
          price: o.price ?? 0.6,
          size: o.size ?? 10,
          sizeFilled: o.sizeFilled ?? 0,
          status: o.status ?? "OPEN",
          signedOrder: o.signed === false ? undefined : { stand: "in" },
          signer: maker,
          owner: o.owner === undefined ? maker : o.owner,
          exchange: o.exchange === undefined ? EXCHANGE_A : o.exchange,
        },
      });
    };

    const read = (id: string) => db.order.findUniqueOrThrow({ where: { id } });

    /// The maker-side trade placeOrder writes for a fill, settlement PENDING
    /// until SETTLE_MATCH confirms it.
    const fillTrade = (
      makerOrderId: string,
      tokens: number,
      settlement: "PENDING" | "CONFIRMED" = "PENDING",
      client: Prisma.TransactionClient = db,
      extra: { takerOrderId?: string; outcome?: string } = {},
    ) =>
      client.trade.create({
        data: {
          marketId,
          outcomeId: extra.outcome ?? outcomeId,
          user: MAKER,
          side: "SELL",
          jusdAmount: tokens * 0.6,
          tokenAmount: tokens,
          price: 0.6,
          settlement,
          makerOrderId,
          takerOrderId: extra.takerOrderId,
        },
      });

    /// A fresh outcome of the test market, with an empty book.
    const freshOutcome = async () =>
      (
        await db.outcome.create({
          data: { marketId, label: `Yes-${randomBytes(3).toString("hex")}`, price: 0.5, tokenId: "0" },
        })
      ).id;

    /// book.ts giveBackFill, for one fill of `tokens` at 0.60 (see the file
    /// comment). Returns false when the guard finds nothing PENDING.
    const giveBack = (
      fill: { makerOrderId: string; takerOrderId?: string; tradeIds: string[]; tokens: number },
      opts: { makerFaultReason?: string; takerFinal: boolean },
    ) =>
      db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Market" WHERE id = ${marketId} FOR UPDATE`;
          const flipped = await tx.trade.updateMany({
            where: { id: { in: fill.tradeIds }, settlement: "PENDING" },
            data: { settlement: "FAILED" },
          });
          if (flipped.count === 0) return false;
          const takerId = fill.takerOrderId ?? fill.makerOrderId;
          await tx.$queryRaw`
            SELECT id FROM "Order" WHERE id IN (${fill.makerOrderId}, ${takerId}) FOR UPDATE
          `;
          await tx.order.update({ where: { id: fill.makerOrderId }, data: { sizeFilled: { decrement: fill.tokens } } });
          if (opts.makerFaultReason) {
            await cancelForFault(tx, fill.makerOrderId, opts.makerFaultReason);
          } else {
            const [reopen, cancelRequested] = reopenOrCancelMaker(tx, fill.makerOrderId);
            await reopen;
            await cancelRequested;
          }
          const taker = fill.takerOrderId
            ? await tx.order.findUnique({
                where: { id: fill.takerOrderId },
                select: { status: true, size: true, sizeFilled: true, signedOrder: true, cancelRequestedAt: true },
              })
            : null;
          if (taker) {
            const data: Prisma.OrderUpdateInput = { sizeFilled: { decrement: fill.tokens } };
            if (!opts.takerFinal) {
              const crossesBook = await remainderCrossesBook(tx, fill.takerOrderId!, EXCHANGE_A);
              const next = takerStatusAfterGiveBack({
                status: taker.status,
                size: taker.size,
                sizeFilled: Number((Number(taker.sizeFilled) - fill.tokens).toFixed(6)),
                hasSignedOrder: taker.signedOrder !== null,
                cancelRequested: taker.cancelRequestedAt !== null,
                crossesBook,
              });
              if (next && next.status !== taker.status) data.status = next.status;
              if (next?.cancelReason) data.cancelReason = next.cancelReason;
            }
            await tx.order.update({ where: { id: fill.takerOrderId! }, data });
          }
          await tx.market.update({ where: { id: marketId }, data: { volume: { decrement: fill.tokens * 0.6 } } });
          return true;
        },
        { timeout: 10_000 },
      );

    /// SETTLE_MATCH onFailed's compensation for the maker's PENDING fill of
    /// `tokens` (its trade ids stand in for the job payload's).
    const settlementFails = async (makerOrderId: string, tokens: number) => {
      const trades = await db.trade.findMany({ where: { makerOrderId, settlement: "PENDING" }, select: { id: true } });
      return giveBack({ makerOrderId, tradeIds: trades.map((t) => t.id), tokens }, { takerFinal: true });
    };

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

    /// placeOrder's locks (book.ts) for a BUY by TAKER on exchange A crossing
    /// SELLs: the Market row first, then every maker it could cross — not its
    /// own maker address, not its owner's other accounts, only A's orders.
    const matcherLock = async (tx: Prisma.TransactionClient, takerOwner: string = TAKER) => {
      await tx.$queryRaw`SELECT id FROM "Market" WHERE id = ${marketId} FOR UPDATE`;
      return tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Order"
        WHERE "outcomeId" = ${outcomeId}
          AND side = ${"SELL"}::"OrderSide"
          AND status IN ('OPEN', 'PARTIALLY_FILLED')
          AND lower("maker") <> ${addressKey(TAKER)}
          AND lower(COALESCE("owner", "maker")) <> ${addressKey(takerOwner)}
          AND lower(COALESCE("exchange", ${EXCHANGE_A})) = ${addressKey(EXCHANGE_A)}
        FOR UPDATE
      `;
    };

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
      await fillTrade(o.id, 4); // the 4 matched, still settling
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

    test("(h) the matcher's lock skips the taker's own accounts and the other exchange's orders", async () => {
      const own = await newOrder({ maker: SAFE_OF_TAKER, owner: TAKER }); // the taker's Safe
      const ownLegacy = await newOrder({ maker: TAKER.toLowerCase(), owner: null }); // pre-owner row of the taker
      const onB = await newOrder({ exchange: EXCHANGE_B }); // parked while A is active
      const nullExchange = await newOrder({ exchange: null }); // a row from before the column: A's
      const mixedCase = await newOrder({ exchange: EXCHANGE_A.toLowerCase() });
      const rows = await db.$transaction((tx) => matcherLock(tx));
      const ids = new Set(rows.map((r) => r.id));
      assert.ok(!ids.has(own.id), "self-match exclusion keys on the owner");
      assert.ok(!ids.has(ownLegacy.id), "and on the maker address, in any case");
      assert.ok(!ids.has(onB.id), "only the active exchange's orders cross");
      assert.ok(ids.has(nullExchange.id), "a null exchange is A's");
      assert.ok(ids.has(mixedCase.id), "exchange addresses compare case-insensitively");
      for (const o of [own, ownLegacy, onB, nullExchange, mixedCase]) await cancelIfOpen(db, o.id);
    });

    /// A maker-fault scenario on a fresh outcome: TAKER's limit BUY of 10 at
    /// `limit`, filled 4 against MAKER's SELL at 0.60 (whose settlement then
    /// fails because of MAKER), plus whatever else rests on that book.
    async function makerFaultScenario(limit = 0.65) {
      const outcome = await freshOutcome();
      const maker = await newOrder({ outcome, sizeFilled: 4, status: "PARTIALLY_FILLED" });
      const taker = await newOrder({
        outcome,
        side: "BUY",
        maker: TAKER,
        price: limit,
        sizeFilled: 4,
        status: "PARTIALLY_FILLED",
      });
      const trade = await fillTrade(maker.id, 4, "PENDING", db, { takerOrderId: taker.id, outcome });
      const fill = { makerOrderId: maker.id, takerOrderId: taker.id, tradeIds: [trade.id], tokens: 4 };
      return { outcome, maker, taker, trade, fill };
    }
    const FAULT = "settlement fault: maker cannot receive outcome tokens (onERC1155Received)";

    test("(i) maker-fault give-back: maker cancelled with its reason, the taker's remainder rests again", async () => {
      const s = await makerFaultScenario();
      // A SELL above the taker's limit, one on exchange B, and one by the
      // taker's own Safe: none of them crosses.
      await newOrder({ outcome: s.outcome, maker: THIRD, price: 0.7 });
      await newOrder({ outcome: s.outcome, maker: THIRD, price: 0.6, exchange: EXCHANGE_B });
      await newOrder({ outcome: s.outcome, maker: SAFE_OF_TAKER, owner: TAKER, price: 0.6 });
      const volume = Number((await db.market.findUniqueOrThrow({ where: { id: marketId } })).volume);

      assert.equal(await giveBack(s.fill, { makerFaultReason: FAULT, takerFinal: false }), true);
      const maker = await read(s.maker.id);
      assert.equal(maker.status, "CANCELLED");
      assert.equal(maker.cancelReason, FAULT);
      assert.equal(Number(maker.sizeFilled), 0);
      const taker = await read(s.taker.id);
      assert.equal(taker.status, "OPEN");
      assert.equal(Number(taker.sizeFilled), 0);
      assert.equal(taker.cancelReason, null);
      assert.equal((await db.trade.findUniqueOrThrow({ where: { id: s.trade.id } })).settlement, "FAILED");
      const after = Number((await db.market.findUniqueOrThrow({ where: { id: marketId } })).volume);
      assert.equal(Number((volume - after).toFixed(2)), 2.4, "volume rolled back by 4 × 0.60");
    });

    test("(j) the give-back guard: a second give-back of the same fill changes nothing", async () => {
      const s = await makerFaultScenario();
      assert.equal(await giveBack(s.fill, { makerFaultReason: FAULT, takerFinal: false }), true);
      const first = [await read(s.maker.id), await read(s.taker.id)];
      assert.equal(await giveBack(s.fill, { makerFaultReason: FAULT, takerFinal: false }), false);
      assert.equal(await giveBack(s.fill, { takerFinal: true }), false);
      const second = [await read(s.maker.id), await read(s.taker.id)];
      assert.deepEqual(
        second.map((o) => [o.status, Number(o.sizeFilled), o.updatedAt.getTime()]),
        first.map((o) => [o.status, Number(o.sizeFilled), o.updatedAt.getTime()]),
      );
    });

    test("(k) maker-fault give-back: a remainder that would cross the book is cancelled with a reason", async () => {
      const s = await makerFaultScenario(0.65);
      // A third maker's SELL at 0.62 sits inside the taker's 0.65 limit.
      const crossing = await newOrder({ outcome: s.outcome, maker: THIRD, price: 0.62 });
      assert.equal(await giveBack(s.fill, { makerFaultReason: FAULT, takerFinal: false }), true);
      const taker = await read(s.taker.id);
      assert.equal(taker.status, "CANCELLED");
      assert.equal(taker.cancelReason, REMAINDER_CROSSES_REASON);
      assert.equal(Number(taker.sizeFilled), 0);
      assert.equal((await read(crossing.id)).status, "OPEN", "the crossing order is untouched");

      // At exactly the limit it crosses too; a SELL taker is mirrored (bids at or above its limit).
      const atLimit = await makerFaultScenario(0.62);
      await newOrder({ outcome: atLimit.outcome, maker: THIRD, price: 0.62 });
      await giveBack(atLimit.fill, { makerFaultReason: FAULT, takerFinal: false });
      assert.equal((await read(atLimit.taker.id)).status, "CANCELLED");

      const outcome = await freshOutcome();
      const buyMaker = await newOrder({ outcome, side: "BUY", price: 0.6, sizeFilled: 4, status: "PARTIALLY_FILLED" });
      const sellTaker = await newOrder({ outcome, side: "SELL", maker: TAKER, price: 0.55, sizeFilled: 4, status: "PARTIALLY_FILLED" });
      const t = await fillTrade(buyMaker.id, 4, "PENDING", db, { takerOrderId: sellTaker.id, outcome });
      const bid = await newOrder({ outcome, side: "BUY", maker: THIRD, price: 0.56 });
      await giveBack(
        { makerOrderId: buyMaker.id, takerOrderId: sellTaker.id, tradeIds: [t.id], tokens: 4 },
        { makerFaultReason: FAULT, takerFinal: false },
      );
      assert.equal((await read(sellTaker.id)).cancelReason, REMAINDER_CROSSES_REASON);
      assert.equal((await read(bid.id)).status, "OPEN");
    });

    test("(l) the give-back takes the Market lock first: it waits for a placement on that market", async () => {
      const s = await makerFaultScenario();
      // Stand-in placement: holds the Market row, as placeOrder does for its whole transaction.
      let signal!: () => void;
      const locked = new Promise<void>((r) => (signal = r));
      const placement = db.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM "Market" WHERE id = ${marketId} FOR UPDATE`;
          signal();
          await sleep(HOLD_MS);
        },
        { timeout: 10_000 },
      );
      await locked;
      const t0 = Date.now();
      assert.equal(await giveBack(s.fill, { makerFaultReason: FAULT, takerFinal: false }), true);
      assert.ok(Date.now() - t0 >= HOLD_MS - 100, "the give-back waited for the Market lock");
      await placement;
    });

    test("(e) an unknown id: 404", async () => {
      await assert.rejects(cancelIfOpen(db, "cm-no-such-order"), (e: unknown) => {
        assert.equal((e as { statusCode?: number }).statusCode, 404);
        return true;
      });
    });
  },
);
