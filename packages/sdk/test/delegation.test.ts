// Golden test: the SDK's hand-encoded delegations must be byte-identical to
// @metamask/smart-accounts-kit@1.7.0 (a devDependency used only here).
//
// The kit sends usage analytics from createDelegation unless DO_NOT_TRACK is
// set; it reads the variable lazily on its first tracked call, so setting it
// before any test runs keeps this suite offline.
process.env.DO_NOT_TRACK = "1";

import { describe, expect, it } from "vitest";
import {
  decodeAbiParameters,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  isHex,
  maxUint256,
  pad,
  parseAbi,
  parseAbiParameters,
  recoverTypedDataAddress,
  zeroHash,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ExecutionMode,
  ROOT_AUTHORITY as KIT_ROOT_AUTHORITY,
  ScopeType,
  contracts,
  createDelegation,
  createExecution,
  getSmartAccountsEnvironment,
  signDelegation,
  type Delegation as KitDelegation,
} from "@metamask/smart-accounts-kit";
import {
  DELEGATION_TYPEHASH as KIT_DELEGATION_TYPEHASH,
  SIGNABLE_DELEGATION_TYPED_DATA,
  encodeDelegations as kitEncodeDelegations,
  encodeSingleExecution as kitEncodeSingleExecution,
  hashDelegation as kitHashDelegation,
  toDelegationStruct,
} from "@metamask/smart-accounts-kit/utils";

import {
  DELEGATION_MANAGER,
  DELEGATION_TYPEHASH,
  DELEGATOR_7702,
  DelegationManagerAbi,
  ENFORCERS,
  ENTRY_POINT_07,
  HYBRID_IMPL,
  MODE_SINGLE_DEFAULT,
  ROOT_AUTHORITY,
  SIMPLE_FACTORY,
  buildTemplate,
  delegateOf,
  delegationTypedData,
  designatorFor,
  encodeDelegations,
  encodeExecutionSingle,
  encodeRedeemDelegations,
  executionFor,
  hashDelegation,
  isAllowedEoaCode,
  isExpectedTemplate,
  templateMismatch,
  type Delegation,
  type DelegationTemplateKind,
  type DelegationTemplateParams,
  type SignedDelegation,
} from "../src";

const CHAIN_ID = 11155111;
const env = getSmartAccountsEnvironment(CHAIN_ID);

// The fork's real contracts (spec §2.1); values only matter for byte equality.
const JUSD = "0x9aAE996165b442F77405381fD520F5f5875a79eC" as const;
const CTF = "0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc" as const;
const EXCHANGE = "0x5CDb61BbEB1251637811776Dc336df5ae6893cE6" as const;

// Throwaway in-memory key (never used on a chain) and a relayer stand-in.
const USER_KEY = "0x1111111111111111111111111111111111111111111111111111111111111111" as const;
const user = privateKeyToAccount(USER_KEY);
const RELAYER = "0x2222222222222222222222222222222222222222" as const;

const params: DelegationTemplateParams = {
  delegator: user.address,
  delegate: RELAYER,
  jusd: JUSD,
  ctf: CTF,
  exchange: EXCHANGE,
};

const erc20 = parseAbi(["function approve(address,uint256) returns (bool)"]);
const erc1155 = parseAbi(["function setApprovalForAll(address,bool)"]);
const ctfAbi = parseAbi(["function redeemPositions(address,bytes32,bytes32,uint256[])"]);

