// CORS per route (P3, D4; the delegator fix from smart-wallets-maps/
// wave4-digest.md). Public reads keep `origin: true`: any page may read the
// markets. The value-spending routes do not: /relayer/* makes the relayer pay
// gas and /aa/* makes the paymaster sign sponsorships, so there the API echoes
// only the web origins in VEREX_WEB_ORIGINS. A page anywhere else can no
// longer pass the preflight for, or read the answer of, a request that spends
// the relayer's budget from a visitor's browser.
//
// The web itself needs no CORS for these: its browser calls go through its
// same-origin /backend proxy. The allowlist is for pages that call the API
// directly (local dev, and the web's own origin if a deploy ever does).
//
// Which routes are restricted is decided on the matched route pattern AND on
// the decoded request path: Fastify routes /%72elayer/… to /relayer/…, and an
// OPTIONS preflight matches the catch-all `*` route, whose pattern says
// nothing. A path that doesn't decode counts as restricted.

import cors from "@fastify/cors";
import type { FastifyInstance } from "fastify";

/// Used when VEREX_WEB_ORIGINS is unset or empty: the web dev server (:3000,
/// both host spellings) and the verification server (:3011).
export const DEFAULT_WEB_ORIGINS: readonly string[] = [
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:3011",
];

/// VEREX_WEB_ORIGINS (comma-separated origins), or DEFAULT_WEB_ORIGINS when it
/// is unset or blank. Entries are trimmed and lose trailing slashes (a
/// browser's Origin header never has one). "*" is dropped: a wildcard would
/// undo the allowlist, so a value of only "*" admits no origin at all.
export function webOrigins(env: Record<string, string | undefined> = process.env): string[] {
  const raw = env.VEREX_WEB_ORIGINS?.trim();
  if (!raw) return [...DEFAULT_WEB_ORIGINS];
  const list = raw
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter((s) => s.length > 0 && s !== "*");
  return [...new Set(list)];
}

const RESTRICTED = /^\/(relayer|aa)(\/|$)/i;

/// The request path without the query, percent-decoded, with repeated
/// slashes folded; null when it doesn't decode.
function decodedPath(url: string): string | null {
  const path = url.split("?")[0] ?? "";
  try {
    return decodeURIComponent(path).replace(/\/{2,}/g, "/");
  } catch {
    return null;
  }
}

/// Whether the request is for /relayer/* or /aa/*: by the matched route, or
/// by the decoded path (see the file comment).
export function isRestrictedRequest(req: { url: string; routeOptions?: { url?: string } }): boolean {
  const route = req.routeOptions?.url;
  if (route && RESTRICTED.test(route)) return true;
  const path = decodedPath(req.url);
  return path === null || RESTRICTED.test(path);
}

/// The `origin` option for this request: the allowlist on /relayer/* and
/// /aa/*, any origin elsewhere.
export function corsOriginFor(
  req: { url: string; routeOptions?: { url?: string } },
  allowlist: readonly string[],
): true | string[] {
  return isRestrictedRequest(req) ? [...allowlist] : true;
}

/// Register @fastify/cors with the per-request policy. The allowlist is read
/// once, at boot.
export function registerCors(app: FastifyInstance, env: Record<string, string | undefined> = process.env): void {
  const allowlist = webOrigins(env);
  app.register(cors, {
    delegator: (req, cb) => cb(null, { origin: corsOriginFor(req, allowlist) }),
  });
}
