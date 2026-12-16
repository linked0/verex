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

// Address hygiene: writers store checksummed, compares ignore case.
export {
  checksumAddress,
  checksumAddressOrNull,
  addressKey,
  isSameAddress,
} from "./address";

// Smart wallets (design A 7702, B Safe, C 4337): fork contract addresses and
// the 7702 code checks.
export {
  DELEGATOR_7702,
  DELEGATION_MANAGER,
  ENTRY_POINT_07,
  HYBRID_IMPL,
  SIMPLE_FACTORY,
  ENFORCERS,
  SAFE_L2_130,
  SAFE_FALLBACK_130,
  MULTISEND_CALL_ONLY_130,
  DESIGNATOR_PREFIX,
  designatorFor,
  delegateOf,
  isAllowedEoaCode,
} from "./smart-account";

// ERC-7710 delegations (hand-encoded; golden-tested against the MetaMask kit).
export {
  ROOT_AUTHORITY,
  MODE_SINGLE_DEFAULT,
  DELEGATION_TYPES,
  DELEGATION_TYPEHASH,
  CAVEAT_TYPEHASH,
  DELEGATION_DOMAIN_NAME,
  DELEGATION_DOMAIN_VERSION,
  DelegationManagerAbi,
  allowedTargetsCaveat,
  allowedMethodsCaveat,
  valueLteCaveat,
  exactCalldataCaveat,
  allowedCalldataCaveat,
  buildTemplate,
  executionFor,
  templateMismatch,
  isExpectedTemplate,
  delegationTypedData,
  hashDelegation,
  encodeDelegations,
  encodeExecutionSingle,
  encodeRedeemDelegations,
  type Caveat,
  type Delegation,
  type SignedDelegation,
  type Execution,
  type DelegationTemplateKind,
  type DelegationTemplateParams,
  type ExecutionParams,
} from "./delegation";

// Polymarket-style Safe (signature type 2).
export {
  VerexSafeFactoryAbi,
  SafeAbi,
  MultiSendAbi,
  SAFE_FACTORY_DOMAIN_NAME,
  CREATE_PROXY_TYPES,
  CREATE_PROXY_TYPEHASH,
  createProxyTypedData,
  signatureToVrs,
  SAFE_TX_TYPES,
  SAFE_TX_TYPEHASH,
  SAFE_DOMAIN_TYPEHASH,
  buildSafeTx,
  safeTxTypedData,
  encodeExecTransaction,
  encodeMultiSendTransactions,
  encodeMultiSend,
  type SafeTx,
  type MultiSendCall,
} from "./safe";

// Contract-call helpers
export { ExchangeRevertError } from "./exchange";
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
  VerexCTFExchangeAbi,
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
