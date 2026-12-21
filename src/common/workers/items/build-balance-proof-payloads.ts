import { parentPort, workerData } from 'node:worker_threads';

import type {
  ProcessBalanceProofInputStruct,
  ProcessHistoricalBalanceProofInputStruct,
} from '../../contracts/structs.js';
import {
  generateBalanceProof,
  generateValidatorProof,
  toBeaconHeaderStruct,
  toHex,
  toValidatorStruct,
  verifyProof,
} from '../../helpers/proofs.js';
import type { InvolvedKeys } from '../../prover/duties/balances.service.js';
import type { HistoricalSummaryContext } from '../../prover/utils/historical-summary.js';
import type { State } from '../../providers/consensus/consensus.js';
import { deserializePartialStateView } from '../../providers/consensus/partial-state.js';
import type { BlockHeaderResponse } from '../../providers/consensus/response.interface.js';
import { buildBlockRootsProof, buildHistoricalStateProof } from '../historical-state-proof.js';
import { WorkerLogger } from '../worker-logger.js';

export type BuildBalanceProofArgs = {
  balanceHeader: BlockHeaderResponse;
  recentHeader: BlockHeaderResponse;
  rootsTimestamp: number;
  balanceState: State;
  recentState: State;
  keys: InvolvedKeys;
  summary?: HistoricalSummaryContext;
};

async function buildBalanceProofPayloads(): Promise<
  (ProcessBalanceProofInputStruct | ProcessHistoricalBalanceProofInputStruct)[]
> {
  const { balanceHeader, recentHeader, rootsTimestamp, balanceState, recentState, keys, summary } =
    workerData as BuildBalanceProofArgs;
  const blockProof = summary
    ? await buildHistoricalStateProof(recentState, recentHeader, summary)
    : await buildBlockRootsProof(recentState, recentHeader, balanceHeader);
  const block = { header: toBeaconHeaderStruct(balanceHeader), proof: blockProof.witnesses.map(toHex) };
  const stateView = deserializePartialStateView(
    balanceState,
    balanceHeader.header.message.stateRoot,
    Object.keys(keys).map(Number),
  );

  const payloads: (ProcessBalanceProofInputStruct | ProcessHistoricalBalanceProofInputStruct)[] = [];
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
      ...(summary ? { historicalBlock: block } : { balanceBlock: block }),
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
