import type { PublicClient, WalletClient } from "viem";
import * as ct from "./ct";
import * as exchange from "./exchange";
import * as jusd from "./jusd";
import type { Address, AgentLimit, Hex, Order } from "./types";

/// Thin client that pre-binds a PublicClient (+ optional WalletClient) and a
/// `ConditionalTokens` address. Forwards to the flat helpers in `./ct` and
/// `./jusd`. Use the flat helpers directly when one-off, or this client when
/// the same address gets passed around (CLI, MM agent).
export interface CTClient {
  address: Address;

  prepareCondition: (oracle: Address, questionId: Hex, slots: bigint) => Promise<Hex>;
  reportPayouts: (questionId: Hex, payouts: bigint[]) => Promise<Hex>;

  splitBinary: (collateral: Address, conditionId: Hex, amount: bigint) => Promise<Hex>;
  mergeBinary: (collateral: Address, conditionId: Hex, amount: bigint) => Promise<Hex>;
  redeem: (collateral: Address, conditionId: Hex, indexSets: bigint[]) => Promise<Hex>;
  setApprovalForAll: (operator: Address, approved: boolean) => Promise<Hex>;

  getBinaryPositionIds: (collateral: Address, conditionId: Hex) => Promise<{ yes: bigint; no: bigint }>;
  balanceOf: (account: Address, positionId: bigint) => Promise<bigint>;
  /// Many ids, one round-trip — see ct.balanceOfBatch1155.
  balanceOfBatch: (account: Address, positionIds: bigint[]) => Promise<bigint[]>;
  getPayoutDenominator: (conditionId: Hex) => Promise<bigint>;
  /// Binary conditions: index 0 = Yes, 1 = No.
  getPayoutNumerator: (conditionId: Hex, index: bigint) => Promise<bigint>;
}

export function createCTClient(args: {
  address: Address;
  publicClient: PublicClient;
  walletClient?: WalletClient;
}): CTClient {
  const { address, publicClient, walletClient } = args;
  const requireWallet = () => {
    if (!walletClient) throw new Error("walletClient required for write op");
    return walletClient;
  };

  return {
    address,

    prepareCondition: (oracle, questionId, slots) =>
      ct.prepareCondition(publicClient, requireWallet(), address, oracle, questionId, slots),
    reportPayouts: (questionId, payouts) =>
      ct.reportPayouts(publicClient, requireWallet(), address, questionId, payouts),

    splitBinary: (collateral, conditionId, amount) =>
      ct.splitBinaryPosition(publicClient, requireWallet(), address, collateral, conditionId, amount),
    mergeBinary: (collateral, conditionId, amount) =>
      ct.mergeBinaryPosition(publicClient, requireWallet(), address, collateral, conditionId, amount),
    redeem: (collateral, conditionId, indexSets) =>
      ct.redeemPositions(publicClient, requireWallet(), address, collateral, conditionId, indexSets),
    setApprovalForAll: (operator, approved) =>
      ct.setApprovalForAll(publicClient, requireWallet(), address, operator, approved),

    getBinaryPositionIds: (collateral, conditionId) =>
      ct.getBinaryPositionIds(publicClient, address, collateral, conditionId),
    balanceOf: (account, positionId) =>
      ct.balanceOf1155(publicClient, address, account, positionId),
    balanceOfBatch: (account, positionIds) =>
      ct.balanceOfBatch1155(publicClient, address, account, positionIds),
    getPayoutDenominator: (conditionId) =>
      ct.getPayoutDenominator(publicClient, address, conditionId),
    getPayoutNumerator: (conditionId, index) =>
      ct.getPayoutNumerator(publicClient, address, conditionId, index),
  };
}

/// Same pattern for `CTFExchange`.
export interface ExchangeClient {
  address: Address;

  registerToken: (yesTokenId: bigint, noTokenId: bigint, conditionId: Hex) => Promise<Hex>;
  addOperator: (operator: Address) => Promise<Hex>;
  fillOrder: (order: Order, fillAmount: bigint) => Promise<Hex>;
  matchOrders: (
    takerOrder: Order,
    makerOrders: Order[],
    takerFillAmount: bigint,
    makerFillAmounts: bigint[],
  ) => Promise<Hex>;
  cancelOrder: (order: Order) => Promise<Hex>;

