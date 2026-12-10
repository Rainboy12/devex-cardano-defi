// Manual-devnet round-trip for VestLock (mirrors
// off-chain/src/contract.integration.test.ts, but against the manual devnet:
// cardano-node + Ogmios + Kupo, no yaci-store, no faucet).
//
// Run from off-chain/ with OGMIOS_URL + MNEMONIC set; the wallet must already
// be funded (cardano-cli from a genesis utxo key). Exits non-zero on any
// failed assertion.
//
//   OGMIOS_URL=http://localhost:1337 MNEMONIC="<24 words>" node /tmp/vestlock-roundtrip.mjs
import { loadEnv, createVestLockContractFromEnv } from "../dist/node.js";
import {
  buildDatum,
  paymentKeyHashOf,
  VestLockContract,
  vestedQuantity,
} from "../dist/contract.js";

const HOUR = 60 * 60 * 1000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg) => {
  console.error(`✗ FAIL: ${msg}`);
  process.exit(1);
};
const ok = (cond, msg) => {
  if (!cond) fail(msg);
  console.log(`✓ ${msg}`);
};

async function poll(fn, pred, tries = 90, ms = 1000) {
  let last;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (pred(last)) return last;
    await wait(ms);
  }
  throw new Error(`timed out waiting (last: ${JSON.stringify(last)?.slice(0, 200)})`);
}

async function confirmed(provider, txHash) {
  await poll(
    () => provider.fetchUTxOs(txHash).catch(() => []),
    (utxos) => utxos.length > 0,
  );
}

const loaded = loadEnv();
if (!loaded.ok) fail(`env missing: ${loaded.missing.join(", ")}`);
const { contract, wallet, provider } = await createVestLockContractFromEnv({
  env: loaded.env,
});
const address = await wallet.getChangeAddress();
const keyHash = paymentKeyHashOf(address);
console.log(`wallet: ${address}`);
console.log(`script: ${contract.getScriptAddress(0)}`);

const utxos = await poll(
  () => provider.fetchAddressUTxOs(address),
  (u) => u.length >= 1,
);
console.log(`funded: ${utxos.length} UTxO(s) at the wallet`);

// --- 1. Partial claim mid-schedule -----------------------------------------
console.log("\n--- 1. Partial claim (10 ADA, [now-1h, now+1h]) ---");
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
console.log(`lock tx: ${lock1.txHash}`);
await confirmed(provider, lock1.txHash);
const utxo1 = await contract.getVestingUtxo(lock1.txHash);
ok(!!utxo1, "lock produced a vesting UTxO");

const claimNow = Date.now();
const claim1 = await contract.claimVesting(utxo1, partial, claimNow);
await claim1.sign();
await claim1.submit();
console.log(`claim tx: ${claim1.txHash}`);
await confirmed(provider, claim1.txHash);
const continuation = await contract.getVestingUtxo(claim1.txHash);
ok(!!continuation, "partial claim left a continuation UTxO");
const contLovelace = BigInt(
  continuation.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0",
);
const expectedRemainder =
  10_000_000n - vestedQuantity(10_000_000n, partial.startTime, partial.endTime, claimNow);
console.log(`continuation holds ${contLovelace} lovelace, expected ~${expectedRemainder}`);
ok(
  contLovelace - expectedRemainder < 100_000n &&
    expectedRemainder - contLovelace < 100_000n,
  "continuation holds total - vested (±100k lovelace)",
);

// --- 2. Full claim after end -----------------------------------------------
console.log("\n--- 2. Full claim (10 ADA, [now-2h, now-1h]) ---");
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
console.log(`lock tx: ${lock2.txHash}`);
await confirmed(provider, lock2.txHash);
const utxo2 = await contract.getVestingUtxo(lock2.txHash);
ok(!!utxo2, "lock produced a vesting UTxO");
const claim2 = await contract.claimVesting(utxo2, full);
await claim2.sign();
await claim2.submit();
console.log(`claim tx: ${claim2.txHash}`);
await confirmed(provider, claim2.txHash);
ok(/^[0-9a-f]{64}$/.test(claim2.txHash), "full claim tx hash is well-formed");
ok(
  (await contract.getVestingUtxo(claim2.txHash)) === undefined,
  "full claim left no continuation UTxO",
);

// --- 3. Cancel after recovery ----------------------------------------------
console.log("\n--- 3. Cancel (10 ADA, [now-3h, now-2h], recovery now-1h) ---");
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
console.log(`lock tx: ${lock3.txHash}`);
await confirmed(provider, lock3.txHash);
const utxo3 = await contract.getVestingUtxo(lock3.txHash);
ok(!!utxo3, "lock produced a vesting UTxO");
const cancel = await contract.cancelVesting(utxo3, cancelled);
await cancel.sign();
await cancel.submit();
console.log(`cancel tx: ${cancel.txHash}`);
await confirmed(provider, cancel.txHash);
ok(/^[0-9a-f]{64}$/.test(cancel.txHash), "cancel tx hash is well-formed");
ok(
  (await contract.getVestingUtxo(cancel.txHash)) === undefined,
  "cancel left no continuation UTxO",
);

console.log("\nALL ROUND-TRIP SCENARIOS PASSED");
