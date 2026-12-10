import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  IEvaluator,
  ISubmitter,
  KupoProvider,
  MeshWallet,
  NetworkInput,
  OgmiosProvider,
  YaciProvider,
} from "@meshsdk/core";

import { VestLockContract } from "./contract.js";

// Node-only helpers: reading configuration from the environment and wiring up a
// provider + wallet. Importing this in a browser bundle would pull in `node:fs`
// (via dotenv); frontends import the package root ("." → ./contract), which
// already carries the bundled blueprint, and build their own BrowserWallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type Network = keyof typeof NETWORK_IDS;

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// How this project reaches the chain. The choice is driven entirely by the
// shared ../.env, which is the cardano-init interface contract's connection
// seam — this code never names the tool that wrote it:
//
//   • INDEXER_URL set → a local devnet is up (e.g. Yaci DevKit). Use a
//     YaciProvider against its Blockfrost-compatible API; no API key is
//     needed, and the devnet's faucet (YACI_ADMIN_URL) can fund wallets.
//   • OGMIOS_URL set → an Ogmios instance (e.g. the manual devnet: node +
//     Ogmios + Kupo, no yaci-store). UTxOs come from Kupo (KUPO_URL, default
//     same host port 1442), submission and protocol parameters from Ogmios;
//     the two are combined into one provider. Funding is manual
//     (cardano-cli from a genesis key), there is no faucet endpoint.
//   • neither set → Demeter's Blockfrost-compatible API, which needs
//     DEMETER_API_KEY.
//
// Kupo indexes UTxOs; Ogmios submits. One object does both, so the contract
// and the wallet can share it like a single provider.
export type OgmiosKupoProvider = KupoProvider & ISubmitter & IEvaluator;

export type ChainProvider =
  | BlockfrostProvider
  | OgmiosKupoProvider
  | YaciProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "ogmios"; url: string; kupoUrl: string }
  | { kind: "blockfrost"; url: string };

export type VestLockEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult =
  | { ok: true; env: VestLockEnv }
  | { ok: false; missing: string[] };

/**
 * Load configuration from the environment. Reads the given dotenv files (the
 * shared `../.env` for CARDANO_NETWORK + the infrastructure connection details,
 * and the gitignored `.env.local` for secrets) without overriding anything
 * already set in `process.env`.
 *
 * Connecting to a local devnet (INDEXER_URL or OGMIOS_URL set): requires
 * MNEMONIC. Connecting to Demeter (neither set): requires DEMETER_API_KEY and
 * MNEMONIC. CARDANO_NETWORK is optional (preview | preprod | mainnet;
 * default preview).
 */
export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preview") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
  const ogmiosUrl = (process.env.OGMIOS_URL ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS))
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");

  // The connection seam: a local devnet (INDEXER_URL, then OGMIOS_URL) wins
  // over Demeter.
  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else if (ogmiosUrl) {
    // Kupo defaults to the same host on its standard port (1442).
    const kupoUrl = (process.env.KUPO_URL ?? "").trim() || deriveKupoUrl(ogmiosUrl);
    provider = { kind: "ogmios", url: ogmiosUrl, kupoUrl };
  } else {
    const apiKey = (process.env.DEMETER_API_KEY ?? "").trim();
    if (!apiKey) missing.push("DEMETER_API_KEY (or start a local devnet: INDEXER_URL or OGMIOS_URL)");
    provider = {
      kind: "blockfrost",
      url: demeterUrl(network in NETWORK_IDS ? network : "preview", apiKey),
    };
  }

  // A signing wallet is needed in both modes.
  if (!mnemonicRaw.trim()) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

/** Kupo's URL for an Ogmios URL on the same host (Kupo's standard port). */
function deriveKupoUrl(ogmiosUrl: string): string {
  try {
    const u = new URL(ogmiosUrl);
    u.port = "1442";
    u.pathname = "";
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return ogmiosUrl;
  }
}

// Ogmios serves protocol parameters in its own nested shape (ada/lovelace
// objects, ratios as "n/d" strings); Mesh's transaction builder expects the
// flat `Protocol` shape. Convert one to the other. Only the fields the
// builder reads are mapped; `epoch` is not served by Ogmios and is unused
// while building, so it is 0.
type OgmiosProtocol = Record<string, unknown>;
const lovelace = (v: unknown): number =>
  Number((v as { ada?: { lovelace?: number } })?.ada?.lovelace ?? 0);
const bytesOf = (v: unknown): number =>
  Number((v as { bytes?: number })?.bytes ?? 0);
