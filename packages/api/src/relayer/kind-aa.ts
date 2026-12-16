// Relayer kind "4337" (dec-02-smart-wallets-spec.md §2.5, §2.6, §3 WP13):
// design C's HTTP surface and its self-relay jobs.
//
//   POST /aa/paymaster  ERC-7677 (aa-paymaster.ts): pm_getPaymasterStubData,
//                       pm_getPaymasterData.
//   POST /aa/bundler    the bundler proxy (aa-bundler.ts): a fixed JSON-RPC
//                       method list, forwarded to VEREX_BUNDLER_URL, or answered
//                       here when VEREX_AA_MODE=self-relay (T19).
//
// Both answer JSON-RPC (HTTP 200, refusals as `error` members with the
// relayer's code in error.data.code). They are live only against a loopback
// node with a recorded paymaster, like /config.aa.
//
// handleRelayJob runs the self-relay RELAY jobs (action "handleOps") on the
// relayer lane: re-check the op (allowlist, gas and fee caps — checkSendable),
// refuse an op another job already CONFIRMED, then relaySend
// EntryPoint.handleOps([op], relayer) — the only place a 4337 op is sent by
// Verex's own key, and always inside a RELAY job (relaySend is the relayer
// key's nonce manager).

import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { Address, Hex } from "viem";
import { ENTRY_POINT_07, isSameAddress } from "@verex/sdk";
import { prisma } from "../db";
import { makePublicClient, relayerAddress } from "../chain";
import { AaRpcError, handleJsonRpc, parseRpcUserOp, paymasterRpc, userOpHashOf, type AaDeps } from "../aa-paymaster";
import { bundlerRpc, checkSendable, defaultBundlerDeps, handleOpsCalldata, userOpOutcome, type BundlerDeps } from "../aa-bundler";
import { MAX_GAS_HANDLE_OPS, RelayError } from "./policy";
import { relaySend, type RelayJobCtx, type RelayPayload, type RelaySendArgs, type RelaySendResult } from "./send";

function logRefusal(log: FastifyBaseLogger, route: string, method: string, e: unknown) {
  if (e instanceof RelayError || e instanceof AaRpcError) {
    log.info({ route, method, refusal: e.message }, "aa: refused");
  } else {
    log.error({ route, method, err: e instanceof Error ? e.message : String(e) }, "aa: failed");
  }
}

/// Mount /aa/paymaster and /aa/bundler. `deps` builds the dependencies per
/// request (tests pass fakes); the default reads Postgres, the node and env.
export function registerAaRoutes(app: FastifyInstance, deps: () => BundlerDeps = () => defaultBundlerDeps()): void {
  app.post("/aa/paymaster", async (req) => {
    const d: AaDeps = deps();
    return handleJsonRpc(req.body, (method, params) => paymasterRpc(method, params, d), (method, e) =>
      logRefusal(req.log, "/aa/paymaster", method, e),
    );
  });
  app.post("/aa/bundler", async (req) => {
    const d = deps();
    return handleJsonRpc(req.body, (method, params) => bundlerRpc(method, params, d), (method, e) =>
      logRefusal(req.log, "/aa/bundler", method, e),
    );
  });
}

export function register(app: FastifyInstance): void {
  registerAaRoutes(app);
}

/// A refusal inside a job fails it at once (no retry): RelayError as is,
/// JSON-RPC parameter errors as "rejected".
function asJobRefusal(e: unknown): unknown {
  if (e instanceof AaRpcError) return new RelayError("rejected", e.message);
  return e;
}

/// What a self-relay job reaches outside itself. The default is live
/// (Postgres, the node, the relayer key through relaySend); tests pass fakes.
export interface AaJobIo {
  deps: BundlerDeps;
  /// The tx an earlier attempt of this job already broadcast, if any.
  priorTxHash(jobId: string): Promise<Hex | null>;
  /// The relayer's address (handleOps' beneficiary), or null when it is off.
  beneficiary(): Address | null;
  send(args: RelaySendArgs): Promise<RelaySendResult>;
  receiptLogs(txHash: Hex): Promise<readonly { address: string; topics: readonly Hex[]; data: Hex; logIndex?: number | string | null }[]>;
}