/// The same three delegations built with the kit's FunctionCall scope, the
/// way the rabbit-delegation proofs (fact 14) built them.
function kitTemplate(kind: DelegationTemplateKind): KitDelegation {
  const base = { environment: env, from: user.address, to: RELAYER } as const;
  switch (kind) {
    case "jusdApprove":
      return createDelegation({
        ...base,
        scope: {
          type: ScopeType.FunctionCall,
          targets: [JUSD],
          selectors: ["approve(address,uint256)"],
          exactCalldata: {
            calldata: encodeFunctionData({ abi: erc20, functionName: "approve", args: [EXCHANGE, maxUint256] }),
          },
        },
      });
    case "ctfApprove":
      return createDelegation({
        ...base,
        scope: {
          type: ScopeType.FunctionCall,
          targets: [CTF],
          selectors: ["setApprovalForAll(address,bool)"],
          exactCalldata: {
            calldata: encodeFunctionData({ abi: erc1155, functionName: "setApprovalForAll", args: [EXCHANGE, true] }),
          },
        },
      });
    case "redeem":
      return createDelegation({
        ...base,
        scope: {
          type: ScopeType.FunctionCall,
          targets: [CTF],
          selectors: ["redeemPositions(address,bytes32,bytes32,uint256[])"],
          allowedCalldata: [
            { startIndex: 4, value: pad(JUSD) },
            { startIndex: 36, value: pad("0x00") },
          ],
        },
      });
  }
}

const KINDS: DelegationTemplateKind[] = ["jusdApprove", "ctfApprove", "redeem"];

/// One permission context, `abi.encode(Delegation[])`, as the DelegationManager decodes it.
const PERMISSION_CONTEXT = parseAbiParameters(
  "(address delegate, address delegator, bytes32 authority, (address enforcer, bytes terms, bytes args)[] caveats, uint256 salt, bytes signature)[]",
);
const CONDITION_ID = "0x00000000000000000000000000000000000000000000000000000000000000c1" as const;

async function signMine(d: Delegation): Promise<SignedDelegation> {
  return { ...d, signature: await user.signTypedData(delegationTypedData(d, CHAIN_ID)) };
}

async function signKit(d: KitDelegation): Promise<KitDelegation> {
  const signature = await signDelegation({
    privateKey: USER_KEY,
    delegation: d,
    delegationManager: env.DelegationManager,
    chainId: CHAIN_ID,
  });
  return { ...d, signature };
}

describe("fork constants match the kit's v1.3.0 Sepolia environment", () => {
  it("framework addresses", () => {
    expect(DELEGATION_MANAGER).toBe(env.DelegationManager);
    expect(DELEGATOR_7702).toBe(env.implementations.EIP7702StatelessDeleGatorImpl);
    expect(HYBRID_IMPL).toBe(env.implementations.HybridDeleGatorImpl);
    expect(SIMPLE_FACTORY).toBe(env.SimpleFactory);
    expect(ENTRY_POINT_07).toBe(env.EntryPoint);
  });

  it("every enforcer", () => {
    for (const [name, address] of Object.entries(ENFORCERS)) {
      expect(address, name).toBe((env.caveatEnforcers as Record<string, string>)[name]);
    }
  });

  it("ROOT_AUTHORITY, DELEGATION_TYPEHASH and the single-default mode", () => {
    expect(ROOT_AUTHORITY).toBe(KIT_ROOT_AUTHORITY);
    expect(DELEGATION_TYPEHASH).toBe(KIT_DELEGATION_TYPEHASH);
    expect(MODE_SINGLE_DEFAULT).toBe(ExecutionMode.SingleDefault);
  });
});

describe.each(KINDS)("golden: %s template is byte-identical to kit 1.7.0", (kind) => {
  const mine = buildTemplate(kind, params);
  const kit = kitTemplate(kind);

  it("caveats (enforcer, terms, args) in the same order", () => {
    const kitStruct = toDelegationStruct(kit);
    expect(mine.caveats.map((c) => [c.enforcer, c.terms, c.args])).toEqual(
      kitStruct.caveats.map((c) => [c.enforcer, (c.terms as string).toLowerCase(), c.args]),
    );
  });

  it("hashDelegation", () => {
    expect(hashDelegation(mine)).toBe(kitHashDelegation(kit));
  });

  it("EIP-712 typed-data digest and signature", async () => {
    const kitDigest = hashTypedData({
      domain: { name: "DelegationManager", version: "1", chainId: CHAIN_ID, verifyingContract: env.DelegationManager },
      types: SIGNABLE_DELEGATION_TYPED_DATA,
      primaryType: "Delegation",
      message: toDelegationStruct({ ...kit, signature: "0x" }),
    });
    expect(hashTypedData(delegationTypedData(mine, CHAIN_ID))).toBe(kitDigest);

    const [s1, s2] = await Promise.all([signMine(mine), signKit(kit)]);
    expect(s1.signature).toBe(s2.signature);
    expect(await recoverTypedDataAddress({ ...delegationTypedData(s1, CHAIN_ID), signature: s1.signature })).toBe(
      user.address,
    );
  });

  it("encodeDelegations (the permission context)", async () => {
    const [s1, s2] = await Promise.all([signMine(mine), signKit(kit)]);
    expect(encodeDelegations([s1])).toBe(kitEncodeDelegations([s2]));
  });

  it("single execution calldata", () => {
    const exec = executionFor(kind, { ...params, conditionId: CONDITION_ID });
    expect(encodeExecutionSingle(exec)).toBe(kitEncodeSingleExecution(createExecution(exec)));
  });
});

