import { describe, expect, it } from "vitest";
import {
  concat,
  decodeEventLog,
  decodeFunctionData,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  hashTypedData,
  keccak256,
  maxUint256,
  numberToHex,
  pad,
  parseAbi,
  recoverAddress,
  recoverTypedDataAddress,
  toEventSelector,
  toFunctionSelector,
  toHex,
  zeroAddress,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import {
  CREATE_PROXY_TYPEHASH,
  MULTISEND_CALL_ONLY_130,
  SAFE_DOMAIN_TYPEHASH,
  SAFE_FACTORY_DOMAIN_NAME,
  SAFE_TX_TYPEHASH,
  SAFE_TX_TYPES,
  MultiSendAbi,
  SafeAbi,
  VerexSafeFactoryAbi,
  buildSafeTx,
  createProxyTypedData,
  encodeExecTransaction,
  encodeMultiSend,
  encodeMultiSendTransactions,
  safeTxTypedData,
  signatureToVrs,
  type SafeTx,
} from "../src";

const CHAIN_ID = 11155111;
const FACTORY = getAddress("0x1234567890abcdef1234567890abcdef12345678");
const SAFE = getAddress("0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe");
const JUSD = "0x9aAE996165b442F77405381fD520F5f5875a79eC" as const;
const CTF = "0xf959D7C9287432B73aC5AfA0e367a2D3895eF0Bc" as const;
const EXCHANGE_B = getAddress("0x00000000000000000000000000000000000000bb");

// Throwaway in-memory key, never used on a chain.
const owner = privateKeyToAccount("0x4444444444444444444444444444444444444444444444444444444444444444");

const erc20 = parseAbi([
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
]);
const erc1155 = parseAbi(["function setApprovalForAll(address,bool)"]);

/// The EIP-712 type string a struct's fields spell, as Solidity hashes it.
const typeString = (name: string, fields: readonly { name: string; type: string }[]) =>
  `${name}(${fields.map((f) => `${f.type} ${f.name}`).join(",")})`;

describe("CreateProxy (VerexSafeFactory, Polymarket's domain)", () => {
  it("typehash starts with 0xdee5f558", () => {
    expect(CREATE_PROXY_TYPEHASH.startsWith("0xdee5f558")).toBe(true);
    expect(CREATE_PROXY_TYPEHASH).toBe(
      keccak256(toHex(typeString("CreateProxy", createProxyTypedData({ factory: FACTORY, chainId: CHAIN_ID }).types.CreateProxy))),
    );
  });

  it("domain has no version, and the digest is the factory's _getSigner digest", () => {
    const typed = createProxyTypedData({ factory: FACTORY, chainId: CHAIN_ID });
    expect(typed.domain).toEqual({ name: SAFE_FACTORY_DOMAIN_NAME, chainId: CHAIN_ID, verifyingContract: FACTORY });
    expect("version" in typed.domain).toBe(false);
    expect(typed.message).toEqual({ paymentToken: zeroAddress, payment: 0n, paymentReceiver: zeroAddress });

    // SafeProxyFactory: domainSeparator = keccak(abi.encode(DOMAIN_TYPEHASH, keccak(NAME), chainid, this));
    // digest = keccak("\x19\x01" ‖ domainSeparator ‖ keccak(abi.encode(CREATE_PROXY_TYPEHASH, 0, 0, 0))).
    const domainTypehash = keccak256(toHex("EIP712Domain(string name,uint256 chainId,address verifyingContract)"));
    const domainSeparator = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }],
        [domainTypehash, keccak256(toHex(SAFE_FACTORY_DOMAIN_NAME)), BigInt(CHAIN_ID), FACTORY],
      ),
    );
    const structHash = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "address" }, { type: "uint256" }, { type: "address" }],
        [CREATE_PROXY_TYPEHASH, zeroAddress, 0n, zeroAddress],
      ),
    );
    const digest = keccak256(concat(["0x1901", domainSeparator, structHash]));
    expect(hashTypedData(typed)).toBe(digest);
  });

  it("an owner's signature recovers on-chain style from (v, r, s)", async () => {
    const typed = createProxyTypedData({ factory: FACTORY, chainId: CHAIN_ID });
    const signature = await owner.signTypedData(typed);
    const { v, r, s } = signatureToVrs(signature);
    expect([27, 28]).toContain(v);
    expect(concat([r, s, numberToHex(v, { size: 1 })])).toBe(signature);
    expect(await recoverAddress({ hash: hashTypedData(typed), signature })).toBe(owner.address);
  });

  it("createProxy calldata has Polymarket's selector 0xa1884d2c", async () => {
    const signature = await owner.signTypedData(createProxyTypedData({ factory: FACTORY, chainId: CHAIN_ID }));
    const data = encodeFunctionData({
      abi: VerexSafeFactoryAbi,
      functionName: "createProxy",
      args: [zeroAddress, 0n, zeroAddress, signatureToVrs(signature)],
    });
    expect(data.slice(0, 10)).toBe("0xa1884d2c");
  });
});

