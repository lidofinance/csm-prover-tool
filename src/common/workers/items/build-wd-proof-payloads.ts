import { parentPort, workerData } from 'node:worker_threads';

import type { ProcessHistoricalWithdrawalInputStruct } from '../../contracts/structs.js';
import {
  generateValidatorProof,
  generateWithdrawalProof,
  toBeaconHeaderStruct,
  toHex,
  toValidatorStruct,
  toWithdrawalStruct,
  verifyProof,
} from '../../helpers/proofs.js';
import type { InvolvedKeysWithWithdrawal } from '../../prover/duties/withdrawals.service.js';
import type { HistoricalSummaryContext } from '../../prover/utils/historical-summary.js';
import type { State } from '../../providers/consensus/consensus.js';
import { type SupportedWithdrawal, getSsz } from '../../providers/consensus/forks.js';
import { deserializePartialStateView } from '../../providers/consensus/partial-state.js';
import type { BlockHeaderResponse } from '../../providers/consensus/response.interface.js';
import { buildBlockRootsProof, buildHistoricalStateProof } from '../historical-state-proof.js';
import { WorkerLogger } from '../worker-logger.js';

export type BuildWithdrawalProofArgs = {
  withdrawalHeader: BlockHeaderResponse;
  recentHeader: BlockHeaderResponse;
  rootsTimestamp: number;
  withdrawalState: State;
  recentState: State;
  blockWithdrawals?: SupportedWithdrawal[];
  withdrawals: InvolvedKeysWithWithdrawal;
  epoch: number;
  summary?: HistoricalSummaryContext;
};

async function buildWithdrawalsProofPayloads(): Promise<ProcessHistoricalWithdrawalInputStruct[]> {
  const {
    withdrawalHeader,
    recentHeader,
    rootsTimestamp,
    withdrawalState,
    recentState,
    blockWithdrawals,
    withdrawals,
    epoch,
    summary,
  } = workerData as BuildWithdrawalProofArgs;
  const blockProof = summary
    ? await buildHistoricalStateProof(recentState, recentHeader, summary)
    : await buildBlockRootsProof(recentState, recentHeader, withdrawalHeader);
  //
  // Get views
  //
  const stateView = deserializePartialStateView(
    withdrawalState,
    withdrawalHeader.header.message.stateRoot,
    Object.keys(withdrawals).map(Number),
  );
  const blockWithdrawalsView =
    blockWithdrawals && getSsz(withdrawalState.forkName).Withdrawals.toView(blockWithdrawals);
  //
  //
  //
  const payloads = [];
  for (const [valIndex, keyWithWithdrawalInfo] of Object.entries(withdrawals)) {
    const validator = stateView.validators.get(Number(valIndex));
    if (toHex(validator.pubkey) != keyWithWithdrawalInfo.pubKey) {
      WorkerLogger.error(
        `Validator ${valIndex} pubkey mismatch with key from the contract 
        Key from the state ${toHex(validator.pubkey)}
        Key from the contract ${keyWithWithdrawalInfo.pubKey}`,
      );
      throw new Error('Validator pubkey mismatch');
    }
    if (validator.slashed) {
      WorkerLogger.warn(
        `Validator ${valIndex} is slashed. Must be reported via reportSlashedWithdrawnValidators. Skipped`,
      );
      continue;
    }
    if (epoch < validator.withdrawableEpoch) {
      WorkerLogger.warn(`Validator ${valIndex} is not full withdrawn. Just huge amount of ETH. Skipped`);
      continue;
    }
    WorkerLogger.log(`Generating validator [${valIndex}] proof`);
    const validatorProof = await generateValidatorProof(stateView, Number(valIndex));
    WorkerLogger.log('Generating withdrawal proof');
    const withdrawalProof = await generateWithdrawalProof(
      stateView,
      blockWithdrawalsView,
      keyWithWithdrawalInfo.withdrawal.offset,
    );
    WorkerLogger.log('Verifying validator proof locally');
    verifyProof(stateView.hashTreeRoot(), validatorProof.gindex, validatorProof.witnesses, validator.hashTreeRoot());
    WorkerLogger.log('Verifying withdrawal proof locally');
    verifyProof(
      stateView.hashTreeRoot(),
      withdrawalProof.gindex,
      withdrawalProof.witnesses,
      getSsz(withdrawalState.forkName).Withdrawal.hashTreeRoot(keyWithWithdrawalInfo.withdrawal),
    );
    payloads.push({
      withdrawal: {
        offset: Number(keyWithWithdrawalInfo.withdrawal.offset),
        object: toWithdrawalStruct(keyWithWithdrawalInfo.withdrawal),
        proof: withdrawalProof.witnesses.map(toHex),
      },
      validator: {
        index: BigInt(valIndex),
        nodeOperatorId: keyWithWithdrawalInfo.operatorId,
        keyIndex: keyWithWithdrawalInfo.keyIndex,
        object: toValidatorStruct(validator),
        proof: validatorProof.witnesses.map(toHex),
      },
      recentBlock: {
        header: toBeaconHeaderStruct(recentHeader),
        rootsTimestamp: BigInt(rootsTimestamp),
      },
      withdrawalBlock: {
        header: toBeaconHeaderStruct(withdrawalHeader),
        proof: blockProof.witnesses.map(toHex),
      },
    });
  }
  return payloads;
}

buildWithdrawalsProofPayloads()
  .then((v) => parentPort?.postMessage(v))
  .catch((e) => {
    WorkerLogger.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    throw e;
  });
