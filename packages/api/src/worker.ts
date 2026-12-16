// ChainJob worker — the async half of the trading API.
//
// Every endpoint answers from the DB immediately; on-chain work (settling
// matched orders, reporting payouts, redeeming, batch market creation) is
// queued as a ChainJob row and executed here. Execution is STRICTLY SERIAL
// within a lane on purpose: every tx in a lane is sent by the same key (or a
// server-held demo key), so a single lane doubles as nonce management — no
// races, no gap stalls. Throughput is bounded by the chain anyway.
//
// Lanes (smart wallets, spec §2.6 and §8 item 4): the "operator" lane runs
// SETTLE_MATCH, RESOLVE, REDEEM and CREATE_GROUP as before; the "relayer" lane
// runs RELAY jobs, sent by the relayer's own key, so a slow relay never holds
// up settlement and the two keys never share a nonce sequence. Each lane is
// its own serial loop with its own `draining` flag and its own stuck-job
// recovery, and claims only the job types registered to it. A lane exists
// once a handler is registered to it — so the relayer lane appears in the
// same save that registers RELAY — and a job type nobody registered is never
// claimed (it waits, rather than being failed as "no handler" by a process
// that predates its handler).
//
// Jobs are claimed atomically (updateMany PENDING→RUNNING guarded on the
// count), so even a second accidental process can't double-execute — the
// flaw we found in the reference project's queue.

import type { ChainJob, ChainJobType, Prisma } from "@prisma/client";
import { prisma } from "./db";

export type WorkerLane = "operator" | "relayer";

export interface JobHandler {
  /// The resolved value is stored as the job's result. A handler may also
  /// write `result` itself while it runs (progress, a broadcast tx hash); the
  /// worker keeps that on a retry or a failure, and on success when `run`
  /// resolves to undefined.
  run: (job: ChainJob) => Promise<unknown>;
  /// Called once when the job fails terminally (attempts exhausted, or an
  /// error with `retryable === false`) — compensate here (reverse DB fills,
  /// flip statuses). `cause` is the thrown error itself. Must not throw.
  onFailed?: (job: ChainJob, error: string, cause?: unknown) => Promise<void>;
}

interface Registration {
  handler: JobHandler;
  lane: WorkerLane;
}

const handlers = new Map<ChainJobType, Registration>();
/// Per-lane serial-loop state. A lane is created by its first registration.
const lanes = new Map<WorkerLane, { draining: boolean }>();

export function registerHandler(
  type: ChainJobType,
  handler: JobHandler,
  opts: { lane?: WorkerLane } = {},
) {
  const lane = opts.lane ?? "operator";
  handlers.set(type, { handler, lane });
  if (!lanes.has(lane)) lanes.set(lane, { draining: false });
}

/// The job types a lane claims: exactly those registered to it.
function laneTypes(lane: WorkerLane): ChainJobType[] {
  return [...handlers].filter(([, r]) => r.lane === lane).map(([type]) => type);
}

/// Enqueue + wake the worker. Returns the job id (hand it to the client for
/// GET /jobs/:id polling).
export async function enqueueJob(type: ChainJobType, payload: unknown, maxAttempts = 3): Promise<string> {
  const job = await prisma.chainJob.create({
    data: { type, payload: payload as object, maxAttempts },
  });
  wake();
  return job.id;
}

const TICK_MS = 1_000;
const STUCK_RUNNING_MS = 2 * 60_000; // crash recovery: RUNNING older than this re-queues
const BACKOFF_BASE_S = 5; // 5s → 25s → 125s

let timer: NodeJS.Timeout | null = null;

export function startWorker() {
  if (timer) return;
  timer = setInterval(() => wake(), TICK_MS);
  timer.unref?.(); // don't hold the process open on shutdown
  wake();
}

export function stopWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

/// Immediate processing (called after enqueue) — the interval is a fallback.
/// Wakes every lane; a lane with nothing due returns at once.
export function wake() {
  for (const lane of lanes.keys()) void drain(lane);
}

