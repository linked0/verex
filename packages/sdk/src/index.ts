// Public surface for @verex/sdk.
//
// Layered design:
//   - Types: Order, Side, SignatureType, OrderDomain, ClientConfig
//   - Chain: account derivation + viem client construction from an explicit
//     `AccountConfig` — no env-var reading here, that's each consumer's own
//     call (see packages/api/src/chain.ts and packages/cli/src/clients.ts).
//   - Flat helpers: `signOrder`, `hashOrder`, `getConditionId`, plus thin
//     wrappers around CTFExchange / IConditionalTokens / JUSD. Useful
//     for one-off calls and tests.
//   - Small clients: `createCTClient`, `createExchangeClient`,
//     `createJusdClient` pre-bind an address + viem clients. Useful when
//     the same address gets passed around (CLI, MM agent).

export * from "./types";
export * from "./chain";

// Off-chain primitives
export { getConditionId } from "./conditions";
export {
  signOrder,
  hashOrder,
  recoverOrderSigner,
  orderTypedData,
  limitAmountsE6,
  ORDER_TYPES,
  domainOf,
} from "./orders";
export {
  CANCEL_ORDER_TYPES,
  CANCEL_DEADLINE_MAX_SEC,
  cancelOrderTypedData,
  signCancelOrder,
  recoverCancelSigner,
  type CancelOrderMessage,
} from "./cancel";

// Contract-call helpers
export * as ct from "./ct";
export * as exchange from "./exchange";
export * as jusd from "./jusd";

// Pre-bound clients
export {
  createCTClient,
  createExchangeClient,
  createJusdClient,
  type CTClient,
  type ExchangeClient,
  type JusdClient,
} from "./clients";

// ABIs (escape hatch for callers that need raw contract access)
export {
  CTFExchangeAbi,
  IConditionalTokensAbi,
  JUSDAbi,
  UmaCtfAdapterAbi,
} from "./abis";

// UMA oracle adapter — optional per-market resolver (see src/uma.ts).
export {
  createUmaAdapterClient,
  buildAncillaryData,
  umaQuestionId,
  umaConditionId,
  UMA_YES,
  UMA_NO,
  UMA_UNRESOLVABLE,
  UMA_SEPOLIA,
  type UmaAdapterClient,
  type UmaQuestion,
} from "./uma";

// Oracle-side lifecycle (propose/dispute, and the mock jury's vote/finalize).
export {
  createUmaOracleClient,
  UMA_REQUEST_STATES,
  type UmaOracleClient,
  type UmaOracleRequest,
  type UmaRequestState,
  type RequestKey,
} from "./uma-oracle";
export { MockOptimisticOracleV2Abi } from "./abis";
