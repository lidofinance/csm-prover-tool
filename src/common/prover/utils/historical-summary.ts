import { type Consensus, type StatePart } from '../../providers/consensus/consensus.js';
import type { BlockHeaderResponse } from '../../providers/consensus/response.interface.js';

export type HistoricalSummaryInfo = {
  summaryIndex: number;
  summarySlot: number;
  rootIndex: number;
};

export type HistoricalSummaryContext = {
  summaryBlockRoots: StatePart;
  summaryIndex: number;
  rootIndexInSummary: number;
  summarySlot: number;
};

export function getHistoricalSummaryInfo(consensus: Consensus, targetSlot: number): HistoricalSummaryInfo | null {
  const capellaForkSlot = consensus.epochToSlot(Number(consensus.beaconConfig.CAPELLA_FORK_EPOCH));
  const slotsPerHistoricalRoot = Number(consensus.beaconConfig.SLOTS_PER_HISTORICAL_ROOT);
  if (targetSlot < capellaForkSlot) return null;
  const summaryIndex = Math.floor((targetSlot - capellaForkSlot) / slotsPerHistoricalRoot);
  const rootIndex = targetSlot % slotsPerHistoricalRoot;
  const summarySlot = capellaForkSlot + (summaryIndex + 1) * slotsPerHistoricalRoot;
  return { summaryIndex, summarySlot, rootIndex };
}

export async function resolveHistoricalSummaryContext(
  consensus: Consensus,
  finalizedHeader: BlockHeaderResponse,
  targetSlot: number,
): Promise<HistoricalSummaryContext> {
  const summaryInfo = getHistoricalSummaryInfo(consensus, targetSlot);
  if (!summaryInfo) throw new Error('Historical summary is not available before Capella fork slot');
  const finalizedSlot = Number(finalizedHeader.header.message.slot);
  if (summaryInfo.summarySlot > finalizedSlot) {
    throw new Error(`Historical summary is not available yet (summary slot ${summaryInfo.summarySlot})`);
  }
  const summaryBlockRoots = await consensus.getBlockRoots(summaryInfo.summarySlot);
  return {
    summaryBlockRoots,
    summaryIndex: summaryInfo.summaryIndex,
    rootIndexInSummary: summaryInfo.rootIndex,
    summarySlot: summaryInfo.summarySlot,
  };
}
