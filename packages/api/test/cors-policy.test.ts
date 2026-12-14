// CORS per route (src/cors-policy.ts, P3 D4): public reads echo any Origin;
// /relayer/* and /aa/* echo only VEREX_WEB_ORIGINS (default: the two dev
// servers), including on the OPTIONS preflight and through an encoded path.
// Offline: a Fastify instance with stand-in routes. Run: `pnpm --filter
// @verex/api test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";

import { DEFAULT_WEB_ORIGINS, corsOriginFor, isRestrictedRequest, registerCors, webOrigins } from "../src/cors-policy";

const EVIL = "https://evil.example";
const WEB = "http://localhost:3000";

test("webOrigins: VEREX_WEB_ORIGINS, comma-separated and trimmed; unset or blank gives the dev defaults; '*' is dropped", () => {
  assert.deepEqual(DEFAULT_WEB_ORIGINS, ["http://localhost:3000", "http://127.0.0.1:3000", "http://localhost:3011"]);
  assert.deepEqual(webOrigins({}), DEFAULT_WEB_ORIGINS);
  assert.deepEqual(webOrigins({ VEREX_WEB_ORIGINS: "  \n" }), DEFAULT_WEB_ORIGINS);
  assert.deepEqual(webOrigins({ VEREX_WEB_ORIGINS: " https://verex.jaylabs.xyz/ ,https://www.verex.app,, https://verex.jaylabs.xyz\n" }), [
    "https://verex.jaylabs.xyz",
    "https://www.verex.app",
  ]);
  assert.deepEqual(webOrigins({ VEREX_WEB_ORIGINS: "*" }), [], "a wildcard would undo the allowlist: nothing is admitted");
  assert.deepEqual(webOrigins({ VEREX_WEB_ORIGINS: "*, https://verex.app" }), ["https://verex.app"]);
});

test("isRestrictedRequest: /relayer and /aa by route or decoded path; neighbours and public routes are not", () => {
  const r = (url: string, route?: string) => isRestrictedRequest({ url, routeOptions: { url: route } });
  for (const url of ["/relayer/status", "/relayer/7702/setup?x=1", "/aa/paymaster", "/aa", "/%72elayer/safe/exec", "//relayer/x", "/RELAYER/x", "/%zz"]) {
    assert.equal(r(url), true, url);
  }
  // The matched route decides even when the raw path looks harmless.
  assert.equal(r("/whatever", "/relayer/7702/setup"), true);
  assert.equal(r("/whatever", "*"), false);
  for (const url of ["/markets", "/relayers", "/aardvark", "/config", "/orders", "/markets/relayer-news"]) {
    assert.equal(r(url, url), false, url);
  }
  assert.deepEqual(corsOriginFor({ url: "/aa/bundler" }, ["https://a"]), ["https://a"]);
  assert.equal(corsOriginFor({ url: "/markets" }, ["https://a"]), true);
});

async function app(env: Record<string, string | undefined> = {}) {
  const a = Fastify();
  registerCors(a, env);
  for (const [method, url] of [
    ["GET", "/markets"],
    ["GET", "/config"],
    ["GET", "/relayer/status"],
    ["POST", "/relayer/7702/setup"],
    ["POST", "/relayer/safe/create"],
    ["POST", "/aa/paymaster"],
    ["POST", "/aa/bundler"],
    ["POST", "/orders"],
  ] as const) {
    a.route({ method, url, handler: async () => ({ ok: true }) });
  }
  await a.ready();
  return a;
}

const preflight = (url: string, origin: string) => ({
  method: "OPTIONS" as const,
  url,
  headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type" },
});

test("public routes keep echoing any Origin (reads and the order route)", async () => {
  const a = await app();
  for (const [method, url] of [["GET", "/markets"], ["GET", "/config"], ["POST", "/orders"]] as const) {
    const r = await a.inject({ method, url, headers: { origin: EVIL }, payload: method === "POST" ? {} : undefined });
    assert.equal(r.headers["access-control-allow-origin"], EVIL, `${method} ${url}`);
  }
  const pre = await a.inject(preflight("/markets", EVIL));
  assert.equal(pre.statusCode, 204);
  assert.equal(pre.headers["access-control-allow-origin"], EVIL);
  await a.close();
});

test("/relayer/* and /aa/*: a foreign Origin gets no Access-Control-Allow-Origin, on the request and on the preflight", async () => {
  const a = await app();
  for (const url of ["/relayer/7702/setup", "/relayer/safe/create", "/aa/paymaster", "/aa/bundler", "/%72elayer/7702/setup"]) {
    const post = await a.inject({ method: "POST", url, headers: { origin: EVIL }, payload: {} });
    assert.equal(post.headers["access-control-allow-origin"], undefined, `POST ${url}`);
    assert.match(String(post.headers.vary ?? ""), /Origin/i, "Vary: Origin, so a cache keeps the answers apart");
    const pre = await a.inject(preflight(url, EVIL));
    assert.equal(pre.headers["access-control-allow-origin"], undefined, `OPTIONS ${url}`);
  }
  const status = await a.inject({ method: "GET", url: "/relayer/status", headers: { origin: EVIL } });
  assert.equal(status.headers["access-control-allow-origin"], undefined, "GET /relayer/status too");
  await a.close();
});

test("/relayer/* and /aa/*: an allowlisted Origin is echoed, with the preflight's methods and headers", async () => {
  const a = await app();
  for (const origin of DEFAULT_WEB_ORIGINS) {
    const post = await a.inject({ method: "POST", url: "/aa/paymaster", headers: { origin }, payload: {} });
    assert.equal(post.headers["access-control-allow-origin"], origin);
  }
  const pre = await a.inject(preflight("/relayer/7702/setup", WEB));
  assert.equal(pre.statusCode, 204);
  assert.equal(pre.headers["access-control-allow-origin"], WEB);
  assert.match(String(pre.headers["access-control-allow-methods"]), /POST/);
  assert.equal(pre.headers["access-control-allow-headers"], "content-type");
  // No Origin header (curl, server-to-server like the web's /backend proxy): served, no CORS header.
  const plain = await a.inject({ method: "POST", url: "/relayer/7702/setup", payload: {} });
  assert.equal(plain.statusCode, 200);
  assert.equal(plain.headers["access-control-allow-origin"], undefined);
  await a.close();
});

test("VEREX_WEB_ORIGINS replaces the defaults: the prod web origin in, the dev servers out", async () => {
  const PROD = "https://verex.jaylabs.xyz";
  const a = await app({ VEREX_WEB_ORIGINS: `${PROD}/` });
  const ok = await a.inject({ method: "POST", url: "/relayer/safe/create", headers: { origin: PROD }, payload: {} });
  assert.equal(ok.headers["access-control-allow-origin"], PROD);
  const dev = await a.inject({ method: "POST", url: "/relayer/safe/create", headers: { origin: WEB }, payload: {} });
  assert.equal(dev.headers["access-control-allow-origin"], undefined);
  // Public reads are unaffected by the list.
  const read = await a.inject({ method: "GET", url: "/markets", headers: { origin: WEB } });
  assert.equal(read.headers["access-control-allow-origin"], WEB);
  await a.close();
});
