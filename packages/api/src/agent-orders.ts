// Agent orders (signature type 4): the owner's own account is the maker, and
// an agent key the owner approved with `setAgent(agent, cap, expiry)` signs.
//
// The limit lives in the exchange: every fill is refused above the remaining
// cap and then subtracted from it. Nothing here replaces that. These checks
// only keep orders off the book that the exchange would refuse later, because
// the cap on chain drops at settlement and not when an order is placed or
// matched. Without them an agent with 10 jUSD left could rest ten 10-jUSD
// buys, and nine counterparties would be matched against orders that can't
// settle.
//
// So intake compares the remaining cap with everything this agent already has
// committed for this maker on this exchange, plus the new order. The sum and
// the new row are one transaction under a lock per (exchange, maker, agent),
// or two orders sent together, in different markets, would each see the same
// room.
//
// No database or chain imports (a type-only Prisma one): both come in as
// arguments. Rules: test/agent-orders.test.ts. The SQL, against a scratch
// Postgres: test/agent-orders.db.test.ts.

import type { Prisma } from "@prisma/client";
import { formatUnits } from "viem";
import { SignatureType, addressKey, checksumAddress, type Address, type AgentLimit, type ExchangeClient } from "@verex/sdk";
import { isRevertError } from "./settle-fault";

/// What `maker` still allows `agent`, or null when the exchange has no agent
/// orders (the call reverts there). RPC failures propagate.
export async function readAgentLimit(
  exchange: Pick<ExchangeClient, "agentLimits">,
  maker: Address,
  agent: Address,
): Promise<AgentLimit | null> {
  try {
    return await exchange.agentLimits(maker, agent);
  } catch (e) {
    if (isRevertError(e)) return null;
    throw e;
  }
}

const ZERO: Address = "0x0000000000000000000000000000000000000000";
/// Deployed code doesn't change, so an answer holds for the exchange's address.
const supported = new Map<string, boolean>();

/// Does this exchange accept agent orders? For /config, so it never throws: an
/// RPC failure reads as "no" and is asked again next time.
export async function supportsAgentOrders(exchange: Pick<ExchangeClient, "address" | "agentLimits">): Promise<boolean> {
  const key = addressKey(exchange.address);
  const known = supported.get(key);
  if (known !== undefined) return known;
  try {
    const answer = (await readAgentLimit(exchange, ZERO, ZERO)) !== null;
    supported.set(key, answer);
    return answer;
  } catch {
    return false;
  }
}

/// Whose cap: the exchange keeps one per maker and agent.
export interface AgentBudgetKey {
  exchange: Address;
  maker: Address;
  agent: Address;
}

type Tx = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;

/// jUSD (E6) this agent has committed for this maker on this exchange and the
/// chain has not subtracted from the cap yet:
///   - what is left of its open orders, at their own limit price;
///   - its buys that are matched but not settled (Trade.settlement PENDING), at
///     the price they filled at. Counted whatever became of the order since.
/// An agent's orders are all buys, and a fill has one Trade row per account, so
/// the maker's own row is the buy.
/// One statement, so both parts come from one snapshot: a fill moves between
/// them, or a failed one back, in one commit.
export async function agentCommittedE6(tx: Pick<Tx, "$queryRaw">, key: AgentBudgetKey): Promise<bigint> {
  // Stored checksummed (placeOrder), so an exact match uses (maker, status).
  const maker = checksumAddress(key.maker);
  const agent = addressKey(key.agent);
  const exchange = addressKey(key.exchange);
  const rows = await tx.$queryRaw<{ e6: string }[]>`
    WITH mine AS (
      SELECT id, status, price, size, "sizeFilled"
      FROM "Order"
      WHERE "signatureType" = ${SignatureType.AGENT}
        AND "maker" = ${maker}
        AND lower("signer") = ${agent}
        AND lower("exchange") = ${exchange}
    )
    SELECT (
      (SELECT COALESCE(SUM(CEIL((size - "sizeFilled") * price * 1000000)), 0)
         FROM mine
        WHERE status IN ('OPEN', 'PARTIALLY_FILLED') AND size > "sizeFilled")
      +
      (SELECT COALESCE(SUM(t."jusdAmount" * 1000000), 0)
         FROM "Trade" AS t
         JOIN mine ON mine.id IN (t."takerOrderId", t."makerOrderId")
        WHERE t."user" = ${maker}
          AND t.settlement = 'PENDING')
    )::numeric(40, 0)::text AS e6
  `;
  return BigInt(rows[0]!.e6);
}

/// Pure: throw a 400 unless the remaining cap covers the new order on top of
/// what is already committed.
export function requireAgentBudget(b: { remainingE6: bigint; committedE6: bigint; orderE6: bigint }): void {
  if (b.committedE6 + b.orderE6 <= b.remainingE6) return;
  const j = (v: bigint) => formatUnits(v, 6);
  throw Object.assign(
    new Error(
      `signedOrder needs ${j(b.orderE6)} jUSD, over what the owner still allows this agent: ` +
        `${j(b.remainingE6)} left on the exchange, ${j(b.committedE6)} of it in open orders and unsettled buys`,
    ),
    { statusCode: 400 },
  );
}

/// The whole check, inside the transaction that then writes the order row:
///   1. one lock per (exchange, maker, agent), held until that transaction
///      ends. Taken before any row lock (placeOrder: Market, then Orders), and
///      nothing else takes it, so it joins no lock cycle;
///   2. what is committed, from the database;
///   3. the remaining cap, from the chain. In this order on purpose: a buy that
///      settles in between is counted twice for a moment, which can only refuse
///      an order that would have fit. The other way round it would be missed.
/// A matched buy that fails to settle can come back on the book at its limit
/// price, above the price it had filled at, so the sum can pass the cap by that
/// difference. The exchange then refuses the last fill, and settle-fault.ts
/// blames this order for it, not the counterparty's.
export async function reserveAgentBudget(
  tx: Tx,
  key: AgentBudgetKey,
  orderE6: bigint,
  readRemainingE6: () => Promise<bigint>,
): Promise<void> {
  const name = ["agent-budget", key.exchange, key.maker, key.agent].map((s) => s.toLowerCase()).join(":");
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${name}, 0))`;
  const committedE6 = await agentCommittedE6(tx, key);
  requireAgentBudget({ remainingE6: await readRemainingE6(), committedE6, orderE6 });
}
