// `pnpm --filter @verex/wallet test` (builds first: these read dist, which is what both sites load).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { recoverOrderSigner } from "@verex/sdk";
import { privateKeyToAccount } from "viem/accounts";
import * as signing from "@verex/wallet/wallet-signing";
import { BROWSER_API, browserApiBase, configureApi, getConfig } from "@verex/wallet/api";
import { MESSAGE_KEYS, pageTranslator, setPageTranslator } from "@verex/wallet/messages";
import { signGolden } from "./golden-order.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(readFileSync(join(here, "golden-order.json"), "utf8"));
const sources = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else sources.push([p, readFileSync(p, "utf8")]);
  }
})(join(here, "../src"));

test("the fixed order and its cancel get the known signatures", async () => {
  const got = await signGolden(signing, golden);
  assert.equal(got.orderSignature, golden.orderSignature);
  assert.equal(got.cancelSignature, golden.cancelSignature);
  const who = await recoverOrderSigner(got.order, golden.domain);
  assert.equal(who.toLowerCase(), privateKeyToAccount(golden.privateKey).address.toLowerCase());
  assert.equal(got.order.makerAmount, 4_625_000n, "12.5 shares at 37 cents");
});

test("no React, no styles and no page in the package", () => {
  for (const [file, text] of sources) {
    assert.doesNotMatch(text, /from ["'](react|next|@radix|@\/)/, file);
    assert.doesNotMatch(text, /className=/, file);
  }
});

test("nothing loads the MetaMask kit's main entry, which posts usage analytics", () => {
  let typeOnly = 0;
  for (const [file, text] of sources) {
    for (const m of text.matchAll(/(import|export)\s+(type\s+)?[^;]*?from\s*["']@metamask\/smart-accounts-kit["']/g)) {
      assert.ok(m[1] === "import" && m[2], `${file}: ${m[0]}`);
      typeOnly++;
    }
    assert.doesNotMatch(text, /(import|require)\(\s*["']@metamask\/smart-accounts-kit["']\s*\)/, file);
  }
  assert.ok(typeOnly >= 1, "the scan found the type import");
});

test("each site sends its browser calls through its own door", async () => {
  assert.equal(browserApiBase(), BROWSER_API);
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => (asked.push(String(url)), new Response(JSON.stringify({ chainId: 1 })));
  try {
    await getConfig();
    configureApi({ browser: "/api/verex/" });
    await getConfig();
  } finally {
    globalThis.fetch = real;
    configureApi({ browser: BROWSER_API });
  }
  assert.deepEqual(asked, ["/backend/config", "/api/verex/config"]);
});

test("a prompt without an app's words refuses instead of showing keys", () => {
  setPageTranslator(null);
  assert.throws(() => pageTranslator(), /setPageTranslator/);
  setPageTranslator((key) => `<${key}>`);
  assert.equal(pageTranslator()(MESSAGE_KEYS[0]), `<${MESSAGE_KEYS[0]}>`);
});