describe("VerexSafeFactoryAbi matches the contract WP1 built", () => {
  // methodIdentifiers, stateMutability and output types of
  // packages/contracts/out/VerexSafeFactory.sol/VerexSafeFactory.json (forge build, 2026-12-02).
  const COMPILED: Record<string, { selector: Hex; stateMutability: "pure" | "view" | "nonpayable"; outputs: string[] }> = {
    "masterCopy()": { selector: "0xa619486e", stateMutability: "view", outputs: ["address"] },
    "fallbackHandler()": { selector: "0xeed2f252", stateMutability: "view", outputs: ["address"] },
    "approvals()": { selector: "0xb05dba96", stateMutability: "view", outputs: ["address"] },
    "admin()": { selector: "0xf851a440", stateMutability: "view", outputs: ["address"] },
    "domainSeparator()": { selector: "0xf698da25", stateMutability: "view", outputs: ["bytes32"] },
    "DOMAIN_TYPEHASH()": { selector: "0x20606b70", stateMutability: "view", outputs: ["bytes32"] },
    "NAME()": { selector: "0xa3f4df7e", stateMutability: "view", outputs: ["string"] },
    "CREATE_PROXY_TYPEHASH()": { selector: "0x98827e29", stateMutability: "view", outputs: ["bytes32"] },
    "getSalt(address)": { selector: "0x59709c45", stateMutability: "pure", outputs: ["bytes32"] },
    "computeProxyAddress(address)": { selector: "0xd600539a", stateMutability: "view", outputs: ["address"] },
    "getContractBytecode()": { selector: "0xbf82787d", stateMutability: "view", outputs: ["bytes"] },
    "createProxy(address,uint256,address,(uint8,bytes32,bytes32))": {
      selector: "0xa1884d2c",
      stateMutability: "nonpayable",
      outputs: [],
    },
    "setApprovals(address)": { selector: "0x9251c598", stateMutability: "nonpayable", outputs: [] },
    "setAdmin(address)": { selector: "0x704b6c02", stateMutability: "nonpayable", outputs: [] },
  };
  const fns = VerexSafeFactoryAbi.filter((x) => x.type === "function");
  const sigOf = (f: (typeof fns)[number]) =>
    `${f.name}(${f.inputs.map((i) => (i.type === "tuple" ? "(uint8,bytes32,bytes32)" : i.type)).join(",")})`;
  const fn = (name: string) => fns.find((f) => f.name === name)!;
  const A1 = getAddress("0x00000000000000000000000000000000000000a1");
  const A2 = getAddress("0x00000000000000000000000000000000000000a2");

  it("every function, and only these, with the compiled selector, state mutability and outputs", () => {
    expect(fns.map(sigOf).sort()).toEqual(Object.keys(COMPILED).sort());
    for (const f of fns) {
      const sig = sigOf(f);
      const want = COMPILED[sig]!;
      expect(toFunctionSelector(f), sig).toBe(want.selector);
      expect(toFunctionSelector(`function ${sig}`), sig).toBe(want.selector);
      expect(f.stateMutability, sig).toBe(want.stateMutability);
      expect(f.outputs.map((o) => o.type), sig).toEqual(want.outputs);
    }
  });

  it("getSalt is pure, like the contract's", () => {
    expect(fn("getSalt")).toMatchObject({ stateMutability: "pure", outputs: [{ type: "bytes32" }] });
  });

  it("the admin writes are nonpayable and return nothing; admin() and getContractBytecode() are views", () => {
    for (const name of ["setApprovals", "setAdmin"]) {
      expect(fn(name)).toMatchObject({ stateMutability: "nonpayable", outputs: [] });
    }
    expect(fn("admin")).toMatchObject({ stateMutability: "view", outputs: [{ type: "address" }] });
    expect(fn("getContractBytecode")).toMatchObject({ stateMutability: "view", outputs: [{ type: "bytes" }] });
  });

  it("DOMAIN_TYPEHASH() and NAME() results decode to the factory's EIP-712 domain constants", () => {
    const domainTypehash = keccak256(toHex("EIP712Domain(string name,uint256 chainId,address verifyingContract)"));
    expect(
      decodeFunctionResult({
        abi: VerexSafeFactoryAbi,
        functionName: "DOMAIN_TYPEHASH",
        data: encodeAbiParameters([{ type: "bytes32" }], [domainTypehash]),
      }),
    ).toBe(domainTypehash);
    expect(
      decodeFunctionResult({
        abi: VerexSafeFactoryAbi,
        functionName: "NAME",
        data: encodeAbiParameters([{ type: "string" }], [SAFE_FACTORY_DOMAIN_NAME]),
      }),
    ).toBe(SAFE_FACTORY_DOMAIN_NAME);
  });

  it("setApprovals and setAdmin calldata round-trip (the --redeploy-b path)", () => {
    const setApprovals = encodeFunctionData({ abi: VerexSafeFactoryAbi, functionName: "setApprovals", args: [A1] });
    expect(setApprovals).toBe(concat(["0x9251c598", pad(A1)]).toLowerCase());
    expect(decodeFunctionData({ abi: VerexSafeFactoryAbi, data: setApprovals })).toEqual({
      functionName: "setApprovals",
      args: [A1],
    });

    const setAdmin = encodeFunctionData({ abi: VerexSafeFactoryAbi, functionName: "setAdmin", args: [A2] });
    expect(setAdmin).toBe(concat(["0x704b6c02", pad(A2)]).toLowerCase());
    expect(decodeFunctionData({ abi: VerexSafeFactoryAbi, data: setAdmin })).toEqual({ functionName: "setAdmin", args: [A2] });
  });

  it("admin() and getContractBytecode() results decode", () => {
    expect(
      decodeFunctionResult({
        abi: VerexSafeFactoryAbi,
        functionName: "admin",
        data: encodeAbiParameters([{ type: "address" }], [A1]),
      }),
    ).toBe(A1);
    const initcode = "0x608060405234801561001057600080fd5b50" as const;
    expect(
      decodeFunctionResult({
        abi: VerexSafeFactoryAbi,
        functionName: "getContractBytecode",
        data: encodeAbiParameters([{ type: "bytes" }], [initcode]),
      }),
    ).toBe(initcode);
  });

  it("ApprovalsUpdated and AdminUpdated decode with both addresses indexed", () => {
    const indexedLog = (signature: string) => ({
      data: "0x" as const,
      topics: [toEventSelector(signature), pad(A1).toLowerCase() as Hex, pad(A2).toLowerCase() as Hex] as [Hex, Hex, Hex],
    });
    expect(decodeEventLog({ abi: VerexSafeFactoryAbi, ...indexedLog("ApprovalsUpdated(address,address)") })).toEqual({
      eventName: "ApprovalsUpdated",
      args: { oldApprovals: A1, newApprovals: A2 },
    });
    expect(decodeEventLog({ abi: VerexSafeFactoryAbi, ...indexedLog("AdminUpdated(address,address)") })).toEqual({
      eventName: "AdminUpdated",
      args: { oldAdmin: A1, newAdmin: A2 },
    });
  });

  it("ProxyCreation decodes with neither address indexed", () => {
    expect(
      decodeEventLog({
        abi: VerexSafeFactoryAbi,
        data: encodeAbiParameters([{ type: "address" }, { type: "address" }], [SAFE, owner.address]),
        topics: [toEventSelector("ProxyCreation(address,address)")],
      }),
    ).toEqual({ eventName: "ProxyCreation", args: { proxy: SAFE, owner: owner.address } });
  });

  it("has exactly the three events", () => {
    expect(
      VerexSafeFactoryAbi.filter((x) => x.type === "event")
        .map((e) => e.name)
        .sort(),
    ).toEqual(["AdminUpdated", "ApprovalsUpdated", "ProxyCreation"]);
  });
});