function liveJobIo(): AaJobIo {
  return {
    deps: defaultBundlerDeps(),
    async priorTxHash(jobId) {
      const row = await prisma.chainJob.findUnique({ where: { id: jobId }, select: { result: true } });
      const h = (row?.result as { txHash?: unknown } | null)?.txHash;
      return typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h) ? (h as Hex) : null;
    },
    beneficiary: () => relayerAddress(),
    send: (args) => relaySend(args),
    async receiptLogs(txHash) {
      return (await makePublicClient().getTransactionReceipt({ hash: txHash })).logs;
    },
  };
}

/// Self-relay (T19): one RELAY job = one EntryPoint.handleOps([op], relayer).
export async function handleRelayJob(
  payload: RelayPayload,
  ctx: RelayJobCtx,
  io: AaJobIo = liveJobIo(),
): Promise<Record<string, unknown>> {
  if (payload.action !== "handleOps") {
    throw new RelayError("rejected", `relayer kind "4337" has no action ${JSON.stringify(payload.action)}`);
  }
  const body = (payload.body ?? {}) as { userOp?: unknown; userOpHash?: unknown };
  const deps = io.deps;

  let op;
  let userOpHash: Hex;
  try {
    op = parseRpcUserOp(body.userOp);
    const chain = await deps.chain();
    userOpHash = userOpHashOf(op, chain.chainId);
  } catch (e) {
    throw asJobRefusal(e);
  }
  if (typeof body.userOpHash !== "string" || body.userOpHash.toLowerCase() !== userOpHash) {
    throw new RelayError("rejected", "the queued UserOperation does not match its userOpHash");
  }

  // Re-check unless an earlier attempt already broadcast: relaySend then only
  // waits on that tx, and the account may already be deployed by it.
  const broadcast = (await io.priorTxHash(ctx.jobId)) !== null;
  if (!broadcast) {
    // Another job already mined this op (a duplicate queued in a race): never
    // spend relayer gas on it again.
    const other = await deps.relayJobFor(userOpHash);
    if (other && other.id !== ctx.jobId && other.status === "CONFIRMED") {
      throw new RelayError("rejected", `UserOperation ${userOpHash} was already relayed by job ${other.id}`);
    }
    try {
      // The allowlist, and the gas and fee caps against the node's fees now.
      const s = await checkSendable([body.userOp, ENTRY_POINT_07], deps);
      if (!isSameAddress(s.owner, payload.subject)) {
        throw new RelayError("rejected", "the queued UserOperation's owner is not the job's subject");
      }
    } catch (e) {
      throw asJobRefusal(e);
    }
  }

  const beneficiary = io.beneficiary();
  if (!beneficiary) throw new RelayError("disabled", "the relayer is off (VEREX_RELAYER_KEY), so self-relay cannot send handleOps");
  const sent = await io.send({
    kind: "4337",
    subject: payload.subject,
    request: { to: ENTRY_POINT_07, data: handleOpsCalldata(op, beneficiary) },
    maxGas: MAX_GAS_HANDLE_OPS,
    jobId: ctx.jobId,
  });
  if (sent.status !== "success") throw new RelayError("rejected", `handleOps ${sent.txHash} reverted`);

  const out = userOpOutcome(await io.receiptLogs(sent.txHash), userOpHash);
  if (out) {
    await deps.ledger
      .reconcile(userOpHash, { gasCostWei: out.actualGasCost, gasUsed: out.actualGasUsed })
      .catch((e) => console.warn(`kind-aa: could not reconcile ${userOpHash}:`, e instanceof Error ? e.message : e));
  }
  return {
    txHash: sent.txHash,
    userOpHash,
    sender: op.sender,
    success: out?.success ?? null,
    actualGasCost: out?.actualGasCost ?? null,
    actualGasUsed: out?.actualGasUsed ?? null,
    resumed: sent.resumed,
  };
}
