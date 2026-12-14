// e2e-sw-* test markets stay out of the browse lists (src/market-visibility.ts,
// P3 D3): the `where` that GET /markets, GET /market-groups and GET
// /categories pass to Prisma. Pure — no database. A small evaluator applies
// those filters to sample rows the way Postgres would for these operators.
// Run: `pnpm --filter @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";

import { HIDDEN_SLUG_PREFIX, categoryWhere, groupListWhere, marketListWhere, notHidden } from "../src/market-visibility";

type Row = { slug: string; title: string; category: string; groupId?: string | null; status?: string };

/// The operators these filters use: equality, null, `in`, `contains` (insensitive), NOT { startsWith }.
function matches(row: Row, where: Record<string, any>): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === "NOT") return !matches(row, v);
    const cell = (row as Record<string, unknown>)[k];
    if (v === null) return cell === null || cell === undefined;
    if (typeof v !== "object") return cell === v;
    if ("in" in v) return v.in.includes(cell);
    if ("startsWith" in v) return String(cell).startsWith(v.startsWith);
    if ("contains" in v) return String(cell).toLowerCase().includes(String(v.contains).toLowerCase());
    throw new Error(`operator not modelled: ${JSON.stringify(v)}`);
  });
}

const MARKETS: Row[] = [
  { slug: "fed-rate-below-3-dec-2026", title: "Fed rate below 3%?", category: "Economy", groupId: null },
  { slug: "world-series-2026-dodgers", title: "Dodgers win?", category: "Sports", groupId: "g1" },
  { slug: "e2e-sw-7702-mx60x18i", title: "e2e-sw 7702 mx60x18i", category: "Test", groupId: null },
  { slug: "e2e-sw-four-mx61mrmc", title: "e2e-sw four mx61mrmc", category: "Economy", groupId: null },
  { slug: "e2e-sw-grp-abc-yes", title: "e2e-sw grp abc", category: "Test", groupId: "g2" },
];
const slugsOf = (where: Record<string, any>, rows: Row[] = MARKETS) => rows.filter((r) => matches(r, where)).map((r) => r.slug);

test("the prefix is the e2e scripts' E2E_SLUG_PREFIX; the fragment is NOT slug startsWith it", () => {
  assert.equal(HIDDEN_SLUG_PREFIX, "e2e-sw-");
  assert.deepEqual(notHidden(), { NOT: { slug: { startsWith: "e2e-sw-" } } });
});

test("GET /markets: browse, category and search all leave e2e-sw-* out; the old filters still apply", () => {
  assert.deepEqual(marketListWhere({}), { groupId: null, NOT: { slug: { startsWith: "e2e-sw-" } } });
  assert.deepEqual(slugsOf(marketListWhere({})), ["fed-rate-below-3-dec-2026"], "group members and test markets hidden");
  assert.deepEqual(slugsOf(marketListWhere({ category: "Economy" })), ["fed-rate-below-3-dec-2026"]);
  // ?q= searches members too, but never test markets — not even when the query names them.
  assert.deepEqual(slugsOf(marketListWhere({ q: "dodgers" })), ["world-series-2026-dodgers"]);
  assert.deepEqual(slugsOf(marketListWhere({ q: "e2e-sw" })), []);
  assert.deepEqual(marketListWhere({ q: "x", category: "Sports" }), {
    category: "Sports",
    title: { contains: "x", mode: "insensitive" },
    NOT: { slug: { startsWith: "e2e-sw-" } },
  });
});

test("GET /categories: a category only test markets use doesn't become a tab", () => {
  const visible = MARKETS.filter((r) => matches(r, categoryWhere()));
  assert.deepEqual([...new Set(visible.map((r) => r.category))].sort(), ["Economy", "Sports"]);
});

test("GET /market-groups: OPEN/RESOLVED only, and e2e-sw-* groups hidden", () => {
  const groups: Row[] = [
    { slug: "world-series-2026", title: "World Series 2026", category: "Sports", status: "OPEN" },
    { slug: "e2e-sw-grp-abc", title: "e2e-sw grp abc", category: "Test", status: "OPEN" },
    { slug: "new-group", title: "Being created", category: "Sports", status: "CREATING" },
    { slug: "old-group", title: "Settled", category: "Sports", status: "RESOLVED" },
  ];
  assert.deepEqual(slugsOf(groupListWhere({}), groups), ["world-series-2026", "old-group"]);
  assert.deepEqual(slugsOf(groupListWhere({ q: "grp" }), groups), []);
  assert.deepEqual(slugsOf(groupListWhere({ category: "Sports", q: "world" }), groups), ["world-series-2026"]);
});
