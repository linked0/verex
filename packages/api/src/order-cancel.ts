// Cancel a resting order, atomically with the matcher (2026-12-01).
//
// Both cancel forms (a demo wallet's `{accountIndex}`, an external wallet's
// signed CancelOrder) end here once the caller is known to be the maker.
//
// Why a row lock: the matcher (`placeOrder` in book.ts) locks the maker rows it
// crosses with `SELECT … FOR UPDATE`, fills them and commits FILLED or
// PARTIALLY_FILLED. A cancel that checked a status it read *before* that commit
// and then wrote CANCELLED unconditionally answered "cancelled" for an order
// whose fill still settles on chain. Here the check and the write happen under
// the same row lock, so the cancel either waits out an in-flight match and sees
// its result, or commits CANCELLED first — and then the matcher's lock query
// (`status IN ('OPEN','PARTIALLY_FILLED')`, re-checked by Postgres after the
// wait) skips the row, so a cancelled order never fills.
//
// The write stays exactly `CANCELLED`: the SETTLE_MATCH `onFailed` compensation
// reopens a maker only where `status NOT IN (CANCELLED, EXPIRED)`, so a cancel
// also survives a later settlement failure.
//
// A cancel that loses the race to a *full* fill is refused (409 FILLED), but
// that fill may not have settled on chain yet. If its settlement then fails,
// `onFailed` gives the tokens back, and a reopened row would let the matcher
// fill an order its maker asked to cancel (the stored signature never
// expires). So the refusal still records the request in `cancelRequestedAt`,
// and `onFailed` (through `reopenOrCancelMaker` below) cancels such an order
// instead of reopening it. The 409 says `settlementPending: true` then, so the
// client doesn't present "filled first" as final.
//
// Kept free of ./db, ./chain and ./worker (type-only Prisma import) so the
// decision is unit-tested without a database (test/order-cancel.test.ts), and
// the lock is tested against a scratch database (test/order-cancel.db.test.ts).

import type { Prisma, PrismaClient } from "@prisma/client";

/// The order writes below run on the client or inside an interactive
/// transaction (SETTLE_MATCH's fill give-back, book.ts).
type OrderWriter = Pick<PrismaClient, "order"> | Prisma.TransactionClient;

/// What a cancel did, as of the moment it held the row lock.
export interface CancelOutcome {
  orderId: string;
  /// After this call: CANCELLED when it pulled the remainder off the book;
  /// otherwise the status that refused it (FILLED, CANCELLED or EXPIRED).
  status: string;
  size: number;
  /// Tokens matched before the cancel took effect. Their on-chain settlement
  /// may still be pending; if it fails, `onFailed` gives them back and the
  /// order stays CANCELLED.
  sizeFilled: number;
  /// What this call took off the book; 0 when refused.
  cancelledSize: number;
  /// Only on a FILLED refusal: true when that fill had not settled on chain
  /// yet. The cancel is then recorded, and it applies if the settlement fails.
  settlementPending?: boolean;
}

/// A refusal: nothing was left to cancel. HTTP 409, and the body carries the
/// outcome so the client can tell "filled first" from "already cancelled".
export class CancelRefusedError extends Error {
  readonly statusCode = 409;
  constructor(readonly outcome: CancelOutcome) {
    super(`order is ${outcome.status}, nothing left to cancel`);
    this.name = "CancelRefusedError";
  }
}

/// Pure: may this row be cancelled, and what would the answer be?
export function decideCancel(row: {
  id: string;
  status: string;
  size: unknown;
  sizeFilled: unknown;
}): { cancel: boolean; outcome: CancelOutcome } {
  const size = Number(row.size);
  const sizeFilled = Number(row.sizeFilled);
  if (row.status === "OPEN" || row.status === "PARTIALLY_FILLED") {
    return {
      cancel: true,
      outcome: {
        orderId: row.id,
        status: "CANCELLED",
        size,
        sizeFilled,
        // Decimal(20,6) columns: round to the column's scale, never negative.
        cancelledSize: Math.max(0, Number((size - sizeFilled).toFixed(6))),
      },
    };
  }
  return { cancel: false, outcome: { orderId: row.id, status: row.status, size, sizeFilled, cancelledSize: 0 } };
}

