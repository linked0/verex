// Relayer HTTP surface and RELAY job dispatch (dec-02-smart-wallets-spec.md
// §2.6, WP9b).
//
//   - GET /relayer/status: the relayer's address, switch, limits and budget.
//   - Each kind module adds its own routes through register(app):
//     kind-7702.ts (WP11), kind-safe.ts (WP12), kind-aa.ts (WP13).
//   - dispatchRelayJob: the RELAY handler (registered on the relayer lane in
//     relayer/index.ts) hands each job to its kind's handleRelayJob.
//
// RELAY job results (§7 item 13): CONFIRMED carries the kind's result, which
// always has a top-level `txHash` (what the web's waitForJob reads), plus
// `kind` and `action`; FAILED carries `error` and, when a tx went out, the
// `txHash` relaySend stored. Bigints are decimal strings.

import type { ChainJob } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { makePublicClient } from "../chain";
import * as k7702 from "./kind-7702";
import * as kAa from "./kind-aa";
import * as kSafe from "./kind-safe";
import { RELAY_KINDS, RelayError, toJsonSafe, type RelayKind } from "./policy";
import { relayerSummary, type RelayJobCtx, type RelayPayload } from "./send";

interface KindModule {
  register(app: FastifyInstance): void;
  handleRelayJob(payload: RelayPayload, ctx: RelayJobCtx): Promise<Record<string, unknown>>;
}

const KINDS: Record<RelayKind, KindModule> = {
  "7702": k7702,
  safe: kSafe,
  "4337": kAa,
};

/// GET /relayer/status body. Wei amounts are decimal strings.
export async function relayerStatus() {
  const s = await relayerSummary();
  let balanceWei: string | null = null;
  if (s.address) {
    try {
      balanceWei = (await makePublicClient().getBalance({ address: s.address })).toString();
    } catch {
      balanceWei = null; // node unreachable: the rest still answers
    }
  }
  return {
    enabled: s.enabled,
    address: s.address,
    reason: s.reason,
    localNode: s.localNode,
    kinds: RELAY_KINDS,
    ratePerMin: s.ratePerMin,
    // Sponsored actions per owner per rolling 24 hours (VEREX_RELAYER_SUBJECT_DAILY).
    subjectDaily: s.subjectDaily,
    dailyBudgetWei: s.dailyBudgetWei.toString(),
    dailyBudgetLeftWei: s.dailyBudgetLeftWei.toString(),
    spent24hWei: s.spent24hWei.toString(),
    // What each kind has left of its share (relayer/policy.ts KIND_BUDGET_PCT).
    kindBudgetLeftWei: Object.fromEntries(Object.entries(s.kindBudgetLeftWei).map(([k, v]) => [k, v.toString()])),
    balanceWei,
  };
}

/// Mount GET /relayer/status and every kind's routes. Call once, before listen.
export function registerRelayerRoutes(app: FastifyInstance) {
  app.get("/relayer/status", async (req, reply) => {
    try {
      return await relayerStatus();
    } catch (e: any) {
      req.log.error(e);
      return reply.status(500).send({ error: e?.message ?? "relayer status failed" });
    }
  });
  for (const kind of RELAY_KINDS) KINDS[kind].register(app);
}

function isRelayKind(v: unknown): v is RelayKind {
  return typeof v === "string" && (RELAY_KINDS as readonly string[]).includes(v);
}

/// The RELAY job handler: route to the payload's kind. An unknown kind is a
/// refusal (no retry). The result is stored as plain JSON with `kind` and
/// `action` added.
export async function dispatchRelayJob(job: ChainJob): Promise<unknown> {
  const payload = job.payload as unknown as RelayPayload;
  if (!payload || typeof payload !== "object" || !isRelayKind(payload.kind)) {
    throw new RelayError("rejected", `RELAY job ${job.id} has no known kind`);
  }
  const result = await KINDS[payload.kind].handleRelayJob(payload, { jobId: job.id, attempts: job.attempts });
  return toJsonSafe({ kind: payload.kind, action: payload.action, ...result });
}
