import {
  getBundledValidatorCode,
  getBundledValidatorHash,
  hasBundledBlueprint,
  PINNED_VALIDATOR_HASH,
  paymentKeyHashOf,
} from "./contract.js";
import { createVestLockContractFromEnv, loadEnv, topupOnDevnet } from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the `lock` / `claim` /
// `cancel` commands. It submits real transactions when the blueprint is bundled
// and the required environment variables are present, and degrades to guidance
// otherwise. The blueprint is bundled from ../blueprint/plutus.json before this
// runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
// In this demo the wallet is both locker and beneficiary (one mnemonic); in
// production they are different keys. Times are POSIX milliseconds.
//
//   npm start                                  # status: blueprint + env readiness
//   npx tsx src/cli.ts lock <lovelace> [days]  # lock ada, vesting over <days> (default 30)
//   npx tsx src/cli.ts claim <lockTxHash>      # claim the vested portion now
//   npx tsx src/cli.ts cancel <lockTxHash>     # recover after recoveryTime
//   npx tsx src/cli.ts schedule <lockTxHash>   # show vested / claimable / remainder

const DAY_MS = 24 * 60 * 60 * 1000;

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const code = getBundledValidatorCode();
  const hash = getBundledValidatorHash();
  console.log("Bundled on-chain blueprint:");
  console.log(`  linear_vesting (spend): ${code.length} hex chars`);
  console.log(`  validator hash:         ${hash}`);
  console.log(
    `  matches ContractsLibrary pinned hash: ${hash === PINNED_VALIDATOR_HASH}`,
  );
  console.log("");

  const env = loadEnv();
  if (env.ok) {
    console.log("Environment ready.");
    console.log("Run a transaction:");
    console.log("  npx tsx src/cli.ts lock <lovelace> [days]");
    console.log("  npx tsx src/cli.ts claim <lockTxHash>");
    console.log("  npx tsx src/cli.ts cancel <lockTxHash>");
    console.log("  npx tsx src/cli.ts schedule <lockTxHash>");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

async function lock(lovelace: string, daysArg?: string): Promise<void> {
  const env = requireEnv();
  const { contract, wallet, provider } = await createVestLockContractFromEnv({ env });

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  const days = daysArg === undefined ? 30 : Number(daysArg);
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error("days must be a positive number");
  }
  const keyHash = paymentKeyHashOf(address);
  const now = Date.now();
  const input = {
    beneficiaryKeyHash: keyHash,
    lockerKeyHash: keyHash,
    totalLovelace: BigInt(lovelace),
    startTime: now,
    endTime: now + days * DAY_MS,
    recoveryTime: now + days * DAY_MS + 30 * DAY_MS,
  };

  const built = await contract.lockVesting(input);
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;

  console.log(`Locked ${Number(lovelace) / 1_000_000} ADA for linear vesting.`);
  console.log(`  tx: ${txHash}`);
  console.log(`  script: ${contract.getScriptAddress(0)}`);
  console.log(`  start:    ${new Date(input.startTime).toISOString()}`);
  console.log(`  end:      ${new Date(input.endTime).toISOString()} (fully vested)`);
  console.log(`  recovery: ${new Date(input.recoveryTime).toISOString()} (locker may cancel)`);
  console.log("Once it is confirmed on chain, claim the vested portion with:");
  console.log(`  npx tsx src/cli.ts claim ${txHash}`);
  console.log("Or inspect the schedule with:");
  console.log(`  npx tsx src/cli.ts schedule ${txHash}`);
}

async function loadVesting(lockTxHash: string) {
  const env = requireEnv();
  const { contract } = await createVestLockContractFromEnv({ env });
  const utxo = await contract.getVestingUtxo(lockTxHash);
  if (utxo === undefined) {
    throw new Error(
      `No vesting UTxO (output with an inline datum) found in tx ${lockTxHash}.`,
    );
  }
  return { contract, utxo, datum: contract.getDatum(utxo) };
}

async function claim(lockTxHash: string): Promise<void> {
  const { contract, utxo, datum } = await loadVesting(lockTxHash);
  const now = Date.now();
  const vested = contract.vestedAt(datum, now);
  console.log(`Vested now: ${vested} lovelace (${Number(vested) / 1_000_000} ADA).`);
  if (vested === 0n) {
    throw new Error("Nothing vested yet — wait until after startTime.");
  }
  const built = await contract.claimVesting(utxo, datum, now);
  await built.sign();
  await built.submit();
  console.log("Claimed the vested portion (remainder stays locked).");
  console.log(`  tx: ${built.txHash}`);
}

async function cancel(lockTxHash: string): Promise<void> {
  const { contract, utxo, datum } = await loadVesting(lockTxHash);
  const now = Date.now();
  if (now <= datum.recoveryTime) {
    throw new Error(
      `Cannot cancel yet — recoveryTime is ${new Date(datum.recoveryTime).toISOString()}.`,
    );
  }
  const built = await contract.cancelVesting(utxo, datum, now);
  await built.sign();
  await built.submit();
  console.log("Cancelled: the remaining bundle was recovered to the locker.");
  console.log(`  tx: ${built.txHash}`);
}

async function schedule(lockTxHash: string): Promise<void> {
  const { contract, utxo, datum } = await loadVesting(lockTxHash);
  const now = Date.now();
  const locked = BigInt(
    (utxo.output.amount as { unit: string; quantity: string }[]).find(
      (a) => a.unit === "lovelace",
    )?.quantity ?? "0",
  );
  const total = datum.vesting.find(
    (a) => a.policyId === "" && a.assetName === "",
  )?.total ?? 0n;
  const vested = contract.vestedAt(datum, now);
  const claimed = total - locked;
  const claimable = vested > claimed ? vested - claimed : 0n;
  console.log(`Vesting schedule for ${lockTxHash.slice(0, 16)}…`);
  console.log(`  total:     ${total} lovelace (${Number(total) / 1_000_000} ADA)`);
  console.log(`  locked:    ${locked} lovelace`);
  console.log(`  claimed:   ${claimed} lovelace`);
  console.log(`  vested:    ${vested} lovelace (as of now)`);
  console.log(`  claimable: ${claimable} lovelace`);
  console.log(`  start:     ${new Date(datum.startTime).toISOString()}`);
  console.log(`  end:       ${new Date(datum.endTime).toISOString()}`);
  console.log(`  recovery:  ${new Date(datum.recoveryTime).toISOString()}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "lock":
      if (args.length < 1) {
        throw new Error("usage: lock <lovelace> [days]");
      }
      await lock(args[0]!, args[1]);
      break;
    case "claim":
      if (args.length < 1) {
        throw new Error("usage: claim <lockTxHash>");
      }
      await claim(args[0]!);
      break;
    case "cancel":
      if (args.length < 1) {
        throw new Error("usage: cancel <lockTxHash>");
      }
      await cancel(args[0]!);
      break;
    case "schedule":
      if (args.length < 1) {
        throw new Error("usage: schedule <lockTxHash>");
      }
      await schedule(args[0]!);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | lock | claim | cancel | schedule`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
