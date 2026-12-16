// Trading preflight (P3, dec-02-smart-wallets-spec.md §9): before the API
// takes an order or relays a transaction, check that the contracts it would
// call have code on this chain. Prod served `tradingEnabled: true` for days
// after a devnet reset had wiped its jUSD, CTF and exchange (§9.0); an order
// against those can never settle.
//
//   - preflightTargets(chain): what is checked — jUSD, the CTF, the legacy
//     exchange, exchange B and the Safe factory when set, and the 7702
//     DeleGator and DelegationManager where smart accounts are offered;
//   - checkCode(targets, readCode): one eth_getCode per target, in parallel,
//     each given up on after PREFLIGHT_READ_TIMEOUT_MS: GET /config waits for
//     this, and viem alone would keep a node that accepts the connection but
//     never answers waiting for 41 s (4 tries of 10 s; measured 2026-12-16);
//   - makePreflight(): the same, cached (60 s; 5 s after a failed read), so
//     GET /config doesn't cost an RPC round per request, and concurrent
//     callers share one round. A new ChainConfig (a redeploy) is a new key, so
//     it is checked at once;
//   - tradingPreflight(chain): the process-wide cached instance over the
//     chain's public client (GET /config and the gate below);
//   - registerPreflightGate(app): POST /orders, POST /trade and every POST
//     /relayer/* answer 503 while the preflight fails.
//
// The code reader, the clock and the gate's chain loader are injected, so
// test/preflight.test.ts runs offline.

import type { FastifyInstance } from "fastify";
import { getAddress, type Address, type Hex } from "viem";
import { DELEGATION_MANAGER, DELEGATOR_7702 } from "@verex/sdk";
import { SMART_ACCOUNT_CHAIN_IDS, loadChain, type ChainCtx } from "./chain";

/// One address the preflight reads. `name` is the /config field the address
/// is served as (`jusd`, `exchanges.legacy`, `smartAccount.delegator`, …).
export interface PreflightTarget {
  name: string;
  address: Address;
}

export interface PreflightResult {
  /// Every target has code.
  ok: boolean;
  /// The targets without code, in preflightTargets' order.
  missing: PreflightTarget[];
  /// Only when the node didn't answer for some targets: those are in
  /// `missing` because their code couldn't be confirmed, not because it is
  /// known to be gone. Names the targets, never the RPC URL (it can carry a
  /// provider key).
  error?: string;
}

/// eth_getCode; viem's getCode answers undefined for an empty account.
export type CodeReader = (address: Address) => Promise<Hex | string | null | undefined>;

/// The ChainCtx fields the preflight reads.
export type PreflightChain = Pick<
  ChainCtx,
  "chainId" | "jusdAddr" | "ctfAddr" | "legacyExchangeAddr" | "exchange1271Addr" | "safeFactoryAddr"
>;

/// The contracts trading and relaying need on `chain`, named as /config
/// serves them.
export function preflightTargets(chain: PreflightChain): PreflightTarget[] {
  const t: PreflightTarget[] = [
    { name: "jusd", address: chain.jusdAddr },
    { name: "ctf", address: chain.ctfAddr },
    { name: "exchanges.legacy", address: chain.legacyExchangeAddr },
  ];
  if (chain.exchange1271Addr) t.push({ name: "exchanges.erc1271", address: chain.exchange1271Addr });
  if (chain.safeFactoryAddr) t.push({ name: "safeFactory", address: chain.safeFactoryAddr });
  if (SMART_ACCOUNT_CHAIN_IDS.has(chain.chainId)) {
    t.push({ name: "smartAccount.delegator", address: DELEGATOR_7702 });
    t.push({ name: "smartAccount.delegationManager", address: DELEGATION_MANAGER });
  }
  return t.map((x) => ({ name: x.name, address: getAddress(x.address) }));
}

function isEmptyCode(code: unknown): boolean {
  return code === undefined || code === null || code === "" || code === "0x";
}

/// `p`, or a rejection once `ms` have passed.
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

/// Read every target's code in parallel. Never throws, and never takes longer
/// than `timeoutMs`: a read that fails or doesn't answer in time puts its
/// target in `missing` and sets `error`.
export async function checkCode(
  targets: readonly PreflightTarget[],
  readCode: CodeReader,
  timeoutMs: number = PREFLIGHT_READ_TIMEOUT_MS,
): Promise<PreflightResult> {
  const reads = await Promise.all(
    targets.map(async (target) => {
      try {
        return { target, failed: false, empty: isEmptyCode(await within(readCode(target.address), timeoutMs)) };
      } catch {
        return { target, failed: true, empty: true };
      }
    }),
  );
  const missing = reads.filter((r) => r.empty).map((r) => r.target);
  const failed = reads.filter((r) => r.failed).map((r) => r.target.name);
  return {
    ok: missing.length === 0,
    missing,
    ...(failed.length > 0 ? { error: `the node did not answer eth_getCode for ${failed.join(", ")}` } : {}),
  };
}

