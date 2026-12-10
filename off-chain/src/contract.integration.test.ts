import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  buildDatum,
  hasBundledBlueprint,
  paymentKeyHashOf,
  VestLockContract,
  vestedQuantity,
} from "./contract.js";
import { resolveNetwork } from "./node.js";

// End-to-end integration test: full lock → claim → cancel round-trips against a
// real local devnet (Yaci DevKit). It is gated so it runs ONLY when a devnet is
// available and the on-chain blueprint has been built:
//
//   • INDEXER_URL — written to ../.env by `just -f test/Justfile dev`, or
//     exported by the testing component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package — only the unit-tested `contract.ts` does.
//
// The devnet clock is real time, so each scenario uses a schedule already
// part-way (or fully) through its window instead of waiting: partial claim
// mid-schedule, full claim after end, cancel after recovery.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set). The top-level `just test`
// also runs this suite standalone with no devnet (blank INDEXER_URL) before the
// devnet phase; that skip is expected and must stay green. So strict mode fails
// only when the devnet is up yet the round-trip still can't run (e.g. the
// on-chain blueprint wasn't bundled) — a real, actionable breakage.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("VestLock round-trip on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/**
 * Wait until a submitted tx is on-chain (its outputs are queryable). The
 * indexer returns 404 for a not-yet-included tx, so tolerate errors and retry.
 */
async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet — keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}

const HOUR = 60 * 60 * 1000;

(canRun ? describe : describe.skip)("VestLock round-trip on a Yaci devnet", () => {
  it("locks, partially claims, fully claims, and cancels", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // A fresh throwaway wallet — no seed phrase needed, the devnet faucet funds
    // it. (brew() returns the mnemonic words; tolerate string or string[].)
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    const keyHash = paymentKeyHashOf(address);

    // Fund from the faucet: a small UTxO usable as collateral + a large one to
    // spend. NOTE: Yaci's topup amount is in ADA, not lovelace. Wait until both
    // UTxOs are indexed before building a transaction.
    await provider.addressTopup(address, "10"); // 10 ADA (collateral)
    await provider.addressTopup(address, "10000"); // 10,000 ADA (funds)
    await poll(
      () => provider.fetchAddressUTxOs(address),
      (utxos) => utxos.length >= 2,
    );

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: words,
      },
      provider,
    );
    const contract = new VestLockContract({ provider, network, wallet });

    // --- 1. Partial claim mid-schedule -------------------------------------
    // 10 ADA over [now-1h, now+1h], recovery at now+2h: ~50% vested now.
    const now1 = Date.now();
    const partial = buildDatum({
      beneficiaryKeyHash: keyHash,
      lockerKeyHash: keyHash,
      totalLovelace: 10_000_000n,
      startTime: now1 - HOUR,
      endTime: now1 + HOUR,
      recoveryTime: now1 + 2 * HOUR,
    });
    const lock1 = await contract.lockVesting({
      beneficiaryKeyHash: keyHash,
      lockerKeyHash: keyHash,
      totalLovelace: 10_000_000n,
      startTime: now1 - HOUR,
      endTime: now1 + HOUR,
      recoveryTime: now1 + 2 * HOUR,
    });
    await lock1.sign();
    await lock1.submit();
    await confirmed(provider, lock1.txHash);

    const utxo1 = await contract.getVestingUtxo(lock1.txHash);
    expect(utxo1, "the lock tx should produce a vesting UTxO").toBeDefined();

    const claimNow = Date.now();
    const claim1 = await contract.claimVesting(utxo1!, partial, claimNow);
    await claim1.sign();
    await claim1.submit();
    await confirmed(provider, claim1.txHash);

    // The claim leaves a continuation UTxO holding the unvested remainder
    // (total - vested at claim time, ~5 ADA here).
    const continuation = await contract.getVestingUtxo(claim1.txHash);
    expect(continuation, "a partial claim must leave a continuation UTxO").toBeDefined();
    const contLovelace = BigInt(
      continuation!.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
    );
    const expectedRemainder =
      10_000_000n - vestedQuantity(10_000_000n, partial.startTime, partial.endTime, claimNow);
    expect(contLovelace - expectedRemainder < 100_000n).toBe(true);
    expect(expectedRemainder - contLovelace < 100_000n).toBe(true);

    // --- 2. Full claim after end -------------------------------------------
    // 10 ADA over [now-2h, now-1h]: fully vested, no continuation needed.
    const now2 = Date.now();
    const full = buildDatum({
      beneficiaryKeyHash: keyHash,
      lockerKeyHash: keyHash,
      totalLovelace: 10_000_000n,
      startTime: now2 - 2 * HOUR,
      endTime: now2 - HOUR,
      recoveryTime: now2 + HOUR,
    });
    const lock2 = await contract.lockVesting({
      beneficiaryKeyHash: keyHash,
      lockerKeyHash: keyHash,
      totalLovelace: 10_000_000n,
      startTime: now2 - 2 * HOUR,
      endTime: now2 - HOUR,
      recoveryTime: now2 + HOUR,
    });
    await lock2.sign();
    await lock2.submit();
    await confirmed(provider, lock2.txHash);

    const utxo2 = await contract.getVestingUtxo(lock2.txHash);
    expect(utxo2, "the lock tx should produce a vesting UTxO").toBeDefined();

    const claim2 = await contract.claimVesting(utxo2!, full);
    await claim2.sign();
    await claim2.submit();
    await confirmed(provider, claim2.txHash);
    expect(claim2.txHash).toMatch(/^[0-9a-f]{64}$/);
    // Fully vested: the claim produces no continuation UTxO.
    expect(await contract.getVestingUtxo(claim2.txHash)).toBeUndefined();

    // --- 3. Cancel after recovery ------------------------------------------
    // 10 ADA over [now-3h, now-2h], recovery at now-1h: locker recovers all.
    const now3 = Date.now();
    const cancelled = buildDatum({
      beneficiaryKeyHash: keyHash,
      lockerKeyHash: keyHash,
      totalLovelace: 10_000_000n,
      startTime: now3 - 3 * HOUR,
      endTime: now3 - 2 * HOUR,
      recoveryTime: now3 - HOUR,
    });
    const lock3 = await contract.lockVesting({
      beneficiaryKeyHash: keyHash,
      lockerKeyHash: keyHash,
      totalLovelace: 10_000_000n,
      startTime: now3 - 3 * HOUR,
      endTime: now3 - 2 * HOUR,
      recoveryTime: now3 - HOUR,
    });
    await lock3.sign();
    await lock3.submit();
    await confirmed(provider, lock3.txHash);

    const utxo3 = await contract.getVestingUtxo(lock3.txHash);
    expect(utxo3, "the lock tx should produce a vesting UTxO").toBeDefined();

    const cancel = await contract.cancelVesting(utxo3!, cancelled);
    await cancel.sign();
    await cancel.submit();
    await confirmed(provider, cancel.txHash);
    expect(cancel.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await contract.getVestingUtxo(cancel.txHash)).toBeUndefined();
  }, 300_000);
});