const ratio = (v: unknown): number => {
  const [n, d] = String(v ?? "0").split("/");
  return Number(n) / (Number(d) || 1);
};
function ogmiosProtocolToMesh(raw: OgmiosProtocol) {
  const mem = (raw.maxExecutionUnitsPerTransaction ?? {}) as Record<string, number>;
  const block = (raw.maxExecutionUnitsPerBlock ?? {}) as Record<string, number>;
  const prices = (raw.scriptExecutionPrices ?? {}) as Record<string, string>;
  const refScripts = (raw.minFeeReferenceScripts ?? {}) as Record<string, number>;
  return {
    epoch: 0,
    minFeeA: Number(raw.minFeeCoefficient ?? 0),
    minFeeB: lovelace(raw.minFeeConstant),
    maxBlockSize: bytesOf(raw.maxBlockBodySize),
    maxTxSize: bytesOf(raw.maxTransactionSize),
    maxBlockHeaderSize: bytesOf(raw.maxBlockHeaderSize),
    keyDeposit: lovelace(raw.stakeCredentialDeposit),
    poolDeposit: lovelace(raw.stakePoolDeposit),
    decentralisation: 0,
    minPoolCost: String(lovelace(raw.minStakePoolCost)),
    priceMem: ratio(prices.memory),
    priceStep: ratio(prices.cpu),
    maxTxExMem: String(mem.memory ?? 0),
    maxTxExSteps: String(mem.cpu ?? 0),
    maxBlockExMem: String(block.memory ?? 0),
    maxBlockExSteps: String(block.cpu ?? 0),
    maxValSize: bytesOf(raw.maxValueSize),
    collateralPercent: Number(raw.collateralPercentage ?? 0),
    maxCollateralInputs: Number(raw.maxCollateralInputs ?? 0),
    coinsPerUtxoSize: Number(raw.minUtxoDepositCoefficient ?? 0),
    minFeeRefScriptCostPerByte: Number(refScripts.base ?? 0),
  };
}

// Cost models in Ogmios's shape ("plutus:v1" → number[]) to Mesh's shape.
function ogmiosCostModelsToMesh(raw: OgmiosProtocol) {
  const models = (raw.plutusCostModels ?? {}) as Record<string, number[]>;
  return {
    PlutusV1: models["plutus:v1"] ?? [],
    PlutusV2: models["plutus:v2"] ?? [],
    PlutusV3: models["plutus:v3"] ?? [],
  };
}

/** Construct the chain provider described by the resolved environment. */
export function createProvider(config: ProviderConfig): ChainProvider {
  if (config.kind === "yaci") {
    // Two-arg form wires up the faucet/topup admin API when available.
    return config.adminUrl
      ? new YaciProvider(config.url, config.adminUrl)
      : new YaciProvider(config.url);
  }
  if (config.kind === "ogmios") {
    const kupo = new KupoProvider(config.kupoUrl);
    const ogmios = new OgmiosProvider(config.url);
    // Kupo serves UTxOs (and most reads); Ogmios submits transactions and
    // serves protocol parameters + cost models. Attach Ogmios's submit /
    // evaluate / protocol methods onto the Kupo instance so the result is
    // one IFetcher & ISubmitter the contract and the wallet can share.
    const provider = kupo as unknown as OgmiosKupoProvider;
    provider.submitTx = ogmios.submitTx.bind(ogmios);
    provider.evaluateTx = ogmios.evaluateTx.bind(ogmios);
    provider.fetchProtocolParameters = (async () =>
      ogmiosProtocolToMesh(
        (await ogmios.fetchProtocolParameters()) as unknown as OgmiosProtocol,
      )) as OgmiosKupoProvider["fetchProtocolParameters"];
    // Kupo indexes UTxOs but never returns their datums, and the contract
    // needs the inline datum to find a vesting UTxO (getVestingUtxo) and to
    // decode it. Enrich every fetched UTxO that carries one: one matches
    // call per address gives each output's datum hash, then one datums call
    // per inline datum gives its CBOR.
    const kupoBase = config.kupoUrl.replace(/\/$/, "");
    type KupoMatch = {
      transaction_id: string;
      output_index: number;
      datum_hash?: string | null;
      datum_type?: string | null;
    };
    const enrichWithDatum = async <T extends { input: { txHash: string; outputIndex: number }; output: { address: string; dataHash?: string; plutusData?: string } }>(
      utxos: T[],
    ): Promise<T[]> => {
      const byAddress = new Map<string, T[]>();
      for (const u of utxos) {
        const list = byAddress.get(u.output.address) ?? [];
        list.push(u);
        byAddress.set(u.output.address, list);
      }
      for (const [address, list] of byAddress) {
        let matches: KupoMatch[];
        try {
          const res = await fetch(`${kupoBase}/matches/${address}?unspent`);
          if (!res.ok) continue;
          matches = (await res.json()) as KupoMatch[];
        } catch {
          continue;
        }
        for (const m of matches) {
          if (m.datum_type !== "inline" || !m.datum_hash) continue;
          const target = list.find(
            (u) =>
              u.input.txHash === m.transaction_id &&
              u.input.outputIndex === m.output_index,
          );
          if (!target || target.output.plutusData !== undefined) continue;
          try {
            const dRes = await fetch(`${kupoBase}/datums/${m.datum_hash}`);
            if (!dRes.ok) continue;
            const { datum } = (await dRes.json()) as { datum?: string };
            if (typeof datum === "string") {
              target.output.dataHash = m.datum_hash;
              target.output.plutusData = datum;
            }
          } catch {
            // datum unavailable — leave the UTxO unenriched
          }
        }
      }
      return utxos;
    };
    provider.fetchCostModels = (async () => {
      const models = ogmiosCostModelsToMesh(
        (await ogmios.fetchProtocolParameters()) as unknown as OgmiosProtocol,
      );
      return [models.PlutusV1, models.PlutusV2, models.PlutusV3];
    }) as OgmiosKupoProvider["fetchCostModels"];
    const kupoFetchUTxOs = kupo.fetchUTxOs.bind(kupo);
    provider.fetchUTxOs = (async (hash: string, index?: number) =>
      enrichWithDatum(await kupoFetchUTxOs(hash, index))) as OgmiosKupoProvider["fetchUTxOs"];
    const kupoFetchAddressUTxOs = kupo.fetchAddressUTxOs.bind(kupo);
    provider.fetchAddressUTxOs = (async (address: string, asset?: string) =>
      enrichWithDatum(await kupoFetchAddressUTxOs(address, asset))) as OgmiosKupoProvider["fetchAddressUTxOs"];
    return provider;
  }
  // A URL (not a project id) selects Mesh's custom-endpoint mode.
  return new BlockfrostProvider(config.url);
}

