import { ForkName } from '@lodestar/params';
import { ssz } from '@lodestar/types';

import {
  generateBalanceProof,
  generateBlockRootsProof,
  generateHistoricalStateProof,
  generateValidatorProof,
  generateWithdrawalProof,
} from '../src/common/helpers/proofs.js';
import type { State } from '../src/common/providers/consensus/consensus.js';
import { SUPPORTED_FORKS, type SupportedForkKey, getSsz } from '../src/common/providers/consensus/forks.js';
import { deserializePartialStateView } from '../src/common/providers/consensus/partial-state.js';

// Lengths around the points where a per-validator list gets its next chunk or its next progressive subtree, or the validators their next hash batch
const VALIDATORS_COUNTS = [
  0, 1, 2, 4, 5, 6, 20, 21, 22, 32, 33, 84, 85, 86, 160, 161, 255, 256, 257, 340, 341, 342, 672, 673,
];

function buildState(forkName: SupportedForkKey, validatorsCount: number): { state: State; stateRoot: Uint8Array } {
  const stateView = ssz[forkName].BeaconState.defaultViewDU();
  for (let i = 0; i < validatorsCount; i++) {
    const validator = ssz.phase0.Validator.defaultValue();
    validator.pubkey.fill(i);
    validator.withdrawalCredentials.fill(i + 1);
    validator.effectiveBalance = i + 5;
    validator.slashed = i % 2 === 1;
    validator.activationEligibilityEpoch = i + 2;
    validator.activationEpoch = i + 3;
    validator.exitEpoch = i + 4;
    validator.withdrawableEpoch = i;
    stateView.validators.push(ssz.phase0.Validator.toViewDU(validator));
    stateView.balances.push(i);
    stateView.inactivityScores.push(i + 1);
    stateView.previousEpochParticipation.push(i % 2);
    stateView.currentEpochParticipation.push((i + 1) % 2);
  }
  return { state: { bodyBytes: stateView.serialize(), forkName }, stateRoot: stateView.hashTreeRoot() };
}

describe.each(SUPPORTED_FORKS)('deserializePartialStateView on %s', (forkName) => {
  it.each(VALIDATORS_COUNTS)('gives the root and the proofs of the whole state with %i validators', async (count) => {
    const { state, stateRoot } = buildState(forkName, count);
    const wholeView = ssz[forkName].BeaconState.deserializeToView(state.bodyBytes);
    const all = Array.from({ length: count }, (_, i) => i);
    const some = all.filter((i) => [0, Math.floor(count / 2), count - 1].includes(i));
    for (const requested of [[], some, all]) {
      const partialView = deserializePartialStateView(state, stateRoot, requested);
      expect(partialView.hashTreeRoot()).toEqual(stateRoot);
      for (const i of requested.length ? some : []) {
        expect(await generateValidatorProof(partialView, i)).toEqual(await generateValidatorProof(wholeView, i));
        expect(await generateBalanceProof(partialView, i)).toEqual(await generateBalanceProof(wholeView, i));
      }
    }
  });

  it('gives the proofs of the whole state for block roots, a historical summary and a withdrawal', async () => {
    const stateView = ssz[forkName].BeaconState.defaultViewDU();
    for (let i = 0; i < 3; i++) stateView.blockRoots.set(i, new Uint8Array(32).fill(i + 1));
    const summary = { blockSummaryRoot: new Uint8Array(32).fill(4), stateSummaryRoot: new Uint8Array(32).fill(5) };
    stateView.historicalSummaries.push(ssz.capella.HistoricalSummary.toViewDU(summary));
    const withdrawal = { ...ssz.capella.Withdrawal.defaultValue(), index: 6, validatorIndex: 7 };
    if (forkName === ForkName.gloas) {
      (stateView as any).payloadExpectedWithdrawals.push(ssz.capella.Withdrawal.toViewDU(withdrawal));
    }
    const blockWithdrawals = getSsz(forkName).Withdrawals.toView([withdrawal]);
    const state: State = { bodyBytes: stateView.serialize(), forkName };
    const wholeView = ssz[forkName].BeaconState.deserializeToView(state.bodyBytes);
    const partialView = deserializePartialStateView(state, stateView.hashTreeRoot(), []);
    expect(await generateBlockRootsProof(partialView, 2)).toEqual(await generateBlockRootsProof(wholeView, 2));
    expect(await generateHistoricalStateProof(partialView, wholeView.blockRoots, 0, 2)).toEqual(
      await generateHistoricalStateProof(wholeView, wholeView.blockRoots, 0, 2),
    );
    expect(await generateWithdrawalProof(partialView, blockWithdrawals, 0)).toEqual(
      await generateWithdrawalProof(wholeView, blockWithdrawals, 0),
    );
  });

  it('gives no proof of a validator that was not requested', async () => {
    const { state, stateRoot } = buildState(forkName, 8);
    const partialView = deserializePartialStateView(state, stateRoot, [0]);
    await expect(generateValidatorProof(partialView, 7)).rejects.toThrow('Invalid tree navigation');
  });

  it('exposes a requested validator and its balance', () => {
    const { state, stateRoot } = buildState(forkName, 2);
    const partialView = deserializePartialStateView(state, stateRoot, [1]);
    expect(partialView.validators.get(1).withdrawableEpoch).toBe(1);
    expect(partialView.balances.get(1)).toBe(1);
  });

  it('rejects a state body that does not hash to the given root', () => {
    const { state, stateRoot } = buildState(forkName, 1);
    const otherRoot = stateRoot.map((byte) => byte ^ 1);
    expect(() => deserializePartialStateView(state, otherRoot, [0])).toThrow('State root mismatch');
  });
});