  hashOrderViaContract: (order: Order) => Promise<Hex>;
  getDomainSeparator: () => Promise<Hex>;

  /// The maker's current exchange nonce (a new order must carry it).
  nonces: (account: Address) => Promise<bigint>;
  /// eth_call `validateOrder`; throws an `ExchangeRevertError` on a revert.
  validateOrder: (signedOrder: Order) => Promise<void>;
  /// The type-2 maker (Safe) for `owner`; reverts while no Safe factory is set.
  getSafeAddress: (owner: Address) => Promise<Address>;
  /// The Safe factory, or the zero address when Safe trading is off.
  getSafeFactory: () => Promise<Address>;
  isValidNonce: (account: Address, nonce: bigint) => Promise<boolean>;
  /// What `maker` still allows `agent`; rejects where agent orders don't exist.
  agentLimits: (maker: Address, agent: Address) => Promise<AgentLimit>;
}

export function createExchangeClient(args: {
  address: Address;
  publicClient: PublicClient;
  walletClient?: WalletClient;
}): ExchangeClient {
  const { address, publicClient, walletClient } = args;
  const requireWallet = () => {
    if (!walletClient) throw new Error("walletClient required for write op");
    return walletClient;
  };

  return {
    address,

    registerToken: (yesTokenId, noTokenId, conditionId) =>
      exchange.registerToken(publicClient, requireWallet(), address, yesTokenId, noTokenId, conditionId),
    addOperator: (operator) =>
      exchange.addOperator(publicClient, requireWallet(), address, operator),
    fillOrder: (order, fillAmount) =>
      exchange.fillOrder(publicClient, requireWallet(), address, order, fillAmount),
    matchOrders: (takerOrder, makerOrders, takerFillAmount, makerFillAmounts) =>
      exchange.matchOrders(
        publicClient,
        requireWallet(),
        address,
        takerOrder,
        makerOrders,
        takerFillAmount,
        makerFillAmounts,
      ),
    cancelOrder: (order) =>
      exchange.cancelOrder(publicClient, requireWallet(), address, order),

    hashOrderViaContract: (order) => exchange.hashOrderViaContract(publicClient, address, order),
    getDomainSeparator: () => exchange.getDomainSeparator(publicClient, address),

    nonces: (account) => exchange.nonces(publicClient, address, account),
    validateOrder: (signedOrder) => exchange.validateOrder(publicClient, address, signedOrder),
    getSafeAddress: (owner) => exchange.getSafeAddress(publicClient, address, owner),
    getSafeFactory: () => exchange.getSafeFactory(publicClient, address),
    isValidNonce: (account, nonce) => exchange.isValidNonce(publicClient, address, account, nonce),
    agentLimits: (maker, agent) => exchange.agentLimits(publicClient, address, maker, agent),
  };
}

/// Same pattern for `JUSD` (or any ERC-20 with `mint`).
export interface JusdClient {
  address: Address;
  balanceOf: (account: Address) => Promise<bigint>;
  allowance: (owner: Address, spender: Address) => Promise<bigint>;
  mint: (to: Address, amount: bigint) => Promise<Hex>;
  approve: (spender: Address, amount: bigint) => Promise<Hex>;
}

export function createJusdClient(args: {
  address: Address;
  publicClient: PublicClient;
  walletClient?: WalletClient;
}): JusdClient {
  const { address, publicClient, walletClient } = args;
  const requireWallet = () => {
    if (!walletClient) throw new Error("walletClient required for write op");
    return walletClient;
  };

  return {
    address,
    balanceOf: (account) => jusd.getBalance(publicClient, address, account),
    allowance: (owner, spender) => jusd.getAllowance(publicClient, address, owner, spender),
    mint: (to, amount) => jusd.mint(publicClient, requireWallet(), address, to, amount),
    approve: (spender, amount) => jusd.approve(publicClient, requireWallet(), address, spender, amount),
  };
}