describe("golden: redeemDelegations calldata", () => {
  it("two entries in one call (P2 setup) match DelegationManager.encode.redeemDelegations", async () => {
    const mine = await Promise.all([signMine(buildTemplate("jusdApprove", params)), signMine(buildTemplate("ctfApprove", params))]);
    const kit = await Promise.all([signKit(kitTemplate("jusdApprove")), signKit(kitTemplate("ctfApprove"))]);
    const execs = [executionFor("jusdApprove", params), executionFor("ctfApprove", params)];

    const ours = encodeRedeemDelegations([
      { delegations: [mine[0]], execution: execs[0]! },
      { delegations: [mine[1]], execution: execs[1]! },
    ]);
    const theirs = contracts.DelegationManager.encode.redeemDelegations({
      delegations: [[kit[0]], [kit[1]]],
      modes: [ExecutionMode.SingleDefault, ExecutionMode.SingleDefault],
      executions: [[createExecution(execs[0]!)], [createExecution(execs[1]!)]],
    });
    expect(ours).toBe(theirs);
    expect(ours.slice(0, 10)).toBe("0xcef6d209"); // redeemDelegations(bytes[],bytes32[],bytes[])
  });

  it("one redeem entry matches", async () => {
    const mine = await signMine(buildTemplate("redeem", params));
    const kit = await signKit(kitTemplate("redeem"));
    const exec = executionFor("redeem", { ...params, conditionId: CONDITION_ID });
    expect(encodeRedeemDelegations([{ delegations: [mine], execution: exec }])).toBe(
      contracts.DelegationManager.encode.redeemDelegations({
        delegations: [[kit]],
        modes: [ExecutionMode.SingleDefault],
        executions: [[createExecution(exec)]],
      }),
    );
  });
});

describe("executionFor", () => {
  it("builds the pinned calls", () => {
    expect(executionFor("jusdApprove", params)).toEqual({
      target: JUSD,
      value: 0n,
      callData: encodeFunctionData({ abi: erc20, functionName: "approve", args: [EXCHANGE, maxUint256] }),
    });
    expect(executionFor("ctfApprove", params)).toEqual({
      target: CTF,
      value: 0n,
      callData: encodeFunctionData({ abi: erc1155, functionName: "setApprovalForAll", args: [EXCHANGE, true] }),
    });
    expect(executionFor("redeem", { jusd: JUSD, ctf: CTF, conditionId: CONDITION_ID })).toEqual({
      target: CTF,
      value: 0n,
      callData: encodeFunctionData({
        abi: ctfAbi,
        functionName: "redeemPositions",
        args: [JUSD, zeroHash, CONDITION_ID, [1n, 2n]],
      }),
    });
  });

  it("refuses a missing exchange or conditionId", () => {
    expect(() => executionFor("jusdApprove", { jusd: JUSD, ctf: CTF })).toThrow(/exchange/);
    expect(() => executionFor("redeem", { jusd: JUSD, ctf: CTF })).toThrow(/conditionId/);
  });
});

