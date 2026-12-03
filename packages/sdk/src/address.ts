import { getAddress, isAddress } from "viem";
import type { Address } from "./types";

// Address hygiene for writers and comparers.
//
// The same account reaches the API in three spellings: checksummed (viem,
// forge stdout), lowercase (JSON bodies, older DB rows) and whatever a wallet
// echoes back. A text compare between two of them silently fails, so:
//   - every writer stores `checksumAddress(x)`;
//   - every JS compare uses `isSameAddress(a, b)`;
//   - every SQL compare uses `lower(col) = addressKey(x)`.

/// The EIP-55 checksummed form of `value`. Accepts any letter case; throws on
/// anything that isn't a 20-byte hex address, so a bad value never reaches a
/// row. Use this for every address a writer stores.
export function checksumAddress(value: string): Address {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) {
    throw new Error(`invalid address: ${String(value)}`);
  }
  return getAddress(value);
}

/// `checksumAddress` for optional columns: null/undefined/"" → null.
export function checksumAddressOrNull(value: string | null | undefined): Address | null {
  if (value === null || value === undefined || value === "") return null;
  return checksumAddress(value);
}

/// Lowercase key for maps, sets and `lower(col) = $1` SQL compares. Throws on
/// a malformed address, like `checksumAddress`.
export function addressKey(value: string): string {
  return checksumAddress(value).toLowerCase();
}

/// Case-insensitive address equality. False when either side is missing or
/// is not a well-formed address (never throws), so it is safe on untrusted
/// input.
export function isSameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  if (!isAddress(a, { strict: false }) || !isAddress(b, { strict: false })) return false;
  return a.toLowerCase() === b.toLowerCase();
}