/// Lock the order row, decide on the committed state, write CANCELLED if it is
/// still live. Throws 404 when the order is gone and CancelRefusedError (409)
/// when nothing is left to cancel; a FILLED refusal whose fill is still
/// settling records the request first. The caller has already checked
/// ownership.
export async function cancelIfOpen(db: PrismaClient, orderId: string): Promise<CancelOutcome> {
  const decision = await db.$transaction(
    async (tx) => {
      // One row lock, never the Market lock: this joins no lock cycle with
      // placeOrder (Market → Orders), the SETTLE_MATCH give-back (Market →
      // Orders, book.ts giveBackFill) or resolve.
      // It waits out an in-flight match or compensation, then reads the
      // committed row (READ COMMITTED: each statement sees the latest commit).
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE
      `;
      if (locked.length === 0) throw Object.assign(new Error("order not found"), { statusCode: 404 });
      const row = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { id: true, status: true, size: true, sizeFilled: true, cancelRequestedAt: true },
      });
      const d = decideCancel(row);
      // Prisma's update (not raw SQL) so @updatedAt moves.
      if (d.cancel) {
        await tx.order.update({
          where: { id: orderId },
          data: { status: "CANCELLED", cancelRequestedAt: new Date() },
        });
      } else if (row.status === "FILLED") {
        // The fill that beat this cancel may still be settling. Its trades
        // stay PENDING until SETTLE_MATCH confirms them; onFailed only
        // touches PENDING ones, and only it can reopen this row. A concurrent
        // onFailed waits on this row lock, so it sees the request.
        const pending = await tx.trade.count({ where: { makerOrderId: orderId, settlement: "PENDING" } });
        d.outcome.settlementPending = pending > 0;
        // Written once: a replay doesn't move it again.
        if (pending > 0 && row.cancelRequestedAt === null) {
          await tx.order.update({ where: { id: orderId }, data: { cancelRequestedAt: new Date() } });
        }
      }
      return d;
    },
    // The default 5 s could run out while waiting behind a placeOrder
    // transaction that is itself near its own 5 s limit.
    { timeout: 10_000 },
  );
  if (!decision.cancel) throw new CancelRefusedError(decision.outcome);
  return decision.outcome;
}

/// SETTLE_MATCH onFailed's status write for a maker whose fill did not settle,
/// run in the same transaction that gives `sizeFilled` back (book.ts). A live
/// order is reopened, unless its maker asked to cancel while the fill was
/// pending (`cancelRequestedAt`, set by `cancelIfOpen`): that cancel applies
/// now. CANCELLED and EXPIRED rows are never touched, so a cancel sticks
/// either way. The two writes match disjoint rows; at most one changes it.
export function reopenOrCancelMaker(
  db: OrderWriter,
  makerOrderId: string,
): [Prisma.PrismaPromise<Prisma.BatchPayload>, Prisma.PrismaPromise<Prisma.BatchPayload>] {
  return [
    db.order.updateMany({
      where: { id: makerOrderId, status: { notIn: ["CANCELLED", "EXPIRED"] }, cancelRequestedAt: null },
      data: { status: "PARTIALLY_FILLED" },
    }),
    db.order.updateMany({
      where: { id: makerOrderId, status: { notIn: ["CANCELLED", "EXPIRED"] }, cancelRequestedAt: { not: null } },
      data: { status: "CANCELLED" },
    }),
  ];
}

/// SETTLE_MATCH's status write for an order whose fill failed *because of
/// that order* (a settlement fault, settle-fault.ts): it is taken off the book
/// for good with the reason recorded, instead of being reopened to fail the
/// next taker too. A row already CANCELLED or EXPIRED keeps its status and its
/// own reason (a cancel the owner asked for stays theirs).
export function cancelForFault(
  db: OrderWriter,
  orderId: string,
  reason: string,
): Prisma.PrismaPromise<Prisma.BatchPayload> {
  return db.order.updateMany({
    where: { id: orderId, status: { notIn: ["CANCELLED", "EXPIRED"] } },
    data: { status: "CANCELLED", cancelReason: reason.slice(0, 500) },
  });
}