describe("isExpectedTemplate", () => {
  it("accepts the template, signed or not, in any letter case, after a JSON round trip", async () => {
    for (const kind of KINDS) {
      const signed = await signMine(buildTemplate(kind, params));
      expect(isExpectedTemplate(signed, kind, params)).toBe(true);
      const lowered = JSON.parse(JSON.stringify(signed).toLowerCase());
      expect(isExpectedTemplate(lowered, kind, params)).toBe(true);
      expect(isExpectedTemplate(signed, kind, { ...params, delegator: user.address.toLowerCase() as Hex })).toBe(true);
    }
  });

  it("accepts the kit's own delegation for the same template", () => {
    for (const kind of KINDS) expect(isExpectedTemplate(kitTemplate(kind), kind, params)).toBe(true);
  });

  it("refuses anything else, with a reason", () => {
    const d = buildTemplate("jusdApprove", params);
    const other = "0x3333333333333333333333333333333333333333" as const;
    const cases: [unknown, RegExp][] = [
      [{ ...d, delegate: other }, /delegate/],
      [{ ...d, delegator: other }, /delegator/],
      [{ ...d, authority: zeroHash }, /authority/],
      [{ ...d, salt: "0x01" }, /salt/],
      [{ ...d, salt: "not hex" }, /salt/],
      [{ ...d, caveats: d.caveats.slice(0, 3) }, /caveats/],
      [{ ...d, caveats: [...d.caveats, d.caveats[0]] }, /caveats/],
      // approve to another spender: the ExactCalldata terms differ
      [buildTemplate("jusdApprove", { ...params, exchange: other }), /caveat 3: unexpected terms/],
      // the right terms under the wrong kind
      [buildTemplate("ctfApprove", params), /caveat 0/],
      [{ ...d, caveats: d.caveats.map((c, i) => (i === 2 ? { ...c, enforcer: other } : c)) }, /caveat 2: unexpected enforcer/],
      [{ ...d, caveats: d.caveats.map((c, i) => (i === 1 ? { ...c, args: "0xdead" } : c)) }, /caveat 1: unexpected args/],
      // args missing: encodeDelegations would throw a raw TypeError on it, so refuse it here (a 400, not a 500)
      [{ ...d, caveats: d.caveats.map(({ enforcer, terms }) => ({ enforcer, terms })) }, /caveat 0: unexpected args/],
      [{ ...d, caveats: d.caveats.map((c, i) => (i === 3 ? { enforcer: c.enforcer, terms: c.terms } : c)) }, /caveat 3: unexpected args/],
      [{ ...d, caveats: d.caveats.map((c, i) => (i === 2 ? { ...c, args: undefined } : c)) }, /caveat 2: unexpected args/],
      [{ ...d, caveats: d.caveats.map((c, i) => (i === 0 ? { ...c, args: null } : c)) }, /caveat 0: unexpected args/],
      [{ ...d, caveats: d.caveats.map((c, i) => (i === 0 ? { ...c, args: 0 } : c)) }, /caveat 0: unexpected args/],
      // only strict lowercase-0x, even-length hex: viem cannot encode "0X…" (padHex keeps the "X")
      [{ ...d, caveats: d.caveats.map((c, i) => (i === 0 ? { ...c, args: "0X00" } : c)) }, /caveat 0: unexpected args/],
      [{ ...d, caveats: d.caveats.map((c, i) => (i === 0 ? { ...c, args: "0X" } : c)) }, /caveat 0: unexpected args/],
      [{ ...d, caveats: d.caveats.map((c, i) => (i === 0 ? { ...c, args: "0x0" } : c)) }, /caveat 0: unexpected args/],
      [{ ...d, caveats: d.caveats.map((c, i) => (i === 3 ? { ...c, terms: `0X${c.terms.slice(2)}` } : c)) }, /caveat 3: unexpected terms/],
      [{ ...d, authority: `0X${d.authority.slice(2)}` }, /authority/],
      [null, /missing/],
      ["0x1234", /missing/],
      [{ ...d, caveats: "nope" }, /caveats/],
    ];
    for (const [input, reason] of cases) {
      expect(isExpectedTemplate(input, "jusdApprove", params)).toBe(false);
      expect(templateMismatch(input, "jusdApprove", params)).toMatch(reason);
    }
  });

  it("whatever it accepts, encodeRedeemDelegations encodes into calldata that decodes back", async () => {
    for (const kind of KINDS) {
      const signed = await signMine(buildTemplate(kind, params));
      const execution = executionFor(kind, { ...params, conditionId: CONDITION_ID });
      const accepted: SignedDelegation[] = [
        ...(["0x", "0x00"] as Hex[]).map((args) => ({ ...signed, caveats: signed.caveats.map((c) => ({ ...c, args })) })),
        // upper-case hex digits behind a lowercase "0x" are still valid hex
        {
          ...signed,
          authority: `0x${signed.authority.slice(2).toUpperCase()}`,
          caveats: signed.caveats.map((c) => ({ ...c, terms: `0x${c.terms.slice(2).toUpperCase()}` as Hex })),
        },
      ];
      for (const d of accepted) {
        expect(templateMismatch(d, kind, params)).toBeNull();
        const cd = encodeRedeemDelegations([{ delegations: [d], execution }]);
        expect(isHex(cd, { strict: true })).toBe(true);
        const call = decodeFunctionData({ abi: DelegationManagerAbi, data: cd });
        if (call.functionName !== "redeemDelegations") throw new Error(`decoded ${call.functionName}`);
        const [contexts, modes, executions] = call.args;
        expect(modes).toEqual([MODE_SINGLE_DEFAULT]);
        expect(executions).toEqual([encodeExecutionSingle(execution)]);
        expect(contexts).toHaveLength(1);
        const [[got]] = decodeAbiParameters(PERMISSION_CONTEXT, contexts[0]!);
        expect(got).toEqual({
          delegate: getAddress(RELAYER),
          delegator: user.address,
          authority: ROOT_AUTHORITY,
          caveats: d.caveats.map((c) => ({ enforcer: getAddress(c.enforcer), terms: c.terms.toLowerCase(), args: c.args })),
          salt: 0n,
          signature: d.signature,
        });
      }
    }
  });

  it("a redeem delegation does not depend on the exchange", () => {
    const d = buildTemplate("redeem", params);
    expect(isExpectedTemplate(d, "redeem", { ...params, exchange: "0x3333333333333333333333333333333333333333" })).toBe(
      true,
    );
  });
});