export interface PreflightOptions {
  /// How long an answer is reused (default 60 s).
  ttlMs?: number;
  /// How long an answer with a failed read is reused (default 5 s), so a node
  /// blip doesn't pause trading for a whole minute.
  errorTtlMs?: number;
  /// How long one round may wait for the node (default 5 s).
  readTimeoutMs?: number;
  now?: () => number;
}

export const PREFLIGHT_TTL_MS = 60_000;
export const PREFLIGHT_ERROR_TTL_MS = 5_000;
export const PREFLIGHT_READ_TIMEOUT_MS = 5_000;

/// A cached preflight: the answer for the same chain and targets is reused
/// for `ttlMs`, and callers that arrive while a check is running wait for that
/// one instead of starting their own.
export function makePreflight(opts: PreflightOptions = {}) {
  const ttl = opts.ttlMs ?? PREFLIGHT_TTL_MS;
  const errorTtl = opts.errorTtlMs ?? PREFLIGHT_ERROR_TTL_MS;
  const now = opts.now ?? Date.now;
  let entry: { key: string; expires: number; pending: Promise<PreflightResult> } | null = null;
  return async function preflight(chain: PreflightChain, readCode: CodeReader): Promise<PreflightResult> {
    const targets = preflightTargets(chain);
    const key = JSON.stringify([chain.chainId, targets]);
    if (entry && entry.key === key && now() < entry.expires) return entry.pending;
    // Shared while in flight; its lifetime starts once it has answered.
    const mine = { key, expires: Number.POSITIVE_INFINITY, pending: checkCode(targets, readCode, opts.readTimeoutMs) };
    entry = mine;
    const result = await mine.pending;
    if (entry === mine) mine.expires = now() + (result.error ? errorTtl : ttl);
    return result;
  };
}

const livePreflight = makePreflight();

/// The process-wide preflight for `chain` (eth_getCode through its public
/// client), cached as makePreflight describes.
export function tradingPreflight(chain: ChainCtx): Promise<PreflightResult> {
  return livePreflight(chain, (address) => chain.publicClient.getCode({ address }));
}

// ── The gate ────────────────────────────────────────────────────────────────

/// Routes that take an order or make the relayer spend gas. `route` is the
/// matched route pattern (req.routeOptions.url), so an encoded path such as
/// /%72elayer/… is matched by what it routes to.
export function needsPreflight(method: string, route: string | undefined): boolean {
  if (method !== "POST" || !route) return false;
  return route === "/orders" || route === "/trade" || route.startsWith("/relayer/");
}

/// The 503 body while the preflight fails. `code: "disabled"` is what the
/// web's relayErrorKind already maps; the message must not say "budget"
/// (relayErrorKind would read that as budgetExhausted).
export function preflightRefusal(chainId: number, p: PreflightResult) {
  const list = p.missing.map((m) => `${m.name} ${m.address}`).join(", ");
  return {
    error: p.error
      ? `trading is paused: ${p.error} on chain ${chainId} (missing or unconfirmed: ${list})`
      : `trading is paused: no contract code on chain ${chainId} at ${list} — the contracts must be redeployed`,
    code: "disabled" as const,
    preflight: p,
  };
}

export interface PreflightGateDeps {
  loadChain(): Promise<ChainCtx>;
  preflight(chain: ChainCtx): Promise<PreflightResult>;
}

/// Answer 503 on the needsPreflight routes while the preflight fails. A
/// preHandler, so CORS (onRequest) has already run and a browser can read the
/// refusal. No ChainConfig, or chain id 0: the route answers as it always did.
export function registerPreflightGate(
  app: FastifyInstance,
  deps: PreflightGateDeps = { loadChain, preflight: tradingPreflight },
): void {
  app.addHook("preHandler", async (req, reply) => {
    if (!needsPreflight(req.method, req.routeOptions.url)) return;
    let chain: ChainCtx;
    try {
      chain = await deps.loadChain();
    } catch {
      return;
    }
    if (chain.chainId === 0) return;
    const p = await deps.preflight(chain);
    if (!p.ok) return reply.status(503).send(preflightRefusal(chain.chainId, p));
  });
}
