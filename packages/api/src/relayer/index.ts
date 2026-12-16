// The relayer (dec-02-smart-wallets-spec.md T10, §2.6): one fresh key
// (VEREX_RELAYER_KEY, chain.ts), one RELAY worker lane, an allowlist per kind
// (policy.ts + kind-*.ts) and one shared rate limit and gas budget (send.ts).
//
// Importing this module registers the RELAY handler on the "relayer" lane.
// worker.ts creates a lane on its first registration, so the lane and its
// handler appear in the same load (§8 item 4): no process ever has a relayer
// lane without RELAY, or RELAY rows claimed by a process without the handler.

import { registerHandler } from "../worker";
import { dispatchRelayJob } from "./routes";

export { registerRelayerRoutes, relayerStatus } from "./routes";
export { relayerSummary, relayPrecheck, enqueueRelay, relaySend, replyRelayError } from "./send";
export type { RelayPayload, RelayRequest, RelaySendArgs, RelaySendResult, RelayJobCtx } from "./send";

registerHandler("RELAY", { run: dispatchRelayJob }, { lane: "relayer" });
