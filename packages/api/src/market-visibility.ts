// Test markets stay out of the browse lists (P3, D3). The smart-wallet e2e
// scripts make their own markets through POST /market-groups, every one with
// the slug prefix `e2e-sw-` (scripts/lib/e2e-market.ts E2E_SLUG_PREFIX). A
// group's members are named `<group slug>-<outcome>`, so an e2e group's
// members carry the prefix too.
//
// Only the lists leave them out: GET /markets (browse and ?q= search),
// GET /market-groups and the GET /categories tabs. Everything addressed by
// slug or id (GET /markets/:slug, /market-groups/:slug, orders, wallets,
// redeems) still finds them, because the e2e scripts and anyone holding a
// position use those.

import type { Prisma } from "@prisma/client";

export const HIDDEN_SLUG_PREFIX = "e2e-sw-";

/// `where` fragment for Market or MarketGroup: not a hidden test slug.
export function notHidden(): { NOT: { slug: { startsWith: string } } } {
  return { NOT: { slug: { startsWith: HIDDEN_SLUG_PREFIX } } };
}

/// GET /markets: highest-volume list, optional ?category= and ?q=. Without
/// ?q= group members stay hidden (the homepage shows the group card); with it
/// they match too.
export function marketListWhere(f: { category?: string; q?: string }): Prisma.MarketWhereInput {
  return {
    ...(f.q ? {} : { groupId: null }),
    ...(f.category ? { category: f.category } : {}),
    ...(f.q ? { title: { contains: f.q, mode: "insensitive" as const } } : {}),
    ...notHidden(),
  };
}

/// GET /market-groups: OPEN and RESOLVED groups (CREATING stays hidden),
/// optional ?category= and ?q=.
export function groupListWhere(f: { category?: string; q?: string }): Prisma.MarketGroupWhereInput {
  return {
    status: { in: ["OPEN", "RESOLVED"] },
    ...(f.category ? { category: f.category } : {}),
    ...(f.q ? { title: { contains: f.q, mode: "insensitive" as const } } : {}),
    ...notHidden(),
  };
}

/// GET /categories: the categories of visible markets only, so a tab made
/// by test markets alone doesn't appear.
export function categoryWhere(): Prisma.MarketWhereInput {
  return notHidden();
}
