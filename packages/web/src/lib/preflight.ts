// The API's contract preflight (spec dec-02 §9, P3-API): before it lets
// anyone trade, the API checks that jUSD, the CTF, the active exchange(s) and
// the 7702 pieces have code on its chain. When any is missing it turns
// `tradingEnabled` off and says why in `/config.preflight`. The web shows
// that as a banner (components/TradingPausedBanner.tsx).
//
// Read defensively: an API from before P3 sends no `preflight`, and a null
// one means the check didn't run. Neither is a reason to say trading is
// paused. Tested in test/preflight.test.ts.

import type { ApiConfig } from "@/lib/api";

export type MissingContract = { name: string; address: string };

/// Why trading is paused, or null when `/config` doesn't say it is: only an
/// explicit `preflight.ok === false` counts. `missing` keeps the entries that
/// have a name, in the API's order; it may be empty when the API named none.
/// `unanswered`: the API's node didn't answer (`preflight.error`), so nobody
/// knows that the contracts are gone and the banner mustn't say they are.
export function tradingPause(
  config: ApiConfig | null | undefined,
): { missing: MissingContract[]; unanswered: boolean } | null {
  const preflight = (config as { preflight?: unknown } | null | undefined)?.preflight;
  if (!preflight || typeof preflight !== "object" || (preflight as { ok?: unknown }).ok !== false) return null;
  const raw = (preflight as { missing?: unknown }).missing;
  const missing: MissingContract[] = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!entry || typeof entry !== "object") continue;
    const { name, address } = entry as { name?: unknown; address?: unknown };
    if (typeof name !== "string" || !name.trim()) continue;
    missing.push({ name: name.trim(), address: typeof address === "string" ? address.trim() : "" });
  }
  const error = (preflight as { error?: unknown }).error;
  return { missing, unanswered: typeof error === "string" && error.trim() !== "" };
}