describe("SafeTx (Safe 1.3.0)", () => {
  const tx: SafeTx = buildSafeTx({
    to: JUSD,
    data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [owner.address, 5_000_000n] }),
    nonce: 3n,
  });

  it("SAFE_TX_TYPEHASH is the 1.3.0 constant and matches SAFE_TX_TYPES", () => {
    expect(SAFE_TX_TYPEHASH).toBe("0xbb8310d486368db6bd6f849402fdd73ad53d316b5a4b2644ad6efe0f941286d8");
    expect(keccak256(toHex(typeString("SafeTx", SAFE_TX_TYPES.SafeTx)))).toBe(SAFE_TX_TYPEHASH);
    expect(keccak256(toHex("EIP712Domain(uint256 chainId,address verifyingContract)"))).toBe(SAFE_DOMAIN_TYPEHASH);
  });

  it("buildSafeTx zeroes every gas and refund field", () => {
    expect(tx).toMatchObject({
      value: 0n,
      operation: 0,
      safeTxGas: 0n,
      baseGas: 0n,
      gasPrice: 0n,
      gasToken: zeroAddress,
      refundReceiver: zeroAddress,
      nonce: 3n,
    });
  });

  it("digest equals GnosisSafe.getTransactionHash (encodeTransactionData)", () => {
    const domainSeparator = keccak256(
      encodeAbiParameters(
        [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }],
        [SAFE_DOMAIN_TYPEHASH, BigInt(CHAIN_ID), SAFE],
      ),
    );
    const structHash = keccak256(
      encodeAbiParameters(
        [
          { type: "bytes32" },
          { type: "address" },
          { type: "uint256" },
          { type: "bytes32" },
          { type: "uint8" },
          { type: "uint256" },
          { type: "uint256" },
          { type: "uint256" },
          { type: "address" },
          { type: "address" },
          { type: "uint256" },
        ],
        [
          SAFE_TX_TYPEHASH,
          tx.to,
          tx.value,
          keccak256(tx.data),
          tx.operation,
          tx.safeTxGas,
          tx.baseGas,
          tx.gasPrice,
          tx.gasToken,
          tx.refundReceiver,
          tx.nonce,
        ],
      ),
    );
    const typed = safeTxTypedData({ safe: SAFE, chainId: CHAIN_ID, tx });
    expect(typed.domain).toEqual({ chainId: CHAIN_ID, verifyingContract: SAFE });
    expect(hashTypedData(typed)).toBe(keccak256(concat(["0x1901", domainSeparator, structHash])));
  });

  it("the owner's signature recovers, and execTransaction calldata round-trips", async () => {
    const typed = safeTxTypedData({ safe: SAFE, chainId: CHAIN_ID, tx });
    const signature = await owner.signTypedData(typed);
    expect(await recoverTypedDataAddress({ ...typed, signature })).toBe(owner.address);
    // Safe 1.3.0 treats v = 27/28 as a plain ECDSA owner signature.
    expect([27, 28]).toContain(signatureToVrs(signature).v);

    const data = encodeExecTransaction(tx, signature);
    expect(data.slice(0, 10)).toBe(toFunctionSelector("execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)"));
    const decoded = decodeFunctionData({ abi: SafeAbi, data });
    expect(decoded.functionName).toBe("execTransaction");
    expect(decoded.args).toEqual([
      tx.to,
      tx.value,
      tx.data,
      tx.operation,
      tx.safeTxGas,
      tx.baseGas,
      tx.gasPrice,
      tx.gasToken,
      tx.refundReceiver,
      signature,
    ]);
  });

  it("a different nonce or Safe gives a different digest", () => {
    const base = hashTypedData(safeTxTypedData({ safe: SAFE, chainId: CHAIN_ID, tx }));
    expect(hashTypedData(safeTxTypedData({ safe: SAFE, chainId: CHAIN_ID, tx: { ...tx, nonce: 4n } }))).not.toBe(base);
    expect(hashTypedData(safeTxTypedData({ safe: FACTORY, chainId: CHAIN_ID, tx }))).not.toBe(base);
  });
});

