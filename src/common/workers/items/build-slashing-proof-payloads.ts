import { parentPort, workerData } from 'node:worker_threads';

import type { ProcessSlashedInputStruct } from '../../contracts/structs.js';
import {
  generateValidatorProof,
  toBeaconHeaderStruct,
  toHex,
  toValidatorStruct,
  verifyProof,
} from '../../helpers/proofs.js';
import type { InvolvedKeys } from '../../prover/duties/slashings.service.js';
import type { State } from '../../providers/consensus/consensus.js';
import { deserializePartialStateView } from '../../providers/consensus/partial-state.js';
import type { BlockHeaderResponse } from '../../providers/consensus/response.interface.js';
import { WorkerLogger } from '../worker-logger.js';

export type BuildSlashingProofArgs = {
  currentHeader: BlockHeaderResponse;
  rootsTimestamp: number;
  state: State;
  slashings: InvolvedKeys;
};

async function buildSlashingProofPayloads(): Promise<ProcessSlashedInputStruct[]> {
  const { currentHeader, rootsTimestamp, state, slashings } = workerData as BuildSlashingProofArgs;
  //
  // Get views
  //
  const stateView = deserializePartialStateView(
    state,
    currentHeader.header.message.stateRoot,
    Object.keys(slashings).map(Number),
  );
  //
  //
  //
  const payloads = [];
  for (const [valIndex, keyInfo] of Object.entries(slashings)) {
    const validator = stateView.validators.get(Number(valIndex));
    if (!validator.slashed) {
      WorkerLogger.warn(`Validator ${valIndex} is not slashed in the finalized state. Skipped`);
      continue;
    }
    WorkerLogger.log(`Generating validator [${valIndex}] proof`);
    const validatorProof = await generateValidatorProof(stateView, Number(valIndex));
    WorkerLogger.log('Verifying validator proof locally');
    verifyProof(stateView.hashTreeRoot(), validatorProof.gindex, validatorProof.witnesses, validator.hashTreeRoot());
    payloads.push({
      validator: {
        index: BigInt(valIndex),
        nodeOperatorId: keyInfo.operatorId,
        keyIndex: keyInfo.keyIndex,
        object: toValidatorStruct(validator),
        proof: validatorProof.witnesses.map(toHex),
      },
      recentBlock: {
        header: toBeaconHeaderStruct(currentHeader),
        rootsTimestamp: BigInt(rootsTimestamp),
      },
    });
  }
  return payloads;
}

buildSlashingProofPayloads()
  .then((v) => parentPort?.postMessage(v))
  .catch((e) => {
    WorkerLogger.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    throw e;
  });
