// `/config.preflight` read defensively (lib/preflight.ts, spec dec-02 §9
// P3-API/P3-WEB): only an explicit `ok: false` pauses trading, and the
// missing contracts are named in the API's order. An API from before P3 sends
// no `preflight` at all and must change nothing.
//
// The web has no test runner of its own; borrow the API's tsx:
//   cd packages/web && ../api/node_modules/.bin/tsx --test test/preflight.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";

import type { ApiConfig } from "../src/lib/api";
import { tradingPause } from "../src/lib/preflight";

const BASE: ApiConfig = {
  chainId: 313370,
  tradingEnabled: true,
  umaAvailable: false,
  umaAdapter: null,
};
const JUSD = "0x55F1b740d15c097eD1FfD0520540131A5B7127e6";
const CTF = "0x8676ea7FcCf586fBaB48B36e635264C473651B40";
const EXCHANGE = "0xF9abc16a92BFfA62a83c697264Bb4C05167991b5";

const withPreflight = (preflight: unknown) => ({ ...BASE, tradingEnabled: false, preflight }) as ApiConfig;

test("no verdict, no banner: no config, an API from before P3, a null or passing preflight", () => {
  assert.equal(tradingPause(null), null);
  assert.equal(tradingPause(undefined), null);
  assert.equal(tradingPause(BASE), null);
  assert.equal(tradingPause({ ...BASE, preflight: null }), null);
  assert.equal(tradingPause({ ...BASE, preflight: { ok: true, missing: [] } }), null);
  // tradingEnabled false for another reason (getConfig's offline fallback) is not a preflight failure.
  assert.equal(tradingPause({ ...BASE, chainId: 0, tradingEnabled: false, preflight: null }), null);
});

test("ok false: the missing contracts, in the API's order", () => {
  const pause = tradingPause(
    withPreflight({
      ok: false,
      missing: [
        { name: "jUSD", address: JUSD },
        { name: "CTF", address: CTF },
        { name: "exchange", address: EXCHANGE },
      ],
    }),
  );
  assert.deepEqual(pause, {
    missing: [
      { name: "jUSD", address: JUSD },
      { name: "CTF", address: CTF },
      { name: "exchange", address: EXCHANGE },
    ],
    unanswered: false,
  });
});

test("ok false with nothing named still pauses, with an empty list", () => {
  assert.deepEqual(tradingPause(withPreflight({ ok: false, missing: [] })), { missing: [], unanswered: false });
  assert.deepEqual(tradingPause(withPreflight({ ok: false })), { missing: [], unanswered: false });
  assert.deepEqual(tradingPause(withPreflight({ ok: false, missing: "jUSD" })), { missing: [], unanswered: false });
});

test("malformed entries are dropped; a missing address is kept as empty", () => {
  const pause = tradingPause(
    withPreflight({
      ok: false,
      missing: [null, "CTF", { address: CTF }, { name: "  ", address: CTF }, { name: 7 }, { name: " jUSD ", address: ` ${JUSD} ` }, { name: "DeleGator" }],
    }),
  );
  assert.deepEqual(pause, {
    missing: [
      { name: "jUSD", address: JUSD },
      { name: "DeleGator", address: "" },
    ],
    unanswered: false,
  });
});

test("a node that didn't answer is not 'the contracts are missing'", () => {
  const missing = [{ name: "ctf", address: CTF }];
  const error = "the node did not answer eth_getCode for ctf";
  assert.deepEqual(tradingPause(withPreflight({ ok: false, missing, error })), { missing, unanswered: true });
  // Anything but a sentence is no such claim.
  for (const odd of ["", "  ", null, undefined, 1, {}]) {
    assert.equal(tradingPause(withPreflight({ ok: false, missing, error: odd }))?.unanswered, false, JSON.stringify(odd));
  }
});

test("only a real false counts: a truthy-looking or odd preflight is no verdict", () => {
  for (const preflight of [{ ok: "false" }, { ok: 0 }, { ok: null }, {}, "down", 0, false, []]) {
    assert.equal(tradingPause(withPreflight(preflight)), null, JSON.stringify(preflight));
  }
});