describe("7702 code checks (type-0 maker rule)", () => {
  const designator = designatorFor(DELEGATOR_7702);
  const foreign = "0xff0bdcd0ff0bdcd0ff0bdcd0ff0bdcd0ff0bdcd0" as const;

  it("designatorFor is 0xef0100 ‖ delegate (23 bytes)", () => {
    expect(designator).toBe(`0xef0100${DELEGATOR_7702.slice(2).toLowerCase()}`);
    expect((designator.length - 2) / 2).toBe(23);
  });

  it("delegateOf reads the delegate, checksummed, in any letter case", () => {
    expect(delegateOf(designator)).toBe(DELEGATOR_7702);
    expect(delegateOf(designator.toUpperCase().replace("0X", "0x"))).toBe(DELEGATOR_7702);
    expect(delegateOf(designatorFor(getAddress(foreign)))).toBe(getAddress(foreign));
  });

  it("delegateOf is null for no code, contract code and near-misses", () => {
    for (const code of [undefined, null, "", "0x", "0x6080604052", `${designator}00`, designator.slice(0, -2), `0xef0200${DELEGATOR_7702.slice(2)}`]) {
      expect(delegateOf(code as Hex | undefined)).toBeNull();
    }
  });

  it("isAllowedEoaCode: empty code or the 0x63c0 designator only", () => {
    expect(isAllowedEoaCode(undefined)).toBe(true); // viem getCode on an EOA
    expect(isAllowedEoaCode("0x")).toBe(true);
    expect(isAllowedEoaCode(designator)).toBe(true);
    expect(isAllowedEoaCode(designatorFor(foreign))).toBe(false); // anvil #0's foreign delegate
    expect(isAllowedEoaCode("0x6080604052")).toBe(false); // a contract
  });
});