describe("MultiSend", () => {
  const approve = encodeFunctionData({ abi: erc20, functionName: "approve", args: [EXCHANGE_B, maxUint256] });
  const setAll = encodeFunctionData({ abi: erc1155, functionName: "setApprovalForAll", args: [EXCHANGE_B, true] });

  it("packs operation ‖ to ‖ value ‖ dataLength ‖ data for each call", () => {
    const packed = encodeMultiSendTransactions([
      { to: JUSD, data: approve },
      { to: CTF, data: setAll, value: 7n },
    ]);
    const one = (op: number, to: string, value: bigint, data: `0x${string}`) =>
      concat([
        numberToHex(op, { size: 1 }),
        to.toLowerCase() as `0x${string}`,
        numberToHex(value, { size: 32 }),
        numberToHex((data.length - 2) / 2, { size: 32 }),
        data,
      ]);
    expect(packed.toLowerCase()).toBe(concat([one(0, JUSD, 0n, approve), one(0, CTF, 7n, setAll)]).toLowerCase());
    // 1 + 20 + 32 + 32 + 68 bytes per approve-sized call
    expect((packed.length - 2) / 2).toBe(2 * (85 + 68));
  });

  it("encodeMultiSend is multiSend(bytes) over the packed calls", () => {
    const calls = [
      { to: JUSD, data: approve },
      { to: CTF, data: setAll },
    ];
    const data = encodeMultiSend(calls);
    expect(data.slice(0, 10)).toBe("0x8d80ff0a");
    const decoded = decodeFunctionData({ abi: MultiSendAbi, data });
    expect(decoded.args[0]).toBe(encodeMultiSendTransactions(calls));
  });

  it("goes into a delegatecall SafeTx to MultiSendCallOnly", () => {
    const tx = buildSafeTx({
      to: MULTISEND_CALL_ONLY_130,
      data: encodeMultiSend([{ to: JUSD, data: approve }]),
      operation: 1,
      nonce: 0n,
    });
    expect(tx.operation).toBe(1);
    expect(tx.to).toBe(MULTISEND_CALL_ONLY_130);
  });

  it("refuses an empty batch", () => {
    expect(() => encodeMultiSend([])).toThrow(/no calls/);
  });
});
