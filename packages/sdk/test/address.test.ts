import { describe, expect, it } from "vitest";

import {
  DELEGATION_MANAGER,
  DELEGATOR_7702,
  ENFORCERS,
  ENTRY_POINT_07,
  HYBRID_IMPL,
  MULTISEND_CALL_ONLY_130,
  SAFE_FALLBACK_130,
  SAFE_L2_130,
  SIMPLE_FACTORY,
  addressKey,
  checksumAddress,
  checksumAddressOrNull,
  isSameAddress,
} from "../src";

// §8 item 19: addresses compare case-insensitively, and every writer stores
// the checksummed form. The same exchange arrives checksummed from viem and
// forge, lowercase from JSON and older rows, and uppercase from some tools.
const CHECKSUMMED = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6";
const SPELLINGS = [
  CHECKSUMMED,
  CHECKSUMMED.toLowerCase(),
  `0x${CHECKSUMMED.slice(2).toUpperCase()}`,
  // mixed case with a wrong checksum (one letter flipped)
  "0x5cDb61BbEB1251637811776Dc336df5ae6893cE6",
];

describe("checksumAddress", () => {
  it("gives one stored form for every letter case", () => {
    for (const s of SPELLINGS) expect(checksumAddress(s)).toBe(CHECKSUMMED);
  });

  it("throws on anything that is not a 20-byte address", () => {
    for (const bad of ["", "0x", "0x1234", `${CHECKSUMMED}00`, "5CDb61BbEB1251637811776Dc336df5ae6893cE6", "0xZZDb61BbEB1251637811776Dc336df5ae6893cE6"]) {
      expect(() => checksumAddress(bad), bad).toThrow(/invalid address/);
    }
  });

  it("checksumAddressOrNull keeps empty values null", () => {
    expect(checksumAddressOrNull(null)).toBeNull();
    expect(checksumAddressOrNull(undefined)).toBeNull();
    expect(checksumAddressOrNull("")).toBeNull();
    expect(checksumAddressOrNull(CHECKSUMMED.toLowerCase())).toBe(CHECKSUMMED);
  });
});

describe("isSameAddress / addressKey", () => {
  it("matches across letter case", () => {
    for (const a of SPELLINGS) {
      for (const b of SPELLINGS) expect(isSameAddress(a, b)).toBe(true);
      expect(addressKey(a)).toBe(CHECKSUMMED.toLowerCase());
    }
  });

  it("is false for different, missing or malformed addresses, and never throws", () => {
    expect(isSameAddress(CHECKSUMMED, DELEGATION_MANAGER)).toBe(false);
    expect(isSameAddress(CHECKSUMMED, null)).toBe(false);
    expect(isSameAddress(undefined, CHECKSUMMED)).toBe(false);
    expect(isSameAddress("0x1234", "0x1234")).toBe(false);
  });
});

describe("fork contract constants", () => {
  it("are all valid checksummed addresses", () => {
    const all = [
      DELEGATOR_7702,
      DELEGATION_MANAGER,
      ENTRY_POINT_07,
      HYBRID_IMPL,
      SIMPLE_FACTORY,
      SAFE_L2_130,
      SAFE_FALLBACK_130,
      MULTISEND_CALL_ONLY_130,
      ...Object.values(ENFORCERS),
    ];
    for (const a of all) expect(checksumAddress(a), a).toBe(a);
  });
});
