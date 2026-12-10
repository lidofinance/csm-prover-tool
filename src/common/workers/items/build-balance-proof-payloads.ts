import { parentPort, workerData } from 'node:worker_threads';

import type { ProcessBalanceProofInputStruct } from '../../contracts/structs.js';
import {
  generateBalanceProof,
  generateValidatorProof,
  toBeaconHeaderStruct,
  toHex,
  toValidatorStruct,
  verifyProof,
} from '../../helpers/proofs.js';
import type { InvolvedKeys } from '../../prover/duties/balances.service.js';
import type { State } from '../../providers/consensus/consensus.js';
import { deserializePartialStateView } from '../../providers/consensus/forks.js';
import type { BlockHeaderResponse } from '../../providers/consensus/response.interface.js';
import { buildBlockRootsProof } from '../historical-state-proof.js';
import { WorkerLogger } from '../worker-logger.js';

export type BuildBalanceProofArgs = {
  balanceHeader: BlockHeaderResponse;
  recentHeader: BlockHeaderResponse;
  rootsTimestamp: number;
  balanceState: State;
  recentState: State;
  keys: InvolvedKeys;
};

async function buildBalanceProofPayloads(): Promise<ProcessBalanceProofInputStruct[]> {
  const { balanceHeader, recentHeader, rootsTimestamp, balanceState, recentState, keys } =
    workerData as BuildBalanceProofArgs;
  const blockRootsProof = await buildBlockRootsProof(recentState, balanceHeader);
  const stateView = deserializePartialStateView(balanceState, Object.keys(keys).map(Number));

  const payloads: ProcessBalanceProofInputStruct[] = [];
  for (const [valIndex, keyInfo] of Object.entries(keys)) {
    const valIndexNum = Number(valIndex);
    const validator = stateView.validators.get(valIndexNum);
    if (toHex(validator.pubkey) !== keyInfo.pubKey) {
      WorkerLogger.error(
        `Validator ${valIndex} pubkey mismatch with key from the contract 
        Key from the state ${toHex(validator.pubkey)}
        Key from the contract ${keyInfo.pubKey}`,
      );
      throw new Error('Validator pubkey mismatch');
    }

    WorkerLogger.log(`Generating validator [${valIndex}] proof`);
    const validatorProof = await generateValidatorProof(stateView, valIndexNum);
    WorkerLogger.log('Generating balance proof');
    const balanceProof = await generateBalanceProof(stateView, valIndexNum);
    WorkerLogger.log('Verifying validator proof locally');
    verifyProof(stateView.hashTreeRoot(), validatorProof.gindex, validatorProof.witnesses, validator.hashTreeRoot());
    WorkerLogger.log('Verifying balance proof locally');
    verifyProof(stateView.hashTreeRoot(), balanceProof.gindex, balanceProof.witnesses, balanceProof.leaf);

    payloads.push({
      recentBlock: {
        header: toBeaconHeaderStruct(recentHeader),
        rootsTimestamp: BigInt(rootsTimestamp),
      },
      balanceBlock: {
        header: toBeaconHeaderStruct(balanceHeader),
        proof: blockRootsProof.witnesses.map(toHex),
      },
      validator: {
        index: BigInt(valIndexNum),
        nodeOperatorId: keyInfo.operatorId,
        keyIndex: keyInfo.keyIndex,
        object: toValidatorStruct(validator),
        proof: validatorProof.witnesses.map(toHex),
      },
      balance: {
        node: toHex(balanceProof.leaf),
        proof: balanceProof.witnesses.map(toHex),
      },
    });
  }

  return payloads;
}

buildBalanceProofPayloads()
  .then((v) => parentPort?.postMessage(v))
  .catch((e) => {
    WorkerLogger.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    throw e;
  });
