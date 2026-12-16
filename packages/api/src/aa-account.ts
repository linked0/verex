// The ERC-4337 trading account an owner EOA controls (design C, spec T12).
//
// A type-3 order's maker is a MetaMask HybridDeleGator proxy deployed by
// SimpleFactory with `deployParams [owner, [], [], []]` and `deploySalt "0x"`.
// Its address is a CREATE2 derivation, so it can be computed without touching
// the chain: the kit's `getCounterfactualAccountData` hashes the proxy
// creation code and the salt, nothing more. Intake uses it to check that the
// `owner` a type-3 order claims really controls the maker
// (`hybridAddressFor(owner) == maker`, spec §2.5).
//
// Why `getCounterfactualAccountData` and not `toMetaMaskSmartAccount`: the
// latter needs a client and posts usage analytics to MetaMask
// (`trackSmartAccountsKitFunctionCall`); this helper is pure CREATE2 math and
// tracks nothing. It was checked against the fork: owner anvil #1 derives
// `0x4663f3D1EB3d820dAE3335eB792ABE4E45e38c1b`, the deployed account (spec §8,
// "Assumptions the critic resolved").

import { getCounterfactualAccountData } from "@metamask/smart-accounts-kit/utils";
import type { Implementation } from "@metamask/smart-accounts-kit";
import { HYBRID_IMPL, SIMPLE_FACTORY, checksumAddress, type Address } from "@verex/sdk";

/// The kit's enum value for HybridDeleGator. Imported as a type only, so the
/// kit's main entry (bundler clients and the analytics module) never loads.
const HYBRID = "Hybrid" as Implementation.Hybrid;

/// Derived addresses never change for a given owner, so they are cached for
/// the life of the process, keyed by the lowercase owner.
const cache = new Map<string, Address>();

/// The counterfactual HybridDeleGator address for `owner` (any letter case),
/// checksummed. Offline; throws only on a malformed owner address.
export async function hybridAddressFor(owner: string): Promise<Address> {
  const eoa = checksumAddress(owner);
  const key = eoa.toLowerCase();
  const hit = cache.get(key);
  if (hit) return hit;
  const { address } = await getCounterfactualAccountData({
    factory: SIMPLE_FACTORY,
    implementations: { HybridDeleGatorImpl: HYBRID_IMPL } as Parameters<
      typeof getCounterfactualAccountData
    >[0]["implementations"],
    implementation: HYBRID,
    deployParams: [eoa, [], [], []],
    deploySalt: "0x",
  });
  const derived = checksumAddress(address);
  cache.set(key, derived);
  return derived;
}
