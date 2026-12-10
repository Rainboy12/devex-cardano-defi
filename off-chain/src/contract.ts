import {
  applyCborEncoding,
  BuiltTx,
  deserializeDatum,
  IFetcher,
  ISubmitter,
  NetworkInput,
  resolvePaymentKeyHash,
  resolveScriptHash,
  TxBuilder,
  TxWallet,
  UTxO,
} from "@meshsdk/core";
import {
  cancelParts,
  claimParts,
  lockParts,
  requiredRemainder,
  vestedQuantity,
  vestingDatumToData,
  vestingScriptAddress,
  type Credential,
  type VestedAsset,
  type VestingDatum,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the VestLock linear-vesting contract.
// This module has no Node-only dependencies (no `fs`), so it is safe to import
// in a browser frontend as well as a backend. The on-chain blueprint is bundled
// in at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so the contract always knows its validator —
// consumers never supply it.
//
// On-chain validation logic comes from ContractsLibrary
// (https://github.com/input-output-hk/contracts-library, Apache-2.0, "Linear
// vesting"): the validator is a thin wrapper over its reusable predicates, and
// the transaction builders below are its published MeshJS library
// (@contracts-library/meshjs). This file only wires those pieces to a wallet
// and a provider.

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * ContractsLibrary's pinned Blake2b-224 hash of the linear vesting validator.
 * Our build must reproduce it exactly (same Aiken version, same library
 * version, same wrapper source) — the constructor asserts this so the two
 * layers can never silently drift.
 */
export const PINNED_VALIDATOR_HASH =
  "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1";

export type { Credential, VestedAsset, VestingDatum };
export { requiredRemainder, vestedQuantity, vestingDatumToData };

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

// Aiken prefixes validator titles with their module name, e.g.
// "linear_vesting.linear_vesting.spend". We match on the
// "<validator>.<purpose>" suffix so the lookup is independent of the module
// (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** The compiled code of the `linear_vesting` spending validator. */
export function getVestingValidatorCode(blueprint: Blueprint): string {
  return findValidator(blueprint, "linear_vesting.spend");
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The `linear_vesting` validator bundled at build time. Throws if none was
 * bundled — build the on-chain component and run the off-chain `just build`.
 */
export function getBundledValidatorCode(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return getVestingValidatorCode(bundledBlueprint);
}

/**
 * Blake2b-224 hash of the bundled validator. Must equal
 * `PINNED_VALIDATOR_HASH`: the off-chain builders in
 * `@contracts-library/meshjs` pin that exact script, so a mismatch means the
 * on-chain build drifted from the library it is built on. (The blueprint
 * carries single-CBOR-encoded code; the hash is over the double-encoded form
 * Mesh uses for scripts.)
 */
export function getBundledValidatorHash(): string {
  return resolveScriptHash(
    applyCborEncoding(getBundledValidatorCode()),
    LANGUAGE_VERSION,
  );
}

/** Where the contract reads the chain and sends transactions. */
export type VestLockProvider = IFetcher & ISubmitter;

/** A vesting schedule to lock: who, how much, and over what window. */
export type VestingScheduleInput = {
  /** Payment key hash (hex) of the beneficiary. */
  beneficiaryKeyHash: string;
  /** Payment key hash (hex) of the locker (may recover after recoveryTime). */
  lockerKeyHash: string;
  /** Total lovelace vested linearly over the schedule (ada only). */
  totalLovelace: bigint;
  /** POSIX ms: vesting starts. */
  startTime: number;
  /** POSIX ms: fully vested from here. Must be > startTime. */
  endTime: number;
  /** POSIX ms: locker may cancel from strictly after here. Must be > endTime. */
  recoveryTime: number;
};

export type VestLockContractInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give a MeshWallet the same provider object: its UTxO reads are cached for
   * 10 s, and a submit through this provider clears that cache.
   */
  provider: VestLockProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /**
   * The wallet that pays, gets the change, and signs: a MeshWallet (backend)
   * or a CIP-30 wallet API (frontend).
   */
  wallet: TxWallet;
};

/** Build a `VestingDatum` (ada-only bundle) from a schedule. */
export function buildDatum(input: VestingScheduleInput): VestingDatum {
  return {
    beneficiary: { kind: "key", hash: input.beneficiaryKeyHash },
    locker: { kind: "key", hash: input.lockerKeyHash },
    vesting: [
      { policyId: "", assetName: "", total: input.totalLovelace },
    ],
    startTime: input.startTime,
    endTime: input.endTime,
    recoveryTime: input.recoveryTime,
  };
}

/** Payment key hash (hex) of a bech32 address. */
export function paymentKeyHashOf(address: string): string {
  return resolvePaymentKeyHash(address);
}

/**
 * Decode an inline `VestingDatum` from a UTxO's `plutusData` (CBOR hex).
 * Mirrors the datum layout in `@contracts-library/meshjs` (`datum.ts`):
 * `VestingDatum = Constr 0 [beneficiary, locker, [VestedAsset], start, end,
 * recovery]`, `Credential = Constr 0 [vkh]` (key) | `Constr 1 [scriptHash]`,
 * `VestedAsset = Constr 0 [policyId, assetName, total]`.
 */
export function decodeDatum(plutusDataHex: string): VestingDatum {
  const raw = deserializeDatum(plutusDataHex) as unknown as {
    constructor: bigint;
    fields: unknown[];
  };
  const asConstr = (
    v: unknown,
    what: string,
  ): { constructor: bigint; fields: unknown[] } => {
    const c = v as { constructor?: unknown; fields?: unknown };
    if (typeof c?.constructor !== "bigint" || !Array.isArray(c.fields)) {
      throw new Error(`Invalid vesting datum: ${what} is not a constr`);
    }
    return { constructor: c.constructor, fields: c.fields };
  };
  const asBytes = (v: unknown, what: string): string => {
    const b = v as { bytes?: string };
    if (typeof b?.bytes !== "string") {
      throw new Error(`Invalid vesting datum: ${what} is not bytes`);
    }
    return b.bytes;
  };
  const asInt = (v: unknown, what: string): number => {
    const i = v as { int?: bigint };
    if (typeof i?.int !== "bigint") {
      throw new Error(`Invalid vesting datum: ${what} is not an int`);
    }
    return Number(i.int);
  };
  const asBigInt = (v: unknown, what: string): bigint => {
    const i = v as { int?: bigint };
    if (typeof i?.int !== "bigint") {
      throw new Error(`Invalid vesting datum: ${what} is not an int`);
    }
    return i.int;
  };
  const asCredential = (v: unknown, what: string): Credential => {
    const c = asConstr(v, what);
    const hash = asBytes(c.fields[0], `${what} hash`);
    if (c.constructor === 0n) return { kind: "key", hash };
    if (c.constructor === 1n) return { kind: "script", hash };
    throw new Error(`Invalid vesting datum: ${what} has unknown kind`);
  };

  const top = asConstr(raw, "datum");
  if (top.constructor !== 0n || top.fields.length !== 6) {
    throw new Error("Invalid vesting datum: expected Constr 0 with 6 fields");
  }
  // The bundle is a Plutus list, not a constr: { list: [...] }.
  const list = (top.fields[2] as { list?: unknown[] }).list;
  if (!Array.isArray(list)) {
    throw new Error("Invalid vesting datum: vesting bundle is not a list");
  }
  const vesting: VestedAsset[] = list.map((entry, i) => {
    const a = asConstr(entry, `vesting[${i}]`);
    if (a.constructor !== 0n || a.fields.length !== 3) {
      throw new Error(`Invalid vesting datum: vesting[${i}] malformed`);
    }
    return {
      policyId: asBytes(a.fields[0], `vesting[${i}].policyId`),
      assetName: asBytes(a.fields[1], `vesting[${i}].assetName`),
      total: asBigInt(a.fields[2], `vesting[${i}].total`),
    };
  });

  return {
    beneficiary: asCredential(top.fields[0], "beneficiary"),
    locker: asCredential(top.fields[1], "locker"),
    vesting,
    startTime: asInt(top.fields[3], "startTime"),
    endTime: asInt(top.fields[4], "endTime"),
    recoveryTime: asInt(top.fields[5], "recoveryTime"),
  };
}

export class VestLockContract {
  private readonly provider: VestLockProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;

  constructor(input: VestLockContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    // One builder builds every transaction. It reads protocol parameters and
    // cost models from the provider, and works out the scripts' execution
    // units with Mesh's local evaluator: no provider evaluation endpoint needed.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    // Fail fast if the bundled on-chain build drifted from the library the
    // off-chain builders pin: the two must be the same script.
    const hash = getBundledValidatorHash();
    if (hash !== PINNED_VALIDATOR_HASH) {
      throw new Error(
        `Bundled validator hash ${hash} does not match ContractsLibrary's ` +
          `pinned linear vesting hash ${PINNED_VALIDATOR_HASH}. Rebuild the ` +
          "on-chain component from the pinned contracts-library-aiken version.",
      );
    }
  }

  /** Bech32 address of the vesting script on this network (0 = test). */
  getScriptAddress(networkId = 0): string {
    return vestingScriptAddress(networkId);
  }

  /**
   * Build a transaction that locks `input.totalLovelace` at the vesting script
   * address under an inline datum. Returns the built, UNSIGNED transaction:
   * `await built.sign()` then `await built.submit()` (the wallet signs), or
   * hand `built.tx` to your own signer.
   */
  lockVesting = async (input: VestingScheduleInput): Promise<BuiltTx> => {
    const datum = buildDatum(input);
    return this.builder.build(lockParts({ datum }), { payer: this.wallet });
  };

  /**
   * Build a transaction that spends a vesting UTxO and releases the vested
   * portion to the beneficiary (via the payer's change), returning the
   * unvested remainder to the script when anything is left. `validFrom`
   * defaults to now; it is the on-chain "now" the vested amount is computed
   * at, so set it to the current time. Returns the built, UNSIGNED
   * transaction, as `lockVesting` does.
   */
  claimVesting = async (
    vestingUtxo: UTxO,
    datum: VestingDatum,
    validFrom: number = Date.now(),
  ): Promise<BuiltTx> => {
    return this.builder.build(
      claimParts({ vestingUtxo, datum, validFrom }),
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction that recovers a vesting UTxO to the locker after
   * `recoveryTime` (strictly). `validFrom` defaults to now. Returns the built,
   * UNSIGNED transaction, as `lockVesting` does.
   */
  cancelVesting = async (
    vestingUtxo: UTxO,
    datum: VestingDatum,
    validFrom: number = Date.now(),
  ): Promise<BuiltTx> => {
    return this.builder.build(
      cancelParts({ vestingUtxo, datum, validFrom }),
      { payer: this.wallet },
    );
  };

  /**
   * Find the vesting UTxO produced by a `lockVesting` transaction: the output
   * carrying an inline datum (the one locked at the script address).
   */
  getVestingUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find((u) => u.output.plutusData !== undefined);
  };

  /** Decode the datum of a vesting UTxO fetched from the chain. */
  getDatum = (vestingUtxo: UTxO): VestingDatum => {
    if (vestingUtxo.output.plutusData === undefined) {
      throw new Error("Vesting UTxO has no inline datum");
    }
    return decodeDatum(vestingUtxo.output.plutusData);
  };

  /** Lovelace vested by `now` under a datum's schedule (ada bundle entry). */
  vestedAt = (datum: VestingDatum, now: number = Date.now()): bigint => {
    const ada = datum.vesting.find(
      (a) => a.policyId === "" && a.assetName === "",
    );
    if (!ada) return 0n;
    return vestedQuantity(ada.total, datum.startTime, datum.endTime, now);
  };
}
