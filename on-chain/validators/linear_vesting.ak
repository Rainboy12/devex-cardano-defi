//// Reference validator for linear vesting (VestLock).
////
//// A thin wrapper that dispatches on the redeemer and delegates to the
//// reusable logic in `contracts_library/vesting/linear.ak`.
////
//// Provenance: the wrapper shape and all validation logic come from
//// ContractsLibrary (https://github.com/input-output-hk/contracts-library,
//// Apache-2.0, "Linear vesting"), built by alwaystrue for Input Output. The
//// on-chain predicates live in the `input-output-hk/contracts-library-aiken`
//// package (v0.2.0, see ../aiken.toml); this file only wires them into a
//// deployable validator and adds the project-level tests below. Consumers may
//// use this script as-is or embed the `linear` functions in their own
//// validator.

use aiken/interval
use cardano/address.{VerificationKey, from_script, from_verification_key}
use cardano/assets.{from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  find_input, placeholder,
}
use contracts_library/vesting/linear
use contracts_library/vesting/types.{
  Cancel, Claim, VestedAsset, VestingDatum, VestingRedeemer,
}

validator linear_vesting {
  spend(
    datum: Option<VestingDatum>,
    redeemer: VestingRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(vesting_datum) = datum
    when redeemer is {
      Claim -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        linear.validate_claim(vesting_datum, own_input.output, self)
      }
      Cancel -> linear.validate_cancel(vesting_datum, self)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------
// Project-level tests for the wired validator (the library's own unit and
// property tests live in contracts-library-aiken). Fixtures mirror the
// library's test fixtures: a single-asset (ada) schedule of 100 lovelace over
// [1000, 2000] ms, recovery at 3000 ms.

const own_script =
  #"99999999999999999999999999999999999999999999999999999999"

const beneficiary_key =
  #"11111111111111111111111111111111111111111111111111111111"

const locker_key = #"44444444444444444444444444444444444444444444444444444444"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

fn test_datum() -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary_key),
    locker: VerificationKey(locker_key),
    vesting: [VestedAsset { policy: "", name: "", total: 100 }],
    start_time: 1000,
    end_time: 2000,
    recovery_time: 3000,
  }
}

fn test_input(d: VestingDatum, value_lovelace: Int, index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: tx_id,
      output_index: index,
    },
    output: Output {
      address: from_script(own_script),
      value: from_lovelace(value_lovelace),
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn test_continuation(d: VestingDatum, value_lovelace: Int) -> Output {
  Output {
    address: from_script(own_script),
    value: from_lovelace(value_lovelace),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn test_payment(to_key: ByteArray, value_lovelace: Int) -> Output {
  Output {
    address: from_verification_key(to_key),
    value: from_lovelace(value_lovelace),
    datum: NoDatum,
    reference_script: None,
  }
}

fn test_tx(
  now: Int,
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.after(now),
    extra_signatories: signatories,
  }
}

fn test_own_ref(index: Int) -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: index }
}

test success_partial_claim_at_halfway() {
  // now=1500: vested = 100 * (1500-1000)/(2000-1000) = 50, remainder = 50.
  let d = test_datum()
  let tx =
    test_tx(
      1500,
      [test_input(d, 100, 0)],
      [test_continuation(d, 50), test_payment(beneficiary_key, 50)],
      [beneficiary_key],
    )
  linear_vesting.spend(Some(d), Claim, test_own_ref(0), tx)
}

test fail_partial_claim_over_release() fail {
  // now=1500: remainder must be 50, but only 40 is kept back.
  let d = test_datum()
  let tx =
    test_tx(
      1500,
      [test_input(d, 100, 0)],
      [test_continuation(d, 40), test_payment(beneficiary_key, 60)],
      [beneficiary_key],
    )
  linear_vesting.spend(Some(d), Claim, test_own_ref(0), tx)
}

test fail_claim_by_wrong_signer() fail {
  // The locker signs a Claim; only the beneficiary may claim.
  let d = test_datum()
  let tx =
    test_tx(
      1500,
      [test_input(d, 100, 0)],
      [test_continuation(d, 50), test_payment(locker_key, 50)],
      [locker_key],
    )
  linear_vesting.spend(Some(d), Claim, test_own_ref(0), tx)
}

test fail_claim_before_start_takes_funds() fail {
  // now=500: vested = 0, so the full 100 must stay locked.
  let d = test_datum()
  let tx =
    test_tx(
      500,
      [test_input(d, 100, 0)],
      [test_continuation(d, 99), test_payment(beneficiary_key, 1)],
      [beneficiary_key],
    )
  linear_vesting.spend(Some(d), Claim, test_own_ref(0), tx)
}

test success_full_claim_after_end() {
  // now=2000: fully vested, no continuation required.
  let d = test_datum()
  let tx =
    test_tx(
      2000,
      [test_input(d, 100, 0)],
      [test_payment(beneficiary_key, 100)],
      [beneficiary_key],
    )
  linear_vesting.spend(Some(d), Claim, test_own_ref(0), tx)
}

test success_cancel_after_recovery() {
  // now=3001: strictly after recovery_time=3000, locker recovers all.
  let d = test_datum()
  let tx =
    test_tx(
      3001,
      [test_input(d, 100, 0)],
      [test_payment(locker_key, 100)],
      [locker_key],
    )
  linear_vesting.spend(Some(d), Cancel, test_own_ref(0), tx)
}

test fail_cancel_at_recovery_time() fail {
  // now=3000: cancel requires strictly after recovery_time.
  let d = test_datum()
  let tx =
    test_tx(
      3000,
      [test_input(d, 100, 0)],
      [test_payment(locker_key, 100)],
      [locker_key],
    )
  linear_vesting.spend(Some(d), Cancel, test_own_ref(0), tx)
}

test fail_cancel_by_beneficiary() fail {
  // Only the locker may cancel.
  let d = test_datum()
  let tx =
    test_tx(
      3001,
      [test_input(d, 100, 0)],
      [test_payment(beneficiary_key, 100)],
      [beneficiary_key],
    )
  linear_vesting.spend(Some(d), Cancel, test_own_ref(0), tx)
}

test fail_claim_malformed_schedule() fail {
  // start_time >= end_time can never be claimed.
  let d =
    VestingDatum {
      ..test_datum(),
      start_time: 2000,
      end_time: 2000,
    }
  let tx =
    test_tx(
      2500,
      [test_input(d, 100, 0)],
      [test_payment(beneficiary_key, 100)],
      [beneficiary_key],
    )
  linear_vesting.spend(Some(d), Claim, test_own_ref(0), tx)
}

test fail_claim_with_datum_hash() fail {
  // A UTxO locked with a datum hash (no inline datum) can never be claimed.
  let d = test_datum()
  let tx =
    test_tx(
      1500,
      [test_input(d, 100, 0)],
      [test_continuation(d, 50), test_payment(beneficiary_key, 50)],
      [beneficiary_key],
    )
  linear_vesting.spend(None, Claim, test_own_ref(0), tx)
}