async function drain(lane: WorkerLane) {
  const state = lanes.get(lane);
  if (!state || state.draining) return; // one loop per lane
  state.draining = true;
  try {
    const types = laneTypes(lane);
    if (types.length === 0) return;
    await recoverStuck(types);
    // Keep pulling until this lane's due queue is empty.
    for (;;) {
      const job = await claimNext(types);
      if (!job) break;
      await runJob(job);
    }
  } catch (e) {
    console.error(`worker drain error (${lane} lane):`, e);
  } finally {
    state.draining = false;
  }
}

async function recoverStuck(types: ChainJobType[]) {
  await prisma.chainJob.updateMany({
    where: {
      type: { in: types },
      status: "RUNNING",
      claimedAt: { lt: new Date(Date.now() - STUCK_RUNNING_MS) },
    },
    data: { status: "PENDING", claimedAt: null },
  });
}

async function claimNext(types: ChainJobType[]): Promise<ChainJob | null> {
  for (;;) {
    const candidate = await prisma.chainJob.findFirst({
      where: { type: { in: types }, status: "PENDING", runAfter: { lte: new Date() } },
      orderBy: { createdAt: "asc" },
    });
    if (!candidate) return null;
    // Atomic claim: only one caller can flip PENDING→RUNNING.
    const claimed = await prisma.chainJob.updateMany({
      where: { id: candidate.id, type: { in: types }, status: "PENDING" },
      data: { status: "RUNNING", claimedAt: new Date() },
    });
    if (claimed.count === 1) return prisma.chainJob.findUnique({ where: { id: candidate.id } });
    // Lost the race — try the next one.
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/// The result as the handler left it in the row (it may have written one
/// while running), re-read after `run` so a mid-run write is not lost.
async function storedResult(jobId: string): Promise<Record<string, unknown>> {
  const row = await prisma.chainJob.findUnique({ where: { id: jobId }, select: { result: true } });
  return isRecord(row?.result) ? row!.result : {};
}

async function runJob(job: ChainJob) {
  const registration = handlers.get(job.type);
  if (!registration) {
    // Unreachable through claimNext (it only claims registered types); kept
    // so a direct caller can't run an unhandled job silently.
    await prisma.chainJob.update({
      where: { id: job.id },
      data: { status: "FAILED", result: { error: `no handler for ${job.type}` } },
    });
    return;
  }
  const { handler } = registration;
  try {
    const value = await handler.run(job);
    let result: unknown = value;
    if (result === undefined) {
      const kept = await storedResult(job.id);
      result = Object.keys(kept).length > 0 ? kept : { ok: true };
    }
    await prisma.chainJob.update({
      where: { id: job.id },
      data: { status: "CONFIRMED", result: result as Prisma.InputJsonValue },
    });
  } catch (e: any) {
    const error = e?.shortMessage ?? e?.message ?? String(e);
    const attempts = job.attempts + 1;
    const kept = await storedResult(job.id).catch(() => ({}));
    // `retryable === false` (e.g. a fault SETTLE_MATCH pinned on the taker, a
    // relay request the policy refuses): retrying cannot change the answer.
    const retryable = e?.retryable !== false;
    if (retryable && attempts < job.maxAttempts) {
      const delayS = BACKOFF_BASE_S ** attempts; // 5, 25, 125
      await prisma.chainJob.update({
        where: { id: job.id },
        data: {
          status: "PENDING",
          attempts,
          runAfter: new Date(Date.now() + delayS * 1_000),
          result: { ...kept, lastError: error } as Prisma.InputJsonValue,
        },
      });
      console.warn(`job ${job.id} (${job.type}) attempt ${attempts} failed, retrying in ${delayS}s: ${error}`);
    } else {
      await prisma.chainJob.update({
        where: { id: job.id },
        data: { status: "FAILED", attempts, result: { ...kept, error } as Prisma.InputJsonValue },
      });
      console.error(
        `job ${job.id} (${job.type}) failed ${retryable ? "terminally" : "without retry (not retryable)"}: ${error}`,
      );
      try {
        await handler.onFailed?.(job, error, e);
      } catch (compErr) {
        console.error(`job ${job.id} compensation failed:`, compErr);
      }
    }
  }
}
