# VestLock — linear vesting protocol

> Product specification for the VestLock dApp (DeFi Cardano Hackathon).
> The on-chain validation logic is ContractsLibrary's **Linear vesting**
> contract; the authoritative, implementation-independent specification of that
> logic is
> [`docs/vesting/spec.md`](https://github.com/input-output-hk/contracts-library/blob/main/docs/vesting/spec.md)
> in the ContractsLibrary repository (Apache-2.0). This document states what
> *this product* ships on top of it: scope, actors, transactions, and the
> differences from the upstream contract. Where the two disagree about
> validator behavior, the upstream spec wins.

## Overview

**VestLock** locks assets for a single **beneficiary** and releases them
**linearly** between a `start_time` and an `end_time`. The beneficiary may
withdraw whatever has vested so far at any time; the rest stays locked under
the same terms. Before `start_time` nothing is claimable; at or after
`end_time` everything is. After a `recovery_time` (strictly after `end_time`)
the **locker** may recover whatever the beneficiary left unclaimed. The
schedule is fixed at lock time and never changes.

This release vests **ada only** (one bundle entry, `("", "", total)`). The
validator supports arbitrary native-asset bundles; multi-asset vesting is a
follow-up, not a redesign — the datum and the off-chain builders already
carry a bundle list.

## Actors

| Actor | Role |
|---|---|
| Locker (grantor) | Creates the vesting UTxO. After `recovery_time` may `Cancel` and recover the remainder. Cannot touch vested funds and cannot recover anything before `recovery_time`. |
| Beneficiary | The only party that may `Claim`, from `start_time` onward. |

In the CLI demo and the devnet integration test, one wallet plays both roles
(the same mnemonic funds the lock and signs the claim/cancel). In production
they are different keys; the datum carries both credentials independently.

## Assets

- **Vested asset**: ada, `total` lovelace, released linearly over
  `[start_time, end_time]`.
- **Min-ADA**: the lock output also satisfies min-UTxO; that ada is part of
  the scheduled total in this release (the datum's ada entry), so no
  unprotected surplus exists.

## Validators

### `linear_vesting` (spending validator)

Unparameterized. The datum is the whole state (see below); the redeemer is
`Claim` (constructor 0) or `Cancel` (constructor 1).

Datum `VestingDatum`:

| Field | Type | Meaning |
|---|---|---|
| `beneficiary` | `Credential` | Who may `Claim`. Key authorizes by signing. |
| `locker` | `Credential` | Who may `Cancel` after `recovery_time`. |
| `vesting` | list of `(policy_id, asset_name, total)` | Original bundle; strictly ascending by `(policy_id, asset_name)`, every total `>= 0`. |
| `start_time` | Int (POSIX ms) | Vesting begins. |
| `end_time` | Int (POSIX ms) | Vesting completes. |
| `recovery_time` | Int (POSIX ms) | Locker may recover from strictly after here. Must be `> end_time`. |

Vested amount (floored, never over-releases):

```
vested(T, start, end, now) =
    0                                  if now <= start
    T                                  if now >= end
    floor( T * (now - start) / (end - start) )   otherwise
```

`now` is the **lower bound of the transaction validity range** — the ledger
guarantees the real slot is `>=` it, and `vested` is non-decreasing, so a
claim can never release more than has actually vested at inclusion time.

Rules (upstream spec §8/§9; the validator enforces all of them):

- **Claim, partial** (`now < end_time`): beneficiary must sign; the schedule
  must satisfy `start_time < end_time` and the bundle must be well-formed;
  for each spent instance, at least `k` continuing outputs (one per spent
  input sharing the same address and datum) must sit at the spent input's
  full address, reproduce the datum byte-for-byte, hold only ada and listed
  assets with no reference script, and each hold at least
  `total - vested(now)` of every asset.
- **Claim, full** (`now >= end_time`): beneficiary must sign; no continuation
  required; the whole bundle may be taken.
- **Cancel** (`now > recovery_time`, strictly): locker must sign; the datum
  must satisfy `start_time < end_time < recovery_time`; no continuation
  required. The locker takes everything remaining, including vested but
  unclaimed funds.
- Only **inline** datums are accepted; a datum-hash input can never be spent.

## Transactions

### Lock

| | |
|---|---|
| Inputs | The locker's funding UTxOs. |
| Outputs | The bundle at the `linear_vesting` script address with the inline datum. |
| Constraints (builder-enforced) | `start_time < end_time < recovery_time`; bundle strictly ascending, totals `>= 0`; output value covers every datum total; no unprotected surplus. The on-chain code does **not** validate the lock — a malformed lock can strand funds, so the builder rejects it. |

### Claim

| | |
|---|---|
| Inputs | The vesting UTxO (+ beneficiary's UTxOs for fees/collateral). |
| Outputs | Partial: a continuation at the same script address with the same datum holding the unvested remainder; the vested portion to the beneficiary (via change). Full: no continuation. |
| Validity range | Lower bound finite, set to the desired "now". |
| Authorization | Beneficiary key in `extra_signatories`. |

### Cancel

| | |
|---|---|
| Inputs | The vesting UTxO (+ locker's UTxOs for fees/collateral). |
| Outputs | Remainder to the locker (via change). |
| Validity range | Lower bound finite and **strictly** after `recovery_time`. |
| Authorization | Locker key in `extra_signatories`. |

## Invariants

1. **No over-release.** After a `Claim` at `now`, each asset's removed amount across all transactions never exceeds `vested(now)` — enforced per instance by the count-preserving continuation rule.
2. **Schedule integrity.** A continuation reproduces the datum exactly and sits at the spent input's full address; neither the schedule nor the stake credential can be edited mid-flight.
3. **Authorization.** Only the beneficiary can `Claim`, only the locker can `Cancel`.
4. **No premature recovery.** `Cancel` requires `now > recovery_time` and `end_time < recovery_time`, so a locker can never reclaim unvested funds.
5. **No merge / double satisfaction.** `k` identical instances require `k` separate continuations, each holding the full remainder.
6. **Fail closed on malformed data.** A malformed bundle is rejected by `Claim` (recoverable by `Cancel` when the schedule is valid); a malformed schedule (`start_time >= end_time`) can be neither claimed nor cancelled — the lock builder must reject it.

## Out of scope (this release)

- Multi-asset bundles (validator supports them; off-chain builders are ada-only for now).
- Cliff schedules (pure linear only, per upstream design).
- Script credentials for beneficiary/locker (key credentials only in the demo; the validator supports script credentials via the withdraw-0 pattern).
- Early locker clawback of unvested funds (by design: recovery only after `recovery_time`).

## Implementation

- Validators: `on-chain/validators/linear_vesting.ak` (thin wrapper over
  ContractsLibrary predicates in `contracts-library-aiken` v0.2.0).
- Transactions: `off-chain/src/contract.ts` (`VestLockContract`) over
  `@contracts-library/meshjs` v0.2.0 builders.
- Compiled validator: `blueprint/plutus.json` (CIP-57 blueprint). Its hash
  must equal ContractsLibrary's pinned hash
  `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` (asserted in
  `off-chain/src/contract.ts` and in the unit tests).
- Demo: `demo/index.html` (schedule visualizer) and `off-chain/src/cli.ts`
  (`lock` / `claim` / `cancel` / `schedule`).
