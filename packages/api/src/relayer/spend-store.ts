// RelayerSpend reads shared by the relayer (send.ts) and the paymaster
// (aa-paymaster.ts) — WP14 final review: nothing here loads every row of the
// 24-hour window. The budget comes from two SQL aggregates grouped by kind,
// and the per-subject rate limit reads only that subject's last minute (the
// [subject, createdAt] index).
//
// Imports only types and the pure policy, so both callers can use it without
// an import cycle (send.ts → worker.ts → the kinds → aa-paymaster.ts).

import type { PrismaClient } from "@prisma/client";
import { checksumAddress } from "@verex/sdk";
import type { SpendLike, SpendTotals } from "./policy";

/// The one table these reads touch; `prisma` (or a RelayStore) fits.
export type SpendDb = Pick<PrismaClient, "relayerSpend">;

/// Wei charged since `since`, in total and per kind: the real cost where it
/// is known (gasCostWei), else the upper bound it was charged at (maxCostWei),
/// the same rule as policy.spendCost.
export async function spendTotalsSince(db: SpendDb, since: Date): Promise<SpendTotals> {
  const [known, charged] = await Promise.all([
    db.relayerSpend.groupBy({
      by: ["kind"],
      where: { createdAt: { gt: since }, gasCostWei: { not: null } },
      _sum: { gasCostWei: true },
    }),
    db.relayerSpend.groupBy({
      by: ["kind"],
      where: { createdAt: { gt: since }, gasCostWei: null },
      _sum: { maxCostWei: true },
    }),
  ]);
  const byKind: Record<string, bigint> = {};
  let total = 0n;
  const add = (kind: string, wei: bigint | null | undefined) => {
    const v = wei ?? 0n;
    byKind[kind] = (byKind[kind] ?? 0n) + v;
    total += v;
  };
  for (const g of known) add(g.kind, g._sum.gasCostWei);
  for (const g of charged) add(g.kind, g._sum.maxCostWei);
  return { total, byKind };
}

/// `subject`'s spends since `since` (for checkRate and checkSubjectDaily, which
/// read the last 24 hours: at most VEREX_RELAYER_SUBJECT_DAILY rows plus a few
/// in flight). Every writer stores the subject checksummed (§8 item 19), so
/// this is an exact, indexed match.
export async function subjectSpendsSince(db: SpendDb, subject: string, since: Date): Promise<SpendLike[]> {
  return db.relayerSpend.findMany({
    where: { subject: checksumAddress(subject), createdAt: { gt: since } },
    select: { subject: true, createdAt: true },
  });
}
