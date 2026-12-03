// Revert-reason extraction shared by the HTTP routes (index.ts) and order
// intake (order-verify.ts). Moved out of index.ts unchanged
// (dec-02-smart-wallets-spec.md §2.6, §8 item 7).

/// Dig the revert reason / custom error name out of viem's nested cause chain —
/// `shortMessage` alone ("fillOrder reverted") hides it (see 2026-07-20 history).
export function revertDetail(e: any): string | undefined {
  for (let c = e; c; c = c.cause) {
    if (typeof c.reason === "string") return c.reason;
    if (c.data?.errorName) return c.data.errorName;
  }
  return e?.metaMessages?.filter(Boolean).slice(0, 3).join(" | ");
}