/**
 * The network to build for. A public network is known by name. A local
 * devnet is described as a `customNetwork` with its own slot clock (it
 * restarts with a new genesis): its slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and its start from
 * the latest block's time and slot. For Ogmios the same clock is derived from
 * its `/health` endpoint (last known tip slot + last tip update time).
 */
export async function resolveNetwork(
  env: VestLockEnv,
  provider: ChainProvider,
): Promise<NetworkInput> {
  if (env.provider.kind === "ogmios") {
    const res = await fetch(`${env.provider.url.replace(/\/$/, "")}/health`);
    if (!res.ok) throw new Error(`Ogmios health check failed: HTTP ${res.status}`);
    const health = (await res.json()) as {
      lastKnownTip?: { slot?: number };
      lastTipUpdate?: string;
    };
    const slot = Number(health?.lastKnownTip?.slot);
    const time = Date.parse(health?.lastTipUpdate ?? "");
    if (!Number.isFinite(slot) || !Number.isFinite(time)) {
      throw new Error("Ogmios returned no tip to derive the devnet slot timing");
    }
    return customNetwork({
      name: "devnet",
      magic: 42,
      systemStart: time - slot * 1000,
      slotLengthMs: 1000,
      epochLength: 600,
    });
  }

  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * Wire up a provider (Yaci devnet, Ogmios, or Demeter, per the environment), a
 * mnemonic-backed MeshWallet, and a VestLockContract. The contract uses the
 * blueprint bundled at build time. The wallet is initialized and ready to use.
 * Backend convenience; a frontend passes its CIP-30 wallet API and constructs
 * VestLockContract directly.
 */
export async function createVestLockContractFromEnv(options: {
  env: VestLockEnv;
}): Promise<{
  contract: VestLockContract;
  wallet: MeshWallet;
  provider: ChainProvider;
}> {
  const { env } = options;
  // The wallet and the contract share this one provider object on purpose:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and each transaction's submit() clears that cache, so the next
  // build sees the UTxOs the last one spent as gone.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();

  const contract = new VestLockContract({
    provider,
    network: await resolveNetwork(env, provider),
    wallet,
  });

  return { contract, wallet, provider };
}
/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op on Demeter (use a pre-funded wallet
 * there) and on Ogmios (fund manually, e.g. cardano-cli from a genesis key).
 * Requires YACI_ADMIN_URL to have been published to ../.env by the
 * devnet's `just dev`.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: ChainProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
