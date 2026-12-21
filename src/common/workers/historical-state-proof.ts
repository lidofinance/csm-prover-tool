import type { SingleProof } from '@chainsafe/persistent-merkle-tree';
import { ssz } from '@lodestar/types';

import { WorkerLogger } from './worker-logger.js';
import { generateBlockRootsProof, generateHistoricalStateProof, verifyProof } from '../helpers/proofs.js';
import type { HistoricalSummaryContext } from '../prover/utils/historical-summary.js';
import type { State } from '../providers/consensus/consensus.js';
import { deserializePartialStateView } from '../providers/consensus/partial-state.js';
import type { BlockHeaderResponse } from '../providers/consensus/response.interface.js';

// The state view lives only in this frame so it can be collected before the target state is deserialized.
export async function buildHistoricalStateProof(
  finalizedState: State,
  finalizedHeader: BlockHeaderResponse,
  { summaryBlockRoots: { bytes, forkName }, summaryIndex, rootIndexInSummary }: HistoricalSummaryContext,
): Promise<SingleProof> {
  const summaryBlockRoots = ssz[forkName].BeaconState.fields.blockRoots.deserializeToView(bytes);
  const finalizedStateView = deserializePartialStateView(finalizedState, finalizedHeader.header.message.stateRoot, []);
  WorkerLogger.log('Generating historical state proof');
  const historicalStateProof = await generateHistoricalStateProof(
    finalizedStateView,
    summaryBlockRoots,
    summaryIndex,
    rootIndexInSummary,
  );
  WorkerLogger.log('Verifying historical state proof locally');
  verifyProof(
    finalizedStateView.hashTreeRoot(),
    historicalStateProof.gindex,
    historicalStateProof.witnesses,
    summaryBlockRoots.getReadonly(rootIndexInSummary),
  );
  return historicalStateProof;
}

// The recent state view lives only in this frame so it can be collected before the target state is deserialized.
export async function buildBlockRootsProof(
  recentState: State,
  recentHeader: BlockHeaderResponse,
  targetHeader: BlockHeaderResponse,
): Promise<SingleProof> {
  const recentStateView = deserializePartialStateView(recentState, recentHeader.header.message.stateRoot, []);
  WorkerLogger.log('Generating block roots proof');
  const blockRootsProof = await generateBlockRootsProof(recentStateView, Number(targetHeader.header.message.slot));
  WorkerLogger.log('Verifying block roots proof locally');
  verifyProof(
    recentStateView.hashTreeRoot(),
    blockRootsProof.gindex,
    blockRootsProof.witnesses,
    ssz.phase0.BeaconBlockHeader.hashTreeRoot(targetHeader.header.message),
  );
  return blockRootsProof;
}
