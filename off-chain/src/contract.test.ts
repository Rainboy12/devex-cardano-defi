import { describe, expect, it } from "vitest";

import {
  buildDatum,
  decodeDatum,
  getBundledValidatorCode,
  getBundledValidatorHash,
  hasBundledBlueprint,
  PINNED_VALIDATOR_HASH,
  VestLockContract,
  vestedQuantity,
} from "./contract.js";
import { serializeData } from "@meshsdk/core";
import { vestingDatumToData } from "@contracts-library/meshjs";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so these run only once the on-chain component
// has been built. They need no wallet or network — script derivation, datum
// encoding, and the vesting math are pure.
const bundled = hasBundledBlueprint();

const KEY_HASH = "11".repeat(28);
const LOCKER_HASH = "44".repeat(28);

function sampleDatum() {
  return buildDatum({
    beneficiaryKeyHash: KEY_HASH,
    lockerKeyHash: LOCKER_HASH,
    totalLovelace: 100_000_000n,
    startTime: 1000,
    endTime: 2000,
    recoveryTime: 3000,
  });
}

describe("VestLock off-chain", () => {
  it.runIf(bundled)("bundles the linear_vesting validator from the blueprint", () => {
    const code = getBundledValidatorCode();
    expect(code.length).toBeGreaterThan(0);
  });

  it.runIf(bundled)(
    "our build reproduces ContractsLibrary's pinned validator hash",
    () => {
      // Same Aiken version, same library version, same wrapper source — the
      // script must be byte-identical to the library's pinned blueprint, or
      // the off-chain builders (which pin that script) would be wrong.
      expect(getBundledValidatorHash()).toBe(PINNED_VALIDATOR_HASH);
    },
  );

  it.runIf(bundled)("constructs a contract over the bundled blueprint", () => {
    const contract = new VestLockContract({
      // Pure checks do not touch these; cast for the offline test.
      provider: undefined as never,
      wallet: undefined as never,
      network: "preview",
    });
    // Test-network script addresses are bech32 with the `addr_test` HRP.
    expect(contract.getScriptAddress(0).startsWith("addr_test")).toBe(true);
  });

  it("vestedQuantity mirrors the on-chain linear release", () => {
    const total = 100n;
    expect(vestedQuantity(total, 1000, 2000, 500)).toBe(0n);
    expect(vestedQuantity(total, 1000, 2000, 1000)).toBe(0n);
    expect(vestedQuantity(total, 1000, 2000, 1500)).toBe(50n);
    expect(vestedQuantity(total, 1000, 2000, 1999)).toBe(99n);
    expect(vestedQuantity(total, 1000, 2000, 2000)).toBe(100n);
    expect(vestedQuantity(total, 1000, 2000, 5000)).toBe(100n);
  });

  it("datum encoding round-trips through CBOR", () => {
    const datum = sampleDatum();
    const cbor = serializeData(vestingDatumToData(datum));
    const decoded = decodeDatum(cbor);
    expect(decoded).toEqual(datum);
  });

  it.runIf(bundled)("lock rejects a malformed schedule", async () => {
    const contract = new VestLockContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preview",
    });
    // endTime must be after startTime (and recoveryTime after endTime).
    await expect(
      contract.lockVesting({
        beneficiaryKeyHash: KEY_HASH,
        lockerKeyHash: LOCKER_HASH,
        totalLovelace: 1_000_000n,
        startTime: 2000,
        endTime: 1000,
        recoveryTime: 3000,
      }),
    ).rejects.toThrow(/startTime < endTime/);
  });
});
